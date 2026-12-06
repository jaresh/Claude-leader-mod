// Gates, options and retros: what a worker's text becomes, what the owner is
// offered, what a finished job teaches a retro, and how accepted proposals
// change the workflows file. Each rule with its limits and the cases around them.

import { expect, test } from 'claude-code/testing'

import { applyProposals, autoGateFor, chain, choices, parseAsk, parseLearned, parseProposals, parseReport, parseSchedule, pickOf, proposalLine, recordOf, retrosDue, tailLines } from './hooks/decide'

const opt = (attrs: string, text: string) => `<option${attrs}>${text}</option>`

test("a gate's options: attributes decide, the label's words do not; details after a dash; six at most", () => {
  const got = parseAsk(
    ['Plan: read the logs', opt(' recommended approve', 'Go — fast'), opt('', 'Not recommended to approve -- risky'), opt('', 'Slow – careful'), opt('', '   '), ''].join('\n'),
  )
  expect(got.options).toEqual([{ label: 'Go', detail: 'fast', recommended: true, approve: true }, { label: 'Not recommended to approve', detail: 'risky' }, { label: 'Slow', detail: 'careful' }])
  expect(got.text).toBe('Plan: read the logs')
  expect(parseAsk(Array.from({ length: 7 }, (_, i) => opt('', `o${i}`)).join('')).options.map(o => o.label)).toEqual(['o0', 'o1', 'o2', 'o3', 'o4', 'o5'])
  expect(parseAsk('a\n\n\n\nb').text).toBe('a\n\nb')
})

test('what the owner is offered: an Approve first at a gate that has none, and one recommendation at most', () => {
  expect(choices({ type: 'review', text: '', at: 0 })).toEqual([{ label: 'Approve', detail: 'go on to the next phases', approve: true, recommended: true }])
  expect(choices({ type: 'plan-approval', text: '', at: 0 })[0]!.label).toBe('Approve the plan')
  // A question gets no Approve; options that already approve get none either.
  expect(choices({ type: 'question', text: '', at: 0, options: [{ label: 'A' }] })).toEqual([{ label: 'A' }])
  expect(choices({ type: 'review', text: '', at: 0, options: [{ label: 'Ship', approve: true }] })).toEqual([{ label: 'Ship', approve: true }])
  // The worker's recommendation stands over the added Approve; a second recommendation is dropped.
  const two = choices({ type: 'review', text: '', at: 0, options: [{ label: 'A', recommended: true }, { label: 'B', recommended: true }] })
  expect(two).toEqual([{ label: 'Approve', detail: 'go on to the next phases', approve: true }, { label: 'A', recommended: true }, { label: 'B', recommended: undefined }])
})

test("the owner's reply: a number in range picks that option, with a note after a separator; anything else is their own words", () => {
  const cases: [string, number, ReturnType<typeof pickOf>][] = [
    ['2', 3, { option: 2, text: '' }],
    [' 3 ', 3, { option: 3, text: '' }],
    ['1: also update docs', 3, { option: 1, text: 'also update docs' }],
    ['2. tests too', 3, { option: 2, text: 'tests too' }],
    ['2) and - more', 3, { option: 2, text: 'and - more' }],
    ['0', 3, { text: '0' }],
    ['4', 3, { text: '4' }],
    ['2 apples', 3, { text: '2 apples' }],
    ['  just do it  ', 3, { text: 'just do it' }],
  ]
  for (const [value, count, want] of cases) expect([value, pickOf(value, count)]).toEqual([value, want])
})

