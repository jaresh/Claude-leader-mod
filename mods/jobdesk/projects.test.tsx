// Projects, the pure part: names, what a scan of a project's top folder finds,
// the project file, and what a worker on it reads first.

import { expect, test } from 'claude-code/testing'

import { applyKnowledge, aboutOf, isProjectName, knowledgeOf, mergeWorkflows, onboardingTask, parseProject, projectJson, projectName, projectSection, scanFacts, toolPrefix, withFacts } from './hooks/projects'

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
  const one = applyKnowledge(base, { add: ['Prices are in billing/prices.go', 'Prices are in billing/prices.go'], remove: [] })
  expect(one).toBe('# app\nInvoices live in billing/.\n\n## Learned\n- Prices are in billing/prices.go\n')
  const two = applyKnowledge(one, { add: ['Tests run with make test', 'Prices are in billing/prices.go'], remove: [] })
  expect(two).toBe('# app\nInvoices live in billing/.\n\n## Learned\n- Prices are in billing/prices.go\n- Tests run with make test\n')
  // Only a bullet under Learned is dropped: the same words elsewhere stay.
  const three = applyKnowledge(two, { add: [], remove: ['Prices are in billing/prices.go', 'Invoices live in billing/.'] })
  expect(three).toBe('# app\nInvoices live in billing/.\n\n## Learned\n- Tests run with make test\n')
  // A section after Learned is kept as it is, and a new fact goes in before it.
  const more = applyKnowledge('# app\n\n## Learned\n- old fact\n\n## Commands\n- make test\n', { add: ['new fact'], remove: ['old fact'] })
  expect(more).toBe('# app\n\n## Learned\n- new fact\n\n## Commands\n- make test\n')
})
