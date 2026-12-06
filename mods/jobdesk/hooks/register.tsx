import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Answer, Ask, CredPolicy, Creds, DevSettings, Job, Kind, KindName, Layer, Leader, LogEntry, Option, PlaybookStats, Project, RetroRecord, Routine, Toolbox, ToolDef, ToolFile, Workflows } from '../types'
import { addSpend, brief, copilotCost, dayKey, describe, emptyLedger, newSpend, parseBudgets, parseCopilot, routeOn, RUNNERS, setSpent, spill, standing, toUsd } from './budget'
import type { Ledger, Runner } from './budget'
import { hostOf, mayUse, redact, touchesStore } from './credentials'
import { leadSettings } from './leader'
import type { LeadSettings } from './leader'
import { applyKnowledge, breaksReadOnly, changesCheckout, COMMIT, learnedFacts, LEARNED_MAX, isProjectName, knowledgeOf, mergeWorkflows, onboardingTask, parseProject, projectJson, projectName, PROJECTS_DIR, projectSection, scanFacts, staleOf, toolPrefix, withFacts } from './projects'
import { describeOutcome, firstPr, outcomeOf, revertedShas, WATCH_FOR } from './outcome'
import type { BranchFacts } from './outcome'
import { busy, parseSlots, readiness, slotsFor } from './queue'
import { bridgeConfig, COPILOT_PROTOCOL, copilotArgv, copilotEnv, modelRefused, phaseLine, sessionUuid, shellFailedReport, shellFailures } from './copilot'
import { checkStatus, debugTask, parseRoutines, routineDue, STATUS_RULE } from './routines'
import { counted, endVerdict, outcomeVerdict, playbookLine, playbookSection, proven, PROVEN, statsKey } from './playbooks'
import { afterGate, applyProposals, autoGateFor, chain, choices, gateStats, parseProposals, parseReport, parseSchedule, phaseNow, pickOf, proposalLine, recordOf, retrosDue, segment, tailLines, tierDown } from './decide'
import { countOp, mergeLayers, missingEnv, parseToolFile, repeatedOps, schemaOf, TOOL_PREFIX, toolArgv, upsertTool } from './toolbox'

// jobdesk: the leader session hands typed jobs to worker subagents. Each kind
// has a workflow of phases; a phase with a gate stops the job until the owner
// answers it (plan approval, review) in the Jobs pane or through the leader.
// Every gate offers options with one recommended, and the owner's own answer.
// Finished jobs queue for a retro, whose accepted proposals change the
// workflows and guidance in local/workflows.json.

const PANE = 'jobdesk'
const WORKER = 'jobdesk:worker'
const RETRO = 'jobdesk:retro'
// Everything the leader keeps lives in its own repo, ignored by git: local/ (your config, tools, credential
// policy and vault, run files, worktrees), projects/ (each project's setup and knowledge), repos/ (cloned projects).
const LOCAL = 'local'
const WF_FILE = `${LOCAL}/workflows.json`
const T = (name: string) => `mcp__jobdesk__${name}`
// The mod's own tools are typed only once it has loaded: match them by exact name, read their input loosely.
const own = (name: string) => ({ tool: T(name) as unknown as RegExp })
const args = (e: unknown) => e as Record<string, unknown>

// Change the tag when Job's fields change: it declines what an older version stored.
const jobs = atom({ plugin: 'jobdesk', key: 'jobs' } as const, [] as Job[], { shape: 'jobs-3' })
const log = atom({ plugin: 'jobdesk', key: 'log' } as const, [] as LogEntry[])
/** The retro queue, mirrored from the store (kept across sessions, per project). */
const queue = atom({ plugin: 'jobdesk', key: 'queue' } as const, [] as RetroRecord[])
/** The workflows file, as last read or written. */
const workflows = atom({ plugin: 'jobdesk', key: 'workflows' } as const, {} as Workflows)
/** The merged toolbox: core, project and personal tools. */
const toolbox = atom({ plugin: 'jobdesk', key: 'toolbox' } as const, { tools: [], env: {}, disabled: [], uses: {} } as Toolbox)
/** The leader's loop: busy or idle since when, and its last idle compaction. */
const leader = atom({ plugin: 'jobdesk', key: 'leader' } as const, { isBusy: false, lastActive: 0 } as Leader)
/** The credential store: names, policy and use counts; values live only in the OS keychain or the vault. */
const creds = atom({ plugin: 'jobdesk', key: 'creds' } as const, { backend: '?', names: [], policy: {}, uses: {} } as Creds)
/** A short stable name for a path (FNV-1a), for folders that must stay short. */
function hash(text: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0
  return h.toString(36)
}

/** Values fetched this session, held in memory only, for tools' processes and for redaction. */
const secrets = new Map<string, string>()
// The developer's settings from local/config.json (spend limits, slots, worktrees, digest) and the
// ledger of what each runner spent (shared by every session, in the store).
const settings = atom({ plugin: 'jobdesk', key: 'settings' } as const, { ledger: { days: {}, seen: {} } } as DevSettings)
const SPEND_KEY = 'spend'
// The projects this leader works on, from projects/<name>/ in its folder.
const projects = atom({ plugin: 'jobdesk', key: 'projects' } as const, {} as Record<string, Project>)
/** Idle compaction settings, from the plugin's options. */
/**
 * The leader's own settings. It only dispatches and relays, so a small, cheap
 * model does, and a context compacted before it grows keeps every request
 * cheap. Each developer sets them: the plugin's options give the defaults,
 * `leader` in local/config.json overrides them.
 *   model        the leader's requests go to it ('' = the session's model)
 *   effort       how hard it thinks (low … max; unset = the model's default)
 *   compactAt    compact right after a turn that leaves this much context (0 = never)
 *   idleMinutes  compact after this long idle (0 = never), once it holds idleMinTokens
 */
// compactAt stays under 100k: Haiku 5.5 prices a prompt over 100,000 tokens at five times its rate.
const LEAD_DEFAULTS: LeadSettings = { model: 'claude-haiku-5-5', compactAt: 90_000, idleMinutes: 5, idleMinTokens: 40_000, delegateOnly: true }

/** A Claude worker's model by the job's difficulty, which the leader judges. Per MTok in/out: haiku $0.10/$0.50, sonnet $2/$10, opus $4/$20. */
export const DIFFICULTY_MODEL = { simple: 'haiku', normal: 'sonnet', hard: 'opus' } as const
export type Difficulty = keyof typeof DIFFICULTY_MODEL
/**
 * A Copilot job's model by its difficulty: the same Claude models as a Claude worker, under Copilot's names.
 * local/config.json "copilot": { "models" } changes one; the copilotModel option, when set, puts every Copilot job on one.
 */
export const COPILOT_DIFFICULTY_MODEL = { simple: 'claude-haiku-5.5', normal: 'claude-sonnet-5.5', hard: 'claude-opus-5.5' } as const
/** How a worker names its model in a commit trailer. */
const MODEL_NAME: Record<string, string> = { haiku: 'Claude Haiku 5.5', sonnet: 'Claude Sonnet 5.5', opus: 'Claude Opus 5.5' }
const difficultyOf = (v: unknown): Difficulty | undefined => (v === 'simple' || v === 'normal' || v === 'hard' ? v : undefined)

/** The tools that do the work: the leader leaves them to workers. */
const HANDS_ON = new Set(['Bash', 'Read', 'Edit', 'Write', 'NotebookEdit', 'Grep', 'Glob'])
const LEAD: LeadSettings = { ...LEAD_DEFAULTS }

/** A request over this much context, which compaction should have prevented, goes to the session's own model. */
const overCeiling = (tokens: number) => LEAD.compactAt > 0 && tokens > LEAD.compactAt * 1.25

// A worker past this many tokens of context is not forked for its next run: a fresh one starts with a short handoff.
const FORK = { maxTokens: 80_000 }

async function addLog($: EngineInterface, kind: LogEntry['kind'], text: string, job?: number): Promise<void> {
  const at = await $.clock.now()
  await update($, log, list => [...list, { at, kind, text, job }].slice(-60))
}

/** The built-in kinds; a retro may change them or add more in the workflows file. */
const KINDS: Record<KindName, Kind> = {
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
  // A check, a run or a lookup: nothing to plan and nothing to approve, so no gate; read-only, so no worktree.
  execution: {
    about: 'carry out one simple, clearly stated task and report the result: run a check, the tests or a build, look something up; changes nothing, waits for no approval',
    phases: [
      { name: 'Run', readOnly: true },
      { name: 'Report', readOnly: true },
    ],
  },
  // A change the owner asked for in their own checkout: shown command by command, confirmed, then run there, with no worktree.
  operation: {
    about:
      "carry out a change the owner asked for in their own checkout: merge a job's branch, tag, delete merged branches and worktrees, clean build output, bump a version. In Prepare, look and change nothing, then list the exact commands in order and what each changes or deletes (files git ignores too), and say which cannot be undone; the owner confirms; Run runs exactly those in the owner's checkout, stops at the first that fails, and reports",
    phases: [
      { name: 'Prepare', gate: 'plan-approval', readOnly: true },
      { name: 'Run' },
    ],
  },
}

/** Kinds whose changes go to the owner's own checkout, after a confirm gate, rather than to a worktree. */
const IN_CHECKOUT = new Set<KindName>(['operation'])

/** The retro's own workflow: the agent gathers and proposes, the mod applies what the owner accepts. */
const RETRO_KIND: Kind = {
  about: 'review finished jobs and propose changes to workflows and guidance',
  phases: [
    { name: 'Gather', readOnly: true },
    { name: 'Analyse', readOnly: true },
    { name: 'Proposals', gate: 'review', readOnly: true },
    { name: 'Apply', readOnly: true },
  ],
}

/** A project's first job: study it and write its knowledge file, which the owner accepts at the gate. */
const ONBOARD_KIND: Kind = {
  about: "study a project and write its knowledge file",
  phases: [
    { name: 'Study', readOnly: true },
    { name: 'Knowledge', gate: 'review', readOnly: true },
  ],
}

const kindsOf = (wf: Workflows): Record<KindName, Kind> => ({ ...KINDS, ...wf.kinds })

const WRITE_TOOLS = new Set(['Edit', 'Write', 'NotebookEdit'])
// Anything that reaches outside the machine waits for the owner.
const OUTWARD = /\bgit\s+push\b|\bgh\s+(pr|issue|release|api)\b|\bcurl\b.*\s-X\s*(POST|PUT|PATCH|DELETE)/

/** How workers offer the owner a choice: the same for Claude and Copilot workers. */
const OPTIONS_RULE = `- Inside every <job-input> block, after the short text, offer 2-4 options, one per line:
    <option recommended approve>Label — one-line trade-off</option>
  Mark exactly one option you recommend with \`recommended\`. At a plan-approval or review gate, mark the options that accept the plan or the work as it stands with \`approve\`: picking one passes the gate; any other option sends the job back to you with that choice. For a question, the options are the likely answers. The owner may also skip the options and write their own answer.
  An option is something this job does next, or a decision that is the owner's. You can't start other jobs: an option that needs one says so ("close this; the leader can start a fix job").`

const WORKER_PROMPT = `You are a worker of the jobdesk system. A lead session gives you one job; the owner of the project answers its gates.

Rules:
- Work only on the phases you are told to run now, in order, then stop.
- At each phase start call ${T('job_progress')} with the job number, the phase name and a one-line note. Call it again for notable progress.
- A run that ends at a gate phase ends with exactly one block, as the last thing in your final message:
  <job-input type="plan-approval|review">what the owner must decide, short: the plan or the summary of what to review, then the options</job-input>
- If you are blocked on something only the owner knows, end with <job-input type="question">your question, then the options</job-input>.
${OPTIONS_RULE}
- When you learned something about this project that the next worker on it would need (where something lives, a command that works, a pitfall you hit), add a <knowledge-note> to your final message, before its closing block: up to three lines, one fact each, starting with "- ". Facts only, not how to work. Leave it out when you learned nothing new.
- When the last phase of the job is finished, end with <job-done>a short summary of the outcome</job-done>.
- When you could not do what the job asks (a merge conflict, a command that failed, something missing) and stopped, end with <job-failed>what stopped you and what is left as it was</job-failed> instead.
- Never push, open PRs, comment on GitHub or contact any outside service. Those need the owner.
- In read-only phases you may read, search and run read-only commands, but not edit files.
- A Co-Authored-By trailer on your commits names the model you run on, which the job's prompt states, not another.
- Credentials: never print, ask for or look up a secret. Toolbox tools get the credentials they may use by themselves. If one is missing, say which in your next <job-input>, with an option for the owner to add it.`

const RETRO_PROMPT = `You are the jobdesk retro agent. You read the records of finished jobs a lead session delegated, and propose changes that make the job workflows and the leader better. You change nothing yourself: the owner accepts or rejects each proposal and jobdesk applies the accepted ones.

Look for patterns across jobs, for example:
- a gate the owner sent back more than once ("rounds" above 1) and what they asked for each time;
- options the owner keeps picking, or their own answers that repeat the same request;
- tool calls the guard blocked: a phase that should allow something, or workers trying what they must not;
- jobs that failed or were cancelled, and why; long waits on the owner; phases that never add anything;
- how Copilot jobs went next to Claude jobs;
- what became of the work (each record's "branch"): merged and how soon, CI on its PR, a revert. Merged with no follow-up is the best evidence of what works. A branch whose outcome is not final may still change, and a job never merged is not failed by that alone: the owner may have taken the work another way.
- the facts workers reported about the project (each record's "learned"): these are proposed for the project's knowledge file, see knowledge below.

Rules:
- Call ${T('job_progress')} at the start of each phase (Gather, Analyse) with a one-line note. You may read the repository, read-only.
- Keep workers free to think: prefer facts about a project (what is where, what works) over instructions, and a rule only where the records show a repeated, costly mistake. Never a rule that forbids an approach outright, or one that only restates good practice. Proposing to drop a rule that no longer helps (worker-guidance or leader-guidance with "remove": true and the rule's exact text) is as good a proposal as adding one.
- Propose at most 6 changes, each backed by the job numbers that show it. A few strong proposals beat many weak ones; propose nothing when nothing stands out.
- Proposal types, as JSON:
  {"type":"workflow","kind":"<kind>","about":"…","phases":[{"name":"Plan","gate":"plan-approval","readOnly":true},{"name":"Implement"},…]}
    The kind's whole new phase list (gate: "plan-approval" or "review"). A kind name not in use adds a new kind.
    A phase may name a "model" for Claude workers (haiku, sonnet, opus): a cheaper one where the work is simple (searching, reproducing, summarising) and its gate is rarely sent back; a stronger one where the records show rework. Each record's "cost" and "rounds" are the evidence.
  {"type":"worker-guidance","scope":"all" or "<kind>","text":"one rule for workers"}
  {"type":"leader-guidance","text":"one rule for the leader: how to split, word or route jobs"}
  {"type":"tool","layer":"project" or "personal","tool":{"name":"snake_case","description":"…","system":"github|jira|…","access":"read" or "write","params":[{"name":"pr","description":"…"}],"run":"bash using \"$1\", \"$2\" … in params order","needs":["ENV_VAR"]}}
    Or an http tool, for a service API: {"name":…,"type":"http","access":"read","category":"data","request":{"method":"GET","url":"\${SERVICE_URL}/items/{id}","auth":"bearer:\${SERVICE_TOKEN}"},"pick":"jq filter","params":[…]}
    A tool for an operation workers repeat (see "Repeated operations"), so they call it next time instead of working it out again. Check the toolbox first: do not propose what a tool already does. "project" when it helps everyone on this repo; "personal" when it depends on the owner's own setup. Never put a secret in "run": name the variable in "needs". "write" for anything that changes something outside the machine.
  {"type":"knowledge","text":"one fact, one line"}
    A fact for the project's knowledge.md (where something lives, a command that works, a pitfall), taken from a record's "learned" or from your own reading of the repository. Only for a project's retro. Skip any fact the knowledge file already has (it is given below), and facts that are only how to work. A few per retro at most. "## Learned" holds at most ${LEARNED_MAX} facts: past that, each new one pushes out the oldest, so when it is full, propose dropping the weakest instead. A fact that is wrong or stale: the same object with "remove": true, its text being the fact as the knowledge file words it.
  {"type":"playbook","name":"kebab-name","about":"what it does","when":"which jobs it fits","steps":["one step: the command, and what to check after it", …]}
    A procedure that settled: two or more jobs (see "notes", "Repeated operations" and the outcomes) went through the same steps and worked (merged with no rework, or accepted without a send-back), but the steps still need judgement. When they are purely mechanical, propose a tool instead. Workers are offered it as a recipe they may follow or adapt, never as an order. 1 to 10 steps. A playbook that keeps working lets its jobs run a model tier down, so a playbook whose jobs failed or were sent back needs a fix (the same name, new steps) or a drop ({"type":"playbook","name":"…","remove":true}). A few per project at most.
  {"type":"auto-gate","kind":"<kind>","phase":"<the gate's phase name>"}
    jobdesk then approves that gate by itself with the worker's recommended option, without asking the owner. Only for a gate the owner approved as recommended every time it was asked, at least 3 times, and never sent back (see "Gates"). Never for a question.
  Each also has "title" (a few words), "why" (one or two sentences naming the pattern), "evidence" (job numbers) and "recommended" (true when you would apply it).
- End your final message with both blocks, in this order:
  <retro-proposals>[ the JSON array ]</retro-proposals>
  <job-input type="review">two or three lines: what you found and what you propose</job-input>`

function describeRun(job: Job): string {
  const run = segment(job.phases, job.phase)
  const all = job.phases.map(p => (p.gate ? `${p.name} ⏸(${p.gate})` : p.name)).join(' → ')
  const last = run[run.length - 1]!
  const ending =
    job.kind === 'retro'
      ? 'End this run with <retro-proposals>…</retro-proposals> and <job-input type="review">…</job-input>.'
      : last.gate
        ? `End this run with <job-input type="${last.gate}">…</job-input> after the ${last.name} phase, with options.`
        : 'These are the last phases: end with <job-done>…</job-done>.'
  return `Workflow of a ${job.kind} job: ${all}
Run now: ${run.map(p => p.name + (p.readOnly ? ' (read-only)' : '')).join(' → ')}.
${ending}`
}

/** The rules earlier retros added for workers of this kind. */
function lessons(job: Job, wf: Workflows): string {
  if (job.kind === 'retro') return ''
  const rules = [...(wf.guidance?.worker?.all ?? []), ...(wf.guidance?.worker?.[job.kind] ?? [])]
  return rules.length
    ? `\n\nWhat earlier jobs taught (advice, not rules: use your judgement; where one does not fit this task, say so in your report and do what the task needs):\n${rules.map(r => `- ${r}`).join('\n')}`
    : ''
}

/** The toolbox tools a worker may call, listed in its first prompt: the shared ones and its project's own. */
function toolList(tb: Toolbox, named: (tool: string) => string = T, project?: string): string {
  const usable = tb.tools.filter(t => t.access === 'read' && (!t.project || t.project === project))
  if (usable.length === 0) return ''
  return `\n\nToolbox: call these instead of working the commands out again (write tools are the owner's):\n${usable
    .map(t => `- ${named(TOOL_PREFIX + t.name)}(${t.params.map(p => p.name).join(', ')}): ${t.description}`)
    .join('\n')}`
}

/** The other open jobs on a job's project: their work is not this worker's, and they may change the same files. */
async function othersOn($: $, job: Job): Promise<string> {
  const open = (await read($, jobs)).filter(j => j.id !== job.id && j.project === job.project && !isEnded(j.status) && j.kind !== 'retro' && j.kind !== 'onboarding')
  if (open.length === 0) return ''
  return `\nOther open jobs on ${job.project ?? 'this repo'}: ${open.map(j => `#${j.id} ${j.kind} "${j.title}"${j.worktree ? ` (branch ${j.worktree.branch})` : ''}`).join('; ')}. Their work is not yours: don't do it, and don't offer to. They may change the same files, so say so when you see an overlap.\n`
}

function firstPrompt(job: Job, wf: Workflows, tb?: Toolbox, named?: (tool: string) => string, project?: Project, others = ''): string {
  // The parts every job of a kind on a project shares come first and the job's own last, so the prompt cache serves the start.
  const shared = `${tb ? toolList(tb, named, job.project) : ''}${lessons(job, wf)}${project ? `\n\n${projectSection(project)}` : ''}`.trim()
  const pb = job.playbook ? (wf.playbooks ?? []).find(p => p.name === job.playbook!.name) : undefined
  // A real worker read "Project X, at <path>" and worked there, in the owner's checkout: name its own place plainly.
  const where = job.worktree
    ? `\nWhere you work: ${job.worktree.path}, a git worktree on your own branch ${job.worktree.branch}. Read, edit, build, test and commit there.${project ? ` ${project.path} is the owner's own checkout: read in it what the worktree lacks (files git ignores, such as reports), but never change it, switch its branch or commit in it.` : ''}\n`
    : ''
  // As turn.step sets it: the phase's model or the difficulty's, a tier down for a proven playbook.
  const own = phaseNow(job)?.model ?? DIFFICULTY_MODEL[job.difficulty ?? 'normal']
  const runsOn = job.runner === 'copilot' ? '' : `You run on ${MODEL_NAME[job.playbook?.lowered ? tierDown(own) : own] ?? 'Claude'}.\n`
  return `${shared ? `${shared}\n\n` : ''}Job #${job.id} (${job.kind}): ${job.title}
${runsOn}${where}${others}
Task:
${job.task}
${pb ? `\n${playbookSection(pb, undefined)}\n` : ''}
${describeRun(job)}`
}

type $ = EngineInterface
const isEnded = (s: Job['status']) => s === 'done' || s === 'failed' || s === 'cancelled'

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
    const phaseName = j.phases[Math.min(j.phase, j.phases.length - 1)]?.name ?? ''
    if (j.status === 'running') await addLog($, 'phase', `${j.kind} → ${segment(j.phases, j.phase).map(p => p.name).join(' → ')}`, j.id)
    else if (j.status === 'needs-input') await addLog($, 'gate', `⏸ ${j.ask?.type ?? 'input'} at ${segment(j.phases, j.phase).at(-1)?.name ?? phaseName}`, j.id)
    else if (j.status === 'done') await addLog($, 'done', `✓ done: ${(j.result ?? '').slice(0, 80)}`, j.id)
    else await addLog($, 'fail', `${j.status}: ${(j.result ?? '').slice(0, 80)}`, j.id)
    // A finished job joins the retro queue; a retro itself does not.
    if (isEnded(j.status) && !isEnded(before.status) && j.kind !== 'retro') {
      await enqueue($, j)
      // A playbook job that ended: counted now, or once its branch's outcome is final.
      const verdict = endVerdict(j)
      if (verdict) await countPlaybook($, j, verdict)
    }
  }
  await refreshStatus($)
  return changed
}

// ---- the retro queue: kept in the store per project, so it grows across sessions
async function queueKey($: $): Promise<string> {
  return `queue:${await $.session.cwd()}`
}

async function saveQueue($: $): Promise<void> {
  await $.store.set(await queueKey($), await read($, queue))
}

async function enqueue($: $, job: Job): Promise<void> {
  await update($, queue, list => [...list.filter(r => r.job !== job.id), recordOf(job)].slice(-50))
  await saveQueue($)
  await addLog($, 'retro', `↻ queued for retro (${(await read($, queue)).length} in queue)`, job.id)
}

/**
 * The leader holds no state of its own: jobs live here and in the store, per
 * project, so a restart or a compaction loses nothing. Saved every few seconds
 * when they changed.
 */
let savedJobs = ''
// Whether this process read the stored jobs: until it has, a save could put an empty list over them.
let jobsLoaded = false
async function saveJobs($: $): Promise<void> {
  const list = await read($, jobs)
  // Jobs are never removed, so an empty list has nothing to save. A real leader lost a day's jobs to an empty one
  // written over them (another process, or a store read that failed at start).
  if (!jobsLoaded || list.length === 0) return
  const text = JSON.stringify(list.slice(-40))
  if (text === savedJobs) return
  savedJobs = text
  await $.store.set(`jobs:${await $.session.cwd()}`, JSON.parse(text))
}

/** Jobs from an earlier session: one that was running lost its worker, so it asks whether to resume. */
async function restoreJobs($: $): Promise<void> {
  if ((await read($, jobs)).length > 0) {
    jobsLoaded = true
    return
  }
  let stored: unknown
  try {
    stored = await $.store.get(`jobs:${await $.session.cwd()}`)
  } catch {
    // Unread, the stored jobs stay as they are: this session saves none over them.
    $.ui.toast('jobdesk: could not read the saved jobs; new jobs are not saved this session')
    return
  }
  jobsLoaded = true
  if (!Array.isArray(stored) || stored.length === 0) return
  const now = await $.clock.now()
  const restored = (stored as Job[]).filter(j => Array.isArray(j.phases)).map(j => {
    if (j.status !== 'running') return { ...j, restored: true }
    const ask: Ask = {
      type: 'question',
      at: now,
      text: `The session ended while this job ran (${segment(j.phases, j.phase).map(p => p.name).join(' → ')}). Resume it?`,
      options: [
        { label: 'Resume', detail: 'a fresh worker picks up from the current phase, with a summary of the earlier runs', recommended: true },
        { label: 'Leave it', detail: 'cancel it with the button below' },
      ],
    }
    return { ...j, restored: true, status: 'needs-input' as const, ask, note: 'interrupted by the end of a session' }
  })
  savedJobs = JSON.stringify(restored)
  await update($, jobs, () => restored)
  const waiting = restored.filter(j => j.status === 'needs-input').length
  await addLog($, 'leader', `restored ${restored.length} job${restored.length === 1 ? '' : 's'} from the last session${waiting ? `, ${waiting} need${waiting === 1 ? 's' : ''} you` : ''}`)
}

async function loadState($: $): Promise<void> {
  await restoreJobs($)
  const stored = await $.store.get(await queueKey($)).catch(() => undefined)
  if (Array.isArray(stored)) await update($, queue, () => stored as RetroRecord[])
  const path = `${await $.session.cwd()}/${WF_FILE}`
  try {
    if (await $.fs.exists(path)) {
      const wf = JSON.parse(String(await $.fs.read(path))) as Workflows
      await update($, workflows, () => wf)
    }
  } catch (error) {
    $.ui.toast(`jobdesk: could not read ${WF_FILE}: ${String(error).slice(0, 80)}`)
  }
}

