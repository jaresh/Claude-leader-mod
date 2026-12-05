"""Tests for jobdesk's two helper programs, with the Python standard library alone.

  python3 -m unittest discover -s mods/jobdesk/tests

jobdesk-cred runs against a throwaway HOME with the vault backend, so no real
keychain or credential is touched. jobdesk-bridge runs as Copilot would start
it, and the test plays both Copilot (MCP over stdio) and the mod (HTTP over
the Unix socket).
"""
import http.client, json, os, shutil, socket, stat, subprocess, sys, tempfile, time, unittest

BIN = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'bin')
CRED = os.path.join(BIN, 'jobdesk-cred')
BRIDGE = os.path.join(BIN, 'jobdesk-bridge')


def mode(path):
    return stat.S_IMODE(os.stat(path).st_mode)


def load(path):
    with open(path) as f:
        return json.load(f)


def save(path, value):
    with open(path, 'w') as f:
        json.dump(value, f)


class CredBase(unittest.TestCase):
    def setUp(self):
        self.home = tempfile.mkdtemp(prefix='jdc-')
        self.env = {**os.environ, 'HOME': self.home, 'JOBDESK_CRED_BACKEND': 'vault'}
        self.env.pop('JOBDESK_VAULT_PASSPHRASE', None)

    def tearDown(self):
        shutil.rmtree(self.home, ignore_errors=True)

    def run_cred(self, *argv, stdin=None, env=None):
        return subprocess.run([sys.executable, CRED, *argv], input=stdin, capture_output=True, text=True, env=env or self.env)

    def vault(self):
        return os.path.join(self.home, '.claude', 'jobdesk', 'vault.json')



class Cred(CredBase):
    def test_set_get_list_delete(self):
        self.assertEqual(self.run_cred('set', 'JIRA_TOKEN', stdin='s3cr3t-value\n').returncode, 0)
        self.assertEqual(self.run_cred('get', 'JIRA_TOKEN').stdout, 's3cr3t-value')
        self.assertEqual(self.run_cred('list').stdout.split(), ['JIRA_TOKEN'])
        self.assertEqual(self.run_cred('delete', 'JIRA_TOKEN').returncode, 0)
        self.assertEqual(self.run_cred('get', 'JIRA_TOKEN').returncode, 3)

    def test_the_value_is_never_in_the_file_and_the_files_are_private(self):
        self.run_cred('set', 'JIRA_TOKEN', stdin='s3cr3t-value')
        self.assertNotIn('s3cr3t-value', json.dumps(load(self.vault())))
        self.assertEqual(mode(self.vault()), 0o600)
        self.assertEqual(mode(os.path.join(self.home, '.claude', 'jobdesk', 'vault.key')), 0o600)
        self.assertEqual(mode(os.path.join(self.home, '.claude', 'jobdesk')), 0o700)

    def test_a_changed_entry_or_a_wrong_passphrase_does_not_decrypt(self):
        self.run_cred('set', 'JIRA_TOKEN', stdin='s3cr3t-value')
        v = load(self.vault())
        ct = v['items']['JIRA_TOKEN']['ct']
        v['items']['JIRA_TOKEN']['ct'] = ('0' if ct[0] != '0' else '1') + ct[1:]
        save(self.vault(), v)
        self.assertEqual(self.run_cred('get', 'JIRA_TOKEN').returncode, 4)
        # Passphrase mode: the right one decrypts, a wrong one does not.
        right = {**self.env, 'JOBDESK_VAULT_PASSPHRASE': 'correct horse'}
        self.run_cred('set', 'OTHER', stdin='v4lue', env=right)
        self.assertEqual(self.run_cred('get', 'OTHER', env=right).stdout, 'v4lue')
        self.assertEqual(self.run_cred('get', 'OTHER', env={**self.env, 'JOBDESK_VAULT_PASSPHRASE': 'wrong'}).returncode, 4)

    def test_an_entry_moved_to_another_name_does_not_decrypt(self):
        self.run_cred('set', 'A_TOKEN', stdin='aaaa')
        v = load(self.vault())
        v['items']['B_TOKEN'] = v['items']['A_TOKEN']
        save(self.vault(), v)
        self.assertEqual(self.run_cred('get', 'B_TOKEN').returncode, 4)

    def test_names_and_values_are_checked(self):
        self.assertEqual(self.run_cred('set', 'lower', stdin='x').returncode, 2)
        self.assertEqual(self.run_cred('set', '1ABC', stdin='x').returncode, 2)
        self.assertNotEqual(self.run_cred('set', 'EMPTY', stdin='').returncode, 0)
        self.assertEqual(self.run_cred('import', 'NOT_SET_ANYWHERE').returncode, 3)
        env = {**self.env, 'FROM_ENV': 'envv4lue'}
        self.assertEqual(self.run_cred('import', 'FROM_ENV', env=env).returncode, 0)
        self.assertEqual(self.run_cred('get', 'FROM_ENV').stdout, 'envv4lue')


