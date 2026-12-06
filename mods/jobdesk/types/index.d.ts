/** A job kind: the built-in ones, a kind a retro added, or `retro` itself. */
export type KindName = string

/** One phase of a kind's workflow. `gate`: the owner answers before the job goes past it. */
/** `model`: what a Claude worker runs this phase on (an alias such as haiku, sonnet, opus, or a full id); absent, the session's. */
export type Phase = { name: string; gate?: 'plan-approval' | 'review'; readOnly?: boolean; model?: string }

export type Kind = { about: string; phases: Phase[] }

export type AskType = 'plan-approval' | 'review' | 'question'

/**
 * One answer the worker offers the owner. `approve`: picking it passes the
 * gate; any other option sends the job back to the worker with that choice.
 */
export type Option = { label: string; detail?: string; recommended?: boolean; approve?: boolean }

/** `before`: what the worker wrote ahead of its <job-input> block (findings, the plan in full), for the owner to read. */
export type Ask = { type: AskType; text: string; at: number; options?: Option[]; before?: string }

/** How the owner answered one gate or question, kept for the retro. */
export type Answer = {
  at: number
  gate: AskType
  phase: string
  decision: string
  option?: string
  text?: string
  /** The option picked was the one the worker recommended. */
  recommended?: boolean
  /** jobdesk answered by an auto-gate rule, not the owner. */
  auto?: boolean
}

export type JobStatus = 'queued' | 'running' | 'needs-input' | 'done' | 'failed' | 'cancelled'

/** Where a toolbox tool comes from: the mod's setup, the repo, or the owner's home. */
export type Layer = 'core' | 'project' | 'personal'

/** What a tool is for, to group and find it: code (GitHub…), tracker (Jira…), tests, data (service APIs), search, docs, or a name of your own. */
export type ToolCategory = string

/** An HTTP tool's request. `{param}` puts a parameter in (URL-encoded in the url, JSON in the body); `${VAR}` a variable. */
export type ToolRequest = {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  url: string
  headers?: Record<string, string>
  /** `bearer:${TOKEN}` or `basic:${USER}:${TOKEN}`. */
  auth?: string
  body?: string
}

/**
 * A toolbox tool. `shell`: a bash snippet, parameters as $1, $2, … in order.
 * `http`: a request built from `request`, its JSON answer cut down by `pick`
 * (a jq filter) when jq is installed.
 */
export type ToolDef = {
  name: string
  description: string
  /** false: never answer this read tool from jobdesk's short cache (its answer changes by the minute). */
  cache?: boolean
  type: 'shell' | 'http'
  run?: string
  request?: ToolRequest
  pick?: string
  /** `raw`: put the value in a URL as is (a path), not URL-encoded. */
  params: { name: string; description: string; optional?: boolean; raw?: boolean }[]
  /** read: looks only. write: changes something outside (a comment, a transition); workers may not call it. */
  access: 'read' | 'write'
  category?: ToolCategory
  /** github, jira, … */
  system?: string
  /** Variables the tool needs, from the environment or the personal config. */
  needs?: string[]
}

/** One tools.json: tools, plus variables and disabled tool names (personal config). */
export type ToolFile = { tools: ToolDef[]; env?: Record<string, string>; disable?: string[] }

/** The merged toolbox as loaded; `files` are the files it was read from. */
export type Toolbox = {
  /** `project`: a project's own tool, named tb_<project>_<tool>, run in that project. */
  tools: (ToolDef & { layer: Layer; overrides?: Layer; project?: string })[]
  env: Record<string, string>
  disabled: string[]
  /** Calls answered from the cache this session. */
  cached?: number
  /** Calls per tool this session. */
  uses: Record<string, number>
  files?: string[]
}

/** How often a job ran one operation (a command's shape), with one real example. */
export type OpCount = { n: number; example: string }

