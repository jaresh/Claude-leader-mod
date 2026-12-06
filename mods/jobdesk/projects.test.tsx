// Projects, the pure part: names, what a scan of a project's top folder finds,
// the project file, and what a worker on it reads first.

import { expect, test } from 'claude-code/testing'

import { applyKnowledge, breaksReadOnly, changesCheckout, learnedFacts, fitKnowledge, LEARNED_MAX, aboutOf, isProjectName, knowledgeOf, mergeWorkflows, pathsIn, STALE_COMMITS, staleOf, onboardingTask, parseProject, projectJson, projectName, projectSection, scanFacts, toolPrefix, withFacts } from './hooks/projects'

const scan = (files: Record<string, string>) => scanFacts(Object.keys(files), n => files[n])

test('a project name from a folder: lower case, dashes, a letter first', () => {
  const cases: [string, string][] = [
    ['/work/my-app', 'my-app'],
    ['/work/My App/', 'my-app'],
    ['/work/API_server.v2', 'api-server-v2'],
    ['/work/2048-game', 'p-2048-game'],
    ['/work/___', 'project'],
    ['/', 'project'],
  ]
  for (const [path, want] of cases) expect([path, projectName(path)]).toEqual([path, want])
  expect([isProjectName('app'), isProjectName('a'), isProjectName('App'), isProjectName('1app'), isProjectName('a'.repeat(32))]).toEqual([true, true, false, false, false])
  expect(toolPrefix('my-app')).toBe('my_app_')
})

test('a scan finds the language and the commands to test, build and lint', () => {
  expect(scan({ 'package.json': JSON.stringify({ scripts: { test: 'vitest', build: 'tsc', lint: 'eslint .' } }), 'tsconfig.json': '' })).toEqual({
    language: 'TypeScript',
    commands: { test: 'npm test', build: 'npm run build', lint: 'npm run lint' },
  })
  expect(scan({ 'package.json': JSON.stringify({ scripts: { test: 'jest' } }), 'pnpm-lock.yaml': '' })).toEqual({ language: 'JavaScript', commands: { test: 'pnpm run test' } })
  expect(scan({ 'package.json': '{}', 'yarn.lock': '' }).commands).toEqual({})
  expect(scan({ 'package.json': 'not json' })).toEqual({ commands: {} })
  expect(scan({ 'pyproject.toml': '[tool.pytest.ini_options]\n[tool.ruff]' })).toEqual({ language: 'Python', commands: { test: 'pytest', lint: 'ruff check .' } })
  expect(scan({ 'requirements.txt': 'x' })).toEqual({ language: 'Python', commands: { test: 'python -m unittest' } })
  expect(scan({ 'go.mod': '' })).toEqual({ language: 'Go', commands: { test: 'go test ./...', build: 'go build ./...', lint: 'go vet ./...' } })
  expect(scan({ 'Cargo.toml': '' }).commands.test).toBe('cargo test')
  expect(scan({ 'build.gradle.kts': '', gradlew: '' })).toEqual({ language: 'Kotlin', commands: { test: './gradlew test', build: './gradlew build' } })
  expect(scan({ 'App.sln': '' }).language).toBe('C#')
  // The project's own Makefile targets win over what the language suggests.
  expect(scan({ 'go.mod': '', Makefile: 'build:\n\tgo build\ntest:\n\tgo test -race ./...\n' }).commands).toEqual({ test: 'make test', build: 'make build', lint: 'go vet ./...' })
  expect(scan({ 'README.md': '# app\n\n[![ci](x)](y)\n\nAn app that   sends\ninvoices.\n\nMore.' }).about).toBe('An app that sends invoices.')
  expect(scan({})).toEqual({ commands: {} })
})

test("a README's summary: its first paragraph of prose, cut to 300 characters", () => {
  expect(aboutOf('# Title\n\n<img src=x>\n\n```sh\nnpm i\n```\n\nReal text here.')).toBe('Real text here.')
  expect(aboutOf('# Only a heading')).toBeUndefined()
  expect(aboutOf('x'.repeat(10) + ' ' + 'word '.repeat(100))!.length).toBe(300)
})

