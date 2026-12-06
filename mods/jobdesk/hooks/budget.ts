// Spend limits for the two kinds of worker, and which one a job goes to.
// Pure: the ledger lives in the user's store, the limits in their config.
//
// The figures are estimates: Claude Code prices its own requests locally (not
// the bill), and Copilot's are counted from the premium requests it reports.
// `/foreman-budget spent` sets them from the real dashboards.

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
  /** Copilot: dollars per AI credit, to show its figures in credits too. */
  creditUsd?: number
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
    return { daily: num(o.daily), monthly: num(o.monthly), switchAt: num(o.switchAt), premiumRequestUsd: num(o.premiumRequestUsd), perRunUsd: num(o.perRunUsd), creditUsd: num(o.creditUsd) }
  }
  return {
    claude: limits(r.claude),
    copilot: limits(r.copilot),
    switchAt: num(r.switchAt),
    prefer: r.prefer === 'copilot' ? 'copilot' : r.prefer === 'claude' ? 'claude' : undefined,
    ...(r.downgrade === false ? { downgrade: false } : {}),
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
  const creditUsd = runner === 'copilot' ? creditPrice(cfg.copilot) : undefined
  if (!limits) return { runner, state: 'off', today, month, share: 0, creditUsd }
  const at = limits.switchAt ?? cfg.switchAt ?? 0.8
  const shares: { share: number; period: 'today' | 'this month' }[] = []
  if (limits.daily) shares.push({ share: today / limits.daily, period: 'today' })
  if (limits.monthly) shares.push({ share: month / limits.monthly, period: 'this month' })
  const worst = shares.sort((a, b) => b.share - a.share)[0]
  const share = worst?.share ?? 0
  return { runner, state: share >= 1 ? 'out' : share >= at ? 'low' : 'ok', today, month, daily: limits.daily, monthly: limits.monthly, share, period: worst?.period, creditUsd }
}

/** Dollars per Copilot AI credit. */
export const creditPrice = (cfg?: CopilotLimits) => cfg?.creditUsd ?? 0.01

/** A figure the owner typed: dollars, or Copilot AI credits with an `aic` or `credits` unit. */
export function toUsd(amount: number, unit: string | undefined, cfg?: CopilotLimits): number {
  return /^(aic|credits?)$/i.test(unit ?? '') ? round(amount * creditPrice(cfg)) : amount
}

const credits = (n: number, price: number) => Math.round(n / price).toLocaleString('en-US')

const usd = (n: number) => (Number.isInteger(n) ? `$${n}` : `$${n.toFixed(2)}`)