# Stand-ins for the OS keychain tools, keeping entries in files: they check jobdesk's side of each
# exchange (arguments, the secret on stdin, quoting), not the real tools.
FAKE_SECRET_TOOL = r'''#!/usr/bin/env python3
import os, sys
d = os.environ['FAKE_STORE']
a = sys.argv[1:]
if os.environ.get('FAKE_NO_PROVIDER'):
    sys.stderr.write('secret-tool: The name is not activatable\n'); sys.exit(1)
if a[0] == 'search':
    sys.exit(0)
if a[0] == 'store' and os.environ.get('FAKE_FAIL'):
    sys.stderr.write(os.environ['FAKE_FAIL'].strip()); sys.exit(1)
account = a[a.index('account') + 1]
path = os.path.join(d, account)
if a[0] == 'store':
    open(path, 'w').write(sys.stdin.read())
elif a[0] == 'lookup':
    if not os.path.exists(path): sys.exit(1)
    sys.stdout.write(open(path).read() + '\n')
elif a[0] == 'clear':
    os.path.exists(path) and os.remove(path)
'''

FAKE_SECURITY = r'''#!/usr/bin/env python3
import os, shlex, sys
d = os.environ['FAKE_STORE']
a = sys.argv[1:]
if a[0] == '-i':
    a = shlex.split(sys.stdin.read())
    if os.environ.get('FAKE_FAIL'):
        sys.stderr.write(os.environ['FAKE_FAIL'].strip()); sys.exit(1)
arg = lambda flag: a[a.index(flag) + 1]
path = os.path.join(d, arg('-a'))
if a[0] == 'add-generic-password':
    assert arg('-s') == 'jobdesk'
    open(path, 'w').write(arg('-w'))
elif a[0] == 'find-generic-password':
    if not os.path.exists(path): sys.exit(44)
    sys.stdout.write(open(path).read() + '\n')
elif a[0] == 'delete-generic-password':
    os.path.exists(path) and os.remove(path)
'''


class KeychainBase(unittest.TestCase):
    """The keychain and Secret Service backends, against stand-ins on PATH."""

    def setUp(self):
        self.home = tempfile.mkdtemp(prefix='jdk-')
        self.bin = os.path.join(self.home, 'bin')
        self.store = os.path.join(self.home, 'store')
        os.makedirs(self.bin)
        os.makedirs(self.store)
        for name, text in (('secret-tool', FAKE_SECRET_TOOL), ('security', FAKE_SECURITY)):
            path = os.path.join(self.bin, name)
            with open(path, 'w') as f:
                f.write(text)
            os.chmod(path, 0o755)

    def tearDown(self):
        shutil.rmtree(self.home, ignore_errors=True)