test('what a finished job teaches a retro: time working and waiting, and how often each gate was asked', () => {
  const phases = [{ name: 'Plan', gate: 'plan-approval' as const }, { name: 'Build' }, { name: 'Test' }, { name: 'Review', gate: 'review' as const }, { name: 'Ship' }]
  const job = {
    id: 7, kind: 'implementation', title: 'T', task: 't'.repeat(500), result: 'r'.repeat(500), phases, phase: 5, status: 'done' as const,
    startedAt: 0, updatedAt: 700, runner: 'copilot' as const, model: 'm',
    history: [
      { at: 0, status: 'running' as const, phase: 0 },
      { at: 100, status: 'needs-input' as const, phase: 0 },
      { at: 300, status: 'running' as const, phase: 1 },
      { at: 400, status: 'needs-input' as const, phase: 1 },
      { at: 450, status: 'running' as const, phase: 1 },
      { at: 500, status: 'needs-input' as const, phase: 1 },
      { at: 520, status: 'running' as const, phase: 4 },
    ],
  }
  const r = recordOf(job)
  // Running: 0-100, 300-400, 450-500, 520-700. Waiting: 100-300, 400-450, 500-520. The Review gate was asked twice.
  expect([r.runMs, r.waitMs, r.rounds]).toEqual([100 + 100 + 50 + 180, 200 + 50 + 20, { Plan: 1, Review: 2 }])
  expect([r.job, r.runner, r.model, r.outcome, r.task.length, r.result?.length, r.phases, r.endedAt]).toEqual([7, 'copilot', 'm', 'done', 400, 400, 'Plan⏸ → Build → Test → Review⏸ → Ship', 700])
  const bare = recordOf({ ...job, history: undefined, status: 'cancelled', runner: undefined, result: undefined })
  expect([bare.runMs, bare.waitMs, bare.rounds, bare.runner, bare.outcome, bare.answers, bare.fallbacks]).toEqual([0, 0, {}, 'claude', 'cancelled', [], 0])
  expect(recordOf({ ...job, status: 'failed' }).outcome).toBe('failed')
  // What became of its branch rides beside how the job ended, never over it.
  const merged = recordOf({ ...job, outcome: { checkedAt: 1, final: true, merged: true } })
  expect([merged.outcome, merged.branch?.merged]).toEqual(['done', true])
})

test("a job's chain: done, running, waiting, the phases to come, and where a failed job stopped", () => {
  const phases = [{ name: 'Plan', gate: 'plan-approval' as const }, { name: 'Build' }, { name: 'Review', gate: 'review' as const }]
  const job = { id: 1, kind: 'k', title: '', task: '', phases, phase: 0, status: 'running' as const, startedAt: 0, updatedAt: 0 }
  expect(chain(job)).toBe('Plan ◐ → Build ○ → Review ○')
  expect(chain({ ...job, status: 'needs-input' })).toBe('Plan ⏸ → Build ○ → Review ○')
  expect(chain({ ...job, phase: 1, status: 'failed' })).toBe('Plan ✓ → Build ✗ → Review ○')
  expect(chain({ ...job, phase: 1, status: 'cancelled' })).toBe('Plan ✓ → Build ✗ → Review ○')
  expect(chain({ ...job, status: 'queued' })).toBe('Plan ○ → Build ○ → Review ○')
})

test('an auto-gate answers only the gate it names, of its kind, and never a question or a retro', () => {
  const phases = [{ name: 'Plan', gate: 'plan-approval' as const }, { name: 'Reproduce' }, { name: 'Findings', gate: 'review' as const }]
  const rules = [{ kind: 'investigation', phase: 'Findings', why: '', retro: 1, at: 0 }]
  const job = { id: 1, kind: 'investigation', title: '', task: '', phases, phase: 1, status: 'needs-input' as const, startedAt: 0, updatedAt: 0, ask: { type: 'review' as const, text: '', at: 0 } }
  expect(autoGateFor(job, rules)?.phase).toBe('Findings')
  expect(autoGateFor({ ...job, phase: 0, ask: { type: 'plan-approval', text: '', at: 0 } }, rules)).toBeUndefined()
  expect(autoGateFor({ ...job, ask: { type: 'question', text: '', at: 0 } }, rules)).toBeUndefined()
  expect(autoGateFor({ ...job, ask: undefined }, rules)).toBeUndefined()
  expect(autoGateFor({ ...job, kind: 'retro' }, [{ ...rules[0]!, kind: 'retro' }])).toBeUndefined()
  expect(autoGateFor(job, undefined)).toBeUndefined()
})

const block = (items: unknown[]) => `<retro-proposals>${JSON.stringify(items)}</retro-proposals>`
const phase = (name: string, extra: Record<string, unknown> = {}) => ({ name, ...extra })

