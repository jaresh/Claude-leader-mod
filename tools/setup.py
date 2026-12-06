#!/usr/bin/env python3
"""Sets up the leader in one go: ./setup.sh   Then, each morning: ./foreman

The leader lives in this repo and works on any project on disk. Everything it keeps
is here too, ignored by git: local/ (your config, tools, credential policy and vault,
run files, worktrees), projects/ (each project's setup and knowledge) and repos/
(projects cloned for it). Nothing is installed outside this folder.

  ./setup.sh                    check the machine, write your config, connect your systems, add projects (asking)
  ./setup.sh --project PATH|URL add a project without asking (repeat for more): a folder, or a git URL cloned into repos/
  ./setup.sh --yes              every default, asking nothing
  ./setup.sh --reconfigure      ask the config questions again (your answers are merged into the file)

A first run copies what an earlier version kept in ~/.claude/jobdesk into local/ (the old folder stays).
Python standard library only.
"""
import argparse, getpass, json, os, re, shutil, subprocess, sys

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MODS = ['jobdesk', 'reviewdesk']
SECRET = re.compile(r'_(TOKEN|KEY|SECRET|PASSWORD)$')
GIT_URL = re.compile(r'^(https?://|ssh://|git@|file://)')
# What an earlier version kept in ~/.claude/jobdesk, copied into local/ once.
CARRIED = ['config.json', 'tools.json', 'tools', 'credentials.json', 'credentials-index.json', 'vault.json', 'vault.key']
SYSTEMS = {  # the core toolbox files, and what each one is
    'jira.json': 'Jira',
    'search.json': 'Confluence (docs search)',
    'services.json': 'your service API',
    'tests.json': 'the test reporting service',
}


# A Copilot job's model by its difficulty, as jobdesk schedules it (COPILOT_DIFFICULTY_MODEL in mods/jobdesk/hooks/register.tsx).
COPILOT_MODELS = {'simple': 'claude-haiku-5.5', 'normal': 'claude-sonnet-5.5', 'hard': 'claude-opus-5.5'}


