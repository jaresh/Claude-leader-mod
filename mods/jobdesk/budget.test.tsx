import { expect, test } from 'claude-code/testing'

import { autoGateFor, gateStats } from './hooks/decide'

import { addSpend, brief, copilotCost, dayKey, describe, emptyLedger, newSpend, parseBudgets, parseCopilot, route, routeOn, setSpent, spill, spent, standing, toUsd } from './hooks/budget'
import { DEFAULT_SLOTS, parseSlots, slotsFor } from './hooks/queue'

const NOW = new Date(2026, 4, 20, 15, 0).getTime()
const DAY = 86_400_000
const cfg = parseBudgets({ claude: { daily: 25, monthly: 400 }, copilot: { monthly: 300 }, switchAt: 0.7 })!

test('spend is kept by day; a month sums its days; a figure from the dashboard can be set', () => {
  let l = addSpend(emptyLedger(), 'claude', 5, NOW - DAY)
  l = addSpend(l, 'claude', 3.5, NOW)
  l = addSpend(l, 'copilot', 1.2, NOW)
  expect(spent(l, 'claude', NOW)).toEqual({ today: 3.5, month: 8.5 })
  expect(spent(l, 'copilot', NOW)).toEqual({ today: 1.2, month: 1.2 })
  // Last month's days don't count this month.
  expect(spent(addSpend(l, 'claude', 100, new Date(2026, 3, 30).getTime()), 'claude', NOW).month).toBe(8.5)
  // The owner sets today's Claude figure to 12: the difference goes into today.
  const set = setSpent(l, 'claude', 'today', 12, NOW)
  expect(spent(set, 'claude', NOW)).toEqual({ today: 12, month: 17 })
  expect(set.days[dayKey(NOW)]!.copilot).toBe(1.2)
  // A session total counts once; one that went down started over.
  expect(newSpend(4, undefined)).toBe(4)
  expect(newSpend(4.5, 4)).toBe(0.5)
  expect(newSpend(0.3, 4)).toBe(0.3)
})

test('a runner near a limit hands jobs to the other; at its limit it takes none; the owner can force one', () => {
  const at = (claude: number, copilotMonth = 0) => addSpend(addSpend(emptyLedger(), 'claude', claude, NOW), 'copilot', copilotMonth, NOW)
  // Plenty left: jobs go to Claude, the preferred runner.
  expect(route('auto', false, cfg, at(10), NOW)).toEqual({ runner: 'claude' })
  // At 70% of the daily limit ($17.50 of $25), Claude hands jobs to Copilot.
  const low = route('auto', false, cfg, at(18), NOW)
  expect(low.runner).toBe('copilot')
  expect(low.note).toContain('claude $18 of $25 today')
  expect(low.note).toContain('72% today')
  expect(standing(cfg, at(18), 'claude', NOW).state).toBe('low')
  // The leader asked for Claude: still Copilot, unless the owner forced it.
  expect(route('claude', false, cfg, at(18), NOW).runner).toBe('copilot')
  expect(route('claude', true, cfg, at(18), NOW)).toEqual({ runner: 'claude' })
  // Both near their limits: the one with more room.
  expect(route('auto', false, cfg, at(18, 280), NOW).runner).toBe('claude')
  // Claude out, Copilot near: Copilot. Both out: nobody, ask the owner.
  expect(route('auto', false, cfg, at(26, 250), NOW).runner).toBe('copilot')
  const none = route('auto', false, cfg, at(26, 310), NOW)
  expect(none.runner).toBeUndefined()
  expect(none.refused).toContain('Ask the owner')
  // Without Copilot limits the developer has no Copilot to fall back on.
  const claudeOnly = parseBudgets({ claude: { daily: 25 } })!
  expect(route('auto', false, claudeOnly, at(18), NOW).runner).toBe('claude')
  expect(route('auto', false, claudeOnly, at(26), NOW)).toEqual({
    refused:
      'No runner has budget left: claude $26 of $25 today · limit reached (104% today); copilot: no limits set · spent $0 today, $0 this month (0 AIC). Ask the owner whether to run it anyway (job_start with force: true) or wait.',
  })
  // No limits set at all: jobs go where asked.
  expect(route('copilot', false, undefined, at(1000), NOW)).toEqual({ runner: 'copilot' })
})