test("a retro's proposals: each type checked, its text cut to size, eight at most", () => {
  const got = parseProposals(
    block([
      { type: 'workflow', kind: 'quick-fix', about: 'a'.repeat(130), phases: [phase(' Plan ', { gate: 'plan-approval', readOnly: true, model: 'haiku' }), phase('Fix', { readOnly: 'yes', model: 'Bad Model' })], title: 'T', why: 'w', evidence: [1, '2', 'x', 2.5], recommended: true },
      { type: 'worker-guidance', text: '  run the tests  ' },
      { type: 'worker-guidance', text: 'x'.repeat(450), scope: 'implementation' },
      { type: 'leader-guidance', text: 'split big jobs' },
      { type: 'auto-gate', kind: 'investigation', phase: 'P'.repeat(50) },
      { type: 'tool', layer: 'personal', tool: { name: 'my_tool', run: 'echo' } },
      { type: 'tool', scope: 'personal', name: 'my_other', run: 'echo' },
      { type: 'tool', tool: { name: 'our_tool', run: 'echo' } },
      { type: 'leader-guidance', text: 'the ninth is not read' },
    ]),
  )!
  expect(got.map(p => p.id)).toEqual(['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8'])
  const [wf, w1, w2, lead, gate, t1, t2, t3] = got
  expect(wf).toEqual({
    id: 'p1', type: 'workflow', title: 'T', why: 'w', evidence: [1, 2], recommended: true, kind: 'quick-fix', about: 'a'.repeat(120),
    phases: [{ name: 'Plan', gate: 'plan-approval', readOnly: true, model: 'haiku' }, { name: 'Fix' }],
  })
  expect([w1!.text, w1!.scope, w1!.title, w1!.recommended]).toEqual(['run the tests', 'all', 'worker-guidance', false])
  expect([w2!.text!.length, w2!.scope]).toEqual([400, 'implementation'])
  expect([lead!.text, 'scope' in lead!]).toEqual(['split big jobs', false])
  expect([gate!.kind, gate!.phase]).toEqual(['investigation', 'P'.repeat(40)])
  expect([t1!.layer, t2!.layer, t3!.layer, t2!.tool!.name]).toEqual(['personal', 'personal', 'project', 'my_other'])
})

test("a retro's proposals that cannot be applied are left out", () => {
  const phases = (n: number) => Array.from({ length: n }, (_, i) => phase(`P${i}`))
  const refused: [string, unknown][] = [
    ['an unknown type', { type: 'rename', text: 'x' }],
    ['a workflow for the retro kind', { type: 'workflow', kind: 'retro', phases: phases(1) }],
    ['a workflow with a bad kind name', { type: 'workflow', kind: 'Quick Fix', phases: phases(1) }],
    ['a workflow with no phases', { type: 'workflow', kind: 'quick', phases: [] }],
    ['a workflow with eleven phases', { type: 'workflow', kind: 'quick', phases: phases(11) }],
    ['a phase with a 31-character name', { type: 'workflow', kind: 'quick', phases: [phase('x'.repeat(31))] }],
    ['a phase with a blank name', { type: 'workflow', kind: 'quick', phases: [phase('  ')] }],
    ['a phase with an unknown gate', { type: 'workflow', kind: 'quick', phases: [phase('A', { gate: 'vote' })] }],
    ['phases that are not a list', { type: 'workflow', kind: 'quick', phases: 'Plan' }],
    ['guidance with no text', { type: 'leader-guidance', text: '   ' }],
    ['an auto-gate for the retro kind', { type: 'auto-gate', kind: 'retro', phase: 'Review' }],
    ['an auto-gate with no phase', { type: 'auto-gate', kind: 'investigation' }],
    ['an auto-gate with a bad kind name', { type: 'auto-gate', kind: 'X', phase: 'Review' }],
    ['a tool that is not usable', { type: 'tool', tool: { name: 'x' } }],
  ]
  for (const [why, p] of refused) expect([why, parseProposals(block([p]))]).toEqual([why, []])
  // The limits themselves are allowed.
  expect(parseProposals(block([{ type: 'workflow', kind: 'quick', phases: phases(10) }]))![0]!.phases).toHaveLength(10)
  expect(parseProposals(block([{ type: 'workflow', kind: 'quick', phases: [phase('x'.repeat(30))] }]))).toHaveLength(1)
  expect(parseProposals(block([{ type: 'auto-gate', kind: 'ab', phase: 'R' }]))).toHaveLength(1)
  expect(parseProposals('<retro-proposals>{"type": "workflow"}</retro-proposals>')).toEqual([])
})

