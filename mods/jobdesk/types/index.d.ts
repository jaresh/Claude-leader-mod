export type KindName = 'implementation' | 'investigation' | 'review-followup'

/** One phase of a kind's workflow. `gate`: the owner answers before the job goes past it. */
export type Phase = { name: string; gate?: 'plan-approval' | 'review'; readOnly?: boolean }

export type AskType = 'plan-approval' | 'review' | 'question'
export type Ask = { type: AskType; text: string; at: number }

export type JobStatus = 'running' | 'needs-input' | 'done' | 'failed' | 'cancelled'

export type Job = {
  id: number
  kind: KindName
  title: string
  task: string
  /** Index of the phase the current run starts at. */
  phase: number
  status: JobStatus
  agentId?: string
  ask?: Ask
  /** Last progress note a worker sent. */
  note?: string
  result?: string
  startedAt: number
  updatedAt: number
  /** Who runs the job: a Claude subagent of this session (default) or Copilot CLI. */
  runner?: 'claude' | 'copilot'
  /** The model a Copilot job runs on. */
  model?: string
  /** A Copilot session id seen in its output, to resume after a gate. */
  session?: string
  /** Each change of status or phase, for the timeline lanes. */
  history?: { at: number; status: JobStatus; phase: number }[]
}

/** One line of the session log. */
export type LogEntry = { at: number; job?: number; kind: 'start' | 'phase' | 'gate' | 'answer' | 'done' | 'fail' | 'deny' | 'note'; text: string }

declare module 'claude-code' {
  interface PluginState {
    jobdesk: { jobs: Shaped<Job[]>; log: LogEntry[] }
  }
}