test('a runner with limits of 0, as /foreman-init writes them, shows its spend and no limit', () => {
  const fresh = parseBudgets({ claude: { daily: 0, monthly: 0 } })!
  const l = addSpend(emptyLedger(), 'claude', 3.5, NOW)
  expect(brief(standing(fresh, l, 'claude', NOW))).toBe('claude $3.50 mo, no limit')
  expect(brief(standing(cfg, l, 'claude', NOW))).toBe('claude $3.50/25 day $3.50/400 mo')
})

test('Copilot counts AI credits: 40,000 AIC is $400', () => {
  const own = parseBudgets({ copilot: { monthly: 400 } })!
  expect(copilotCost('Total usage est: 1,250 AI credits', own.copilot)).toEqual({ usd: 12.5, credits: 1250 })
  expect(copilotCost('used 300 AIC', own.copilot)).toEqual({ usd: 3, credits: 300 })
  expect(toUsd(40_000, 'aic', own.copilot)).toBe(400)
  expect(toUsd(40, undefined, own.copilot)).toBe(40)
  expect(toUsd(100, 'credits', { creditUsd: 0.02 })).toBe(2)
  const l = addSpend(emptyLedger(), 'copilot', 85, NOW)
  expect(describe(standing(own, l, 'copilot', NOW))).toBe('copilot $85 of $400 this month (8,500 of 40,000 AIC)')
})

test('a Copilot run costs what its summary says, in either wording', () => {
  // Copilot CLI 1.0.61 prints its stats on stderr, the figure after the label.
  const real = '\n\nChanges    +0 -0\nAI Credits 0.12 (4s)\nTokens     ↑ 11.5k • ↓ 5\n'
  expect(copilotCost(real, cfg.copilot)).toEqual({ usd: 0.0012, credits: 0.12 })
  expect(copilotCost('AI credits: 1,250', cfg.copilot)).toEqual({ usd: 12.5, credits: 1250 })
  expect(copilotCost('Premium requests 3', cfg.copilot)).toEqual({ usd: 0.12, requests: 3 })
})

test('a Copilot run costs its premium requests', () => {
  expect(copilotCost('Total usage est:       3 Premium requests\nTotal duration: 41s', cfg.copilot)).toEqual({ usd: 0.12, requests: 3 })
  expect(copilotCost('no summary', { premiumRequestUsd: 0.05 })).toEqual({ usd: 0.05 })
  expect(copilotCost('no summary', { perRunUsd: 0.5 })).toEqual({ usd: 0.5 })
})

test('gate counts show which gates the owner always approves as recommended', () => {
  const rec = (job: number, answers: { phase: string; decision: string; recommended?: boolean; text?: string; auto?: boolean }[]) =>
    ({ job, kind: 'investigation', answers: answers.map(a => ({ at: 1, gate: 'plan-approval', ...a })) }) as never
  const stats = gateStats([
    rec(1, [{ phase: 'Plan', decision: 'approve', recommended: true }, { phase: 'Findings', decision: 'changes' }]),
    rec(2, [{ phase: 'Plan', decision: 'approve', recommended: true }]),
    rec(3, [{ phase: 'Plan', decision: 'approve', recommended: true, text: 'also check X' }]),
    rec(4, [{ phase: 'Plan', decision: 'approve', recommended: true, auto: true }]),
  ])
  expect(stats[0]).toEqual({ kind: 'investigation', phase: 'Plan', asked: 3, asRecommended: 2, sentBack: 0, jobs: [1, 2, 3] })
  expect(stats[1]).toEqual({ kind: 'investigation', phase: 'Findings', asked: 1, asRecommended: 0, sentBack: 1, jobs: [1] })
  const job = { kind: 'investigation', phase: 0, phases: [{ name: 'Plan', gate: 'plan-approval' }, { name: 'Go' }], ask: { type: 'plan-approval', text: '', at: 1 } } as never
  expect(autoGateFor(job, [{ kind: 'investigation', phase: 'Plan', why: '', retro: 1, at: 1 }])?.phase).toBe('Plan')
  expect(autoGateFor(job, [{ kind: 'implementation', phase: 'Plan', why: '', retro: 1, at: 1 }])).toBeUndefined()
})

