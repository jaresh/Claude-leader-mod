import { expect, test } from 'claude-code/testing'

import { autoGateFor, gateStats } from './hooks/decide'

import { addSpend, brief, copilotCost, dayKey, describe, emptyLedger, newSpend, parseBudgets, route, setSpent, spent, standing, toUsd } from './hooks/budget'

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

test('a runner with limits of 0, as /jobdesk init writes them, shows its spend and no limit', () => {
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