// ---- projects

async function projectDir($: $, name: string): Promise<string> {
  return `${await $.session.cwd()}/${PROJECTS_DIR}/${name}`
}

async function readText($: $, path: string): Promise<string | undefined> {
  try {
    return (await $.fs.exists(path)) ? String(await $.fs.read(path)) : undefined
  } catch {
    return undefined
  }
}

/** The leader's workflows with the project's on top: its kinds, its lessons, its auto-gates. */
async function workflowsFor($: $, project?: string): Promise<Workflows> {
  const base = await read($, workflows)
  return project ? mergeWorkflows(base, (await read($, projects))[project]?.workflows) : base
}

/** Reads projects/<name>/ for every project: its file, knowledge and workflows; scans one never scanned. */
async function loadProjects($: $): Promise<void> {
  const root = `${await $.session.cwd()}/${PROJECTS_DIR}`
  const out: Record<string, Project> = {}
  for (const entry of await $.fs.list(root).catch(() => [])) {
    if (entry.kind !== 'dir' || !isProjectName(entry.name)) continue
    const dir = `${root}/${entry.name}`
    const text = await readText($, `${dir}/project.json`)
    const found = text ? parseProject(entry.name, text) : undefined
    if (!found) continue
    let wf: Workflows | undefined
    try {
      const raw = await readText($, `${dir}/workflows.json`)
      wf = raw ? (JSON.parse(raw) as Workflows) : undefined
    } catch {
      $.ui.toast(`jobdesk: skipped projects/${entry.name}/workflows.json: not JSON`)
    }
    let p: Project = { ...found, knowledge: await readText($, `${dir}/knowledge.md`), workflows: wf, missing: !(await $.fs.exists(found.path)) }
    if (!p.missing && !p.scannedAt) p = await scanProject($, p)
    out[p.name] = p
  }
  await update($, projects, () => out)
}

async function saveProject($: $, p: Project): Promise<void> {
  const dir = await projectDir($, p.name)
  await $.process.run(['mkdir', '-p', dir], { timeoutMs: 10_000 })
  await $.fs.write(`${dir}/project.json`, projectJson(p))
  // Only what p sets: a field left undefined (knowledge, workflows: kept in files of their own) never wipes what is loaded.
  const set = Object.fromEntries(Object.entries(p).filter(([, v]) => v !== undefined)) as Partial<Project>
  await update($, projects, all => ({ ...all, [p.name]: { ...all[p.name], ...set } as Project }))
}

/** A quick look at the project's top folder and its git: language, commands, default branch, what it is. */
async function scanProject($: $, p: Project): Promise<Project> {
  const names = (await $.fs.list(p.path).catch(() => [])).map(e => e.name)
  const texts: Record<string, string> = {}
  for (const f of ['package.json', 'pyproject.toml', 'Makefile', 'README.md', 'README', 'readme.md', 'README.rst']) {
    if (names.includes(f)) texts[f] = (await readText($, `${p.path}/${f}`)) ?? ''
  }
  const git = async (argv: string[]) => {
    const r = await $.process.run(['git', '-C', p.path, ...argv], { timeoutMs: 10_000 }).catch(() => undefined)
    return r?.exitCode === 0 ? r.stdout.trim() : ''
  }
  const branch = (await git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])).replace(/^origin\//, '') || (await git(['branch', '--show-current']))
  const next = withFacts({ ...p, branch: p.branch ?? (branch || undefined) }, scanFacts(names, n => texts[n]), await $.clock.now())
  await saveProject($, next)
  return next
}

/** Adds a project on disk: its file, a scan, and (unless told not to) the onboarding job that writes its knowledge. */
async function addProject($: $, path: string, name?: string, onboard = true): Promise<string> {
  let clean = path.trim().replace(/\/+$/, '')
  // A git URL is cloned into repos/<name> in the leader's repo.
  if (/^(https?:\/\/|ssh:\/\/|git@|file:\/\/)/.test(clean)) {
    const chosen = name?.trim() || projectName(clean.replace(/\.git$/, ''))
    const into = `${await $.session.cwd()}/repos/${chosen}`
    if (await $.fs.exists(into)) return `${into} is there already: add it by its path.`
    const cloned = await $.process.run(['git', 'clone', clean, into], { timeoutMs: 600_000 })
    if (cloned.exitCode !== 0) return `Could not clone ${clean}: ${cloned.stderr.trim().split('\n').at(-1)}`
    clean = into
    name = chosen
  }
  if (!clean.startsWith('/')) return `Give the project's folder as an absolute path (got "${path}").`
  if (!(await $.fs.exists(clean))) return `There is no folder ${clean}.`
  const all = await read($, projects)
  const taken = Object.values(all).find(p => p.path === clean)
  if (taken) return `${clean} is already the project ${taken.name}.`
  const chosen = name?.trim() || projectName(clean)
  if (!isProjectName(chosen)) return `"${chosen}" is not a project name: lower case letters, digits and dashes, a letter first.`
  if (all[chosen]) return `There is a project ${chosen} already (${all[chosen]!.path}); give another name.`
  const p = await scanProject($, { name: chosen, path: clean, onboarding: onboard ? 'pending' : undefined })
  await addLog($, 'leader', `+ project ${chosen}: ${clean}`)
  await afterProjectsChanged($)
  const facts = [p.language, ...Object.entries(p.commands ?? {}).map(([k, v]) => `${k}: ${v}`), p.branch && `branch ${p.branch}`].filter(Boolean).join(' · ')
  const started = onboard ? await startOnboarding($, chosen) : 'No onboarding job: /foreman-projects onboard ' + chosen + ' starts one.'
  return `Project ${chosen} added (${clean}). Scan: ${facts || 'nothing recognised'}.\n${started}`
}

/**
 * A brand-new project, when the owner asks for one: repos/<name> in the leader's repo, a git repository with a
 * README saying what it is for, registered at once. No onboarding job: there is no code to study yet.
 */
async function createProject($: $, name: string, about: string): Promise<string> {
  const chosen = name.trim()
  if (!isProjectName(chosen)) return `"${chosen}" is not a project name: lower case letters, digits and dashes, a letter first.`
  if ((await read($, projects))[chosen]) return `There is a project ${chosen} already.`
  const dir = `${await $.session.cwd()}/repos/${chosen}`
  if (await $.fs.exists(dir)) return `${dir} is there already: add it by its path.`
  const git = (argv: string[]) => $.process.run(['git', '-C', dir, ...argv], { timeoutMs: 30_000 })
  await $.process.run(['mkdir', '-p', dir], { timeoutMs: 10_000 })
  const init = await git(['init', '-q', '-b', 'main'])
  if (init.exitCode !== 0) return `Could not create ${dir}: ${init.stderr.trim()}`
  const summary = about.trim()
  await $.fs.write(`${dir}/README.md`, `# ${chosen}\n${summary ? `\n${summary}\n` : ''}`)
  // A first commit, so jobs that change code get worktrees; it needs your git identity, and waits for it otherwise.
  await git(['add', 'README.md'])
  const commit = await git(['commit', '-q', '-m', `Start ${chosen}`])
  const p = await scanProject($, { name: chosen, path: dir, about: summary || undefined, onboarding: 'done', branch: 'main' })
  await addLog($, 'leader', `+ new project ${chosen}: ${dir}`)
  await afterProjectsChanged($)
  return `Project ${p.name} created: ${dir}, a new git repository on main${commit.exitCode === 0 ? ' with a first commit' : ' (no first commit: set your git user.name and user.email, then commit the README)'}. Jobs on ${p.name} run there; there is no onboarding, as there is no code yet.`
}

/**
 * Starts the project's onboarding job: it studies the code and drafts knowledge.md for the owner to accept.
 * A refresh does the same from the knowledge file as it stands, when it went stale.
 */
async function startOnboarding($: $, name: string, refresh = false): Promise<string> {
  const p = (await read($, projects))[name]
  if (!p) return `There is no project ${name}.`
  if (p.missing) return `The project ${name}'s folder ${p.path} is not there.`
  if (refresh && !p.knowledge) return `${name} has no knowledge file to refresh: /foreman-projects onboard ${name} writes one.`
  const made = await queueJob($, { kind: 'onboarding', title: `${refresh ? 'Refresh' : 'Learn'} ${name}`, task: onboardingTask(p, refresh), project: name })
  if (made.id !== undefined && !refresh) await saveProject($, { ...p, onboarding: 'started' })
  return made.text
}

/** The commit a project's folder is at, or undefined when git can't tell. */
async function headOf($: $, path: string): Promise<string | undefined> {
  const r = await $.process.run(['git', '-C', path, 'rev-parse', 'HEAD'], { timeoutMs: 30_000 }).catch(() => undefined)
  const head = r?.exitCode === 0 ? r.stdout.trim() : ''
  return COMMIT.test(head) ? head : undefined
}

/**
 * Whether each project's knowledge has gone stale since the commit it was
 * written against: read from git only. A project that went stale gets a log
 * line with the refresh command; the owner decides whether to run it.
 */
async function checkKnowledge($: $): Promise<void> {
  for (const p of Object.values(await read($, projects))) {
    if (p.missing || !p.knowledge) continue
    if (!p.knowledgeAt) {
      // Knowledge accepted before commits were recorded: measured from here on.
      const head = await headOf($, p.path)
      if (head) await saveProject($, { ...p, knowledgeAt: head })
      continue
    }
    const git = async (args: string[]) => {
      const r = await $.process.run(['git', '-C', p.path, ...args], { timeoutMs: 60_000 }).catch(() => undefined)
      return r?.exitCode === 0 ? r.stdout : undefined
    }
    // A commit git no longer knows (history rewritten) says nothing either way.
    const count = Number((await git(['rev-list', '--count', `${p.knowledgeAt}..HEAD`]))?.trim())
    const diff = await git(['diff', '--name-only', p.knowledgeAt, 'HEAD'])
    if (!Number.isInteger(count) || diff === undefined) continue
    const stale = staleOf(p.knowledge, { commits: count, changed: diff.split('\n').map(l => l.trim()).filter(Boolean) })
    if (stale === p.stale) continue
    await update($, projects, all => (all[p.name] ? { ...all, [p.name]: { ...all[p.name]!, stale } } : all))
    if (stale) {
      await addLog($, 'note', `⚠ ${p.name}: knowledge may be stale (${stale}). /foreman-projects refresh ${p.name} starts a refresh job.`)
      $.ui.toast(`⚠ ${p.name}: knowledge may be stale`)
    }
  }
}

/** After projects change: the tools' project lists and the leader's tools follow. */
async function afterProjectsChanged($: $): Promise<void> {
  await loadToolbox($)
  await registerStartTool($)
}

/** The leader's data folder: local/ in its repo, where the leader runs. */
async function dataDir($: $): Promise<string> {
  return `${await $.session.cwd()}/${LOCAL}`
}

// Whether this session is the leader: started by ./foreman (which sets FOREMAN_LEADER=1) in the leader's repo. A
// developer's own Claude Code session in the repo is not: it once counted its own cost in the leader's spend. Anywhere else the mod
// stays out of the way: no tools, no pane, no model or compaction changes; the credential guard alone stays on.
let ACTIVE = false

async function home($: $): Promise<string> {
  return (await $.env.get('HOME')) ?? ''
}

/** Where a layer's tools.json lives (core: a folder of files, one per system, shipped with the mod). */
async function layerPath($: $, layer: Layer): Promise<string> {
  if (layer === 'core') return `${$.plugin.root}/toolbox`
  return `${await dataDir($)}/tools.json`
}

/** Every tools file of a layer: its tools.json, then each *.json in its tools/ folder (core: toolbox/*.json). */
async function layerFiles($: $, layer: Layer): Promise<string[]> {
  const base = await layerPath($, layer)
  const dir = layer === 'core' ? base : base.replace(/tools\.json$/, 'tools')
  const out = layer === 'core' ? [] : [base]
  const listed = await $.fs.list(dir).catch(() => [])
  for (const entry of [...listed].sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.kind === 'file' && entry.name.endsWith('.json')) out.push(`${dir}/${entry.name}`)
  }
  return out
}

async function readToolFile($: $, path: string): Promise<ToolFile | undefined> {
  try {
    if (!(await $.fs.exists(path))) return undefined
    return parseToolFile(String(await $.fs.read(path)))
  } catch (error) {
    $.ui.toast(`jobdesk: skipped ${path.split('/').slice(-3).join('/')}: ${String(error).slice(0, 80)}`)
    return undefined
  }
}

/** Reads the three layers (and the personal config) and registers each tool as tb_<name>. */
async function loadToolbox($: $): Promise<void> {
  const layers: { layer: Layer; file: ToolFile }[] = []
  const files: string[] = []
  for (const layer of ['core', 'personal'] as const) {
    for (const path of await layerFiles($, layer)) {
      const file = await readToolFile($, path)
      if (!file) continue
      layers.push({ layer, file })
      files.push(path)
    }
  }
  // The personal config: variables (never secrets: keep those in the environment) and core tools switched off.
  const config = await readToolFile($, `${await dataDir($)}/config.json`)
  if (config) layers.push({ layer: 'personal', file: config })
  const merged = mergeLayers(layers)
  // Each project's own tools: tb_<project>_<tool>, run in that project.
  const all = await read($, projects)
  const own: Toolbox['tools'] = []
  for (const p of Object.values(all)) {
    const path = `${await projectDir($, p.name)}/tools.json`
    const file = await readToolFile($, path)
    if (!file) continue
    files.push(path)
    for (const t of file.tools) own.push({ ...t, name: toolPrefix(p.name) + t.name, layer: 'project', project: p.name })
  }
  const tools = [...merged.tools, ...own]
  await update($, toolbox, tb => ({ ...merged, tools, uses: tb.uses, files }))
  const names = Object.keys(all).sort()
  for (const tool of tools) {
    const schema = schemaOf(tool) as { properties: Record<string, unknown> }
    // The project a shared tool runs in (a worker's is set for it), and the job a worker's call belongs to.
    if (!tool.project && names.length) schema.properties.project = { type: 'string', enum: names, description: "The project to run it in; leave it out for the leader's own folder (a worker's project is set for it)" }
    schema.properties.job = { type: 'number', description: 'Set by jobdesk for a worker; leave it out' }
    await $.tool.register({
      name: TOOL_PREFIX + tool.name,
      isDeferred: false,
      description: `[jobdesk toolbox · ${tool.project ? `project ${tool.project}` : tool.layer} · ${[tool.category, tool.system].filter(Boolean).join('/') || tool.type} · ${tool.access}] ${tool.description}${tool.access === 'write' ? ' Acts outside this machine: ask the owner first.' : ''}`,
      inputSchema: schema,
    })
  }
}

/** Where a toolbox call runs: the worker's worktree, else its project's folder, else the leader's own. */
async function toolCwd($: $, tool: ToolDef & { project?: string }, input: Record<string, unknown>): Promise<string | undefined> {
  const job = (await read($, jobs)).find(j => j.id === Number(input.job))
  const name = tool.project ?? (typeof input.project === 'string' ? input.project : job?.project)
  return job?.worktree?.path ?? (name ? (await read($, projects))[name]?.path : undefined)
}

/** Prefixed to every tool's snippet: stop with 97 when a variable it needs is unset. */
const NEEDS_CHECK = 'm=; for v in $JOBDESK_NEEDS; do [ -n "${!v}" ] || m="$m $v"; done; if [ -n "$m" ]; then echo "needs$m" >&2; exit 97; fi; unset JOBDESK_NEEDS m; '

// ---- credentials

async function credBin($: $): Promise<string[]> {
  return ['env', `JOBDESK_DIR=${await dataDir($)}`, 'python3', `${$.plugin.root}/bin/jobdesk-cred`]
}

async function policyPath($: $): Promise<string> {
  return `${await dataDir($)}/credentials.json`
}

/** Reads the store's backend and names (never values) and the policy file. */
async function loadCreds($: $): Promise<void> {
  const bin = await credBin($)
  let backend = '?'
  let names: string[] = []
  let error: string | undefined
  try {
    const b = await $.process.run([...bin, 'backend'], { timeoutMs: 15_000 })
    backend = b.stdout.trim() || '?'
    const l = await $.process.run([...bin, 'list'], { timeoutMs: 15_000 })
    if (l.exitCode === 0) names = l.stdout.split('\n').map(n => n.trim()).filter(Boolean)
    else error = l.stderr.trim().slice(0, 120)
  } catch (e) {
    error = String(e).slice(0, 120)
  }
  let policy: Record<string, CredPolicy> = {}
  try {
    const path = await policyPath($)
    if (await $.fs.exists(path)) policy = (JSON.parse(String(await $.fs.read(path))) as { credentials?: Record<string, CredPolicy> }).credentials ?? {}
  } catch {
    // A broken policy file allows only the defaults.
  }
  await update($, creds, c => ({ ...c, backend, names, policy, ...(error ? { error } : { error: undefined }) }))
}

async function savePolicy($: $, policy: Record<string, CredPolicy>): Promise<void> {
  await $.fs.write(await policyPath($), `${JSON.stringify({ credentials: policy }, null, 2)}\n`)
  await update($, creds, c => ({ ...c, policy }))
}

/**
 * The credentials a tool's process gets: each variable it needs that the
 * config does not set and the store holds, when the policy lets this tool
 * have it. Returns the env to add, or why it was refused.
 */
async function credentialsFor($: $, tool: ToolDef & { layer?: Layer }): Promise<{ env: Record<string, string>; refused?: string; used: string[] }> {
  const tb = await read($, toolbox)
  const c = await read($, creds)
  const env: Record<string, string> = {}
  const used: string[] = []
  for (const name of tool.needs ?? []) {
    if (tb.env[name] || !c.names.includes(name)) continue
    const policy = c.policy[name]
    if (!mayUse(policy, tool, name)) {
      return { env, used, refused: `${name} is in the credential store, but ${tool.name} may not use it. The owner can allow it with: /foreman-cred allow ${name} ${tool.name}` }
    }
    if (policy?.hosts?.length) {
      const host = hostOf(tool, tb.env)
      if (!host || !policy.hosts.includes(host)) {
        return { env, used, refused: `${name} may only go to ${policy.hosts.join(', ')}; ${tool.name} calls ${host ?? 'a host that cannot be told in advance'}.` }
      }
    }
    let value = secrets.get(name)
    if (value === undefined) {
      const out = await $.process.run([...(await credBin($)), 'get', name], { timeoutMs: 30_000 })
      if (out.exitCode !== 0) return { env, used, refused: `${name}: ${out.stderr.trim().slice(0, 200)}` }
      value = out.stdout
      secrets.set(name, value)
    }
    env[name] = value
    used.push(name)
  }
  return { env, used }
}

function redactDeep<T>(value: T): T {
  if (secrets.size === 0) return value
  if (typeof value === 'string') return redact(value, secrets) as T
  if (Array.isArray(value)) return value.map(redactDeep) as T
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactDeep(v)])) as T
  return value
}

// Read tools' answers for a few minutes, by tool and arguments: three jobs reading one PR call it once.
const CACHE = { seconds: 300 }
const answers = new Map<string, { at: number; text: string }>()

/** Whether a tool's answers may be reused: read tools, except the ones that run or measure something now (tests). */
const isCacheable = (tool: ToolDef) => CACHE.seconds > 0 && tool.access === 'read' && tool.cache !== false && tool.category !== 'tests'

/** Runs a toolbox tool, or answers from the cache when the same call ran a moment ago. */
async function runTool($: $, tool: ToolDef, input: Record<string, unknown>, cwd?: string): Promise<string> {
  if (!isCacheable(tool)) return runToolNow($, tool, input, cwd)
  // The credential policy is part of the key: a changed policy never answers from before the change.
  const params = Object.fromEntries(tool.params.map(p => [p.name, input[p.name] ?? null]))
  const key = `${tool.name}:${cwd ?? ''}:${JSON.stringify(params)}:${JSON.stringify((await read($, creds)).policy)}`
  const now = await $.clock.now()
  const hit = answers.get(key)
  if (hit && now - hit.at < CACHE.seconds * 1000) {
    await update($, toolbox, t => ({ ...t, cached: (t.cached ?? 0) + 1 }))
    return `${hit.text}\n(jobdesk: from a call ${ago(now - hit.at)} ago)`
  }
  const text = await runToolNow($, tool, input, cwd)
  // Failures and refusals are not kept: the next call tries again.
  if (!/^\S+ (exited \d+|failed:)|may not use it|may only go to|needs /.test(text)) {
    answers.set(key, { at: now, text })
    if (answers.size > 200) answers.delete(answers.keys().next().value!)
  }
  return text
}

/** Runs a toolbox tool: its bash snippet with the parameters as $1, $2, … */
async function runToolNow($: $, tool: ToolDef, input: Record<string, unknown>, cwd?: string): Promise<string> {
  const tb = await read($, toolbox)
  const granted = await credentialsFor($, tool)
  if (granted.refused) {
    await addLog($, 'cred', `⚿ refused for ${tool.name}: ${granted.refused.slice(0, 60)}`)
    return granted.refused
  }
  await update($, toolbox, t => ({ ...t, uses: { ...t.uses, [tool.name]: (t.uses[tool.name] ?? 0) + 1 } }))
  if (granted.used.length) {
    await update($, creds, c => ({ ...c, uses: Object.fromEntries([...Object.entries(c.uses), ...granted.used.map(n => [n, (c.uses[n] ?? 0) + 1] as const)]) }))
    await addLog($, 'cred', `⚿ ${granted.used.join(', ')} → ${tool.name}`)
  }
  try {
    const out = await $.process.run(toolArgv(tool, input, NEEDS_CHECK), {
      ...(cwd ? { cwd } : {}),
      env: { ...tb.env, ...granted.env, JOBDESK_NEEDS: (tool.needs ?? []).join(' ') },
      timeoutMs: 120_000,
    })
    if (out.exitCode === 97) {
      return `${tool.name} ${out.stderr.trim()}. Set them in the environment, or (not secrets) under "env" in local/config.json.`
    }
    const text = redact(`${out.stdout}${out.isStdoutTruncated ? '\n…(cut)' : ''}`.slice(0, 30_000), secrets)
    return out.exitCode === 0 ? text || '(no output)' : `${tool.name} exited ${out.exitCode}.\n${redact(out.stderr.slice(-3000), secrets)}\n${text.slice(0, 3000)}`
  } catch (error) {
    return `${tool.name} failed: ${String(error)}`
  }
}

// ---- spend limits

/** Reads the developer's settings from their config and the spend ledger from the store. */
/** The runners the owner turned off: Copilot with "copilot": { "enabled": false }. */
const offRunners = (b: DevSettings): Runner[] => (b.copilot?.enabled === false ? ['copilot'] : [])
/** Whether Copilot takes jobs, as last read from the config: the leader's rules say so. */
let copilotOn = true

async function loadSettings($: $): Promise<void> {
  let cfg: DevSettings['cfg']
  let slots: DevSettings['slots']
  let worktrees = true
  let digest: string | undefined
  let retro: DevSettings['retro']
  let leaderRaw: unknown
  let copilot: DevSettings['copilot']
  try {
    const path = `${await dataDir($)}/config.json`
    if (await $.fs.exists(path)) {
      const raw = JSON.parse(String(await $.fs.read(path))) as { budgets?: unknown; parallel?: unknown; worktrees?: unknown; digest?: unknown; leader?: unknown; retro?: unknown; copilot?: unknown }
      copilot = parseCopilot(raw.copilot)
      leaderRaw = raw.leader
      retro = parseSchedule(raw.retro)
      digest = typeof raw.digest === 'string' && /^\d{1,2}:\d{2}$/.test(raw.digest) ? raw.digest : undefined
      cfg = parseBudgets(raw.budgets)
      slots = parseSlots(raw.parallel)
      worktrees = raw.worktrees !== false
    }
  } catch {
    // A broken config sets no limits; /foreman-tools shows the file was skipped.
  }
  const ledger = ((await $.store.get(SPEND_KEY).catch(() => undefined)) as Ledger | undefined) ?? emptyLedger()
  await update($, settings, b => ({ ...b, cfg, ledger, slots, worktrees, digest, retro, copilot }))
  copilotOn = copilot?.enabled !== false
  Object.assign(LEAD, leadSettings(LEAD_DEFAULTS, leaderRaw))
  await refreshStatus($)
}

/** Changes the ledger in the store (re-read first: other sessions write it too) and here. */
async function changeLedger($: $, fn: (l: Ledger) => Ledger): Promise<Ledger> {
  const stored = ((await $.store.get(SPEND_KEY).catch(() => undefined)) as Ledger | undefined) ?? emptyLedger()
  const ledger = fn({ days: stored.days ?? {}, seen: stored.seen ?? {} })
  await $.store.set(SPEND_KEY, ledger)
  await update($, settings, b => ({ ...b, ledger }))
  await refreshStatus($)
  return ledger
}

/** Counts what this session spent since last time: the leader and its Claude workers, as /cost estimates it. */
async function countClaudeSpend($: $): Promise<void> {
  const usage = await $.session.usage()
  const total = usage.cost?.usd
  if (total === undefined) return
  const key = String(usage.startedAt)
  const seen = (await read($, settings)).ledger.seen?.[key]
  const add = newSpend(total, seen)
  if (seen !== undefined && add < 0.01) return
  const now = await $.clock.now()
  await changeLedger($, l => {
    const counted = newSpend(total, l.seen[key])
    const seenNow = Object.fromEntries([...Object.entries(l.seen).filter(([k]) => k !== key).slice(-49), [key, total]])
    return { ...addSpend(l, 'claude', counted, now), seen: seenNow }
  })
}

/** The projects, one line: name, folder, language, and whether its knowledge is there yet. */
async function projectsLine($: $): Promise<string> {
  const all = Object.values(await read($, projects))
  if (all.length === 0) return 'Projects: none yet (project_add adds one).'
  // As doctor says it: the knowledge file decides, not what onboarding last reported.
  const state = (p: Project) => (p.missing ? 'folder missing' : p.knowledge ? (p.stale ? `knowledge stale: ${p.stale}, /foreman-projects refresh ${p.name}` : 'knowledge ready') : p.onboarding === 'started' ? 'onboarding' : 'no knowledge yet')
  return `Projects: ${all.map(p => `${p.name} (${p.path}${p.language ? `, ${p.language}` : ''}; ${state(p)})`).join(' · ')}`
}