/** A change a retro proposes; the owner accepts or rejects each one. */
export type Proposal = {
  id: string
  type: 'workflow' | 'worker-guidance' | 'leader-guidance' | 'tool' | 'auto-gate' | 'knowledge' | 'playbook'
  title: string
  why: string
  /** The job numbers that show the pattern. */
  evidence: number[]
  /** Whether the retro agent would apply it. */
  recommended: boolean
  /** workflow: the kind it changes or adds, with its whole new phase list. */
  kind?: string
  about?: string
  phases?: Phase[]
  /** auto-gate: the gate's phase name (with `kind`). */
  phase?: string
  /** worker-guidance: `all` or a kind. */
  scope?: string
  /** worker-guidance and leader-guidance: the rule to add, or with `remove` the rule to drop. */
  text?: string
  remove?: boolean
  /** playbook: the recipe to add or replace (by name), or with `remove` the one to drop. */
  playbook?: Playbook
  /** tool: the new tool and where it goes. */
  tool?: ToolDef
  layer?: 'project' | 'personal'
}

/** What a scan of a project's top folder found. */
export type ProjectFacts = { language?: string; about?: string; commands: { test?: string; build?: string; lint?: string } }

/**
 * A project the leader works on, from projects/<name>/ in the leader repo:
 * project.json (path and facts), knowledge.md, workflows.json, tools.json.
 * `onboarding`: pending until its onboarding job starts, done once its
 * knowledge file was approved. `missing`: its folder is not on disk now.
 */
export type Project = {
  name: string
  path: string
  about?: string
  language?: string
  branch?: string
  commands?: ProjectFacts['commands']
  scannedAt?: number
  onboarding?: 'pending' | 'started' | 'done'
  knowledge?: string
  /** The commit the knowledge file was written against (HEAD when the owner accepted it). */
  knowledgeAt?: string
  /** Why the knowledge looks stale now, from the last check; not saved in project.json. */
  stale?: string
  workflows?: Workflows
  missing?: boolean
}

export type Job = {
  id: number
  kind: KindName
  /** The project the job works on; absent, the leader's own folder. */
  project?: string
  /** An onboarding job's draft of the project's knowledge file, saved when the owner accepts it. */
  knowledgeDraft?: string
  title: string
  task: string
  /** The kind's phases when the job started: a retro may change the kind later. */
  phases: Phase[]
  /** Index of the phase the current run starts at. */
  phase: number
  status: JobStatus
  agentId?: string
  ask?: Ask
  /** Last progress note a worker sent. */
  note?: string
  /** The latest few notes, for the retro. */
  notes?: string[]
  /**
   * The playbook the leader offered this job. `of`: the project whose playbook
   * it is, absent for the leader's own. `lowered`: its Claude phases run one
   * model tier down (the playbook is proven).
   */
  playbook?: { name: string; of?: string; lowered?: boolean }
  /** A routine's job: its check (with the status it reported), or the debug job a red check started. */
  routine?: { name: string; status?: 'green' | 'red' | 'unknown' | 'failed'; debugOf?: number; debug?: number }
  /** Facts a worker reported about the project (<knowledge-note>), for the retro to propose into knowledge.md. */
  learned?: string[]
  result?: string
  startedAt: number
  updatedAt: number
  /** Who runs the job: a Claude subagent of this session (default) or Copilot CLI. */
  runner?: 'claude' | 'copilot'
  /** The model a Copilot job runs on. */
  model?: string
  /** How hard the leader judged the job: it sets a Claude worker's model (simple: haiku, normal: sonnet, hard: opus). */
  difficulty?: 'simple' | 'normal' | 'hard'
  /** A Copilot session id seen in its output, to resume after a gate. */
  session?: string
  /** Each change of status or phase, for the timeline lanes. */
  history?: { at: number; status: JobStatus; phase: number }[]
  /** Every answer the owner gave this job. */
  answers?: Answer[]
  /** Tool calls the guard refused. */
  blocked?: string[]
  /** Runs that could not fork the worker and started a fresh one. */
  fallbacks?: number
  /** Shell operations the job's workers ran, by shape, and toolbox tools they called. */
  ops?: Record<string, OpCount>
  toolsUsed?: Record<string, number>
  /** What its runs cost so far, estimated, in US dollars. */
  cost?: number
  /** The phase the worker last reported, and the model its last request went to. */
  phaseNow?: string
  modelNow?: string
  /** The git worktree a job that changes code runs in: its own folder and branch, from `base`. */
  /** `tip`: the branch's last commit when the job ended, so its outcome is found after the branch is deleted. */
  worktree?: { path: string; branch: string; base: string; tip?: string }
  /** What became of the branch after the job ended: merged, CI, reverted. */
  outcome?: Outcome
  /** Jobs that must be done before this one starts. */
  after?: number[]
  /** What the leader asked for: the runner is chosen by the spend limits when the job starts. */
  request?: { runner: Runner | 'auto'; force?: boolean }
  /** Set when the job was restored from an earlier session. */
  restored?: boolean
  /** A retro job: the records it covers, its proposals and the owner's picks. */
  retroOf?: number[]
  proposals?: Proposal[]
  picks?: Record<string, boolean>
}

