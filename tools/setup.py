#!/usr/bin/env python3
"""Sets up the lead session in one go: ./setup.sh

The leader lives in this folder and works on any project on disk: each project's
setup and knowledge are kept here, under projects/<name>/ (ignored by git).

  ./setup.sh               check the machine, write your config, add projects (asking a few questions), install `claude-leader`
  ./setup.sh --project PATH  add a project without asking (repeat for more); its onboarding job runs at the leader's first start
  ./setup.sh --yes         the same with every default, asking nothing
  ./setup.sh --global      also install jobdesk and reviewdesk into every Claude Code session
  ./setup.sh --reconfigure ask the config questions again (your answers are merged into the file)
  ./setup.sh --uninstall   remove `claude-leader` (and the global install); your config and credentials stay
  options: --bin-dir DIR (where claude-leader goes; ~/.local/bin)

`claude-leader` starts the leader in this folder, from anywhere, with the two mods loaded from it: `git pull` updates them.
Plain `claude` sessions are left as they are unless you pass --global.
Python standard library only.
"""
import argparse, getpass, json, os, re, shutil, subprocess, sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MODS = ['jobdesk', 'reviewdesk']
MARKETPLACE = 'claude-leader-mod'
SECRET = re.compile(r'_(TOKEN|KEY|SECRET|PASSWORD)$')
SYSTEMS = {  # the core toolbox files, and what each one is
    'jira.json': 'Jira',
    'search.json': 'Confluence (docs search)',
    'services.json': 'your service API',
    'tests.json': 'the test reporting service',
}