test('a project file: a usable folder required, facts checked, what the owner wrote kept over a scan', () => {
  expect(parseProject('app', JSON.stringify({ path: 'relative/app' }))).toBeUndefined()
  expect(parseProject('App', JSON.stringify({ path: '/work/app' }))).toBeUndefined()
  expect(parseProject('app', 'not json')).toBeUndefined()
  const p = parseProject('app', JSON.stringify({ path: '/work/app/', about: '  Invoices  ', commands: { test: 'make t', build: 7 }, onboarding: 'later', scannedAt: 5, extra: 1 }))!
  expect(p).toEqual({ name: 'app', path: '/work/app', about: 'Invoices', language: undefined, branch: undefined, commands: { test: 'make t' }, scannedAt: 5, onboarding: undefined })
  const scanned = withFacts(p, { language: 'Go', about: 'from the README', commands: { test: 'go test ./...', build: 'go build ./...' } }, 9)
  expect([scanned.about, scanned.language, scanned.commands, scanned.scannedAt]).toEqual(['Invoices', 'Go', { test: 'make t', build: 'go build ./...' }, 9])
  // The file never holds the knowledge or the workflows: they have files of their own.
  const json = JSON.parse(projectJson({ ...scanned, knowledge: 'k', workflows: {}, missing: true, onboarding: 'done' }))
  expect(Object.keys(json).sort()).toEqual(['about', 'commands', 'language', 'onboarding', 'path', 'scannedAt'])
})

test("a project's workflows go on top of the leader's: its kinds win, its lessons and auto-gates add", () => {
  const base = {
    kinds: { quick: { about: 'leader', phases: [{ name: 'A' }] } },
    guidance: { worker: { all: ['leader rule'] }, leader: ['lead'] },
    autoGates: [{ kind: 'k', phase: 'P', why: '', retro: 1, at: 1 }],
  }
  const project = {
    kinds: { quick: { about: 'project', phases: [{ name: 'B' }] } },
    guidance: { worker: { all: ['project rule'], implementation: ['use make'] }, leader: ['ignored'] },
    autoGates: [{ kind: 'k', phase: 'Q', why: '', retro: 2, at: 2 }],
  }
  const m = mergeWorkflows(base, project)
  expect(m.kinds!.quick!.about).toBe('project')
  expect(m.guidance).toEqual({ worker: { all: ['leader rule', 'project rule'], implementation: ['use make'] }, leader: ['lead'] })
  expect(m.autoGates!.map(g => g.phase)).toEqual(['P', 'Q'])
  expect(mergeWorkflows(base, undefined)).toBe(base)
})

test('what a worker on a project reads first, and the knowledge an onboarding job writes', () => {
  const p = { name: 'app', path: '/work/app', language: 'Go', branch: 'main', about: 'Invoices', commands: { test: 'make test' }, knowledge: 'k'.repeat(30) }
  expect(projectSection(p, 20)).toBe(`Project app, at /work/app (Go), default branch main.\nAbout: Invoices\nCommands: test: make test.\n\nWhat to know about app (its knowledge file):\n${'k'.repeat(20)}\n…(cut)`)
  expect(projectSection({ name: 'bare', path: '/b' })).toBe('Project bare, at /b.')
  expect(onboardingTask(p)).toContain('<project-knowledge>\n# app')
  expect(knowledgeOf('draft:\n<project-knowledge>\n# app\nIt sends invoices.\n</project-knowledge>\n<job-input type="review">ok</job-input>')).toBe('# app\nIt sends invoices.\n')
  expect(knowledgeOf('<project-knowledge>   </project-knowledge>')).toBeUndefined()
  expect(knowledgeOf('no block')).toBeUndefined()
})