class OsKeychains(KeychainBase):
    def check(self, backend):
        env = {**os.environ, 'HOME': self.home, 'PATH': f'{self.bin}:{os.environ["PATH"]}', 'FAKE_STORE': self.store, 'JOBDESK_CRED_BACKEND': backend}
        run = lambda *argv, stdin=None: subprocess.run([sys.executable, CRED, *argv], input=stdin, capture_output=True, text=True, env=env)
        tricky = 'p@ss "quoted" \\ back $HOME `x`'
        self.assertEqual(run('set', 'JIRA_TOKEN', stdin=tricky).returncode, 0)
        self.assertEqual(run('get', 'JIRA_TOKEN').stdout, tricky)
        self.assertEqual(run('list').stdout.split(), ['JIRA_TOKEN'])
        index = os.path.join(self.home, '.claude', 'jobdesk', 'credentials-index.json')
        self.assertEqual(mode(index), 0o600)
        self.assertEqual(load(index), ['JIRA_TOKEN'])
        self.assertEqual(run('delete', 'JIRA_TOKEN').returncode, 0)
        self.assertEqual(run('get', 'JIRA_TOKEN').returncode, 3)
        self.assertEqual(run('list').stdout.split(), [])

    def test_secret_service(self):
        self.check('secret')

    def test_without_a_provider_the_vault_is_chosen(self):
        # secret-tool installed, but nothing answers on the bus: the automatic choice is the vault, not a backend that fails.
        env = {**os.environ, 'HOME': self.home, 'PATH': f'{self.bin}:{os.environ["PATH"]}', 'FAKE_STORE': self.store, 'DBUS_SESSION_BUS_ADDRESS': 'unix:path=/nowhere'}
        env.pop('JOBDESK_CRED_BACKEND', None)
        backend = lambda: subprocess.run([sys.executable, CRED, 'backend'], capture_output=True, text=True, env=env).stdout.strip()
        self.assertEqual(backend(), 'secret')
        env['FAKE_NO_PROVIDER'] = '1'
        self.assertEqual(backend(), 'vault')

    def test_keychain(self):
        self.check('keychain')
        env = {**os.environ, 'HOME': self.home, 'PATH': f'{self.bin}:{os.environ["PATH"]}', 'FAKE_STORE': self.store, 'JOBDESK_CRED_BACKEND': 'keychain'}
        two_lines = subprocess.run([sys.executable, CRED, 'set', 'PEM'], input='line one\nline two', capture_output=True, text=True, env=env)
        self.assertEqual(two_lines.returncode, 2)
        self.assertIn('one-line values', two_lines.stderr)


class UnixHTTP(http.client.HTTPConnection):
    def __init__(self, path):
        super().__init__('jobdesk', timeout=15)
        self.path_ = path

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(15)
        self.sock.connect(self.path_)