test('limits at their edges: exactly at the switch point is near the limit, exactly at the limit is the limit', () => {
  const at = (usd: number, c = cfg) => standing(c, addSpend(emptyLedger(), 'claude', usd, NOW), 'claude', NOW).state
  // cfg: $25 a day, switching at 70% ($17.50).
  expect([at(17.49), at(17.5), at(24.99), at(25), at(30)]).toEqual(['ok', 'low', 'low', 'out', 'out'])
  // Without a switch point of its own or a shared one, a runner switches at 80%.
  const plain = parseBudgets({ claude: { daily: 10 } })!
  expect([at(7.99, plain), at(8, plain)]).toEqual(['ok', 'low'])
  // A runner whose limits are all 0 has room, whatever it spent.
  const none = parseBudgets({ claude: { daily: 0, monthly: 0 } })!
  expect([at(1000, none), standing(none, emptyLedger(), 'claude', NOW).share]).toEqual(['ok', 0])
})

test('the ledger at its edges: nothing added for nothing spent, two months kept, a session total that has not moved', () => {
  const l = addSpend(emptyLedger(), 'claude', 1, NOW)
  expect(addSpend(l, 'claude', 0, NOW)).toBe(l)
  expect(addSpend(l, 'claude', -2, NOW)).toBe(l)
  let long = emptyLedger()
  for (let d = 0; d < 70; d++) long = addSpend(long, 'copilot', 1, NOW - d * DAY)
  const days = Object.keys(long.days).sort()
  expect([days.length, days.at(-1), days[0]]).toEqual([62, dayKey(NOW), dayKey(NOW - 61 * DAY)])
  expect([newSpend(4, 4), newSpend(0, undefined)]).toEqual([0, 0])
  // Dollars and credits; a unit that is not credits is dollars.
  expect([toUsd(12, 'AIC'), toUsd(12, 'Credits'), toUsd(12, 'usd'), toUsd(12, undefined)]).toEqual([0.12, 0.12, 12, 12])
  expect([brief(standing(cfg, addSpend(emptyLedger(), 'claude', 99.995, NOW), 'claude', NOW)), brief(standing(cfg, addSpend(emptyLedger(), 'claude', 100, NOW), 'claude', NOW))]).toEqual([
    'claude $100.00/25 day $100.00/400 mo ✖',
    'claude $100/25 day $100/400 mo ✖',
  ])
})

test("a developer's settings: only sensible values are kept", () => {
  for (const bad of [undefined, null, 'claude', 5, true]) expect([bad, parseBudgets(bad), parseSlots(bad)]).toEqual([bad, undefined, undefined])
  expect(parseBudgets({ claude: { daily: -1, monthly: '40', switchAt: 0.5 }, copilot: 'lots', downgrade: false, prefer: 'gpt' })).toEqual({
    claude: { daily: undefined, monthly: undefined, switchAt: 0.5, premiumRequestUsd: undefined, perRunUsd: undefined, creditUsd: undefined },
    copilot: undefined,
    switchAt: undefined,
    prefer: undefined,
    downgrade: false,
  })
  expect(parseBudgets({ downgrade: true })).not.toHaveProperty('downgrade')
  expect(parseBudgets({ prefer: 'copilot' })!.prefer).toBe('copilot')
  expect(parseSlots({ claude: 2.7, copilot: 0 })).toEqual({ claude: 2, copilot: undefined })
  expect(parseSlots({ claude: 1, copilot: '3' })).toEqual({ claude: 1, copilot: undefined })
  expect([DEFAULT_SLOTS, slotsFor('claude', undefined), slotsFor('copilot', {}), slotsFor('copilot', { copilot: 5 })]).toEqual([{ claude: 3, copilot: 2 }, 3, 2, 5])
})