test('accepted facts go under a Learned heading in knowledge.md: made when missing, never repeated, and a dropped one leaves the rest of the file', () => {
  const base = '# app\nInvoices live in billing/.\n'
  const one = applyKnowledge(base, { add: ['Prices are in billing/prices.go', 'Prices are in billing/prices.go'], remove: [] }).md
  expect(one).toBe('# app\nInvoices live in billing/.\n\n## Learned\n- Prices are in billing/prices.go\n')
  const two = applyKnowledge(one, { add: ['Tests run with make test', 'Prices are in billing/prices.go'], remove: [] }).md
  expect(two).toBe('# app\nInvoices live in billing/.\n\n## Learned\n- Prices are in billing/prices.go\n- Tests run with make test\n')
  // A fact is a bullet: plain prose is not dropped, and is reported as not found rather than counted.
  const three = applyKnowledge(two, { add: [], remove: ['Prices are in billing/prices.go', 'Invoices live in billing/.'] })
  expect(three).toEqual({ md: '# app\nInvoices live in billing/.\n\n## Learned\n- Tests run with make test\n', dropped: [], missing: ['Invoices live in billing/.'] })
  // A section after Learned is kept as it is, and a new fact goes in before it.
  const more = applyKnowledge('# app\n\n## Learned\n- old fact\n\n## Commands\n- make test\n', { add: ['new fact'], remove: ['old fact'] }).md
  expect(more).toBe('# app\n\n## Learned\n- new fact\n\n## Commands\n- make test\n')
})

test('Learned keeps a budget: past it the oldest facts make room, and are reported; other sections are untouched', () => {
  const full = `# app\n\n## Learned\n${Array.from({ length: LEARNED_MAX }, (_, i) => `- fact ${i + 1}`).join('\n')}\n\n## Commands\n- make test\n`
  const got = applyKnowledge(full, { add: ['new one', 'newer one'], remove: [] })
  expect(got.dropped).toEqual(['fact 1', 'fact 2'])
  expect(got.md).toContain(`- fact ${LEARNED_MAX}\n- new one\n- newer one\n\n## Commands\n- make test\n`)
  expect(got.md.split('\n').filter(l => l.startsWith('- fact') || l.includes('new')).length).toBe(LEARNED_MAX)
  // Dropping a weak fact in the same retro leaves room: nothing old goes.
  expect(applyKnowledge(full, { add: ['new one'], remove: ['fact 7'] }).dropped).toEqual([])
  // A smaller budget, as a caller may set.
  expect(applyKnowledge('## Learned\n- a\n- b\n', { add: ['c'], remove: [] }, 2)).toEqual({ md: '## Learned\n- b\n- c\n', dropped: ['a'], missing: [] })
})

test("a long knowledge file is cut before its Learned facts, which workers always see whole", () => {
  const learned = '## Learned\n- Prices are in billing/prices.go'
  const md = `# app\n${'x'.repeat(100)}\n\n${learned}\n\n## Commands\n${'y'.repeat(50)}`
  expect(fitKnowledge(md, 1000)).toBe(md)
  const cut = fitKnowledge(md, 80)
  expect(cut.endsWith(`…(cut)\n\n${learned}`)).toBe(true)
  expect(cut.startsWith('# app\nxxx')).toBe(true)
  expect(cut.length).toBeLessThanOrEqual(80 + '\n…(cut)\n\n'.length)
  // Without a Learned section, or with one too big to fit, the file is cut at the end as before.
  expect(fitKnowledge('k'.repeat(30), 20)).toBe(`${'k'.repeat(20)}\n…(cut)`)
  expect(fitKnowledge(`a\n${learned}`, 10)).toBe(`a\n## Learn\n…(cut)`)
  expect(projectSection({ name: 'app', path: '/a', knowledge: md }, 80)).toContain(`…(cut)\n\n${learned}`)
})

test('the paths a knowledge file names: folders and files, not URLs, absolute paths or punctuation', () => {
  const md = '# app\nInvoices live in `billing/` (see ./billing/invoice.go). Config: config.yaml, e.g. ports.\nDocs: https://example.com/docs and /etc/hosts.\nRun make test.'
  expect(pathsIn(md)).toEqual(['billing', 'billing/invoice.go', 'config.yaml', 'e.g'])
})

