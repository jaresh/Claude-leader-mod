"""Tests for ./setup.sh and ./foreman, standard library only: python3 -m unittest discover -s tests

Each runs with a throwaway HOME and leader folder (setup's hidden --root), a stand-in
`claude` on PATH that records how it was called, so nothing real is installed or stored.
"""
import importlib.util, json, os, shutil, stat, subprocess, sys, tempfile, unittest
from unittest import mock

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SETUP = os.path.join(REPO, 'setup.sh')
FOREMAN = os.path.join(REPO, 'foreman')
ALIAS = os.path.join(REPO, 'leader')

FAKE_CLAUDE = r'''#!/usr/bin/env python3
import json, os, sys
with open(os.environ['FAKE_LOG'], 'a') as f:
    f.write(json.dumps({'argv': sys.argv[1:], 'cwd': os.getcwd()}) + '\n')
'''


def load_setup():
    spec = importlib.util.spec_from_file_location('jobdesk_setup', os.path.join(REPO, 'tools', 'setup.py'))
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix='jds-')
        self.home = os.path.join(self.tmp, 'home')
        self.root = os.path.join(self.tmp, 'leader')
        self.bin = os.path.join(self.tmp, 'bin')
        self.log = os.path.join(self.tmp, 'claude.log')
        for d in (self.home, self.root, self.bin):
            os.makedirs(d)
        self.tool('claude', FAKE_CLAUDE)
        # PATH holds only this folder: the stand-in claude, and links to exactly the real tools allowed.
        # (A system folder would bring every tool in it, a real claude or copilot included.)
        for t in ('python3', 'git', 'bash', 'env', 'dirname'):
            os.symlink(shutil.which(t), os.path.join(self.bin, t))
        self.env = {'HOME': self.home, 'PATH': self.bin, 'FAKE_LOG': self.log, 'JOBDESK_CRED_BACKEND': 'vault'}

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def tool(self, name, text='#!/bin/sh\nexit 0\n'):
        path = os.path.join(self.bin, name)
        with open(path, 'w') as f:
            f.write(text)
        os.chmod(path, 0o755)

    def setup_sh(self, *argv):
        return subprocess.run([SETUP, '--root', self.root, *argv], capture_output=True, text=True, env=self.env, stdin=subprocess.DEVNULL, timeout=120)

    def calls(self):
        if not os.path.exists(self.log):
            return []
        with open(self.log) as f:
            return [json.loads(l) for l in f]

    def read(self, *parts):
        with open(os.path.join(self.root, *parts)) as f:
            return json.load(f)