test('accepted proposals change the workflows file; rejected ones are recorded as such', () => {
  const proposals = parseProposals(
    block([
      { type: 'workflow', kind: 'investigation', phases: [phase('Look')], title: 'Shorter', recommended: true },
      { type: 'workflow', kind: 'brand-new', phases: [phase('Do')], title: 'New kind', about: 'about it', recommended: true },
      { type: 'workflow', kind: 'other', phases: [phase('X')], title: 'Not wanted', recommended: true },
      { type: 'worker-guidance', text: 'run tests', scope: 'implementation', recommended: true },
      { type: 'worker-guidance', text: 'be brief', recommended: true },
      { type: 'leader-guidance', text: 'split big jobs' },
      { type: 'auto-gate', kind: 'investigation', phase: 'Plan', why: 'always approved', recommended: true },
      { type: 'tool', tool: { name: 'my_tool', run: 'echo' }, recommended: true },
    ]),
  )!
  const wf = {
    guidance: { worker: { implementation: ['old rule'] }, leader: ['old lead'] },
    autoGates: [{ kind: 'investigation', phase: 'Plan', why: 'older', retro: 1, at: 1 }, { kind: 'review-followup', phase: 'Intake', why: 'kept', retro: 1, at: 1 }],
    retros: [{ at: 1, job: 1, jobs: [], applied: [], rejected: [] }],
  }
  const kinds = { investigation: { about: 'find a cause', phases: [] } }
  // The owner turned p3 off and p6 on.
  const job = { id: 9, kind: 'retro', title: '', task: '', phases: [], phase: 0, status: 'needs-input' as const, startedAt: 0, updatedAt: 0, proposals, picks: { p3: false, p6: true }, retroOf: [4, 5] }
  const { next, applied, rejected } = applyProposals(wf, kinds, job, 100)
  expect([applied.map(p => p.id), rejected.map(p => p.id)]).toEqual([['p1', 'p2', 'p4', 'p5', 'p6', 'p7', 'p8'], ['p3']])
  expect(next.kinds).toEqual({ investigation: { about: 'find a cause', phases: [{ name: 'Look' }] }, 'brand-new': { about: 'about it', phases: [{ name: 'Do' }] } })
  expect(next.guidance).toEqual({ worker: { implementation: ['old rule', 'run tests'], all: ['be brief'] }, leader: ['old lead', 'split big jobs'] })
  expect(next.autoGates).toEqual([{ kind: 'review-followup', phase: 'Intake', why: 'kept', retro: 1, at: 1 }, { kind: 'investigation', phase: 'Plan', why: 'always approved', retro: 9, at: 100 }])
  expect(next.retros!.at(-1)).toEqual({ at: 100, job: 9, jobs: [4, 5], applied: applied.map(p => ({ id: p.id, type: p.type, title: p.title, why: p.why })), rejected: [{ id: 'p3', title: 'Not wanted' }] })
  // The file it started from is unchanged, and an unknown kind's about falls back to the title.
  expect(wf.guidance.leader).toEqual(['old lead'])
  const lone = applyProposals({}, {}, { ...job, proposals: [proposals[0]!], picks: {} }, 1).next
  expect(lone.kinds!.investigation!.about).toBe('Shorter')
})

test('each proposal in one line', () => {
  const [wf, worker, everyone, lead, gate, tool] = parseProposals(
    block([
      { type: 'workflow', kind: 'quick', phases: [phase('Plan', { gate: 'plan-approval', readOnly: true, model: 'haiku' }), phase('Do')] },
      { type: 'worker-guidance', text: 'run tests', scope: 'implementation' },
      { type: 'worker-guidance', text: 'be brief' },
      { type: 'leader-guidance', text: 'split big jobs' },
      { type: 'auto-gate', kind: 'investigation', phase: 'Plan' },
      { type: 'tool', layer: 'personal', tool: { name: 'my_tool', params: [{ name: 'pr' }, { name: 'repo' }], run: 'x'.repeat(200) } },
    ]),
  )!
  expect(proposalLine(wf!)).toBe('quick: Plan⏸(ro)[haiku] → Do')
  expect(proposalLine(worker!)).toBe('workers (implementation): run tests')
  expect(proposalLine(everyone!)).toBe('workers (all): be brief')
  expect(proposalLine(lead!)).toBe('leader: split big jobs')
  expect(proposalLine(gate!)).toBe("auto-approve investigation at Plan with the worker's recommended option")
  expect(proposalLine(tool!)).toBe(`shell tool my_tool(pr, repo) · personal · read: ${'x'.repeat(140)}`)
})

