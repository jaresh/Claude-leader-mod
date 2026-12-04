/** One row of the diff. `line` is the new file's line number (old for removed lines). */
export type DiffLine = { path: string; kind: '+' | '-' | ' ' | '@'; text: string; line: number }

export type Comment = {
  id: number
  path: string
  line: number
  text: string
  by: 'agent' | 'you'
  severity?: 'bug' | 'warning' | 'nit'
  status: 'open' | 'accepted' | 'dismissed'
}

export type Review = {
  base: string
  status: 'idle' | 'reviewing' | 'ready' | 'sent'
  lines: DiffLine[]
  selected: number
  comments: Comment[]
  agentId?: string
  sentTo?: string
}

declare module 'claude-code' {
  interface PluginState {
    reviewdesk: { review: Shaped<Review> }
  }
}