/** `claude $20.10 of $30 today`; Copilot's with its AI credits: `$85 of $400 this month (8,500 of 40,000 AIC)`. */
export function describe(s: Standing): string {
  const aic = (spentUsd: number, limit?: number) =>
    s.creditUsd ? ` (${credits(spentUsd, s.creditUsd)}${limit ? ` of ${credits(limit, s.creditUsd)}` : ''} AIC)` : ''
  if (s.state === 'off') return `${s.runner}: no limits set · spent ${usd(s.today)} today, ${usd(s.month)} this month${aic(s.month)}`
  const parts = [
    s.daily ? `${usd(s.today)} of ${usd(s.daily)} today${aic(s.today, s.daily)}` : '',
    s.monthly ? `${usd(s.month)} of ${usd(s.monthly)} this month${aic(s.month, s.monthly)}` : '',
  ].filter(Boolean)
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

/** `claude $20.10/30 day · $140/500 mo`: one runner, short, for the status line. */
export function brief(s: Standing): string {
  const money = (n: number) => `$${n < 100 ? n.toFixed(2) : Math.round(n)}`
  if (s.state === 'off') return `${s.runner} ${money(s.month)} mo, no limit`
  const parts = [s.daily ? `${money(s.today)}/${s.daily} day` : '', s.monthly ? `${money(s.month)}/${s.monthly} mo` : ''].filter(Boolean)
  // Limits of 0 are "none yet" (/foreman-init writes them so): the spend shows, with no limit beside it.
  if (parts.length === 0) return `${s.runner} ${money(s.month)} mo, no limit`
  return `${s.runner} ${parts.join(' ')}${s.state === 'low' ? ' ⚠' : s.state === 'out' ? ' ✖' : ''}`
}

/**
 * What a Copilot run cost, from the usage summary it prints at the end (on
 * stderr): AI credits (`AI Credits 0.12 (4s)` from Copilot CLI 1.0.61, or
 * `120 AI credits`), converted at `creditUsd`, or premium requests on the legacy
 * billing (`Premium requests 3`, `3 Premium requests`) at `premiumRequestUsd`;
 * one request's worth when it names neither.
 */
export function copilotCost(output: string, cfg?: CopilotLimits): { usd: number; requests?: number; credits?: number } {
  // The label first, then the figure after it on the same line; the other order only within one line.
  const c = /\bAI[ \t]*credits?[ \t]*[:=]?[ \t]*(\d[\d,]*(?:\.\d+)?)/i.exec(output) ?? /(\d[\d,]*(?:\.\d+)?)[ \t]*(?:AI[ \t]*credits?|AICs?)\b/i.exec(output)
  if (c) {
    const used = Number(c[1]!.replace(/,/g, ''))
    if (Number.isFinite(used)) return { usd: round(used * creditPrice(cfg)), credits: used }
  }
  const price = cfg?.premiumRequestUsd ?? 0.04
  const m = /premium[ \t]+requests?[ \t]*[:=]?[ \t]*(\d+(?:\.\d+)?)/i.exec(output) ?? /(\d+(?:\.\d+)?)[ \t]+premium[ \t]+requests?/i.exec(output)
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

/** local/config.json `copilot`: whether Copilot takes jobs at all, and the model each difficulty runs on there. */
export type CopilotSettings = { enabled: boolean; models: Partial<Record<'simple' | 'normal' | 'hard', string>> }

/** The `copilot` section: on unless `enabled: false`; `models` maps simple/normal/hard to Copilot model names, the rest stay on the default. */
export function parseCopilot(raw: unknown): CopilotSettings {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const m = r.models && typeof r.models === 'object' ? (r.models as Record<string, unknown>) : {}
  const models: CopilotSettings['models'] = {}
  for (const d of ['simple', 'normal', 'hard'] as const) if (typeof m[d] === 'string' && (m[d] as string).trim()) models[d] = (m[d] as string).trim()
  return { enabled: r.enabled !== false, models }
}

/**
 * route, with runners the owner turned off: a job asked of one is refused, and auto never lands on one.
 * When the only runner with budget left is off, the job waits for the owner rather than going there.
 */
export function routeOn(requested: Runner | 'auto', force: boolean, cfg: BudgetConfig | undefined, ledger: Ledger, now: number, off: readonly Runner[] = []): Route {
  if (requested !== 'auto' && off.includes(requested)) return { refused: `${requested} is turned off in local/config.json ("${requested}": { "enabled": false }): run the job on ${requested === 'claude' ? 'copilot' : 'claude'}.` }
  const on = (['claude', 'copilot'] as const).filter(r => !off.includes(r))
  if (on.length === 0) return { refused: 'Every runner is turned off in local/config.json.' }
  const pick = requested === 'auto' && on.length === 1 ? on[0]! : requested
  const routed = route(pick, force, cfg, ledger, now)
  if (routed.runner && off.includes(routed.runner)) {
    return { refused: `${routed.note ?? `${pick} has no budget left`} ${routed.runner} is turned off, so it can't take the job. Ask the owner whether to run it anyway on ${pick} (force: true) or wait.` }
  }
  return routed
}

/**
 * Claude and Copilot as two pools of workers: a job jobdesk may route (auto, not forced) whose runner has no free
 * slot goes to the other one when that one is on, has a limit set and room under it, and a free slot. Undefined: it waits.
 */
export function spill(requested: Runner | 'auto', force: boolean, runner: Runner, cfg: BudgetConfig | undefined, ledger: Ledger, now: number, off: readonly Runner[], free: Record<Runner, number>): Runner | undefined {
  if (requested !== 'auto' || force || !cfg || free[runner] > 0) return undefined
  const other: Runner = runner === 'claude' ? 'copilot' : 'claude'
  if (off.includes(other) || free[other] <= 0) return undefined
  return standing(cfg, ledger, other, now).state === 'ok' ? other : undefined
}
