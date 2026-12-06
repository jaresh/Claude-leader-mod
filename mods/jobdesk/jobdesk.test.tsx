import { expect, mock, test } from 'claude-code/testing'

const PANE = {
  plugin: 'jobdesk',
  component: 'Pane',
  requestId: 'jobdesk',
  props: {
    title: 'Jobs',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

test('a job runs to its plan gate, the owner approves in the pane, the job finishes', async ($, on) => {
  // Each hook here stands for the engine beneath the mod.
  const spawns: { prompt: string; subagent_type?: string; parentAgentId?: string }[] = []
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('tool.register', (_, e) => ({ value: { tool: `mcp__jobdesk__${e.name}` } }))
  on('agent.register', (_, e) => ({ value: { agent: `jobdesk:${e.name}` } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.notify', () => ({ value: { isSent: true, channel: 'terminal_bell' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: '/repo' }))
  on('fs.exists', () => ({ value: false }))
  mock.store(on)
  on('agent.spawn', (_, e) => {
    spawns.push({ ...e })
    return { model: 'test' }
  })
  // The engine's agent list: one worker per spawn, a1, a2, ...
  on('agent.list', () => ({
    value: spawns.map((s, i) => ({ id: `a${i + 1}`, description: String((s as { description?: string }).description) })),
  }))
  // The Agent tool launches the worker in the background and answers its id.
  on('tool.run', (_, e) =>
    e.tool === 'Agent'
      ? { result: { status: 'async_launched', agentId: `a${spawns.length}`, description: '', prompt: '', outputFile: '' } }
      : { result: 'ran' },
  )
  on('clock.now', () => ({ value: 1_000 }))
  on('clock.every', () => ({ value: {} }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.invalidate', () => ({ value: undefined }))
  on('session.model', () => ({ value: 'opus' }))
  on('session.usage', () => ({ value: { startedAt: 0, context: { tokens: 50_000, window: 200_000 }, rateLimits: [], ...(opts.spend ? { cost: { usd: opts.spend.usd } } : {}) } }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  const started = await $.tool.call({
    tool: 'mcp__jobdesk__job_start',
    kind: 'implementation',
    title: 'Add --version',
    task: 'Add a --version flag to the CLI.',
  })
  expect(String(started.result)).toContain('Job #1 (implementation, normal → sonnet) started')
  expect(spawns[0]?.subagent_type).toBe('jobdesk:worker')
  expect(spawns[0]?.prompt).toContain('Run now: Plan (read-only)')

  // The plan phase is read-only for the worker.
  const edit = await $.tool.call({ tool: 'Edit', agentId: 'a1', file_path: '/x', old_string: 'a', new_string: 'b' })
  expect(String(edit.deny ?? edit.text)).toContain('read-only')

  // The worker reaches the gate: the report goes to the owner, not the leader.
  const report = await $.agent.report({
    agentId: 'a1',
    subagentType: 'jobdesk:worker',
    provider: { plugin: 'jobdesk', tier: 'user' },
    status: 'completed',
    text: 'Plan done.\n<job-input type="plan-approval">1. Add flag in src/cli.ts 2. Test it</job-input>',
  })
  expect(report.consumed).toContain('plan-approval')

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /PLAN APPROVAL/ }))?.text).toBe('⏸ PLAN APPROVAL')
  expect(await ui.find({ type: 'Text', text: /session log/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Add flag in src\/cli.ts/ })).toBeDefined()

  await ui.press({ key: 'opt-1-1' })
  expect(spawns[1]?.subagent_type).toBe('fork')
  expect(spawns[1]?.parentAgentId).toBe('a1')
  expect(spawns[1]?.prompt).toContain('Run now: Implement → Verify → Review')

  // The forked worker may now edit.
  const edit2 = await $.tool.call({ tool: 'Edit', agentId: 'a2', file_path: '/x', old_string: 'a', new_string: 'b' })
  expect(edit2.deny).toBeUndefined()

  // Review gate, answered with changes from the pane's field.
  await $.agent.report({
    agentId: 'a2',
    subagentType: 'fork',
    provider: { plugin: 'jobdesk', tier: 'user' },
    status: 'completed',
    text: '<job-input type="review">Added the flag; tests pass.</job-input>',
  })
  await ui.input({ key: 'reply-1', text: 'Also print the commit hash' })
  expect(spawns[2]?.prompt).toContain('Also print the commit hash')
  expect(spawns[2]?.parentAgentId).toBe('a2')

  await $.agent.report({
    agentId: 'a3',
    subagentType: 'fork',
    provider: { plugin: 'jobdesk', tier: 'user' },
    status: 'completed',
    text: '<job-input type="review">Now prints version and hash.</job-input>',
  })
  await ui.press({ key: 'opt-1-1' })
  expect(spawns[3]?.prompt).toContain('Run now: Complete')

  const done = await $.agent.report({
    agentId: 'a4',
    subagentType: 'fork',
    provider: { plugin: 'jobdesk', tier: 'user' },
    status: 'completed',
    text: '<job-done>--version prints 0.1.0 (abc123).</job-done>',
  })
  expect(done.text).toContain('is done')

  const status = await $.tool.call({ tool: 'mcp__jobdesk__job_status' })
  expect(String(status.result)).toContain('Plan ✓ → Implement ✓ → Verify ✓ → Review ✓ → Complete ✓')
  await ui.unmount()
})

test('workers may not push, and the leader can relay a cancel', async ($, on) => {
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('tool.register', (_, e) => ({ value: { tool: `mcp__jobdesk__${e.name}` } }))
  on('agent.register', (_, e) => ({ value: { agent: `jobdesk:${e.name}` } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: '/repo' }))
  on('fs.exists', () => ({ value: false }))
  mock.store(on)
  on('agent.spawn', () => ({ model: 'test' }))
  on('agent.list', () => ({ value: [{ id: 'w1', description: 'job #1 review-followup run 1' }] }))
  on('tool.run', (_, e) =>
    e.tool === 'Agent'
      ? { result: { status: 'async_launched', agentId: 'w1', description: '', prompt: '', outputFile: '' } }
      : { result: 'ran' },
  )
  on('clock.now', () => ({ value: 1_000 }))
  on('clock.every', () => ({ value: {} }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.invalidate', () => ({ value: undefined }))
  on('session.model', () => ({ value: 'opus' }))
  on('session.usage', () => ({ value: { startedAt: 0, context: { tokens: 50_000, window: 200_000 }, rateLimits: [], ...(opts.spend ? { cost: { usd: opts.spend.usd } } : {}) } }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'review-followup', title: 'PR 7', task: 'Fix review findings.' })

  const push = await $.tool.call({ tool: 'Bash', agentId: 'w1', command: 'git push origin main' })
  expect(String(push.deny ?? push.text)).toContain('outside the machine')

  const cancel = await $.tool.call({ tool: 'mcp__jobdesk__job_answer', job: 1, decision: 'cancel' })
  expect(String(cancel.result)).toBe('Job #1 cancelled.')
  const after = await $.tool.call({ tool: 'Read', agentId: 'w1', file_path: '/x' })
  expect(String(after.deny ?? after.text)).toContain('cancelled')
})

/** The engine beneath the mod, shared by the tests below: spawns and file writes are recorded. */
function world(on: Parameters<Parameters<typeof test>[1]>[1], seed: Record<string, string> = {}, opts: { store?: Record<string, unknown>; ownStore?: boolean; dev?: boolean; ownClock?: boolean; creds?: Record<string, string>; stdout?: string; spend?: { usd: number }; context?: { tokens: number }; agentTokens?: number; cwd?: string; run?: (argv: readonly string[]) => { exitCode: number; stdout: string } | undefined; agentStatus?: (id: string) => string | undefined; limits?: () => { kind: string; percentUsed: number }[]; toasts?: string[] } = {}) {
  const spawns: { prompt: string; subagent_type?: string; parentAgentId?: string; description?: string }[] = []
  const writes: { path: string; text: string }[] = []
  const tools: string[] = []
  // The leader runs in its own repo: /repo, which holds the mod.
  const files: Record<string, string> = { '/repo/mods/jobdesk/hooks/register.tsx': '', ...seed }
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('tool.register', (_, e) => {
    tools.push(`${e.name}:${JSON.stringify(e.inputSchema ?? {})}`)
    return { value: { tool: `mcp__jobdesk__${e.name}` } }
  })
  // The engine starts only an agent type it knows: one a mod registered, or a fork.
  const agents: string[] = []
  on('agent.register', (_, e) => {
    agents.push(`jobdesk:${e.name}`)
    return { value: { agent: `jobdesk:${e.name}` } }
  })
  on('ui.open', () => ({ value: { isPlaced: true } }))
  const notes: string[] = []
  on('ui.notify', (_, e) => {
    notes.push(String(e.text))
    return { value: { isSent: true, channel: 'terminal_bell' } }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: opts.cwd ?? '/repo' }))
  // ./foreman marks the leader's session; opts.dev is a developer's own session in the repo, unmarked.
  on('env.get', (_, e) => ({ value: e.name === 'HOME' ? '/home/me' : e.name === 'FOREMAN_LEADER' && !opts.dev ? '1' : undefined }))
  // The mod's own core toolbox is read from its root: the tests give it as CORE.
  const at = (path: string) => (path.endsWith('/toolbox/core.json') ? 'CORE' : path)
  on('fs.exists', (_, e) => ({ value: at(e.path) in files || Object.keys(files).some(f => f.startsWith(`${e.path}/`)) }))
  on('fs.read', (_, e) => ({ value: files[at(e.path)] ?? '' }))
  // A folder's entries: the files under it (and its sub-folders), from the seed.
  on('fs.list', (_, e) => {
    if (e.path?.endsWith('/toolbox')) return { value: 'CORE' in files ? [{ name: 'core.json', kind: 'file' as const, size: 1, mtimeMs: 0, isLink: false }] : [] }
    const prefix = `${String(e.path).replace(/\/+$/, '')}/`
    const names = new Map<string, 'file' | 'dir'>()
    for (const f of Object.keys(files)) {
      if (!f.startsWith(prefix)) continue
      const [first, ...more] = f.slice(prefix.length).split('/')
      if (first) names.set(first, more.length ? 'dir' : names.get(first) ?? 'file')
    }
    return { value: [...names].map(([name, kind]) => ({ name, kind, size: 1, mtimeMs: 0, isLink: false })) }
  })
  on('fs.write', (_, e) => {
    files[e.path] = e.text
    writes.push({ path: e.path, text: e.text })
    return { value: undefined }
  })
  if (!opts.ownStore) mock.store(on, opts.store)
  on('agent.spawn', (_, e) => {
    const type = (e as { subagentType?: string; subagent_type?: string }).subagentType ?? e.subagent_type
    if (type && type !== 'fork' && !agents.includes(type)) return { deny: `Agent type '${type}' not found` }
    spawns.push({ ...e })
    return { model: 'test' }
  })
  on('agent.list', () => ({ value: spawns.map((s, i) => ({ id: `a${i + 1}`, description: String(s.description), tokenCount: opts.agentTokens ?? 1_000, ...(opts.agentStatus?.(`a${i + 1}`) ? { status: opts.agentStatus(`a${i + 1}`) } : {}) })) }))
  on('tool.run', (_, e) =>
    e.tool === 'Agent'
      ? { result: { status: 'async_launched', agentId: `a${spawns.length}`, description: '', prompt: '', outputFile: '' } }
      : { result: 'ran' },
  )
  if (!opts.ownClock) on('clock.now', () => ({ value: 1_000 }))
  if (!opts.ownClock) on('clock.every', () => ({ value: {} }))
  const statuses: (string | undefined)[] = []
  on('ui.status', (_, e) => {
    statuses.push(e.text)
    return { value: undefined }
  })
  on('ui.toast', (_, e) => {
    opts.toasts?.push(String((e as { text?: string }).text ?? e))
    return { value: undefined }
  })
  on('ui.invalidate', () => ({ value: undefined }))
  on('session.model', () => ({ value: 'opus' }))
  on('session.usage', () => ({ value: { startedAt: 0, context: { tokens: opts.context?.tokens ?? 50_000, window: 200_000 }, rateLimits: opts.limits?.() ?? [], ...(opts.spend ? { cost: { usd: opts.spend.usd } } : {}) } }))
  const runs: { argv: readonly string[]; env?: Record<string, string>; cwd?: string }[] = []
  const helper: string[][] = []
  on('process.run', (_, e) => {
    // The credential helper, answered from a store in memory.
    const cred = e.argv.findIndex(a => a.endsWith('/bin/jobdesk-cred'))
    if (cred >= 0) {
      expect(e.argv.slice(0, 2)).toEqual(['env', 'JOBDESK_DIR=/repo/local'])
      helper.push([...e.argv.slice(cred + 1)])
      const [cmd, name = ''] = e.argv.slice(cred + 1)
      const vault = opts.creds ?? {}
      const out = (stdout: string, exitCode = 0, stderr = '') => ({ value: { exitCode, stdout, stderr, isStdoutTruncated: false, isStderrTruncated: false } })
      if (cmd === 'backend') return out('vault\n')
      if (cmd === 'list') return out(Object.keys(vault).join('\n'))
      if (cmd === 'get') return name in vault ? out(vault[name]!) : out('', 3, `${name} is not stored`)
      return out('', 2, 'not in the test')
    }
    runs.push({ argv: e.argv, env: e.init?.env, cwd: e.init?.cwd })
    // A test can answer a command itself: git and gh about a job's branch.
    const scripted = opts.run?.(e.argv)
    if (scripted) return { value: { ...scripted, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    return { value: { exitCode: 0, stdout: opts.stdout ?? `ran ${e.argv[3]}`, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  return { spawns, writes, tools, files, runs, helper, statuses, notes }
}

const report = (agentId: string, text: string) => ({
  agentId,
  subagentType: 'jobdesk:worker',
  provider: { plugin: 'jobdesk', tier: 'user' as const },
  status: 'completed' as const,
  text,
})

test('a gate offers options with one recommended; the owner picks one with a note, or the leader relays a pick', async ($, on) => {
  const { spawns } = world(on)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'investigation', title: 'Slow start', task: 'Why is startup slow?' })
  expect(spawns[0]?.prompt).toContain('with options')

  await $.agent.report(
    report(
      'a1',
      `<job-input type="plan-approval">Two ways to find it.
<option approve recommended>Bisect — fastest, needs a clean tree</option>
<option approve>Read the startup logs — slower</option>
<option>Ask the reporter first — needs you</option>
</job-input>`,
    ),
  )
  const status = String((await $.tool.call({ tool: 'mcp__jobdesk__job_status' })).result)
  expect(status).toContain('1. Bisect ★ recommended (approves) — fastest, needs a clean tree')
  expect(status).toContain('3. Ask the reporter first — needs you')
  expect(status).not.toContain('Approve the plan')

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  // "3: note" in the own-answer field picks option 3 with a note: not an approving option, so the plan is reworked.
  await ui.input({ key: 'reply-1', text: '3: they are back on Friday' })
  expect(spawns[1]?.prompt).toContain('The owner chose: "Ask the reporter first" (needs you).')
  expect(spawns[1]?.prompt).toContain("Owner's note: they are back on Friday")
  expect(spawns[1]?.prompt).toContain('Rework the current run')

  await $.agent.report(report('a2', '<job-input type="plan-approval">Revised plan.<option approve recommended>Bisect</option><option>Wait</option></job-input>'))
  // The leader relays the owner's pick by number.
  const relayed = await $.tool.call({ tool: 'mcp__jobdesk__job_answer', job: 1, option: 1 })
  expect(String(relayed.result)).toContain('Approved for job #1')
  expect(spawns[2]?.prompt).toContain('Run now: Reproduce (read-only)')
  await ui.unmount()
})

test('finished jobs queue for a retro; the owner accepts proposals and they change the workflows', async ($, on) => {
  const { spawns, writes, tools } = world(on)
  on('prompt.compose', () => ({ sections: [{ id: 'intro', text: 'You are Claude.', scope: 'shared' as const }] }))
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })

  // Job 1: sent back once at the plan gate, then done. Job 2: cancelled.
  await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'implementation', title: 'Add --version', task: 'Add a flag.' })
  await $.agent.report(report('a1', '<job-input type="plan-approval">Plan A</job-input>'))
  await $.tool.call({ tool: 'mcp__jobdesk__job_answer', job: 1, decision: 'changes', text: 'add tests to the plan' })
  await $.agent.report(report('a2', '<job-done>Added, no tests.</job-done>'))
  await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'implementation', title: 'Add --lines', task: 'Another flag.' })
  await $.tool.call({ tool: 'mcp__jobdesk__job_answer', job: 2, decision: 'cancel' })
  expect(String((await $.tool.call({ tool: 'mcp__jobdesk__job_status' })).result)).toContain('Retro queue: 2 finished jobs')

  const started = await $.tool.call({ tool: 'mcp__jobdesk__retro_run' })
  expect(String(started.result)).toContain('Job #3 (retro) started')
  const retro = spawns.at(-1)!
  expect(retro.subagent_type).toBe('jobdesk:retro')
  expect(retro.prompt).toContain('"rounds"')
  expect(retro.prompt).toContain('add tests to the plan')

  const proposals = [
    {
      type: 'workflow',
      kind: 'implementation',
      title: 'Plan names the tests',
      why: 'Plans came back for tests.',
      evidence: [1],
      recommended: true,
      phases: [{ name: 'Plan', gate: 'plan-approval', readOnly: true }, { name: 'Test first' }, { name: 'Implement' }, { name: 'Review', gate: 'review' }],
    },
    { type: 'leader-guidance', title: 'One flag per job', why: 'Two flag jobs at once.', evidence: [1, 2], recommended: false, text: 'Give each job one change.' },
    { type: 'worker-guidance', scope: 'all', title: 'Say what you skipped', why: 'No tests, unsaid.', evidence: [1], recommended: true, text: 'Say what you did not do.' },
    { type: 'workflow', kind: 'retro', title: 'not allowed', why: '', evidence: [], recommended: true, phases: [{ name: 'X' }] },
  ]
  await $.agent.report({
    ...report(`a${spawns.length}`, `<retro-proposals>${JSON.stringify(proposals)}</retro-proposals>\n<job-input type="review">Plans keep missing tests.</job-input>`),
    subagentType: 'jobdesk:retro',
  })

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /RETRO PROPOSALS/ })).toBeDefined()
  // The recommended ones start accepted: accept the leader rule, reject the worker rule. The `retro` kind was refused.
  await ui.press({ key: 'prop-3-p2' })
  await ui.press({ key: 'prop-3-p3' })
  await ui.press({ key: 'apply-3' })

  // The session also writes the leader's rules for the launcher; this test is about the workflows file alone.
  const saved = writes.filter(w => w.path.endsWith('/local/workflows.json'))
  expect(saved).toHaveLength(1)
  expect(saved[0]!.path).toBe('/repo/local/workflows.json')
  const wf = JSON.parse(saved[0]!.text)
  expect(wf.kinds.implementation.phases.map((p: { name: string }) => p.name)).toEqual(['Plan', 'Test first', 'Implement', 'Review'])
  expect(wf.guidance.leader).toEqual(['Give each job one change.'])
  expect(wf.guidance.worker).toBeUndefined()
  expect(wf.retros[0].applied.map((p: { id: string }) => p.id)).toEqual(['p1', 'p2'])
  expect(String((await $.tool.call({ tool: 'mcp__jobdesk__job_status', full: true })).result)).toContain('Retro queue: 0 finished jobs; 1 retros applied so far')
  expect(tools.filter(t => t.startsWith('job_start:')).length).toBe(2)

  // New jobs of the kind follow the new phases; the leader's prompt carries the new rule.
  await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'implementation', title: 'Add --words', task: 'A third flag.' })
  expect(spawns.at(-1)!.prompt).toContain('Plan ⏸(plan-approval) → Test first → Implement → Review ⏸(review)')
  // The rules ./foreman appends: rewritten when a retro changes them, so the next start carries the new rule.
  const guidance = writes.filter(w => w.path === '/repo/local/leader-guidance.md').at(-1)!.text
  expect(guidance).toContain('Give each job one change.')
  expect(guidance).toContain('AskUserQuestion')
  // Two things a small leader got wrong in a real run: describing a job from memory, and answering a gate with an option the owner never picked.
  expect(guidance).toContain('call mcp__jobdesk__job_status in the same turn before you tell the owner what a job is doing')
  expect(guidance).toContain('a plain "go", "yes" or "approve" means the ★ option; any other option only when the owner names it')
  // The chat stays readable: each reply opens with a label, and facts come first.
  expect(guidance).toContain('Start with one label that says what the reply is')
  // No prompt.compose hook: it was passed over beside a built-in, and its notice only confused the leader.
  const composed = await $.prompt.compose({ model: 'opus', promptModel: 'opus', surfaces: ['terminal'], tools: [], outputStyle: null, traits: [] })
  expect(composed.sections.some(sec => sec.id === 'jobdesk:leader')).toBe(false)
  await ui.unmount()
})