test('a retro can drop a rule that no longer helps, as readily as it adds one', () => {
  const proposals = parseProposals(
    block([
      { type: 'worker-guidance', scope: 'implementation', text: 'always run the full suite', remove: true, recommended: true },
      { type: 'leader-guidance', text: 'split every job in two', remove: true, recommended: true },
      { type: 'worker-guidance', text: 'a rule nobody has', remove: true, recommended: true },
    ]),
  )!
  expect(proposals.map(proposalLine)).toEqual(['drop for workers (implementation): always run the full suite', 'drop for the leader: split every job in two', 'drop for workers (all): a rule nobody has'])
  const wf = { guidance: { worker: { implementation: ['always run the full suite', 'name the module'] }, leader: ['split every job in two', 'keep tasks short'] } }
  const job = { id: 1, kind: 'retro', title: '', task: '', phases: [], phase: 0, status: 'needs-input' as const, startedAt: 0, updatedAt: 0, proposals, picks: {} }
  const { next } = applyProposals(wf, {}, job, 1)
  expect(next.guidance).toEqual({ worker: { implementation: ['name the module'], all: [] }, leader: ['keep tasks short'] })
})

test("a worker's knowledge notes: up to three facts, a dash optional, no repeats, each cut to size; they travel with the report", () => {
  const got = parseReport('Done.\n<knowledge-note>\n- Prices are in billing/prices.go\nTests run with make test\n- Prices are in billing/prices.go\n</knowledge-note>\n<knowledge-note>\n- a\n- b\n</knowledge-note>\n<job-done>ok</job-done>')
  expect([got.learned, got.done]).toEqual([['Prices are in billing/prices.go', 'Tests run with make test', 'a'], 'ok'])
  expect(parseReport('<job-done>ok</job-done>').learned).toEqual([])
  expect(parseLearned(`<knowledge-note>${'x'.repeat(300)}</knowledge-note>`)[0]!.length).toBe(200)
})

test("a retro's knowledge proposals: one fact per line, or a removal; they never change the workflows", () => {
  const proposals = parseProposals(
    block([
      { type: 'knowledge', text: 'Prices are\nin billing/prices.go', title: 'prices', why: 'w', evidence: [1], recommended: true },
      { type: 'knowledge', text: '   ', title: 'empty', why: 'w', evidence: [1], recommended: true },
      { type: 'knowledge', text: 'Old path: lib/prices.go', remove: true, title: 'stale', why: 'w', evidence: [2], recommended: true },
    ]),
  )!
  expect(proposals.map(proposalLine)).toEqual(['knowledge: Prices are in billing/prices.go', 'drop from knowledge: Old path: lib/prices.go'])
  const job = { id: 9, kind: 'retro', title: '', task: '', phases: [], phase: 0, status: 'needs-input' as const, startedAt: 0, updatedAt: 0, proposals, picks: {}, retroOf: [1, 2] }
  const { next, applied } = applyProposals({}, {}, job, 5)
  expect([applied.length, next.kinds, next.guidance]).toEqual([2, undefined, undefined])
  expect(next.retros!.at(-1)!.applied.map(a => a.type)).toEqual(['knowledge', 'knowledge'])
})

test("a retro's playbook proposals: a whole recipe, or a drop by name; applied to the playbook list, not to guidance", () => {
  const proposals = parseProposals(
    block([
      { type: 'playbook', name: 'release', about: 'cut a release', when: 'release jobs', steps: ['bump', 'test', 'changelog'], title: 'release', why: 'w', evidence: [1, 2], recommended: true },
      { type: 'playbook', name: 'flaky', remove: true, title: 'drop', why: 'w', evidence: [3], recommended: true },
      { type: 'playbook', name: 'Bad Name', steps: ['x'], title: 'bad', why: 'w', evidence: [], recommended: true },
      { type: 'playbook', name: 'empty', steps: [], title: 'bad', why: 'w', evidence: [], recommended: true },
    ]),
  )!
  expect(proposals.map(proposalLine)).toEqual(['playbook release (3 steps): release jobs', 'drop playbook flaky'])
  const wf = { playbooks: [{ name: 'flaky', about: '', when: '', steps: ['rerun'] }] }
  const job = { id: 9, kind: 'retro', title: '', task: '', phases: [], phase: 0, status: 'needs-input' as const, startedAt: 0, updatedAt: 0, proposals, picks: {} }
  const { next } = applyProposals(wf, {}, job, 5)
  expect(next.playbooks).toEqual([{ name: 'release', about: 'cut a release', when: 'release jobs', steps: ['bump', 'test', 'changelog'], retro: 9, at: 5 }])
  expect(next.guidance).toBeUndefined()
})