class BridgeBase(unittest.TestCase):
    def setUp(self):
        # A Unix socket's path has room for about 100 bytes: keep it short.
        self.dir = tempfile.mkdtemp(prefix='jdb-', dir='/tmp')
        self.sock = os.path.join(self.dir, 'run', 'b.sock')
        tools = os.path.join(self.dir, 'tools.json')
        save(tools, [{'name': 'tb_jira_issue', 'description': 'An issue', 'inputSchema': {'type': 'object', 'properties': {'key': {'type': 'string'}}}}])
        self.p = subprocess.Popen([sys.executable, BRIDGE, '--socket', self.sock, '--tools', tools, '--timeout', '5', '--poll', '1'], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        self.n = 0

    def tearDown(self):
        if self.p.poll() is None:
            self.p.kill()
        self.p.wait(5)
        for f in (self.p.stdin, self.p.stdout):
            if f and not f.closed:
                f.close()
        shutil.rmtree(self.dir, ignore_errors=True)

    def rpc(self, method, params=None, notify=False):
        msg = {'jsonrpc': '2.0', 'method': method, **({'params': params} if params is not None else {})}
        if not notify:
            self.n += 1
            msg['id'] = self.n
        self.p.stdin.write(json.dumps(msg) + '\n')
        self.p.stdin.flush()
        return None if notify else json.loads(self.p.stdout.readline())

    def http(self, method, path, body=None, headers=False):
        c = UnixHTTP(self.sock)
        c.request(method, path, body=json.dumps(body) if body is not None else None, headers={'Content-Type': 'application/json'})
        r = c.getresponse()
        data = r.read()
        c.close()
        got = (r.status, (json.loads(data) if data else None))
        return (*got, dict(r.getheaders()), len(data)) if headers else got

    def wait_for_socket(self):
        for _ in range(100):
            if os.path.exists(self.sock):
                return
            time.sleep(0.05)
        self.fail('the bridge made no socket')



class Bridge(BridgeBase):
    def test_copilot_calls_a_tool_and_the_mod_answers_it(self):
        init = self.rpc('initialize', {'protocolVersion': '2025-03-26'})
        self.assertEqual(init['result']['protocolVersion'], '2025-03-26')
        self.rpc('notifications/initialized', notify=True)
        self.assertEqual([t['name'] for t in self.rpc('tools/list')['result']['tools']], ['tb_jira_issue'])
        self.wait_for_socket()
        self.assertEqual(mode(os.path.dirname(self.sock)), 0o700)
        self.assertEqual(mode(self.sock) & 0o077, 0)
        # Copilot calls; the mod takes the call over the socket and answers it.
        self.n += 1
        call_id = self.n
        self.p.stdin.write(json.dumps({'jsonrpc': '2.0', 'id': call_id, 'method': 'tools/call', 'params': {'name': 'tb_jira_issue', 'arguments': {'key': 'ABC-1'}}}) + '\n')
        self.p.stdin.flush()
        status, call = self.http('GET', '/next')
        self.assertEqual(status, 200)
        self.assertEqual((call['tool'], call['arguments']), ('tb_jira_issue', {'key': 'ABC-1'}))
        self.assertEqual(self.http('POST', '/result', {'id': call['id'], 'text': 'ABC-1: [credential JIRA_TOKEN]'})[0], 200)
        answer = json.loads(self.p.stdout.readline())
        self.assertEqual(answer['id'], call_id)
        self.assertEqual(answer['result'], {'content': [{'type': 'text', 'text': 'ABC-1: [credential JIRA_TOKEN]'}], 'isError': False})

    def test_unknown_tools_methods_and_answers_are_refused(self):
        self.rpc('initialize', {})
        self.assertEqual(self.rpc('tools/call', {'name': 'tb_nope', 'arguments': {}})['error']['code'], -32602)
        self.assertEqual(self.rpc('resources/list')['error']['code'], -32601)
        self.assertEqual(self.rpc('ping')['result'], {})
        self.wait_for_socket()
        self.assertEqual(self.http('POST', '/result', {'id': 'c99', 'text': 'x'})[0], 404)
        self.assertEqual(self.http('GET', '/health'), (200, {'ok': True}))

    def test_a_call_the_mod_never_answers_times_out_as_an_error(self):
        self.rpc('initialize', {})
        answer = self.rpc('tools/call', {'name': 'tb_jira_issue', 'arguments': {}})
        self.assertTrue(answer['result']['isError'])
        self.assertIn('did not answer', answer['result']['content'][0]['text'])

    def test_the_socket_goes_when_copilot_ends(self):
        self.rpc('initialize', {})
        self.wait_for_socket()
        self.p.stdin.close()
        self.p.wait(5)
        self.assertFalse(os.path.exists(self.sock))



class CredMore(CredBase):
    """What a user sees, the vault's format, and choices made from the machine."""

    FIXTURES = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'fixtures')

    def install(self, fixture, key_hex=None):
        folder = os.path.join(self.home, '.claude', 'jobdesk')
        os.makedirs(folder, mode=0o700, exist_ok=True)
        shutil.copy(os.path.join(self.FIXTURES, fixture), self.vault())
        if key_hex:
            with open(os.path.join(self.FIXTURES, key_hex)) as f:
                key = bytes.fromhex(f.read().strip())
            with open(os.path.join(folder, 'vault.key'), 'wb') as f:
                f.write(key)

    def test_a_vault_written_by_an_earlier_version_still_opens(self):
        # Known answers: fixed files that today's code must decrypt, so the format (key and MAC split,
        # salt, nonce, counter, PBKDF2 rounds) cannot drift without breaking them.
        self.install('vault-passphrase.json')
        env = {**self.env, 'JOBDESK_VAULT_PASSPHRASE': 'correct horse battery staple'}
        self.assertEqual(self.run_cred('get', 'KAT_PASS', env=env).stdout, 'kat-value-é "x" $y')
        shutil.rmtree(os.path.join(self.home, '.claude'))
        self.install('vault-keyfile.json', 'vault-keyfile.key.hex')
        self.assertEqual(self.run_cred('get', 'KAT_KEY').stdout, 'kat-keyfile-value')

    def test_the_vault_format(self):
        self.run_cred('set', 'A_TOKEN', stdin='v4lue')
        v = load(self.vault())
        item = v['items']['A_TOKEN']
        self.assertEqual((v['version'], len(bytes.fromhex(v['salt']))), (1, 16))
        self.assertEqual((len(bytes.fromhex(item['nonce'])), len(bytes.fromhex(item['ct'])), len(bytes.fromhex(item['tag']))), (16, 5, 32))
        with open(os.path.join(self.home, '.claude', 'jobdesk', 'vault.key'), 'rb') as f:
            self.assertEqual(len(f.read()), 32)
        # A second value gets its own nonce under the same salt.
        self.run_cred('set', 'B_TOKEN', stdin='v4lue')
        v2 = load(self.vault())
        self.assertEqual(v2['salt'], v['salt'])
        self.assertNotEqual(v2['items']['B_TOKEN']['nonce'], item['nonce'])

    def test_passphrase_mode_on_a_fresh_machine(self):
        env = {**self.env, 'JOBDESK_VAULT_PASSPHRASE': 'pw'}
        self.assertEqual(self.run_cred('set', 'FIRST', stdin='one1', env=env).returncode, 0)
        self.assertEqual(self.run_cred('get', 'FIRST', env=env).stdout, 'one1')
        self.assertFalse(os.path.exists(os.path.join(self.home, '.claude', 'jobdesk', 'vault.key')))

    def test_what_the_user_sees(self):
        self.assertEqual(self.run_cred('set', 'JIRA_TOKEN', stdin='s3cr3t').stdout, 'JIRA_TOKEN stored (vault).\n')
        self.assertEqual(self.run_cred('backend').stdout, 'vault\n')
        self.assertEqual(self.run_cred('delete', 'JIRA_TOKEN').stdout, 'JIRA_TOKEN deleted.\n')
        for argv in ([], ['-h'], ['--help']):
            r = self.run_cred(*argv)
            self.assertEqual((r.returncode, r.stdout.splitlines()[0]), (0, 'jobdesk credential store: keeps secrets for toolbox tools out of files, chats and prompts.'))
        r = self.run_cred('frobnicate', 'X_Y')
        self.assertEqual((r.returncode, r.stderr), (2, 'jobdesk-cred: unknown command frobnicate\n'))

    def test_the_backend_follows_the_machine(self):
        import importlib.machinery, importlib.util
        from unittest import mock
        loader = importlib.machinery.SourceFileLoader('jobdesk_cred', CRED)
        spec = importlib.util.spec_from_loader('jobdesk_cred', loader)
        m = importlib.util.module_from_spec(spec)
        loader.exec_module(m)
        tools = set()
        def which(name):
            return f'/bin/{name}' if name in tools else None
        def choose(platform, have, bus, answers):
            tools.clear()
            tools.update(have)
            env = {'DBUS_SESSION_BUS_ADDRESS': 'unix:path=/x'} if bus else {}
            with mock.patch.object(m.sys, 'platform', platform), mock.patch.object(m.shutil, 'which', which), \
                    mock.patch.dict(m.os.environ, env, clear=True), mock.patch.object(m, 'secret_service_answers', lambda: answers):
                return m.backend()
        self.assertEqual(choose('darwin', {'security'}, False, False), 'keychain')
        self.assertEqual(choose('darwin', set(), False, False), 'vault')
        self.assertEqual(choose('linux', {'security'}, False, False), 'vault')
        self.assertEqual(choose('linux', {'secret-tool'}, True, True), 'secret')
        self.assertEqual(choose('linux', {'secret-tool'}, True, False), 'vault')
        self.assertEqual(choose('linux', {'secret-tool'}, False, True), 'vault')
        self.assertEqual(choose('linux', set(), True, True), 'vault')
        with mock.patch.dict(m.os.environ, {'JOBDESK_CRED_BACKEND': 'secret'}, clear=True):
            self.assertEqual(m.backend(), 'secret')