class Setup:
    def __init__(self, opts):
        self.o = opts
        self.home = os.path.expanduser('~')
        self.dir = os.path.join(self.home, '.claude', 'jobdesk')
        self.config_path = os.path.join(self.dir, 'config.json')
        self.cred = os.path.join(ROOT, 'mods', 'jobdesk', 'bin', 'jobdesk-cred')
        self.problems = 0
        self.ask_ok = not opts.yes and sys.stdin.isatty()

    # ---- output and questions

    def say(self, mark, text):
        print(f'{mark} {text}', flush=True)
        if mark == '✗':
            self.problems += 1

    def ask(self, question, default=''):
        if not self.ask_ok:
            return default
        got = input(f'  {question}{f" [{default}]" if default else ""}: ').strip()
        return got or default

    def ask_number(self, question, default):
        while True:
            got = self.ask(question, str(default))
            try:
                value = float(got)
                if value >= 0:
                    return int(value) if value == int(value) else value
            except ValueError:
                pass
            print('  a number of dollars, 0 for none')

    def yes(self, question, default=False):
        got = self.ask(f'{question} (y/n)', 'y' if default else 'n').lower()
        return got.startswith('y')

    def run(self, argv, **kw):
        return subprocess.run(argv, capture_output=True, text=True, **kw)

    # ---- the steps

    def check_machine(self):
        print('Checking this machine')
        for tool, why, needed in (
            ('claude', 'Claude Code: the leader runs in it', True),
            ('python3', 'the credential store and the Copilot bridge', True),
            ('git', 'worktrees for jobs that change code', True),
            ('gh', 'the GitHub tools', False),
            ('curl', 'http tools (Jira, Confluence, service APIs)', False),
            ('jq', 'trimming http tool answers', False),
            ('rg', 'code search (git grep otherwise)', False),
        ):
            if shutil.which(tool):
                self.say('✓', f'{tool}: {why}')
            else:
                self.say('✗' if needed else '!', f'{tool} not found: needed for {why}')
        self.copilot = bool(shutil.which('copilot'))
        self.say('✓' if self.copilot else '!', 'Copilot CLI found: jobs can run on Copilot too' if self.copilot else 'Copilot CLI not found: jobs run on Claude only')
        b = self.run([sys.executable, self.cred, 'backend'])
        backend = b.stdout.strip() or '?'
        where = {'keychain': 'the macOS Keychain', 'secret': 'the Secret Service (your keyring)', 'vault': 'an encrypted file, ~/.claude/jobdesk/vault.json'}.get(backend, backend)
        self.say('✓', f'credential store: {where}')
        self.backend = backend
        for mod in MODS:
            v = self.run(['claude', 'plugin', 'validate', os.path.join(ROOT, 'mods', mod)]) if shutil.which('claude') else None
            if v is None:
                continue
            ok = v.returncode == 0
            self.say('✓' if ok else '✗', f'{mod} validates' if ok else f'{mod} does not validate: {(v.stdout + v.stderr).strip().splitlines()[-1:]}')

    def write_config(self):
        print('\nYour settings: ~/.claude/jobdesk/config.json')
        exists = os.path.exists(self.config_path)
        config = {}
        if exists:
            with open(self.config_path) as f:
                config = json.load(f)
            if not self.o.reconfigure:
                self.say('✓', 'kept as it is (--reconfigure asks again)')
                return config
        budgets = config.get('budgets', {})
        claude = budgets.get('claude', {})
        print('  Spend limits in dollars, so the leader moves jobs between Claude and Copilot (0 = no limit).')
        claude = {**claude, 'daily': self.ask_number('Claude: daily limit', claude.get('daily', 0)), 'monthly': self.ask_number('Claude: monthly limit', claude.get('monthly', 0))}
        budgets = {**budgets, 'claude': claude, 'switchAt': budgets.get('switchAt', 0.7)}
        if self.copilot:
            copilot = budgets.get('copilot', {})
            print('  Copilot counts AI credits; a credit is $0.01 unless you set creditUsd (40,000 credits = $400).')
            budgets['copilot'] = {**copilot, 'monthly': self.ask_number('Copilot: monthly limit in dollars', copilot.get('monthly', 0)), 'creditUsd': copilot.get('creditUsd', 0.01)}
        leader = config.get('leader', {})
        leader = {
            'model': self.ask('Leader model ("" for the session\'s own)', leader.get('model', 'claude-haiku-5-5')),
            'effort': leader.get('effort', 'medium'),
            'compactAt': leader.get('compactAt', 140000),
            'idleMinutes': leader.get('idleMinutes', 5),
        }
        config = {
            **config,
            'budgets': budgets,
            'parallel': config.get('parallel', {'claude': 3, **({'copilot': 2} if self.copilot else {})}),
            'leader': leader,
            'worktrees': config.get('worktrees', True),
            'digest': config.get('digest', '18:00'),
            'env': config.get('env', {}),
        }
        self.save(config)
        self.say('✓', 'written' if not exists else 'updated')
        return config

    def save(self, config):
        os.makedirs(self.dir, mode=0o700, exist_ok=True)
        tmp = self.config_path + '.tmp'
        with open(tmp, 'w') as f:
            json.dump(config, f, indent=2)
            f.write('\n')
        os.replace(tmp, self.config_path)

    def connect_systems(self, config):
        """For each core system: its plain settings into the config, its secrets into the credential store."""
        print('\nSystems the core tools reach (GitHub uses the gh login)')
        env = dict(config.get('env', {}))
        stored = set(self.run([sys.executable, self.cred, 'list']).stdout.split())
        changed = False
        for file, label in SYSTEMS.items():
            names = needs_of(os.path.join(ROOT, 'mods', 'jobdesk', 'toolbox', file))
            settings = [n for n in names if not SECRET.search(n)]
            secrets = [n for n in names if SECRET.search(n)]
            missing = [n for n in settings if not env.get(n)] + [n for n in secrets if n not in stored]
            if not missing:
                self.say('✓', f'{label}: set up')
                continue
            if not self.ask_ok or not self.yes(f'Set up {label} now?'):
                self.say('!', f'{label}: not set up ({", ".join(missing)}); run ./setup.sh again to add it')
                continue
            for n in settings:
                if not env.get(n):
                    value = self.ask(n)
                    if value:
                        env[n] = value
                        changed = True
            for n in secrets:
                if n not in stored:
                    # Typed hidden, handed to the store on stdin: never on a command line, never in the config.
                    value = getpass.getpass(f'  {n} (hidden, goes into the credential store): ')
                    if not value:
                        self.say('!', f'{n} not stored: nothing typed')
                        continue
                    r = self.run([sys.executable, self.cred, 'set', n], input=value)
                    self.say('✓' if r.returncode == 0 else '✗', f'{n} stored' if r.returncode == 0 else f'{n} not stored')
        if changed:
            self.save({**config, 'env': env})
            self.say('✓', 'settings saved in the config (secrets are only in the credential store)')

    def add_projects(self):
        """Projects for the leader: projects/<name>/project.json, onboarded at the leader's next start."""
        print('\nProjects the leader works on')
        root = os.path.join(ROOT, 'projects')
        known = {}
        if os.path.isdir(root):
            for name in sorted(os.listdir(root)):
                try:
                    with open(os.path.join(root, name, 'project.json')) as f:
                        known[os.path.realpath(json.load(f)['path'])] = name
                except (OSError, ValueError, KeyError):
                    pass
        for path, name in known.items():
            self.say('✓', f'{name}: {path}')
        paths = list(self.o.project or [])
        if self.ask_ok:
            print('  Folders of projects to add, one per line (an empty line ends):')
            while True:
                got = self.ask('project folder')
                if not got:
                    break
                paths.append(got)
        for raw in paths:
            path = os.path.realpath(os.path.expanduser(raw))
            if not os.path.isdir(path):
                self.say('✗', f'{raw}: no such folder')
                continue
            if path in known:
                self.say('✓', f'{known[path]}: already a project')
                continue
            name = project_name(path)
            while os.path.exists(os.path.join(root, name)):
                name = f'{name[:28]}-{len(known) + 2}'
            os.makedirs(os.path.join(root, name), exist_ok=True)
            with open(os.path.join(root, name, 'project.json'), 'w') as f:
                json.dump({'path': path, 'onboarding': 'pending'}, f, indent=2)
                f.write('\n')
            known[path] = name
            self.say('✓', f'{name}: {path} (the leader scans it and onboards it when it starts)')
        if not known:
            self.say('!', 'no projects yet: add some with ./setup.sh --project PATH, or ask the leader to add one')

    def install_launcher(self):
        print('\nThe leader')
        os.makedirs(self.o.bin_dir, exist_ok=True)
        path = os.path.join(self.o.bin_dir, 'claude-leader')
        dirs = ' '.join(f'--plugin-dir "{os.path.join(ROOT, "mods", m)}"' for m in MODS)
        with open(path, 'w') as f:
            f.write(f'#!/usr/bin/env bash\n# Written by {os.path.join(ROOT, "setup.sh")}: the leader, in that folder, with jobdesk and reviewdesk from it.\ncd "{ROOT}" || exit 1\nexec claude {dirs} "$@"\n')
        os.chmod(path, 0o755)
        self.say('✓', f'claude-leader installed: {path}')
        on_path = os.path.realpath(self.o.bin_dir) in [os.path.realpath(p) for p in os.environ.get('PATH', '').split(os.pathsep) if p]
        if not on_path:
            self.say('!', f'{self.o.bin_dir} is not on your PATH: add it, or run {path} directly')

    def install_global(self):
        print('\nEvery Claude Code session (--global)')
        add = self.run(['claude', 'plugin', 'marketplace', 'add', ROOT])
        self.say('✓' if add.returncode == 0 else '✗', 'marketplace added: this folder' if add.returncode == 0 else f'marketplace not added: {(add.stdout + add.stderr).strip()[-200:]}')
        for mod in MODS:
            r = self.run(['claude', 'plugin', 'install', f'{mod}@{MARKETPLACE}', '--scope', 'user'])
            self.say('✓' if r.returncode == 0 else '✗', f'{mod} installed for every session' if r.returncode == 0 else f'{mod} not installed: {(r.stdout + r.stderr).strip()[-200:]}')

    def uninstall(self):
        path = os.path.join(self.o.bin_dir, 'claude-leader')
        if os.path.exists(path):
            os.remove(path)
            self.say('✓', f'removed {path}')
        if self.o.global_:
            for mod in MODS:
                self.run(['claude', 'plugin', 'uninstall', f'{mod}@{MARKETPLACE}'])
            self.run(['claude', 'plugin', 'marketplace', 'remove', MARKETPLACE])
            self.say('✓', 'global install removed')
        self.say('✓', 'your config (~/.claude/jobdesk/config.json) and credentials are kept')