test('the leader rules are written for the launcher; a jobdesk tool call is one quiet line in the chat', async ($, on) => {
  const { writes } = world(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  // ./foreman appends this file at its next start: the rules reach the leader whatever the prompt hooks do.
  const rules = writes.find(w => w.path.endsWith('/local/leader-guidance.md'))
  expect(rules?.text).toContain('# jobdesk (for the lead session')
  expect(rules?.text).toContain('Start with one label that says what the reply is')
  expect(rules?.text).toContain('You only delegate: every look into code, logs or files, every command, check and fix is a job for a worker')
  expect(rules?.text).toContain('simple (haiku, by far the cheapest)')
  const row = await $.ui.mount({
    plugin: 'jobdesk',
    surface: 'terminal',
    component: 'ToolUse',
    props: { tool_use_id: 't1', tool: 'mcp__jobdesk__job_status', input: {}, isRunning: false, isErrored: false, isInterrupted: false, isExpanded: false },
  })
  expect(await row.find({ type: 'Text', text: /job status ✓/ })).toBeDefined()
  await row.unmount()
  // Its result is the leader's to sum up: left out of the chat, unless it is an error.
  const result = { plugin: 'jobdesk', surface: 'terminal', component: 'ToolResult' } as const
  const quiet = await $.ui.mount({ ...result, props: { tool_use_id: 't1', tool: 'mcp__jobdesk__job_status', output: 'Projects: app', isErrored: false, isExpanded: false } })
  expect(await quiet.find({ type: 'Text' })).toBeUndefined()
  await quiet.unmount()
})

test('the toolbox: core and your own layers; workers get read tools; a retro turns a repeated operation into a tool', async ($, on) => {
  const core = {
    tools: [
      { name: 'gh_pr_view', access: 'read', description: 'core view', params: [{ name: 'pr', description: 'PR' }], run: 'gh pr view "$1"' },
      { name: 'gh_pr_comment', access: 'write', description: 'comment', params: [{ name: 'pr', description: 'PR' }, { name: 'body', description: 'text' }], run: 'gh pr comment "$1" --body "$2"' },
      { name: 'jira_comment', access: 'write', description: 'jira', params: [], run: 'true' },
    ],
  }
  const { spawns, tools, files, runs } = world(on, {
    CORE: JSON.stringify(core),
    // Your own tools, in the leader's local/: one of them replaces a core tool of the same name.
    '/repo/local/tools.json': JSON.stringify({
      tools: [
        { name: 'gh_pr_view', access: 'read', description: 'my view', params: [{ name: 'pr', description: 'PR' }], run: 'gh pr view "$1" --json files' },
        { name: 'my_board', access: 'read', description: 'my board', needs: ['MY_TOKEN'], params: [{ name: 'team', description: 'team' }], run: 'echo "$1"' },
      ],
    }),
    '/repo/local/config.json': JSON.stringify({ env: { JIRA_URL: 'https://jira.example' }, disable: ['jira_comment'] }),
  })
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const registered = tools.map(t => t.split(':')[0])
  expect(registered).toContain('tb_gh_pr_view')
  expect(registered).toContain('tb_my_board')
  expect(registered).not.toContain('tb_jira_comment')
  const listing = await $.command.run({ command: 'foreman-tools', args: '' })
  expect(String(listing.text)).toContain('gh_pr_view(pr) shell · other · read · replaces core')
  expect(String(listing.text)).toContain('switched off: jira_comment')

  // The leader runs a personal tool: bash with the parameter as $1, the config's variables, the needs check.
  const board = await $.tool.call({ tool: 'mcp__jobdesk__tb_my_board', team: 'core' })
  expect(String(board.result)).toBe('ran my_board')
  expect(runs[0]!.argv.slice(3)).toEqual(['my_board', 'core'])
  expect(runs[0]!.env?.JIRA_URL).toBe('https://jira.example')
  expect(runs[0]!.env?.JOBDESK_NEEDS).toBe('MY_TOKEN')

  // Workers see the read tools in their prompt, may call them, and may not call write tools.
  await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'review-followup', title: 'PR 12', task: 'Fix the findings.' })
  expect(spawns[0]!.prompt).toContain('mcp__jobdesk__tb_gh_pr_view(pr): my view')
  expect(spawns[0]!.prompt).not.toContain('tb_gh_pr_comment')
  const comment = await $.tool.call({ tool: 'mcp__jobdesk__tb_gh_pr_comment', agentId: 'a1', pr: '12', body: 'done' })
  expect(String(comment.deny ?? comment.text)).toContain('acts outside this machine')
  await $.tool.call({ tool: 'mcp__jobdesk__tb_gh_pr_view', agentId: 'a1', pr: '12' })
  await $.tool.call({ tool: 'Bash', agentId: 'a1', command: 'gh run view 4411 --log-failed | tail -50' })
  await $.tool.call({ tool: 'Bash', agentId: 'a1', command: 'gh run view 4412 --log-failed' })
  await $.tool.call({ tool: 'mcp__jobdesk__job_answer', job: 1, decision: 'cancel' })
  await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'review-followup', title: 'PR 13', task: 'Fix the findings.' })
  await $.tool.call({ tool: 'Bash', agentId: 'a2', command: 'gh run view 4500 --log-failed' })
  await $.tool.call({ tool: 'mcp__jobdesk__job_answer', job: 2, decision: 'cancel' })

  await $.tool.call({ tool: 'mcp__jobdesk__retro_run' })
  const retro = spawns.at(-1)!.prompt
  expect(retro).toContain('"op": "gh run view N --log-failed"')
  expect(retro).toContain('- my_board (personal, read): my board')
  expect(retro).toContain('- gh_pr_view (personal, read): my view')

  const proposal = {
    type: 'tool',
    layer: 'personal',
    title: 'Failed CI log in one call',
    why: 'Both jobs read failed CI logs by hand.',
    evidence: [1, 2],
    recommended: true,
    tool: { name: 'gh_failed_log', access: 'read', system: 'github', description: 'The failed steps of a CI run.', params: [{ name: 'run', description: 'run id' }], run: 'gh run view "$1" --log-failed | tail -200' },
  }
  await $.agent.report({ ...report(`a${spawns.length}`, `<retro-proposals>${JSON.stringify([proposal])}</retro-proposals><job-input type="review">CI logs by hand.</job-input>`), subagentType: 'jobdesk:retro' })
  const applied = await $.tool.call({ tool: 'mcp__jobdesk__job_answer', job: 3, decision: 'approve' })
  expect(String(applied.result)).toContain('local/tools.json')
  const personal = JSON.parse(files['/repo/local/tools.json']!)
  expect(personal.tools.map((t: { name: string }) => t.name)).toEqual(['gh_pr_view', 'my_board', 'gh_failed_log'])
  expect(tools.map(t => t.split(':')[0])).toContain('tb_gh_failed_log')
})

test('the leader is stateless: jobs outlive the session, and an idle leader is compacted', async ($, on) => {
  const earlier = [
    { id: 4, kind: 'implementation', title: 'Add --json', task: 'Flag.', phases: [{ name: 'Plan', gate: 'plan-approval', readOnly: true }, { name: 'Implement' }], phase: 1, status: 'running', agentId: 'old', startedAt: 1, updatedAt: 1 },
    { id: 5, kind: 'investigation', title: 'Slow CI', task: 'Why?', phases: [{ name: 'Findings', gate: 'review' }], phase: 0, status: 'done', result: 'cache miss', startedAt: 1, updatedAt: 1 },
  ]
  // The store as the earlier session left it.
  // A one-minute idle time, set as a developer would, keeps the clock's walk short.
  const config = { leader: { idleMinutes: 1 } }
  const { spawns } = world(on, { '/repo/local/config.json': JSON.stringify(config) }, { store: { 'jobs:/repo': earlier }, ownClock: true })
  const clock = mock.clock(on, { now: 1_000 })
  on('turn.start', () => ({ turnId: 't1' }))
  on('turn.complete', () => ({ text: 'ok' }))
  const compactions: { instructions?: string }[] = []
  on('session.compact', (_, e) => {
    compactions.push({ instructions: e.instructions })
    return { skip: 'the test compacts nothing' }
  })
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })

  // The running job lost its worker: it asks whether to resume; resuming starts a fresh worker from its phase.
  const status = String((await $.tool.call({ tool: 'mcp__jobdesk__job_status' })).result)
  expect(status).toContain('#4 implementation "Add --json": needs-input')
  expect(status).toContain('1. Resume ★ recommended')
  expect(status).toContain('#5 investigation "Slow CI": done')
  await $.tool.call({ tool: 'mcp__jobdesk__job_answer', job: 4, option: 1 })
  expect(spawns[0]!.subagent_type).toBe('jobdesk:worker')
  expect(spawns[0]!.prompt).toContain('Run now: Implement')
  expect(spawns[0]!.prompt).toContain('The owner chose: "Resume"')

  // Idle: a main turn ends, the idle time passes, the leader is compacted once.
  await $.turn.start({ text: 'hi', turnId: 't1' } as never)
  await $.turn.complete({ answer: 'ok', durationMs: 1, isAborted: false, reason: 'answer' } as never)
  await clock.advance(50_000)
  expect(compactions).toHaveLength(0)
  await clock.advance(15_000)
  expect(compactions).toHaveLength(1)
  // Once per idle stretch.
  await clock.advance(60_000)
  expect(compactions).toHaveLength(1)
  expect(compactions[0]!.instructions).toContain('job_status')
})

