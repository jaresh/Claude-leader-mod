"""Tests for ./setup.sh, standard library only: python3 -m unittest discover -s tests

Each runs in a throwaway HOME with a stand-in `claude` on PATH that records how
it was called, and the vault backend, so nothing real is installed or stored.
"""
import importlib.util, json, os, shutil, stat, subprocess, sys, tempfile, unittest
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SETUP = os.path.join(ROOT, 'setup.sh')

FAKE_CLAUDE = r'''#!/usr/bin/env python3
import json, os, sys
with open(os.environ['FAKE_LOG'], 'a') as f:
    f.write(json.dumps(sys.argv[1:]) + '\n')
'''


def load_setup():
    spec = importlib.util.spec_from_file_location('jobdesk_setup', os.path.join(ROOT, 'tools', 'setup.py'))
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


class Base(unittest.TestCase):
    def setUp(self):
        self.home = tempfile.mkdtemp(prefix='jds-')
        self.bin = os.path.join(self.home, 'tools-bin')
        self.out = os.path.join(self.home, 'out-bin')
        self.log = os.path.join(self.home, 'claude.log')
        os.makedirs(self.bin)
        self.tool('claude', FAKE_CLAUDE)
        # PATH holds only this folder: the stand-in claude, and links to exactly the real tools allowed.
        # (A system folder would bring every tool in it, a real claude or copilot included.)
        for t in ('python3', 'git', 'bash', 'env', 'dirname'):
            os.symlink(shutil.which(t), os.path.join(self.bin, t))
        self.env = {
            'HOME': self.home,
            'PATH': self.bin,
            'FAKE_LOG': self.log,
            'JOBDESK_CRED_BACKEND': 'vault',
        }

    def tearDown(self):
        shutil.rmtree(self.home, ignore_errors=True)

    def tool(self, name, text='#!/bin/sh\nexit 0\n'):
        path = os.path.join(self.bin, name)
        with open(path, 'w') as f:
            f.write(text)
        os.chmod(path, 0o755)

    def setup_sh(self, *argv):
        return subprocess.run([SETUP, '--bin-dir', self.out, *argv], capture_output=True, text=True, env=self.env, stdin=subprocess.DEVNULL, timeout=120)

    def calls(self):
        if not os.path.exists(self.log):
            return []
        with open(self.log) as f:
            return [json.loads(l) for l in f]

    def config(self):
        with open(os.path.join(self.home, '.claude', 'jobdesk', 'config.json')) as f:
            return json.load(f)


class Setup(Base):
    def test_one_command_sets_up_the_leader(self):
        r = self.setup_sh('--yes')
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        # The launcher: Claude Code with both mods from this folder, passing its arguments on.
        launcher = os.path.join(self.out, 'claude-leader')
        self.assertTrue(os.stat(launcher).st_mode & stat.S_IXUSR)
        with open(launcher) as f:
            text = f.read()
        # It starts the leader in this folder, wherever it is run from.
        self.assertIn(f'cd "{ROOT}" || exit 1\nexec claude --plugin-dir "{ROOT}/mods/jobdesk" --plugin-dir "{ROOT}/mods/reviewdesk" "$@"', text)
        # The config, with no Copilot section when Copilot is not installed.
        c = self.config()
        self.assertEqual(c['budgets'], {'claude': {'daily': 0, 'monthly': 0}, 'switchAt': 0.7})
        self.assertEqual(c['parallel'], {'claude': 3})
        self.assertEqual(c['leader'], {'model': 'claude-haiku-5-5', 'effort': 'medium', 'compactAt': 140000, 'idleMinutes': 5})
        self.assertEqual((c['worktrees'], c['digest'], c['env']), (True, '18:00', {}))
        self.assertEqual(stat.S_IMODE(os.stat(os.path.join(self.home, '.claude', 'jobdesk')).st_mode), 0o700)
        # Both mods were validated; nothing was installed for every session.
        self.assertEqual(self.calls(), [['plugin', 'validate', f'{ROOT}/mods/jobdesk'], ['plugin', 'validate', f'{ROOT}/mods/reviewdesk']])
        self.assertIn('Copilot CLI not found', r.stdout)
        self.assertIn('is not on your PATH', r.stdout)

    def test_with_copilot_installed_its_limits_and_slots_are_set_up(self):
        self.tool('copilot')
        self.assertEqual(self.setup_sh('--yes').returncode, 0)
        c = self.config()
        self.assertEqual(c['budgets']['copilot'], {'monthly': 0, 'creditUsd': 0.01})
        self.assertEqual(c['parallel'], {'claude': 3, 'copilot': 2})

    def test_a_second_run_keeps_the_config_and_reconfigure_keeps_your_values(self):
        self.setup_sh('--yes')
        path = os.path.join(self.home, '.claude', 'jobdesk', 'config.json')
        c = self.config()
        c['budgets']['claude']['daily'] = 30
        c['env'] = {'JIRA_URL': 'https://acme.atlassian.net'}
        c['mine'] = 'kept'
        with open(path, 'w') as f:
            json.dump(c, f)
        r = self.setup_sh('--yes')
        self.assertIn('kept as it is', r.stdout)
        self.assertEqual(self.config(), c)
        # Asked again (here with the defaults, which are your answers): your values and your own keys stay.
        self.setup_sh('--yes', '--reconfigure')
        again = self.config()
        self.assertEqual((again['budgets']['claude']['daily'], again['env'], again['mine']), (30, {'JIRA_URL': 'https://acme.atlassian.net'}, 'kept'))

    def test_global_installs_for_every_session_and_uninstall_takes_it_back(self):
        self.assertEqual(self.setup_sh('--yes', '--global').returncode, 0)
        calls = self.calls()
        self.assertIn(['plugin', 'marketplace', 'add', ROOT], calls)
        self.assertIn(['plugin', 'install', 'jobdesk@claude-leader-mod', '--scope', 'user'], calls)
        self.assertIn(['plugin', 'install', 'reviewdesk@claude-leader-mod', '--scope', 'user'], calls)
        r = self.setup_sh('--uninstall', '--global')
        self.assertEqual(r.returncode, 0)
        self.assertFalse(os.path.exists(os.path.join(self.out, 'claude-leader')))
        self.assertIn(['plugin', 'uninstall', 'jobdesk@claude-leader-mod'], self.calls())
        self.assertIn(['plugin', 'marketplace', 'remove', 'claude-leader-mod'], self.calls())
        # The config is the user's: uninstall leaves it.
        self.assertTrue(os.path.exists(os.path.join(self.home, '.claude', 'jobdesk', 'config.json')))

    def test_without_claude_it_says_what_is_missing_and_installs_nothing(self):
        os.remove(os.path.join(self.bin, 'claude'))
        r = self.setup_sh('--yes')
        self.assertEqual(r.returncode, 1)
        self.assertIn('✗ claude not found', r.stdout)
        self.assertIn('Install what is missing above', r.stdout)
        self.assertFalse(os.path.exists(os.path.join(self.out, 'claude-leader')))
        self.assertFalse(os.path.exists(os.path.join(self.home, '.claude', 'jobdesk', 'config.json')))

    def test_without_python_the_wrapper_says_so(self):
        os.remove(os.path.join(self.bin, 'python3'))
        r = subprocess.run([os.path.join(self.bin, 'bash'), SETUP], capture_output=True, text=True, env=self.env)
        self.assertEqual(r.returncode, 1)
        self.assertIn('python3 not found', r.stderr)