/** What became of a finished job's branch, from git and its PR. Checked for a while after the job ends; final once nothing more is expected to change. */
export type Outcome = {
  checkedAt: number
  final: boolean
  /** The branch's tip, kept so the check still finds the work once the branch is deleted. */
  tip?: string
  merged?: boolean
  mergedAt?: number
  reverted?: boolean
  ci?: 'passed' | 'failed' | 'pending' | 'none'
  pr?: { number: number; url: string; state: 'open' | 'merged' | 'closed' }
  /** Why the check stopped, when it did not stop on a merge. */
  note?: string
}

/** What the retro learns from one finished job, built by the mod from what it tracked. */
export type RetroRecord = {
  job: number
  kind: KindName
  runner: 'claude' | 'copilot'
  model?: string
  title: string
  task: string
  outcome: 'done' | 'failed' | 'cancelled'
  result?: string
  phases: string
  /** Time workers ran and time the job waited on the owner. */
  runMs: number
  waitMs: number
  /** How often each gate was asked: more than once means the owner sent it back. */
  rounds: Record<string, number>
  answers: Answer[]
  blocked: string[]
  notes: string[]
  /** The playbook the job was offered, and whether it ran a tier down. */
  playbook?: { name: string; of?: string; lowered?: boolean }
  /** A routine's job: its check (with the status it reported), or the debug job a red check started. */
  routine?: { name: string; status?: 'green' | 'red' | 'unknown' | 'failed'; debugOf?: number; debug?: number }
  /** Facts the workers reported about the project, for the retro. */
  learned?: string[]
  fallbacks: number
  ops?: Record<string, OpCount>
  toolsUsed?: Record<string, number>
  /** What the job's runs cost, estimated, in US dollars. */
  cost?: number
  project?: string
  /** What became of the job's branch: the check keeps it current while the record waits for a retro. */
  branch?: Outcome
  endedAt: number
}

/** `.claude/jobdesk/workflows.json`: what retros changed, in the repo for review. */
export type Workflows = {
  kinds?: Record<string, Kind>
  guidance?: { leader?: string[]; worker?: Record<string, string[]> }
  retros?: { at: number; job: number; jobs: number[]; applied: { id: string; type: string; title: string; why: string }[]; rejected: { id: string; title: string }[] }[]
  /** Gates jobdesk approves with the worker's recommended option, without asking: the owner accepted each from a retro. */
  autoGates?: AutoGate[]
  /** Recipes retros saw work, offered to workers on jobs they fit. */
  playbooks?: Playbook[]
  /** A project's daily checks, which jobdesk runs by itself (see hooks/routines.ts). */
  routines?: unknown
}

/**
 * A daily check on a project: at `at` (local "HH:MM") jobdesk starts an execution job with `task`, offering
 * `playbook`. Green is logged; red starts a debug job (an investigation with `debug.playbook`), unless debug is false.
 */
export type Routine = { name: string; at: string; task: string; playbook?: string; difficulty?: 'simple' | 'normal' | 'hard'; debug?: { playbook?: string; difficulty?: 'simple' | 'normal' | 'hard' } | false }

/**
 * A procedure that settled but still needs judgement: the steps, the
 * commands, what to check after each. Offered to a worker, never imposed.
 */
export type Playbook = { name: string; about: string; when: string; steps: string[]; retro?: number; at?: number }

/** How a playbook's jobs went: worked, failed, and the successes in a row since the last failure. */
export type PlaybookStats = { worked: number; failed: number; streak: number }

