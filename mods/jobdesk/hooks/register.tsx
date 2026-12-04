import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Ask, AskType, Job, KindName, LogEntry, Phase } from '../types'
import { COPILOT_PROTOCOL, copilotArgv, phaseLine, sessionOf } from './copilot'

// jobdesk: the leader session hands typed jobs to worker subagents. Each kind
// has a workflow of phases; a phase with a gate stops the job until the owner
// answers it (plan approval, review) in the Jobs pane or through the leader.

const PANE = 'jobdesk'
const WORKER = 'jobdesk:worker'
const T = (name: string) => `mcp__jobdesk__${name}`
// The mod's own tools are typed only once it has loaded: match them by exact name, read their input loosely.
const own = (name: string) => ({ tool: T(name) as unknown as RegExp })
const args = (e: unknown) => e as Record<string, unknown>

// Change the tag when Job's fields change: it declines what an older version stored.
const jobs = atom({ plugin: 'jobdesk', key: 'jobs' } as const, [] as Job[], { shape: 'jobs-2' })
const log = atom({ plugin: 'jobdesk', key: 'log' } as const, [] as LogEntry[])

async function addLog($: EngineInterface, kind: LogEntry['kind'], text: string, job?: number): Promise<void> {
  const at = await $.clock.now()
  await update($, log, list => [...list, { at, kind, text, job }].slice(-60))
}

export const KINDS: Record<KindName, { about: string; phases: Phase[] }> = {
  implementation: {
    about: 'change code in the repo, verify it, and have it reviewed',
    phases: [
      { name: 'Plan', gate: 'plan-approval', readOnly: true },
      { name: 'Implement' },
      { name: 'Verify' },
      { name: 'Review', gate: 'review' },
      { name: 'Complete' },
    ],
  },
  investigation: {
    about: 'find a cause or answer a question without changing anything',
    phases: [
      { name: 'Plan', gate: 'plan-approval', readOnly: true },
      { name: 'Reproduce', readOnly: true },
      { name: 'Analyse', readOnly: true },
      { name: 'Findings', gate: 'review', readOnly: true },
      { name: 'Conclusion', readOnly: true },
    ],
  },
  'review-followup': {
    about: 'fix the findings of a code review and draft the reply',
    phases: [
      { name: 'Intake', gate: 'plan-approval', readOnly: true },
      { name: 'Fix' },
      { name: 'Verify' },
      { name: 'Reply', gate: 'review' },
      { name: 'Done' },
    ],
  },
}
const KIND_NAMES = Object.keys(KINDS) as KindName[]

const WRITE_TOOLS = new Set(['Edit', 'Write', 'NotebookEdit'])
// Anything that reaches outside the machine waits for the owner.
const OUTWARD = /\bgit\s+push\b|\bgh\s+(pr|issue|release|api)\b|\bcurl\b.*\s-X\s*(POST|PUT|PATCH|DELETE)/

/** The phases one run covers: from `from` up to and including the first gate. */
export function segment(kind: KindName, from: number): Phase[] {
  const phases = KINDS[kind].phases
  const out: Phase[] = []
  for (let i = from; i < phases.length; i++) {
    const phase = phases[i]!
    out.push(phase)
    if (phase.gate) break
  }
  return out
}

/** The index of the phase after the current run's gate. */
export function afterGate(kind: KindName, from: number): number {
  return from + segment(kind, from).length
}

export function chain(job: Job): string {
  const phases = KINDS[job.kind].phases
  const end = afterGate(job.kind, job.phase)
  return phases
    .map((p, i) => {
      if (job.status === 'done' || i < job.phase) return `${p.name} ✓`
      if (i >= end) return `${p.name} ○`
      if (job.status === 'needs-input' && i === end - 1) return `${p.name} ⏸`
      if (job.status === 'running') return `${p.name} ◐`
      if (job.status === 'needs-input') return `${p.name} ✓`
      return i === job.phase ? `${p.name} ✗` : `${p.name} ○`
    })
    .join(' → ')
}

export function parseReport(text: string): { ask?: { type: AskType; text: string }; done?: string } {
  const input = /<job-input(?:\s+type="([a-z-]+)")?\s*>([\s\S]*?)<\/job-input>/.exec(text)
  if (input) {
    const type = (['plan-approval', 'review', 'question'] as const).find(t => t === input[1]) ?? 'question'
    return { ask: { type, text: (input[2] ?? '').trim() } }
  }
  const done = /<job-done>([\s\S]*?)<\/job-done>/.exec(text)
  if (done) return { done: (done[1] ?? '').trim() }
  return {}
}

const WORKER_PROMPT = `You are a worker of the jobdesk system. A lead session gives you one job; the owner of the project answers its gates.

Rules:
- Work only on the phases you are told to run now, in order, then stop.
- At each phase start call ${T('job_progress')} with the job number, the phase name and a one-line note. Call it again for notable progress.
- A run that ends at a gate phase ends with exactly one block, as the last thing in your final message:
  <job-input type="plan-approval|review">what the owner must decide, short: the plan or the summary of what to review</job-input>
- If you are blocked on something only the owner knows, end with <job-input type="question">your question</job-input>.
- When the last phase of the job is finished, end with <job-done>a short summary of the outcome</job-done>.
- Never push, open PRs, comment on GitHub or contact any outside service. Those need the owner.
- In read-only phases you may read, search and run read-only commands, but not edit files.`

