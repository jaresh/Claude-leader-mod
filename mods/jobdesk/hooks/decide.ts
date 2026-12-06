// The pure parts of decisions and retros: options a worker offers at a gate,
// the record a finished job leaves in the retro queue, a retro's proposals
// and how accepted ones change the workflows file.

import type { Ask, AskType, AutoGate, GateStat, Job, Kind, Option, Phase, Proposal, RetroRecord, RetroSchedule, Workflows } from '../types'
import { parsePlaybook, withPlaybook } from './playbooks'
import { toolOf, toolSummary } from './toolbox'

/** The phases one run covers: from `from` up to and including the first gate. */
export function segment(phases: Phase[], from: number): Phase[] {
  const out: Phase[] = []
  for (let i = from; i < phases.length; i++) {
    const phase = phases[i]!
    out.push(phase)
    if (phase.gate) break
  }
  return out
}

/** The index of the phase after the current run's gate. */
export function afterGate(phases: Phase[], from: number): number {
  return from + segment(phases, from).length
}

const OPTION = /<option\b([^>]*)>([\s\S]*?)<\/option>/g

/** A `<job-input>` body: its text, and the `<option>` lines in it. */
export function parseAsk(body: string): { text: string; options: Option[] } {
  const options: Option[] = []
  for (const m of body.matchAll(OPTION)) {
    const attrs = m[1]!
    const [label = '', ...rest] = (m[2] ?? '').trim().split(/\s+(?:—|--|–)\s+/)
    if (!label.trim()) continue
    const option: Option = { label: label.trim() }
    if (rest.length) option.detail = rest.join(' — ').trim()
    if (/\brecommended\b/.test(attrs)) option.recommended = true
    if (/\bapprove\b/.test(attrs)) option.approve = true
    options.push(option)
  }
  return { text: body.replace(OPTION, '').replace(/\n{3,}/g, '\n\n').trim(), options: options.slice(0, 6) }
}

/**
 * The options the owner sees for an ask: the worker's, with an "Approve"
 * first at a gate that offers none, and exactly one marked recommended
 * when any is.
 */
export function choices(ask: Ask): Option[] {
  const opts = [...(ask.options ?? [])]
  if (ask.type !== 'question' && !opts.some(o => o.approve)) {
    const approve: Option = { label: ask.type === 'plan-approval' ? 'Approve the plan' : 'Approve', detail: 'go on to the next phases', approve: true }
    if (!opts.some(o => o.recommended)) approve.recommended = true
    opts.unshift(approve)
  }
  let seen = false
  return opts.map(o => {
    if (!o.recommended) return o
    if (seen) return { ...o, recommended: undefined }
    seen = true
    return o
  })
}

/** `2`, `2: note` or `2. note`: option 2, with a note. Anything else is the owner's own answer. */
export function pickOf(value: string, count: number): { option?: number; text: string } {
  const m = /^\s*(\d+)\s*(?:[:.)\-]\s*([\s\S]*))?$/.exec(value)
  const n = m ? Number(m[1]) : NaN
  if (m && n >= 1 && n <= count) return { option: n, text: (m[2] ?? '').trim() }
  return { text: value.trim() }
}

/** What the retro learns from one finished job. */
export function recordOf(job: Job): RetroRecord {
  const hist = job.history ?? []
  let runMs = 0
  let waitMs = 0
  const rounds: Record<string, number> = {}
  hist.forEach((h, i) => {
    const ms = Math.max(0, (hist[i + 1]?.at ?? job.updatedAt) - h.at)
    if (h.status === 'running') runMs += ms
    if (h.status === 'needs-input') {
      waitMs += ms
      const gate = segment(job.phases, h.phase).at(-1)?.name ?? '?'
      rounds[gate] = (rounds[gate] ?? 0) + 1
    }
  })
  return {
    job: job.id,
    kind: job.kind,
    runner: job.runner ?? 'claude',
    model: job.model,
    title: job.title,
    task: job.task.slice(0, 400),
    outcome: job.status === 'done' ? 'done' : job.status === 'cancelled' ? 'cancelled' : 'failed',
    result: job.result?.slice(0, 400),
    phases: job.phases.map(p => p.name + (p.gate ? '⏸' : '')).join(' → '),
    runMs,
    waitMs,
    rounds,
    answers: job.answers ?? [],
    blocked: job.blocked ?? [],
    notes: job.notes ?? [],
    ...(job.learned?.length ? { learned: job.learned } : {}),
    ...(job.playbook ? { playbook: job.playbook } : {}),
    fallbacks: job.fallbacks ?? 0,
    ops: job.ops,
    toolsUsed: job.toolsUsed,
    cost: job.cost,
    ...(job.project ? { project: job.project } : {}),
    ...(job.outcome ? { branch: job.outcome } : {}),
    endedAt: job.updatedAt,
  }
}