class Setup(Base):
    def test_one_command_sets_up_the_leader_in_its_folder_and_nothing_outside(self):
        r = self.setup_sh('--yes')
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        c = self.read('local', 'config.json')
        self.assertEqual(c['budgets'], {'claude': {'daily': 0, 'monthly': 0}, 'switchAt': 0.7})
        self.assertEqual(c['parallel'], {'claude': 3})
        self.assertEqual(c['leader'], {'model': 'claude-haiku-5-5', 'effort': 'medium', 'compactAt': 90000, 'idleMinutes': 5})
        self.assertEqual((c['worktrees'], c['digest'], c['env']), (True, '18:00', {}))
        self.assertEqual(stat.S_IMODE(os.stat(os.path.join(self.root, 'local')).st_mode), 0o700)
        # Nothing was written to HOME, and nothing was installed into Claude Code: both mods were only validated.
        self.assertEqual(os.listdir(self.home), [])
        self.assertEqual([c['argv'] for c in self.calls()], [['plugin', 'validate', f'{REPO}/mods/jobdesk'], ['plugin', 'validate', f'{REPO}/mods/reviewdesk']])
        self.assertIn('./foreman', r.stdout)
        self.assertIn('credential store: an encrypted file, local/vault.json', r.stdout)

    def test_with_copilot_installed_its_limits_and_slots_are_set_up(self):
        self.tool('copilot')
        self.assertEqual(self.setup_sh('--yes').returncode, 0)
        c = self.read('local', 'config.json')
        self.assertEqual(c['budgets']['copilot'], {'monthly': 0, 'creditUsd': 0.01})
        self.assertEqual(c['parallel'], {'claude': 3, 'copilot': 2})
        # --yes asks nothing: each difficulty gets the Claude model a Claude job of it runs on.
        self.assertEqual(c['copilot'], {'models': {'simple': 'claude-haiku-5.5', 'normal': 'claude-sonnet-5.5', 'hard': 'claude-opus-5.5'}})
        self.assertEqual(load_setup().COPILOT_MODELS, c['copilot']['models'])

    def test_setup_and_jobdesk_give_copilot_the_same_model_per_difficulty(self):
        with open(os.path.join(REPO, 'mods', 'jobdesk', 'hooks', 'register.tsx')) as f:
            line = next(l for l in f if l.startswith('export const COPILOT_DIFFICULTY_MODEL'))
        for difficulty, model in load_setup().COPILOT_MODELS.items():
            self.assertIn(f"{difficulty}: '{model}'", line)

    def test_without_copilot_no_copilot_section_is_written(self):
        self.assertEqual(self.setup_sh('--yes').returncode, 0)
        self.assertNotIn('copilot', self.read('local', 'config.json'))

    def test_it_asks_the_copilot_model_for_each_difficulty_and_keeps_an_off_switch(self):
        m = load_setup()
        with mock.patch.dict(os.environ, self.env, clear=True):
            s = m.Setup(mock.Mock(yes=False, reconfigure=True, root=self.root, project=None))
            s.ask_ok, s.copilot = True, True
            os.makedirs(s.local, exist_ok=True)
            with open(s.config_path, 'w') as f:
                json.dump({'copilot': {'enabled': False, 'models': {'hard': 'claude-opus-4.5'}}}, f)
            # Claude daily, Claude monthly, Copilot monthly; then simple, normal, hard (Enter keeps the one set); then the leader's model.
            answers = iter(['30', '500', '400', 'auto', '', '', ''])
            with mock.patch('builtins.input', lambda prompt='': next(answers)):
                s.write_config()
            c = self.read('local', 'config.json')
            # simple: typed auto; normal: Enter takes the default; hard: Enter keeps the one already set.
            self.assertEqual(c['copilot'], {'enabled': False, 'models': {'simple': 'auto', 'normal': 'claude-sonnet-5.5', 'hard': 'claude-opus-4.5'}})
            self.assertEqual(c['budgets']['copilot']['monthly'], 400)

    def test_a_second_run_keeps_the_config_and_reconfigure_keeps_your_values(self):
        self.setup_sh('--yes')
        c = self.read('local', 'config.json')
        c['budgets']['claude']['daily'] = 30
        c['env'] = {'JIRA_URL': 'https://acme.atlassian.net'}
        c['mine'] = 'kept'
        with open(os.path.join(self.root, 'local', 'config.json'), 'w') as f:
            json.dump(c, f)
        self.assertIn('kept as it is', self.setup_sh('--yes').stdout)
        self.assertEqual(self.read('local', 'config.json'), c)
        self.setup_sh('--yes', '--reconfigure')
        again = self.read('local', 'config.json')
        self.assertEqual((again['budgets']['claude']['daily'], again['env'], again['mine']), (30, {'JIRA_URL': 'https://acme.atlassian.net'}, 'kept'))

    def test_what_an_earlier_version_kept_is_copied_in_once(self):
        old = os.path.join(self.home, '.claude', 'jobdesk')
        os.makedirs(os.path.join(old, 'tools'))
        for name, text in (('config.json', '{"budgets": {"claude": {"daily": 30}}}'), ('tools.json', '{"tools": []}'), ('tools/mine.json', '{"tools": []}')):
            with open(os.path.join(old, name), 'w') as f:
                f.write(text)
        r = self.setup_sh('--yes')
        self.assertIn('copied from ~/.claude/jobdesk into local/: config.json, tools.json, tools', r.stdout)
        self.assertEqual(self.read('local', 'config.json'), {'budgets': {'claude': {'daily': 30}}})
        self.assertTrue(os.path.exists(os.path.join(self.root, 'local', 'tools', 'mine.json')))
        self.assertTrue(os.path.exists(os.path.join(old, 'config.json')))  # the old folder stays
        self.assertNotIn('copied from', self.setup_sh('--yes').stdout)

    def test_without_claude_it_says_what_is_missing_and_writes_nothing(self):
        os.remove(os.path.join(self.bin, 'claude'))
        r = self.setup_sh('--yes')
        self.assertEqual(r.returncode, 1)
        self.assertIn('✗ claude not found', r.stdout)
        self.assertEqual(os.listdir(self.root), [])

    def test_without_python_the_wrapper_says_so(self):
        os.remove(os.path.join(self.bin, 'python3'))
        r = subprocess.run([os.path.join(self.bin, 'bash'), SETUP], capture_output=True, text=True, env=self.env)
        self.assertEqual(r.returncode, 1)
        self.assertIn('python3 not found', r.stderr)


class Leader(Base):
    """./foreman starts Claude Code in the leader's folder, with both mods from it, wherever it is run from."""

    def copy(self, with_config):
        # A copy of the launcher in a leader folder of the test's own: the repo's local/ is the user's.
        root = os.path.join(self.tmp, 'repo')
        os.makedirs(os.path.join(root, 'local'))
        shutil.copy(FOREMAN, root)
        shutil.copy(ALIAS, root)
        if with_config:
            with open(os.path.join(root, 'local', 'config.json'), 'w') as f:
                f.write('{}')
        return root

    def test_it_starts_claude_in_its_folder_once_set_up(self):
        root = self.copy(with_config=False)
        r = subprocess.run([os.path.join(root, 'foreman')], capture_output=True, text=True, env=self.env, cwd=self.tmp)
        self.assertEqual(r.returncode, 1)
        self.assertIn('run ./setup.sh here first', r.stderr)
        self.assertEqual(self.calls(), [])
        with open(os.path.join(root, 'local', 'config.json'), 'w') as f:
            f.write('{}')
        r = subprocess.run([os.path.join(root, 'leader'), '--continue'], capture_output=True, text=True, env=self.env, cwd=self.home)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.calls(), [{'argv': ['--plugin-dir', f'{root}/mods/jobdesk', '--plugin-dir', f'{root}/mods/reviewdesk', '--continue'], 'cwd': root}])

    def test_the_old_name_still_starts_it(self):
        root = self.copy(with_config=True)
        r = subprocess.run([os.path.join(root, 'leader')], capture_output=True, text=True, env=self.env, cwd=self.home)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.calls(), [{'argv': ['--plugin-dir', f'{root}/mods/jobdesk', '--plugin-dir', f'{root}/mods/reviewdesk'], 'cwd': root}])


