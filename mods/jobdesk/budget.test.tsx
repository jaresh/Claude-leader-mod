import { expect, test } from 'claude-code/testing'

import { addSpend, copilotCost, dayKey, emptyLedger, newSpend, parseBudgets, route, setSpent, spent, standing } from './hooks/budget'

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
  expect(route('auto', false, claudeOnly, at(26), NOW).refused).toBeDefined()
  // No limits set at all: jobs go where asked.
  expect(route('copilot', false, undefined, at(1000), NOW)).toEqual({ runner: 'copilot' })
})

test('a Copilot run costs its premium requests', () => {
  expect(copilotCost('Total usage est:       3 Premium requests\nTotal duration: 41s', cfg.copilot)).toEqual({ usd: 0.12, requests: 3 })
  expect(copilotCost('no summary', { premiumRequestUsd: 0.05 })).toEqual({ usd: 0.05 })
  expect(copilotCost('no summary', { perRunUsd: 0.5 })).toEqual({ usd: 0.5 })
})
