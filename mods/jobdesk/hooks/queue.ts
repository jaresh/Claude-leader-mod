// The job queue's rules, pure: how many jobs each runner runs at once, and
// whether a queued job may start. jobdesk starts queued jobs by itself, so the
// leader plans once (several jobs, with dependencies) instead of a turn per job.

import type { Job, Runner, Slots } from '../types'

/** Parallel jobs per runner unless `parallel` in ~/.claude/jobdesk/config.json says otherwise. */
export const DEFAULT_SLOTS: Slots = { claude: 3, copilot: 2 }

export function parseSlots(raw: unknown): Partial<Slots> | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const r = raw as Record<string, unknown>
  const n = (v: unknown) => (typeof v === 'number' && v >= 1 ? Math.floor(v) : undefined)
  return { claude: n(r.claude), copilot: n(r.copilot) }
}

export const slotsFor = (runner: Runner, slots?: Partial<Slots>) => slots?.[runner] ?? DEFAULT_SLOTS[runner]

/** Jobs a runner is working on now: running ones (a job waiting on the owner holds no slot). A retro doesn't count. */
export function busy(runner: Runner, all: readonly Job[]): number {
  return all.filter(j => j.status === 'running' && j.kind !== 'retro' && (j.runner ?? 'claude') === runner).length
}

export type Readiness =
  | { ready: true }
  | { ready: false; waitsFor: number[] }
  | { ready: false; broken: { id: number; status: string }[] }

/** Whether a queued job's dependencies are done: some still open, or one that ended without finishing. */
export function readiness(job: Job, all: readonly Job[]): Readiness {
  const deps = (job.after ?? []).map(id => all.find(j => j.id === id)).filter((j): j is Job => j !== undefined)
  const broken = deps.filter(d => d.status === 'failed' || d.status === 'cancelled').map(d => ({ id: d.id, status: d.status }))
  if (broken.length) return { ready: false, broken }
  const waitsFor = deps.filter(d => d.status !== 'done').map(d => d.id)
  return waitsFor.length ? { ready: false, waitsFor } : { ready: true }
}