/** A gate the owner always approved as recommended: jobdesk approves it by itself. */
export type AutoGate = { kind: string; phase: string; why: string; retro: number; at: number }

/** How the owner answered one gate of one kind, across finished jobs: the evidence for an auto-gate. */
export type GateStat = { kind: string; phase: string; asked: number; asRecommended: number; sentBack: number; jobs: number[] }

/** One line of the session log. */
export type LogEntry = { at: number; job?: number; kind: 'start' | 'phase' | 'gate' | 'answer' | 'done' | 'fail' | 'deny' | 'note' | 'retro' | 'leader' | 'cred'; text: string }

/**
 * The credential store as jobdesk sees it: names and policy, never values.
 * `allow`: tool names or globs (`jira_*`) that may receive the credential;
 * core tools that list it in `needs` may by default. `hosts`: when set, an
 * http tool gets it only for a URL on one of these hosts.
 */
export type CredPolicy = { allow?: string[]; hosts?: string[] }
export type Creds = { backend: string; names: string[]; policy: Record<string, CredPolicy>; uses: Record<string, number>; error?: string }

/** The leader's loop as jobdesk sees it, for idle compaction. */
export type Leader = {
  isBusy: boolean
  lastActive: number
  compactedAt?: number
  tokensBefore?: number
  tokensAfter?: number
  isCompactedSinceActive?: boolean
  /** The model the leader's last request went to. */
  model?: string
  /** Ended jobs the leader has read in job_status: the short status counts them instead of listing them again. */
  seenEnded?: number[]
}

export type Runner = 'claude' | 'copilot'

/** One runner's limits in US dollars. `switchAt`: the share of a limit at which jobs go to the other runner. */
export type Limits = { daily?: number; monthly?: number; switchAt?: number }
export type CopilotLimits = Limits & {
  /** What one AI credit (AIC) costs, as Copilot's usage page counts them (default 0.01: $400 is 40,000 AIC). */
  creditUsd?: number
  /** What one premium request costs (default 0.04), for output that counts requests instead of credits. */
  premiumRequestUsd?: number
  /** A run's cost when its output names no credits or premium requests (default: one request). */
  perRunUsd?: number
}

/** `budgets` in ~/.claude/jobdesk/config.json: each developer's own. A runner left out is not offered as a fallback. */
export type BudgetConfig = {
  claude?: Limits
  copilot?: CopilotLimits
  /** The default share for both runners (0.8). */
  switchAt?: number
  /** While Claude is past its switchAt share, its workers run one model tier down (opus → sonnet → haiku). Default true. */
  downgrade?: boolean
  /** The runner a job goes to while both are within their limits (claude). */
  prefer?: Runner
}

/** Spend by local day, per runner, kept across sessions and projects. `seen`: the session totals already counted. */
export type Ledger = { days: Record<string, Partial<Record<Runner, number>>>; seen: Record<string, number> }

/** How many jobs each runner runs at once. */
export type Slots = { claude: number; copilot: number }

/**
 * The developer's settings from ~/.claude/jobdesk/config.json (spend limits,
 * parallel slots, worktrees, the digest time) and the spend ledger.
 */
/** `copilot`: off with enabled: false (a setup where Copilot can't be used); `models`: a Copilot model per difficulty. */
export type DevSettings = { cfg?: BudgetConfig; ledger: Ledger; slots?: Partial<Slots>; worktrees?: boolean; digest?: string; retro?: RetroSchedule; copilot?: { enabled: boolean; models: Partial<Record<'simple' | 'normal' | 'hard', string>> } }

/**
 * When a retro starts by itself (local/config.json `retro`): once a project has
 * `after` finished jobs no retro covered yet, and at digest time when it has at
 * least `atDigest`. Absent, retros start only when asked. Either way the
 * proposals wait for the owner.
 */
export type RetroSchedule = { after?: number; atDigest?: number }

declare module 'claude-code' {
  interface PluginState {
    jobdesk: { jobs: Shaped<Job[]>; log: LogEntry[]; queue: RetroRecord[]; workflows: Workflows; toolbox: Toolbox; leader: Leader; creds: Creds; settings: DevSettings; projects: Record<string, Project> }
  }
}