const KIND_NAME = /^[a-z][a-z0-9-]{1,30}$/
const GATES = new Set(['plan-approval', 'review'])

function phasesOf(raw: unknown): Phase[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 10) return undefined
  const out: Phase[] = []
  for (const r of raw) {
    const p = r as Record<string, unknown>
    if (typeof p?.name !== 'string' || !p.name.trim() || p.name.length > 30) return undefined
    if (p.gate !== undefined && !GATES.has(String(p.gate))) return undefined
    const phase: Phase = { name: p.name.trim() }
    if (p.gate) phase.gate = p.gate as Phase['gate']
    if (p.readOnly === true) phase.readOnly = true
    if (typeof p.model === 'string' && /^[a-z0-9][a-z0-9.\-]{1,40}$/.test(p.model)) phase.model = p.model
    out.push(phase)
  }
  return out
}

/** A retro's `<retro-proposals>` JSON, each proposal checked; undefined when the block is missing. */
export function parseProposals(text: string): Proposal[] | undefined {
  const m = /<retro-proposals>([\s\S]*?)<\/retro-proposals>/.exec(text)
  if (!m) return undefined
  let raw: unknown
  try {
    raw = JSON.parse((m[1] ?? '').trim())
  } catch {
    return []
  }
  if (!Array.isArray(raw)) return []
  const out: Proposal[] = []
  raw.slice(0, 8).forEach((r, i) => {
    const p = r as Record<string, unknown>
    const type = p?.type
    if (type !== 'workflow' && type !== 'worker-guidance' && type !== 'leader-guidance' && type !== 'tool' && type !== 'auto-gate' && type !== 'knowledge' && type !== 'playbook') return
    const base: Proposal = {
      id: `p${i + 1}`,
      type,
      title: String(p.title ?? '').slice(0, 80) || type,
      why: String(p.why ?? '').slice(0, 400),
      evidence: Array.isArray(p.evidence) ? p.evidence.map(Number).filter(n => Number.isInteger(n)) : [],
      recommended: p.recommended === true,
    }
    if (type === 'playbook') {
      // A drop needs only the name; an addition or a fix, the whole recipe.
      const name = String(p.name ?? (p.playbook as Record<string, unknown> | undefined)?.name ?? '').trim()
      if (p.remove === true) {
        if (/^[a-z][a-z0-9-]{1,40}$/.test(name)) out.push({ ...base, playbook: { name, about: '', when: '', steps: [] }, remove: true })
        return
      }
      const playbook = parsePlaybook(p.playbook ?? p)
      if (playbook) out.push({ ...base, playbook })
      return
    }
    if (type === 'auto-gate') {
      const kind = String(p.kind ?? '')
      const phase = String(p.phase ?? '')
      if (!KIND_NAME.test(kind) || kind === 'retro' || !phase) return
      out.push({ ...base, kind, phase: phase.slice(0, 40) })
    } else if (type === 'tool') {
      const tool = toolOf(p.tool ?? p)
      if (!tool) return
      out.push({ ...base, tool, layer: p.layer === 'personal' || p.scope === 'personal' ? 'personal' : 'project' })
    } else if (type === 'workflow') {
      const phases = phasesOf(p.phases)
      const kind = String(p.kind ?? '')
      if (!phases || !KIND_NAME.test(kind) || kind === 'retro') return
      out.push({ ...base, kind, phases, ...(typeof p.about === 'string' ? { about: p.about.slice(0, 120) } : {}) })
    } else {
      // A knowledge fact is one line: a worker's note as the retro words it.
      const text = String(p.text ?? '').replace(/\s+/g, ' ').trim().slice(0, type === 'knowledge' ? 200 : 400)
      if (!text) return
      out.push({ ...base, text, ...(type === 'worker-guidance' ? { scope: String(p.scope ?? 'all') } : {}), ...(p.remove === true ? { remove: true } : {}) })
    }
  })
  return out
}

/**
 * How the owner answered each gate, by kind and phase, across finished jobs:
 * asked, approved with the recommended option and no note of their own, or
 * sent back. A gate always approved as recommended is a candidate auto-gate.
 */
export function gateStats(records: readonly RetroRecord[]): GateStat[] {
  const by = new Map<string, GateStat>()
  for (const r of records) {
    for (const a of r.answers) {
      if (a.auto) continue
      const key = `${r.kind}/${a.phase}`
      const s = by.get(key) ?? { kind: r.kind, phase: a.phase, asked: 0, asRecommended: 0, sentBack: 0, jobs: [] }
      s.asked++
      if (a.decision === 'approve' && a.recommended && !a.text) s.asRecommended++
      if (a.decision === 'changes') s.sentBack++
      if (!s.jobs.includes(r.job)) s.jobs.push(r.job)
      by.set(key, s)
    }
  }
  return [...by.values()].sort((a, b) => b.asked - a.asked)
}