class Setup:
    def __init__(self, opts):
        self.o = opts
        self.root = os.path.realpath(opts.root)
        self.local = os.path.join(self.root, 'local')
        self.config_path = os.path.join(self.local, 'config.json')
        self.cred = os.path.join(REPO, 'mods', 'jobdesk', 'bin', 'jobdesk-cred')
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
        return self.ask(f'{question} (y/n)', 'y' if default else 'n').lower().startswith('y')

    def run(self, argv, **kw):
        return subprocess.run(argv, capture_output=True, text=True, **kw)

    def cred_run(self, *argv, **kw):
        """The credential helper, working in the leader's local/."""
        return self.run([sys.executable, self.cred, *argv], env={**os.environ, 'JOBDESK_DIR': self.local}, **kw)

    # ---- the steps

    def check_machine(self):
        print('Checking this machine')
        for tool, why, needed in (
            ('claude', 'Claude Code: the leader runs in it', True),
            ('python3', 'the credential store and the Copilot bridge', True),
            ('git', 'projects, worktrees for jobs that change code', True),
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
        for mod in MODS:
            if not shutil.which('claude'):
                break
            v = self.run(['claude', 'plugin', 'validate', os.path.join(REPO, 'mods', mod)])
            self.say('✓' if v.returncode == 0 else '✗', f'{mod} validates' if v.returncode == 0 else f'{mod} does not validate: {(v.stdout + v.stderr).strip().splitlines()[-1:]}')

    def carry_over(self):
        """What an earlier version kept in ~/.claude/jobdesk, copied into local/ where local/ lacks it."""
        old = os.path.join(os.path.expanduser('~'), '.claude', 'jobdesk')
        if os.path.realpath(old) == os.path.realpath(self.local) or not os.path.isdir(old):
            return
        copied = []
        for name in CARRIED:
            src, dst = os.path.join(old, name), os.path.join(self.local, name)
            if not os.path.exists(src) or os.path.exists(dst):
                continue
            os.makedirs(self.local, mode=0o700, exist_ok=True)
            (shutil.copytree if os.path.isdir(src) else shutil.copy2)(src, dst)
            copied.append(name)
        if copied:
            self.say('✓', f'copied from ~/.claude/jobdesk into local/: {", ".join(copied)} (the old folder stays)')

    def store_status(self):
        os.makedirs(self.local, mode=0o700, exist_ok=True)
        os.chmod(self.local, 0o700)
        b = self.cred_run('backend').stdout.strip() or '?'
        where = {'keychain': 'the macOS Keychain', 'secret': 'the Secret Service (your keyring)', 'vault': 'an encrypted file, local/vault.json'}.get(b, b)
        self.say('✓', f'credential store: {where}')

    def write_config(self):
        print('\nYour settings: local/config.json')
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
        copilot_cfg = self.copilot_models(config.get('copilot', {})) if self.copilot else config.get('copilot')
        leader = config.get('leader', {})
        leader = {
            'model': self.ask('Leader model ("" for the session\'s own)', leader.get('model', 'claude-haiku-5-5')),
            'effort': leader.get('effort', 'medium'),
            'compactAt': leader.get('compactAt', 90000),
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
            **({'copilot': copilot_cfg} if copilot_cfg is not None else {}),
        }
        self.save(config)
        self.say('✓', 'written' if not exists else 'updated')
        return config

    def copilot_models(self, copilot):
        """The Copilot model for each job difficulty: the same Claude models as Claude jobs, unless you name others."""
        models = dict(copilot.get('models', {}))
        print('  Copilot model for each job difficulty, as Claude jobs get Haiku, Sonnet or Opus (Enter keeps it; auto lets Copilot pick).')
        for difficulty, what in (('simple', 'a check, a lookup, a clear small fix'), ('normal', 'a usual fix or feature'), ('hard', 'unclear causes, design choices, wide changes')):
            models[difficulty] = self.ask(f'Copilot model for {difficulty} jobs ({what})', models.get(difficulty) or COPILOT_MODELS[difficulty]).strip() or COPILOT_MODELS[difficulty]
        return {**copilot, 'models': models}

    def save(self, config):
        os.makedirs(self.local, mode=0o700, exist_ok=True)
        tmp = self.config_path + '.tmp'
        with open(tmp, 'w') as f:
            json.dump(config, f, indent=2)
            f.write('\n')
        os.replace(tmp, self.config_path)

    def connect_systems(self, config):
        """For each core system: its plain settings into the config, its secrets into the credential store."""
        print('\nSystems the core tools reach (GitHub uses the gh login)')
        env = dict(config.get('env', {}))
        stored = set(self.cred_run('list').stdout.split())
        changed = False
        for file, label in SYSTEMS.items():
            names = needs_of(os.path.join(REPO, 'mods', 'jobdesk', 'toolbox', file))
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
                    r = self.cred_run('set', n, input=value)
                    self.say('✓' if r.returncode == 0 else '✗', f'{n} stored' if r.returncode == 0 else f'{n} not stored')
        if changed:
            self.save({**config, 'env': env})
            self.say('✓', 'settings saved in the config (secrets are only in the credential store)')

    def add_projects(self):
        """Projects for the leader: projects/<name>/project.json, onboarded at the leader's next start."""
        print('\nProjects the leader works on')
        root = os.path.join(self.root, 'projects')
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
        wanted = list(self.o.project or [])
        if self.ask_ok:
            print('  Projects to add: a folder, or a git URL to clone into repos/ (an empty line ends):')
            while True:
                got = self.ask('project')
                if not got:
                    break
                wanted.append(got)
        for raw in wanted:
            path = self.clone(raw) if GIT_URL.match(raw) else os.path.realpath(os.path.expanduser(raw))
            if path is None:
                continue
            if not os.path.isdir(path):
                self.say('✗', f'{raw}: no such folder')
                continue
            if path in known:
                self.say('✓', f'{known[path]}: already a project')
                continue
            name = project_name(path)
            base, n = name, 2
            while os.path.exists(os.path.join(root, name)):
                name, n = f'{base[:28]}-{n}', n + 1
            os.makedirs(os.path.join(root, name), exist_ok=True)
            with open(os.path.join(root, name, 'project.json'), 'w') as f:
                json.dump({'path': path, 'onboarding': 'pending'}, f, indent=2)
                f.write('\n')
            known[path] = name
            self.say('✓', f'{name}: {path} (the leader scans it and onboards it when it starts)')
        if not known:
            self.say('!', 'no projects yet: ./setup.sh --project <folder or git URL>, or ask the leader to add one')

    def clone(self, url):
        """A project's repo cloned into repos/<name> in the leader's folder: its path, or None when it failed."""
        into = os.path.join(self.root, 'repos', project_name(re.sub(r'\.git$', '', url.rstrip('/'))))
        if os.path.isdir(into):
            return into
        os.makedirs(os.path.dirname(into), exist_ok=True)
        r = self.run(['git', 'clone', url, into])
        if r.returncode != 0:
            self.say('✗', f'{url}: could not clone ({(r.stderr.strip().splitlines() or ["?"])[-1]})')
            return None
        self.say('✓', f'cloned {url} into repos/{os.path.basename(into)}')
        return into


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
    p = argparse.ArgumentParser(description='Sets up the leader: ./setup.sh, then ./foreman')
    p.add_argument('--yes', action='store_true', help='take every default, ask nothing')
    p.add_argument('--reconfigure', action='store_true', help='ask the config questions again')
    p.add_argument('--project', action='append', metavar='PATH|URL', help='a project to add: a folder, or a git URL cloned into repos/ (repeat for more)')
    p.add_argument('--root', default=REPO, help=argparse.SUPPRESS)  # where local/, projects/ and repos/ go: the repo (tests use another)
    o = p.parse_args(argv)
    s = Setup(o)
    s.check_machine()
    if not shutil.which('claude') or not shutil.which('git'):
        print('\nInstall what is missing above, then run ./setup.sh again.')
        return 1
    s.carry_over()
    s.store_status()
    config = s.write_config()
    s.connect_systems(config)
    s.add_projects()
    print(f'\n{"Done" if not s.problems else f"Done, with {s.problems} problem(s) above"}. Start the leader from this folder, each morning:')
    print('  ./foreman')
    print('Then: /foreman-doctor checks everything from inside; "add the project ~/work/app" or /foreman-projects add <path or URL> adds one;')
    print('"on app, find out why invoices are slow" delegates a job.')
    return 0 if not s.problems else 1


if __name__ == '__main__':
    sys.exit(main())