class Projects(Base):
    """Projects added at setup: a project file in the leader's projects/, onboarded when the leader starts."""

    def setUp(self):
        super().setUp()
        self.made = []

    def tearDown(self):
        # The projects folder is the leader repo's own: remove only what a test added.
        for name in self.made:
            shutil.rmtree(os.path.join(ROOT, 'projects', name), ignore_errors=True)
        super().tearDown()

    def project(self, name):
        with open(os.path.join(ROOT, 'projects', name, 'project.json')) as f:
            return json.load(f)

    def test_projects_are_added_once_each_and_unknown_folders_refused(self):
        work = os.path.join(self.home, 'work')
        for d in ('Invoice App', 'zz-jobdesk-test-shop'):
            os.makedirs(os.path.join(work, d))
        app = os.path.join(work, 'Invoice App')
        shop = os.path.join(work, 'zz-jobdesk-test-shop')
        self.made += ['invoice-app', 'zz-jobdesk-test-shop']
        r = self.setup_sh('--yes', '--project', app, '--project', shop, '--project', os.path.join(work, 'nope'))
        self.assertEqual(r.returncode, 1, r.stdout)  # the missing folder is a problem worth the exit code
        self.assertEqual(self.project('invoice-app'), {'path': os.path.realpath(app), 'onboarding': 'pending'})
        self.assertEqual(self.project('zz-jobdesk-test-shop')['path'], os.path.realpath(shop))
        self.assertIn('no such folder', r.stdout)
        again = self.setup_sh('--yes', '--project', app)
        self.assertIn('invoice-app: already a project', again.stdout)
        self.assertFalse(any(n.startswith('invoice-app-') for n in os.listdir(os.path.join(ROOT, 'projects'))))

    def test_the_names_match_the_leaders(self):
        m = load_setup()
        cases = [('/work/my-app', 'my-app'), ('/work/My App/', 'my-app'), ('/work/API_server.v2', 'api-server-v2'), ('/work/2048-game', 'p-2048-game'), ('/work/___', 'project')]
        for path, want in cases:
            self.assertEqual((path, m.project_name(path)), (path, want))


class Systems(Base):
    """Setting up a system: its URL and email into the config, its token into the credential store, typed hidden."""

    def test_settings_go_to_the_config_and_secrets_to_the_store(self):
        m = load_setup()
        self.assertEqual(m.needs_of(os.path.join(ROOT, 'mods', 'jobdesk', 'toolbox', 'jira.json')), ['JIRA_URL', 'JIRA_EMAIL', 'JIRA_TOKEN'])
        self.assertEqual([n for n in ['JIRA_URL', 'JIRA_EMAIL', 'JIRA_TOKEN', 'X_API_KEY', 'DB_PASSWORD', 'TOKEN_URL'] if m.SECRET.search(n)], ['JIRA_TOKEN', 'X_API_KEY', 'DB_PASSWORD'])
        with mock.patch.dict(os.environ, self.env, clear=True):
            s = m.Setup(mock.Mock(yes=False, reconfigure=False, bin_dir=self.out))
            s.ask_ok = True
            config = {'env': {}}
            os.makedirs(s.dir, exist_ok=True)
            answers = iter(['y', 'https://acme.atlassian.net', 'me@example.com', 'n', 'n', 'n'])
            with mock.patch('builtins.input', lambda prompt='': next(answers)), mock.patch.object(m.getpass, 'getpass', lambda prompt='': 's3cr3t-token'):
                s.connect_systems(config)
            self.assertEqual(self.config()['env'], {'JIRA_URL': 'https://acme.atlassian.net', 'JIRA_EMAIL': 'me@example.com'})
            self.assertNotIn('s3cr3t-token', json.dumps(self.config()))
            got = subprocess.run([sys.executable, s.cred, 'get', 'JIRA_TOKEN'], capture_output=True, text=True, env=self.env)
            self.assertEqual(got.stdout, 's3cr3t-token')


if __name__ == '__main__':
    unittest.main()
