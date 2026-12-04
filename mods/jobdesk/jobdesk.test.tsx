import { expect, test } from 'claude-code/testing'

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
  on('session.usage', () => ({ value: { startedAt: 0, context: { tokens: 50_000, window: 200_000 }, rateLimits: [] } }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  const started = await $.tool.call({
    tool: 'mcp__jobdesk__job_start',
    kind: 'implementation',
    title: 'Add --version',
    task: 'Add a --version flag to the CLI.',
  })
  expect(String(started.result)).toContain('Job #1 (implementation) started')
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

  await ui.press({ key: 'approve-1' })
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
  await ui.press({ key: 'approve-1' })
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
  on('session.usage', () => ({ value: { startedAt: 0, context: { tokens: 50_000, window: 200_000 }, rateLimits: [] } }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'mcp__jobdesk__job_start', kind: 'review-followup', title: 'PR 7', task: 'Fix review findings.' })

  const push = await $.tool.call({ tool: 'Bash', agentId: 'w1', command: 'git push origin main' })
  expect(String(push.deny ?? push.text)).toContain('outside the machine')

  const cancel = await $.tool.call({ tool: 'mcp__jobdesk__job_answer', job: 1, decision: 'cancel' })
  expect(String(cancel.result)).toBe('Job #1 cancelled.')
  const after = await $.tool.call({ tool: 'Read', agentId: 'w1', file_path: '/x' })
  expect(String(after.deny ?? after.text)).toContain('cancelled')
})
