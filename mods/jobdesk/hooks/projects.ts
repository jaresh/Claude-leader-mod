// Projects: the one leader delegates work on any project on disk, and keeps
// each project's own setup and knowledge in the leader repo, under
// projects/<name>/ (ignored by git): project.json (where it is and its
// facts), knowledge.md (what workers should know), workflows.json and
// tools.json (what retros learned for it). Pure: reading and writing the
// files is register.tsx's.

import type { Project, ProjectFacts, Workflows } from '../types'

export const PROJECTS_DIR = 'projects'
const NAME = /^[a-z][a-z0-9-]{0,30}$/

/** A project name from a folder name: lower case, dashes for the rest, a letter first. */
export function projectName(path: string): string {
  const base = path.replace(/\/+$/, '').split('/').pop() ?? ''
  const name = base.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').replace(/^(\d)/, 'p-$1').slice(0, 31)
  return NAME.test(name) ? name : 'project'
}

export const isProjectName = (name: string) => NAME.test(name)

/** The part of a project name usable in a tool name: tb_<it>_<tool>. */
export const toolPrefix = (name: string) => `${name.replace(/-/g, '_')}_`

/**
 * What a quick look at a project's top folder tells: its language and the
 * commands to test, build and lint it. `files` are the names at its root;
 * `read` gives a root file's text when it exists.
 */
export function scanFacts(files: readonly string[], read: (name: string) => string | undefined): ProjectFacts {
  const has = (f: string) => files.includes(f)
  const facts: ProjectFacts = { commands: {} }
  const pkg = has('package.json') ? safeJson(read('package.json')) : undefined
  if (pkg) {
    facts.language = has('tsconfig.json') ? 'TypeScript' : 'JavaScript'
    const run = has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn' : has('bun.lockb') || has('bun.lock') ? 'bun' : 'npm'
    const scripts = (pkg.scripts ?? {}) as Record<string, unknown>
    for (const what of ['test', 'build', 'lint'] as const) {
      if (typeof scripts[what] === 'string') facts.commands[what] = what === 'test' && run === 'npm' ? 'npm test' : `${run} run ${what}`
    }
  } else if (has('pyproject.toml') || has('setup.py') || has('requirements.txt')) {
    facts.language = 'Python'
    const py = read('pyproject.toml') ?? ''
    facts.commands.test = /\bpytest\b/.test(py) || has('pytest.ini') || has('conftest.py') || has('tests') ? 'pytest' : 'python -m unittest'
    if (/\bruff\b/.test(py)) facts.commands.lint = 'ruff check .'
  } else if (has('go.mod')) {
    facts.language = 'Go'
    Object.assign(facts.commands, { test: 'go test ./...', build: 'go build ./...', lint: 'go vet ./...' })
  } else if (has('Cargo.toml')) {
    facts.language = 'Rust'
    Object.assign(facts.commands, { test: 'cargo test', build: 'cargo build', lint: 'cargo clippy' })
  } else if (has('pom.xml')) {
    facts.language = 'Java'
    Object.assign(facts.commands, { test: 'mvn test', build: 'mvn package' })
  } else if (has('build.gradle') || has('build.gradle.kts')) {
    facts.language = has('build.gradle.kts') ? 'Kotlin' : 'Java'
    const gradle = has('gradlew') ? './gradlew' : 'gradle'
    Object.assign(facts.commands, { test: `${gradle} test`, build: `${gradle} build` })
  } else if (files.some(f => f.endsWith('.csproj') || f.endsWith('.sln'))) {
    facts.language = 'C#'
    Object.assign(facts.commands, { test: 'dotnet test', build: 'dotnet build' })
  }
  // A Makefile's own targets win: the project chose them.
  const make = has('Makefile') ? read('Makefile') ?? '' : ''
  for (const what of ['test', 'build', 'lint'] as const) if (new RegExp(`^${what}:`, 'm').test(make)) facts.commands[what] = `make ${what}`
  const readme = ['README.md', 'README', 'readme.md', 'README.rst'].find(has)
  if (readme) facts.about = aboutOf(read(readme) ?? '')
  return facts
}