test('knowledge goes stale when a path it names changed, or after many commits; otherwise it holds', () => {
  const md = 'Invoices live in billing/. Prices are in prices.go. Config in config.yaml.'
  expect(staleOf(md, { commits: 0, changed: [] })).toBeUndefined()
  expect(staleOf(md, { commits: 3, changed: ['README.md', 'web/index.ts'] })).toBeUndefined()
  // A folder it names, a file under it, a file named without its folder.
  expect(staleOf(md, { commits: 1, changed: ['billing/invoice.go'] })).toBe('billing changed in 1 commit since it was written')
  expect(staleOf(md, { commits: 4, changed: ['src/prices.go', 'config.yaml'] })).toBe('prices.go, config.yaml changed in 4 commits since it was written')
  expect(staleOf('a/b c/d e/f g/h', { commits: 2, changed: ['a/b', 'c/d', 'e/f', 'g/h'] })).toBe('a/b, c/d, e/f and 1 more changed in 2 commits since it was written')
  // A name that only starts the same is not the same path.
  expect(staleOf(md, { commits: 2, changed: ['billing2/x.go'] })).toBeUndefined()
  expect(staleOf(md, { commits: STALE_COMMITS - 1, changed: ['web/x.ts'] })).toBeUndefined()
  expect(staleOf(md, { commits: STALE_COMMITS, changed: ['web/x.ts'] })).toBe(`${STALE_COMMITS} commits since it was written`)
})

test('a refresh job starts from the knowledge file as it stands; the commit it was written at is kept in project.json, what a check found is not', () => {
  const p = { name: 'app', path: '/work/app', knowledge: '# app\nInvoices live in billing/.\n', knowledgeAt: 'abc1234', stale: 'billing changed in 3 commits since it was written' }
  const task = onboardingTask(p, true)
  expect(task).toContain('Refresh what the leader knows about the project app at /work/app. Read only')
  expect(task).toContain('written at commit abc1234, and the code has moved on since: billing changed in 3 commits')
  expect(task).toContain('The knowledge file now:\n# app\nInvoices live in billing/.\n')
  expect(task).toContain('<project-knowledge>\n# app')
  // Without a knowledge file, a refresh is a first onboarding.
  expect(onboardingTask({ name: 'app', path: '/work/app' }, true)).toContain('Learn the project app')
  const json = JSON.parse(projectJson(p))
  expect([json.knowledgeAt, 'stale' in json, 'knowledge' in json]).toEqual(['abc1234', false, false])
  expect(parseProject('app', projectJson(p))!.knowledgeAt).toBe('abc1234')
  expect(parseProject('app', JSON.stringify({ path: '/work/app', knowledgeAt: 'not a commit; rm -rf' }))!.knowledgeAt).toBeUndefined()
})

test("a worker with a worktree may read the owner's checkout, never change it", () => {
  const at = (tool: string, input: Record<string, unknown>) => changesCheckout(tool, input, '/home/me/app', '/lead/local/worktrees/app-job-1', '/home/me')
  // What a real worker did: it went to the project's folder, made a branch there and wrote files.
  expect(at('Bash', { command: 'cd /home/me/app && git switch -c fix/nightly' })).toBe(true)
  expect(at('Bash', { command: "cd ~/app && python3 - <<'EOF'\nopen('a.c', 'w')\nEOF" })).toBe(true)
  expect(at('Edit', { file_path: '/home/me/app/src/a.c' })).toBe(true)
  // Reading it is fine: a report git ignores is only there.
  expect(at('Bash', { command: 'cd /home/me/app && git status && cat reports/nightly.md 2>/dev/null' })).toBe(false)
  expect(at('Edit', { file_path: '/lead/local/worktrees/app-job-1/src/a.c' })).toBe(false)
  expect(at('Bash', { command: 'cd /lead/local/worktrees/app-job-1 && git commit -am fix' })).toBe(false)
  expect(at('Bash', { command: 'cd /home/me/app-old && git switch main' })).toBe(false)
  // The leader's own folder holds its worktrees: those are not the checkout.
  expect(changesCheckout('Bash', { command: 'cd /repo/local/worktrees/repo-job-1 && git commit -am x' }, '/repo', '/repo/local/worktrees/repo-job-1')).toBe(false)
  expect(changesCheckout('Bash', { command: 'cd /repo && git commit -am x' }, '/repo', '/repo/local/worktrees/repo-job-1')).toBe(true)
})