function describeRun(job: Job): string {
  const run = segment(job.kind, job.phase)
  const all = KINDS[job.kind].phases.map(p => (p.gate ? `${p.name} ⏸(${p.gate})` : p.name)).join(' → ')
  const last = run[run.length - 1]!
  const ending = last.gate
    ? `End this run with <job-input type="${last.gate}">…</job-input> after the ${last.name} phase.`
    : 'These are the last phases: end with <job-done>…</job-done>.'
  return `Workflow of a ${job.kind} job: ${all}
Run now: ${run.map(p => p.name + (p.readOnly ? ' (read-only)' : '')).join(' → ')}.
${ending}`
}

function firstPrompt(job: Job): string {
  return `Job #${job.id} (${job.kind}): ${job.title}

Task:
${job.task}

${describeRun(job)}`
}

type $ = EngineInterface

async function patch($: $, id: number, fn: (job: Job) => Job): Promise<Job | undefined> {
  const now = await $.clock.now()
  let changed: Job | undefined
  let before: Job | undefined
  await update($, jobs, list =>
    list.map(j => {
      if (j.id !== id) return j
      before = j
      const next = fn(j)
      const moved = next.status !== j.status || next.phase !== j.phase
      const history = moved ? [...(j.history ?? []), { at: now, status: next.status, phase: next.phase }] : j.history
      return (changed = { ...next, history, updatedAt: now })
    }),
  )
  if (changed && before && (changed.status !== before.status || changed.phase !== before.phase)) {
    const j = changed
    const phaseName = KINDS[j.kind].phases[Math.min(j.phase, KINDS[j.kind].phases.length - 1)]!.name
    if (j.status === 'running') await addLog($, 'phase', `${j.kind} → ${segment(j.kind, j.phase).map(p => p.name).join(' → ')}`, j.id)
    else if (j.status === 'needs-input') await addLog($, 'gate', `⏸ ${j.ask?.type ?? 'input'} at ${segment(j.kind, j.phase).at(-1)?.name ?? phaseName}`, j.id)
    else if (j.status === 'done') await addLog($, 'done', `✓ done: ${(j.result ?? '').slice(0, 80)}`, j.id)
    else await addLog($, 'fail', `${j.status}: ${(j.result ?? '').slice(0, 80)}`, j.id)
  }
  await refreshStatus($)
  return changed
}

async function refreshStatus($: $): Promise<void> {
  const list = await read($, jobs)
  const count = (s: Job['status']) => list.filter(j => j.status === s).length
  const waiting = count('needs-input')
  const parts = [`${count("running")} running`, `${waiting} need${waiting === 1 ? "s" : ""} you`, `${count("done")} done`]
  $.ui.status(list.length === 0 ? undefined : `jobs: ${parts.join(' · ')}`)
  $.ui.invalidate('ui.render')
}

let runs = 0

// Copilot settings from the plugin's options (userConfig), set at register.
const COPILOT = { command: 'copilot', model: 'claude-sonnet-4.5' }
// Copilot children running now, by job: stopping one kills the process.
const live = new Map<number, () => void>()

/**
 * Starts the next run of a job: a fork of its last worker when one is given
 * (it keeps the worker's conversation), else, or when the fork is refused, a
 * fresh worker with `handoff` as its context. `next` is the job as the run sees it.
 */
async function spawnRun($: $, next: Job, prompt: string, forkOf?: string, handoff = ''): Promise<string> {
  if (next.runner === 'copilot') return runCopilot($, next, prompt, handoff)
  // A description unique to this run, so the worker can also be found in the agent list.
  const description = `job #${next.id} ${next.kind} run ${++runs}`
  let spawned = forkOf
    ? await $.agent.spawn({ prompt, description, subagentType: 'fork', parentAgentId: forkOf })
    : await $.agent.spawn({ prompt: firstPrompt(next) + handoff, description, subagentType: WORKER })
  if (forkOf && spawned.deny !== undefined) {
    spawned = await $.agent.spawn({
      prompt: `${firstPrompt(next)}\n\nEarlier runs of this job, in short:${handoff}\n\n${prompt}`,
      description,
      subagentType: WORKER,
    })
  }
  if (spawned.deny !== undefined) {
    await patch($, next.id, j => ({ ...j, status: 'failed', result: `could not start a worker: ${spawned.deny}` }))
    return `Job #${next.id} could not start: ${spawned.deny}`
  }
  const agentId =
    spawned.agentId ?? (await $.agent.list()).filter(a => a.description === description).at(-1)?.id
  await patch($, next.id, j => ({ ...j, phase: next.phase, status: 'running', agentId, ask: undefined }))
  return `Job #${next.id} (${next.kind}) started: ${chain({ ...next, status: 'running' })}`
}