/** The first paragraph of prose in a README: past headings, badges and blank lines, cut to 300 characters. */
export function aboutOf(readme: string): string | undefined {
  const paras = readme.split(/\n\s*\n/).map(p => p.trim()).filter(Boolean)
  const prose = paras.find(p => !/^(#|!\[|\[!\[|<|```|=+$|-+$)/.test(p) && /[a-z]{3}/i.test(p))
  return prose ? prose.replace(/\s+/g, ' ').slice(0, 300) : undefined
}

function safeJson(text: string | undefined): Record<string, unknown> | undefined {
  if (!text) return undefined
  try {
    const v = JSON.parse(text)
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

/** A project.json, checked: undefined when it names no usable folder. */
export function parseProject(name: string, text: string): Project | undefined {
  const raw = safeJson(text)
  if (!raw || !isProjectName(name) || typeof raw.path !== 'string' || !raw.path.startsWith('/')) return undefined
  const str = (v: unknown, n: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : undefined)
  const commands = (raw.commands && typeof raw.commands === 'object' ? raw.commands : {}) as Record<string, unknown>
  return {
    name,
    path: raw.path.replace(/\/+$/, ''),
    about: str(raw.about, 300),
    language: str(raw.language, 30),
    branch: str(raw.branch, 100),
    commands: Object.fromEntries((['test', 'build', 'lint'] as const).map(k => [k, str(commands[k], 300)]).filter(([, v]) => v)),
    scannedAt: typeof raw.scannedAt === 'number' ? raw.scannedAt : undefined,
    onboarding: raw.onboarding === 'pending' || raw.onboarding === 'started' || raw.onboarding === 'done' ? raw.onboarding : undefined,
    knowledgeAt: typeof raw.knowledgeAt === 'string' && COMMIT.test(raw.knowledgeAt) ? raw.knowledgeAt : undefined,
  }
}

/** A full or short commit hash. */
export const COMMIT = /^[0-9a-f]{7,40}$/

/** What project.json holds: the facts, never the knowledge or the workflows (files of their own), nor what a check found. */
export function projectJson(p: Project): string {
  const { name: _n, knowledge: _k, workflows: _w, missing: _m, stale: _s, ...kept } = p
  return `${JSON.stringify(kept, null, 2)}\n`
}

/** The facts a scan found, over what the project file says: a value the owner wrote stays. */
export function withFacts(p: Project, facts: ProjectFacts, at: number): Project {
  return {
    ...p,
    about: p.about ?? facts.about,
    language: p.language ?? facts.language,
    commands: { ...facts.commands, ...p.commands },
    scannedAt: at,
  }
}

/** The leader's workflows with a project's on top: its kinds win, its guidance and auto-gates add. */
export function mergeWorkflows(base: Workflows, project: Workflows | undefined): Workflows {
  if (!project) return base
  const worker = { ...base.guidance?.worker }
  for (const [scope, rules] of Object.entries(project.guidance?.worker ?? {})) worker[scope] = [...(worker[scope] ?? []), ...rules]
  return {
    ...base,
    kinds: { ...base.kinds, ...project.kinds },
    guidance: { worker, leader: base.guidance?.leader },
    autoGates: [...(base.autoGates ?? []), ...(project.autoGates ?? [])],
    playbooks: [...(base.playbooks ?? []).filter(b => !(project.playbooks ?? []).some(p => p.name === b.name)), ...(project.playbooks ?? [])],
  }
}

/** What a worker on the project reads first: where it is, its facts and its knowledge. */
export function projectSection(p: Project, knowledgeLimit = 8000): string {
  const commands = Object.entries(p.commands ?? {}).map(([k, v]) => `${k}: ${v}`)
  const facts = [
    `Project ${p.name}, at ${p.path}${p.language ? ` (${p.language})` : ''}${p.branch ? `, default branch ${p.branch}` : ''}.`,
    p.about ? `About: ${p.about}` : '',
    commands.length ? `Commands: ${commands.join('; ')}.` : '',
  ].filter(Boolean)
  const knowledge = p.knowledge?.trim()
  const body = knowledge ? `\n\nWhat to know about ${p.name} (its knowledge file):\n${fitKnowledge(knowledge, knowledgeLimit)}` : ''
  return `${facts.join('\n')}${body}`
}

/**
 * A knowledge file cut to `limit` characters for a worker's prompt. The
 * Learned section, the newest and smallest part, is kept whole; the rest of
 * the file is cut instead.
 */
export function fitKnowledge(knowledge: string, limit: number): string {
  if (knowledge.length <= limit) return knowledge
  const lines = knowledge.split('\n')
  const at = lines.indexOf(LEARNED)
  let end = at + 1
  while (at >= 0 && end < lines.length && !lines[end]!.startsWith('## ')) end++
  const learned = at >= 0 ? lines.slice(at, end).join('\n').trim() : ''
  if (!learned || learned.length >= limit) return `${knowledge.slice(0, limit)}\n…(cut)`
  const rest = [...lines.slice(0, at), ...lines.slice(end)].join('\n').trim()
  return `${rest.slice(0, Math.max(0, limit - learned.length))}\n…(cut)\n\n${learned}`
}

/** What a knowledge file holds, for onboarding and refresh: lasting facts, not the state of the day. */
const KNOWLEDGE_IS_FACTS = `The file holds what stays true. Today's state (the nightly is red, test X fails, the fix is probably Y) goes in your review block for the owner, not in the file: within a day it is false, and later workers would take it as fact.`

/**
 * The onboarding job's task: study the project and write its knowledge file.
 * A refresh (the knowledge went stale) starts from the file as it stands.
 */
export function onboardingTask(p: Project, refresh = false): string {
  if (refresh && p.knowledge) {
    return `Refresh what the leader knows about the project ${p.name} at ${p.path}. Read only: change nothing.

Its knowledge file was written at commit ${p.knowledgeAt ?? '(unknown)'}, and the code has moved on since: ${p.stale ?? 'it may be out of date'}. Check its claims against the code now (git log and git diff from that commit show what changed). Keep what still holds, correct what does not, add what a new developer now needs, and drop what is gone. Keep the facts under "## Learned" that still hold: workers found them.

${KNOWLEDGE_IS_FACTS}

The knowledge file now:
${p.knowledge}

In your final message, before the <job-input type="review"> block, write the whole updated file in one block:
<project-knowledge>
# ${p.name}
(markdown, at most about 150 lines)
</project-knowledge>
In the review block, say in two or three lines what changed in it, with options to accept the new file or to ask for changes.`
  }
  return `Learn the project ${p.name} at ${p.path} so that every later job on it starts with what it needs to know. Read only: change nothing.

Study the code: what it is for, how it is laid out, how to build, test and run it (check the commands below, and correct them if they are wrong), its conventions (style, naming, tests, commits), the parts that are tricky or easy to break, and where the important things are. Also how it reaches others: its git remotes (\`git remote -v\`; say plainly when it has none), where CI or a nightly runs and from which checkout.

${KNOWLEDGE_IS_FACTS}

Then, in your final message, before the <job-input type="review"> block, write the knowledge file in one block:
<project-knowledge>
# ${p.name}
(markdown, at most about 150 lines: plain facts a new developer needs, no filler)
</project-knowledge>
In the review block, say in two or three lines what you found, with options to accept the knowledge file or to ask for changes. Put first what the owner should act on today: a failing or flaky test, a red build, a risk.`
}

/** The knowledge file a worker wrote, if its text holds one. */
export function knowledgeOf(text: string): string | undefined {
  const m = /<project-knowledge>([\s\S]*?)<\/project-knowledge>/.exec(text)
  const body = m?.[1]?.trim()
  return body ? `${body}\n` : undefined
}

/** The heading under which accepted worker facts are kept in knowledge.md. */
export const LEARNED = '## Learned'
/** At most this many facts under Learned: a new one past it pushes out the oldest. */
export const LEARNED_MAX = 15

/**
 * knowledge.md after a retro's accepted facts: each `add` line becomes a bullet
 * under the Learned heading (created at the end when missing), unless the same
 * bullet is there; each `remove` bullet is dropped from that section only.
 * Past `max` facts the oldest go, and are returned as `dropped`.
 */
export function applyKnowledge(md: string, ops: { add: string[]; remove: string[] }, max = LEARNED_MAX): { md: string; dropped: string[]; missing: string[] } {
  const out = md.trim() ? md.replace(/\s+$/, '').split('\n') : []
  const isBullet = (l: string) => l.startsWith('- ')
  const sectionEnd = (at: number) => {
    let end = at + 1
    while (end < out.length && !out[end]!.startsWith('## ')) end++
    return end
  }
  // A fact to drop may be anywhere: under Learned, or in what the onboarding wrote. Its indented lines go with it,
  // and a section it leaves empty goes too. A fact not found is reported, never counted as dropped.
  const norm = (t: string) => t.trim().replace(/\s+/g, ' ')
  const missing: string[] = []
  for (const fact of ops.remove) {
    const hit = (l: string) => isBullet(l) && norm(l.slice(2)) === norm(fact)
    const learnedAt = out.indexOf(LEARNED)
    const inLearned = learnedAt >= 0 ? out.findIndex((l, k) => k > learnedAt && k < sectionEnd(learnedAt) && hit(l)) : -1
    const i = inLearned >= 0 ? inLearned : out.findIndex(hit)
    if (i < 0) {
      missing.push(fact)
      continue
    }
    let end = i + 1
    while (end < out.length && /^\s+\S/.test(out[end]!)) end++
    out.splice(i, end - i)
  }
  for (let h = out.length - 1; h >= 0; h--) {
    if (!out[h]!.startsWith('## ') || out[h] === LEARNED) continue
    const body = out.slice(h + 1, sectionEnd(h))
    if (body.every(l => l.trim() === '')) out.splice(h, 1 + body.length)
  }
  let at = out.indexOf(LEARNED)
  const have = at >= 0 ? out.slice(at + 1, sectionEnd(at)).filter(isBullet).map(l => l.slice(2)) : []
  const fresh = [...new Set(ops.add.map(t => t.trim()).filter(t => t && !have.includes(t)))]
  if (fresh.length) {
    if (at < 0) {
      out.push('', LEARNED, '')
      at = out.length - 2
    }
    let pos = sectionEnd(at)
    while (pos > at + 1 && out[pos - 1]!.trim() === '') pos--
    out.splice(pos, 0, ...fresh.map(t => `- ${t}`))
  }
  // The budget: the oldest facts, first in the section, make room for new ones.
  const dropped: string[] = []
  if (at >= 0) {
    const bullets = out.slice(at + 1, sectionEnd(at)).filter(isBullet).length
    for (let over = bullets - max; over > 0; over--) {
      const i = out.findIndex((l, k) => k > at && isBullet(l))
      dropped.push(out[i]!.slice(2))
      out.splice(i, 1)
    }
  }
  while (out.length && out.at(-1) === '') out.pop()
  return { md: `${out.join('\n')}\n`, dropped, missing }
}

/** Past this many commits since it was written, a knowledge file is stale even if none of its paths changed. */
export const STALE_COMMITS = 50

/** The project paths a knowledge file names: words with a slash, or a file name with an extension. URLs are not paths. */
export function pathsIn(knowledge: string): string[] {
  const out = new Set<string>()
  for (const word of knowledge.split(/[\s`()[\]{}<>"',;*]+/)) {
    if (!word || /^[a-z]+:/i.test(word) || word.startsWith('/')) continue
    const bare = word.replace(/^\.\//, '').replace(/[.:!?]+$/, '')
    const path = bare.replace(/\/+$/, '')
    if (path.length < 3 || /^\.+$/.test(path)) continue
    if (bare.includes('/') || /^[\w.-]+\.[a-z][a-z0-9]{0,5}$/i.test(path)) out.add(path)
  }
  return [...out]
}

/**
 * Why a knowledge file looks stale, or undefined while it holds: a file or
 * folder it names changed since it was written, or the project moved on by
 * STALE_COMMITS commits or more.
 */
export function staleOf(knowledge: string, since: { commits: number; changed: string[] }): string | undefined {
  if (since.commits <= 0) return undefined
  const named = pathsIn(knowledge)
  const hit = named.filter(n => since.changed.some(f => f === n || f.startsWith(`${n}/`) || f.endsWith(`/${n}`)))
  const commits = `${since.commits} commit${since.commits === 1 ? '' : 's'}`
  if (hit.length) return `${hit.slice(0, 3).join(', ')}${hit.length > 3 ? ` and ${hit.length - 3} more` : ''} changed in ${commits} since it was written`
  if (since.commits >= STALE_COMMITS) return `${commits} since it was written`
  return undefined
}

/** What changes files or git state, in a shell command. */
const MUTATES = /\bgit\s+(switch|checkout|commit|reset|stash|merge|rebase|add|rm|mv|restore|cherry-pick|apply|clean|pull|am|tag)\b|\bgit\s+branch\s+-[dDmMfc]|\bsed\s+-i|\btee\b|\b(mv|rm|cp|touch|mkdir|patch|truncate)\s|(^|[^0-9&>])>{1,2}\s*(?!&|\/dev\/null)|<</

/**
 * Whether a worker's tool call would change the owner's own checkout while its job has a worktree: an edit of a
 * file in it, or a shell command that names it and changes files or git state. Reading the checkout is fine: it
 * holds what a worktree lacks, such as the files git ignores. The worktree may sit inside the checkout (the
 * leader's own folder), so its path never counts as the checkout's.
 */
export function changesCheckout(tool: string, input: Record<string, unknown>, checkout: string, worktree: string, home = '', mutates = MUTATES): boolean {
  const spellings = [checkout, ...(home && checkout.startsWith(`${home}/`) ? [`~${checkout.slice(home.length)}`] : [])]
  const named = (text: string) => {
    const rest = text.split(worktree).join('')
    return spellings.some(p => new RegExp(`${p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=[/\\s'"\`;&|)]|$)`).test(rest))
  }
  if (tool === 'Edit' || tool === 'Write' || tool === 'NotebookEdit') return named(String(input.file_path ?? input.notebook_path ?? ''))
  if (tool === 'Bash') {
    const command = String(input.command ?? '')
    return mutates.test(command) && named(command)
  }
  return false
}

/** What a read-only phase must not run: a git state change, or a deletion or move. Copies, redirects and builds stay allowed. */
const BREAKS_READ_ONLY = /\bgit\s+(?:-C\s+\S+\s+)?(switch|checkout|commit|reset|stash|merge|rebase|add|rm|mv|restore|cherry-pick|apply|clean|pull|am|tag|worktree\s+(remove|prune))\b|\bgit\s+(?:-C\s+\S+\s+)?branch\s+-[dDmMf]|\bsed\s+-i|\b(rm|mv|truncate)\s/
const GIT_STATE = /\bgit\s/

/**
 * Whether a shell command in a read-only phase would change the owner's checkout: it changes git state or deletes
 * or moves files, and names the checkout, or changes git state without naming any place (it would run where the
 * worker stands, which may be the checkout). Work in a copy elsewhere (/tmp, a scratch clone) stays allowed.
 */
export function breaksReadOnly(command: string, checkout: string, worktree: string, home = ''): boolean {
  if (!BREAKS_READ_ONLY.test(command)) return false
  if (changesCheckout('Bash', { command }, checkout, worktree || '\0', home, BREAKS_READ_ONLY)) return true
  return GIT_STATE.test(command) && !/(^|[\s'"=])(\/|~\/)/.test(command)
}

/** The facts under a knowledge file's Learned heading, which retros added: kept when an onboarding rewrites the file. */
export function learnedFacts(md: string): string[] {
  const lines = md.split('\n')
  const at = lines.indexOf(LEARNED)
  const facts: string[] = []
  for (let i = at + 1; at >= 0 && i < lines.length && !lines[i]!.startsWith('## '); i++) if (lines[i]!.startsWith('- ')) facts.push(lines[i]!.slice(2))
  return facts
}