test('copilot settings: on unless enabled is false; a model per difficulty, blanks and other keys ignored', () => {
  expect(parseCopilot(undefined)).toEqual({ enabled: true, models: {} })
  expect(parseCopilot({ enabled: false })).toEqual({ enabled: false, models: {} })
  expect(parseCopilot({ models: { simple: 'claude-haiku-4.5', normal: ' claude-sonnet-4.5 ', hard: '', fast: 'x' } })).toEqual({ enabled: true, models: { simple: 'claude-haiku-4.5', normal: 'claude-sonnet-4.5' } })
})

test('a runner turned off takes no job: asked by name it is refused, auto never lands on it, and a job waits rather than go there', () => {
  const cfg = parseBudgets({ claude: { daily: 10 }, copilot: { monthly: 400 }, switchAt: 0.7 })!
  const now = Date.UTC(2026, 11, 6, 12)
  const fresh = emptyLedger()
  expect(routeOn('copilot', false, cfg, fresh, now, ['copilot']).refused).toContain('copilot is turned off in local/config.json')
  expect(routeOn('auto', false, cfg, fresh, now, ['copilot']).runner).toBe('claude')
  // Claude at its limit: with Copilot on the job would go there; turned off, it waits for the owner.
  const spentOut = addSpend(fresh, 'claude', 10, now)
  expect(route('auto', false, cfg, spentOut, now).runner).toBe('copilot')
  const off = routeOn('auto', false, cfg, spentOut, now, ['copilot'])
  expect(off.runner).toBeUndefined()
  expect(off.refused).toContain('copilot is turned off')
  // One that prefers Copilot runs on Claude while Copilot is off.
  expect(routeOn('auto', false, { ...cfg, prefer: 'copilot' }, fresh, now, ['copilot']).runner).toBe('claude')
  expect(routeOn('auto', false, cfg, fresh, now, []).runner).toBe('claude')
})

test('two pools of workers: a job whose runner is full goes to the other when it is on, has a limit with room, and a free slot', () => {
  const cfg = parseBudgets({ claude: { monthly: 500 }, copilot: { monthly: 400 }, switchAt: 0.7 })!
  const now = Date.UTC(2026, 11, 6, 12)
  const ledger = emptyLedger()
  const full = { claude: 0, copilot: 2 }
  expect(spill('auto', false, 'claude', cfg, ledger, now, [], full)).toBe('copilot')
  // Room where it was routed, a runner named or forced, Copilot off, or no free slot there: it stays (and waits).
  expect(spill('auto', false, 'claude', cfg, ledger, now, [], { claude: 1, copilot: 2 })).toBeUndefined()
  expect(spill('claude', false, 'claude', cfg, ledger, now, [], full)).toBeUndefined()
  expect(spill('auto', true, 'claude', cfg, ledger, now, [], full)).toBeUndefined()
  expect(spill('auto', false, 'claude', cfg, ledger, now, ['copilot'], full)).toBeUndefined()
  expect(spill('auto', false, 'claude', cfg, ledger, now, [], { claude: 0, copilot: 0 })).toBeUndefined()
  // A runner with no limit set, or near it, is not a pool to spill into.
  expect(spill('auto', false, 'claude', parseBudgets({ claude: { monthly: 500 } })!, ledger, now, [], full)).toBeUndefined()
  expect(spill('auto', false, 'claude', cfg, addSpend(ledger, 'copilot', 300, now), now, [], full)).toBeUndefined()
  // And the other way round.
  expect(spill('auto', false, 'copilot', cfg, ledger, now, [], { claude: 3, copilot: 0 })).toBe('claude')
})