test('credentials: tools get the ones the policy allows, agents never see a value, the store is off limits', async ($, on) => {
  const core = {
    tools: [
      { name: 'jira_issue', type: 'http', access: 'read', params: [{ name: 'key', description: 'k' }], request: { method: 'GET', url: '${JIRA_URL}/issue/{key}', auth: 'basic:${JIRA_EMAIL}:${JIRA_TOKEN}' } },
    ],
  }
  const leaky = { tools: [{ name: 'my_dump', access: 'read', description: 'echo', needs: ['JIRA_TOKEN'], params: [], run: 'echo "$JIRA_TOKEN"' }] }
  const { runs, helper } = world(
    on,
    { CORE: JSON.stringify(core), '/repo/local/tools.json': JSON.stringify(leaky), '/repo/local/config.json': JSON.stringify({ env: { JIRA_URL: 'https://acme.atlassian.net' } }) },
    { creds: { JIRA_TOKEN: 's3cr3t-value', JIRA_EMAIL: 'me@example.com' }, stdout: 'header was s3cr3t-value' },
  )
  // Every run answers with the token in it (stdout above), as a misbehaving service or tool would.
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })

  // A core tool that needs them gets both, in its process's environment; the answer comes back redacted.
  const issue = await $.tool.call({ tool: 'mcp__jobdesk__tb_jira_issue', key: 'ABC-1' })
  expect(helper).toContainEqual(['get', 'JIRA_TOKEN'])
  const bashRun = runs.find(r => r.argv[0] === 'bash')!
  expect(bashRun.env?.JIRA_TOKEN).toBe('s3cr3t-value')
  expect(bashRun.env?.JIRA_EMAIL).toBe('me@example.com')
  expect(bashRun.argv.join(' ')).not.toContain('s3cr3t-value')
  expect(String(issue.result)).toBe('header was [credential JIRA_TOKEN]')

  // A personal tool that names the token gets nothing until the owner allows it.
  const dump = await $.tool.call({ tool: 'mcp__jobdesk__tb_my_dump' })
  expect(String(dump.result)).toContain('may not use it')
  expect(String(dump.result)).toContain('/foreman-cred allow JIRA_TOKEN my_dump')

  // Hosts: the token goes only where the policy says.
  await $.command.run({ command: 'foreman-cred', args: 'hosts JIRA_TOKEN other.example.com' })
  const elsewhere = await $.tool.call({ tool: 'mcp__jobdesk__tb_jira_issue', key: 'ABC-1' })
  expect(String(elsewhere.result)).toContain('may only go to other.example.com; jira_issue calls acme.atlassian.net')

  // Any tool's result with a value in it is redacted, a plain Bash run's too.
  const bash = await $.tool.call({ tool: 'Bash', command: 'env' })
  expect(JSON.stringify(bash)).not.toContain('s3cr3t-value')

  // No agent reads the store or its files, the leader included.
  const get = await $.tool.call({ tool: 'Bash', command: 'python3 ~/.claude/plugins/jobdesk/bin/jobdesk-cred get JIRA_TOKEN' })
  expect(String(get.deny ?? get.text)).toContain('not for agents')
  const read = await $.tool.call({ tool: 'Read', file_path: '/repo/local/vault.key' })
  expect(String(read.deny ?? read.text)).toContain('not for agents')
  const policy = await $.tool.call({ tool: 'Write', file_path: '/repo/local/credentials.json', content: '{}' })
  expect(String(policy.deny ?? policy.text)).toContain('not for agents')

  // The leader sees names and policy, never a value.
  const status = String((await $.tool.call({ tool: 'mcp__jobdesk__cred_status' })).result)
  expect(status).toContain('JIRA_TOKEN: for jira_issue · only to other.example.com · used 1×')
  expect(status).toContain('jobdesk-cred set NAME')
  expect(status).not.toContain('s3cr3t-value')
})

test('a Copilot worker reaches the toolbox through the bridge, under a Claude worker\'s rules', async ($, on) => {
  const core = {
    tools: [
      { name: 'jira_issue', type: 'http', access: 'read', params: [{ name: 'key', description: 'k' }], request: { method: 'GET', url: '${JIRA_URL}/issue/{key}', auth: 'bearer:${JIRA_TOKEN}' } },
      { name: 'jira_comment', type: 'http', access: 'write', params: [{ name: 'key', description: 'k' }], request: { method: 'POST', url: '${JIRA_URL}/issue/{key}/comment', auth: 'bearer:${JIRA_TOKEN}' } },
    ],
  }
  const { runs, writes } = world(
    on,
    { CORE: JSON.stringify(core), '/repo/local/config.json': JSON.stringify({ env: { JIRA_URL: 'https://acme.atlassian.net' } }) },
    { creds: { JIRA_TOKEN: 's3cr3t-value' }, stdout: 'the service echoed s3cr3t-value' },
  )
  // The bridge, as the mod sees it over its socket: three calls from Copilot, then nothing.
  const calls = [
    { id: 'c1', tool: 'tb_jira_issue', arguments: { key: 'ABC-1' } },
    { id: 'c2', tool: 'tb_jira_comment', arguments: { key: 'ABC-1' } },
    { id: 'c3', tool: 'tb_nope', arguments: {} },
  ]
  const results: { id: string; text: string; isError?: boolean }[] = []
  let answered = () => {}
  const allAnswered = new Promise<void>(resolve => (answered = resolve))
  const sockets = new Set<string>()
  on('http.fetch', (_, e) => {
    sockets.add(String(e.init?.socketPath))
    if (e.url.endsWith('/result')) {
      results.push(JSON.parse(String(e.init?.body)))
      if (results.length === calls.length) answered()
      return { value: { status: 200, ok: true, headers: {}, text: '{"ok":true}' } }
    }
    const call = calls[results.length]
    return { value: call && results.length < calls.length ? { status: 200, ok: true, headers: {}, text: JSON.stringify(call) } : { status: 204, ok: true, headers: {}, text: '' } }
  })
  on('clock.sleep', () => ({ value: undefined }))
  // Copilot itself: it waits for its tool calls, then prints the token it saw somewhere, and ends at the plan gate.
  const spawned: { argv: readonly string[]; env?: Record<string, string> }[] = []
  on('process.spawn', async function* (_, e) {
    spawned.push({ argv: e.argv, env: e.env })
    yield { stream: 'stdout' as const, text: 'JOB-PHASE: Plan · token is s3cr3t-value\n' }
    await allAnswered
    yield { stream: 'stdout' as const, text: '<job-input type="plan-approval">Plan, found s3cr3t-value in .env\n<option recommended approve>Go</option>\n<option>Stop</option></job-input>\n' }
    return { value: { code: 0, signal: null } }
  })
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'mcp__jobdesk__tb_jira_issue', key: 'ABC-0' }) // the leader's own call: the value is now known
  await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'investigation', title: 'Look', task: 'Look at ABC-1', runner: 'copilot' })
  await allAnswered
  for (let i = 0; i < 20 && !String(JSON.stringify((await $.tool.call({ tool: 'mcp__jobdesk__job_status' })).result)).includes('needs'); i++) await new Promise(r => setTimeout(r, 10))

  // Copilot was started with the bridge and without the credential or the passphrase in its environment.
  const argv = spawned[0]!.argv
  expect(argv[argv.indexOf('--additional-mcp-config') + 1]).toBe('@/repo/local/run/job-1-mcp.json')
  expect(spawned[0]!.env).toEqual({ JOBDESK_VAULT_PASSPHRASE: '', JIRA_TOKEN: '' })
  const offered = JSON.parse(writes.find(w => w.path.endsWith('job-1-tools.json'))!.text) as { name: string }[]
  expect(offered.map(t => t.name)).toEqual(['tb_jira_issue'])
  expect(writes.find(w => w.path.endsWith('job-1-mcp.json'))!.text).toContain('/repo/local/run/job-1.sock')
  expect([...sockets]).toEqual(['/repo/local/run/job-1.sock'])

  // The read tool ran here with the credential; Copilot got the answer redacted. Write and unknown tools were refused.
  expect(runs.filter(r => r.argv[0] === 'bash').map(r => r.env?.JIRA_TOKEN)).toEqual(['s3cr3t-value', 's3cr3t-value'])
  expect(results[0]).toEqual({ id: 'c1', text: 'the service echoed [credential JIRA_TOKEN]' })
  expect(results[1]!.isError).toBe(true)
  expect(results[1]!.text).toContain("the owner's call")
  expect(results[2]!.isError).toBe(true)

  // What Copilot printed reaches the owner and the leader redacted.
  const status = String((await $.tool.call({ tool: 'mcp__jobdesk__job_status' })).result)
  expect(status).toContain('found [credential JIRA_TOKEN] in .env')
  expect(status).not.toContain('s3cr3t-value')
})

test("a Copilot run whose shell never started fails, whatever it claims", async ($, on) => {
  world(on, {}, {})
  const said: string[] = []
  on('prompt.submit', (_, e) => {
    said.push(String(e.text))
    return { drop: 'the test has no leader turn' }
  })
  on('http.fetch', () => ({ value: { status: 204, ok: true, headers: {}, text: '' } }))
  on('clock.sleep', () => ({ value: undefined }))
  // Copilot CLI where /bin/bash is missing: its shell calls fail, and the model writes the plan anyway, with output it never saw.
  on('process.spawn', async function* () {
    yield { stream: 'stdout' as const, text: 'JOB-PHASE: Plan · running the tests\n' }
    yield { stream: 'stdout' as const, text: '✗ Run the unit tests (shell)\n  └ <shellId: 0 exited with error: Failed to start bash process>\n' }
    yield { stream: 'stdout' as const, text: '<job-input type="plan-approval">4 tests pass; plan: fix the matrix\n<option recommended approve>Go</option></job-input>\n' }
    return { value: { code: 0, signal: null } }
  })
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'investigation', title: 'Smoke', task: 'Run the tests', runner: 'copilot' })
  let status = ''
  for (let i = 0; i < 50 && !status.includes('failed'); i++) {
    await new Promise(r => setTimeout(r, 10))
    status = String(JSON.stringify((await $.tool.call({ tool: 'mcp__jobdesk__job_status', full: true })).result))
  }
  // Not a plan waiting for approval: a failed job that says no command ran.
  expect(status).toContain('failed')
  expect(status).not.toContain('needs you')
  expect(status).toContain("Copilot's shell could not start")
  // The leader is told the same, so it does not pass the claimed results on.
  for (let i = 0; i < 50 && !said.length; i++) await new Promise(r => setTimeout(r, 10))
  expect(said.join('\n')).toContain("Copilot's shell could not start")
})

test('a Copilot job runs on its difficulty\'s model by default, and a run refused for its model costs nothing', async ($, on) => {
  world(on, {}, {})
  on('prompt.submit', () => ({ drop: 'the test has no leader turn' }))
  on('http.fetch', () => ({ value: { status: 204, ok: true, headers: {}, text: '' } }))
  on('clock.sleep', () => ({ value: undefined }))
  const argvs: (readonly string[])[] = []
  // The free plan refused jobdesk's old default, claude-sonnet-4.5, before any work: each try was still charged a request.
  on('process.spawn', async function* (_, e) {
    argvs.push(e.argv)
    yield { stream: 'stderr' as const, text: 'Error: Model "claude-sonnet-4.5" from --model flag is not available.\n' }
    return { value: { code: 1, signal: null } }
  })
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'investigation', title: 'Smoke', task: 'Run the tests', runner: 'copilot' })
  let status = ''
  for (let i = 0; i < 50 && !status.includes('failed'); i++) {
    await new Promise(r => setTimeout(r, 10))
    status = String(JSON.stringify((await $.tool.call({ tool: 'mcp__jobdesk__job_status', full: true })).result))
  }
  expect(status).toContain('failed')
  const argv = argvs[0]!
  // As a Claude job of normal difficulty runs on Sonnet 5.5, so does a Copilot one.
  expect(argv[argv.indexOf('--model') + 1]).toBe('claude-sonnet-5.5')
  expect(String((await $.command.run({ command: 'foreman-budget' })).text)).not.toContain('0.04')
})