class Projects(Base):
    """Projects added at setup: a project file in projects/, onboarded when the leader starts."""

    def project(self, name):
        return self.read('projects', name, 'project.json')

    def test_folders_are_added_once_each_and_unknown_folders_refused(self):
        work = os.path.join(self.tmp, 'work')
        app, shop = os.path.join(work, 'Invoice App'), os.path.join(work, 'shop')
        os.makedirs(app)
        os.makedirs(shop)
        r = self.setup_sh('--yes', '--project', app, '--project', shop, '--project', os.path.join(work, 'nope'))
        self.assertEqual(r.returncode, 1, r.stdout)  # the missing folder is a problem worth the exit code
        self.assertEqual(self.project('invoice-app'), {'path': os.path.realpath(app), 'onboarding': 'pending'})
        self.assertEqual(self.project('shop')['path'], os.path.realpath(shop))
        self.assertIn('no such folder', r.stdout)
        again = self.setup_sh('--yes', '--project', app)
        self.assertIn('invoice-app: already a project', again.stdout)
        self.assertEqual(sorted(os.listdir(os.path.join(self.root, 'projects'))), ['invoice-app', 'shop'])
        # Another folder of the same name gets a name of its own.
        other = os.path.join(self.tmp, 'elsewhere', 'shop')
        os.makedirs(other)
        self.setup_sh('--yes', '--project', other)
        self.assertEqual(self.project('shop-2')['path'], os.path.realpath(other))

    def test_a_git_url_is_cloned_into_repos(self):
        origin = os.path.join(self.tmp, 'origin', 'billing.git')
        subprocess.run(['git', 'init', '-q', '--bare', origin], check=True)
        r = self.setup_sh('--yes', '--project', f'file://{origin}')
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        into = os.path.join(self.root, 'repos', 'billing')
        self.assertTrue(os.path.isdir(os.path.join(into, '.git')))
        self.assertEqual(self.project('billing'), {'path': os.path.realpath(into), 'onboarding': 'pending'})
        bad = self.setup_sh('--yes', '--project', f'file://{self.tmp}/none.git')
        self.assertIn('could not clone', bad.stdout)

    def test_the_names_match_the_leaders(self):
        m = load_setup()
        cases = [('/work/my-app', 'my-app'), ('/work/My App/', 'my-app'), ('/work/API_server.v2', 'api-server-v2'), ('/work/2048-game', 'p-2048-game'), ('/work/___', 'project')]
        for path, want in cases:
            self.assertEqual((path, m.project_name(path)), (path, want))


class Systems(Base):
    """Setting up a system: its URL and email into the config, its token into the credential store, typed hidden."""

    def test_settings_go_to_the_config_and_secrets_to_the_store(self):
        m = load_setup()
        self.assertEqual(m.needs_of(os.path.join(REPO, 'mods', 'jobdesk', 'toolbox', 'jira.json')), ['JIRA_URL', 'JIRA_EMAIL', 'JIRA_TOKEN'])
        self.assertEqual([n for n in ['JIRA_URL', 'JIRA_EMAIL', 'JIRA_TOKEN', 'X_API_KEY', 'DB_PASSWORD', 'TOKEN_URL'] if m.SECRET.search(n)], ['JIRA_TOKEN', 'X_API_KEY', 'DB_PASSWORD'])
        with mock.patch.dict(os.environ, self.env, clear=True):
            s = m.Setup(mock.Mock(yes=False, reconfigure=False, root=self.root, project=None))
            s.ask_ok = True
            config = {'env': {}}
            os.makedirs(s.local, exist_ok=True)
            answers = iter(['y', 'https://acme.atlassian.net', 'me@example.com', 'n', 'n', 'n'])
            with mock.patch('builtins.input', lambda prompt='': next(answers)), mock.patch.object(m.getpass, 'getpass', lambda prompt='': 's3cr3t-token'):
                s.connect_systems(config)
            self.assertEqual(self.read('local', 'config.json')['env'], {'JIRA_URL': 'https://acme.atlassian.net', 'JIRA_EMAIL': 'me@example.com'})
            self.assertNotIn('s3cr3t-token', json.dumps(self.read('local', 'config.json')))
            # The token is in the leader's own store, in local/.
            self.assertEqual(s.cred_run('get', 'JIRA_TOKEN').stdout, 's3cr3t-token')
            self.assertTrue(os.path.exists(os.path.join(self.root, 'local', 'vault.json')))


if __name__ == '__main__':
    unittest.main()