/** A `retro` schedule from local/config.json, checked: whole numbers from 1 to 50, else unset. */
export function parseSchedule(raw: unknown): RetroSchedule | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const r = raw as Record<string, unknown>
  const n = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 50 ? v : undefined)
  const s: RetroSchedule = { ...(n(r.after) ? { after: n(r.after) } : {}), ...(n(r.atDigest) ? { atDigest: n(r.atDigest) } : {}) }
  return s.after || s.atDigest ? s : undefined
}

/**
 * The retros a schedule calls for now, the project with the most waiting
 * first: per project (or the leader's own jobs), the queued records no retro
 * covered yet, against `after`, or at digest time against `atDigest`.
 */
export function retrosDue(records: readonly RetroRecord[], covered: readonly number[], rule: RetroSchedule | undefined, atDigest: boolean): { project?: string; count: number }[] {
  const min = atDigest ? rule?.atDigest : rule?.after
  if (!min) return []
  const by = new Map<string, number>()
  for (const r of records) if (!covered.includes(r.job)) by.set(r.project ?? '', (by.get(r.project ?? '') ?? 0) + 1)
  return [...by]
    .filter(([, count]) => count >= min)
    .sort((a, b) => b[1] - a[1])
    .map(([project, count]) => ({ ...(project ? { project } : {}), count }))
}

/** The phase a job's worker is in now: the one it last reported, else the first of its run. */
export function phaseNow(job: Job): Phase | undefined {
  const run = segment(job.phases, job.phase)
  return run.find(p => p.name === job.phaseNow) ?? run[0]
}

/** One model tier down, to spend less near a limit: opus → sonnet → haiku. */
export function tierDown(model: string): string {
  if (/opus/i.test(model)) return 'sonnet'
  if (/sonnet/i.test(model)) return 'haiku'
  return model
}

/** The auto-gate rule that answers this job's gate now, if any. */
export function autoGateFor(job: Job, rules: readonly AutoGate[] | undefined): AutoGate | undefined {
  if (job.kind === 'retro' || !job.ask || job.ask.type === 'question') return undefined
  const phase = segment(job.phases, job.phase).at(-1)?.name
  return rules?.find(g => g.kind === job.kind && g.phase === phase)
}

/** The workflows file after the accepted proposals of retro job `job`. */
export function applyProposals(
  wf: Workflows,
  kinds: Record<string, Kind>,
  job: Job,
  at: number,
): { next: Workflows; applied: Proposal[]; rejected: Proposal[] } {
  const next: Workflows = JSON.parse(JSON.stringify(wf)) as Workflows
  const picks = job.picks ?? {}
  const all = job.proposals ?? []
  const applied = all.filter(p => picks[p.id] ?? p.recommended)
  const rejected = all.filter(p => !applied.includes(p))
  for (const p of applied) {
    if (p.type === 'tool') continue // a tool goes to its layer's tools.json: see register.tsx
    if (p.type === 'knowledge') continue // a fact goes into the project's knowledge.md: see register.tsx
    if (p.type === 'playbook') {
      const name = p.playbook!.name
      next.playbooks = withPlaybook(next.playbooks, name, p.remove ? undefined : { ...p.playbook!, retro: job.id, at })
      continue
    }
    // parseProposals checked each proposal's fields, so they are there.
    if (p.type === 'auto-gate') {
      const rule: AutoGate = { kind: p.kind!, phase: p.phase!, why: p.why, retro: job.id, at }
      next.autoGates = [...(next.autoGates ?? []).filter(g => !(g.kind === p.kind && g.phase === p.phase)), rule]
      continue
    }
    if (p.type === 'workflow') {
      next.kinds = { ...next.kinds, [p.kind!]: { about: p.about ?? kinds[p.kind!]?.about ?? p.title, phases: p.phases! } }
    } else if (p.type === 'worker-guidance') {
      // A rule is added, or dropped when it no longer helps.
      const worker = { ...next.guidance?.worker }
      const rules = worker[p.scope!] ?? []
      worker[p.scope!] = p.remove ? rules.filter(r => r !== p.text) : [...rules, p.text!]
      next.guidance = { ...next.guidance, worker }
    } else {
      const rules = next.guidance?.leader ?? []
      next.guidance = { ...next.guidance, leader: p.remove ? rules.filter(r => r !== p.text) : [...rules, p.text!] }
    }
  }
  next.retros = [
    ...(next.retros ?? []),
    {
      at,
      job: job.id,
      jobs: job.retroOf ?? [],
      applied: applied.map(p => ({ id: p.id, type: p.type, title: p.title, why: p.why })),
      rejected: rejected.map(p => ({ id: p.id, title: p.title })),
    },
  ]
  return { next, applied, rejected }
}