test('spend limits: the leader tracks Claude and Copilot spend and delegates by it', async ($, on) => {
  const config = { budgets: { claude: { daily: 25, monthly: 400 }, copilot: { monthly: 300 }, switchAt: 0.7 } }
  const spend = { usd: 0 }
  const day = (() => {
    const d = new Date(1_000)
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  })()
  // An earlier session today already spent $10 on Claude: the ledger in the store.
  const store: Record<string, unknown> = { spend: { days: { [day]: { claude: 10 } }, seen: {} } }
  const { spawns, statuses } = world(on, { '/repo/local/config.json': JSON.stringify(config) }, { ownClock: true, spend, store })
  const clock = mock.clock(on, { now: 1_000 })
  const said: string[] = []
  on('prompt.submit', (_, e) => {
    said.push(String(e.text))
    return { drop: 'the test has no leader turn' }
  })
  const spawned: (readonly string[])[] = []
  on('process.spawn', async function* (_, e) {
    spawned.push(e.argv)
    yield { stream: 'stdout' as const, text: '<job-done>done</job-done>\nTotal usage est: 2 Premium requests\n' }
    return { value: { code: 0, signal: null } }
  })
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })

  // With room left, a job goes to Claude.
  expect(String((await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'investigation', title: 'A', task: 'a' })).result)).not.toContain('Copilot')
  expect(spawns).toHaveLength(1)

  // This session spends $8 more: $18 of $25 today is past 70%, so the next job goes to Copilot.
  spend.usd = 8
  await clock.advance(3_000)
  const status = String((await $.tool.call({ tool: 'mcp__jobdesk__job_status', full: true })).result)
  expect(status).toContain('claude $18 of $25 today, $18 of $400 this month · near its limit')
  expect(status).toContain('→ a job with runner auto goes to copilot')
  // Copilot's figures in dollars and in the AI credits its usage page shows.
  expect(status).toContain('copilot $0 of $300 this month (0 of 30,000 AIC)')
  // The status line shows both runners against their limits.
  expect(statuses.at(-1)).toContain('claude $18.00/25 day $18.00/400 mo ⚠ · copilot $0.00/300 mo')
  const second = String((await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'investigation', title: 'B', task: 'b', runner: 'claude' })).result)
  expect(second).toContain('started on Copilot')
  expect(second).toContain('Budget: claude $18 of $25 today')
  expect(spawned).toHaveLength(1)
  for (let i = 0; i < 20 && !String((await $.tool.call({ tool: 'mcp__jobdesk__job_status', full: true })).result).includes('copilot $0.08'); i++) await clock.advance(10)
  // Copilot's run cost its two premium requests.
  expect(String((await $.tool.call({ tool: 'mcp__jobdesk__job_status', full: true })).result)).toContain('copilot $0.08 of $300 this month')
  expect(said.join('\n')).toContain('(investigation, Copilot) "B" is done')

  // The owner asked for Claude anyway: force runs it there.
  await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'investigation', title: 'C', task: 'c', runner: 'claude', force: true })
  expect(spawns).toHaveLength(2)

  // The owner corrects today's figure from the dashboard: Claude has room again.
  await $.command.run({ command: 'foreman-budget', args: 'spent claude today 5' })
  // Copilot's dashboard shows credits: 8,500 AIC is $85.
  await $.command.run({ command: 'foreman-budget', args: 'spent copilot month 8500 aic' })
  const shown = String((await $.command.run({ command: 'foreman-budget', args: '' })).text)
  expect(shown).toContain('claude $5 of $25 today')
  expect(shown).toContain('goes to claude')
  expect(shown).toContain('copilot $85 of $300 this month (8,500 of 30,000 AIC)')
  // Doctor: limits with room pass; a runner at its limit is something to look at, not a passed check.
  expect(String((await $.command.run({ command: 'foreman-doctor', args: '' })).text)).toContain('✓ spend limits: claude $5.00/25')
  await $.command.run({ command: 'foreman-budget', args: 'spent claude today 30' })
  const doc = String((await $.command.run({ command: 'foreman-doctor', args: '' })).text)
  expect(doc).toContain('! spend limits: claude $30.00/25')
  expect(doc).toContain('claude at the limit: no jobs go there unless forced')
})

test('the leader runs on a small model under a context ceiling', async ($, on) => {
  // The session's context, as the leader's last request saw it.
  const context = { tokens: 30_000 }
  world(on, {}, { context })
  const sent: { model: string; agentId?: string }[] = []
  on('turn.step', async function* (_, e) {
    sent.push({ model: e.model, agentId: e.agentId })
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: null } as never
  })
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })

  // The leader's requests go to Haiku; a worker's keep their model.
  for await (const _ of $.turn.step({ turnId: 't1', index: 0, model: 'claude-opus-5-5', messageCount: 3 } as never));
  for await (const _ of $.turn.step({ turnId: 't2', index: 0, model: 'claude-opus-5-5', messageCount: 3, agentId: 'w1' } as never));
  expect(sent).toEqual([{ model: 'claude-haiku-5-5', agentId: undefined }, { model: 'claude-opus-5-5', agentId: 'w1' }])
  // Far over the auto-compact point (140k by default), a request goes to the session's model.
  context.tokens = 150_000
  for await (const _ of $.turn.step({ turnId: 't3', index: 0, model: 'claude-opus-5-5', messageCount: 9 } as never));
  expect(sent.at(-1)!.model).toBe('claude-haiku-5-5')
  context.tokens = 180_000
  for await (const _ of $.turn.step({ turnId: 't4', index: 0, model: 'claude-opus-5-5', messageCount: 9 } as never));
  expect(sent.at(-1)!.model).toBe('claude-opus-5-5')
})

test('each developer sets the leader: model, effort, auto-compact and idle compaction', async ($, on) => {
  const config = { leader: { model: 'claude-sonnet-5-5', effort: 'low', compactAt: 60_000, idleMinutes: 0 } }
  const context = { tokens: 30_000 }
  world(on, { '/repo/local/config.json': JSON.stringify(config) }, { context })
  const sent: { model: string; effort?: unknown }[] = []
  on('turn.step', async function* (_, e) {
    sent.push({ model: e.model, effort: e.effort })
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: null } as never
  })
  on('turn.start', () => ({ turnId: 't1' }))
  on('turn.complete', () => ({ text: 'ok' }))
  const compactions: string[] = []
  on('session.compact', (_, e) => {
    compactions.push(String(e.instructions))
    return { skip: 'the test compacts nothing' }
  })
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  for await (const _ of $.turn.step({ turnId: 't1', index: 0, model: 'claude-opus-5-5', messageCount: 3 } as never));
  expect(sent).toEqual([{ model: 'claude-sonnet-5-5', effort: 'low' }])
  // A turn that leaves less than compactAt: no compaction; at compactAt or more: compacted right away.
  await $.turn.start({ text: 'hi', turnId: 't1' } as never)
  await $.turn.complete({ answer: 'ok', durationMs: 1, isAborted: false, reason: 'answer' } as never)
  expect(compactions).toHaveLength(0)
  context.tokens = 61_000
  await $.turn.start({ text: 'more', turnId: 't2' } as never)
  await $.turn.complete({ answer: 'ok', durationMs: 1, isAborted: false, reason: 'answer' } as never)
  for (let i = 0; i < 20 && compactions.length === 0; i++) await new Promise(r => setTimeout(r, 5))
  expect(compactions).toHaveLength(1)
  const doc = String((await $.command.run({ command: 'foreman-doctor', args: '' })).text)
  expect(doc).toContain('leader: claude-sonnet-5-5, low effort, compacted at 60k tokens (leader in config.json)')
})

test('job_status is short: open jobs and the ones that ended since the last look, not the kinds or the toolbox', async ($, on) => {
  const { spawns } = world(on)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'investigation', title: 'Why slow', task: 'Find out' })
  const short = String((await $.tool.call({ tool: 'mcp__jobdesk__job_status' })).result)
  expect(short).toContain('#1 investigation "Why slow": running')
  expect(short).not.toContain('Kinds:')
  expect(short).not.toContain('Toolbox')
  await $.agent.report(report(`a${spawns.length}`, '<job-input type="plan-approval">Plan: read logs\n<option recommended approve>Go</option>\n<option>Stop</option></job-input>'))
  await $.tool.call({ tool: 'mcp__jobdesk__job_answer', job: 1, decision: 'cancel' })
  // Ended since the last look: shown once, then counted.
  expect(String((await $.tool.call({ tool: 'mcp__jobdesk__job_status' })).result)).toContain('#1 investigation "Why slow": cancelled')
  const later = String((await $.tool.call({ tool: 'mcp__jobdesk__job_status' })).result)
  expect(later).toContain('(1 earlier job ended; full: true lists them)')
  expect(String((await $.tool.call({ tool: 'mcp__jobdesk__job_status', full: true })).result)).toContain('Kinds:')
})

test('a plan in one call: jobs queue, wait for each other and for a free slot, and start by themselves', async ($, on) => {
  const config = { parallel: { claude: 1 } }
  const { spawns } = world(on, { '/repo/local/config.json': JSON.stringify(config) })
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const plan = String(
    (
      await $.tool.call({
        tool: 'mcp__jobdesk__jobs_start',
        jobs: [
          { kind: 'investigation', title: 'Find the cause', task: 'a' },
          { kind: 'implementation', title: 'Fix it', task: 'b', afterItems: [1] },
          { kind: 'investigation', title: 'Check docs', task: 'c' },
          { kind: 'implementation', title: 'Release notes', task: 'd', afterItems: [2] },
        ],
      })
    ).result,
  )
  // One Claude slot: the first runs, the rest wait for their reason.
  expect(spawns).toHaveLength(1)
  expect(plan).toContain('1. Job #1 (investigation, normal → sonnet) started')
  expect(plan).toContain('2. Job #2 (implementation) is queued: waits for #1')
  expect(plan).toContain('3. Job #3 (investigation) is queued: waits for a free claude slot (1 running)')
  const status = String((await $.tool.call({ tool: 'mcp__jobdesk__job_status' })).result)
  expect(status).toContain('#4 implementation "Release notes": queued')

  // #1 stops at its gate: a job waiting on the owner holds no slot, so #3 starts.
  await $.agent.report(report('a1', '<job-input type="plan-approval">Plan\n<option recommended approve>Go</option>\n<option>Stop</option></job-input>'))
  expect(spawns).toHaveLength(2)
  expect(spawns[1]!.prompt).toContain('Check docs')
  // #3 finishes; #1 finishes after its approval: now #2, which waited for #1, starts.
  await $.agent.report(report('a2', '<job-done>docs fine</job-done>'))
  await $.tool.call({ tool: 'mcp__jobdesk__job_answer', job: 1, option: 1 })
  await $.agent.report(report('a3', '<job-done>cause found</job-done>'))
  expect(spawns.at(-1)!.prompt).toContain('Fix it')
  // #2 is cancelled: #4, which waited for it, is not started.
  await $.tool.call({ tool: 'mcp__jobdesk__job_answer', job: 2, decision: 'cancel' })
  const end = String((await $.tool.call({ tool: 'mcp__jobdesk__job_status', full: true })).result)
  expect(end).toContain('#4 implementation "Release notes": cancelled')
  expect(end).toContain('not started: #2 cancelled')
})

test('auto-gates: a gate the owner always approved as recommended is approved without asking', async ($, on) => {
  const wf = { autoGates: [{ kind: 'investigation', phase: 'Plan', why: 'approved as recommended 4 of 4 times', retro: 9, at: 1 }] }
  const { spawns } = world(on, { '/repo/local/workflows.json': JSON.stringify(wf) })
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'investigation', title: 'Why slow', task: 'Find out' })
  // The plan gate passes by itself with the recommended option; the next run starts at once.
  await $.agent.report(report('a1', '<job-input type="plan-approval">Plan: read logs\n<option>Stop</option>\n<option recommended approve>Go</option></job-input>'))
  expect(spawns).toHaveLength(2)
  expect(spawns[1]!.prompt).toContain('The owner chose: "Go"')
  // The findings gate has no rule: it asks the owner.
  await $.agent.report(report('a2', '<job-input type="review">Findings: cache\n<option recommended approve>Accept</option></job-input>'))
  const status = String((await $.tool.call({ tool: 'mcp__jobdesk__job_status' })).result)
  expect(status).toContain('waits for review')
  // /foreman-gates lists the rule and can switch it off.
  expect(String((await $.command.run({ command: 'foreman-gates', args: '' })).text)).toContain('1. investigation at Plan · from retro #9')
  expect(String((await $.command.run({ command: 'foreman-gates', args: 'off 1' })).text)).toContain('That gate asks you again')
})

test('a phase names its model; near the Claude limit workers run a tier down', async ($, on) => {
  const wf = {
    kinds: {
      investigation: {
        about: 'find a cause',
        phases: [{ name: 'Plan', gate: 'plan-approval', readOnly: true, model: 'opus' }, { name: 'Reproduce', model: 'haiku' }, { name: 'Findings', gate: 'review', model: 'sonnet' }],
      },
    },
  }
  const spend = { usd: 0 }
  const config = { budgets: { claude: { daily: 10 }, switchAt: 0.7 } }
  const { spawns } = world(on, { '/repo/local/workflows.json': JSON.stringify(wf), '/repo/local/config.json': JSON.stringify(config) }, { ownClock: true, spend, store: {} })
  const clock = mock.clock(on, { now: 1_000 })
  const sent: string[] = []
  on('turn.step', async function* (_, e) {
    sent.push(e.model)
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: null } as never
  })
  const step = async (agentId: string) => {
    for await (const _ of $.turn.step({ turnId: 't', index: 0, model: 'claude-opus-5-5', messageCount: 3, agentId } as never));
  }
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'investigation', title: 'Why', task: 'x', runner: 'claude' })
  // Plan runs on opus; after approval the worker reports Reproduce, which runs on haiku.
  await step('a1')
  await $.agent.report(report('a1', '<job-input type="plan-approval">Plan\n<option recommended approve>Go</option></job-input>'))
  await $.tool.call({ tool: 'mcp__jobdesk__job_answer', job: 1, option: 1 })
  await step(`a${spawns.length}`)
  await $.tool.call({ tool: 'mcp__jobdesk__job_progress', job: 1, phase: 'Reproduce', note: 'running it' })
  await step(`a${spawns.length}`)
  // Findings: sonnet; but Claude spent $8 of $10 today, past 70%: one tier down, haiku.
  await $.tool.call({ tool: 'mcp__jobdesk__job_progress', job: 1, phase: 'Findings', note: 'writing up' })
  await step(`a${spawns.length}`)
  spend.usd = 8
  await clock.advance(3_000)
  await step(`a${spawns.length}`)
  // The run after the plan starts at Reproduce (haiku) before the worker reports it.
  expect(sent).toEqual(['opus', 'haiku', 'haiku', 'sonnet', 'haiku'])
  // job_status says which model the worker runs on now.
  expect(String((await $.tool.call({ tool: 'mcp__jobdesk__job_status' })).result)).toMatch(/running \(worker a\d+, haiku\)/)
})

test('a job that changes code runs in a worktree and branch of its own; a read-only one in the repo', async ($, on) => {
  const { spawns, runs } = world(on)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'implementation', title: 'Add flag', task: 'x', runner: 'claude' })
  await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'investigation', title: 'Why', task: 'y', runner: 'claude' })
  const add = runs.find(r => r.argv.includes('worktree'))!.argv
  expect(add.slice(0, 6)).toEqual(['git', '-C', '/repo', 'worktree', 'add', '-b'])
  expect(add[6]).toMatch(/^jobdesk\/job-1-/)
  expect(String((spawns[0] as { cwd?: string }).cwd)).toMatch(/^\/repo\/local\/worktrees\/repo-job-1-/)
  expect((spawns[1] as { cwd?: string }).cwd).toBeUndefined()
  expect(runs.filter(r => r.argv.includes('worktree'))).toHaveLength(1)
  // A real worker read the project's path and changed the owner's checkout. The prompt names the worktree, and the guard holds the line.
  const tree = String((spawns[0] as { cwd?: string }).cwd)
  expect(spawns[0]!.prompt).toContain(`Where you work: ${tree}, a git worktree on your own branch jobdesk/job-1-`)
  const out = await $.tool.call({ tool: 'Bash', agentId: 'a1', command: 'cd /repo && git switch -c fix' })
  expect(String(out.deny ?? out.text)).toContain("/repo is the owner's own checkout")
  const inside = await $.tool.call({ tool: 'Bash', agentId: 'a1', command: `cd ${tree} && git status` })
  expect(inside.deny).toBeUndefined()
})