/**
 * What a finished run said, from a subagent's report or a Copilot process's
 * output: a gate goes to the owner, a finished job to the leader.
 * Returns the text for the leader, or undefined when the owner decides next.
 */
async function finishRun($: $, job: Job, outcome: 'completed' | 'failed' | 'stopped', text: string): Promise<string | undefined> {
  const parsed = parseReport(text)
  const now = await $.clock.now()
  if (parsed.done !== undefined) {
    await patch($, job.id, j => ({ ...j, status: 'done', result: parsed.done, phase: KINDS[j.kind].phases.length }))
    $.ui.toast(`✓ job #${job.id} done: ${job.title}`)
    return `jobdesk: job #${job.id} (${job.kind}${job.runner === 'copilot' ? ', Copilot' : ''}) "${job.title}" is done.\n${parsed.done}`
  }
  if (outcome !== 'completed' && !parsed.ask) {
    await patch($, job.id, j => ({ ...j, status: 'failed', result: `worker ${outcome}: ${text.trim().slice(-200)}` }))
    return `jobdesk: job #${job.id} (${job.kind}) ${outcome}.\n${text.trim().slice(-1500)}`
  }
  // A gate, a question, or a report with no marker: the owner decides.
  const ask: Ask = parsed.ask ? { ...parsed.ask, at: now } : { type: 'question', text: text.trim().slice(-1500), at: now }
  await patch($, job.id, j => ({ ...j, status: 'needs-input', ask }))
  $.ui.toast(`⏸ job #${job.id} needs you: ${ask.type}`)
  void $.ui.notify(`Job #${job.id} (${job.kind}) waits for your ${ask.type}`, { title: 'jobdesk' })
  return undefined
}

/**
 * Runs one segment of a job through Copilot CLI as a child process: progress
 * from its JOB-PHASE lines, the gate or result from its final output. The
 * mod's tool hooks never see Copilot's own tool calls, so read-only phases
 * and outward actions are held by Copilot's permission flags instead.
 */
async function runCopilot($: $, next: Job, prompt: string, handoff: string): Promise<string> {
  const resume = next.session
  const text = resume
    ? prompt
    : `${COPILOT_PROTOCOL}\n\n${firstPrompt(next)}${handoff ? `\n\nEarlier runs of this job, in short:${handoff}\n\n${prompt}` : ''}`
  const model = next.model ?? COPILOT.model
  const argv = copilotArgv({ command: COPILOT.command, model, prompt: text, resume, readOnly: segment(next.kind, next.phase).every(p => p.readOnly) })
  await patch($, next.id, j => ({ ...j, phase: next.phase, status: 'running', model, agentId: undefined, ask: undefined, note: `starting ${argv[0]}…` }))
  const stream = $.process.spawn({ argv, cwd: await $.session.cwd() })
  let isStopped = false
  live.set(next.id, () => {
    isStopped = true
    void stream.return(undefined as never)
  })
  void (async () => {
    let out = ''
    let err = ''
    let pending = ''
    let code: number | null = null
    try {
      for await (const chunk of stream) {
        if (chunk.stream === 'stderr') {
          err = (err + chunk.text).slice(-4000)
          continue
        }
        out += chunk.text
        pending += chunk.text
        let nl: number
        while ((nl = pending.indexOf('\n')) >= 0) {
          const line = pending.slice(0, nl)
          pending = pending.slice(nl + 1)
          const seen = phaseLine(line)
          if (seen) {
            const note = [seen.phase, seen.note].filter(Boolean).join(': ')
            await patch($, next.id, j => ({ ...j, note }))
            await addLog($, 'note', note.slice(0, 90), next.id)
          }
        }
      }
      code = (await stream.result).code
    } catch (error) {
      err += `\n${String(error)}`
      code = -1
    }
    live.delete(next.id)
    if (isStopped) return
    const session = sessionOf(out + err)
    if (session) await patch($, next.id, j => ({ ...j, session }))
    const job = (await read($, jobs)).find(j => j.id === next.id)
    if (!job || job.status === 'cancelled') return
    const said = await finishRun($, job, code === 0 ? 'completed' : 'failed', code === 0 ? out : `${out}\n${err}`.trim() || `exit ${code}`)
    if (said) await $.prompt.submit({ text: said })
  })()
  return `Job #${next.id} (${next.kind}) started on Copilot (${model}): ${chain({ ...next, status: 'running' })}`
}

export async function startJob($: $, kind: KindName, title: string, task: string, runner: Job['runner'] = 'claude', model?: string): Promise<string> {
  if (!KINDS[kind]) return `Unknown kind "${kind}". Kinds: ${KIND_NAMES.join(', ')}.`
  const now = await $.clock.now()
  let job: Job | undefined
  await update($, jobs, list => {
    const id = list.reduce((max, j) => Math.max(max, j.id), 0) + 1
    job = { id, kind, title, task, runner, model, phase: 0, status: 'running', startedAt: now, updatedAt: now, history: [{ at: now, status: 'running', phase: 0 }] }
    return [...list, job]
  })
  await addLog($, 'start', `started ${kind}${runner === 'copilot' ? ' on Copilot' : ''}: ${title}`, job!.id)
  void $.ui.open({ id: PANE, title: 'Jobs' })
  return spawnRun($, job!, '')
}