class OsKeychainFailures(KeychainBase):
    """A keychain tool that refuses: the user is told why, or which tool failed."""

    def store_with(self, backend, fail):
        env = {**os.environ, 'HOME': self.home, 'PATH': f'{self.bin}:{os.environ["PATH"]}', 'FAKE_STORE': self.store, 'JOBDESK_CRED_BACKEND': backend, 'FAKE_FAIL': fail}
        return subprocess.run([sys.executable, CRED, 'set', 'X_TOKEN'], input='v', capture_output=True, text=True, env=env)

    def test_a_refused_store_says_why(self):
        for backend in ('secret', 'keychain'):
            r = self.store_with(backend, 'the keyring is locked')
            self.assertEqual((r.returncode, r.stderr), (1, 'jobdesk-cred: the keyring is locked\n'))
            self.assertFalse(os.path.exists(os.path.join(self.home, '.claude', 'jobdesk', 'credentials-index.json')))
        self.assertEqual(self.store_with('secret', ' ').stderr, 'jobdesk-cred: secret-tool failed\n')
        self.assertEqual(self.store_with('keychain', ' ').stderr, 'jobdesk-cred: security failed\n')


class BridgeMore(BridgeBase):
    """The bridge's protocol with the mod, restarts, parallel calls and shutting down."""

    def call(self, args):
        self.n += 1
        self.p.stdin.write(json.dumps({'jsonrpc': '2.0', 'id': self.n, 'method': 'tools/call', 'params': {'name': 'tb_jira_issue', 'arguments': args}}) + '\n')
        self.p.stdin.flush()
        return self.n

    def test_the_replies_the_mod_reads(self):
        self.rpc('initialize', {})
        self.wait_for_socket()
        t0 = time.time()
        self.assertEqual(self.http('GET', '/next'), (204, None))
        self.assertLess(time.time() - t0, 3)
        self.assertEqual(self.http('GET', '/elsewhere'), (404, {'error': 'no such path'}))
        self.assertEqual(self.http('POST', '/elsewhere', {}), (404, {'error': 'no such path'}))
        c = UnixHTTP(self.sock)
        c.request('POST', '/result', body=b'{not json', headers={'Content-Type': 'application/json'})
        r = c.getresponse()
        self.assertEqual((r.status, json.loads(r.read())), (400, {'error': 'the body is not JSON'}))
        c.close()
        self.assertEqual(self.http('POST', '/result', ['a list']), (400, {'error': 'the body is not a JSON object'}))
        status, body, headers, length = self.http('GET', '/health', headers=True)
        self.assertEqual((status, body, headers.get('Content-Type'), headers.get('Content-Length')), (200, {'ok': True}, 'application/json', str(length)))
        cid = self.call({'key': 'A-1'})
        call = self.http('GET', '/next')[1]
        self.assertEqual(self.http('POST', '/result', {'id': call['id'], 'text': 'one'}), (200, {'ok': True}))
        # An answer counts once: a second for the same call is refused.
        self.assertEqual(self.http('POST', '/result', {'id': call['id'], 'text': 'two'}), (404, {'error': 'no call with that id'}))
        self.assertEqual(json.loads(self.p.stdout.readline())['result']['content'][0]['text'], 'one')
        self.assertEqual(cid, self.n)

    def test_calls_in_parallel_get_their_own_answers(self):
        self.rpc('initialize', {})
        first, second = self.call({'key': 'A-1'}), self.call({'key': 'B-2'})
        c1, c2 = self.http('GET', '/next')[1], self.http('GET', '/next')[1]
        self.assertNotEqual(c1['id'], c2['id'])
        by_key = {c['arguments']['key']: c for c in (c1, c2)}
        # Answered in the other order.
        self.http('POST', '/result', {'id': by_key['B-2']['id'], 'text': 'for B'})
        self.http('POST', '/result', {'id': by_key['A-1']['id'], 'text': 'for A'})
        got = {}
        for _ in range(2):
            msg = json.loads(self.p.stdout.readline())
            got[msg['id']] = msg['result']['content'][0]['text']
        self.assertEqual(got, {first: 'for A', second: 'for B'})

    def test_it_exits_at_once_when_copilot_ends_with_work_pending(self):
        self.rpc('initialize', {})
        self.wait_for_socket()
        self.call({'key': 'A-1'})  # never answered
        self.http('GET', '/next')  # taken, so the next poll waits
        poll = UnixHTTP(self.sock)
        poll.request('GET', '/next')  # a poll in flight
        t0 = time.time()
        self.p.stdin.close()
        self.p.wait(3)
        poll.close()
        self.assertLess(time.time() - t0, 3)
        self.assertFalse(os.path.exists(self.sock))