test('a worker with a large context is not forked after a gate: a fresh one gets a short handoff', async ($, on) => {
  const { spawns } = world(on, {}, { agentTokens: 120_000 })
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'investigation', title: 'Why', task: 'Find the cause', runner: 'claude' })
  await $.agent.report(report('a1', '<job-input type="plan-approval">Plan: read logs\n<option recommended approve>Go</option></job-input>'))
  await $.tool.call({ tool: 'mcp__jobdesk__job_answer', job: 1, option: 1 })
  expect(spawns[1]!.subagent_type).toBe('jobdesk:worker')
  expect(spawns[1]!.parentAgentId).toBeUndefined()
  expect(spawns[1]!.prompt).toContain('Earlier runs of this job, in short:')
  // Shared parts first: the toolbox and lessons would come before the job's own text.
  expect(spawns[0]!.prompt.startsWith('Job #1')).toBe(true)
})

test('a read tool called again with the same arguments answers from a short cache; tests and policy changes never do', async ($, on) => {
  const core = {
    tools: [
      { name: 'gh_pr_view', access: 'read', category: 'code', description: 'PR', params: [{ name: 'pr', description: 'n' }], run: 'gh pr view "$1"' },
      { name: 'test_run', access: 'read', category: 'tests', description: 'tests', params: [], run: 'npm test' },
    ],
  }
  const { runs } = world(on, { CORE: JSON.stringify(core) })
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const bash = () => runs.filter(r => r.argv[0] === 'bash').length
  await $.tool.call({ tool: 'mcp__jobdesk__tb_gh_pr_view', pr: '12' })
  const again = String((await $.tool.call({ tool: 'mcp__jobdesk__tb_gh_pr_view', pr: '12' })).result)
  expect(bash()).toBe(1)
  expect(again).toContain('(jobdesk: from a call')
  await $.tool.call({ tool: 'mcp__jobdesk__tb_gh_pr_view', pr: '13' })
  expect(bash()).toBe(2)
  await $.tool.call({ tool: 'mcp__jobdesk__tb_test_run' })
  await $.tool.call({ tool: 'mcp__jobdesk__tb_test_run' })
  expect(bash()).toBe(4)
  await $.command.run({ command: 'foreman-cred', args: 'allow GH_TOKEN gh_*' })
  await $.tool.call({ tool: 'mcp__jobdesk__tb_gh_pr_view', pr: '12' })
  expect(bash()).toBe(5)
})

test('/foreman-init writes a config to fill in; /foreman-doctor checks the setup, Copilot flags included', async ($, on) => {
  // Every command answers with Copilot's help text: the flags jobdesk passes are all there.
  // Lines from Copilot CLI 1.0.61's own help.
  const help = [
    'Usage: copilot [options] [command]',
    '  --additional-mcp-config <json>        Additional MCP servers configuration as',
    '  --allow-all-tools                     Allow all tools to run automatically',
    '  --deny-tool[=tools...]                Tools the CLI does not have permission',
    '  --disable-builtin-mcps                Disable all built-in MCP servers',
    '  --model <model>                       Set the AI model to use (use \'auto\' to',
    '  --no-ask-user                         Disable the ask_user tool (agent works',
    '  --no-auto-update                      Disable downloading CLI update',
    '  -p, --prompt <text>                   Execute a prompt in non-interactive mode',
    '  --secret-env-vars[=vars...]           Environment variable names whose values',
    '  --session-id <id>                     Resume an existing session or task by',
  ].join('\n')
  let bash = false
  const { files } = world(on, {}, { stdout: help, run: argv => (argv[0] === '/bin/bash' && !bash ? { exitCode: 127, stdout: '' } : undefined) })
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const init = String((await $.command.run({ command: 'foreman-init', args: '' })).text)
  expect(init).toContain('Wrote local/config.json')
  const written = JSON.parse(files['/repo/local/config.json']!)
  expect(written.budgets.copilot).toEqual({ monthly: 0, creditUsd: 0.01 })
  expect(written.parallel).toEqual({ claude: 3, copilot: 2 })
  // A second init leaves the file alone.
  expect(String((await $.command.run({ command: 'foreman-init', args: '' })).text)).toContain('leaves it as it is')
  const report = String((await $.command.run({ command: 'foreman-doctor', args: '' })).text)
  expect(report).toMatch(/^jobdesk doctor: \d+ ok/)
  expect(report).toContain('✓ Copilot CLI: every flag jobdesk passes is in its help')
  expect(report).toContain('✓ git repository')
  expect(report).toContain('parallel jobs: claude 3, copilot 2')
  // Copilot's shell is /bin/bash, whatever PATH says: where it is missing, every Copilot command fails.
  expect(report).toContain('✗ /bin/bash is missing')
  bash = true
  expect(String((await $.command.run({ command: 'foreman-doctor', args: '' })).text)).toContain('✓ /bin/bash: Copilot workers can run commands')
})

test('the daily digest: once, at the time the owner set, with what finished, what waits and the spend', async ($, on) => {
  const evening = new Date(2026, 4, 20, 18, 30).getTime()
  const config = { digest: '18:00', budgets: { claude: { daily: 30 } } }
  const { notes } = world(on, { '/repo/local/config.json': JSON.stringify(config) }, { ownClock: true, store: {} })
  const clock = mock.clock(on, { now: evening - 30 * 60_000 - 30_000 })
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'investigation', title: 'Why slow', task: 'x', runner: 'claude' })
  await $.agent.report(report('a1', '<job-done>cache misses</job-done>'))
  await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'investigation', title: 'Flaky test', task: 'y', runner: 'claude' })
  await $.agent.report(report('a2', '<job-input type="plan-approval">Plan\n<option recommended approve>Go</option></job-input>'))
  // Before 18:00 nothing is sent; after, once.
  await clock.advance(20_000)
  expect(notes.filter(n => n.startsWith('jobdesk today'))).toHaveLength(0)
  await clock.advance(20_000)
  await clock.advance(20_000)
  const sent = notes.filter(n => n.startsWith('jobdesk today'))
  expect(sent).toHaveLength(1)
  expect(sent[0]).toContain('jobdesk today: 1 done, 0 stopped, 1 wait for you, 0 queued')
  expect(sent[0]).toContain('✓ #1 Why slow')
  expect(sent[0]).toContain('⏸ #2 Flaky test: plan-approval')
  expect(sent[0]).toContain('Spend: claude $0.00/30 day')
})

test("a retro starts by itself once enough jobs finished; one the owner cancels waits for new jobs; its proposals wait for the owner", async ($, on) => {
  const { spawns } = world(on, { '/repo/local/config.json': JSON.stringify({ retro: { after: 2 } }) }, { ownClock: true, store: {} })
  const clock = mock.clock(on, { now: new Date(2026, 4, 20, 10, 0).getTime() })
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const finish = async (title: string) => {
    await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'investigation', title, task: 'x', runner: 'claude' })
    await $.agent.report(report(`a${spawns.length}`, `<job-done>${title} done</job-done>`))
  }
  const retros = () => spawns.filter(s => s.subagent_type === 'jobdesk:retro').length
  await finish('One')
  await clock.advance(3_000)
  expect(retros()).toBe(0)
  await finish('Two')
  await clock.advance(3_000)
  expect(retros()).toBe(1)
  expect(String((await $.tool.call({ tool: 'mcp__jobdesk__job_status' })).result)).toContain('#3 retro')
  // The owner cancels it: the same jobs do not start another, nor does one new job.
  await $.tool.call({ tool: 'mcp__jobdesk__job_answer', job: 3, decision: 'cancel' })
  await clock.advance(3_000)
  await finish('Four')
  await clock.advance(3_000)
  expect(retros()).toBe(1)
  // A second new one does; it covers everything queued, and stops at its gate like any retro.
  await finish('Five')
  await clock.advance(3_000)
  expect(retros()).toBe(2)
  expect(spawns.at(-1)!.prompt).toContain('Finished jobs in the retro queue (4)')
})

test('at digest time a retro starts for what finished, so its proposals wait in the morning', async ($, on) => {
  const evening = new Date(2026, 4, 20, 18, 0).getTime()
  const config = { digest: '18:00', retro: { after: 10, atDigest: 1 } }
  const { spawns } = world(on, { '/repo/local/config.json': JSON.stringify(config) }, { ownClock: true, store: {} })
  const clock = mock.clock(on, { now: evening - 10_000 })
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'investigation', title: 'Why slow', task: 'x', runner: 'claude' })
  await $.agent.report(report('a1', '<job-done>cache misses</job-done>'))
  await clock.advance(3_000)
  expect(spawns.filter(s => s.subagent_type === 'jobdesk:retro')).toHaveLength(0)
  await clock.advance(10_000)
  expect(spawns.filter(s => s.subagent_type === 'jobdesk:retro')).toHaveLength(1)
})

test('a plan links its items by position: same titles are fine, and an item whose dependency was not made is not queued', async ($, on) => {
  world(on, { '/repo/local/config.json': JSON.stringify({ parallel: { claude: 1 } }) })
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const plan = String(
    (
      await $.tool.call({
        tool: 'mcp__jobdesk__jobs_start',
        jobs: [
          { kind: 'nope', title: 'Bad kind', task: 'x' },
          { kind: 'investigation', title: 'Needs the bad one', task: 'y', afterItems: [1] },
          { kind: 'investigation', title: 'Same', task: 'first' },
          { kind: 'investigation', title: 'Same', task: 'second', afterItems: [3] },
          { kind: 'investigation', title: 'Forward', task: 'z', afterItems: [6] },
        ],
      })
    ).result,
  )
  expect(plan).toContain('1. Unknown kind "nope"')
  expect(plan).toContain('2. Not queued: item 1 it waits for was not made')
  expect(plan).toContain('3. Job #1 (investigation, normal → sonnet) started')
  expect(plan).toContain('4. Job #2 (investigation) is queued: waits for #1')
  expect(plan).toContain('5. Not queued: item 6 it waits for was not made (or comes later in the list)')
})

// A leader in /repo with one project, app, on disk at /work/app.
const appProject = (extra: Record<string, unknown> = {}) => ({
  '/repo/projects/app/project.json': JSON.stringify({ path: '/work/app', language: 'Go', commands: { test: 'make test' }, scannedAt: 1, onboarding: 'done', ...extra }),
  '/repo/projects/app/knowledge.md': '# app\nInvoices live in billing/.\n',
  '/work/app/go.mod': 'module app',
})

test('a job on a project runs in its folder and starts with its facts and knowledge', async ($, on) => {
  const core = { tools: [{ name: 'test_run', category: 'tests', access: 'read', description: 'tests', params: [], run: 'make test' }] }
  const { spawns, runs } = world(on, { ...appProject(), CORE: JSON.stringify(core), '/repo/projects/app/tools.json': JSON.stringify({ tools: [{ name: 'deploy_preview', access: 'read', description: 'preview', params: [], run: './preview.sh' }] }) })
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'investigation', title: 'Slow invoices', task: 'Why?', project: 'app', runner: 'claude' })
  const s = spawns[0] as { prompt: string; cwd?: string }
  expect(s.cwd).toBe('/work/app')
  expect(s.prompt).toContain('Project app, at /work/app (Go).\nCommands: test: make test.')
  expect(s.prompt).toContain('Invoices live in billing/.')
  // The project's own tool is listed for it, and its shared tools too.
  expect(s.prompt).toContain('mcp__jobdesk__tb_app_deploy_preview')
  // The worker calls a shared tool: jobdesk names its job, so it runs in the project's folder.
  const call = await $.tool.call({ tool: 'mcp__jobdesk__tb_test_run', agentId: 'a1' })
  expect(String(call.result)).toContain('ran')
  expect(runs.find(r => r.argv[0] === 'bash')!.cwd).toBe('/work/app')
  // The leader names the project itself; without one, the tool runs in the leader's folder.
  await $.tool.call({ tool: 'mcp__jobdesk__tb_app_deploy_preview' })
  expect(runs.filter(r => r.argv[0] === 'bash').at(-1)!.cwd).toBe('/work/app')
  const status = String((await $.tool.call({ tool: 'mcp__jobdesk__job_status' })).result)
  expect(status).toContain('Projects: app (/work/app, Go; knowledge ready)')
  expect(status).toContain('#1 [app] investigation "Slow invoices": running')
  // A project that is not there is refused, with the ones that are.
  expect(String((await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'investigation', title: 'x', task: 'y', project: 'nope' })).result)).toBe('There is no project nope. Projects: app.')
})

test("a project's code changes happen in a worktree of that project, not of the leader's folder", async ($, on) => {
  const { runs } = world(on, appProject())
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'implementation', title: 'Fix', task: 'x', project: 'app', runner: 'claude' })
  const add = runs.find(r => r.argv.includes('worktree'))!.argv
  expect(add.slice(0, 5)).toEqual(['git', '-C', '/work/app', 'worktree', 'add'])
  expect(add[7]).toMatch(/^\/repo\/local\/worktrees\/app-job-1-/)
})

test('adding a project: a scan, then an onboarding job whose knowledge file is saved when the owner accepts it', async ($, on) => {
  const { spawns, writes } = world(on, {
    '/work/shop/package.json': JSON.stringify({ scripts: { test: 'vitest' } }),
    '/work/shop/README.md': '# shop\n\nA web shop for teas.\n',
  })
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const added = String((await $.command.run({ command: 'foreman-projects', args: 'add /work/shop' })).text)
  // (The test's git answers every command with "ran …", which the scan reads as the branch.)
  expect(added).toContain('Project shop added (/work/shop). Scan: JavaScript · test: npm test · branch ')
  expect(added).toContain('started')
  const file = JSON.parse(writes.filter(w => w.path === '/repo/projects/shop/project.json').at(-1)!.text)
  expect([file.path, file.about, file.language, file.commands, file.onboarding]).toEqual(['/work/shop', 'A web shop for teas.', 'JavaScript', { test: 'npm test' }, 'started'])
  // The onboarding job studies the project read-only, in its folder.
  expect((spawns[0] as { cwd?: string }).cwd).toBe('/work/shop')
  expect(spawns[0]!.prompt).toContain('Learn the project shop at /work/shop')
  await $.agent.report(report('a1', 'Studied.\n<project-knowledge>\n# shop\nTeas are in src/catalog.\n</project-knowledge>\n<job-input type="review">Knowledge ready\n<option recommended approve>Accept</option>\n<option>Redo</option></job-input>'))
  const answered = String((await $.tool.call({ tool: 'mcp__jobdesk__job_answer', job: 1, option: 1 })).result)
  expect(answered).toBe('Saved projects/shop/knowledge.md (3 lines): every job on shop starts with it.')
  expect(writes.find(w => w.path === '/repo/projects/shop/knowledge.md')!.text).toBe('# shop\nTeas are in src/catalog.\n')
  expect(JSON.parse(writes.filter(w => w.path === '/repo/projects/shop/project.json').at(-1)!.text).onboarding).toBe('done')
  expect(String((await $.tool.call({ tool: 'mcp__jobdesk__job_status', full: true })).result)).toContain('#1 [shop] onboarding "Learn shop": done')
  // The next job on shop starts with it.
  await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'investigation', title: 'Q', task: 'q', project: 'shop', runner: 'claude' })
  expect(spawns.at(-1)!.prompt).toContain('Teas are in src/catalog.')
  // Refused: a relative path, a folder that is not there, the same folder twice.
  expect(String((await $.command.run({ command: 'foreman-projects', args: 'add work/shop' })).text)).toContain('absolute path')
  expect(String((await $.command.run({ command: 'foreman-projects', args: 'add /work/none' })).text)).toBe('There is no folder /work/none.')
  expect(String((await $.command.run({ command: 'foreman-projects', args: 'add /work/shop other' })).text)).toBe('/work/shop is already the project shop.')
})