test('a retro schedule from the config: whole numbers from 1 to 50, anything else unset', () => {
  expect(parseSchedule({ after: 8, atDigest: 3 })).toEqual({ after: 8, atDigest: 3 })
  expect(parseSchedule({ after: 5 })).toEqual({ after: 5 })
  expect(parseSchedule({ after: 0, atDigest: 51 })).toBeUndefined()
  expect(parseSchedule({ after: 2.5, atDigest: '3' })).toBeUndefined()
  expect(parseSchedule('often')).toBeUndefined()
  expect(parseSchedule(undefined)).toBeUndefined()
})

test('which retros a schedule calls for: per project, only jobs no retro covered, the fullest first', () => {
  const rec = (job: number, project?: string) => ({ job, ...(project ? { project } : {}) }) as never
  const records = [rec(1, 'app'), rec(2, 'app'), rec(3, 'app'), rec(4, 'shop'), rec(5, 'shop'), rec(6)]
  expect(retrosDue(records, [], { after: 2 }, false)).toEqual([{ project: 'app', count: 3 }, { project: 'shop', count: 2 }])
  expect(retrosDue(records, [], { after: 3 }, false)).toEqual([{ project: 'app', count: 3 }])
  // Jobs an earlier retro covered (one the owner cancelled, say) do not count again.
  expect(retrosDue(records, [1, 2], { after: 2 }, false)).toEqual([{ project: 'shop', count: 2 }])
  // The leader's own jobs, at digest time, against atDigest.
  expect(retrosDue(records, [], { after: 9, atDigest: 1 }, true)).toEqual([{ project: 'app', count: 3 }, { project: 'shop', count: 2 }, { count: 1 }])
  expect(retrosDue(records, [], { atDigest: 1 }, false)).toEqual([])
  expect(retrosDue(records, [], undefined, true)).toEqual([])
})

test('a long bare report kept as a question starts at a line, never mid-word', () => {
  expect(tailLines('short', 100)).toBe('short')
  const text = 'There is no onboarding worktree.\n- The checkout has no knowledge file.\n- projects/app holds only project.json.'
  const cut = tailLines(text, 70)
  expect(cut.startsWith('…\n- ')).toBe(true)
  expect(cut.endsWith('only project.json.')).toBe(true)
  expect(cut.length).toBeLessThanOrEqual(72)
})

test('a queued job waits for a slot: its first phase is not marked failed', () => {
  const phases = [{ name: 'Prepare', gate: 'plan-approval' as const, readOnly: true }, { name: 'Run' }]
  const job = { id: 15, kind: 'operation', title: 't', task: 't', phases, phase: 0, createdAt: 0, updatedAt: 0 }
  expect(chain({ ...job, status: 'queued' } as never)).toBe('Prepare ○ → Run ○')
  expect(chain({ ...job, status: 'failed' } as never)).toBe('Prepare ✗ → Run ○')
})

test('at a gate, an option labelled Approve approves even when the worker did not mark it; in a question it does not', () => {
  const gate = parseReport('<job-input type="plan-approval">Plan\n<option recommended>Approve plan and include the usbdemo fix</option>\n<option>Approve JSON work only</option>\n<option>Revise scope</option></job-input>')
  expect(gate.ask!.options!.map(o => Boolean(o.approve))).toEqual([true, true, false])
  const question = parseReport('<job-input type="question">Which?\n<option>Approve the old one</option><option>Keep both</option></job-input>')
  expect(question.ask!.options!.map(o => Boolean(o.approve))).toEqual([false, false])
})

test('a worker that could not do the job ends with job-failed, whatever else it wrote', () => {
  expect(parseReport('Stopped.\n<job-failed>the merge conflicted</job-failed>')).toEqual({ failed: 'the merge conflicted', learned: [] })
  expect(parseReport('<job-input type="question">What now?</job-input>\n<job-failed>no access</job-failed>').failed).toBe('no access')
})