/** Where each runner stands, one line each, for the leader. */
async function budgetText($: $): Promise<string> {
  const b = await read($, settings)
  const now = await $.clock.now()
  if (!b.cfg) {
    return `Spend limits: none set (budgets in local/config.json); jobs go where asked.\n${RUNNERS.map(r => `  ${describe(standing({}, b.ledger, r, now))}`).join('\n')}`
  }
  const next = routeOn('auto', false, b.cfg, b.ledger, now, offRunners(b))
  return `Spend limits (estimates):\n${RUNNERS.map(r => `  ${describe(standing(b.cfg!, b.ledger, r, now))}`).join('\n')}\n  → a job with runner auto goes to ${next.runner ?? 'none: no runner has budget left'}`
}

async function refreshStatus($: $): Promise<void> {
  const list = await read($, jobs)
  const count = (s: Job['status']) => list.filter(j => j.status === s).length
  const waiting = count('needs-input')
  const queued = (await read($, queue)).length
  const parts = [`${count('running')} running`, ...(count('queued') ? [`${count('queued')} queued`] : []), `${waiting} need${waiting === 1 ? 's' : ''} you`, `${count('done')} done`]
  if (queued) parts.push(`↻ ${queued} for retro`)
  const b = await read($, settings)
  const now = await $.clock.now()
  const money = b.cfg ? RUNNERS.map(r => brief(standing(b.cfg!, b.ledger, r, now))).join(' · ') : ''
  const jobsText = list.length === 0 && !queued ? '' : `jobs: ${parts.join(' · ')}`
  $.ui.status([jobsText, money].filter(Boolean).join('  │  ') || undefined)
  $.ui.invalidate('ui.render')
}

let runs = 0

// Copilot settings from the plugin's options (userConfig), set at register.
// auto: Copilot picks a model the plan offers. A named default (claude-sonnet-4.5) was refused on the free plan, so every job failed.
// model: the copilotModel option; '' (the default) schedules each job by its difficulty.
const COPILOT = { command: 'copilot', model: '' }

/** The model a Copilot job runs on: one the leader named, else the option's, else its difficulty's (the config's, else the default). */
function copilotModelFor(job: Job, cfg: DevSettings['copilot']): string {
  const d = job.difficulty ?? 'normal'
  return job.model ?? (COPILOT.model || cfg?.models[d] || COPILOT_DIFFICULTY_MODEL[d])
}
// Copilot children running now, by job: stopping one kills the process.
const live = new Map<number, () => void>()

/**
 * Starts the next run of a job: a fork of its last worker when one is given
 * (it keeps the worker's conversation), else, or when the fork is refused, a
 * fresh worker with `handoff` as its context. `next` is the job as the run sees it.
 */
async function spawnRun($: $, next: Job, prompt: string, forkOf?: string, handoff = ''): Promise<string> {
  const wf = await workflowsFor($, next.project)
  const tb = await read($, toolbox)
  const project = next.project ? (await read($, projects))[next.project] : undefined
  // A job that changes code works in a git worktree of its own, so parallel jobs never touch each other's files.
  const tree = await ensureWorktree($, next)
  if (tree) next = { ...next, worktree: tree }
  if (next.runner === 'copilot') return runCopilot($, next, prompt, handoff, wf, project)
  const type = next.kind === 'retro' ? RETRO : WORKER
  const cwd = next.worktree?.path ?? project?.path
  // A description unique to this run, so the worker can also be found in the agent list.
  const description = `job #${next.id} ${next.kind} run ${++runs}`
  let spawned = forkOf
    ? await $.agent.spawn({ prompt, description, subagentType: 'fork', parentAgentId: forkOf })
    : await $.agent.spawn({ prompt: firstPrompt(next, wf, tb, undefined, project, await othersOn($, next)) + handoff, description, subagentType: type, ...(cwd ? { cwd } : {}) })
  let fellBack = false
  if (forkOf && spawned.deny !== undefined) {
    fellBack = true
    spawned = await $.agent.spawn({
      ...(cwd ? { cwd } : {}),
      prompt: `${firstPrompt(next, wf, tb, undefined, project, await othersOn($, next))}\n\nEarlier runs of this job, in short:${handoff}\n\n${prompt}`,
      description,
      subagentType: type,
    })
  }
  if (spawned.deny !== undefined) {
    await patch($, next.id, j => ({ ...j, status: 'failed', result: `could not start a worker: ${spawned.deny}` }))
    return `Job #${next.id} could not start: ${spawned.deny}`
  }
  const agentId = spawned.agentId ?? (await $.agent.list()).filter(a => a.description === description).at(-1)?.id
  await patch($, next.id, j => ({
    ...j,
    phase: next.phase,
    status: 'running',
    agentId,
    ask: undefined,
    fallbacks: (j.fallbacks ?? 0) + (fellBack ? 1 : 0),
  }))
  return `Job #${next.id} (${next.kind}${next.kind === 'retro' ? '' : `, ${next.difficulty ?? 'normal'} → ${DIFFICULTY_MODEL[next.difficulty ?? 'normal']}`}) started: ${chain({ ...next, status: 'running' })}`
}

/**
 * What a finished run said, from a subagent's report or a Copilot process's
 * output: a gate goes to the owner, a finished job to the leader.
 * Returns the text for the leader, or undefined when the owner decides next.
 */
async function finishRun($: $, job: Job, outcome: 'completed' | 'failed' | 'stopped', text: string): Promise<string | undefined> {
  const parsed = parseReport(text)
  const now = await $.clock.now()
  // The facts a worker reported wait on the job for the next retro of its project.
  if (parsed.learned.length) await patch($, job.id, j => ({ ...j, learned: [...new Set([...(j.learned ?? []), ...parsed.learned])].slice(-12) }))
  const changes = job.worktree ? await changesIn($, job.worktree) : ''
  const tip = job.worktree ? await tipOf($, job.worktree) : undefined
  const ended = (j: Job): Job => (tip && j.worktree ? { ...j, worktree: { ...j.worktree, tip } } : j)
  // A run that ends the job's last phases (no gate after them) and reports without a marker is done: what it said is the result.
  const run = segment(job.phases, job.phase)
  const lastRun = run.length > 0 && run[run.length - 1] === job.phases[job.phases.length - 1] && !run[run.length - 1]!.gate
  if (job.routine && !job.routine.debugOf && (parsed.failed !== undefined || parsed.done !== undefined || (outcome === 'completed' && !parsed.ask && lastRun && text.trim()))) {
    const result = parsed.failed ?? parsed.done ?? text.trim()
    await patch($, job.id, j => ({ ...ended(j), status: parsed.failed !== undefined ? 'failed' : 'done', result, phase: j.phases.length }))
    return afterRoutine($, job, result, parsed.failed !== undefined)
  }
  if (parsed.failed !== undefined && job.kind !== 'retro') {
    await patch($, job.id, j => ({ ...ended(j), status: 'failed', result: parsed.failed }))
    $.ui.toast(`✗ job #${job.id} could not be done: ${job.title}`)
    return `jobdesk: job #${job.id} (${job.project ? `${job.project}, ` : ''}${job.kind}${job.runner === 'copilot' ? ', Copilot' : ''}) "${job.title}" could not be done.\n${parsed.failed}${changes ? `\n${changes}` : ''}`
  }
  if (parsed.done !== undefined && job.kind !== 'retro') {
    await patch($, job.id, j => ({ ...ended(j), status: 'done', result: parsed.done, phase: j.phases.length }))
    $.ui.toast(`✓ job #${job.id} done: ${job.title}`)
    return `jobdesk: job #${job.id} (${job.project ? `${job.project}, ` : ''}${job.kind}${job.runner === 'copilot' ? ', Copilot' : ''}) "${job.title}" is done.\n${parsed.done}${changes ? `\n${changes}\nThe owner merges the branch; jobdesk doesn't.` : ''}`
  }
  if (outcome === 'completed' && !parsed.ask && parsed.done === undefined && lastRun && job.kind !== 'retro' && job.kind !== 'onboarding' && text.trim()) {
    const result = text.trim()
    await patch($, job.id, j => ({ ...ended(j), status: 'done', result, phase: j.phases.length }))
    $.ui.toast(`✓ job #${job.id} done: ${job.title}`)
    return `jobdesk: job #${job.id} (${job.project ? `${job.project}, ` : ''}${job.kind}${job.runner === 'copilot' ? ', Copilot' : ''}) "${job.title}" is done.\n${result}${changes ? `\n${changes}\nThe owner merges the branch; jobdesk doesn't.` : ''}`
  }
  if (outcome !== 'completed' && !parsed.ask) {
    await patch($, job.id, j => ({ ...j, status: 'failed', result: `worker ${outcome}: ${text.trim().slice(-200)}` }))
    return `jobdesk: job #${job.id} (${job.kind}) ${outcome}.\n${text.trim().slice(-1500)}`
  }
  // A gate, a question, or a report with no marker: the owner decides.
  const before = parsed.ask ? beforeGate(text) : ''
  // A run that reached its gate but forgot the block still is that gate: the owner approves or sends it back, not answers a question.
  const gateNow = job.kind !== 'retro' && !lastRun ? run[run.length - 1]?.gate : undefined
  const asked: Ask = parsed.ask
    ? { ...parsed.ask, at: now, ...(before ? { before } : {}) }
    : gateNow
      ? {
          type: gateNow,
          text: tailLines(text.trim(), 1500),
          at: now,
          options: [
            { label: 'Approve', detail: 'the worker gave no options; this passes the gate', recommended: true, approve: true },
            { label: 'Request changes', detail: 'say what to change' },
          ],
        }
      : { type: job.kind === 'retro' ? 'review' : 'question', text: tailLines(text.trim(), 1500), at: now }
  // A review shows what the job changed, from its worktree, not only what the worker says it did.
  const ask: Ask = asked.type === 'review' && changes ? { ...asked, text: `${asked.text}\n\n${changes}` } : asked
  const proposals = job.kind === 'retro' ? (parseProposals(text) ?? []) : undefined
  const draft = job.kind === 'onboarding' ? knowledgeOf(text) : undefined
  // An onboarding's gate shows what it found, and where the draft is: the owner reviews a file they can open.
  if (draft) {
    const found = before ? `\n\n${before.length > 600 ? `${before.slice(0, 600).replace(/\s+\S*$/, '')}…` : before}` : ''
    ask.text = `${ask.text}${found}\n\nThe draft: ${draft.split('\n').length} lines. /foreman-show ${job.id} shows it in full.`
  }
  const waiting = await patch($, job.id, j => ({ ...j, status: 'needs-input', ask, ...(proposals ? { proposals, picks: {} } : {}), ...(draft ? { knowledgeDraft: draft } : {}) }))
  // A gate the owner accepted an auto-gate for: approved with the worker's recommendation, without asking.
  const rule = waiting ? autoGateFor(waiting, (await read($, workflows)).autoGates) : undefined
  const best = rule && waiting?.ask ? choices(waiting.ask).findIndex(o => o.recommended && o.approve) : -1
  if (rule && best >= 0) {
    $.ui.toast(`⏩ job #${job.id}: ${rule.phase} auto-approved`)
    await answerJob($, job.id, 'approve', '', best + 1, true)
    return undefined
  }
  $.ui.toast(`⏸ job #${job.id} needs you: ${job.kind === 'retro' ? 'retro proposals' : ask.type}`)
  void $.ui.notify(`Job #${job.id} (${job.kind}) waits for your ${ask.type}`, { title: 'jobdesk' })
  return undefined
}

/**
 * Runs one segment of a job through Copilot CLI as a child process: progress
 * from its JOB-PHASE lines, the gate or result from its final output. The
 * mod's tool hooks never see Copilot's own tool calls, so read-only phases
 * and outward actions are held by Copilot's permission flags instead.
 */
async function runCopilot($: $, next: Job, prompt: string, handoff: string, wf: Workflows, project?: Project): Promise<string> {
  // The job's Copilot session: named at its first run, resumed by the same id after each gate.
  const resume = next.session !== undefined
  const session = next.session ?? sessionUuid(Math.random)
  const tb = await read($, toolbox)
  const bridge = await openBridge($, next, tb)
  const text = resume
    ? prompt
    : `${COPILOT_PROTOCOL}\n${OPTIONS_RULE}\n\n${firstPrompt(next, wf, bridge ? tb : undefined, n => n, project, await othersOn($, next))}${handoff ? `\n\nEarlier runs of this job, in short:${handoff}\n\n${prompt}` : ''}`
  const model = copilotModelFor(next, (await read($, settings)).copilot)
  const stored = (await read($, creds)).names
  const argv = copilotArgv({
    command: COPILOT.command,
    model,
    prompt: text,
    session,
    readOnly: segment(next.phases, next.phase).every(p => p.readOnly),
    mcpConfig: bridge?.config,
    secrets: [...stored, 'JOBDESK_VAULT_PASSPHRASE'],
  })
  await patch($, next.id, j => ({ ...j, phase: next.phase, status: 'running', model, session, agentId: undefined, ask: undefined, note: `starting ${argv[0]}…` }))
  // Stored credentials and the vault passphrase are blanked in Copilot's environment: it reaches them only through the bridge.
  const stream = $.process.spawn({ argv, cwd: next.worktree?.path ?? project?.path ?? (await $.session.cwd()), env: copilotEnv(stored) })
  let isStopped = false
  live.set(next.id, () => {
    isStopped = true
    void stream.return(undefined as never)
  })
  if (bridge) void serveBridge($, next.id, bridge.socket, () => live.has(next.id))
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
          const seen = phaseLine(redact(line, secrets))
          if (seen) await noteJob($, next.id, seen.phase, seen.note)
        }
      }
      code = (await stream.result).code
    } catch (error) {
      err += `\n${String(error)}`
      code = -1
    }
    live.delete(next.id)
    // The bridge removes its socket as it ends; the run's tool list and config go with the run.
    if (bridge) await $.process.run(['rm', '-f', bridge.config, bridge.tools], { timeoutMs: 10_000 }).catch(() => undefined)
    if (isStopped) return
    // What the run cost, from Copilot's usage summary: on the job and in the ledger.
    // A run Copilot refused before any work (a model the plan does not offer) costs nothing: it used no request.
    const cost = modelRefused(`${out}\n${err}`) ? { usd: 0 } : copilotCost(`${out}\n${err}`, (await read($, settings)).cfg?.copilot)
    const at = await $.clock.now()
    await changeLedger($, l => addSpend(l, 'copilot', cost.usd, at)).catch(() => undefined)
    await patch($, next.id, j => ({ ...j, cost: (j.cost ?? 0) + cost.usd }))
    const job = (await read($, jobs)).find(j => j.id === next.id)
    if (!job || job.status === 'cancelled') return
    // Whatever Copilot printed, a value jobdesk handed out this session is cut from it before the owner or the leader reads it.
    // A run whose shell never started reports nothing it ran: it fails, saying so, whatever it claims.
    const broken = shellFailures(`${out}\n${err}`)
    const text = redact(code === 0 ? out : `${out}\n${err}`.trim() || `exit ${code}`, secrets)
    const said = await finishRun($, job, code === 0 && !broken ? 'completed' : 'failed', broken ? shellFailedReport(broken, text) : text)
    await pump($)
    if (said) await $.prompt.submit({ text: said })
  })()
  return `Job #${next.id} (${next.kind}) started on Copilot (${model}): ${chain({ ...next, status: 'running' })}`
}

// ---- worktrees

/**
 * The worktree a job that changes code runs in: made at its first run (a new
 * branch jobdesk/job-<id>-<stamp> from HEAD, in local/worktrees),
 * reused after. None for read-only kinds, retros, outside git, or when the
 * owner set "worktrees": false.
 */
async function ensureWorktree($: $, job: Job): Promise<Job['worktree']> {
  if (job.worktree && (await $.fs.exists(job.worktree.path))) return job.worktree
  if (job.kind === 'retro' || IN_CHECKOUT.has(job.kind) || job.phases.every(p => p.readOnly) || (await read($, settings)).worktrees === false) return undefined
  const root = (job.project ? (await read($, projects))[job.project]?.path : undefined) ?? (await $.session.cwd())
  const git = (argv: string[]) => $.process.run(['git', '-C', root, ...argv], { timeoutMs: 60_000 })
  const head = await git(['rev-parse', 'HEAD']).catch(() => undefined)
  if (!head || head.exitCode !== 0) return undefined
  const base = head.stdout.trim()
  const stamp = (await $.clock.now()).toString(36)
  const branch = `jobdesk/job-${job.id}-${stamp}`
  const path = `${await dataDir($)}/worktrees/${root.split('/').pop() ?? 'repo'}-job-${job.id}-${stamp}`
  const made = await git(['worktree', 'add', '-b', branch, path, base])
  if (made.exitCode !== 0) {
    await addLog($, 'note', `no worktree: ${made.stderr.trim().slice(0, 70)}; the job runs in the repo`, job.id)
    return undefined
  }
  const tree = { path, branch, base }
  await patch($, job.id, j => ({ ...j, worktree: tree }))
  await addLog($, 'note', `⎇ worktree ${branch}`, job.id)
  return tree
}

/** What git and gh know of a finished job's branch now. Reads only: nothing is fetched or changed. */
async function branchFacts($: $, job: Job): Promise<BranchFacts | undefined> {
  const tree = job.worktree!
  const p = job.project ? (await read($, projects))[job.project] : undefined
  const root = p?.path ?? (await $.session.cwd())
  const git = async (args: string[]): Promise<string | undefined> => {
    const r = await $.process.run(['git', '-C', root, ...args], { timeoutMs: 60_000 }).catch(() => undefined)
    return r?.exitCode === 0 ? r.stdout : undefined
  }
  // The tip is remembered: the branch may be deleted once its PR is merged.
  const tip = (await git(['rev-parse', '--verify', '--quiet', `refs/heads/${tree.branch}`]))?.trim() || job.outcome?.tip || tree.tip || undefined
  let commits: string[] = []
  if (tip) {
    const log = await git(['rev-list', `${tree.base}..${tip}`])
    if (log === undefined) return undefined
    commits = log.split('\n').filter(Boolean)
  }
  const def = p?.branch ?? 'main'
  let landedOn: string | undefined
  for (const ref of [def, `origin/${def}`]) {
    if (!landedOn && tip && (await git(['merge-base', '--is-ancestor', tip, ref])) !== undefined) landedOn = ref
  }
  const landed = landedOn && tip ? await git(['log', '--ancestry-path', '--format=%ct', `${tip}..${landedOn}`]) : undefined
  const oldest = landed?.split('\n').filter(Boolean).at(-1)
  const later = await git(['log', '--format=%B%x00', '-n', '500', `${tree.base}..${def}`])
  // A --no-ff merge is undone by reverting the merge commit, which names none of the branch's own commits:
  // a reverted merge whose second parent holds the tip, and whose first does not, reverted the job.
  let mergeReverted = false
  for (const sha of tip && landedOn ? revertedShas(later?.split('\0') ?? []) : []) {
    if ((await git(['rev-parse', '--verify', '--quiet', `${sha}^2`])) === undefined) continue
    const inMerged = (await git(['merge-base', '--is-ancestor', tip!, `${sha}^2`])) !== undefined
    const inBefore = (await git(['merge-base', '--is-ancestor', tip!, `${sha}^1`])) !== undefined
    if (inMerged && !inBefore) mergeReverted = true
  }
  const listed = await $.process.run(['gh', 'pr', 'list', '--head', tree.branch, '--state', 'all', '--json', 'number,state,mergedAt,url,statusCheckRollup', '--limit', '1'], { cwd: root, timeoutMs: 60_000 }).catch(() => undefined)
  return {
    tip,
    commits,
    inDefault: landedOn !== undefined,
    landedAt: oldest ? Number(oldest) * 1000 : undefined,
    pr: firstPr(listed?.exitCode === 0 ? listed.stdout : undefined),
    laterMessages: later?.split('\0') ?? [],
    mergeReverted,
  }
}

let checkingOutcomes = false
/**
 * What became of each finished code job's branch: merged and how soon, CI on its PR, reverted since. A job is
 * watched for WATCH_FOR after it ended, and a settled outcome is not checked again. Only the outcome changes:
 * the job keeps the time it ended.
 */
async function checkOutcomes($: $): Promise<void> {
  if (checkingOutcomes) return
  checkingOutcomes = true
  try {
    const now = await $.clock.now()
    const watched = (await read($, jobs)).filter(j => isEnded(j.status) && j.worktree && now - j.updatedAt < WATCH_FOR && !j.outcome?.final)
    for (const job of watched) {
      const facts = await branchFacts($, job)
      if (!facts) continue
      const outcome = outcomeOf(facts, job.updatedAt, now)
      if (JSON.stringify({ ...outcome, checkedAt: 0 }) === JSON.stringify({ ...job.outcome, checkedAt: 0 })) continue
      if (outcome.merged && !job.outcome?.merged) await addLog($, 'note', `⎇ merged: ${describeOutcome(outcome, job.updatedAt)}`, job.id)
      await update($, jobs, list => list.map(j => (j.id === job.id ? { ...j, outcome } : j)))
      await update($, queue, list => list.map(r => (r.job === job.id ? { ...r, branch: outcome } : r)))
      await saveQueue($)
      const verdict = outcome.final && !job.outcome?.final ? outcomeVerdict(job, outcome) : undefined
      if (verdict) await countPlaybook($, job, verdict)
    }
  } finally {
    checkingOutcomes = false
  }
}

/** When jobdesk first saw a job's worker ended while the job still ran: its report may only be late. */
const endedUnreported = new Map<number, number>()

/**
 * A worker whose loop ended while its job still runs: its report never reached jobdesk (day 8: a routine's
 * check handed back to the leader, and the job ran on for ever). After a grace period the job asks the owner,
 * as a job cut off by the end of a session does.
 */
async function reconcileRuns($: $): Promise<void> {
  const running = (await read($, jobs)).filter(j => j.status === 'running' && j.agentId && (j.runner ?? 'claude') === 'claude')
  if (running.length === 0) return endedUnreported.clear()
  const listed = await $.agent.list()
  const now = await $.clock.now()
  for (const job of running) {
    const a = listed.find(x => x.id === job.agentId)
    if (!a || !['completed', 'failed', 'killed'].includes(String(a.status))) {
      endedUnreported.delete(job.id)
      continue
    }
    const seen = endedUnreported.get(job.id) ?? now
    endedUnreported.set(job.id, seen)
    if (now - seen < 20_000) continue
    endedUnreported.delete(job.id)
    const ask: Ask = {
      type: 'question',
      at: now,
      text: `The worker of this run ended (${a.status}), but its report never reached jobdesk. Resume it?`,
      options: [
        { label: 'Resume', detail: 'a fresh worker picks up from the current phase, with a summary of the earlier runs', recommended: true },
        { label: 'Leave it', detail: 'cancel it with the button below' },
      ],
    }
    await patch($, job.id, j => ({ ...j, status: 'needs-input', ask, restored: true, note: 'its report was lost' }))
    await addLog($, 'fail', `its worker ended (${a.status}) without a report reaching jobdesk; it asks you`, job.id)
    $.ui.toast(`⏸ job #${job.id}: its worker ended without a report`)
  }
}

// ---- routines: daily checks jobdesk runs by itself

/** A project's routines, from its workflows.json. */
async function routinesOf($: $): Promise<{ project: string; r: Routine }[]> {
  return Object.entries(await read($, projects)).flatMap(([project, p]) => parseRoutines(p.workflows?.routines).map(r => ({ project, r })))
}

const routineKey = async ($: $, project: string, name: string) => `routine:${await $.session.cwd()}:${project}/${name}`

/** Starts each routine whose time has come and that has not run today (one started late runs at once). */
async function maybeRoutines($: $): Promise<void> {
  const now = await $.clock.now()
  for (const { project, r } of await routinesOf($)) {
    const key = `${await routineKey($, project, r.name)}:${dayKey(now)}`
    if (!routineDue(r, new Date(now), Boolean(await $.store.get(key).catch(() => undefined)))) continue
    await $.store.set(key, true)
    await runRoutine($, project, r)
  }
}

/** Starts a routine's check: an execution job on its project, with the status rule, offering its playbook. */
async function runRoutine($: $, project: string, r: Routine): Promise<string> {
  const open = (await read($, jobs)).find(j => j.routine?.name === r.name && j.project === project && !isEnded(j.status))
  if (open) return `Routine ${r.name} is already running: job #${open.id}.`
  const job = { kind: 'execution', title: `Routine ${r.name}`, task: `${r.task}\n\n${STATUS_RULE}`, project, difficulty: r.difficulty ?? 'simple' } as const
  let made = await queueJob($, { ...job, ...(r.playbook ? { playbook: r.playbook } : {}) })
  // A playbook that is gone does not stop the check.
  if (made.id === undefined && r.playbook) made = await queueJob($, job)
  if (made.id === undefined) {
    await addLog($, 'leader', `↺ routine ${r.name} could not start: ${made.text.slice(0, 100)}`)
    return made.text
  }
  await patch($, made.id, j => ({ ...j, routine: { name: r.name } }))
  await addLog($, 'start', `↺ routine ${r.name} on ${project}: its daily check started`, made.id)
  return made.text
}

/**
 * A routine's check ended. Green: a line in the log, and the leader is not woken. Red, no status, or a check
 * that could not run: the owner is told, and a debug job (read-only) starts with the check's report.
 */