test('a project added by setup is onboarded when the leader starts', async ($, on) => {
  const { spawns } = world(on, appProject({ onboarding: 'pending' }))
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  expect(spawns[0]!.prompt).toContain('Learn the project app at /work/app')
})

test("a retro on a project's jobs writes what it learns into that project", async ($, on) => {
  const { spawns, writes } = world(on, appProject())
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'investigation', title: 'A', task: 'a', project: 'app', runner: 'claude' })
  await $.agent.report(report('a1', '<job-done>found it</job-done>'))
  // A retro outside the project finds nothing to review; on app it starts.
  expect(String((await $.tool.call({ tool: 'mcp__jobdesk__retro_run' })).result)).toBe('The retro queue holds no finished jobs outside a project.')
  await $.tool.call({ tool: 'mcp__jobdesk__retro_run', project: 'app' })
  expect(spawns.at(-1)!.prompt).toContain('"project": "app"')
  const proposals = [
    { type: 'worker-guidance', text: 'run make test before saying done', recommended: true, title: 'tests', why: 'w', evidence: [1] },
    { type: 'leader-guidance', text: 'name the billing module in tasks', recommended: true, title: 'lead', why: 'w', evidence: [1] },
  ]
  await $.agent.report(report(`a${spawns.length}`, `<retro-proposals>${JSON.stringify(proposals)}</retro-proposals>\n<job-input type="review">two</job-input>`))
  await $.tool.call({ tool: 'mcp__jobdesk__job_answer', job: 2, decision: 'approve' })
  const projectWf = JSON.parse(writes.find(w => w.path === '/repo/projects/app/workflows.json')!.text)
  expect(projectWf.guidance.worker).toEqual({ all: ['run make test before saying done'] })
  expect(projectWf.guidance.leader).toBeUndefined()
  // The lesson for the leader goes to the leader's own workflows.
  const leaderWf = JSON.parse(writes.find(w => w.path === '/repo/local/workflows.json')!.text)
  expect(leaderWf.guidance.leader).toEqual(['name the billing module in tasks'])
  // The next job on app follows the project's lesson.
  await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'investigation', title: 'B', task: 'b', project: 'app', runner: 'claude' })
  expect(spawns.at(-1)!.prompt).toContain('- run make test before saying done')
})

test("what a worker learned about its project goes to that project's retro, and an accepted fact lands in its knowledge file", async ($, on) => {
  const { spawns, writes } = world(on, appProject())
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'investigation', title: 'Prices', task: 'where are prices?', project: 'app', runner: 'claude' })
  await $.agent.report(report('a1', 'Found them.\n<knowledge-note>\n- Prices are in billing/prices.go\n</knowledge-note>\n<job-done>prices are in billing/prices.go</job-done>'))
  await $.tool.call({ tool: 'mcp__jobdesk__retro_run', project: 'app' })
  expect(spawns.at(-1)!.prompt).toContain('Prices are in billing/prices.go')
  expect(spawns.at(-1)!.prompt).toContain('Invoices live in billing/.')
  const proposals = [{ type: 'knowledge', text: 'Prices are in billing/prices.go', recommended: true, title: 'prices', why: 'a worker found them', evidence: [1] }]
  await $.agent.report(report(`a${spawns.length}`, `<retro-proposals>${JSON.stringify(proposals)}</retro-proposals>\n<job-input type="review">one fact</job-input>`))
  await $.tool.call({ tool: 'mcp__jobdesk__job_answer', job: 2, decision: 'approve' })
  expect(writes.find(w => w.path === '/repo/projects/app/knowledge.md')!.text).toBe('# app\nInvoices live in billing/.\n\n## Learned\n- Prices are in billing/prices.go\n')
})

// git in /work/app: three commits since abc1234, one of them in billing/; HEAD is now def5678.
const movedOn = (argv: readonly string[]) => {
  const cmd = argv.join(' ')
  if (cmd === 'git -C /work/app rev-list --count abc1234..HEAD') return { exitCode: 0, stdout: '3\n' }
  if (cmd === 'git -C /work/app diff --name-only abc1234 HEAD') return { exitCode: 0, stdout: 'billing/invoice.go\nREADME.md\n' }
  if (cmd === 'git -C /work/app rev-parse HEAD') return { exitCode: 0, stdout: 'def5678\n' }
  return undefined
}

test("knowledge that went stale is flagged with a refresh the owner may start; the refreshed file is measured from the new commit", async ($, on) => {
  const { spawns, writes } = world(on, appProject({ knowledgeAt: 'abc1234' }), { run: movedOn })
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const status = String((await $.tool.call({ tool: 'mcp__jobdesk__job_status' })).result)
  expect(status).toContain('app (/work/app, Go; knowledge stale: billing changed in 3 commits since it was written, /foreman-projects refresh app)')
  // Nothing runs by itself: the refresh waits for the owner.
  expect(spawns).toHaveLength(0)
  await $.command.run({ command: 'foreman-projects', args: 'refresh app' })
  expect(spawns[0]!.prompt).toContain('Refresh what the leader knows about the project app')
  expect(spawns[0]!.prompt).toContain('written at commit abc1234')
  expect(spawns[0]!.prompt).toContain('Invoices live in billing/.')
  await $.agent.report(report('a1', '<project-knowledge>\n# app\nInvoices live in billing/; PDFs in billing/pdf.\n</project-knowledge>\n<job-input type="review">Updated\n<option recommended approve>Accept</option>\n<option>Redo</option></job-input>'))
  await $.tool.call({ tool: 'mcp__jobdesk__job_answer', job: 1, option: 1 })
  expect(writes.find(w => w.path === '/repo/projects/app/knowledge.md')!.text).toBe('# app\nInvoices live in billing/; PDFs in billing/pdf.\n')
  expect(JSON.parse(writes.filter(w => w.path === '/repo/projects/app/project.json').at(-1)!.text).knowledgeAt).toBe('def5678')
  expect(String((await $.tool.call({ tool: 'mcp__jobdesk__job_status' })).result)).toContain('app (/work/app, Go; knowledge ready)')
  // A project with no knowledge file has nothing to refresh.
  expect(String((await $.command.run({ command: 'foreman-projects', args: 'refresh nope' })).text)).toBe('There is no project nope.')
})

test('a proven playbook is offered to the worker and runs a tier down; sent back, the job goes back up, and the failure is counted', async ($, on) => {
  const book = { name: 'release', about: 'cut a release', when: 'release jobs', steps: ['bump the version in VERSION', 'run make test'] }
  const seed = { ...appProject(), '/repo/projects/app/workflows.json': JSON.stringify({ playbooks: [book] }) }
  const { spawns } = world(on, seed, { store: { 'playbooks:/repo': { 'app/release': { worked: 3, failed: 0, streak: 3 } } } })
  const sent: string[] = []
  on('turn.step', async function* (_, e) {
    sent.push(e.model)
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: null } as never
  })
  const step = async (agentId: string) => {
    for await (const _ of $.turn.step({ turnId: 't', index: 0, model: 'claude-opus-5-5', messageCount: 3, agentId } as never));
  }
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const start = (playbook: string) => $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'investigation', title: 'Release', task: 'cut 1.2', project: 'app', runner: 'claude', playbook, difficulty: 'hard' })
  expect(String((await start('nope')).result)).toBe('There is no playbook nope for app. Playbooks: release.')
  await start('release')
  expect(spawns[0]!.prompt).toContain('Playbook "release": cut a release.')
  expect(spawns[0]!.prompt).toContain('offered, not imposed')
  expect(spawns[0]!.prompt).toContain('1. bump the version in VERSION\n2. run make test')
  // Proven: three in a row, so the job runs one tier down.
  await step('a1')
  expect(sent).toEqual(['sonnet'])
  // Sent back: the rework runs at the job's own tier.
  await $.agent.report(report('a1', '<job-input type="plan-approval">Plan\n<option recommended approve>Go</option></job-input>'))
  await $.tool.call({ tool: 'mcp__jobdesk__job_answer', job: 1, decision: 'changes', text: 'also tag it' })
  await step(`a${spawns.length}`)
  expect(sent).toEqual(['sonnet', 'opus'])
  // It ends without finishing: the failure ends the streak, so the next job on it runs at its own tier too.
  await $.tool.call({ tool: 'mcp__jobdesk__job_answer', job: 1, decision: 'cancel' })
  await start('release')
  await step(`a${spawns.length}`)
  expect(sent.at(-1)).toBe('opus')
})

test('knowledge accepted before commits were recorded is measured from the commit the leader first sees', async ($, on) => {
  const { writes } = world(on, appProject(), { run: movedOn })
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  expect(JSON.parse(writes.filter(w => w.path === '/repo/projects/app/project.json').at(-1)!.text).knowledgeAt).toBe('def5678')
  expect(String((await $.tool.call({ tool: 'mcp__jobdesk__job_status' })).result)).toContain('knowledge ready')
})

test('outside its repo the leader is off: no tools, no pane, no model change; only the credential guard stays', async ($, on) => {
  const { tools } = world(on, {}, { cwd: '/work/other' })
  const sent: string[] = []
  on('turn.step', async function* (_, e) {
    sent.push(e.model)
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: null } as never
  })
  await $.session.start({ cwd: '/work/other', surface: 'terminal', isInteractive: true })
  expect(tools).toEqual([])
  for await (const _ of $.turn.step({ turnId: 't', index: 0, model: 'claude-opus-5-5', messageCount: 3 } as never));
  expect(sent).toEqual(['claude-opus-5-5'])
  const read = await $.tool.call({ tool: 'Read', file_path: '/home/me/.claude/' + 'jobdesk/vault.key' })
  expect(String(read.deny ?? read.text)).toContain('not for agents')
})

test('a new project on request: a git repository in repos/, registered at once, with no onboarding', async ($, on) => {
  const { spawns, runs, writes } = world(on)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const made = String((await $.tool.call({ tool: 'mcp__jobdesk__project_add', create: true, name: 'billing', about: 'Invoices for the shop.' })).result)
  expect(made).toBe('Project billing created: /repo/repos/billing, a new git repository on main with a first commit. Jobs on billing run there; there is no onboarding, as there is no code yet.')
  const git = runs.filter(r => r.argv[0] === 'git' && r.argv[2] === '/repo/repos/billing').map(r => r.argv.slice(3))
  expect(git.slice(0, 3)).toEqual([['init', '-q', '-b', 'main'], ['add', 'README.md'], ['commit', '-q', '-m', 'Start billing']])
  expect(writes.find(w => w.path === '/repo/repos/billing/README.md')!.text).toBe('# billing\n\nInvoices for the shop.\n')
  const file = JSON.parse(writes.filter(w => w.path === '/repo/projects/billing/project.json').at(-1)!.text)
  expect([file.path, file.about, file.onboarding, file.branch]).toEqual(['/repo/repos/billing', 'Invoices for the shop.', 'done', 'main'])
  expect(spawns).toHaveLength(0)
  // Jobs on it run there.
  await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'investigation', title: 'Plan it', task: 'x', project: 'billing', runner: 'claude' })
  expect((spawns[0] as { cwd?: string }).cwd).toBe('/repo/repos/billing')
  // The same from the prompt line; refused: a name taken, a bad name, no path and no create.
  expect(String((await $.command.run({ command: 'foreman-projects', args: 'new billing again' })).text)).toBe('There is a project billing already.')
  expect(String((await $.command.run({ command: 'foreman-projects', args: 'new Bad_Name' })).text)).toContain('is not a project name')
  expect(String((await $.tool.call({ tool: 'mcp__jobdesk__project_add', name: 'x' })).result)).toContain('or create: true with a name')
})

test("a finished job's branch is checked: merged and how soon, its PR's CI; the job keeps its end time", async ($, on) => {
  const job = {
    id: 1, kind: 'implementation', title: 'Add flag', task: 'x', phases: [{ name: 'Implement' }], phase: 1, status: 'done',
    startedAt: 0, updatedAt: 0, runner: 'claude', worktree: { path: '/repo/local/worktrees/repo-job-1', branch: 'jobdesk/job-1-a', base: 'aaa1111' },
  }
  const pr = [{ number: 7, state: 'MERGED', mergedAt: '1970-01-01T00:10:00Z', url: 'https://example.test/pull/7', statusCheckRollup: [{ conclusion: 'SUCCESS' }] }]
  const { runs } = world(on, {}, {
    store: { 'jobs:/repo': [job] },
    run: argv => {
      if (argv[0] === 'gh') return { exitCode: 0, stdout: JSON.stringify(pr) }
      if (argv.includes('rev-parse')) return { exitCode: 0, stdout: 'bbb2222\n' }
      if (argv.includes('rev-list')) return { exitCode: 0, stdout: 'bbb2222\n' }
      // Squash-merged: the branch's tip is not in the default branch; the PR says it merged.
      if (argv.includes('merge-base')) return { exitCode: 1, stdout: '' }
      return { exitCode: 0, stdout: '' }
    },
  })
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const status = String((await $.tool.call({ tool: 'mcp__jobdesk__job_status' })).result)
  expect(status).toContain('outcome: merged 10m after it ended · CI passed · PR #7')
  expect(runs.some(r => r.argv[0] === 'gh' && r.argv.includes('jobdesk/job-1-a'))).toBe(true)
})

