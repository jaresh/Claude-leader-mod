// Playbooks: procedures that settled across jobs but still need judgement,
// kept with a project (or the leader) and offered to workers on jobs they fit.
// A playbook is advice: a worker follows it, adapts it, or says why the task
// needs something else. One that keeps working lets its jobs run a model tier
// down; a failure or a send-back puts it back up and in front of the next retro.
// Pure: register.tsx keeps the stats and hands them here.

import type { Job, Outcome, Playbook, PlaybookStats } from '../types'

/** Successes in a row after which a playbook's Claude phases run one model tier down. */
export const PROVEN = 3
/** At most this many playbooks per project (and for the leader): a new one past it pushes out the oldest. */
export const PLAYBOOK_MAX = 8

const NAME = /^[a-z][a-z0-9-]{1,40}$/

/** A playbook from a retro's JSON, checked: a name, 1 to 10 steps, everything cut to size; undefined when unusable. */
export function parsePlaybook(raw: unknown): Playbook | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const r = raw as Record<string, unknown>
  const name = String(r.name ?? '').trim()
  if (!NAME.test(name) || !Array.isArray(r.steps)) return undefined
  const line = (v: unknown, n: number) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n)
  const steps = r.steps.map(s => line(s, 300)).filter(Boolean)
  if (steps.length === 0 || steps.length > 10) return undefined
  return { name, about: line(r.about, 200), when: line(r.when, 200), steps }
}

/** The playbooks after a change: `pb` added or replaced by name, or dropped; the oldest go past `max`. */
export function withPlaybook(list: readonly Playbook[] | undefined, name: string, pb: Playbook | undefined, max = PLAYBOOK_MAX): Playbook[] {
  const rest = (list ?? []).filter(p => p.name !== name)
  return (pb ? [...rest, pb] : rest).slice(-max)
}

/** The stats key: a playbook's name within its project, or the leader's own. */
export function statsKey(project: string | undefined, name: string): string {
  return `${project ?? ''}/${name}`
}

/** Whether a playbook has earned a cheaper model: PROVEN successes in a row. */
export function proven(s: PlaybookStats | undefined): boolean {
  return (s?.streak ?? 0) >= PROVEN
}

/** Stats after one verdict. A failure ends the streak. */
export function counted(s: PlaybookStats | undefined, verdict: 'worked' | 'failed'): PlaybookStats {
  const base = s ?? { worked: 0, failed: 0, streak: 0 }
  return verdict === 'worked' ? { ...base, worked: base.worked + 1, streak: base.streak + 1 } : { ...base, failed: base.failed + 1, streak: 0 }
}

/** Whether the owner sent any gate of the job back. */
export function sentBack(job: Job): boolean {
  return (job.answers ?? []).some(a => a.decision === 'changes')
}

/**
 * A playbook job's verdict when it ends: failed if it did not finish or was
 * sent back; worked if it finished and changed no branch; undefined while a
 * branch waits for its outcome (see outcomeVerdict).
 */
export function endVerdict(job: Job): 'worked' | 'failed' | undefined {
  if (!job.playbook) return undefined
  // Sent back is a failure, cancelled or not. Cancelled before that says nothing about the recipe (day 7: the
  // leader cancelled a triage it took for a duplicate, and the playbook lost its streak): neither.
  if (sentBack(job)) return 'failed'
  if (job.status === 'cancelled') return undefined
  if (job.status !== 'done') return 'failed'
  return job.worktree ? undefined : 'worked'
}

/**
 * A playbook job's verdict once its branch's outcome is final: worked if
 * merged and not reverted, failed if reverted. Unmerged says nothing: the
 * owner may have taken the work another way. A job sent back was counted at its end.
 */
export function outcomeVerdict(job: Job, outcome: Outcome): 'worked' | 'failed' | undefined {
  if (!job.playbook || !outcome.final || job.status !== 'done' || sentBack(job)) return undefined
  if (outcome.reverted) return 'failed'
  return outcome.merged ? 'worked' : undefined
}

/** What a worker reads of the playbook it was offered: advice, with its judgement first. */
export function playbookSection(pb: Playbook, s: PlaybookStats | undefined): string {
  const record = s && s.worked + s.failed > 0 ? ` It worked ${s.worked} of ${s.worked + s.failed} times here.` : ''
  return `Playbook "${pb.name}": ${pb.about || 'a recipe that worked on this project before'}.${record}
It is offered, not imposed: follow it, adapt it, or skip it and say in your report why this task needs something else.
${pb.when ? `Fits: ${pb.when}\n` : ''}${pb.steps.map((s, i) => `${i + 1}. ${s}`).join('\n')}`
}

/** One line per playbook, for the leader: name, when it fits, its record. */
export function playbookLine(pb: Playbook, s: PlaybookStats | undefined, project?: string): string {
  const record = s && s.worked + s.failed > 0 ? `, worked ${s.worked}/${s.worked + s.failed}${proven(s) ? ', runs a tier down' : ''}` : ''
  return `${pb.name}${project ? ` (${project})` : ''}: ${pb.when || pb.about}${record}`
}