async function afterRoutine($: $, job: Job, result: string, failed: boolean): Promise<string | undefined> {
  const status = failed ? 'failed' : checkStatus(result)
  const r = (await routinesOf($)).find(x => x.project === job.project && x.r.name === job.routine!.name)?.r
  await patch($, job.id, j => ({ ...j, routine: { ...j.routine!, status } }))
  await $.store.set(await routineKey($, job.project ?? '', job.routine!.name), { status, job: job.id, at: await $.clock.now() })
  const line = result.split('\n').find(l => l.trim())?.trim().slice(0, 160) ?? ''
  if (status === 'green') {
    await addLog($, 'done', `↺ routine ${job.routine!.name}: green · ${line.replace(/^STATUS:\s*green:?\s*/i, '')}`, job.id)
    $.ui.toast(`✓ routine ${job.routine!.name}: green`)
    return undefined
  }
  const what = status === 'failed' ? 'could not run' : status === 'red' ? 'is red' : 'gave no status'
  let debug = ''
  if (r && r.debug !== false) {
    const d = r.debug || {}
    const spec = { kind: 'investigation', title: `Debug routine ${r.name}`, task: debugTask(r, result, job.id), project: job.project, difficulty: d.difficulty ?? 'normal' } as const
    let made = await queueJob($, { ...spec, ...(d.playbook ? { playbook: d.playbook } : {}) })
    if (made.id === undefined && d.playbook) made = await queueJob($, spec)
    if (made.id !== undefined) {
      await patch($, made.id, j => ({ ...j, routine: { name: r.name, debugOf: job.id } }))
      await patch($, job.id, j => ({ ...j, routine: { ...j.routine!, debug: made.id } }))
      debug = ` jobdesk started debug job #${made.id} (read-only) with its report; its findings will wait for the owner.`
    }
  }
  const text = `↺ routine ${job.routine!.name} on ${job.project} ${what} (job #${job.id}): ${line}`
  await addLog($, 'fail', text.slice(0, 160), job.id)
  void $.ui.notify(text.slice(0, 300), { title: 'jobdesk routine' })
  return `jobdesk: ${text}.${debug}`
}

/** One line per routine for job_status and /foreman-routines: when it runs, and how it last went. */
async function routinesText($: $): Promise<string> {
  const all = await routinesOf($)
  if (all.length === 0) return ''
  const lines = await Promise.all(
    all.map(async ({ project, r }) => {
      const last = (await $.store.get(await routineKey($, project, r.name)).catch(() => undefined)) as { status: string; job: number; at: number } | undefined
      return `${project}/${r.name} daily at ${r.at}${r.playbook ? ` (playbook ${r.playbook})` : ''}: ${last ? `last ${last.status} (job #${last.job}, ${dayKey(last.at)})` : 'not run yet'}`
    }),
  )
  return `Routines (jobdesk runs them by itself; red starts a debug job): ${lines.join(' · ')}`
}

/** The last commit of a job's branch, read when it ends: a worker or the owner may delete the branch before the next outcome check. */
async function tipOf($: $, tree: NonNullable<Job['worktree']>): Promise<string | undefined> {
  const r = await $.process.run(['git', '-C', tree.path, 'rev-parse', 'HEAD'], { timeoutMs: 30_000 }).catch(() => undefined)
  const sha = r?.exitCode === 0 ? r.stdout.trim() : ''
  return COMMIT.test(sha) && sha !== tree.base ? sha : undefined
}

/** What a worker wrote ahead of its <job-input> block, without the blocks jobdesk reads apart: findings, a plan in full. */
function beforeGate(text: string): string {
  const at = text.lastIndexOf('<job-input')
  const head = (at >= 0 ? text.slice(0, at) : '')
    .replace(/<project-knowledge>[\s\S]*?<\/project-knowledge>/g, '')
    .replace(/<knowledge-note>[\s\S]*?<\/knowledge-note>/g, '')
    .replace(/<retro-proposals>[\s\S]*?<\/retro-proposals>/g, '')
    .trim()
  return head.length > 4000 ? `${head.slice(0, 4000)}…` : head
}

/** What a job changed in its worktree since its base: commits and files, short. */
async function changesIn($: $, tree: NonNullable<Job['worktree']>): Promise<string> {
  const git = (argv: string[]) => $.process.run(['git', '-C', tree.path, ...argv], { timeoutMs: 30_000 }).catch(() => undefined)
  const log = await git(['log', '--oneline', `${tree.base}..HEAD`])
  const stat = await git(['diff', '--stat', tree.base])
  const loose = await git(['status', '--short'])
  const commits = log?.stdout.trim().split('\n').filter(Boolean) ?? []
  const files = stat?.stdout.trim().split('\n').filter(Boolean) ?? []
  const untracked = (loose?.stdout.trim().split('\n') ?? []).filter(l => l.startsWith('??'))
  if (!commits.length && !files.length && !untracked.length) return `Branch ${tree.branch}: no changes.`
  return [
    `Branch ${tree.branch} (worktree ${tree.path.replace(/^.*\/\.claude\//, '~/.claude/')}):`,
    commits.length ? `${commits.length} commit${commits.length === 1 ? '' : 's'}: ${commits.slice(0, 5).join(' · ')}` : '',
    ...files.slice(-12),
    untracked.length ? `untracked: ${untracked.map(l => l.slice(3)).slice(0, 8).join(', ')}` : '',
  ]
    .filter(Boolean)
    .join('\n')
}

// ---- the toolbox bridge for Copilot workers

/**
 * Prepares the bridge for one Copilot run: the read tools it offers and the
 * MCP config that has Copilot start it. Copilot runs its tool calls itself,
 * out of the mod's hooks, so the bridge hands each toolbox call back here,
 * where it runs as a Claude worker's would. Undefined when there is nothing
 * to offer or no place for the socket.
 */
async function openBridge($: $, job: Job, tb: Toolbox): Promise<{ socket: string; config: string; tools: string } | undefined> {
  if (!tb.tools.some(t => t.access === 'read')) return undefined
  // A Unix socket's path has room for about 100 bytes: a leader repo deep in the tree uses a short private folder.
  const local = `${await dataDir($)}/run`
  const dir = `${local}/job-${job.id}.sock`.length <= 100 ? local : `/tmp/jobdesk-${hash(local)}`
  const socket = `${dir}/job-${job.id}.sock`
  try {
    await $.process.run(['mkdir', '-p', '-m', '700', dir], { timeoutMs: 10_000 })
    const tools = `${dir}/job-${job.id}-tools.json`
    const config = `${dir}/job-${job.id}-mcp.json`
    const offered = tb.tools
      .filter(t => t.access === 'read' && (!t.project || t.project === job.project))
      .map(t => ({ name: TOOL_PREFIX + t.name, description: `[jobdesk toolbox · ${t.category ?? t.type}] ${t.description}`, inputSchema: schemaOf(t) }))
    await $.fs.write(tools, JSON.stringify(offered))
    await $.fs.write(config, bridgeConfig(`${$.plugin.root}/bin/jobdesk-bridge`, socket, tools))
    return { socket, config, tools }
  } catch (error) {
    await addLog($, 'cred', `⚿ no toolbox for Copilot job #${job.id}: ${String(error).slice(0, 60)}`, job.id)
    return undefined
  }
}

/** One toolbox call from a Copilot worker, under a Claude worker's rules: read tools only, the credential policy, redaction. */
async function bridgeCall($: $, id: number, name: string, input: Record<string, unknown>): Promise<{ text: string; isError?: boolean }> {
  const tool = (await read($, toolbox)).tools.find(t => TOOL_PREFIX + t.name === name)
  if (!tool) return { text: `There is no toolbox tool ${name}.`, isError: true }
  if (tool.access !== 'read') {
    return { text: `${name} acts outside this machine, which is the owner's call. Ask with <job-input type="question">.`, isError: true }
  }
  await patch($, id, j => ({ ...j, toolsUsed: { ...j.toolsUsed, [name]: (j.toolsUsed?.[name] ?? 0) + 1 } }))
  const job = (await read($, jobs)).find(j => j.id === id)
  if (tool.project && tool.project !== job?.project) return { text: `${name} belongs to the project ${tool.project}, not this job's.`, isError: true }
  return { text: redact(await runTool($, tool, input, await toolCwd($, tool, { ...input, job: id })), secrets) }
}

/** Answers the bridge's calls while the Copilot run lives: long polls over its socket. */
async function serveBridge($: $, id: number, socket: string, isAlive: () => boolean): Promise<void> {
  const url = 'http://jobdesk'
  while (isAlive()) {
    let res: { status: number; text: string }
    try {
      res = await $.http.fetch(`${url}/next`, { socketPath: socket })
    } catch {
      // Copilot hasn't started the bridge yet, or has ended it.
      await $.clock.sleep(500)
      continue
    }
    if (res.status !== 200) {
      if (res.status !== 204) await $.clock.sleep(500)
      continue
    }
    let call: { id: string; tool: string; arguments?: Record<string, unknown> }
    try {
      call = JSON.parse(res.text)
    } catch {
      continue
    }
    const answer = await bridgeCall($, id, call.tool, call.arguments ?? {}).catch(error => ({ text: `jobdesk failed: ${String(error)}`, isError: true }))
    await $.http
      .fetch(`${url}/result`, { method: 'POST', socketPath: socket, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: call.id, ...answer }) })
      .catch(() => undefined)
  }
}

/** A worker's progress note: the live line on its card, the log, and the retro record. */
async function noteJob($: $, id: number, phase: string, note: string): Promise<Job | undefined> {
  const line = [phase, note].filter(Boolean).join(': ')
  const known = phase && (await read($, jobs)).find(j => j.id === id)?.phases.some(p => p.name === phase)
  const job = await patch($, id, j => ({ ...j, ...(known ? { phaseNow: phase } : {}), note: line, notes: [...(j.notes ?? []), line.slice(0, 160)].slice(-8) }))
  if (job) await addLog($, 'note', [phase, note].filter(Boolean).join(' · ').slice(0, 90), id)
  return job
}

type NewJob = {
  kind: KindName
  title: string
  task: string
  runner?: Runner | 'auto'
  model?: string
  difficulty?: Difficulty
  retroOf?: number[]
  force?: boolean
  after?: number[]
  project?: string
  /** A playbook of the project (or the leader's) to offer the worker. */
  playbook?: string
}

// ---- playbooks: how each one's jobs went, kept in the store per leader folder

async function playbookStats($: $): Promise<Record<string, PlaybookStats>> {
  return ((await $.store.get(`playbooks:${await $.session.cwd()}`).catch(() => undefined)) as Record<string, PlaybookStats> | undefined) ?? {}
}

/** Counts a playbook job's verdict. A failure ends its streak: its jobs are back at their own tier, and the next retro sees it. */
/** The playbooks a retro sees: each with its record and steps. */
async function playbooksText($: $, wf: Workflows, project: string | undefined): Promise<string> {
  const stats = await playbookStats($)
  const lines: string[] = []
  for (const pb of wf.playbooks ?? []) {
    const of = await playbookOwner($, project, pb.name)
    lines.push(`- ${playbookLine(pb, stats[statsKey(of, pb.name)])}${of ? '' : ' [the leader\'s, for every project]'}\n  ${pb.steps.map((s, i) => `${i + 1}. ${s}`).join(' ')}`)
  }
  return lines.join('\n') || '(none)'
}

/** The project whose own playbook `name` is, for a job on `project`; undefined when it is the leader's. */
async function playbookOwner($: $, project: string | undefined, name: string): Promise<string | undefined> {
  const p = project ? (await read($, projects))[project] : undefined
  return p?.workflows?.playbooks?.some(b => b.name === name) ? project : undefined
}

async function countPlaybook($: $, job: Job, verdict: 'worked' | 'failed'): Promise<void> {
  const key = statsKey(job.playbook!.of, job.playbook!.name)
  const all = await playbookStats($)
  const was = proven(all[key])
  const now = counted(all[key], verdict)
  await $.store.set(`playbooks:${await $.session.cwd()}`, { ...all, [key]: now })
  if (verdict === 'failed') await addLog($, 'retro', `▤ playbook ${job.playbook!.name} did not work out on #${job.id}${was ? ': its jobs are back at their own model tier' : ''}; the next retro sees it`, job.id)
  else if (proven(now) && !was) await addLog($, 'retro', `▤ playbook ${job.playbook!.name} worked ${now.streak} times in a row: its jobs now run a model tier down`, job.id)
  await registerStartTool($)
}

/** Creates a job: a retro starts at once; any other job joins the queue, which starts it when it can. Returns its number. */
async function queueJob($: $, o: NewJob): Promise<{ id?: number; text: string }> {
  const { kind, title, task, runner: requested = 'auto', model, retroOf, force = false, after = [], project } = o
  const all = await read($, projects)
  if (project !== undefined && !all[project]) {
    return { text: `There is no project ${project}. Projects: ${Object.keys(all).join(', ') || 'none yet (project_add adds one)'}.` }
  }
  if (project && all[project]!.missing) return { text: `The project ${project}'s folder ${all[project]!.path} is not there.` }
  // A runner the owner turned off takes no job, even one asked of it by name.
  if (requested !== 'auto' && offRunners(await read($, settings)).includes(requested)) {
    return { text: `${requested === 'copilot' ? 'Copilot' : 'Claude'} is turned off in local/config.json ("${requested}": { "enabled": false }). Start the job with runner auto.` }
  }
  const wfNow = await workflowsFor($, project)
  const kinds = kindsOf(wfNow)
  const def = kind === 'retro' ? RETRO_KIND : kind === 'onboarding' ? ONBOARD_KIND : kinds[kind]
  if (!def) return { text: `Unknown kind "${kind}". Kinds: ${Object.keys(kinds).join(', ')}.` }
  // A proven playbook's jobs run a model tier down; a new or failing one's at their own.
  // job_status names playbooks as "project/name": either form finds it.
  const wanted = o.playbook?.includes('/') ? o.playbook.slice(o.playbook.lastIndexOf('/') + 1) : o.playbook
  const pb = wanted ? (wfNow.playbooks ?? []).find(p => p.name === wanted) : undefined
  if (o.playbook && !pb) return { text: `There is no playbook ${o.playbook}${project ? ` for ${project}` : ''}. Playbooks: ${(wfNow.playbooks ?? []).map(p => p.name).join(', ') || 'none yet (retros propose them)'}.` }
  const of = pb ? await playbookOwner($, project, pb.name) : undefined
  const playbook = pb ? { playbook: { name: pb.name, ...(of ? { of } : {}), ...(proven((await playbookStats($))[statsKey(of, pb.name)]) ? { lowered: true } : {}) } } : {}
  const known = new Set((await read($, jobs)).map(j => j.id))
  const unknown = after.filter(id => !known.has(id))
  if (unknown.length) return { text: `There is no job ${unknown.map(id => `#${id}`).join(', ')} to wait for.` }
  const now = await $.clock.now()
  const where = project ? { project } : {}
  if (kind === 'retro') {
    const job = await addJob($, { kind, title, task, phases: def.phases, runner: 'claude', status: 'running', retroOf, ...where }, now)
    await addLog($, 'retro', `started retro: ${title}`, job.id)
    void $.ui.open({ id: PANE, title: 'Jobs' })
    return { id: job.id, text: await spawnRun($, job, '') }
  }
  // A proven playbook's job skips its plan approval: the plan is the recipe that worked three times in a row.
  // Its review gates stay, and so does an operation's confirmation of the commands it runs in the owner's checkout.
  const skipsPlan = 'playbook' in playbook && playbook.playbook.lowered === true && !IN_CHECKOUT.has(kind)
  const phases = skipsPlan ? def.phases.map(p => (p.gate === 'plan-approval' ? (({ gate: _g, ...rest }) => rest)(p) : p)) : def.phases
  const job = await addJob($, { kind, title, task, phases, runner: requested === 'auto' ? 'claude' : requested, model, ...(o.difficulty ? { difficulty: o.difficulty } : {}), status: 'queued', after, request: { runner: requested, force }, ...where, ...playbook }, now)
  void $.ui.open({ id: PANE, title: 'Jobs' })
  const provenNote = skipsPlan ? ` Playbook ${pb!.name} is proven: no plan approval, a model tier down; its review still waits for the owner.` : ''
  if (skipsPlan) await addLog($, 'retro', `▤ playbook ${pb!.name} is proven: job #${job.id} skips its plan approval`, job.id)
  const said = await pump($, job.id)
  return { id: job.id, text: `${said ?? `Job #${job.id} (${kind}${project ? ` on ${project}` : ''}) is queued: ${(await read($, jobs)).find(j => j.id === job.id)?.note ?? 'waiting'}.`}${provenNote}` }
}

async function addJob($: $, fields: Omit<Job, 'id' | 'phase' | 'startedAt' | 'updatedAt' | 'history'>, now: number): Promise<Job> {
  let job: Job | undefined
  await update($, jobs, list => {
    const id = list.reduce((max, j) => Math.max(max, j.id), 0) + 1
    job = { ...fields, id, phase: 0, startedAt: now, updatedAt: now, history: [{ at: now, status: fields.status, phase: 0 }] }
    return [...list, job]
  })
  return job!
}

// One pass of the queue at a time: two passes could start the same job.
let pumping: Promise<string | undefined> = Promise.resolve(undefined)

/**
 * Starts every queued job that can start: its dependencies done, a runner with
 * budget (the spend limits pick it, now) and a free slot on that runner. One
 * whose dependency failed or was cancelled is cancelled too. Returns what
 * happened to job `id`, when that one started or was refused.
 */
function pump($: $, id?: number): Promise<string | undefined> {
  pumping = pumping.catch(() => undefined).then(() => pumpOnce($, id))
  return pumping
}

async function pumpOnce($: $, id?: number): Promise<string | undefined> {
  let said: string | undefined
  for (const queued of (await read($, jobs)).filter(j => j.status === 'queued')) {
    const all = await read($, jobs)
    const ready = readiness(queued, all)
    if ('broken' in ready) {
      const why = ready.broken.map(d => `#${d.id} ${d.status}`).join(', ')
      await patch($, queued.id, j => ({ ...j, status: 'cancelled', result: `not started: ${why}`, note: undefined }))
      $.ui.toast(`Job #${queued.id} not started: ${why}`)
      if (queued.id === id) said = `Job #${queued.id} was not started: ${why}.`
      continue
    }
    if ('waitsFor' in ready) {
      await noteQueued($, queued, `waits for ${ready.waitsFor.map(d => `#${d}`).join(', ')}`)
      continue
    }
    const now = await $.clock.now()
    const b = await read($, settings)
    const req = queued.request ?? { runner: queued.runner ?? 'claude' }
    const routed = routeOn(req.runner, req.force === true, b.cfg, b.ledger, now, offRunners(b))
    if (!routed.runner) {
      await noteQueued($, queued, 'waits: no runner has budget left')
      if (queued.id === id) said = `Job #${queued.id} is queued: ${routed.refused}`
      continue
    }
    // Two pools of workers: when the routed runner is full, the other takes the job if it has room.
    const free = { claude: slotsFor('claude', b.slots) - busy('claude', all), copilot: slotsFor('copilot', b.slots) - busy('copilot', all) }
    const spilled = spill(req.runner, req.force === true, routed.runner, b.cfg, b.ledger, now, offRunners(b), free)
    const runner = spilled ?? routed.runner
    if (free[runner] <= 0) {
      await noteQueued($, queued, `waits for a free ${runner} slot (${slotsFor(runner, b.slots)} running)`)
      continue
    }
    if (spilled) routed.note = `${routed.runner}'s ${slotsFor(routed.runner, b.slots)} slots are busy: the job goes to ${spilled}, on the model for its difficulty.`
    const next = (await patch($, queued.id, j => ({ ...j, runner, model: runner === 'copilot' ? copilotModelFor(j, b.copilot) : undefined, status: 'running', note: undefined })))!
    if (routed.note) await addLog($, 'leader', `$ ${routed.note}`.slice(0, 120), next.id)
    await addLog($, 'start', `started ${next.kind}${runner === 'copilot' ? ' on Copilot' : ''}: ${next.title}`, next.id)
    const started = await spawnRun($, next, '')
    if (queued.id === id) said = routed.note ? `${started}\nBudget: ${routed.note}` : started
    else void $.ui.toast(`▶ job #${next.id} started: ${next.title}`)
  }
  return said
}

async function noteQueued($: $, job: Job, note: string): Promise<void> {
  if (job.note !== note) await patch($, job.id, j => ({ ...j, note }))
}

/** Starts a retro over everything in the queue. */
async function startRetro($: $, project?: string): Promise<string> {
  // A retro is about one project's jobs (or the leader's own): what it learns goes to that project.
  const records = (await read($, queue)).filter(r => r.project === project)
  if (records.length === 0) return `The retro queue holds no finished jobs${project ? ` of ${project}` : ' outside a project'}.`
  const open = (await read($, jobs)).find(j => j.kind === 'retro' && !isEnded(j.status))
  if (open) return `Retro job #${open.id} is still open (${open.status}).`
  const wf = await workflowsFor($, project)
  const task = `Finished jobs in the retro queue (${records.length}), as jobdesk recorded them (times in ms):
${JSON.stringify(records, null, 1)}

Job kinds now in use:
${JSON.stringify(kindsOf(wf), null, 1)}

Guidance now in use:
${JSON.stringify(wf.guidance ?? {}, null, 1)}
${project ? `\nThe project's knowledge file now (its "## Learned" facts are the ones jobdesk added; skip facts it already has):\n${(await read($, projects))[project]?.knowledge ?? '(none yet)'}\n` : ''}

Gates: how the owner answered each, by kind and phase (asRecommended: approved with the recommended option, no note of their own):
${JSON.stringify(gateStats(records), null, 1)}

Auto-gates in use: ${JSON.stringify(wf.autoGates ?? [])}

Playbooks in use, with how their jobs went (each record's "playbook" names the one it was offered):
${await playbooksText($, wf, project)}

Repeated operations across these jobs (a command's shape, the jobs, how often, one real example):
${JSON.stringify(repeatedOps(records), null, 1)}

Toolbox now (name, layer, access, what it does):
${(await read($, toolbox)).tools.map(t => `- ${t.name} (${t.layer}, ${t.access}): ${t.description}`).join('\n') || '(empty)'}`
  return (await queueJob($, { kind: 'retro', title: `Retro of ${records.length} job${records.length === 1 ? '' : 's'}${project ? ` on ${project}` : ''}`, task, retroOf: records.map(r => r.job), project })).text
}

/** The owner accepted a retro: write the accepted proposals, empty its part of the queue. */
async function applyRetro($: $, job: Job, note: string): Promise<string> {
  const now = await $.clock.now()
  const leaderWf = await read($, workflows)
  const p = job.project ? (await read($, projects))[job.project] : undefined
  // A project's retro changes that project's workflows; lessons for the leader go to the leader's own.
  const wf = p ? (p.workflows ?? {}) : leaderWf
  const result0 = applyProposals(wf, kindsOf(await workflowsFor($, job.project)), job, now)
  const { applied, rejected } = result0
  let next = result0.next
  let leaderNext: Workflows | undefined
  if (p) {
    const added = (next.guidance?.leader ?? []).filter(r => !(wf.guidance?.leader ?? []).includes(r))
    next = { ...next, guidance: { ...next.guidance, leader: wf.guidance?.leader } }
    if (added.length) leaderNext = { ...leaderWf, guidance: { ...leaderWf.guidance, leader: [...(leaderWf.guidance?.leader ?? []), ...added] } }
  }
  const written: string[] = []
  // Facts a proposal drops that the knowledge file doesn't hold (as written): told, not counted as applied.
  const notFound: string[] = []
  if (applied.length > 0) {
    try {
      // New tools go to their layer's file: the repo's, or the owner's own.
      for (const layer of ['project', 'personal'] as const) {
        const tools = applied.filter(x => x.type === 'tool' && x.tool && x.layer === layer).map(x => x.tool!)
        if (tools.length === 0) continue
        const path = layer === 'project' && p ? `${await projectDir($, p.name)}/tools.json` : await layerPath($, 'personal')
        let file = await readToolFile($, path)
        for (const tool of tools) file = upsertTool(file, tool)
        await $.fs.write(path, `${JSON.stringify(file, null, 2)}\n`)
        written.push(layer === 'project' && p ? `projects/${p.name}/tools.json` : `${LOCAL}/tools.json`)
      }
      // A playbook a retro adds, changes or drops starts its record over: a changed recipe has proven nothing yet.
      const books = applied.filter(x => x.type === 'playbook' && x.playbook)
      if (books.length) {
        const stats = await playbookStats($)
        for (const b of books) delete stats[statsKey(job.project, b.playbook!.name)]
        await $.store.set(`playbooks:${await $.session.cwd()}`, stats)
      }
      // Accepted facts go into the project's knowledge.md, under its Learned heading.
      const facts = applied.filter(x => x.type === 'knowledge' && x.text)
      // A project never onboarded has no file yet: the facts start one, rather than being dropped while the retro says applied.
      if (p && facts.length) {
        const { md, dropped, missing } = applyKnowledge(p.knowledge ?? `# ${p.name}\n`, { add: facts.filter(f => !f.remove).map(f => f.text!), remove: facts.filter(f => f.remove).map(f => f.text!) })
        await $.fs.write(`${await projectDir($, p.name)}/knowledge.md`, md)
        await update($, projects, all => ({ ...all, [p.name]: { ...all[p.name]!, knowledge: md } }))
        written.push(`projects/${p.name}/knowledge.md`)
        if (dropped.length) await addLog($, 'retro', `↻ ${p.name}: Learned is full (${LEARNED_MAX}); the oldest made room: ${dropped.join(' · ')}`, job.id)
        notFound.push(...missing)
      }
      if (p) {
        await $.fs.write(`${await projectDir($, p.name)}/workflows.json`, `${JSON.stringify(next, null, 2)}\n`)
        written.unshift(`projects/${p.name}/workflows.json`)
        await update($, projects, all => ({ ...all, [p.name]: { ...all[p.name]!, workflows: next } }))
      }
      if (!p || leaderNext) {
        await $.fs.write(`${await $.session.cwd()}/${WF_FILE}`, `${JSON.stringify(leaderNext ?? next, null, 2)}\n`)
        written.unshift(WF_FILE)
        await saveLeaderGuidance($, leaderNext ?? next)
      }
    } catch (error) {
      return `Could not write ${written.length ? 'all files' : WF_FILE}: ${String(error)}.${written.length ? ` Written: ${written.join(', ')}.` : ''} The retro still waits.`
    }
    if (!p) await update($, workflows, () => next)
    if (leaderNext) await update($, workflows, () => leaderNext!)
    await registerStartTool($)
    if (applied.some(p => p.type === 'tool')) await loadToolbox($)
  }
  const covered = new Set(job.retroOf ?? [])
  await update($, queue, list => list.filter(r => !covered.has(r.job)))
  await saveQueue($)
  const unfound = notFound.length ? `; not in the knowledge file, so nothing dropped: ${notFound.map(f => `"${f.slice(0, 80)}"`).join(', ')}` : ''
  const result = applied.length
    ? `applied ${applied.length} of ${applied.length + rejected.length}: ${applied.map(p => p.title).join('; ')}${unfound}`
    : `nothing applied (${rejected.length} rejected)`
  await update($, jobs, list => list.map(j => (j.id === job.id ? { ...j, answers: [...(j.answers ?? []), answerOf(j, now, 'apply', undefined, note)] } : j)))
  await patch($, job.id, j => ({ ...j, status: 'done', phase: j.phases.length, ask: undefined, result }))
  await addLog($, 'retro', `↻ retro ${result}${written.length ? ` → ${written.join(', ')}` : ''}`, job.id)
  $.ui.toast(`↻ retro: ${result}`)
  return `Retro job #${job.id}: ${result}.${written.length ? ` Written to ${written.join(', ')} in the leader's repo.` : ''}`
}

type Decision = 'approve' | 'changes' | 'answer' | 'close' | 'cancel'

/** The owner accepted an onboarding job's draft: it becomes the project's knowledge.md, and the job is done. */
async function acceptKnowledge($: $, job: Job, picked: Option | undefined, text: string): Promise<string> {
  const p = job.project ? (await read($, projects))[job.project] : undefined
  if (!p || !job.knowledgeDraft) return `Job #${job.id} has no knowledge file to save: choose an option that sends it back.`
  const now = await $.clock.now()
  // The facts earlier retros added stay: the draft replaces what the file says, not what was learned since.
  const knowledge = p.knowledge ? applyKnowledge(job.knowledgeDraft, { add: learnedFacts(p.knowledge), remove: [] }).md : job.knowledgeDraft
  await $.fs.write(`${await projectDir($, p.name)}/knowledge.md`, knowledge)
  // The commit it was written against: the next check measures how far the code has moved from it.
  const knowledgeAt = (await headOf($, p.path)) ?? p.knowledgeAt
  await saveProject($, { ...p, onboarding: 'done', knowledgeAt })
  await update($, projects, all => ({ ...all, [p.name]: { ...all[p.name]!, knowledge, onboarding: 'done' as const, knowledgeAt, stale: undefined } }))
  const lines = knowledge.split('\n').length
  await update($, jobs, list => list.map(j => (j.id === job.id ? { ...j, answers: [...(j.answers ?? []), answerOf(j, now, 'approve', picked, text)] } : j)))
  await patch($, job.id, j => ({ ...j, status: 'done', phase: j.phases.length, ask: undefined, result: `knowledge of ${p.name} saved: projects/${p.name}/knowledge.md, ${lines} lines` }))
  $.ui.toast(`✓ ${p.name}: knowledge saved`)
  await pump($)
  return `Saved projects/${p.name}/knowledge.md (${lines} lines): every job on ${p.name} starts with it.`
}

function answerOf(job: Job, at: number, decision: string, option?: Option, text?: string, auto = false): Answer {
  const gate = segment(job.phases, job.phase).at(-1)?.name ?? ''
  const answer: Answer = { at, gate: job.ask?.type ?? 'question', phase: gate, decision }
  if (option) answer.option = option.label
  if (option?.recommended) answer.recommended = true
  if (auto) answer.auto = true
  if (text?.trim()) answer.text = text.trim().slice(0, 300)
  return answer
}

/**
 * The owner's answer to a job that waits: from the pane, or relayed by the
 * leader. `option` (1-based) picks one of the job's options: it decides
 * approve or not by itself, and `text` rides along as a note.
 */
/** The owner's last message in the chat, as typed: what the leader relays a decision from. */
let ownerSaid = ''

/** The owner's own words for a job: their last message, when it names the job or only this one waits. */
function ownerWordsFor(job: Job, waiting: number): string {
  const said = ownerSaid.trim()
  if (!said) return ''
  const names = new RegExp(`(#|\\bjob\\s*)${job.id}\\b`, 'i').test(said)
  return names || waiting <= 1 ? said.slice(0, 600) : ''
}

async function answerJob($: $, id: number, decision: Decision, text = '', option?: number, auto = false): Promise<string> {
  const job = (await read($, jobs)).find(j => j.id === id)
  if (!job) return `There is no job #${id}.`
  if (decision === 'cancel') {
    if (isEnded(job.status)) return `Job #${id} is already ${job.status}.`
    live.get(id)?.()
    live.delete(id)
    await patch($, id, j => ({ ...j, status: 'cancelled', ask: undefined }))
    $.ui.toast(`Job #${id} cancelled`)
    await addLog($, 'answer', 'cancelled by the owner', id)
    await pump($)
    return `Job #${id} cancelled.`
  }
  if (job.status !== 'needs-input' || !job.ask || (!job.agentId && job.runner !== 'copilot' && !job.restored)) return `Job #${id} is not waiting for input (it is ${job.status}).`
  if (job.kind === 'retro' && decision === 'approve') return applyRetro($, job, text)
  if (decision === 'close') {
    // The owner is done with it: no worker runs again to say so. What it last reported is the result.
    const result = (job.ask.before ? `${job.ask.before}\n` : '') + job.ask.text
    const now = await $.clock.now()
    await patch($, id, j => ({ ...j, status: 'done', ask: undefined, result: result.slice(0, 1500), answers: [...(j.answers ?? []), answerOf(j, now, decision, undefined, text, false)] }))
    await addLog($, 'answer', `owner: closed${text.trim() ? ` · ${text.trim().slice(0, 60)}` : ''}`, id)
    $.ui.toast(`✓ job #${id} closed`)
    await pump($)
    return `Job #${id} closed: no worker ran again.`
  }

  let picked: Option | undefined
  if (option !== undefined && job.kind !== 'retro') {
    const opts = choices(job.ask)
    picked = opts[option - 1]
    if (!picked) return `Job #${id} has no option ${option}. Its options: ${opts.map((o, i) => `${i + 1}. ${o.label}`).join('; ')}.`
    decision = picked.approve ? 'approve' : job.ask.type === 'question' ? 'answer' : 'changes'
  }
  if (job.kind === 'onboarding' && decision === 'approve') return acceptKnowledge($, job, picked, text)
  const own = auto ? '' : ownerWordsFor(job, (await read($, jobs)).filter(j => j.status === 'needs-input').length)
  const said = [
    picked ? `The owner chose: "${picked.label}"${picked.detail ? ` (${picked.detail})` : ''}.` : '',
    text.trim() ? `${picked ? "Owner's note" : 'The owner wrote'}: ${text.trim()}` : '',
    own && own !== text.trim() ? `The owner's own message, as they typed it: "${own}". Where the leader's relay above differs from it, the owner's words win.` : '',
  ]
    .filter(Boolean)
    .join('\n')
  let next = job
  let prompt: string
  if (decision === 'approve') {
    next = { ...job, phase: afterGate(job.phases, job.phase) }
    prompt = `The owner approved (${job.ask.type}).${said ? `\n${said}` : ''}\n\n${describeRun(next)}`
  } else if (decision === 'changes') {
    prompt = `The owner does not approve yet (${job.ask.type}):\n${said || '(no details given)'}\n\nRework the current run and ask again.\n${describeRun(job)}`
    // Sent back: a playbook job that ran a tier down goes back up for the rework.
    if (job.playbook?.lowered) {
      await patch($, id, j => ({ ...j, playbook: { ...j.playbook!, lowered: undefined } }))
      await addLog($, 'retro', `▤ sent back: job #${id} leaves playbook ${job.playbook.name}'s lower tier`, id)
    }
  } else {
    prompt = `The owner answers your question:\n${said}\n\nContinue.\n${describeRun(job)}`
  }
  const now = await $.clock.now()
  await update($, jobs, list => list.map(j => (j.id === id ? { ...j, answers: [...(j.answers ?? []), answerOf(j, now, decision, picked, text, auto)] } : j)))
  const handoff = `\n- ${job.ask.type} asked of the owner: ${job.ask.text}\n- The owner's decision: ${decision}${said ? `: ${said.replace(/\n/g, ' ')}` : ''}`
  await addLog($, 'answer', `${auto ? '⏩ auto-gate' : 'owner'}: ${picked ? `“${picked.label}”` : decision}${text.trim() ? ` · ${text.trim().slice(0, 60)}` : ''}`, id)
  // A job from an earlier session has no worker left to fork: a fresh one starts with the handoff.
  // So does one whose worker's context grew large: re-sending it all would cost more than a short handoff.
  const size = job.agentId ? ((await $.agent.list().catch(() => [])).find(a => a.id === job.agentId)?.tokenCount ?? 0) : 0
  const tooBig = FORK.maxTokens > 0 && size > FORK.maxTokens
  if (tooBig) await addLog($, 'note', `fresh worker: the last one held ${k(size)} tokens`, id)
  const forkOf = job.restored || tooBig ? undefined : job.agentId
  const resumed = job.restored ? { ...next, restored: undefined, session: undefined } : next
  if (job.restored) await update($, jobs, list => list.map(j => (j.id === id ? { ...j, restored: undefined } : j)))
  // Without a fork, the fresh worker's first prompt carries the handoff under its heading.
  const started = await spawnRun($, resumed, job.restored ? `${handoff}\n\n${prompt}` : prompt, forkOf, forkOf ? handoff : `\n\nEarlier runs of this job, in short:${handoff}`)
  return `${decision === 'approve' ? 'Approved' : 'Sent'} for job #${id}. ${started}`
}

/** Toggles one retro proposal between accepted and rejected. */
async function toggleProposal($: $, id: number, proposal: string): Promise<void> {
  await update($, jobs, list =>
    list.map(j => {
      if (j.id !== id) return j
      const p = j.proposals?.find(x => x.id === proposal)
      if (!p) return j
      const isOn = j.picks?.[proposal] ?? p.recommended
      return { ...j, picks: { ...j.picks, [proposal]: !isOn } }
    }),
  )
  $.ui.invalidate('ui.render')
}

const DIFFICULTY_PARAM = {
  type: 'string',
  enum: ['simple', 'normal', 'hard'],
  description:
    "How hard the job is; it picks a Claude worker's model. simple (haiku, cheapest): a check, a lookup, a one-line or clearly specified fix. normal (sonnet): a usual bug fix or feature in known code. hard (opus, about twice sonnet's price): unclear causes, design choices, changes across many files. Pick the lowest that will do the job well.",
}

async function registerStartTool($: $): Promise<void> {
  const wf = await read($, workflows)
  const all = await read($, projects)
  // Every kind in use: the leader's and each project's own.
  const kinds = Object.values(all).reduce((acc, p) => ({ ...acc, ...p.workflows?.kinds }), kindsOf(wf))
  const names = Object.keys(kinds)
  const projectNames = Object.keys(all).sort()
  const projectParam = projectNames.length
    ? { project: { type: 'string', enum: projectNames, description: `The project the job works on: ${projectNames.map(n => `${n}${all[n]!.about ? ` (${all[n]!.about!.slice(0, 60)})` : ''}`).join('; ')}. Leave it out only for work on the leader's own folder.` } }
    : {}
  // The leader's lessons ride on this tool too: its description reaches the leader even where
  // another plugin's prompt.compose hook keeps jobdesk's system prompt section out.
  const learned = wf.guidance?.leader ?? []
  // The playbooks retros saved, the leader's and each project's, with how their jobs went.
  const stats = await playbookStats($)
  const books = [
    ...(wf.playbooks ?? []).map(pb => playbookLine(pb, stats[statsKey(undefined, pb.name)])),
    ...Object.values(all).flatMap(p => (p.workflows?.playbooks ?? []).map(pb => playbookLine(pb, stats[statsKey(p.name, pb.name)], p.name))),
  ]
  const playbookParam = books.length
    ? { playbook: { type: 'string', description: `A playbook to offer the worker, when the job fits one: a recipe that worked here before, which the worker may follow or adapt. Its project's own, or the leader's for any project. ${books.join('; ')}.` } }
    : {}
  await $.tool.register({
    name: 'job_start',
    isDeferred: false,
    description: `Start a delegated job run by a worker in the background. Kinds: ${names.map(k => `${k} (${kinds[k]!.about}; ${kinds[k]!.phases.map(p => p.name + (p.gate ? '⏸' : '')).join(' → ')})`).join('; ')}. ⏸ phases wait for the owner, who answers in the Jobs pane. The runner follows the owner's spend limits for Claude and Copilot (job_status shows them). Returns the job number.${learned.length ? ` What the owner's retros taught about delegating (advice; your judgement comes first): ${learned.map(r => `(${r})`).join(' ')}` : ''}`,
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: names },
        title: { type: 'string', description: 'A few words' },
        task: { type: 'string', description: 'Everything the worker needs to know' },
        runner: {
          type: 'string',
          enum: ['auto', 'claude', 'copilot'],
          description: "auto (default): jobdesk picks by the owner's spend limits. claude: a subagent of this session. copilot: GitHub Copilot CLI as a separate process. A runner near its limit hands the job to the other.",
        },
        force: { type: 'boolean', description: 'Only when the owner asked for this runner in spite of its spend limit: run it there anyway.' },
        difficulty: DIFFICULTY_PARAM,
        model: { type: 'string', description: 'For copilot: the model to run on. Leave it out for the default (auto: Copilot picks one the plan offers); name one only when the owner asks' },
        after: { type: 'array', items: { type: 'number' }, description: 'Job numbers that must be done first: the job waits in the queue and starts by itself' },
        ...projectParam,
        ...playbookParam,
      },
      required: ['kind', 'title', 'task', 'difficulty'],
    },
  })
  await $.tool.register({
    name: 'jobs_start',
    isDeferred: false,
    description: `Start several jobs in one call: a plan. Each is queued and starts by itself when the jobs it waits for are done and its runner has a free slot (the owner sets how many run at once); runners follow the spend limits. Use this instead of several job_start calls. Kinds: ${names.join(', ')}.`,
    inputSchema: {
      type: 'object',
      properties: {
        jobs: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              kind: { type: 'string', enum: names },
              title: { type: 'string' },
              task: { type: 'string' },
              runner: { type: 'string', enum: ['auto', 'claude', 'copilot'] },
              difficulty: DIFFICULTY_PARAM,
              after: { type: 'array', items: { type: 'number' }, description: 'Existing job numbers to wait for' },
              afterItems: { type: 'array', items: { type: 'number' }, description: 'Positions in this list (1 = the first) to wait for' },
              ...projectParam,
              ...playbookParam,
            },
            required: ['kind', 'title', 'task', 'difficulty'],
          },
        },
      },
      required: ['jobs'],
    },
  })
}