test("a project job's worktree comes from the project's repository, keeps off the owner's checkout, and is cleaned from it", async ($, on) => {
  const { spawns, runs } = world(on, appProject())
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'implementation', title: 'Fix', task: 'x', project: 'app', runner: 'claude' })
  expect(runs.find(r => r.argv.includes('worktree'))!.argv.slice(0, 4)).toEqual(['git', '-C', '/work/app', 'worktree'])
  const tree = String((spawns[0] as { cwd?: string }).cwd)
  expect(spawns[0]!.prompt).toContain("/work/app is the owner's own checkout")
  const out = await $.tool.call({ tool: 'Bash', agentId: 'a1', command: 'cd /work/app && git switch -c fix' })
  expect(String(out.deny ?? out.text)).toContain(`/work/app is the owner's own checkout: read it if you need to, but make changes, builds and commits in your worktree ${tree}`)
  // /foreman-jobs clean once ran git in the leader's folder, which does not know a project's worktree, so it was always kept.
  await $.tool.call({ tool: 'mcp__jobdesk__job_answer', job: 1, decision: 'cancel' })
  await $.command.run({ command: 'foreman-jobs', args: 'clean' })
  expect(runs.find(r => r.argv.includes('remove'))!.argv).toEqual(['git', '-C', '/work/app', 'worktree', 'remove', tree])
})

test('a fact a retro learns about a project never onboarded starts its knowledge file, and its onboarding keeps it', async ($, on) => {
  const seed: Record<string, string> = appProject({ onboarding: undefined })
  delete seed['/repo/projects/app/knowledge.md']
  const { spawns, writes } = world(on, seed)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'investigation', title: 'A', task: 'a', project: 'app', runner: 'claude' })
  await $.agent.report(report('a1', '<job-done>found it</job-done>'))
  await $.tool.call({ tool: 'mcp__jobdesk__retro_run', project: 'app' })
  // A real retro on a hand-registered project: its facts were said to be applied and were dropped.
  const proposals = [{ type: 'knowledge', text: 'There are no kernel headers here', recommended: true, title: 'k', why: 'w', evidence: [1] }]
  await $.agent.report(report(`a${spawns.length}`, `<retro-proposals>${JSON.stringify(proposals)}</retro-proposals>\n<job-input type="review">one</job-input>`))
  await $.tool.call({ tool: 'mcp__jobdesk__job_answer', job: 2, decision: 'approve' })
  const knowledge = () => writes.filter(w => w.path === '/repo/projects/app/knowledge.md').at(-1)?.text ?? ''
  expect(knowledge()).toContain('# app')
  expect(knowledge()).toContain('## Learned\n- There are no kernel headers here')
  // Onboarding later writes the file from its draft, and what was learned stays.
  await $.command.run({ command: 'foreman-projects', args: 'onboard app' })
  await $.agent.report(report(`a${spawns.length}`, '<project-knowledge>\n# app\nInvoices live in billing/.\n</project-knowledge>\n<job-input type="review">Knowledge ready\n<option recommended approve>Save</option></job-input>'))
  await $.tool.call({ tool: 'mcp__jobdesk__job_answer', job: 3, option: 1 })
  expect(knowledge()).toContain('Invoices live in billing/.')
  expect(knowledge()).toContain('- There are no kernel headers here')
})

test("a worker's model follows the job's difficulty, which the leader sets; sonnet when it gives none", async ($, on) => {
  const { spawns } = world(on, { '/repo/local/config.json': JSON.stringify({ parallel: { claude: 3 } }) })
  const sent: string[] = []
  on('turn.step', async function* (_, e) {
    sent.push(e.model)
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: null } as never
  })
  const step = async (agentId: string) => {
    for await (const _ of $.turn.step({ turnId: 't', index: 0, model: 'claude-opus-5-5', messageCount: 3, agentId } as never));
  }
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const said = await $.tool.call({ tool: 'mcp__jobdesk__jobs_start', jobs: [
    { kind: 'investigation', title: 'Check', task: 'is the nightly green?', difficulty: 'simple', runner: 'claude' },
    { kind: 'investigation', title: 'Why', task: 'an unclear crash', difficulty: 'hard', runner: 'claude' },
    { kind: 'investigation', title: 'Plain', task: 'no difficulty given', runner: 'claude' },
  ] })
  expect(String(said.result)).toContain('Job #1 (investigation, simple → haiku) started')
  // The session's own model (opus here) is no longer what a worker inherits.
  for (const a of spawns.map((_, i) => `a${i + 1}`)) await step(a)
  expect(spawns).toHaveLength(3)
  expect(sent).toEqual(['haiku', 'opus', 'sonnet'])
})

test('the leader only delegates: its own reads, commands and edits are refused, unless the owner turns that off', async ($, on) => {
  world(on)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  for (const call of [{ tool: 'Bash', command: 'cat build.py' }, { tool: 'Read', file_path: '/work/app/build.py' }, { tool: 'Edit', file_path: '/x', old_string: 'a', new_string: 'b' }]) {
    const out = await $.tool.call(call as never)
    expect(String(out.deny ?? out.text)).toContain('the leader delegates and does not do the work itself')
  }
  // Its own tools still work, and a worker's reads are a worker's.
  expect((await $.tool.call({ tool: 'mcp__jobdesk__job_status' })).deny).toBeUndefined()
  await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'investigation', title: 'Look', task: 'x', difficulty: 'simple', runner: 'claude' })
  expect((await $.tool.call({ tool: 'Read', agentId: 'a1', file_path: '/repo/build.py' })).deny).toBeUndefined()
})

test('an owner who wants a hands-on leader turns the refusal off in config', async ($, on) => {
  world(on, { '/repo/local/config.json': JSON.stringify({ leader: { delegateOnly: false } }) })
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).deny).toBeUndefined()
})

test('a leader with no jobs never saves an empty list over the jobs stored for its folder', async ($, on) => {
  const saved: { key: string; value: unknown }[] = []
  on('store.set', (_, e) => {
    saved.push({ key: e.key, value: e.value })
    return { value: undefined }
  })
  on('store.get', () => ({ value: undefined }))
  world(on, {}, { ownClock: true, ownStore: true })
  const clock = mock.clock(on, { now: 1_000 })
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await clock.advance(10_000)
  // A day's jobs were lost this way: an empty list, written every few seconds, replaced them.
  expect(saved.filter(x => x.key === 'jobs:/repo')).toEqual([])
  await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'investigation', title: 'Look', task: 'x', difficulty: 'simple', runner: 'claude' })
  await clock.advance(10_000)
  expect(saved.filter(x => x.key === 'jobs:/repo').at(-1)?.value as unknown[]).toHaveLength(1)
})

test('an execution job runs at once and reports: no plan gate, no worktree, done on its report', async ($, on) => {
  const { spawns, runs } = world(on)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const said = String((await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'execution', title: 'Nightly', task: 'Run ci/nightly.sh and say if it is green.', difficulty: 'simple', runner: 'claude' })).result)
  expect(said).toContain('Job #1 (execution, simple → haiku) started: Run ◐ → Report ◐')
  expect(spawns[0]!.prompt).toContain('These are the last phases: end with <job-done>')
  expect(runs.some(r => r.argv.includes('worktree'))).toBe(false)
  await $.agent.report(report('a1', '<job-done>Green: tests 8/8, matrix exit 0.</job-done>'))
  const status = String((await $.tool.call({ tool: 'mcp__jobdesk__job_status', full: true })).result)
  expect(status).toContain('#1 execution "Nightly": done')
  expect(status).not.toContain('needs-input')
})

test("a developer's own session in the repo is not the leader: it adds no spend, no tools and no guard", async ($, on) => {
  world(on, {}, { dev: true, spend: { usd: 139 } })
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  // The leader's commands answer only in the leader; the dev session's own Bash is its own business.
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).deny).toBeUndefined()
  expect(String((await $.tool.call({ tool: 'mcp__jobdesk__job_status' })).text ?? '')).not.toContain('Budget')
})

test("an execution or a concluding phase that reports without a marker is done; it does not wait on the owner", async ($, on) => {
  world(on)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'execution', title: 'Is the nightly green?', task: 'Run it', runner: 'claude', difficulty: 'simple' })
  // What day 3's Haiku workers sent: the result, with no <job-done> around it.
  const said = await $.agent.report(report('a1', 'Job #1 is done. The nightly is green: tests exit 0, matrix exit 0.'))
  expect(String(said.text)).toContain('"Is the nightly green?" is done')
  expect(String(said.text)).toContain('The nightly is green')
  const status = String((await $.tool.call({ tool: 'mcp__jobdesk__job_status' })).result)
  expect(status).not.toContain('waits for question')
  // A run that stops at a gate without the block is still that gate, not a result and not a question (day 4, job #14).
  await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'investigation', title: 'Why', task: 'Find out', runner: 'claude' })
  await $.agent.report(report('a2', 'Plan: read the log, then rerun the failing test.'))
  const waiting = String((await $.tool.call({ tool: 'mcp__jobdesk__job_status' })).result)
  expect(waiting).toContain('waits for plan-approval: Plan: read the log, then rerun the failing test.')
  expect(waiting).toContain('1. Approve ★ recommended (approves)')
  expect(waiting).toContain('2. Request changes')
})

test("an operation runs in the owner's checkout after they confirm its commands; an execution changes nothing there", async ($, on) => {
  const { spawns, runs } = world(on)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const started = await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'operation', title: 'Merge job 4', task: 'Merge jobdesk/job-4-x into main', runner: 'claude', difficulty: 'simple' })
  expect(String(started.result)).toContain('Job #1 (operation')
  // No worktree: the change is to the checkout itself.
  expect(runs.filter(r => r.argv.includes('worktree'))).toHaveLength(0)
  expect(spawns[0]!.prompt).toContain('Prepare')
  // Prepare is read-only: the merge waits for the owner.
  const early = await $.tool.call({ tool: 'Bash', agentId: 'a1', command: 'cd /repo && git merge --no-ff jobdesk/job-4-x' })
  expect(String(early.deny ?? early.text)).toContain('read-only phases (Prepare)')
  await $.agent.report(report('a1', '<job-input type="plan-approval">1. git -C /repo merge --no-ff jobdesk/job-4-x\n<option recommended approve>Run it</option><option>Change it</option></job-input>'))
  await $.tool.call({ tool: 'mcp__jobdesk__job_answer', job: 1, option: 1 })
  const run = await $.tool.call({ tool: 'Bash', agentId: 'a2', command: 'cd /repo && git merge --no-ff jobdesk/job-4-x' })
  expect(run.deny).toBeUndefined()
  // An execution job asked to merge is refused, and told how it gets done.
  await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'execution', title: 'Merge again', task: 'Merge', runner: 'claude', difficulty: 'simple' })
  const merge = await $.tool.call({ tool: 'Bash', agentId: 'a3', command: 'cd /repo && git merge jobdesk/job-7-y' })
  expect(String(merge.deny ?? merge.text)).toContain('the leader starts an operation job')
  const tests = await $.tool.call({ tool: 'Bash', agentId: 'a3', command: 'cd /repo && python3 -m unittest discover -s tests 2>&1 | tail -5' })
  expect(tests.deny).toBeUndefined()
})

test("the owner's own words reach the worker; a question of theirs is not relayed as an answer; close ends a job with no worker run", async ($, on) => {
  const { spawns } = world(on)
  on('turn.start', () => ({ turnId: 't1' }))
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'investigation', title: 'Why red', task: 'Find out', runner: 'claude' })
  await $.agent.report(report('a1', 'Plan: read the git log first, then the report.\n\n<job-input type="plan-approval">Approve the plan?\n<option recommended approve>Approve, no nightly re-run</option><option approve>Approve, and re-run the nightly</option><option>Change the plan</option></job-input>'))
  // Day 3: the owner picked option 2, and the leader relayed "changes" with the opposite condition.
  await $.turn.start({ text: '#1: 2: re-running the nightly IS allowed', turnId: 't1' } as never)
  await $.tool.call({ tool: 'mcp__jobdesk__job_answer', job: 1, decision: 'changes', text: 'Do not re-run nightly.sh.' })
  expect(spawns.at(-1)!.prompt).toContain(`The owner's own message, as they typed it: "#1: 2: re-running the nightly IS allowed". Where the leader's relay above differs from it, the owner's words win.`)
  // The plan the worker wrote before its gate is kept for the owner, in full.
  await $.agent.report(report(`a${spawns.length}`, 'Plan, revised: re-run the nightly 20 times, then read the report.\n<job-input type="plan-approval">Approve?\n<option recommended approve>Approve</option><option>Change</option></job-input>'))
  const shown = String((await $.command.run({ command: 'foreman-show', args: '1' })).text)
  expect(shown).toContain('What the worker wrote before the gate:\nPlan, revised: re-run the nightly 20 times')
  expect(String((await $.tool.call({ tool: 'mcp__jobdesk__job_status', job: 1 })).result)).toBe(shown)
  // "what is #1 asking?" is the owner's question: the leader answers it, the job gets nothing.
  const before = spawns.length
  await $.turn.start({ text: 'what is #1 asking?', turnId: 't2' } as never)
  const relayed = await $.tool.call({ tool: 'mcp__jobdesk__job_answer', job: 1, decision: 'answer', text: 'Go ahead.' })
  expect(String(relayed.result)).toContain("the owner's last message is a question")
  expect(spawns.length).toBe(before)
  // Done with it: the job closes on what it reported, and no worker runs again to say so.
  await $.turn.start({ text: 'close #1, I have what I need', turnId: 't3' } as never)
  const closed = await $.tool.call({ tool: 'mcp__jobdesk__job_answer', job: 1, decision: 'close' })
  expect(String(closed.result)).toBe('Job #1 closed: no worker ran again.')
  expect(spawns.length).toBe(before)
  expect(String((await $.tool.call({ tool: 'mcp__jobdesk__job_status', job: 1 })).result)).toContain('": done')
  // A late report from a run no job holds any more is not news for the leader.
  const late = await $.agent.report(report('a-old', 'Job #1: my earlier findings, again.'))
  expect(String((late as { consumed?: string }).consumed)).toContain('an earlier run')
})

test("a worker is told which model it runs on, for its commits' trailer", async ($, on) => {
  const { spawns } = world(on)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'investigation', title: 'Why', task: 'x', runner: 'claude' })
  await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'execution', title: 'Check', task: 'y', runner: 'claude', difficulty: 'simple' })
  expect(spawns[0]!.prompt).toContain('You run on Claude Sonnet 5.5.')
  expect(spawns[1]!.prompt).toContain('You run on Claude Haiku 5.5.')
})