/** One line on what a proposal changes. */
export function proposalLine(p: Proposal): string {
  if (p.type === 'tool') {
    const tool = p.tool!
    return `${tool.type} tool ${tool.name}(${tool.params.map(x => x.name).join(', ')}) · ${p.layer} · ${tool.access}: ${toolSummary(tool).slice(0, 140)}`
  }
  if (p.type === 'workflow') return `${p.kind}: ${p.phases!.map(ph => ph.name + (ph.gate ? '⏸' : '') + (ph.readOnly ? '(ro)' : '') + (ph.model ? `[${ph.model}]` : '')).join(' → ')}`
  if (p.type === 'auto-gate') return `auto-approve ${p.kind} at ${p.phase} with the worker's recommended option`
  if (p.type === 'knowledge') return `${p.remove ? 'drop from knowledge' : 'knowledge'}: ${p.text}`
  if (p.type === 'playbook') return p.remove ? `drop playbook ${p.playbook!.name}` : `playbook ${p.playbook!.name} (${p.playbook!.steps.length} steps): ${p.playbook!.when || p.playbook!.about}`
  if (p.type === 'worker-guidance') return `${p.remove ? 'drop for ' : ''}workers (${p.scope}): ${p.text}`
  return `${p.remove ? 'drop for the ' : ''}leader: ${p.text}`
}

/** A job's phases in one line: ✓ done, ◐ running, ⏸ waiting, ○ to come. */
export function chain(job: Job): string {
  const end = afterGate(job.phases, job.phase)
  return job.phases
    .map((p, i) => {
      if (job.status === 'done' || i < job.phase) return `${p.name} ✓`
      if (i >= end) return `${p.name} ○`
      if (job.status === 'needs-input' && i === end - 1) return `${p.name} ⏸`
      if (job.status === 'running') return `${p.name} ◐`
      if (job.status === 'needs-input') return `${p.name} ✓`
      // Waiting for a slot is not a failure: only a job that failed or was cancelled marks its phase ✗.
      if (job.status !== 'failed' && job.status !== 'cancelled') return `${p.name} ○`
      return i === job.phase ? `${p.name} ✗` : `${p.name} ○`
    })
    .join(' → ')
}

/**
 * The facts a worker reports about its project in `<knowledge-note>` blocks:
 * one per line, a leading "- " optional. At most three, each cut to size, no repeats.
 */
export function parseLearned(text: string): string[] {
  const out: string[] = []
  for (const m of text.matchAll(/<knowledge-note>([\s\S]*?)<\/knowledge-note>/g)) {
    for (const line of (m[1] ?? '').split('\n')) {
      const fact = line.replace(/^\s*-\s*/, '').replace(/\s+/g, ' ').trim().slice(0, 200)
      if (fact && !out.includes(fact)) out.push(fact)
    }
  }
  return out.slice(0, 3)
}

/** What a worker's final text asks or says: a <job-input> gate or question, or <job-done>, and any facts it learned. */
export function parseReport(text: string): { ask?: { type: AskType; text: string; options: Option[] }; done?: string; failed?: string; learned: string[] } {
  const learned = parseLearned(text)
  // The worker stopped short of the job's task: it fails, whatever it asked.
  const failed = /<job-failed>([\s\S]*?)<\/job-failed>/.exec(text)
  if (failed) return { failed: (failed[1] ?? '').trim(), learned }
  const input = /<job-input(?:\s+type="([a-z-]+)")?\s*>([\s\S]*?)<\/job-input>/.exec(text)
  if (input) {
    const type = (['plan-approval', 'review', 'question'] as const).find(t => t === input[1]) ?? 'question'
    const asked = parseAsk(input[2] ?? '')
    // At a gate, an option the worker labelled "Approve…" approves, marked or not: Copilot's "Approve JSON work only" sent the plan back.
    if (type !== 'question' && asked.options) asked.options = asked.options.map(o => (/^approve\b/i.test(o.label) && !o.approve ? { ...o, approve: true } : o))
    return { ask: { type, ...asked }, learned }
  }
  const done = /<job-done>([\s\S]*?)<\/job-done>/.exec(text)
  if (done) return { done: (done[1] ?? '').trim(), learned }
  return { learned }
}

/** The last `max` characters of a text, cut at a line start so it never opens mid-word; '…' marks the cut. */
export function tailLines(text: string, max: number): string {
  if (text.length <= max) return text
  const tail = text.slice(-max)
  const at = tail.indexOf('\n')
  return `…\n${at >= 0 && at < tail.length - 1 ? tail.slice(at + 1) : tail}`
}
