// Routines: a check jobdesk runs by itself each day on a project, with no leader turn. The owner keeps
// them in the project's workflows.json, next to its playbooks. A green check is a line in the log; a red
// one starts a debug job (read-only) whose findings wait for the owner.

import type { Routine } from '../types'

const TIME = /^([01]?\d|2[0-3]):([0-5]\d)$/
const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/

/** The routines a workflows file lists, the well-formed ones only: a name, a time ("08:30") and a task. */
export function parseRoutines(raw: unknown): Routine[] {
  if (!Array.isArray(raw)) return []
  const out: Routine[] = []
  for (const r of raw) {
    if (!r || typeof r !== 'object') continue
    const o = r as Record<string, unknown>
    if (typeof o.name !== 'string' || !NAME.test(o.name) || out.some(x => x.name === o.name)) continue
    if (typeof o.at !== 'string' || !TIME.test(o.at) || typeof o.task !== 'string' || !o.task.trim()) continue
    const diff = (v: unknown) => (v === 'simple' || v === 'normal' || v === 'hard' ? v : undefined)
    const d = o.debug && typeof o.debug === 'object' ? (o.debug as Record<string, unknown>) : undefined
    out.push({
      name: o.name,
      at: o.at,
      task: o.task.trim(),
      ...(typeof o.playbook === 'string' && o.playbook ? { playbook: o.playbook } : {}),
      ...(diff(o.difficulty) ? { difficulty: diff(o.difficulty) } : {}),
      ...(o.debug === false
        ? { debug: false as const }
        : d
          ? { debug: { ...(typeof d.playbook === 'string' && d.playbook ? { playbook: d.playbook } : {}), ...(diff(d.difficulty) ? { difficulty: diff(d.difficulty) } : {}) } }
          : {}),
    })
  }
  return out
}

/** Whether a routine is due: its time has passed today (local), and it has not run today. */
export function routineDue(r: Routine, now: Date, ranToday: boolean): boolean {
  if (ranToday) return false
  const [h, m] = r.at.split(':').map(Number)
  return now.getHours() * 60 + now.getMinutes() >= h! * 60 + m!
}

/** What a routine's check worker is told, after the routine's own task: how to report, so jobdesk can read it. */
export const STATUS_RULE = `This is a routine check jobdesk runs by itself each day. Run it, change nothing, and report. The first line of your <job-done> is the status, exactly one of:
STATUS: green: <one line: what you checked and that it is fine>
STATUS: red: <what is wrong, with the evidence: the failing command, test or line>
A check you could not run at all ends with <job-failed>why</job-failed>. Don't debug a red check yourself: jobdesk starts a debug job with your report.`

/** green, red, or unknown (no status line): from a check's result. Unknown is treated as red: someone looks. */
export function checkStatus(result: string): 'green' | 'red' | 'unknown' {
  const m = /^\s*STATUS:\s*(green|red)\b/im.exec(result)
  return m ? (m[1]!.toLowerCase() as 'green' | 'red') : 'unknown'
}

/** The debug job's task: find why the routine went red, from its report; change nothing; propose the fix. */
export function debugTask(r: Routine, report: string, checkJob: number): string {
  return `The daily routine "${r.name}" (job #${checkJob}) reported a problem. Its check:
${r.task}

Its report:
${report.trim().slice(0, 3000)}

Find the cause: the commit, file and line, and whether it is code, data or a test. Change nothing. End with your findings and the smallest fix, for the owner to decide.`
}