/** The leader's own rules, added to its system prompt with what retros taught it. */
// ./foreman appends this file to the leader's system prompt at its next start. A prompt.compose hook of this mod is
// passed over beside the built-in cc-plugin-sec-default, a guard this mod does not try to get past; the launcher's
// --append-system-prompt is the owner's own way in. Written at each start and whenever a retro changes the leader's rules.
async function saveLeaderGuidance($: $, wf: Workflows): Promise<void> {
  await $.fs.write(`${await $.session.cwd()}/${LOCAL}/leader-guidance.md`, leaderSection(wf)).catch(() => undefined)
}

function leaderSection(wf: Workflows): string {
  const learned = wf.guidance?.leader ?? []
  return `# jobdesk (for the lead session; jobdesk workers ignore this)
- Keep each reply short and specific: the owner reads your replies in the chat, not a log. Start with one label that says what the reply is: [decide] (a choice the owner must make), [job #N] (a job's state), [done] (finished, with what changed), [warn] (a failure or a risk), or [info]. Then the facts, in one to three lines, one line per job when there are several. No thinking aloud, no account of your own steps, no recap of earlier turns, and no list of what you could do next unless asked. Leave out notices from Claude Code or its plugins unless they stop the owner's work. For example: "[info] Nothing running or waiting. 2 finished jobs wait for a retro. Claude $4 of $20 today."
- You only delegate: every look into code, logs or files, every command, check and fix is a job for a worker, however small${LEAD.delegateOnly !== false ? ' (Read, Bash, Edit and the like are refused to you)' : ''}. A check, a run or a lookup ("is the nightly green?") is an execution job: it runs at once and reports, with no plan to approve, and it changes nothing. A change the owner asks for in their own checkout (merge a job's branch, tag, delete merged branches or worktrees, clean build output, bump a version) is an operation job: its worker lists the exact commands, the owner confirms them, and it runs them there. Give each job its difficulty, which picks the worker's model: simple (haiku, by far the cheapest) for a check, a lookup or a clear small fix; normal (sonnet) for a usual fix or feature; hard (opus) only for unclear causes, design choices or wide changes.
- You are a stateless leader: jobdesk keeps every job, decision and the queue, and ${T('job_status')} reads it all back at any time. Do not carry job details in your answers or memory; after an idle compaction, call ${T('job_status')} to pick up where things stand. What you remember of a job goes stale within minutes: call ${T('job_status')} in the same turn before you tell the owner what a job is doing or waits for.
- When the owner must decide something, ask with the AskUserQuestion tool rather than in prose: 2-4 options, the one you recommend first with "(Recommended)" in its label, each with a one-line trade-off. The owner can always type their own answer.
- When the owner asks what a waiting job is about (its plan, findings, a draft it wrote), call ${T('job_status')} with job: N, which returns all of it, and answer from that. Never start a job to find what jobdesk holds; the owner can also type /foreman-show N.
- Say only what a job reported or ${T('job_status')} shows. A guess of yours is marked as one ("my guess: …") and is never put as a finding or relayed to a worker as fact.
- When the owner asks about a job that waits, show its options from ${T('job_status')} (★ marks the worker's recommendation) the same way, and pass the pick to ${T('job_answer')} as \`option\`, with any words of their own as \`text\`. The pick is the owner's: a plain "go", "yes" or "approve" means the ★ option; any other option only when the owner names it. If you think another option is better, say why and ask; do not answer with it. Relay the pick as the owner made it: never turn it into another decision, and never add conditions they did not give. A question from the owner ("what is #3 asking?") is answered to them, never relayed to the job. When the owner is done with a waiting job (a report they have read, a conclusion), use decision close: it ends without another worker run.
- Never ask the owner to paste a secret into the chat, and never read one out. Toolbox tools get credentials from the jobdesk credential store by themselves; ${T('cred_status')} lists what is stored and what is missing. To add one, the owner runs, in a terminal of their own: python3 <jobdesk>/bin/jobdesk-cred set NAME (the exact command is in /foreman-cred).
${copilotOn ? '' : '- Copilot is turned off in this setup (local/config.json "copilot": { "enabled": false }): every job runs on Claude. Never pass runner copilot, and never offer Copilot as a way around a limit.\n'}- The owner has spend limits for Claude and for Copilot. Start jobs with runner auto (the default) and jobdesk picks the runner by them: when one is near its limit, jobs go to the other.${copilotOn ? " Claude and Copilot are two pools of the same workers: a job on either runs on the model for its difficulty, and when one pool's slots are busy, jobdesk starts the next job on the other if it has room." : ''} Pass runner and force: true only when the owner asks for a runner in spite of its limit. When job_start says no runner has budget left, ask the owner. ${T('job_status')} shows where each stands; keep your own turns short when Claude is near its limit. On a subscription, ${T('job_status')} also shows its 5-hour and 7-day windows: past 80%, tell the owner once with [warn], and suggest ${copilotOn ? 'Copilot or ' : ''}fewer Claude jobs.
- Jobs that change code run in a git worktree and branch of their own (jobdesk/job-N-…); their results name the branch. Merging is the owner's call: tell them the branch, and merge it only when they ask, with an operation job.
- Plan several jobs in one ${T('jobs_start')} call, with afterItems for the order; jobdesk queues them and starts each when it can, so you need not wait or poll.
- You lead work on the owner's projects on disk; ${T('job_status')} lists them. Give every job its project: its worker runs in that project's folder (or a worktree of it) and starts with the project's facts and knowledge. To add a project the owner names, call ${T('project_add')}: an onboarding job then studies it. When the owner asks for a new project, call it with create: true, a name and what it is for.
- Finished jobs go to a retro queue. When the owner asks for a retro, call ${T('retro_run')} with the project; its proposals wait for the owner in the Jobs pane.
- The jobdesk toolbox (${T(TOOL_PREFIX)}* tools: GitHub, Jira and the project's and owner's own) does common operations in one call: workers use them: name the useful ones in a job's task. Use a read tool yourself only to frame a job (a PR or issue the owner names), never to do it. A "write" tool acts outside this machine: ask the owner first.${learned.length ? `\n\nWhat earlier retros taught (advice, not rules: where one does not fit, say so and do what the owner needs):\n${learned.map(r => `- ${r}`).join('\n')}` : ''}`
}

function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.round(s / 60)}m`
  return `${Math.round(s / 360) / 10}h`
}

/** One job in full, for the owner (/foreman-show) and the leader (job_status job): nothing cut, nothing a worker must look up. */
function showJob(j: Job | undefined, id: number): string {
  if (!j) return `There is no job #${id}.`
  const opts = j.ask && j.kind !== 'retro' ? choices(j.ask) : []
  return [
    `#${j.id} ${j.project ? `[${j.project}] ` : ''}${j.kind} "${j.title}": ${j.status}`,
    `  ${chain(j)}`,
    j.ask?.before ? `\nWhat the worker wrote before the gate:\n${j.ask.before}` : '',
    j.ask ? `\nWaits for ${j.ask.type}:\n${j.ask.text}` : '',
    ...opts.map((o, i) => `  ${i + 1}. ${o.label}${o.recommended ? ' ★ recommended' : ''}${o.approve ? ' (approves)' : ''}${o.detail ? ` — ${o.detail}` : ''}`),
    ...(j.status === 'needs-input' && j.proposals
      ? ['\nProposals ([x] = accepted as things stand):', ...j.proposals.map(p => `  [${(j.picks?.[p.id] ?? p.recommended) ? 'x' : ' '}] ${p.id} ${p.title}${p.recommended ? ' ★' : ''}: ${proposalLine(p)}\n      why: ${p.why} (jobs ${p.evidence.join(', ')})`)]
      : []),
    j.knowledgeDraft && j.status === 'needs-input' ? `\nThe knowledge file it drafted:\n${j.knowledgeDraft}` : '',
    j.result ? `\nResult:\n${j.result}` : '',
    j.outcome ? `\nOutcome: ${describeOutcome(j.outcome, j.updatedAt)}` : '',
    j.worktree ? `\nBranch ${j.worktree.branch} (worktree ${j.worktree.path})` : '',
  ]
    .filter(Boolean)
    .join('\n')
}

/** The subscription's rate-limit windows, when the session reports them: what actually stops Claude jobs. */
async function windowsLine($: $): Promise<string> {
  const limits = (await $.session.usage().catch(() => undefined))?.rateLimits ?? []
  if (limits.length === 0) return ''
  const high = limits.some(l => l.percentUsed >= WINDOW_WARN)
  return `Subscription windows: ${limits.map(l => `${l.kind} ${Math.round(l.percentUsed)}% used`).join(' · ')}${high ? ' (near the limit: tell the owner once, and keep Claude jobs and your own turns few)' : ''}`
}
const WINDOW_WARN = 80

/** The highest level each window was warned at, so each crossing is told once; a window that resets is told again. */
const windowWarned = new Map<string, number>()

/**
 * Tells the owner itself, not through the leader's rules (day 7: past 80%, the leader said nothing), when a
 * subscription window crosses 80% and again at 95%: a toast, a line in the session log and a notification.
 */
async function warnWindows($: $): Promise<void> {
  for (const l of (await $.session.usage().catch(() => undefined))?.rateLimits ?? []) {
    const level = [95, WINDOW_WARN].find(t => l.percentUsed >= t) ?? 0
    const told = windowWarned.get(l.kind) ?? 0
    if (level <= told) {
      if (level < told) windowWarned.set(l.kind, level)
      continue
    }
    windowWarned.set(l.kind, level)
    const text = `⚠ Claude's ${l.kind.replace('_', '-')} window is ${Math.round(l.percentUsed)}% used: keep Claude jobs few${copilotOn ? ', or send them to Copilot' : ''}`
    $.ui.toast(text)
    await addLog($, 'leader', text)
    void $.ui.notify(text, { title: 'jobdesk' })
  }
}

/** Each playbook's record, so the owner and the leader can tell whether it is proven yet. */
async function playbooksLine($: $): Promise<string> {
  const stats = await playbookStats($)
  const books = [
    ...((await read($, workflows)).playbooks ?? []).map(b => statsKey(undefined, b.name)),
    ...Object.entries(await read($, projects)).flatMap(([name, p]) => (p.workflows?.playbooks ?? []).map(b => statsKey(name, b.name))),
  ]
  if (books.length === 0) return ''
  return `Playbooks (${PROVEN} successes in a row run a model tier down): ${books
    .map(k => {
      const s = stats[k]
      return `${k} ${s ? `${s.worked} worked, ${s.failed} failed, streak ${s.streak}${proven(s) ? ', proven' : ''}` : 'not run yet'}`
    })
    .join(' · ')}`
}

function statusText(list: Job[]): string {
  // Finished jobs beyond the last few are summed up: the retro queue keeps their detail.
  const ended = list.filter(j => isEnded(j.status))
  const older = ended.slice(0, -5)
  const shown = list.filter(j => !older.includes(j))
  const head = older.length ? `(${older.length} older finished jobs: ${older.map(j => `#${j.id} ${j.status}`).join(', ')})\n` : ''
  return head + shown
    .map(j => {
      const opts = j.ask && j.kind !== 'retro' ? choices(j.ask) : []
      return [
        `#${j.id} ${j.project ? `[${j.project}] ` : ''}${j.kind} "${j.title}": ${j.status}${j.agentId ? ` (worker ${j.agentId}${j.modelNow && j.status === 'running' ? `, ${j.modelNow}` : ''})` : ''}`,
        `  ${chain(j)}`,
        j.ask ? `  waits for ${j.ask.type}: ${j.ask.text}` : '',
        ...opts.map((o, i) => `    ${i + 1}. ${o.label}${o.recommended ? ' ★ recommended' : ''}${o.approve ? ' (approves)' : ''}${o.detail ? ` — ${o.detail}` : ''}`),
        ...(j.status === 'needs-input' && j.proposals
          ? j.proposals.map(p => `    [${(j.picks?.[p.id] ?? p.recommended) ? 'x' : ' '}] ${p.id} ${p.title}${p.recommended ? ' ★' : ''}: ${proposalLine(p)} (why: ${p.why}; jobs ${p.evidence.join(', ')})`)
          : []),
        j.note ? `  last note: ${j.note}` : '',
        j.result ? `  result: ${j.result}` : '',
        j.outcome ? `  outcome: ${describeOutcome(j.outcome, j.updatedAt)}` : '',
      ]
        .filter(Boolean)
        .join('\n')
    })
    .join('\n')
}

