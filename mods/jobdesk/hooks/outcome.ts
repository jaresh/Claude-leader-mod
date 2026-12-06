// What happened to a job's work after it ended: whether its branch was merged
// (directly or through its PR), whether CI passed, whether it was reverted.
// "Merged with no follow-up" is the best evidence a retro has of what works.
// Pure: register.tsx asks git and gh, and hands their answers here.

import type { Outcome } from '../types'

export const DAY = 86_400_000
/** How long after a merge a revert still counts; the outcome is final after that. */
export const REVERT_WINDOW = 14 * DAY
/** How long an ended job is watched at all. */
export const WATCH_FOR = 30 * DAY

/** What git and gh said about a job's branch, gathered by register.tsx. */
export type BranchFacts = {
  /** The branch's tip, or undefined when the branch is gone and nothing remembers it. */
  tip?: string
  /** The branch's own commits (base..tip). */
  commits: string[]
  /** The tip is in the default branch (local or origin). */
  inDefault: boolean
  /** When the tip reached the default branch, in ms, as far as git log tells. */
  landedAt?: number
  /** The branch's PR, the first of gh pr list --json (see firstPr). */
  pr?: unknown
  /** Messages of the default branch's commits since the job's base. */
  laterMessages: string[]
  /** A later revert undid the merge commit that brought the branch in (git revert -m 1 <merge>): no branch commit is named. */
  mergeReverted?: boolean
}

type Check = { conclusion?: string | null; state?: string | null; status?: string | null }

/** CI on a PR, from gh's statusCheckRollup: failed if any check failed, pending while any runs, else passed. */
export function ciOf(rollup: unknown): NonNullable<Outcome['ci']> {
  if (!Array.isArray(rollup) || rollup.length === 0) return 'none'
  const states = (rollup as Check[]).map(c => String(c.conclusion ?? c.state ?? c.status ?? '').toUpperCase())
  if (states.some(s => ['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE'].includes(s))) return 'failed'
  if (states.some(s => ['', 'PENDING', 'QUEUED', 'IN_PROGRESS', 'EXPECTED', 'WAITING', 'REQUESTED'].includes(s))) return 'pending'
  return 'passed'
}

/** The first PR of `gh pr list --json` output; undefined when there is none, or the output is not JSON. */
export function firstPr(json: string | undefined): unknown {
  try {
    const list: unknown = JSON.parse(json ?? '[]')
    return Array.isArray(list) ? list[0] : undefined
  } catch {
    return undefined
  }
}

/** The outcome as of `now`; `endedAt` is when the job ended. Final when nothing more is expected to change. */
export function outcomeOf(f: BranchFacts, endedAt: number, now: number): Outcome {
  const pr = f.pr && typeof f.pr === 'object' ? (f.pr as Record<string, unknown>) : undefined
  const prState = typeof pr?.state === 'string' ? pr.state.toUpperCase() : undefined
  const mergedAtPr = typeof pr?.mergedAt === 'string' && pr.mergedAt ? Date.parse(pr.mergedAt) : undefined
  const out: Outcome = { checkedAt: now, final: false, ...(f.tip ? { tip: f.tip } : {}) }
  if (pr && typeof pr.number === 'number') out.pr = { number: pr.number, url: typeof pr.url === 'string' ? pr.url : '', state: (prState ?? 'OPEN').toLowerCase() as 'open' | 'merged' | 'closed' }
  if (pr) out.ci = ciOf(pr.statusCheckRollup)
  if (f.tip && f.commits.length === 0) return { ...out, merged: false, final: true, note: 'no changes' }
  const merged = f.inDefault || prState === 'MERGED'
  out.merged = merged
  if (merged) {
    out.mergedAt = mergedAtPr ?? f.landedAt
    // A revert names the commit it undoes: "This reverts commit <sha>."
    const reverted = f.laterMessages.some(m => [...m.matchAll(/This reverts commit ([0-9a-f]{7,40})/g)].some(x => f.commits.some(sha => sha.startsWith(x[1]!))))
    out.reverted = reverted || f.mergeReverted === true
    out.final = out.reverted || now - (out.mergedAt ?? endedAt) >= REVERT_WINDOW
    return out
  }
  // Not merged: final once its PR was closed, its branch is gone, or the watch is over.
  out.final = prState === 'CLOSED' || !f.tip || now - endedAt >= WATCH_FOR
  if (prState === 'CLOSED') out.note = 'PR closed without merging'
  else if (!f.tip) out.note = 'branch deleted without merging'
  else if (out.final) out.note = 'not merged in 30 days'
  return out
}

const ago = (ms: number) => (ms < 3_600_000 ? `${Math.max(1, Math.round(ms / 60_000))}m` : ms < DAY ? `${Math.round(ms / 3_600_000)}h` : `${Math.round(ms / DAY)}d`)

/** One line, for job_status, the digest and the lanes: "merged 3h after it ended · CI passed · PR #12". */
export function describeOutcome(o: Outcome, endedAt: number): string {
  const parts: string[] = []
  if (o.note) parts.push(o.note)
  else if (o.merged) parts.push(o.mergedAt ? `merged ${ago(Math.max(0, o.mergedAt - endedAt))} after it ended` : 'merged')
  else parts.push('not merged yet')
  if (o.reverted) parts.push('then reverted')
  if (o.ci && o.ci !== 'none') parts.push(`CI ${o.ci}`)
  if (o.pr) parts.push(`PR #${o.pr.number}${o.pr.state === 'open' ? ' open' : ''}`)
  return parts.join(' · ')
}

/** The commits later revert messages name ("This reverts commit <sha>"): register.tsx checks which are merges that brought a branch in. */
export function revertedShas(messages: readonly string[]): string[] {
  return [...new Set(messages.flatMap(m => [...m.matchAll(/This reverts commit ([0-9a-f]{7,40})/g)].map(x => x[1]!)))]
}