test("accepting an onboarding's knowledge file keeps the project's workflows: its playbooks still start jobs", async ($, on) => {
  // Day 5: after a refresh was accepted, the merge playbook a retro had made was "not there" until a restart.
  const book = { name: 'merge-job-branch', about: 'merge a job branch', when: 'the owner asks to merge', steps: ['git merge --no-ff'] }
  const seed = { ...appProject(), '/repo/projects/app/workflows.json': JSON.stringify({ playbooks: [book] }) }
  const { spawns } = world(on, seed)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'foreman-projects', args: 'refresh app' })
  await $.agent.report(report(`a${spawns.length}`, '<project-knowledge>\n# app\nInvoices live in billing/.\n</project-knowledge>\n<job-input type="review">Refreshed\n<option recommended approve>Save</option></job-input>'))
  await $.tool.call({ tool: 'mcp__jobdesk__job_answer', job: 1, option: 1 })
  const started = await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'operation', title: 'Merge', task: 'merge it', project: 'app', runner: 'claude', playbook: 'merge-job-branch' })
  expect(String(started.result)).toContain('Job #2 (operation')
  // Whether it is proven yet is in plain sight, for the owner and the leader.
  expect(String((await $.tool.call({ tool: 'mcp__jobdesk__job_status' })).result)).toContain('Playbooks (3 successes in a row run a model tier down): app/merge-job-branch not run yet')
})

test('a worker is told the other open jobs on its project, so it leaves their work alone', async ($, on) => {
  // Day 5: a Copilot job, started beside the usbdemo fix, recommended doing that fix too.
  const { spawns } = world(on, appProject())
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'implementation', title: 'usbdemo fix', task: 'fix it', project: 'app', runner: 'claude' })
  await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'implementation', title: 'matrix --json', task: 'add it', project: 'app', runner: 'claude' })
  expect(spawns[0]!.prompt).not.toContain('Other open jobs')
  expect(spawns[1]!.prompt).toContain('Other open jobs on app: #1 implementation "usbdemo fix"')
  expect(spawns[1]!.prompt).toContain("Their work is not yours: don't do it, and don't offer to.")
})

test("Copilot turned off takes no job; turned on, its jobs run on the model set for their difficulty", async ($, on) => {
  const config = (copilot: unknown) => ({ '/repo/local/config.json': JSON.stringify({ copilot }) })
  world(on, config({ enabled: false, models: { normal: 'claude-sonnet-4.5' } }))
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const asked = await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'investigation', title: 'Smoke', task: 'x', runner: 'copilot' })
  expect(String(asked.result)).toBe('Copilot is turned off in local/config.json ("copilot": { "enabled": false }). Start the job with runner auto.')
  const auto = await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'investigation', title: 'Smoke', task: 'x' })
  expect(String(auto.result)).toContain('Job #1 (investigation, normal → sonnet) started')
  expect(String((await $.command.run({ command: 'foreman-doctor', args: '' })).text)).toContain('Copilot: turned off in local/config.json')
})

test("a Copilot job runs on the model for its difficulty: Haiku, Sonnet or Opus 5.5, or the one the config sets", async ($, on) => {
  world(on, { '/repo/local/config.json': JSON.stringify({ copilot: { models: { hard: 'claude-opus-4.5' } } }) })
  on('prompt.submit', () => ({ drop: 'the test has no leader turn' }))
  on('http.fetch', () => ({ value: { status: 204, ok: true, headers: {}, text: '' } }))
  on('clock.sleep', () => ({ value: undefined }))
  const argvs: (readonly string[])[] = []
  on('process.spawn', async function* (_, e) {
    argvs.push(e.argv)
    yield { stream: 'stdout' as const, text: '<job-done>done</job-done>\n' }
    return { value: { code: 0, signal: null } }
  })
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'execution', title: 'Hard', task: 'x', runner: 'copilot', difficulty: 'hard' })
  await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'execution', title: 'Plain', task: 'y', runner: 'copilot' })
  await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'execution', title: 'Check', task: 'z', runner: 'copilot', difficulty: 'simple' })
  // Both runs end before the test does.
  let status = ''
  for (let i = 0; i < 100 && (status.match(/": done/g) ?? []).length < 3; i++) {
    await new Promise(r => setTimeout(r, 10))
    status = String((await $.tool.call({ tool: 'mcp__jobdesk__job_status', full: true })).result)
  }
  expect((status.match(/": done/g) ?? []).length).toBe(3)
  const model = (argv: readonly string[]) => argv[argv.indexOf('--model') + 1]
  expect(argvs.map(model).sort()).toEqual(['claude-haiku-5.5', 'claude-opus-4.5', 'claude-sonnet-5.5'])
  expect(String((await $.command.run({ command: 'foreman-doctor', args: '' })).text)).toContain('simple → claude-haiku-5.5, normal → claude-sonnet-5.5, hard → claude-opus-4.5')
})

test('when Claude\'s slots are busy, the next job starts on Copilot, on the model for its difficulty', async ($, on) => {
  const config = { budgets: { claude: { monthly: 500 }, copilot: { monthly: 400 } }, parallel: { claude: 1, copilot: 1 } }
  const { spawns } = world(on, { '/repo/local/config.json': JSON.stringify(config) })
  on('prompt.submit', () => ({ drop: 'the test has no leader turn' }))
  on('http.fetch', () => ({ value: { status: 204, ok: true, headers: {}, text: '' } }))
  on('clock.sleep', () => ({ value: undefined }))
  const argvs: (readonly string[])[] = []
  on('process.spawn', async function* (_, e) {
    argvs.push(e.argv)
    yield { stream: 'stdout' as const, text: '<job-done>done</job-done>\n' }
    return { value: { code: 0, signal: null } }
  })
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'execution', title: 'One', task: 'x', difficulty: 'simple' })
  const second = await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'execution', title: 'Two', task: 'y', difficulty: 'hard' })
  expect(spawns).toHaveLength(1)
  expect(String(second.result)).toContain("claude's 1 slots are busy: the job goes to copilot")
  let status = ''
  for (let i = 0; i < 100 && !status.includes('"Two": done'); i++) {
    await new Promise(r => setTimeout(r, 10))
    status = String((await $.tool.call({ tool: 'mcp__jobdesk__job_status', full: true })).result)
  }
  expect(argvs[0]![argvs[0]!.indexOf('--model') + 1]).toBe('claude-opus-5.5')
})

test("a proven playbook's worker is told the lower model; job_status names the playbook either way; a job that could not be done fails and counts", async ($, on) => {
  const book = { name: 'nightly-triage', about: 'find why the nightly went red', when: 'red nightly', steps: ['read the report'] }
  const seed = { ...appProject(), '/repo/projects/app/workflows.json': JSON.stringify({ playbooks: [book] }) }
  const { spawns } = world(on, seed, { store: { 'playbooks:/repo': { 'app/nightly-triage': { worked: 3, failed: 0, streak: 3 } } } })
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  // Day 6: the leader passed the name as job_status shows it, project first, and was refused.
  const started = await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'execution', title: 'Triage', task: 'why red', project: 'app', runner: 'claude', playbook: 'app/nightly-triage' })
  expect(String(started.result)).toContain('Job #1 (execution')
  // Its requests go a tier down (sonnet → haiku), and its prompt says so, for its commits' trailer.
  expect(spawns[0]!.prompt).toContain('You run on Claude Haiku 5.5.')
  // The record is in the full status too, where the leader looked for it.
  expect(String((await $.tool.call({ tool: 'mcp__jobdesk__job_status', full: true })).result)).toContain('app/nightly-triage 3 worked, 0 failed, streak 3, proven')
  // A run that stopped short says so: the job fails, and the playbook's streak ends.
  const said = await $.agent.report(report('a1', 'The merge conflicted.\n<job-failed>CHANGELOG.md conflicted; the merge was aborted and main is unchanged.</job-failed>'))
  expect(String(said.text)).toContain('"Triage" could not be done.\nCHANGELOG.md conflicted')
  const status = String((await $.tool.call({ tool: 'mcp__jobdesk__job_status', full: true })).result)
  expect(status).toContain('"Triage": failed')
  expect(status).toContain('app/nightly-triage 3 worked, 1 failed, streak 0')
})

test("a proven playbook's job skips its plan approval and keeps its review; an operation still confirms its commands", async ($, on) => {
  const triage = { name: 'nightly-triage', about: 'find why the nightly went red', when: 'red nightly', steps: ['read the report'] }
  const merge = { name: 'merge-job-branch', about: 'merge a job branch', when: 'asked to merge', steps: ['git merge --no-ff'] }
  const seed = { ...appProject(), '/repo/projects/app/workflows.json': JSON.stringify({ playbooks: [triage, merge] }) }
  const proven = { worked: 3, failed: 0, streak: 3 }
  const { spawns } = world(on, seed, { store: { 'playbooks:/repo': { 'app/nightly-triage': proven, 'app/merge-job-branch': proven } } })
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const said = await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'investigation', title: 'Triage', task: 'why red', project: 'app', runner: 'claude', playbook: 'nightly-triage' })
  expect(String(said.result)).toContain('Playbook nightly-triage is proven: no plan approval, a model tier down; its review still waits for the owner.')
  // One run from Plan to the Findings review: no stop to approve a plan that worked three times.
  expect(spawns[0]!.prompt).toContain('Run now: Plan (read-only) → Reproduce (read-only) → Analyse (read-only) → Findings (read-only).')
  expect(spawns[0]!.prompt).toContain('End this run with <job-input type="review">')
  // Without the playbook, the same kind stops at its plan.
  await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'investigation', title: 'Other', task: 'why slow', project: 'app', runner: 'claude' })
  expect(spawns[1]!.prompt).toContain('End this run with <job-input type="plan-approval">')
  // An operation's confirmation is a safety check on the owner's checkout, not a plan review: it stays.
  await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'operation', title: 'Merge', task: 'merge it', project: 'app', runner: 'claude', playbook: 'merge-job-branch' })
  expect(spawns[2]!.prompt).toContain('End this run with <job-input type="plan-approval">')
})

test("a cancel is the owner's: the leader can't cancel a job the owner did not ask to stop", async ($, on) => {
  world(on)
  on('turn.start', () => ({ turnId: 't1' }))
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  // Day 7: asked to triage, the leader started the job, took it for a duplicate and cancelled it.
  await $.turn.start({ text: 'morning. nightly is red, triage it', turnId: 't1' } as never)
  await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'investigation', title: 'Triage', task: 'why red', runner: 'claude' })
  const refused = await $.tool.call({ tool: 'mcp__jobdesk__job_answer', job: 1, decision: 'cancel' })
  expect(String(refused.result)).toContain('the owner did not ask to cancel job #1')
  expect(String((await $.tool.call({ tool: 'mcp__jobdesk__job_status' })).result)).not.toContain('cancelled')
  await $.turn.start({ text: 'actually forget the triage, cancel it', turnId: 't2' } as never)
  expect(String((await $.tool.call({ tool: 'mcp__jobdesk__job_answer', job: 1, decision: 'cancel' })).result)).toBe('Job #1 cancelled.')
})

test("jobdesk itself warns as a subscription window crosses 80% and 95%, once each", async ($, on) => {
  let used = 50
  const toasts: string[] = []
  world(on, {}, { limits: () => [{ kind: 'five_hour', percentUsed: used }], toasts })
  on('turn.complete', () => ({ text: 'ok' }))
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const turn = async () => {
    await $.turn.complete({ answer: 'ok', durationMs: 1, isAborted: false, reason: 'answer' } as never)
    await new Promise(r => setTimeout(r, 5))
  }
  const warned = () => toasts.filter(t => t.includes('window is'))
  await turn()
  expect(warned()).toEqual([])
  used = 82
  await turn()
  await turn()
  expect(warned()).toEqual(["⚠ Claude's five-hour window is 82% used: keep Claude jobs few, or send them to Copilot"])
  used = 96
  await turn()
  expect(warned()).toHaveLength(2)
  // A window that reset is told again when it next fills.
  used = 10
  await turn()
  used = 85
  await turn()
  expect(warned()).toHaveLength(3)
})

test("a routine's check runs by itself: green is a log line that wakes no one, red starts a read-only debug job", async ($, on) => {
  const routines = [{ name: 'nightly-check', at: '08:30', task: 'Read the newest nightly report and say whether it is green.', debug: { playbook: 'nightly-triage' } }]
  const triage = { name: 'nightly-triage', about: 'find why the nightly went red', when: 'red nightly', steps: ['read the report'] }
  const seed = { ...appProject(), '/repo/projects/app/workflows.json': JSON.stringify({ routines, playbooks: [triage] }) }
  const { spawns } = world(on, seed)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  expect(String((await $.command.run({ command: 'foreman-routines', args: '' })).text)).toContain('app/nightly-check daily at 08:30: not run yet')
  // Green: done, logged, and nothing for the leader.
  await $.command.run({ command: 'foreman-routines', args: 'run nightly-check' })
  expect(spawns[0]!.prompt).toContain('Job #1 (execution): Routine nightly-check')
  expect(spawns[0]!.prompt).toContain('STATUS: green: <one line')
  // As day 8's worker did: the status with no <job-done> around it.
  const green = await $.agent.report(report('a1', 'STATUS: green: 14 tests OK, matrix exit 0'))
  expect(green.text).toBeUndefined()
  expect(String((green as { consumed?: string }).consumed)).toBe('job #1 done')
  expect(spawns).toHaveLength(1)
  // Red: the leader is told, and a debug job starts with the check's report and the triage playbook.
  await $.command.run({ command: 'foreman-routines', args: 'run nightly-check' })
  const red = await $.agent.report(report('a2', '<job-done>STATUS: red: test_kernels_newest_first fails (build.py:32)</job-done>'))
  expect(String(red.text)).toContain('routine nightly-check on app is red (job #2): STATUS: red: test_kernels_newest_first fails')
  expect(String(red.text)).toContain('jobdesk started debug job #3 (read-only)')
  expect(spawns[2]!.prompt).toContain('Job #3 (investigation): Debug routine nightly-check')
  expect(spawns[2]!.prompt).toContain('test_kernels_newest_first fails (build.py:32)')
  expect(spawns[2]!.prompt).toContain('nightly-triage')
  expect(String((await $.command.run({ command: 'foreman-routines', args: '' })).text)).toContain('last red (job #2')
})

test("a worker that ended without its report reaching jobdesk doesn't leave its job running for ever: the job asks the owner", async ($, on) => {
  let status: string | undefined = 'running'
  const { spawns } = world(on, {}, { agentStatus: () => status, ownClock: true })
  const clock = mock.clock(on, { now: 1_000 })
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'execution', title: 'Check', task: 'x', runner: 'claude' })
  expect(spawns).toHaveLength(1)
  await clock.advance(10_000)
  expect(String((await $.tool.call({ tool: 'mcp__jobdesk__job_status' })).result)).toContain('"Check": running')
  // Day 8: the worker handed its result back to the leader and ended; jobdesk never heard.
  status = 'completed'
  await clock.advance(30_000)
  const said = String((await $.tool.call({ tool: 'mcp__jobdesk__job_status' })).result)
  expect(said).toContain('waits for question: The worker of this run ended (completed), but its report never reached jobdesk. Resume it?')
})
