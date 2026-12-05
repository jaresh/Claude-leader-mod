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


class Cred(unittest.TestCase):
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


class OsKeychains(unittest.TestCase):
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


class Bridge(unittest.TestCase):
    def setUp(self):
        # A Unix socket's path has room for about 100 bytes: keep it short.
        self.dir = tempfile.mkdtemp(prefix='jdb-', dir='/tmp')
        self.sock = os.path.join(self.dir, 'run', 'b.sock')
        tools = os.path.join(self.dir, 'tools.json')
        save(tools, [{'name': 'tb_jira_issue', 'description': 'An issue', 'inputSchema': {'type': 'object', 'properties': {'key': {'type': 'string'}}}}])
        self.p = subprocess.Popen([sys.executable, BRIDGE, '--socket', self.sock, '--tools', tools, '--timeout', '5'], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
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

    def http(self, method, path, body=None):
        c = UnixHTTP(self.sock)
        c.request(method, path, body=json.dumps(body) if body is not None else None, headers={'Content-Type': 'application/json'})
        r = c.getresponse()
        data = r.read()
        c.close()
        return r.status, (json.loads(data) if data else None)

    def wait_for_socket(self):
        for _ in range(100):
            if os.path.exists(self.sock):
                return
            time.sleep(0.05)
        self.fail('the bridge made no socket')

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


if __name__ == '__main__':
    unittest.main()