test('the facts under Learned are read back, and none from a file without the heading', () => {
  expect(learnedFacts('# app\nIt bills.\n\n## Learned\n- Prices are in billing/\n- No headers here\n\n## Later\n- not a fact\n')).toEqual(['Prices are in billing/', 'No headers here'])
  expect(learnedFacts('# app\n- a list item, not a learned fact\n')).toEqual([])
})

test("a read-only phase changes no git state and deletes nothing in the owner's checkout; copies and builds elsewhere are fine", () => {
  const at = (command: string, worktree = '') => breaksReadOnly(command, '/home/me/app', worktree, '/home/me')
  // What day 3's execution jobs ran: a merge and a clean-up in the owner's checkout.
  expect(at('cd /home/me/app && git merge --no-ff -m "Merge job 4" jobdesk/job-4-x')).toBe(true)
  expect(at('cd ~/app && rm -rf out/*')).toBe(true)
  expect(at('git -C /home/me/app branch -D jobdesk/job-4-x')).toBe(true)
  expect(at('git -C /home/me/app worktree remove /lead/local/worktrees/app-job-4')).toBe(true)
  // A git change with no place named runs where the worker stands, which may be the checkout.
  expect(at('git stash')).toBe(true)
  // Reading, running the tests and copying out are fine; so is anything done in a scratch copy.
  expect(at('cd /home/me/app && git log --oneline -5 && git branch -a && git worktree list')).toBe(false)
  expect(at('cd /home/me/app && python3 build.py matrix > /tmp/matrix.txt 2>&1')).toBe(false)
  expect(at('cp -r /home/me/app /tmp/scratch')).toBe(false)
  expect(at('cd /tmp/scratch && git checkout -b try && rm -rf out')).toBe(false)
  expect(at('rm -rf /tmp/scratch')).toBe(false)
  // A read-only phase of a job with a worktree leaves the worktree alone too, but a path there is not the checkout.
  expect(at('cd /lead/local/worktrees/app-job-1 && git status', '/lead/local/worktrees/app-job-1')).toBe(false)
})

test("onboarding asks for the project's remotes, and keeps the day's state out of the knowledge file", () => {
  const p = parseProject('app', JSON.stringify({ path: '/work/app' }))!
  for (const task of [onboardingTask(p), onboardingTask({ ...p, knowledge: '# app\n- facts' }, true)]) {
    expect(task).toContain("Today's state (the nightly is red, test X fails, the fix is probably Y) goes in your review block")
  }
  expect(onboardingTask(p)).toContain('its git remotes (`git remote -v`; say plainly when it has none)')
  expect(onboardingTask(p)).toContain('Put first what the owner should act on today')
})

test("a retro drops a stale fact wherever the onboarding wrote it, with its sub-points and an emptied section; one not found is reported", () => {
  // Day 4: the retro dropped the "State found at onboarding" notes, and the file kept them while the retro said applied.
  const md = [
    '# app',
    '',
    '## State found at onboarding (HEAD c69de05)',
    '- Known failure: gpudemo calls pci_enable_msi().',
    '  - The fix is probably a version guard.',
    '- The rebuild test is fragile.',
    '',
    '## Easy to break',
    '- Version comparison.',
    '',
    '## Learned',
    '- No git remote.',
  ].join('\n')
  const got = applyKnowledge(md, { add: [], remove: ['Known failure: gpudemo calls pci_enable_msi().', 'The rebuild test is fragile.', 'Something never written.'] })
  expect(got.md).toBe('# app\n\n## Easy to break\n- Version comparison.\n\n## Learned\n- No git remote.\n')
  expect(got.missing).toEqual(['Something never written.'])
})