def project_name(path):
    """As the mod names a project: lower case, dashes, a letter first."""
    base = os.path.basename(path.rstrip('/'))
    name = re.sub(r'[^a-z0-9-]+', '-', base.lower()).strip('-')
    name = re.sub(r'^(\d)', r'p-\1', name)[:31]
    return name if re.match(r'^[a-z][a-z0-9-]{0,30}$', name) else 'project'


def needs_of(path):
    """The variables a core tools file's tools need: their `needs` and the ${VAR}s in their requests."""
    with open(path) as f:
        data = json.load(f)
    names = []
    for t in data.get('tools', []):
        for n in list(t.get('needs', [])) + re.findall(r'\$\{([A-Z][A-Z0-9_]*)\}', json.dumps(t.get('request', {}))):
            if n not in names:
                names.append(n)
    return names


def main(argv=None):
    p = argparse.ArgumentParser(description='Sets up the lead session: ./setup.sh')
    p.add_argument('--yes', action='store_true', help='take every default, ask nothing')
    p.add_argument('--global', dest='global_', action='store_true', help='install the mods into every Claude Code session')
    p.add_argument('--reconfigure', action='store_true', help='ask the config questions again')
    p.add_argument('--uninstall', action='store_true', help='remove claude-leader (and the global install with --global)')
    p.add_argument('--bin-dir', default=os.path.join(os.path.expanduser('~'), '.local', 'bin'))
    p.add_argument('--project', action='append', metavar='PATH', help='a project folder to add (repeat for more)')
    o = p.parse_args(argv)
    s = Setup(o)
    if o.uninstall:
        s.uninstall()
        return 0
    s.check_machine()
    if not shutil.which('claude') or not shutil.which('git'):
        print('\nInstall what is missing above, then run ./setup.sh again.')
        return 1
    config = s.write_config()
    s.connect_systems(config)
    s.add_projects()
    s.install_launcher()
    if o.global_:
        s.install_global()
    print(f'\n{"Done" if not s.problems else f"Done, with {s.problems} problem(s) above"}. Start the leader, from anywhere:')
    print('  claude-leader')
    print('Then: /jobdesk doctor checks everything from inside; "add the project ~/work/app" or /project add <path> adds one;')
    print('"on app, find out why invoices are slow" delegates a job.')
    return 0 if not s.problems else 1


if __name__ == '__main__':
    sys.exit(main())