/**
 * Compacts the leader once it has been idle for LEAD.idleMinutes with enough
 * context to be worth it: jobdesk holds the job state, so the leader's long
 * conversation is mostly cost. Never while a turn runs.
 */
async function idleCompact($: $): Promise<void> {
  if (LEAD.idleMinutes <= 0) return
  const lead = await read($, leader)
  const now = await $.clock.now()
  if (lead.isBusy || lead.isCompactedSinceActive || lead.lastActive === 0 || now - lead.lastActive < LEAD.idleMinutes * 60_000) return
  const tokens = (await $.session.usage().catch(() => undefined))?.context?.tokens ?? 0
  if (tokens < LEAD.idleMinTokens) return
  await compactLeader($, tokens, `after ${LEAD.idleMinutes}m idle`)
}

/** Compacts the leader right after a turn that leaves its context at compactAt or more. */
async function ceilingCompact($: $): Promise<void> {
  if (!LEAD.compactAt) return
  const tokens = (await $.session.usage().catch(() => undefined))?.context?.tokens ?? 0
  if (tokens < LEAD.compactAt) return
  await compactLeader($, tokens, `at ${k(tokens)} of ${k(LEAD.compactAt)}`)
}

async function compactLeader($: $, tokens: number, why: string): Promise<void> {
  const now = await $.clock.now()
  await update($, leader, l => ({ ...l, isCompactedSinceActive: true }))
  const result = await $.session
    .compact({
      instructions:
        "Keep the owner's goals, preferences and open decisions, and what the leader promised to do next. Drop job details: jobdesk keeps every job, gate and result, and job_status reads them back.",
    })
    .catch((error: unknown) => ({ skip: String(error) }))
  // Tried once per idle stretch: a refusal (a hook's veto, a turn that started) waits for the next one.
  if ('skip' in result && result.skip) {
    await addLog($, 'leader', `compaction ${why} skipped: ${String(result.skip).slice(0, 70)}`)
    return
  }
  const after = (await $.session.usage().catch(() => undefined))?.context?.tokens
  await update($, leader, l => ({ ...l, compactedAt: now, tokensBefore: tokens, tokensAfter: after }))
  await addLog($, 'leader', `compacted ${why}: ${k(tokens)}${after !== undefined ? ` → ${k(after)}` : ''} tokens`)
}

// ---- the end-of-day digest

/** The day in one message: jobs finished and stopped today, what waits for the owner, the queue and the spend. */
async function digestText($: $): Promise<string> {
  const now = await $.clock.now()
  const today = dayKey(now)
  const list = await read($, jobs)
  const ended = list.filter(j => isEnded(j.status) && dayKey(j.updatedAt) === today)
  const done = ended.filter(j => j.status === 'done')
  const stopped = ended.filter(j => j.status !== 'done')
  const waiting = list.filter(j => j.status === 'needs-input')
  const queued = list.filter(j => j.status === 'queued')
  const b = await read($, settings)
  const branches = done.filter(j => j.worktree).map(j => j.worktree!.branch)
  return [
    `jobdesk today: ${done.length} done, ${stopped.length} stopped, ${waiting.length} wait for you, ${queued.length} queued`,
    ...done.map(j => `✓ #${j.id} ${j.title}${j.cost ? ` ($${j.cost.toFixed(2)})` : ''}`),
    ...done.filter(j => j.outcome).map(j => `  ↳ #${j.id} ${describeOutcome(j.outcome!, j.updatedAt)}`),
    ...stopped.map(j => `✗ #${j.id} ${j.title}: ${j.status}`),
    ...waiting.map(j => `⏸ #${j.id} ${j.title}: ${j.ask?.type ?? 'input'}`),
    branches.length ? `Branches to merge: ${branches.join(', ')}` : '',
    b.cfg ? `Spend: ${RUNNERS.map(r => brief(standing(b.cfg!, b.ledger, r, now))).join(' · ')}` : '',
  ]
    .filter(Boolean)
    .join('\n')
}

/** Sends the digest once a day at the owner's `digest` time ("18:00", local), when jobs ran that day. */
async function maybeDigest($: $): Promise<void> {
  const at = (await read($, settings)).digest
  if (!at) return
  const now = await $.clock.now()
  const d = new Date(now)
  const [h, m] = at.split(':').map(Number)
  if (d.getHours() * 60 + d.getMinutes() < h! * 60 + m!) return
  const key = `digest:${await $.session.cwd()}:${dayKey(now)}`
  if (await $.store.get(key).catch(() => undefined)) return
  await $.store.set(key, true)
  // At digest time a retro may start, so its proposals wait for the owner in the morning.
  await autoRetro($, true).catch(() => undefined)
  const list = await read($, jobs)
  if (!list.some(j => dayKey(j.updatedAt) === dayKey(now))) return
  const text = await digestText($)
  await addLog($, 'leader', text.split('\n')[0]!)
  void $.ui.notify(text.slice(0, 900), { title: 'jobdesk: the day' })
}

let autoRetroBusy = false

/**
 * Starts a retro by itself when the owner's `retro` schedule calls for one:
 * enough finished jobs on a project that no retro covered yet, or digest
 * time. Like any retro it ends at its Proposals gate: nothing applies until
 * the owner accepts. The jobs it covers are remembered, so a retro the owner
 * cancels is not started again until new jobs finish.
 */
async function autoRetro($: $, atDigest: boolean): Promise<void> {
  const rule = (await read($, settings)).retro
  const min = atDigest ? rule?.atDigest : rule?.after
  if (!min || autoRetroBusy) return
  const records = await read($, queue)
  if (records.length < min) return
  if ((await read($, jobs)).some(j => j.kind === 'retro' && !isEnded(j.status))) return
  autoRetroBusy = true
  try {
    const key = `retro-auto:${await $.session.cwd()}`
    const covered = ((await $.store.get(key).catch(() => undefined)) as number[] | undefined) ?? []
    const due = retrosDue(records, covered, rule, atDigest)[0]
    if (!due) return
    const before = (await read($, jobs)).length
    await startRetro($, due.project)
    if ((await read($, jobs)).length === before) return
    const ids = records.filter(r => (r.project ?? '') === (due.project ?? '')).map(r => r.job)
    await $.store.set(key, [...covered.filter(id => !ids.includes(id)), ...ids].slice(-200))
    await addLog($, 'retro', `↻ retro started by itself${atDigest ? ' at digest time' : ''}: ${due.count} finished job${due.count === 1 ? '' : 's'}${due.project ? ` on ${due.project}` : ''}; its proposals will wait for you`)
  } finally {
    autoRetroBusy = false
  }
}

// ---- /foreman-doctor and init

/** The Copilot CLI flags jobdesk passes: doctor checks each against the installed `copilot --help`. */
const COPILOT_FLAGS = ['-p', '--model', '--session-id', '--allow-all-tools', '--no-ask-user', '--disable-builtin-mcps', '--no-auto-update', '--deny-tool', '--secret-env-vars', '--additional-mcp-config']

/**
 * Checks this developer's setup, one line each: ✓ works, ! works partly or
 * is not set up, ✗ broken. Runs only local, read-only commands (version and
 * help output, exit codes); prints no secret and no account name.
 */
async function doctor($: $): Promise<string> {
  const lines: string[] = []
  const ok = (text: string) => lines.push(`✓ ${text}`)
  const warn = (text: string) => lines.push(`! ${text}`)
  const bad = (text: string) => lines.push(`✗ ${text}`)
  const run = (argv: string[], timeoutMs = 20_000) => $.process.run(argv, { timeoutMs }).catch(() => undefined)
  const has = async (bin: string) => (await run(['sh', '-c', `command -v ${bin}`]))?.exitCode === 0

  const root = await $.session.cwd()
  const git = await run(['git', '-C', root, 'rev-parse', '--show-toplevel'])
  if (git?.exitCode === 0) ok('git repository: worktrees for jobs that change code')
  else warn('not a git repository: jobs that change code run in the folder itself')

  for (const [bin, why] of [['gh', 'GitHub tools'], ['jq', 'trimming http tool answers (pick)'], ['curl', 'http tools'], ['rg', 'code search (git grep otherwise)'], ['python3', 'the credential store and the Copilot bridge']] as const) {
    if (await has(bin)) ok(`${bin}: for ${why}`)
    else (bin === 'python3' || bin === 'curl' ? bad : warn)(`${bin} not found: needed for ${why}`)
  }
  if (await has('gh')) {
    const auth = await run(['gh', 'auth', 'status'])
    if (auth?.exitCode === 0) ok('gh is logged in')
    else warn('gh is not logged in: run gh auth login')
  }

  // Copilot: the command, and each flag jobdesk passes, against its own help. Turned off, it is not checked.
  const copilotCfg = (await read($, settings)).copilot
  const cmd = COPILOT.command.trim().split(/\s+/)
  const help = copilotCfg?.enabled === false ? undefined : await run([...cmd, '--help'])
  // What each difficulty runs on, as a job would get it.
  const models = (['simple', 'normal', 'hard'] as const).map(d => `${d} → ${copilotModelFor({ difficulty: d } as Job, copilotCfg)}`)
  if (copilotCfg?.enabled === false) {
    ok(`Copilot: turned off in local/config.json ("copilot": { "enabled": false }); every job runs on Claude. Its models when on: ${models.join(', ')}`)
  } else if (!help || help.exitCode !== 0) {
    warn(`Copilot CLI (${COPILOT.command}) not found: jobs go to Claude only. Leave copilot out of "budgets" so it is not a fallback.`)
  } else {
    const text = `${help.stdout}\n${help.stderr}`
    const missing = COPILOT_FLAGS.filter(f => !new RegExp(`(^|[\\s,])${f.replace(/-/g, '\\-')}(?=[\\s,=<\\[]|$)`, 'm').test(text))
    if (missing.length === 0) ok(`Copilot CLI: every flag jobdesk passes is in its help (${COPILOT_FLAGS.join(' ')})`)
    else bad(`Copilot CLI lacks ${missing.join(', ')} in its help: Copilot jobs may fail or run without jobdesk's limits. Check hooks/copilot.ts against copilot --help.`)
    ok(`Copilot models by job difficulty: ${models.join(', ')}${COPILOT.model ? ` (the copilotModel option puts every Copilot job on ${COPILOT.model})` : ''}`)
    if (/premium request|AI credit|AIC/i.test(text)) ok('Copilot help mentions its usage units')
    // Copilot CLI runs every shell command through /bin/bash, whatever $SHELL or PATH say. Started, not
    // looked up: under NixOS's envfs the path answers only a process that has bash on its PATH.
    if ((await run(['/bin/bash', '-c', 'true']))?.exitCode === 0) ok('/bin/bash: Copilot workers can run commands')
    else bad('/bin/bash is missing: Copilot CLI runs its shell there, so every command a Copilot worker runs fails, and its jobs fail with it. On NixOS: services.envfs.enable = true, or link /bin/bash to a bash. Until then, run jobs on Claude.')
  }

  // Credentials and the tools that need them.
  const c = await read($, creds)
  const tb = await read($, toolbox)
  if (c.error) bad(`credential store (${c.backend}): ${c.error}`)
  else ok(`credential store: ${c.backend}, ${c.names.length} stored`)
  const needed = new Map<string, string[]>()
  for (const t of tb.tools) for (const n of t.needs ?? []) if (!tb.env[n] && !c.names.includes(n)) needed.set(n, [...(needed.get(n) ?? []), t.name])
  for (const [n, ts] of needed) warn(`${n} is not stored or configured: ${ts.slice(0, 4).join(', ')}${ts.length > 4 ? '…' : ''} can't run unless it's in the environment (/foreman-cred)`)

  // The developer's config.
  const b = await read($, settings)
  const now = await $.clock.now()
  if (b.cfg) {
    // A runner at its limit takes no jobs: that is something to look at, not a passed check.
    const all = RUNNERS.map(r => standing(b.cfg!, b.ledger, r, now))
    const out = all.filter(s => s.state === 'out').map(s => s.runner)
    ;(out.length ? warn : ok)(`spend limits: ${all.map(brief).join(' · ')}${out.length ? ` · ${out.join(' and ')} at the limit: no jobs go there unless forced` : ''}`)
  }
  else warn('no spend limits: jobs go where asked. /foreman-init writes a config to fill in.')
  ok(`parallel jobs: claude ${slotsFor('claude', b.slots)}, copilot ${slotsFor('copilot', b.slots)} · worktrees ${b.worktrees === false ? 'off' : 'on'}`)
  for (const p of Object.values(await read($, projects))) {
    if (p.missing) bad(`project ${p.name}: its folder ${p.path} is not there`)
    else if (!p.knowledge) warn(`project ${p.name}: no knowledge file yet (/foreman-projects onboard ${p.name})`)
    else ok(`project ${p.name}: ${p.path}${p.language ? ` · ${p.language}` : ''} · knowledge ${p.knowledge.split('\n').length} lines`)
  }
  ok(`leader: ${LEAD.model || "the session's model"}${LEAD.effort ? `, ${LEAD.effort} effort` : ''}${LEAD.compactAt ? `, compacted at ${k(LEAD.compactAt)} tokens` : ''}${LEAD.idleMinutes ? ` and after ${LEAD.idleMinutes}m idle` : ''} (leader in config.json)`)
  const wf = await read($, workflows)
  if (wf.autoGates?.length) ok(`auto-gates: ${wf.autoGates.map(g => `${g.kind} at ${g.phase}`).join(', ')} (/foreman-gates)`)

  const counts = lines.reduce((n, l) => ({ ...n, [l[0]!]: (n[l[0]!] ?? 0) + 1 }), {} as Record<string, number>)
  return `jobdesk doctor: ${counts['✓'] ?? 0} ok, ${counts['!'] ?? 0} to look at, ${counts['✗'] ?? 0} broken\n${lines.join('\n')}`
}

/** Writes a starting local/config.json for this machine, unless one exists. */
async function initConfig($: $): Promise<string> {
  const path = `${await dataDir($)}/config.json`
  if (await $.fs.exists(path)) return `${path.replace(await home($), '~')} exists; jobdesk leaves it as it is. /foreman-doctor checks it.`
  const copilot = (await $.process.run([...COPILOT.command.trim().split(/\s+/), '--version'], { timeoutMs: 20_000 }).catch(() => undefined))?.exitCode === 0
  const config = {
    budgets: { claude: { daily: 0, monthly: 0 }, ...(copilot ? { copilot: { monthly: 0, creditUsd: 0.01 } } : {}), switchAt: 0.7 },
    parallel: { claude: 3, ...(copilot ? { copilot: 2 } : {}) },
    leader: { model: LEAD_DEFAULTS.model, effort: LEAD_DEFAULTS.effort ?? 'medium', compactAt: LEAD_DEFAULTS.compactAt, idleMinutes: LEAD_DEFAULTS.idleMinutes },
    worktrees: true,
    digest: '18:00',
    retro: { after: 8, atDigest: 3 },
    env: {},
  }
  await $.process.run(['mkdir', '-p', '-m', '700', path.replace(/\/config\.json$/, '')], { timeoutMs: 10_000 }).catch(() => undefined)
  await $.fs.write(path, `${JSON.stringify(config, null, 2)}\n`)
  await loadSettings($)
  return [
    `Wrote local/config.json${copilot ? '' : ' (Copilot CLI not found: Claude only)'}. Fill in:`,
    '- budgets: your limits in dollars (0 means none yet). Copilot counts AI credits at creditUsd each: 40,000 AIC at 0.01 is "monthly": 400.',
    '- switchAt: the share of a limit at which jobs move to the other runner.',
    '- parallel: how many jobs each runner runs at once.',
    '- leader: the leader\'s model ("" for the session\'s), effort (low … max), compactAt (tokens; 0 never) and idleMinutes.',
    '- digest: when the day\'s summary is sent as a notification (local time; remove it for none).',
    '- retro: a retro starts by itself once a project has `after` finished jobs no retro covered, and at digest time with `atDigest` or more. Each is a model run; its proposals wait for you. Remove it to run retros only when you ask.',
    '- env: plain settings tools read (JIRA_URL, TEST_CMD…). Never secrets: /foreman-cred stores those.',
    'jobdesk re-reads it every minute. Then run /foreman-doctor.',
  ].join('\n')
}

/** The store in words: for /foreman-cred and cred_status alike. */
async function credReport($: $): Promise<string> {
  const c = await read($, creds)
  const tb = await read($, toolbox)
  const cmd = `python3 ${$.plugin.root}/bin/jobdesk-cred`
  const lines = c.names.map(name => {
    const p = c.policy[name]
    const tools = tb.tools.filter(t => mayUse(p, t, name)).map(t => t.name)
    return `  ${name}: ${tools.length ? `for ${tools.join(', ')}` : 'no tool may use it yet'}${p?.hosts?.length ? ` · only to ${p.hosts.join(', ')}` : ''}${c.uses[name] ? ` · used ${c.uses[name]}×` : ''}`
  })
  const needed = new Map<string, string[]>()
  for (const t of tb.tools) for (const n of t.needs ?? []) if (!tb.env[n] && !c.names.includes(n)) needed.set(n, [...(needed.get(n) ?? []), t.name])
  const missing = [...needed].map(([n, ts]) => `  ${n} (for ${ts.join(', ')})`)
  return [
    `Credential store: ${c.backend}${c.error ? ` (error: ${c.error})` : ''} · ${c.names.length} stored`,
    ...(lines.length ? lines : ['  (none)']),
    missing.length ? `Not in the store or the config (a tool may still find it in the environment):\n${missing.join('\n')}` : '',
    `To add one, run in a terminal of your own (hidden input; never paste a secret into the chat):\n  ${cmd} set NAME\nor take it from your environment with /foreman-cred import NAME.`,
  ]
    .filter(Boolean)
    .join('\n')
}