class BridgeRestart(unittest.TestCase):
    """A second job reuses the run folder; a crashed run left its socket; the folder was made loose."""

    def test_it_starts_over_whatever_an_earlier_run_left(self):
        d = tempfile.mkdtemp(prefix='jdr-', dir='/tmp')
        try:
            run = os.path.join(d, 'run')
            os.makedirs(run)
            os.chmod(run, 0o755)
            sock = os.path.join(run, 'b.sock')
            stale = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            stale.bind(sock)
            stale.close()  # a socket file with nobody behind it
            tools = os.path.join(d, 'tools.json')
            save(tools, [])
            p = subprocess.Popen([sys.executable, BRIDGE, '--socket', sock, '--tools', tools], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
            try:
                p.stdin.write(json.dumps({'jsonrpc': '2.0', 'id': 1, 'method': 'ping'}) + '\n')
                p.stdin.flush()
                self.assertEqual(json.loads(p.stdout.readline())['result'], {})
                for _ in range(100):
                    c = UnixHTTP(sock)
                    try:
                        c.request('GET', '/health')
                        if c.getresponse().status == 200:
                            break
                    except OSError:
                        time.sleep(0.05)
                    finally:
                        c.close()
                else:
                    self.fail('the bridge did not take over the socket')
                self.assertEqual(mode(run), 0o700)
                self.assertEqual(mode(sock) & 0o077, 0)
            finally:
                p.stdin.close()
                p.wait(5)
                p.stdout.close()
        finally:
            shutil.rmtree(d, ignore_errors=True)

    def test_it_needs_its_socket_and_tools(self):
        r = subprocess.run([sys.executable, BRIDGE, '--tools', '/dev/null'], capture_output=True, text=True)
        self.assertEqual(r.returncode, 2)
        self.assertIn('--socket', r.stderr)
        r = subprocess.run([sys.executable, BRIDGE, '--socket', '/tmp/x.sock'], capture_output=True, text=True)
        self.assertEqual(r.returncode, 2)
        self.assertIn('--tools', r.stderr)

if __name__ == '__main__':
    unittest.main()
