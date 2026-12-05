// Spend limits for the two kinds of worker, and which one a job goes to.
// Pure: the ledger lives in the user's store, the limits in their config.
//
// The figures are estimates: Claude Code prices its own requests locally (not
// the bill), and Copilot's are counted from the premium requests it reports.
// `/budget spent` sets them from the real dashboards.

import type { BudgetConfig, CopilotLimits, Ledger, Runner } from '../types'
export type { BudgetConfig, CopilotLimits, Ledger, Runner }

export const RUNNERS: readonly Runner[] = ['claude', 'copilot']

export type State = 'ok' | 'low' | 'out' | 'off'
export type Standing = {
  runner: Runner
  state: State
  today: number
  month: number
  daily?: number
  monthly?: number
  /** The limit nearest to its end, as a share. */
  share: number
  /** Which limit that is. */
  period?: 'today' | 'this month'
}

const pad = (n: number) => String(n).padStart(2, '0')
export const dayKey = (ms: number) => {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

export const emptyLedger = (): Ledger => ({ days: {}, seen: {} })

export function parseBudgets(raw: unknown): BudgetConfig | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const r = raw as Record<string, unknown>
  const num = (v: unknown) => (typeof v === 'number' && v >= 0 ? v : undefined)
  const limits = (v: unknown): CopilotLimits | undefined => {
    if (!v || typeof v !== 'object') return undefined
    const o = v as Record<string, unknown>
    return { daily: num(o.daily), monthly: num(o.monthly), switchAt: num(o.switchAt), premiumRequestUsd: num(o.premiumRequestUsd), perRunUsd: num(o.perRunUsd) }
  }
  return {
    claude: limits(r.claude),
    copilot: limits(r.copilot),
    switchAt: num(r.switchAt),
    prefer: r.prefer === 'copilot' ? 'copilot' : r.prefer === 'claude' ? 'claude' : undefined,
  }
}

/** Adds spend to today's bucket; keeps about two months. */
export function addSpend(ledger: Ledger, runner: Runner, usd: number, now: number): Ledger {
  if (!(usd > 0)) return ledger
  const day = dayKey(now)
  const days = { ...ledger.days, [day]: { ...ledger.days[day], [runner]: round((ledger.days[day]?.[runner] ?? 0) + usd) } }
  const keep = Object.keys(days).sort().slice(-62)
  return { ...ledger, days: Object.fromEntries(keep.map(k => [k, days[k]!])) }
}

/** Sets today's or this month's figure (from the real dashboard): the difference goes into today's bucket. */
export function setSpent(ledger: Ledger, runner: Runner, period: 'today' | 'month', usd: number, now: number): Ledger {
  const { today, month } = spent(ledger, runner, now)
  const diff = usd - (period === 'today' ? today : month)
  const day = dayKey(now)
  const value = round(Math.max(0, (ledger.days[day]?.[runner] ?? 0) + diff))
  return { ...ledger, days: { ...ledger.days, [day]: { ...ledger.days[day], [runner]: value } } }
}

export function spent(ledger: Ledger, runner: Runner, now: number): { today: number; month: number } {
  const today = dayKey(now)
  const month = today.slice(0, 7)
  let m = 0
  for (const [day, by] of Object.entries(ledger.days)) if (day.startsWith(month)) m += by[runner] ?? 0
  return { today: round(ledger.days[today]?.[runner] ?? 0), month: round(m) }
}

export function standing(cfg: BudgetConfig, ledger: Ledger, runner: Runner, now: number): Standing {
  const limits = cfg[runner]
  const { today, month } = spent(ledger, runner, now)
  if (!limits) return { runner, state: 'off', today, month, share: 0 }
  const at = limits.switchAt ?? cfg.switchAt ?? 0.8
  const shares: { share: number; period: 'today' | 'this month' }[] = []
  if (limits.daily) shares.push({ share: today / limits.daily, period: 'today' })
  if (limits.monthly) shares.push({ share: month / limits.monthly, period: 'this month' })
  const worst = shares.sort((a, b) => b.share - a.share)[0]
  const share = worst?.share ?? 0
  return { runner, state: share >= 1 ? 'out' : share >= at ? 'low' : 'ok', today, month, daily: limits.daily, monthly: limits.monthly, share, period: worst?.period }
}

const usd = (n: number) => (Number.isInteger(n) ? `$${n}` : `$${n.toFixed(2)}`)

/** `claude $20.10 of $30 today (67%)`. */
export function describe(s: Standing): string {
  if (s.state === 'off') return `${s.runner}: no limits set`
  const parts = [s.daily ? `${usd(s.today)} of ${usd(s.daily)} today` : '', s.monthly ? `${usd(s.month)} of ${usd(s.monthly)} this month` : ''].filter(Boolean)
  return `${s.runner} ${parts.join(', ') || `${usd(s.month)} this month`}${s.state === 'ok' ? '' : s.state === 'low' ? ' · near its limit' : ' · limit reached'}`
}

export type Route = { runner?: Runner; note?: string; refused?: string }

/**
 * Which runner a job goes to. `requested`: the leader's pick, or auto. A runner
 * near a limit hands its jobs to the other while that one has room; one at its
 * limit takes none. `force` (the owner said so) runs where asked regardless.
 */
export function route(requested: Runner | 'auto', force: boolean, cfg: BudgetConfig | undefined, ledger: Ledger, now: number): Route {
  const first: Runner = requested === 'auto' ? (cfg?.prefer ?? 'claude') : requested
  if (!cfg || force) return { runner: first }
  const other: Runner = first === 'claude' ? 'copilot' : 'claude'
  const a = standing(cfg, ledger, first, now)
  const b = standing(cfg, ledger, other, now)
  // A runner the developer set no limits for is not theirs to fall back on.
  const canTake = (s: Standing) => s.state === 'ok' || (s.state === 'off' && s.runner === first)
  if (canTake(a)) return { runner: first }
  const why = `${describe(a)}${a.period ? ` (${Math.round(a.share * 100)}% ${a.period})` : ''}`
  if (b.state === 'ok') return { runner: other, note: `${why}: the job goes to ${other} (${describe(b)}).` }
  if (a.state === 'low' && (b.state !== 'low' || a.share <= b.share)) return { runner: first, note: `${why}, and ${describe(b)}: ${first} has the most room left.` }
  if (b.state === 'low') return { runner: other, note: `${why}, and ${describe(b)}: ${other} has the most room left.` }
  return {
    refused: `No runner has budget left: ${why}; ${describe(b)}. Ask the owner whether to run it anyway (job_start with force: true) or wait.`,
  }
}

/**
 * What a Copilot run cost, from the usage summary it prints at the end
 * (`Total usage est: 3 Premium requests`); one request's worth when it names none.
 * NOTE: the summary's wording is from Copilot CLI's documentation, not checked against a real run.
 */
export function copilotCost(output: string, cfg?: CopilotLimits): { usd: number; requests?: number } {
  const price = cfg?.premiumRequestUsd ?? 0.04
  const m = /([\d.]+)\s+premium\s+requests?/i.exec(output)
  if (m) {
    const requests = Number(m[1])
    if (Number.isFinite(requests)) return { usd: round(requests * price), requests }
  }
  return { usd: cfg?.perRunUsd ?? price }
}

/** The session's spend not yet counted: what its total grew by since last seen (a total that went down started over). */
export function newSpend(total: number, seen: number | undefined): number {
  if (seen === undefined) return total
  return total >= seen ? total - seen : total
}

function round(n: number): number {
  return Math.round(n * 10000) / 10000
}