export type Decision = 'approve' | 'changes' | 'answer' | 'cancel'

/** The owner's answer to a job that waits: from the pane, or relayed by the leader. */
export async function answerJob($: $, id: number, decision: Decision, text = ''): Promise<string> {
  const job = (await read($, jobs)).find(j => j.id === id)
  if (!job) return `There is no job #${id}.`
  if (decision === 'cancel') {
    if (job.status === 'done' || job.status === 'cancelled') return `Job #${id} is already ${job.status}.`
    live.get(id)?.()
    live.delete(id)
    await patch($, id, j => ({ ...j, status: 'cancelled', ask: undefined }))
    $.ui.toast(`Job #${id} cancelled`)
    await addLog($, 'answer', 'cancelled by the owner', id)
    return `Job #${id} cancelled.`
  }
  if (job.status !== 'needs-input' || !job.ask || (!job.agentId && job.runner !== 'copilot')) return `Job #${id} is not waiting for input (it is ${job.status}).`
  const note = text.trim() ? `\nOwner's note: ${text.trim()}` : ''
  let next = job
  let prompt: string
  if (decision === 'approve') {
    next = { ...job, phase: afterGate(job.kind, job.phase) }
    prompt = `The owner approved (${job.ask.type}).${note}\n\n${describeRun(next)}`
  } else if (decision === 'changes') {
    prompt = `The owner asks for changes before approving (${job.ask.type}):\n${text.trim() || '(no details given)'}\n\nRework the current run and ask again.\n${describeRun(job)}`
  } else {
    prompt = `The owner answers your question:\n${text.trim()}\n\nContinue.\n${describeRun(job)}`
  }
  const handoff = `\n- ${job.ask.type} asked of the owner: ${job.ask.text}\n- The owner's decision: ${decision}${text.trim() ? `: ${text.trim()}` : ''}`
  await addLog($, 'answer', `owner: ${decision}${text.trim() ? ` · ${text.trim().slice(0, 60)}` : ''}`, id)
  const started = await spawnRun($, next, prompt, job.agentId, handoff)
  return `${decision === 'approve' ? 'Approved' : 'Sent'} for job #${id}. ${started}`
}