export const register: Register = (on, options) => {
  // The options are the defaults; each developer's config.json `leader` section overrides them at load.
  Object.assign(
    LEAD_DEFAULTS,
    leadSettings(LEAD_DEFAULTS, {
      model: options?.leaderModel,
      effort: options?.leaderEffort,
      compactAt: options?.leaderCompactAt,
      idleMinutes: options?.idleCompactMinutes,
      idleMinTokens: options?.idleCompactMinTokens,
    }),
  )
  Object.assign(LEAD, LEAD_DEFAULTS)
  if (typeof options?.forkMaxTokens === 'number') FORK.maxTokens = options.forkMaxTokens
  if (typeof options?.toolCacheSeconds === 'number') CACHE.seconds = options.toolCacheSeconds
  if (typeof options?.copilotCommand === 'string' && options.copilotCommand.trim()) COPILOT.command = options.copilotCommand
  if (typeof options?.copilotModel === 'string' && options.copilotModel.trim()) COPILOT.model = options.copilotModel
  on('session.start', async ($, e, next) => {
    ACTIVE =
      (await $.env.get('FOREMAN_LEADER').catch(() => undefined)) === '1' && (await $.fs.exists(`${await $.session.cwd()}/mods/jobdesk/hooks/register.tsx`))
    if (!ACTIVE) return next(e)
    await loadState($)
    await loadProjects($)
    await loadToolbox($)
    await loadCreds($)
    await loadSettings($)
    await saveLeaderGuidance($, await read($, workflows))
    // The config is re-read every minute: a changed limit applies without a reload.
    $.clock.every(60_000, () => void loadSettings($).catch(() => undefined))
    // What became of finished jobs' branches: checked now, then hourly while a job is still watched.
    await checkOutcomes($).catch(() => undefined)
    $.clock.every(3_600_000, () => void checkOutcomes($).catch(() => undefined))
    // Whether each project's knowledge still matches its code: now, then every six hours.
    await checkKnowledge($).catch(() => undefined)
    $.clock.every(21_600_000, () => void checkKnowledge($).catch(() => undefined))
    await $.agent.register({
      name: 'worker',
      description: 'A jobdesk worker. Started by the jobdesk tools, not directly.',
      prompt: WORKER_PROMPT,
    })
    await $.agent.register({
      name: 'retro',
      description: 'The jobdesk retro agent. Started by the jobdesk tools, not directly.',
      prompt: RETRO_PROMPT,
    })
    await registerStartTool($)
    // A project added by ./setup.sh waits for its onboarding job: it starts now, in the queue like any job.
    for (const p of Object.values(await read($, projects))) if (p.onboarding === 'pending' && !p.missing) await startOnboarding($, p.name)
    await $.tool.register({
      name: 'job_status',
      isDeferred: false,
      description:
        "jobdesk's state, always current. By default, short: the open jobs (status, what each waits for with its options, ★ = recommended), jobs that ended since your last call, the retro queue and where Claude and Copilot stand against their spend limits. full: true adds every earlier job, the job kinds and the toolbox. jobdesk keeps this state, not your conversation: call this instead of relying on memory, which compaction trims.",
      inputSchema: {
        type: 'object',
        properties: {
          full: { type: 'boolean', description: 'Everything: earlier jobs, job kinds, the toolbox' },
          job: { type: 'number', description: 'One job in full: what it waits for, what its worker wrote before the gate (a plan, findings), an onboarding draft, its result' },
        },
      },
    })
    await $.tool.register({
      name: 'job_answer',
      isDeferred: false,
      description:
        "Relay the owner's answer to a job that waits for input (plan approval, review, question, retro proposals), or cancel a job. Use ONLY with a decision the owner stated in this conversation; never decide on your own. Pass the option the owner picked as `option` (its number in job_status), with their own words as `text`; or decision changes/answer with only `text` for an answer of their own. For a retro, decision approve applies the proposals in `accept` (ids), or the recommended ones when absent.",
      inputSchema: {
        type: 'object',
        properties: {
          job: { type: 'number' },
          decision: { type: 'string', enum: ['approve', 'changes', 'answer', 'close', 'cancel'], description: 'close: the owner is done with a waiting job (a report they have read, a conclusion): it ends without another worker run' },
          option: { type: 'number', description: "The number of the option the owner picked; it sets approve or not by itself" },
          text: { type: 'string', description: "The owner's own words: requested changes, answer or a note" },
          accept: { type: 'array', items: { type: 'string' }, description: 'Retro only: the proposal ids the owner accepts' },
        },
        required: ['job'],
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
    await $.tool.register({
      name: 'retro_run',
      isDeferred: false,
      description: "Run a retro over one project's finished jobs in the retro queue (or the jobs outside a project). A retro agent proposes changes to that project's workflows, its workers' guidance and tools, and to the leader's guidance; the owner accepts or rejects each in the Jobs pane, and the accepted ones are written to projects/<name>/.",
      inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'The project whose jobs to review; leave it out for jobs outside a project' } } },
    })
    await $.tool.register({
      name: 'project_add',
      isDeferred: false,
      description: "Add a project for the leader to work on, when the owner asks. An existing one (a folder, or a git URL cloned into the leader's repos/): a scan finds its language, commands and default branch, and an onboarding job (read-only) studies it and drafts its knowledge file, which the owner accepts at a gate. A brand-new one (create: true, with name and about): a new git repository in the leader's repos/<name>, no onboarding. Everything the leader knows about it is kept in its projects/<name>/, never in the project.",
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: "An existing project's folder, absolute; or a git URL, cloned into the leader's repos/" },
          name: { type: 'string', description: 'A short name (lower case, dashes): required for a new project; from the folder name when left out' },
          onboard: { type: 'boolean', description: 'false: no onboarding job now' },
          create: { type: 'boolean', description: 'true: a brand-new project the owner asked for, in a new git repository (no path)' },
          about: { type: 'string', description: 'For a new project: what it is for, one or two sentences (goes into its README)' },
        },
      },
    })
    await $.command.register({ name: 'foreman-projects', description: 'Projects: /foreman-projects (list), /foreman-projects add <path or git URL> [name], /foreman-projects new <name> [what it is for], /foreman-projects scan <name>, /foreman-projects onboard <name>, /foreman-projects refresh <name>, /foreman-projects remove <name>' })
    // Every Foreman command is foreman-<name>, so none can clash with a command Claude Code ships (as /project did).
    await $.command.register({ name: 'foreman-init', description: 'Foreman: write your config to fill in (local/config.json)' })
    await $.command.register({ name: 'foreman-doctor', description: 'Foreman: check the setup: tools, Copilot, credentials and spend limits' })
    await $.command.register({ name: 'foreman-digest', description: 'Foreman: the day so far: what finished, what waits, the spend' })
    await $.command.register({ name: 'foreman-jobs', description: 'Open the Jobs pane; /foreman-jobs clean removes the worktrees of ended jobs (their branches stay)' })
    await $.command.register({ name: 'foreman-routines', description: 'Daily checks jobdesk runs by itself: /foreman-routines lists them and how each last went, /foreman-routines run <name> runs one now' })
    await $.command.register({ name: 'foreman-show', description: 'One job in full: /foreman-show N shows what it waits for, the plan or findings its worker wrote, an onboarding draft, its result' })
    await $.command.register({ name: 'foreman-gates', description: 'Auto-gates: gates jobdesk approves by itself. /foreman-gates lists them, /foreman-gates off N removes one' })
    await $.command.register({ name: 'foreman-budget', description: 'Spend limits for Claude and Copilot: /foreman-budget, /foreman-budget spent claude|copilot today|month USD, /foreman-budget reload' })
    await $.command.register({
      name: 'foreman-job',
      description: `Start a job: /foreman-job [claude|copilot[:model]] [@project] <${Object.keys(kindsOf(await read($, workflows))).join('|')}> <task>`,
    })
    await $.command.register({ name: 'foreman-retro', description: 'Run a retro over the finished jobs: /foreman-retro, or /foreman-retro queue to list them' })
    await $.command.register({ name: 'foreman-tools', description: 'The jobdesk toolbox: core, project and personal tools. /foreman-tools reload re-reads the files' })
    await $.command.register({ name: 'foreman-cred', description: 'Credentials for toolbox tools: /foreman-cred, /foreman-cred allow NAME TOOL, /foreman-cred revoke NAME TOOL, /foreman-cred hosts NAME HOST…, /foreman-cred import NAME, /foreman-cred forget NAME' })
    await $.tool.register({
      name: 'cred_status',
      isDeferred: false,
      description: 'The jobdesk credential store, without any values: the backend, the credentials stored, which toolbox tools may use each, how often they were used, and the credentials tools need that are missing, with the command the owner runs to add one.',
    })
    void $.ui.open({ id: PANE, title: 'Jobs' })
    // Save the jobs when they changed, and compact the leader when it has idled long enough.
    $.clock.every(3000, () => {
      void saveJobs($).catch(() => undefined)
      void idleCompact($).catch(() => undefined)
      void countClaudeSpend($).catch(() => undefined)
      void pump($).catch(() => undefined)
      void maybeDigest($).catch(() => undefined)
      void autoRetro($, false).catch(() => undefined)
      void maybeRoutines($).catch(() => undefined)
      void reconcileRuns($).catch(() => undefined)
    })
    // Animate while anything runs or waits: spinners, the pulsing gate card, the growing lanes.
    $.clock.every(250, () => {
      void read($, jobs).then(list => {
        if (list.some(j => j.status === 'running' || j.status === 'needs-input')) $.ui.invalidate('ui.render')
      })
    })
    await refreshStatus($)
    return next(e)
  })

  // The leader's requests go to the leader model (Haiku by default) while its context is under the ceiling;
  // a request over it, which compaction should have prevented, goes to the session's own model. Workers keep theirs.
  on('turn.step', async function* ($, e, next) {
    if (!ACTIVE) return yield* next(e)
    if (e.agentId !== undefined) {
      // A Claude worker's request: the model its current phase names, one tier down while Claude is near its spend limit.
      const job = (await read($, jobs)).find(j => j.agentId === e.agentId)
      if (!job) return yield* next(e)
      const b = await read($, settings)
      const low = b.cfg ? standing(b.cfg, b.ledger, 'claude', await $.clock.now()).state !== 'ok' : false
      // A proven playbook's job runs a tier down: the thinking was done once, and the steps are known.
      // A phase that names a model wins; else the job's difficulty picks it, normal when the leader gave none.
      const phaseModel = phaseNow(job)?.model ?? DIFFICULTY_MODEL[job.difficulty ?? 'normal']
      const named = job.playbook?.lowered ? tierDown(phaseModel) : phaseModel
      const model = low && b.cfg?.claude && b.cfg.downgrade !== false ? tierDown(named) : named
      if (job.modelNow !== model) await patch($, job.id, j => ({ ...j, modelNow: model }))
      return yield* next(model === e.model ? e : { ...e, model })
    }
    if (!LEAD.model && !LEAD.effort) return yield* next(e)
    const tokens = (await $.session.usage().catch(() => undefined))?.context?.tokens ?? 0
    const over = overCeiling(tokens)
    const model = LEAD.model && !over ? LEAD.model : e.model
    // Written only when it changes: each write redraws the pane.
    if ((await read($, leader)).model !== model) await update($, leader, l => ({ ...l, model }))
    return yield* next({ ...e, model, ...(LEAD.effort ? { effort: LEAD.effort } : {}) })
  })

  // The leader's loop: busy while a main turn runs, active as of its end. Subagents' turns don't count.
  on('turn.start', async ($, e, next) => {
    const started = await next(e)
    // The owner's own words, for job_answer: not a continuation, and not a message jobdesk sent the leader.
    if (e.agentId === undefined && e.text.trim() && !e.text.trimStart().startsWith('jobdesk:')) ownerSaid = e.text
    if (ACTIVE && e.agentId === undefined) await update($, leader, l => ({ ...l, isBusy: true }))
    return started
  })
  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    if (ACTIVE) void warnWindows($).catch(() => undefined)
    if (ACTIVE && e.agentId === undefined) {
      const now = await $.clock.now()
      await update($, leader, l => ({ ...l, isBusy: false, lastActive: now, isCompactedSinceActive: false }))
      void ceilingCompact($).catch(() => undefined)
    }
    return done
  })

  // The worker and retro types are the jobdesk tools' to start.
  on('agent.offer', { agent: WORKER }, () => ({ isOffered: false })).catch(() => ({ isOffered: false }))
  on('agent.offer', { agent: RETRO }, () => ({ isOffered: false })).catch(() => ({ isOffered: false }))

  // No prompt.compose hook: the leader's rules ride in local/leader-guidance.md, which ./foreman appends (saveLeaderGuidance).

  on('command.run', { command: 'foreman-init' }, async $ => ({ text: await initConfig($) }))
  on('command.run', { command: 'foreman-doctor' }, async $ => ({ text: await doctor($) }))
  on('command.run', { command: 'foreman-digest' }, async $ => ({ text: await digestText($) }))

  on('command.run', { command: 'foreman-projects' }, async ($, e) => {
    const [sub = '', ...rest] = String(e.args ?? '').trim().split(/\s+/).filter(Boolean)
    const name = rest[0] ?? ''
    const all = await read($, projects)
    if (sub === 'add') return { text: rest[0] ? await addProject($, rest[0], rest[1]) : 'Usage: /foreman-projects add <absolute path or git URL> [name]' }
    if (sub === 'new') return { text: rest[0] ? await createProject($, rest[0], rest.slice(1).join(' ')) : 'Usage: /foreman-projects new <name> [what it is for]' }
    if (sub === 'onboard') return { text: await startOnboarding($, name) }
    if (sub === 'refresh') return { text: await startOnboarding($, name, true) }
    if (sub === 'scan') {
      const p = all[name]
      if (!p) return { text: `There is no project ${name}.` }
      const next = await scanProject($, { ...p, scannedAt: undefined })
      await afterProjectsChanged($)
      return { text: `Scanned ${name}: ${[next.language, ...Object.entries(next.commands ?? {}).map(([k, v]) => `${k}: ${v}`), next.branch && `branch ${next.branch}`].filter(Boolean).join(' · ') || 'nothing recognised'}.` }
    }
    if (sub === 'remove') {
      if (!all[name]) return { text: `There is no project ${name}.` }
      // Kept aside, not deleted: its knowledge and lessons can come back.
      const dir = await projectDir($, name)
      const aside = `${await $.session.cwd()}/${PROJECTS_DIR}/.removed-${name}-${(await $.clock.now()).toString(36)}`
      const moved = await $.process.run(['mv', dir, aside], { timeoutMs: 10_000 })
      if (moved.exitCode !== 0) return { text: `Could not move ${dir}: ${moved.stderr.trim()}` }
      await update($, projects, list => Object.fromEntries(Object.entries(list).filter(([k]) => k !== name)))
      await afterProjectsChanged($)
      return { text: `Removed ${name}; its folder is kept as ${aside.split('/').slice(-2).join('/')}.` }
    }
    const list = Object.values(all)
    return {
      text: list.length
        ? `${await projectsLine($)}\n\n${list.map(p => `${p.name}: ${p.path}\n  ${p.about ?? '(no summary)'}\n  ${Object.entries(p.commands ?? {}).map(([k, v]) => `${k}: ${v}`).join(' · ') || 'no commands found'}${p.branch ? ` · branch ${p.branch}` : ''}\n  knowledge: ${p.knowledge ? `${p.knowledge.split('\n').length} lines` : 'none yet'} · projects/${p.name}/`).join('\n')}`
        : 'No projects yet. /foreman-projects add <absolute path> adds one.',
    }
  })

  on('tool.run', own('project_add'), async ($, e) => {
    const a = args(e)
    if (a.create === true) return { result: await createProject($, String(a.name ?? ''), String(a.about ?? '')) }
    if (typeof a.path !== 'string' || !a.path.trim()) return { result: 'Give the project\'s path or git URL, or create: true with a name for a new one.' }
    return { result: await addProject($, a.path, typeof a.name === 'string' ? a.name : undefined, a.onboard !== false) }
  }).catch((_$, _e, next) => ({ result: `jobdesk: project_add failed: ${String(next.error ?? 'unknown error').slice(0, 300)}` }))

  on('command.run', { command: 'foreman-routines' }, async ($, e) => {
    const [sub, name] = String(e.args ?? '').trim().split(/\s+/)
    if (sub === 'run') {
      const hit = (await routinesOf($)).find(x => x.r.name === name || `${x.project}/${x.r.name}` === name)
      return { text: hit ? await runRoutine($, hit.project, hit.r) : `No routine ${name ?? ''}. /foreman-routines lists them.` }
    }
    return { text: (await routinesText($)) || 'No routines yet. Add them to a project\'s workflows.json under "routines": [{ "name", "at": "08:30", "task", "playbook", "debug": { "playbook" } }].' }
  })

  on('command.run', { command: 'foreman-show' }, async ($, e) => {
    const id = Number(String(e.args ?? '').trim().replace(/^#/, ''))
    if (!Number.isInteger(id) || id < 1) return { text: 'Which job? /foreman-show N' }
    return { text: showJob((await read($, jobs)).find(j => j.id === id), id) }
  })

  on('command.run', { command: 'foreman-gates' }, async ($, e) => {
    const [sub, n] = String(e.args ?? '').trim().split(/\s+/)
    const wf = await read($, workflows)
    const rules = wf.autoGates ?? []
    if (sub === 'off') {
      const i = Number(n) - 1
      const gone = rules[i]
      if (!gone) return { text: `No auto-gate ${n}. /foreman-gates lists them.` }
      const next = { ...wf, autoGates: rules.filter((_, k) => k !== i) }
      await $.fs.write(`${await $.session.cwd()}/${WF_FILE}`, `${JSON.stringify(next, null, 2)}\n`)
      await update($, workflows, () => next)
      await addLog($, 'retro', `⏩ owner removed the auto-gate ${gone.kind} at ${gone.phase}`)
      return { text: `Removed: ${gone.kind} at ${gone.phase}. That gate asks you again.` }
    }
    return {
      text: rules.length
        ? `Auto-gates (approved with the worker's recommended option, without asking you):\n${rules.map((g, i) => `${i + 1}. ${g.kind} at ${g.phase} · from retro #${g.retro}: ${g.why}`).join('\n')}\n\n/foreman-gates off N asks you again at that gate.`
        : 'No auto-gates. A retro proposes one for a gate you always approve as recommended.',
    }
  })

  on('command.run', { command: 'foreman-budget' }, async ($, e) => {
    const [sub, who, period, amount, unit] = String(e.args ?? '').trim().split(/\s+/)
    if (sub === 'reload') await loadSettings($)
    if (sub === 'spent') {
      const value = Number(amount)
      if ((who !== 'claude' && who !== 'copilot') || (period !== 'today' && period !== 'month') || !Number.isFinite(value) || value < 0) {
        return { text: 'Usage: /foreman-budget spent claude|copilot today|month AMOUNT [aic]  (the figure from the real dashboard: dollars, or Copilot AI credits with aic)' }
      }
      const now = await $.clock.now()
      const dollars = toUsd(value, unit, (await read($, settings)).cfg?.copilot)
      await changeLedger($, l => setSpent(l, who, period, dollars, now))
      await addLog($, 'leader', `$ owner set ${who} spend ${period} to $${dollars}${dollars !== value ? ` (${value} ${unit})` : ''}`)
    }
    const b = await read($, settings)
    const help = b.cfg
      ? '\n\n/foreman-budget spent claude|copilot today|month AMOUNT [aic] sets a figure from the real dashboard (Copilot shows AI credits: add aic, e.g. /foreman-budget spent copilot month 8500 aic). Limits: budgets in local/config.json; /foreman-budget reload re-reads it.'
      : '\n\nSet your own limits in local/config.json, in dollars, e.g.\n  "budgets": { "claude": { "daily": 25, "monthly": 400 }, "copilot": { "monthly": 300 }, "switchAt": 0.7 }\nCopilot counts AI credits at $0.01 each (creditUsd), so 30,000 AIC is "monthly": 300. Then /foreman-budget reload.'
    return { text: `${await budgetText($)}\n\nClaude spend is what Claude Code estimates for the sessions jobdesk runs in, not the bill; Copilot's is counted from the premium requests its runs report.${help}` }
  })

  on('command.run', { command: 'foreman-tools' }, async ($, e) => {
    if (String(e.args ?? '').trim() === 'reload') await loadToolbox($)
    const tb = await read($, toolbox)
    const rows = (['core', 'project', 'personal'] as const).map(layer => {
      const tools = tb.tools.filter(t => t.layer === layer)
      return `${layer} (${tools.length}):\n${tools
        .map(t => {
          const fromEnv = missingEnv(t, tb.env, {})
          return `  ${t.name}(${t.params.map(p => p.name).join(', ')}) ${t.type} · ${t.category ?? 'other'} · ${t.access}${t.overrides ? ` · replaces ${t.overrides}` : ''}${fromEnv.length ? ` · needs ${fromEnv.join(', ')} from the environment` : ''}${tb.uses[t.name] ? ` · ${tb.uses[t.name]}× this session` : ''}`
        })
        .join('\n') || '  (none)'}`
    })
    const config = Object.keys(tb.env).length ? `\nconfig: ${Object.keys(tb.env).join(', ')}` : ''
    const off = tb.disabled.length ? `\nswitched off: ${tb.disabled.join(', ')}` : ''
    const homeDir = await home($)
    const cwd = await $.session.cwd()
    const read_ = (tb.files ?? []).map(f => f.replace(`${homeDir}/`, '~/').replace(`${cwd}/`, '').replace(`${$.plugin.root}/`, '<mod>/'))
    return { text: `jobdesk toolbox\n${rows.join('\n')}${config}${off}\n\nRead from: ${read_.join(', ') || '(no files)'}\nAdd core tools as a file in the mod's toolbox/ folder; a project's in projects/<name>/tools.json; your own in local/tools.json or local/tools/*.json.` }
  })

  on('tool.run', own('cred_status'), async $ => ({ result: await credReport($) })).catch((_$, _e, next) => ({ result: `jobdesk: cred_status failed: ${String(next.error ?? 'unknown error').slice(0, 300)}` }))

  on('command.run', { command: 'foreman-cred' }, async ($, e) => {
    const [sub = '', name = '', ...rest] = String(e.args ?? '').trim().split(/\s+/)
    const c = await read($, creds)
    const policy = { ...c.policy }
    const ok = /^[A-Z][A-Z0-9_]*$/.test(name)
    if (sub === 'allow' || sub === 'revoke') {
      const pattern = rest[0]
      if (!ok || !pattern) return { text: `Usage: /foreman-cred ${sub} NAME TOOL (a tool name or a glob such as jira_*)` }
      const was = policy[name]?.allow ?? (await read($, toolbox)).tools.filter(t => t.layer === 'core' && (t.needs ?? []).includes(name)).map(t => t.name)
      const allow = sub === 'allow' ? [...new Set([...was, pattern])] : was.filter(p => p !== pattern)
      await savePolicy($, { ...policy, [name]: { ...policy[name], allow } })
      await addLog($, 'cred', `⚿ owner ${sub === 'allow' ? 'allowed' : 'revoked'} ${name} for ${pattern}`)
      return { text: `${name} may be used by: ${allow.join(', ') || 'no tool'}.` }
    }
    if (sub === 'hosts') {
      if (!ok) return { text: 'Usage: /foreman-cred hosts NAME host.example.com … (none: any host)' }
      await savePolicy($, { ...policy, [name]: { ...policy[name], hosts: rest.length ? rest : undefined } })
      return { text: rest.length ? `${name} goes only to ${rest.join(', ')}.` : `${name} may go to any host its tools call.` }
    }
    if (sub === 'import' || sub === 'forget') {
      if (!ok) return { text: `Usage: /foreman-cred ${sub} NAME` }
      // The value goes from the environment into the store inside the helper: it is never read here.
      const out = await $.process.run([...(await credBin($)), sub === 'import' ? 'import' : 'delete', name], { timeoutMs: 30_000 })
      secrets.delete(name)
      await loadCreds($)
      await addLog($, 'cred', `⚿ ${name} ${sub === 'import' ? 'imported from the environment' : 'forgotten'}`)
      return { text: out.exitCode === 0 ? out.stdout.trim() : out.stderr.trim() }
    }
    if (sub === 'reload') await loadCreds($)
    return { text: await credReport($) }
  })

  // Secrets stay out of every model's sight: no agent reads the store, and values are cut out of tool results.
  // (Matched on every tool name: the worker guard below is this plugin's one unmatched tool.call hook.)
  on('tool.call', { tool: /^/ }, async ($, e, next) => {
    if (touchesStore(e.tool, args(e), [await dataDir($)])) {
      await addLog($, 'cred', `⚿ blocked ${e.tool} on the credential store${e.agentId ? ' (a worker)' : ''}`)
      return { deny: 'jobdesk: the credential store is not for agents. Toolbox tools get the credentials they may use; cred_status lists them.' }
    }
    const result = await next(e)
    return redactDeep(result)
  }).catch(async ($, e, next) => {
    // The guard failed. A call that already ran is answered redacted; anything else is refused, not let through.
    if (!next.called) return { deny: 'jobdesk: the credential guard failed, so this call was not run. Try again.' }
    try {
      return redactDeep(await next(e))
    } catch {
      return { deny: 'jobdesk: the credential guard failed on this result, so it is withheld.' }
    }
  })

  // Toolbox tools: matched by their prefix, run as bash.
  on('tool.run', async ($, e, next) => {
    const name = String(e.tool)
    if (!name.startsWith(T(TOOL_PREFIX))) return next(e)
    const tool = (await read($, toolbox)).tools.find(t => T(TOOL_PREFIX + t.name) === name)
    if (!tool) return { result: `${name} is no longer in the toolbox (try /foreman-tools reload).` }
    return { result: await runTool($, tool, args(e), await toolCwd($, tool, args(e))) }
  }).catch(($, e, next) => {
    if (next.called || !String(e.tool).startsWith(T(TOOL_PREFIX))) return next(e)
    return { result: `jobdesk: ${String(e.tool).slice(T(TOOL_PREFIX).length)} failed: ${String(next.error ?? 'unknown error').slice(0, 300)}` }
  })

  on('command.run', { command: 'foreman-jobs' }, async ($, e) => {
    if (String(e.args ?? '').trim() === 'clean') {
      // Ended jobs' worktrees go; their branches stay for the owner to merge or delete. One with uncommitted work is kept.
      const own = await $.session.cwd()
      const all = await read($, projects)
      const out: string[] = []
      for (const job of (await read($, jobs)).filter(j => isEnded(j.status) && j.worktree)) {
        const tree = job.worktree!
        // The repository the worktree was made from, as ensureWorktree chose it: the job's project, else the leader's folder.
        const root = (job.project ? all[job.project]?.path : undefined) ?? own
        const gone = await $.process.run(['git', '-C', root, 'worktree', 'remove', tree.path], { timeoutMs: 60_000 }).catch(() => undefined)
        if (gone?.exitCode === 0) {
          await patch($, job.id, j => ({ ...j, worktree: undefined }))
          out.push(`#${job.id}: removed; branch ${tree.branch} kept`)
        } else out.push(`#${job.id}: kept (${(gone?.stderr ?? 'git failed').trim().split('\n')[0]?.slice(0, 80)})`)
      }
      return { text: out.length ? out.join('\n') : 'No ended job has a worktree.' }
    }
    await $.ui.open({ id: PANE, title: 'Jobs' })
    return { text: 'Jobs pane opened.' }
  })

  on('command.run', { command: 'foreman-retro' }, async ($, e) => {
    if (String(e.args ?? '').trim() === 'queue') {
      const records = await read($, queue)
      if (records.length === 0) return { text: 'The retro queue is empty.' }
      return {
        text: `Retro queue (${records.length}):\n${records
          .map(r => `#${r.job} ${r.kind}${r.runner === 'copilot' ? ' ⌁' : ''} "${r.title}": ${r.outcome}, rounds ${JSON.stringify(r.rounds)}, ${r.answers.length} answers, ${r.blocked.length} blocked`)
          .join('\n')}`,
      }
    }
    const name = String(e.args ?? '').trim()
    return { text: await startRetro($, name || undefined) }
  })

  on('command.run', { command: 'foreman-job' }, async ($, e) => {
    const kinds = Object.keys(kindsOf(await read($, workflows)))
    const words = String(e.args ?? '').trim().split(/\s+/)
    // A runner the owner names runs there, whatever the limits; without one, the limits pick. copilot:<model> picks Copilot's model.
    const runnerWord = /^(claude|copilot)(?::(\S+))?$/.exec(words[0] ?? '')
    if (runnerWord) words.shift()
    const named = runnerWord?.[1] as Runner | undefined
    const model = named === 'copilot' ? runnerWord?.[2] : undefined
    const at = /^@([a-z][a-z0-9-]*)$/.exec(words[0] ?? '')
    if (at) words.shift()
    const project = at?.[1]
    const [kind, ...rest] = words
    const task = rest.join(' ')
    if (!kind || !kinds.includes(kind) || !task) return { text: `Usage: /foreman-job [claude|copilot[:model]] [@project] <${kinds.join('|')}> <task>` }
    return { text: (await queueJob($, { kind, title: task.slice(0, 60), task, runner: named ?? 'auto', model, force: named !== undefined, project })).text }
  })

  on('tool.run', own('job_start'), async ($, e) => {
    const a = args(e)
    const made = await queueJob($, {
      kind: String(a.kind),
      title: String(a.title),
      task: String(a.task),
      runner: a.runner === 'copilot' || a.runner === 'claude' ? (a.runner as Runner) : 'auto',
      model: typeof a.model === 'string' ? a.model : undefined,
      force: a.force === true,
      difficulty: difficultyOf(a.difficulty),
      after: Array.isArray(a.after) ? a.after.map(Number).filter(Number.isFinite) : [],
      project: typeof a.project === 'string' && a.project ? a.project : undefined,
      playbook: typeof a.playbook === 'string' && a.playbook ? a.playbook : undefined,
    })
    return { result: made.text }
  }).catch((_$, _e, next) => ({ result: `jobdesk: job_start failed: ${String(next.error ?? 'unknown error').slice(0, 300)}` }))

  on('tool.run', own('jobs_start'), async ($, e) => {
    const items = Array.isArray(args(e).jobs) ? (args(e).jobs as Record<string, unknown>[]) : []
    if (items.length === 0) return { result: 'No jobs given.' }
    const ids: number[] = []
    const out: string[] = []
    for (const [i, item] of items.entries()) {
      const nums = (v: unknown) => (Array.isArray(v) ? v.map(Number).filter(Number.isFinite) : [])
      const missing = nums(item.afterItems).filter(n => !Number.isFinite(ids[n - 1] ?? NaN))
      if (missing.length) {
        ids[i] = NaN
        out.push(`${i + 1}. Not queued: item ${missing.join(', ')} it waits for was not made (or comes later in the list).`)
        continue
      }
      const after = [...nums(item.after), ...nums(item.afterItems).map(n => ids[n - 1]!)]
      const runner = item.runner === 'claude' || item.runner === 'copilot' ? (item.runner as Runner) : 'auto'
      const project = typeof item.project === 'string' && item.project ? item.project : undefined
      const playbook = typeof item.playbook === 'string' && item.playbook ? item.playbook : undefined
      const made = await queueJob($, { kind: String(item.kind), title: String(item.title ?? `job ${i + 1}`), task: String(item.task ?? ''), runner, after, project, playbook, difficulty: difficultyOf(item.difficulty) })
      // A later item's afterItems names this one by position: a job that was not made leaves a gap, never another job's number.
      ids[i] = made.id ?? NaN
      out.push(`${i + 1}. ${made.text}`)
    }
    return { result: out.join('\n') }
  }).catch((_$, _e, next) => ({ result: `jobdesk: jobs_start failed: ${String(next.error ?? 'unknown error').slice(0, 300)}` }))

  on('tool.run', own('job_answer'), async ($, e) => {
    const a = args(e)
    const id = Number(a.job)
    if (Array.isArray(a.accept)) {
      const accept = new Set(a.accept.map(String))
      await update($, jobs, list => list.map(j => (j.id === id && j.proposals ? { ...j, picks: Object.fromEntries(j.proposals.map(p => [p.id, accept.has(p.id)])) } : j)))
    }
    const option = typeof a.option === 'number' ? a.option : undefined
    const decision = (typeof a.decision === 'string' ? a.decision : option !== undefined ? 'approve' : 'answer') as Decision
    // A cancel is the owner's: day 7's leader cancelled a triage the owner had just asked for, as a "duplicate".
    if (decision === 'cancel' && ownerSaid.trim() && !/\b(cancel|stop|kill|drop|abort|forget|scrap|halt)\b/i.test(ownerSaid)) {
      return { result: `jobdesk: the owner did not ask to cancel job #${id} (their last message: "${ownerSaid.trim().slice(0, 120)}"). If you think it should stop, say why and ask them.` }
    }
    // The owner asked about a job: that is a question for the leader to answer, not a decision to relay.
    if (option === undefined && (decision === 'answer' || decision === 'changes') && /\?\s*$/.test(ownerSaid.trim())) {
      return { result: `jobdesk: the owner's last message is a question ("${ownerSaid.trim().slice(0, 120)}"), not an answer for job #${id}. Answer the owner; relay a decision only when they state one.` }
    }
    return { result: await answerJob($, id, decision, String(a.text ?? ''), option) }
  }).catch((_$, _e, next) => ({ result: `jobdesk: job_answer failed: ${String(next.error ?? 'unknown error').slice(0, 300)}` }))

  on('tool.run', own('job_status'), async ($, e) => {
    const all = await read($, jobs)
    if (typeof args(e).job === 'number') return { result: showJob(all.find(j => j.id === args(e).job), Number(args(e).job)) }
    const full = args(e).full === true
    const seen = new Set((await read($, leader)).seenEnded ?? [])
    const ended = all.filter(j => isEnded(j.status)).map(j => j.id)
    await update($, leader, l => ({ ...l, seenEnded: ended.slice(-200) }))
    if (!full) {
      // Short: what the leader can act on. Ended jobs it has seen already are counted, not listed.
      const shown = all.filter(j => !isEnded(j.status) || !seen.has(j.id))
      const older = all.length - shown.length
      const queuedN = (await read($, queue)).length
      const b = await read($, settings)
      const now = await $.clock.now()
      const money = b.cfg ? `Budget: ${RUNNERS.map(r => brief(standing(b.cfg!, b.ledger, r, now))).join(' · ')} → next job: ${routeOn('auto', false, b.cfg, b.ledger, now, offRunners(b)).runner ?? 'none (ask the owner)'}${offRunners(b).length ? ` · ${offRunners(b).join(', ')} turned off` : ''}` : offRunners(b).length ? `Runners: ${offRunners(b).join(', ')} turned off in local/config.json; every job runs on ${RUNNERS.filter(r => !offRunners(b).includes(r)).join(', ')}.` : ''
      const lines = [
        await projectsLine($),
        shown.length ? statusText(shown) : all.length ? 'Nothing open, and nothing ended since your last look.' : 'No jobs yet.',
        older ? `(${older} earlier job${older === 1 ? '' : 's'} ended; full: true lists them)` : '',
        queuedN ? `Retro queue: ${queuedN} finished job${queuedN === 1 ? '' : 's'} (retro_run starts a retro)` : '',
        money,
        await windowsLine($),
        await playbooksLine($),
        await routinesText($),
      ]
      return { result: lines.filter(Boolean).join('\n') }
    }
    const list = all
    const queued = (await read($, queue)).length
    const wf = await read($, workflows)
    const tb = await read($, toolbox)
    const lead = await read($, leader)
    const kinds = kindsOf(wf)
    const byCat = new Map<string, string[]>()
    for (const t of tb.tools) byCat.set(t.category ?? 'other', [...(byCat.get(t.category ?? 'other') ?? []), t.name])
    const system = [
      `Kinds: ${Object.keys(kinds).map(k => `${k} (${kinds[k]!.phases.map(p => p.name + (p.gate ? '⏸' : '')).join(' → ')})`).join('; ')}`,
      `Retro queue: ${queued} finished job${queued === 1 ? '' : 's'}${queued ? ' (retro_run starts a retro)' : ''}; ${wf.retros?.length ?? 0} retros applied so far`,
      `Toolbox (${tb.tools.length}): ${[...byCat].map(([c, names]) => `${c}: ${names.join(', ')}`).join(' · ')}`,
      lead.compactedAt ? `Leader: compacted after idle at ${clock(lead.compactedAt)}` : '',
      await budgetText($),
    ]
      .filter(Boolean)
      .join('\n')
    const books = await playbooksLine($)
    return { result: `${list.length === 0 ? 'No jobs yet.' : statusText(list)}\n\n${system}${books ? `\n${books}` : ''}` }
  }).catch((_$, _e, next) => ({ result: `jobdesk: job_status failed: ${String(next.error ?? 'unknown error').slice(0, 300)}` }))

  on('tool.run', own('retro_run'), async ($, e) => ({ result: await startRetro($, typeof args(e).project === 'string' && args(e).project ? String(args(e).project) : undefined) })).catch((_$, _e, next) => ({ result: `jobdesk: retro_run failed: ${String(next.error ?? 'unknown error').slice(0, 300)}` }))

  on('tool.run', own('job_progress'), async ($, e) => {
    const a = args(e)
    const id = Number(a.job)
    const job = await noteJob($, id, String(a.phase ?? ''), String(a.note ?? ''))
    return { result: job ? 'Noted.' : `There is no job #${id}.` }
  }).catch((_$, _e, next) => ({ result: `jobdesk: job_progress failed: ${String(next.error ?? 'unknown error').slice(0, 300)}` }))

  // Gates: read-only phases, cancelled jobs and outward actions, for workers only.
  on('tool.call', async ($, e, next) => {
    if (!e.agentId) {
      // The leader only delegates: reading code, running commands and editing files are a worker's.
      if (ACTIVE && LEAD.delegateOnly !== false && HANDS_ON.has(String(e.tool))) {
        await addLog($, 'deny', `leader: ${e.tool} refused, the leader delegates`)
        return {
          deny: 'jobdesk: the leader delegates and does not do the work itself. Start a job instead (job_start; an investigation with difficulty simple for a quick check). The owner can turn this off with "leader": { "delegateOnly": false } in local/config.json.',
        }
      }
      return next(e)
    }
    const job = (await read($, jobs)).find(j => j.agentId === e.agentId)
    if (!job) return next(e)
    if (job.status === 'cancelled') {
      return { deny: `jobdesk: job #${job.id} was cancelled by the owner. Stop now; reply with one line.` }
    }
    const blocked = async (what: string) => {
      await addLog($, 'deny', what, job.id)
      await patch($, job.id, j => ({ ...j, blocked: [...(j.blocked ?? []), what].slice(-10) }))
    }
    const run = segment(job.phases, job.phase)
    if (String(e.tool).startsWith(T(TOOL_PREFIX))) {
      const name = String(e.tool).slice(T(TOOL_PREFIX).length)
      const tool = (await read($, toolbox)).tools.find(t => t.name === name)
      if (tool?.access === 'write') {
        await blocked(`blocked toolbox ${name}: write tool`)
        return { deny: `jobdesk: ${name} acts outside this machine. Put it in your <job-input> options for the owner instead.` }
      }
      await patch($, job.id, j => ({ ...j, toolsUsed: { ...j.toolsUsed, [name]: (j.toolsUsed?.[name] ?? 0) + 1 } }))
      // The call runs in the worker's project (and worktree): jobdesk names its job, whatever the worker passed.
      return next({ ...e, job: job.id, ...(job.project && !tool?.project ? { project: job.project } : {}) } as typeof e)
    }
    if (e.tool === 'Bash' && typeof e.command === 'string') {
      const command = e.command
      await patch($, job.id, j => ({ ...j, ops: countOp(j.ops, command) }))
    }
    if (WRITE_TOOLS.has(e.tool) && run.every(p => p.readOnly)) {
      await blocked(`blocked ${e.tool}: read-only phase ${run.map(p => p.name).join('/')}`)
      return {
        deny: `jobdesk: job #${job.id} is in read-only phases (${run.map(p => p.name).join(' → ')}). Files change only after the owner approves.`,
      }
    }
    // Read-only phases change nothing through the shell either: no git state or deletion in the owner's checkout.
    // (A job with a worktree has the guard below, which also names the worktree to use.)
    const home = async () => (await $.env.get('HOME').catch(() => undefined)) ?? ''
    const ownCheckout = job.project ? (await read($, projects))[job.project]?.path : await $.session.cwd()
    if (e.tool === 'Bash' && !job.worktree && run.every(p => p.readOnly) && ownCheckout && breaksReadOnly(String(e.command ?? ''), ownCheckout, '', await home())) {
      await blocked(`blocked a change in read-only phase ${run.map(p => p.name).join('/')}`)
      return {
        deny: `jobdesk: job #${job.id} is in read-only phases (${run.map(p => p.name).join(' → ')}): no git state change or deletion in ${ownCheckout}. If the owner wants this done, say so in your report: the leader starts an operation job, which they confirm.`,
      }
    }
    // A job with a worktree changes only that: the project's folder (or the leader's, for its own jobs) is the owner's checkout.
    const checkout = job.worktree ? ownCheckout : undefined
    if (checkout && changesCheckout(String(e.tool), args(e), checkout, job.worktree!.path, await home())) {
      await blocked(`blocked ${e.tool} in the owner's checkout`)
      return {
        deny: `jobdesk: ${checkout} is the owner's own checkout: read it if you need to, but make changes, builds and commits in your worktree ${job.worktree!.path} (branch ${job.worktree!.branch}).`,
      }
    }
    if (e.tool === 'Bash' && typeof e.command === 'string' && OUTWARD.test(e.command)) {
      await blocked(`blocked: ${e.command.slice(0, 50)}`)
      return { deny: `jobdesk: "${e.command.slice(0, 60)}" reaches outside the machine. Ask the owner with a <job-input> block instead.` }
    }
    return next(e)
  }).catch(($, e, next) => {
    if (next.called || !e.agentId) return next(e)
    return { deny: "jobdesk: the job guard failed, so this worker call was not run. Try again, or ask the owner in your <job-input>." }
  })

  // A worker's report: a gate or question goes to the owner, a finished job to the leader.
  on('agent.report', async ($, e, next) => {
    const job = (await read($, jobs)).find(j => j.agentId === e.agentId)
    // A worker no job holds any more (an earlier run, the job ended or moved on): the leader has nothing to act on.
    if (!job && (e.subagentType === WORKER || e.subagentType === RETRO)) return { consumed: 'a report from an earlier run of a jobdesk job' }
    if (!job) return next(e)
    if (job.status === 'cancelled') return { consumed: `job #${job.id} was cancelled` }
    // The run's cost goes on the job; the ledger already has it, in the session's total.
    const ran = (await $.agent.list().catch(() => [])).find(a => a.id === e.agentId)
    if (ran?.cost?.usd) await patch($, job.id, j => ({ ...j, cost: (j.cost ?? 0) + ran.cost!.usd }))
    // A run ended: its slot is free, and a job that waited for it may start.
    if (e.status !== 'completed') {
      const failed = (await finishRun($, job, e.status, e.text)) ?? `jobdesk: job #${job.id} waits for the owner`
      await pump($)
      return { text: failed }
    }
    const said = await finishRun($, job, 'completed', e.text)
    await pump($)
    if (said !== undefined) return { text: said }
    const now = (await read($, jobs)).find(j => j.id === job.id)
    // A routine's green check ends quietly: the leader has nothing to act on.
    if (now && isEnded(now.status)) return { consumed: `job #${job.id} ${now.status}` }
    return { consumed: `job #${job.id} waits for the owner's ${now?.ask?.type ?? 'input'}` }
  }).catch(($, e, next) => next(e))

  // mutate: off (drawing: colours and layout are not behaviour a test should pin down)
  // The inbox: one row above the prompt while anything waits.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const waiting = (await read($, jobs)).filter(j => j.status === 'needs-input')
    if (waiting.length === 0 || e.props.hasSurvey) return next(e)
    const { Box, Text } = $.ui.resolve(e)
    const what = (j: Job) => {
      if (j.kind === 'retro') return `#${j.id} retro proposals`
      const best = j.ask ? choices(j.ask).find(o => o.recommended) : undefined
      return `#${j.id} ${j.ask?.type}${best ? ` (★ ${best.label})` : ''}`
    }
    return (
      <Box>
        <Text color="warning">⏸ {waiting.length > 1 ? `${waiting.length} jobs need` : '1 job needs'} you: </Text>
        <Text>{waiting.map(what).join(', ')}</Text>
        <Text dimColor> · answer in the Jobs pane, or tell me</Text>
      </Box>
    )
  })

  // A jobdesk tool call draws as one quiet line in the chat; ctrl+o shows the whole row, and other tools keep theirs.
  on('ui.render', { component: 'ToolUse' }, async ($, e, next) => {
    const { tool, isRunning, isErrored, isExpanded } = e.props
    if (!tool.startsWith('mcp__jobdesk__') || isExpanded) return next(e)
    const { Text } = $.ui.resolve(e)
    const name = tool.slice('mcp__jobdesk__'.length).replace(/_/g, ' ')
    return <Text dimColor>{`◦ ${name}${isRunning ? ' …' : isErrored ? ' ✗' : ' ✓'}`}</Text>
  })
  // Its result is for the leader to read and sum up: the chat leaves it out, but an error stays, and ctrl+o shows all.
  on('ui.render', { component: 'ToolResult' }, async ($, e, next) => {
    const { tool, isErrored, isExpanded } = e.props
    if (!tool.startsWith('mcp__jobdesk__') || isErrored || isExpanded) return next(e)
    const { Box } = $.ui.resolve(e)
    return <Box />
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Input } = $.ui.resolve(e)
    const list = await read($, jobs)
    const entries = await read($, log)
    const queued = await read($, queue)
    const now = await $.clock.now()
    const model = await $.session.model().catch(() => 'leader')
    const usage = await $.session.usage().catch(() => undefined)
    const cols = e.props.bodyColumns ?? 72
    const frame = Math.floor(now / 250)
    const spin = SPIN[frame % SPIN.length]!
    const count = (st: Job['status']) => list.filter(j => j.status === st).length
    const running = list.filter(j => j.status === 'running')
    const waiting = list.filter(j => j.status === 'needs-input')
    const openRetro = list.find(j => j.kind === 'retro' && !isEnded(j.status))
    const tb = await read($, toolbox)
    const lead = await read($, leader)
    const cr = await read($, creds)
    const credUses = Object.values(cr.uses).reduce((a, b) => a + b, 0)
    const bud = await read($, settings)
    const stands = bud.cfg ? RUNNERS.map(r => standing(bud.cfg!, bud.ledger, r, now)) : []
    const nextRunner = bud.cfg ? routeOn('auto', false, bud.cfg, bud.ledger, now, offRunners(bud)).runner : undefined
    const money = (n: number) => `$${n < 100 ? n.toFixed(2) : Math.round(n)}`
    const calls = Object.values(tb.uses).reduce((a, b) => a + b, 0)
    const inLayer = (layer: Layer) => tb.tools.filter(t => t.layer === layer).length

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
      const end = afterGate(job.phases, job.phase)
      return (
        <Text wrap="wrap">
          {job.phases.map((p, i) => {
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
          <Text bold color={C.accent}>FOREMAN</Text>
          <Text color={C.dim}> · </Text>
          {/* The model the leader's own requests go to: the leader model when set, else the session's. */}
          <Text color={C.text}>{lead.model ?? (LEAD.model || model)}</Text>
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
          <Text color={C.violet}>↻</Text><Text color={C.dim}> retro</Text>
        </Text>
      </Box>
    )
    const barW = Math.max(8, Math.min(24, cols - 40))
    const retroRow = (queued.length > 0 || openRetro) && (
      <Box justifyContent="space-between">
        <Text>
          <Text color={C.violet} bold>↻ retro </Text>
          <Text color={C.text}>{queued.length} queued</Text>
          <Text color={C.dim}>{openRetro ? ` · #${openRetro.id} ${openRetro.status === 'running' ? 'analysing' : 'waits for you'}` : ' · finished jobs to learn from'}</Text>
        </Text>
        {!openRetro && queued.length > 0 && <Button key="retro-run" label="Run retro" onPress={() => startRetro($)} />}
      </Box>
    )
    const session = (
      <Box flexDirection="column" borderStyle="round" borderColor={C.accent} paddingX={1}>
        <Box justifyContent="space-between">
          <Text>
            <Text color={C.accent} bold>{lead.model ?? (LEAD.model || model)}</Text>
            <Text color={C.dim}> · leader{(lead.model ?? LEAD.model) && (lead.model ?? LEAD.model) !== model ? ` · session ${model}` : ''}</Text>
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
          {count('queued') > 0 && <Text color={C.dim}> · {count('queued')} queued</Text>}
          <Text color={C.dim}> · </Text>
          <Text color={C.amber}>{waiting.length} need you</Text>
          <Text color={C.dim}> · </Text>
          <Text color={C.green}>{count('done')} done</Text>
          {count('failed') + count('cancelled') > 0 && <Text color={C.red}> · {count('failed') + count('cancelled')} stopped</Text>}
        </Text>
        {LEAD.idleMinutes > 0 && lead.lastActive > 0 && (
          <Text>
            <Text color={C.dim}>leader </Text>
            {lead.isBusy ? (
              <Text color={C.accent}>busy</Text>
            ) : lead.isCompactedSinceActive && lead.compactedAt ? (
              <Text color={C.green}>compacted {clock(lead.compactedAt)}{lead.tokensBefore ? ` · ${k(lead.tokensBefore)}${lead.tokensAfter !== undefined ? ` → ${k(lead.tokensAfter)}` : ''}` : ''}</Text>
            ) : (
              <Text color={C.text}>idle {ago(now - lead.lastActive)}</Text>
            )}
            {LEAD.model && <Text color={C.dim}> · </Text>}
            {LEAD.model && <Text color={lead.model && lead.model !== LEAD.model ? C.amber : C.cyan}>{(lead.model ?? LEAD.model).replace(/^claude-/, '')}</Text>}
            {LEAD.effort && <Text color={C.dim}> · {LEAD.effort} effort</Text>}
            {LEAD.compactAt > 0 && <Text color={(usage?.context?.tokens ?? 0) > LEAD.compactAt * 0.8 ? C.amber : C.dim}> · {k(usage?.context?.tokens ?? 0)}/{k(LEAD.compactAt)} ctx</Text>}
            <Text color={C.dim}> · stateless · compacts after {LEAD.idleMinutes}m idle</Text>
          </Text>
        )}
        {stands.length > 0 && (
          <Text>
            <Text color={C.green} bold>$ budget </Text>
            {stands.map((st, i) => (
              <Text key={st.runner}>
                {i > 0 && <Text color={C.dim}> · </Text>}
                <Text color={st.runner === 'copilot' ? C.teal : C.blue}>{st.runner} </Text>
                <Text color={st.state === 'out' ? C.red : st.state === 'low' ? C.amber : st.state === 'off' ? C.dim : C.text}>
                  {st.state === 'off' ? 'no limit' : [st.daily ? `${money(st.today)}/${st.daily} day` : '', st.monthly ? `${money(st.month)}/${st.monthly} mo` : ''].filter(Boolean).join(' ')}
                </Text>
              </Text>
            ))}
            <Text color={C.dim}> · next job → </Text>
            <Text color={nextRunner === 'copilot' ? C.teal : nextRunner ? C.blue : C.red}>{nextRunner ?? 'none'}</Text>
            <Text color={C.dim}> · est. · /foreman-budget</Text>
          </Text>
        )}
        <Text>
          <Text color={C.amber} bold>⚿ credentials </Text>
          <Text color={C.text}>{cr.names.length} stored</Text>
          <Text color={C.dim}> · {cr.backend}{credUses ? ` · ${credUses} use${credUses === 1 ? '' : 's'}` : ''} · /foreman-cred</Text>
        </Text>
        <Text>
          <Text color={C.cyan} bold>⚒ toolbox </Text>
          <Text color={C.text}>{inLayer('core')} core</Text>
          <Text color={C.dim}> · </Text>
          <Text color={C.text}>{inLayer('project')} project</Text>
          <Text color={C.dim}> · </Text>
          <Text color={C.text}>{inLayer('personal')} personal</Text>
          <Text color={C.dim}>{calls ? ` · ${calls} call${calls === 1 ? '' : 's'}` : ''}{tb.cached ? ` · ${tb.cached} from cache` : ''} · /foreman-tools</Text>
        </Text>
        {retroRow}
      </Box>
    )

    if (list.length === 0) {
      return (
        <Box flexDirection="column" gap={1}>
          {header}
          {session}
          <Text color={C.dim}>No jobs yet. Ask the leader to delegate, or type /foreman-job {'<kind>'} {'<task>'}.</Text>
          <Text color={C.dim}>Kinds: {Object.keys(kindsOf(await read($, workflows))).join(' · ')}</Text>
        </Box>
      )
    }

    // ---- gate cards: pulse while they wait. Options first, the recommended one marked; then the owner's own answer.
    const gateCard = (job: Job) => {
      const opts = job.ask ? choices(job.ask) : []
      const ownAnswer = (value: string) => {
        const pick = pickOf(value, opts.length)
        if (pick.option !== undefined) return void answerJob($, job.id, 'approve', pick.text, pick.option)
        if (pick.text) void answerJob($, job.id, job.ask?.type === 'question' ? 'answer' : 'changes', pick.text)
      }
      return (
        <Box flexDirection="column" borderStyle="round" borderColor={pulse(frame)} paddingX={1}>
          <Box justifyContent="space-between">
            <Text bold color={pulse(frame)}>⏸ {(job.ask?.type ?? 'input').toUpperCase().replace('-', ' ')}</Text>
            <Text color={C.dim}>#{job.id} · waiting {ago(now - (job.ask?.at ?? job.updatedAt))}</Text>
          </Box>
          <Text bold>
            {job.runner === 'copilot' && <Text color={C.teal}>⌁ COPILOT · {job.model} · </Text>}
            <Text color={C.text}>{job.project ? `${job.project} · ` : ''}{job.kind} · {job.title}</Text>
          </Text>
          {pipeline(job)}
          <Text color={C.text} wrap="wrap" maxLines={6}>{job.ask?.text}</Text>
          {opts.map((o, i) => (
            <Box flexDirection="column">
              <Button
                key={`opt-${job.id}-${i + 1}`}
                label={`${i + 1}. ${o.label}${o.recommended ? '  ★ recommended' : ''}`}
                variant={o.recommended ? 'primary' : undefined}
                onPress={() => answerJob($, job.id, 'approve', '', i + 1)}
              />
              {o.detail && <Text color={C.dim} wrap="wrap">{'   '}{o.detail}</Text>}
            </Box>
          ))}
          <Input
            key={`reply-${job.id}`}
            placeholder={`${opts.length + 1}. Your own answer…${opts.length ? `  (or "2: note" picks 2 with a note)` : ''}`}
            submitLabel="send"
            onSubmit={ownAnswer}
          />
          <Box>
            <Button key={`cancel-${job.id}`} label="Cancel job" onPress={() => answerJob($, job.id, 'cancel')} />
          </Box>
        </Box>
      )
    }

    // ---- the retro's proposals: each accepted or rejected, the recommended ones accepted to start with
    const retroCard = (job: Job) => {
      const props = job.proposals ?? []
      const isOn = (id: string, rec: boolean) => job.picks?.[id] ?? rec
      const n = props.filter(p => isOn(p.id, p.recommended)).length
      return (
        <Box flexDirection="column" borderStyle="round" borderColor={C.violet} paddingX={1}>
          <Box justifyContent="space-between">
            <Text bold color={C.violet}>↻ RETRO PROPOSALS</Text>
            <Text color={C.dim}>#{job.id} · {job.retroOf?.length ?? 0} jobs · waiting {ago(now - (job.ask?.at ?? job.updatedAt))}</Text>
          </Box>
          <Text color={C.text} wrap="wrap" maxLines={4}>{job.ask?.text}</Text>
          {props.length === 0 && <Text color={C.dim}>No proposals: nothing stood out.</Text>}
          {props.map(p => (
            <Box flexDirection="column">
              <Button
                key={`prop-${job.id}-${p.id}`}
                label={`${isOn(p.id, p.recommended) ? '☑' : '☐'} ${p.title}${p.recommended ? '  ★ recommended' : ''}`}
                onPress={() => toggleProposal($, job.id, p.id)}
              />
              <Text color={C.cyan} wrap="wrap">{'   '}{proposalLine(p)}</Text>
              <Text color={C.dim} wrap="wrap">{'   '}why: {p.why}{p.evidence.length ? ` · jobs ${p.evidence.map(x => `#${x}`).join(' ')}` : ''}</Text>
            </Box>
          ))}
          <Box gap={1}>
            <Button key={`apply-${job.id}`} label={n ? `Apply ${n} accepted` : 'Close retro, apply nothing'} variant="primary" onPress={() => answerJob($, job.id, 'approve')} />
            <Button key={`cancel-${job.id}`} label="Cancel retro" onPress={() => answerJob($, job.id, 'cancel')} />
          </Box>
          <Input
            key={`reply-${job.id}`}
            placeholder="Your own comment: ask the retro to rework its proposals…"
            submitLabel="send"
            onSubmit={value => {
              if (value.trim()) void answerJob($, job.id, 'changes', value)
            }}
          />
        </Box>
      )
    }
    const gates = waiting.map(job => (job.kind === 'retro' ? retroCard(job) : gateCard(job)))

    // ---- running job cards
    const workers = running.slice(-2).map(job => {
      const tint = job.kind === 'retro' ? C.violet : job.runner === 'copilot' ? C.teal : C.blue
      return (
        <Box flexDirection="column" borderStyle="round" borderColor={tint} paddingX={1}>
          <Box justifyContent="space-between">
            <Text>
              {job.runner === 'copilot' && <Text color={C.teal} bold>COPILOT </Text>}
              <Text color={tint} bold>{job.kind === 'retro' ? '↻ RETRO' : job.kind.toUpperCase()}</Text>
              <Text color={C.dim}> · </Text>
              <Text color={C.text}>{job.project ? `${job.project} · ` : ''}{job.title}</Text>
            </Text>
            <Text color={C.dim}>#{job.id} · {ago(now - job.startedAt)}</Text>
          </Box>
          {pipeline(job)}
          <Text color={C.dim} wrap="truncate-end">
            {spin} {job.note ?? 'starting…'}
            {job.runner === 'copilot' && <Text color={C.teal}>  · {job.model}</Text>}
          </Text>
        </Box>
      )
    })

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
        const ended = isEnded(at.status) && t > at.at + span / laneW
        if (ended) cells.push({ ch: '·', color: C.faint })
        else if (at.status === 'needs-input') cells.push({ ch: '▒', color: C.amber })
        else if (at.status === 'running')
          cells.push({ ch: job.runner === 'copilot' ? '═' : job.kind === 'retro' ? '┅' : '━', color: job.kind === 'retro' ? C.violet : PHASE[at.phase % PHASE.length]! })
        else if (at.status === 'done') cells.push({ ch: '●', color: C.green })
        else if (at.status === 'queued') cells.push({ ch: '·', color: C.dim })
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
      job.status === 'running' ? <Text color={job.kind === 'retro' ? C.violet : C.blue}>{spin}</Text>
      : job.status === 'needs-input' ? <Text color={pulse(frame)}>⏸</Text>
      : job.status === 'done' ? <Text color={C.green}>✓</Text>
      : job.status === 'queued' ? <Text color={C.dim}>…</Text>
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
            <Text color={job.kind === 'retro' ? C.violet : job.runner === 'copilot' ? C.teal : C.text}>
              {' '}{`#${job.id}${job.runner === 'copilot' ? '⌁' : job.kind === 'retro' ? '↻' : ''} ${job.project ? `${job.project}: ` : ''}${job.title}`.slice(0, titleW).padEnd(titleW)}{' '}
            </Text>
            {lane(job)}
            <Text color={C.dim}> {ago((job.status === 'running' || job.status === 'needs-input' ? now : job.updatedAt) - job.startedAt).padStart(4)}</Text>
          </Text>
        ))}
      </Box>
    )

    // ---- session log
    const LOGC: Record<LogEntry['kind'], string> = {
      start: C.cyan, phase: C.blue, gate: C.amber, answer: C.violet, done: C.green, fail: C.red, deny: C.red, note: C.dim, retro: C.violet, leader: C.accent, cred: C.amber,
    }
    const gateRows = waiting.reduce((n, j) => n + 8 + (j.kind === 'retro' ? (j.proposals?.length ?? 0) * 3 : (j.ask ? choices(j.ask).length * 2 : 0)), 0)
    const room = (e.props.scroll?.bodyRows ?? 40) - 18 - gateRows - Math.min(2, running.length) * 5 - shownJobs.length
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

// (the rest of the file is drawing too: colours, spinners, number formats)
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