function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.round(s / 60)}m`
  return `${Math.round(s / 360) / 10}h`
}

const STATUS_MARK: Record<Job['status'], string> = {
  running: '◐ running',
  'needs-input': '⏸ needs you',
  done: '✓ done',
  failed: '✗ failed',
  cancelled: '– cancelled',
}

export const register: Register = (on, options) => {
  if (typeof options?.copilotCommand === 'string' && options.copilotCommand.trim()) COPILOT.command = options.copilotCommand
  if (typeof options?.copilotModel === 'string' && options.copilotModel.trim()) COPILOT.model = options.copilotModel
  on('session.start', async ($, e, next) => {
    await $.agent.register({
      name: 'worker',
      description: 'A jobdesk worker. Started by the jobdesk tools, not directly.',
      prompt: WORKER_PROMPT,
    })
    await $.tool.register({
      name: 'job_start',
      isDeferred: false,
      description: `Start a delegated job run by a worker in the background. Kinds: ${KIND_NAMES.map(k => `${k} (${KINDS[k].about}; ${KINDS[k].phases.map(p => p.name + (p.gate ? '⏸' : '')).join(' → ')})`).join('; ')}. ⏸ phases wait for the owner, who answers in the Jobs pane. Returns the job number.`,
      inputSchema: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: KIND_NAMES },
          title: { type: 'string', description: 'A few words' },
          task: { type: 'string', description: 'Everything the worker needs to know' },
          runner: { type: 'string', enum: ['claude', 'copilot'], description: 'claude (default): a subagent of this session. copilot: GitHub Copilot CLI as a separate process.' },
          model: { type: 'string', description: 'For copilot: the model to run on, e.g. claude-sonnet-4.5' },
        },
        required: ['kind', 'title', 'task'],
      },
    })
    await $.tool.register({
      name: 'job_status',
      isDeferred: false,
      description: 'List the delegated jobs: kind, phase chain, status, what each waits for, and results.',
    })
    await $.tool.register({
      name: 'job_answer',
      isDeferred: false,
      description:
        "Relay the owner's answer to a job that waits for input (plan approval, review, question), or cancel a job. Use ONLY with a decision the owner stated in this conversation; never approve on your own.",
      inputSchema: {
        type: 'object',
        properties: {
          job: { type: 'number' },
          decision: { type: 'string', enum: ['approve', 'changes', 'answer', 'cancel'] },
          text: { type: 'string', description: "The owner's requested changes, answer or note" },
        },
        required: ['job', 'decision'],
      },
    })
    await $.tool.register({
      name: 'job_progress',
      description: 'Workers only: report the phase you are in and a one-line note, shown live in the Jobs pane.',
      inputSchema: {
        type: 'object',
        properties: { job: { type: 'number' }, phase: { type: 'string' }, note: { type: 'string' } },
        required: ['job', 'phase'],
      },
    })
    await $.command.register({ name: 'jobs', description: 'Open the Jobs pane' })
    await $.command.register({
      name: 'job',
      description: `Start a job: /job [copilot] <${KIND_NAMES.join('|')}> <task>`,
    })
    void $.ui.open({ id: PANE, title: 'Jobs' })
    // Animate while anything runs or waits: spinners, the pulsing gate card, the growing lanes.
    $.clock.every(250, () => {
      void read($, jobs).then(list => {
        if (list.some(j => j.status === 'running' || j.status === 'needs-input')) $.ui.invalidate('ui.render')
      })
    })
    await refreshStatus($)
    return next(e)
  })

  // The worker type is the jobdesk tools' to start; the leader uses job_start.
  on('agent.offer', { agent: WORKER }, () => ({ isOffered: false }))

  on('command.run', { command: 'jobs' }, async $ => {
    await $.ui.open({ id: PANE, title: 'Jobs' })
    return { text: 'Jobs pane opened.' }
  })

  on('command.run', { command: 'job' }, async ($, e) => {
    const words = String(e.args ?? '').trim().split(/\s+/)
    const onCopilot = words[0] === 'copilot'
    if (onCopilot) words.shift()
    const [kind, ...rest] = words
    const task = rest.join(' ')
    if (!KIND_NAMES.includes(kind as KindName) || !task) {
      return { text: `Usage: /job [copilot] <${KIND_NAMES.join('|')}> <task>` }
    }
    return { text: await startJob($, kind as KindName, task.slice(0, 60), task, onCopilot ? 'copilot' : 'claude') }
  })

  on('tool.run', own('job_start'), async ($, e) => ({
    result: await startJob(
      $,
      args(e).kind as KindName,
      String(args(e).title),
      String(args(e).task),
      args(e).runner === 'copilot' ? 'copilot' : 'claude',
      typeof args(e).model === 'string' ? (args(e).model as string) : undefined,
    ),
  }))

  on('tool.run', own('job_answer'), async ($, e) => ({
    result: await answerJob($, Number(args(e).job), args(e).decision as Decision, String(args(e).text ?? '')),
  }))

  on('tool.run', own('job_status'), async $ => {
    const list = await read($, jobs)
    if (list.length === 0) return { result: 'No jobs yet.' }
    return {
      result: list
        .map(j =>
          [
            `#${j.id} ${j.kind} "${j.title}": ${j.status}${j.agentId ? ` (worker ${j.agentId})` : ""}`,
            `  ${chain(j)}`,
            j.ask ? `  waits for ${j.ask.type}: ${j.ask.text}` : '',
            j.note ? `  last note: ${j.note}` : '',
            j.result ? `  result: ${j.result}` : '',
          ]
            .filter(Boolean)
            .join('\n'),
        )
        .join('\n'),
    }
  })

  on('tool.run', own('job_progress'), async ($, e) => {
    const a = args(e)
    const id = Number(a.job)
    const phase = String(a.phase ?? '')
    const note = String(a.note ?? '')
    const job = await patch($, id, j => ({ ...j, note: [phase, note].filter(Boolean).join(': ') }))
    if (job) await addLog($, 'note', [phase, note].filter(Boolean).join(' · ').slice(0, 90), id)
    return { result: job ? 'Noted.' : `There is no job #${id}.` }
  })

  // Gates: read-only phases, cancelled jobs and outward actions, for workers only.
  on('tool.call', async ($, e, next) => {
    if (!e.agentId) return next(e)
    const job = (await read($, jobs)).find(j => j.agentId === e.agentId)
    if (!job) return next(e)
    if (job.status === 'cancelled') {
      return { deny: `jobdesk: job #${job.id} was cancelled by the owner. Stop now; reply with one line.` }
    }
    const run = segment(job.kind, job.phase)
    if (WRITE_TOOLS.has(e.tool) && run.every(p => p.readOnly)) {
      await addLog($, 'deny', `blocked ${e.tool}: read-only phase`, job.id)
      return {
        deny: `jobdesk: job #${job.id} is in read-only phases (${run.map(p => p.name).join(' → ')}). Files change only after the owner approves.`,
      }
    }
    if (e.tool === 'Bash' && typeof e.command === 'string' && OUTWARD.test(e.command)) {
      await addLog($, 'deny', `blocked: ${e.command.slice(0, 50)}`, job.id)
      return { deny: `jobdesk: "${e.command.slice(0, 60)}" reaches outside the machine. Ask the owner with a <job-input> block instead.` }
    }
    return next(e)
  })

  // A worker's report: a gate or question goes to the owner, a finished job to the leader.
  on('agent.report', async ($, e, next) => {
    const job = (await read($, jobs)).find(j => j.agentId === e.agentId)
    if (!job) return next(e)
    if (job.status === 'cancelled') return { consumed: `job #${job.id} was cancelled` }
    if (e.status !== 'completed') {
      return { text: (await finishRun($, job, e.status, e.text)) ?? `jobdesk: job #${job.id} waits for the owner` }
    }
    const said = await finishRun($, job, 'completed', e.text)
    if (said !== undefined) return { text: said }
    const ask = (await read($, jobs)).find(j => j.id === job.id)?.ask
    return { consumed: `job #${job.id} waits for the owner's ${ask?.type ?? 'input'}` }
  })

  // The inbox: one row above the prompt while anything waits.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const waiting = (await read($, jobs)).filter(j => j.status === 'needs-input')
    if (waiting.length === 0 || e.props.hasSurvey) return next(e)
    const { Box, Text } = $.ui.resolve(e)
    return (
      <Box>
        <Text color="warning">⏸ {waiting.length > 1 ? `${waiting.length} jobs need` : '1 job needs'} you: </Text>
        <Text>{waiting.map(j => `#${j.id} ${j.ask?.type}`).join(', ')}</Text>
        <Text dimColor> · answer in the Jobs pane, or tell me</Text>
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Input } = $.ui.resolve(e)
    const list = await read($, jobs)
    const entries = await read($, log)
    const now = await $.clock.now()
    const model = await $.session.model().catch(() => 'leader')
    const usage = await $.session.usage().catch(() => undefined)
    const cols = e.props.bodyColumns ?? 72
    const frame = Math.floor(now / 250)
    const spin = SPIN[frame % SPIN.length]!
    const count = (st: Job['status']) => list.filter(j => j.status === st).length
    const running = list.filter(j => j.status === 'running')
    const waiting = list.filter(j => j.status === 'needs-input')

    /** A bar of `width` cells, `filled` of 0..1 in `color`. */
    const bar = (filled: number, width: number, color: string) => {
      const n = Math.max(0, Math.min(width, Math.round(filled * width)))
      return (
        <Text>
          <Text color={color}>{'━'.repeat(n)}</Text>
          <Text color={C.dim}>{'─'.repeat(width - n)}</Text>
        </Text>
      )
    }

    /** The phase pipeline of a job: done ✓, current animated, gate ⏸, later ○. */
    const pipeline = (job: Job) => {
      const phases = KINDS[job.kind].phases
      const end = afterGate(job.kind, job.phase)
      return (
        <Text wrap="wrap">
          {phases.map((p, i) => {
            const done = job.status === 'done' || i < job.phase || (job.status === 'needs-input' && i < end - 1)
            const isGate = job.status === 'needs-input' && i === end - 1
            const isNow = job.status === 'running' && i >= job.phase && i < end
            const color = done ? C.green : isGate ? pulse(frame) : isNow ? PHASE[i % PHASE.length]! : C.dim
            const mark = done ? '✓' : isGate ? '⏸' : isNow ? (i === job.phase ? spin : '◦') : p.gate ? '◇' : '○'
            return (
              <Text>
                {i > 0 && <Text color={done ? C.green : C.dim}>{' ─ '}</Text>}
                <Text color={color} bold={isGate || (isNow && i === job.phase)}>
                  {mark} {p.name}
                </Text>
              </Text>
            )
          })}
        </Text>
      )
    }

    // ---- header and session card
    const ctx = usage?.context
    const ctxPct = ctx?.percent ?? (ctx?.tokens && ctx.window ? (ctx.tokens / ctx.window) * 100 : undefined)
    const header = (
      <Box flexDirection="column" alignItems="center">
        <Text>
          <Text bold color={C.accent}>JOBDESK</Text>
          <Text color={C.dim}> · </Text>
          <Text color={C.text}>{model}</Text>
          <Text color={C.dim}> leads · </Text>
          <Text color={waiting.length > 0 ? pulse(frame) : C.green} bold>
            {waiting.length > 0 ? `${waiting.length} NEED${waiting.length === 1 ? 'S' : ''} YOU` : running.length > 0 ? 'WORKING' : 'IDLE'}
          </Text>
        </Text>
        <Text>
          <Text color={C.blue}>■</Text><Text color={C.dim}> running  </Text>
          <Text color={C.amber}>■</Text><Text color={C.dim}> needs you  </Text>
          <Text color={C.green}>■</Text><Text color={C.dim}> done  </Text>
          <Text color={C.teal}>⌁</Text><Text color={C.dim}> copilot  </Text>
          <Text color={C.red}>■</Text><Text color={C.dim}> blocked</Text>
        </Text>
      </Box>
    )
    const barW = Math.max(8, Math.min(24, cols - 40))
    const session = (
      <Box flexDirection="column" borderStyle="round" borderColor={C.accent} paddingX={1}>
        <Box justifyContent="space-between">
          <Text>
            <Text color={C.accent} bold>{model}</Text>
            <Text color={C.dim}> · leader</Text>
          </Text>
          <Text color={running.length > 0 ? C.accent : C.dim}>{running.length > 0 ? `${spin} working` : '○ idle'}</Text>
        </Box>
        {ctxPct !== undefined && (
          <Text>
            <Text color={C.dim}>ctx  </Text>
            {bar(ctxPct / 100, barW, ctxPct > 80 ? C.red : C.accent)}
            <Text color={C.text}> {Math.round(ctxPct)}%</Text>
            {ctx?.tokens !== undefined && <Text color={C.dim}> {k(ctx.tokens)}/{k(ctx.window)}</Text>}
          </Text>
        )}
        <Text>
          <Text color={C.text}>{usage?.cost ? `~$${usage.cost.usd.toFixed(2)}` : '$ –'}</Text>
          <Text color={C.dim}> est.</Text>
          {(usage?.rateLimits ?? []).slice(0, 2).map(rl => (
            <Text>
              <Text color={C.dim}>   {rl.kind} </Text>
              {bar(rl.percentUsed / 100, 8, rl.percentUsed > 80 ? C.red : C.violet)}
              <Text color={C.dim}> {Math.round(rl.percentUsed)}%</Text>
            </Text>
          ))}
        </Text>
        <Text>
          <Text color={C.blue}>{count('running')} running</Text>
          <Text color={C.dim}> · </Text>
          <Text color={C.amber}>{waiting.length} need you</Text>
          <Text color={C.dim}> · </Text>
          <Text color={C.green}>{count('done')} done</Text>
          {count('failed') + count('cancelled') > 0 && <Text color={C.red}> · {count('failed') + count('cancelled')} stopped</Text>}
        </Text>
      </Box>
    )

    if (list.length === 0) {
      return (
        <Box flexDirection="column" gap={1}>
          {header}
          {session}
          <Text color={C.dim}>No jobs yet. Ask the leader to delegate, or type /job {'<kind>'} {'<task>'}.</Text>
          <Text color={C.dim}>Kinds: {KIND_NAMES.join(' · ')}</Text>
        </Box>
      )
    }

    // ---- gate cards: pulse while they wait
    const gates = waiting.map(job => (
      <Box flexDirection="column" borderStyle="round" borderColor={pulse(frame)} paddingX={1}>
        <Box justifyContent="space-between">
          <Text bold color={pulse(frame)}>⏸ {(job.ask?.type ?? 'input').toUpperCase().replace('-', ' ')}</Text>
          <Text color={C.dim}>#{job.id} · waiting {ago(now - (job.ask?.at ?? job.updatedAt))}</Text>
        </Box>
        <Text bold>
          {job.runner === 'copilot' && <Text color={C.teal}>⌁ COPILOT · {job.model} · </Text>}
          <Text color={C.text}>{job.kind} · {job.title}</Text>
        </Text>
        {pipeline(job)}
        <Text color={C.text} wrap="wrap" maxLines={6}>{job.ask?.text}</Text>
        <Box gap={1}>
          {job.ask?.type !== 'question' && (
            <Button key={`approve-${job.id}`} label="Approve" variant="primary" onPress={() => answerJob($, job.id, 'approve')} />
          )}
          <Button key={`cancel-${job.id}`} label="Cancel job" onPress={() => answerJob($, job.id, 'cancel')} />
        </Box>
        <Input
          key={`reply-${job.id}`}
          placeholder={job.ask?.type === 'question' ? 'Your answer…' : 'Request changes…'}
          submitLabel="send"
          onSubmit={value => {
            if (value.trim()) void answerJob($, job.id, job.ask?.type === 'question' ? 'answer' : 'changes', value)
          }}
        />
      </Box>
    ))

    // ---- running job cards
    const workers = running.slice(-2).map(job => (
      <Box flexDirection="column" borderStyle="round" borderColor={C.blue} paddingX={1}>
        <Box justifyContent="space-between">
          <Text>
            {job.runner === 'copilot' && <Text color={C.teal} bold>COPILOT </Text>}
            <Text color={job.runner === 'copilot' ? C.teal : C.blue} bold>{job.kind.toUpperCase()}</Text>
            <Text color={C.dim}> · </Text>
            <Text color={C.text}>{job.title}</Text>
          </Text>
          <Text color={C.dim}>#{job.id} · {ago(now - job.startedAt)}</Text>
        </Box>
        {pipeline(job)}
        <Text color={C.dim} wrap="truncate-end">
          {spin} {job.note ?? 'starting…'}
          {job.runner === 'copilot' && <Text color={C.teal}>  · {job.model}</Text>}
        </Text>
      </Box>
    ))

    // ---- lanes: one timeline per job, coloured by what it was doing when
    const shownJobs = list.slice(-8)
    const t0 = Math.min(...shownJobs.map(j => j.startedAt))
    const span = Math.max(1000, now - t0)
    const titleW = Math.min(20, Math.max(10, Math.floor(cols / 4)))
    const laneW = Math.max(10, cols - titleW - 16)
    const lane = (job: Job) => {
      const hist = job.history ?? [{ at: job.startedAt, status: job.status, phase: job.phase }]
      const cells: { ch: string; color: string }[] = []
      for (let c = 0; c < laneW; c++) {
        const t = t0 + ((c + 0.5) / laneW) * span
        if (t < job.startedAt) {
          cells.push({ ch: '·', color: C.faint })
          continue
        }
        const at = [...hist].reverse().find(h => h.at <= t) ?? hist[0]!
        const ended = (at.status === 'done' || at.status === 'failed' || at.status === 'cancelled') && t > at.at + span / laneW
        if (ended) cells.push({ ch: '·', color: C.faint })
        else if (at.status === 'needs-input') cells.push({ ch: '▒', color: C.amber })
        else if (at.status === 'running') cells.push({ ch: job.runner === 'copilot' ? '═' : '━', color: PHASE[at.phase % PHASE.length]! })
        else if (at.status === 'done') cells.push({ ch: '●', color: C.green })
        else cells.push({ ch: '✗', color: C.red })
      }
      // The moving head of a running lane.
      if (job.status === 'running' && cells.length > 0) cells[cells.length - 1] = { ch: frame % 2 ? '▶' : '▷', color: C.text }
      // Merge runs of one colour into one Text.
      const runsOf: { text: string; color: string }[] = []
      for (const cell of cells) {
        const last = runsOf.at(-1)
        if (last && last.color === cell.color) last.text += cell.ch
        else runsOf.push({ text: cell.ch, color: cell.color })
      }
      return runsOf.map(r => <Text color={r.color}>{r.text}</Text>)
    }
    const glyph = (job: Job) =>
      job.status === 'running' ? <Text color={C.blue}>{spin}</Text>
      : job.status === 'needs-input' ? <Text color={pulse(frame)}>⏸</Text>
      : job.status === 'done' ? <Text color={C.green}>✓</Text>
      : <Text color={C.red}>✗</Text>
    const lanes = (
      <Box flexDirection="column">
        <Box justifyContent="space-between">
          <Text>
            <Text bold color={C.text}>jobs</Text>
            <Text color={C.dim}> · {running.length} running · {list.length} total</Text>
          </Text>
          <Text color={C.dim}>{clock(t0)} → now</Text>
        </Box>
        {shownJobs.map(job => (
          <Text wrap="truncate-end">
            {glyph(job)}
            <Text color={job.runner === 'copilot' ? C.teal : C.text}> {`#${job.id}${job.runner === 'copilot' ? '⌁' : ''} ${job.title}`.slice(0, titleW).padEnd(titleW)} </Text>
            {lane(job)}
            <Text color={C.dim}> {ago((job.status === 'running' || job.status === 'needs-input' ? now : job.updatedAt) - job.startedAt).padStart(4)}</Text>
          </Text>
        ))}
      </Box>
    )

    // ---- session log
    const LOGC: Record<LogEntry['kind'], string> = {
      start: C.cyan, phase: C.blue, gate: C.amber, answer: C.violet, done: C.green, fail: C.red, deny: C.red, note: C.dim,
    }
    const room = (e.props.scroll?.bodyRows ?? 40) - 14 - waiting.length * 9 - Math.min(2, running.length) * 5 - shownJobs.length
    const logLines = entries.slice(-Math.max(3, Math.min(10, room)))
    const sessionLog = (
      <Box flexDirection="column" borderStyle="round" borderColor={C.dim} paddingX={1}>
        <Text color={C.dim}>session log</Text>
        {logLines.length === 0 && <Text color={C.faint}>nothing yet</Text>}
        {logLines.map(l => (
          <Text wrap="truncate-end">
            <Text color={C.faint}>{clock(l.at)} </Text>
            <Text color={LOGC[l.kind]} bold={l.kind === 'gate' || l.kind === 'done'}>{l.job !== undefined ? `#${l.job}`.padEnd(4) : '    '}</Text>
            <Text color={l.kind === 'note' ? C.dim : C.text}>{l.text}</Text>
          </Text>
        ))}
      </Box>
    )

    return (
      <Box flexDirection="column" gap={1}>
        {header}
        {session}
        {gates}
        {workers}
        {lanes}
        {sessionLog}
      </Box>
    )
  })
}

const C = {
  accent: '#e8875b',
  blue: '#7aa2f7',
  violet: '#bb9af7',
  cyan: '#7dcfff',
  teal: '#2ac3de',
  green: '#9ece6a',
  amber: '#e0af68',
  red: '#f7768e',
  text: '#c0caf5',
  dim: '#737aa2',
  faint: '#3b4261',
}
const PHASE = ['#7aa2f7', '#bb9af7', '#7dcfff', '#73daca', '#ff9e64']
const PULSE = ['#e0af68', '#f5c98a', '#ffe0a8', '#f5c98a', '#e0af68', '#b8873e']
const SPIN = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
const pulse = (frame: number) => PULSE[frame % PULSE.length]!
const k = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n))
function clock(ms: number): string {
  const d = new Date(ms)
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map(n => String(n).padStart(2, '0')).join(':')
}
