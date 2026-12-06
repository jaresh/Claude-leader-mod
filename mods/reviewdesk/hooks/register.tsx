import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Comment, DiffLine, Review } from '../types'

// reviewdesk: a reviewer agent reads the diff and leaves findings on lines; the
// owner walks the diff in a pane, accepts or dismisses findings, adds comments
// on any line, and sends the review on as a fix job (jobdesk) or to the leader.

const PANE = 'reviewdesk'
const REVIEWER = 'reviewdesk:reviewer'
const EMPTY: Review = { base: 'HEAD', status: 'idle', lines: [], selected: 0, comments: [] }
const review = atom({ plugin: 'reviewdesk', key: 'review' } as const, EMPTY, { shape: 'review-1' })

type $ = EngineInterface

/** Parses `git diff` output into rows, numbering each by its file line. */
export function parseDiff(diff: string): DiffLine[] {
  const out: DiffLine[] = []
  let path = ''
  let oldLine = 0
  let newLine = 0
  for (const raw of diff.split('\n')) {
    if (raw.startsWith('+++ ')) {
      path = raw.replace(/^\+\+\+ (b\/)?/, '')
      continue
    }
    if (raw.startsWith('diff --git') || raw.startsWith('index ') || raw.startsWith('--- ') || raw.startsWith('new file') || raw.startsWith('deleted file')) continue
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)/.exec(raw)
    if (hunk) {
      oldLine = Number(hunk[1])
      newLine = Number(hunk[2])
      out.push({ path, kind: '@', text: raw, line: newLine })
      continue
    }
    if (!path || raw.startsWith('\\')) continue
    if (raw.startsWith('+')) out.push({ path, kind: '+', text: raw.slice(1), line: newLine++ })
    else if (raw.startsWith('-')) out.push({ path, kind: '-', text: raw.slice(1), line: oldLine++ })
    else if (raw.startsWith(' ') || raw === '') {
      if (raw === '' && out.length === 0) continue
      out.push({ path, kind: ' ', text: raw.slice(1), line: newLine++ })
      oldLine++
    }
  }
  return out
}

export function parseFindings(text: string): Omit<Comment, 'id' | 'by' | 'status'>[] {
  const block = /<findings>([\s\S]*?)<\/findings>/.exec(text)
  if (!block) return []
  try {
    const list = JSON.parse(block[1] ?? '[]') as unknown[]
    return list.flatMap(item => {
      const f = item as Record<string, unknown>
      if (typeof f.path !== 'string' || typeof f.line !== 'number' || typeof f.text !== 'string') return []
      const severity = (['bug', 'warning', 'nit'] as const).find(s => s === f.severity) ?? 'warning'
      return [{ path: f.path, line: f.line, text: f.text, severity }]
    })
  } catch {
    return []
  }
}

/** The row a comment sits under: the first non-removed row of that file and line. */
function rowOf(lines: DiffLine[], path: string, line: number): number {
  const i = lines.findIndex(l => l.path === path && l.line === line && (l.kind === '+' || l.kind === ' '))
  return i >= 0 ? i : lines.findIndex(l => l.path === path && l.line === line)
}

const REVIEWER_PROMPT = `You are a careful code reviewer. You get a git diff. Read the changed files around it when you need context (Read, Grep). Do not change anything.

Report only real problems: bugs, missing error handling, security issues, confusing names. At most 8 findings. Each finding is on one line of the NEW file (a line starting with + or a context line), numbered as in the new file.

End your final message with exactly one block:
<findings>[{"path": "src/file.ts", "line": 12, "severity": "bug|warning|nit", "text": "what is wrong and what to do, one or two sentences"}]</findings>`

async function cwdOf($: $): Promise<string> {
  return $.session.cwd()
}

export async function startReview($: $, base = 'HEAD'): Promise<string> {
  const cwd = await cwdOf($)
  const ran = await $.process.run(['git', 'diff', '--unified=3', base], { cwd, timeoutMs: 20_000 })
  if (ran.exitCode !== 0) return `git diff failed: ${ran.stderr.trim()}`
  const lines = parseDiff(ran.stdout)
  if (lines.length === 0) return `No changes against ${base}.`
  const files = [...new Set(lines.map(l => l.path))]
  await update($, review, () => ({ ...EMPTY, base, status: 'reviewing' as const, lines, selected: Math.max(0, lines.findIndex(l => l.kind === '+')) }))
  void $.ui.open({ id: PANE, title: 'Review' })
  const spawned = await $.agent.spawn({
    subagentType: REVIEWER,
    description: `review against ${base}`,
    prompt: `Review this diff against ${base} (${files.length} files: ${files.join(', ')}).\n\n${ran.stdout.slice(0, 60_000)}`,
  })
  if (spawned.deny !== undefined) {
    await update($, review, r => ({ ...r, status: 'ready' as const }))
    return `Diff loaded, but the reviewer could not start: ${spawned.deny}. You can still comment on lines.`
  }
  const agentId =
    spawned.agentId ?? (await $.agent.list()).filter(a => a.description === `review against ${base}`).at(-1)?.id
  await update($, review, r => ({ ...r, agentId }))
  refresh($)
  return `Reviewing ${files.length} file${files.length > 1 ? 's' : ''} against ${base}. The Review pane shows the diff; findings land on their lines.`
}

function refresh($: $): void {
  $.ui.invalidate('ui.render')
}

async function select($: $, fn: (r: Review) => number): Promise<void> {
  await update($, review, r => ({ ...r, selected: Math.min(Math.max(0, fn(r)), Math.max(0, r.lines.length - 1)) }))
}

/** Moves to the next row (after the selected one) that holds an open comment. */
function nextCommented(r: Review): number {
  const rows = r.comments
    .filter(c => c.status === 'open')
    .map(c => rowOf(r.lines, c.path, c.line))
    .filter(i => i >= 0)
    .sort((a, b) => a - b)
  return rows.find(i => i > r.selected) ?? rows[0] ?? r.selected
}

export async function addComment($: $, path: string, line: number, text: string): Promise<string> {
  let added: Comment | undefined
  await update($, review, r => {
    const id = r.comments.reduce((m, c) => Math.max(m, c.id), 0) + 1
    added = { id, path, line, text, by: 'you', status: 'open' }
    const row = rowOf(r.lines, path, line)
    return { ...r, comments: [...r.comments, added], selected: row >= 0 ? row : r.selected }
  })
  refresh($)
  return `Comment ${added?.id} on ${path}:${line}.`
}

async function setStatus($: $, id: number, status: Comment['status']): Promise<void> {
  await update($, review, r => ({ ...r, comments: r.comments.map(c => (c.id === id ? { ...c, status } : c)) }))
  refresh($)
}

export function reviewText(r: Review): string {
  const keep = r.comments.filter(c => (c.by === 'you' && c.status !== 'dismissed') || c.status === 'accepted')
  return keep
    .map(c => `- ${c.path}:${c.line} [${c.by === 'agent' ? `reviewer, ${c.severity}` : 'owner'}] ${c.text}`)
    .join('\n')
}

export async function sendReview($: $): Promise<string> {
  const r = await read($, review)
  const body = reviewText(r)
  if (!body) return 'Nothing to send: accept a finding or add a comment first.'
  const task = `Fix these code review comments (diff against ${r.base}). Owner comments must be addressed; reviewer findings were accepted by the owner.\n${body}`
  const tools = await $.tool.list()
  let sentTo = 'the leader'
  if (tools.some(t => t.name === 'mcp__jobdesk__job_start')) {
    const started = await $.tool.call({
      tool: 'mcp__jobdesk__job_start',
      kind: 'review-followup',
      title: `Review fixes (${body.split('\n').length} comments)`,
      task,
    } as never)
    sentTo = String((started as { result?: unknown }).result ?? 'jobdesk')
  } else {
    await $.prompt.submit({ text: task })
  }
  await update($, review, x => ({ ...x, status: 'sent' as const, sentTo }))
  refresh($)
  return `Review sent: ${sentTo}`
}

const MARK: Record<DiffLine['kind'], string> = { '+': '+', '-': '-', ' ': ' ', '@': '' }

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.agent.register({
      name: 'reviewer',
      description: 'Reviews a git diff and reports findings on lines. Started by /reviewdesk.',
      prompt: REVIEWER_PROMPT,
      tools: ['Read', 'Grep', 'Glob'],
    })
    // One refused registration (a name taken by a built-in) must not stop the rest.
    const soft = (p: Promise<unknown>) => p.catch(err => $.ui.log(`reviewdesk: ${String(err)}`))
    await soft($.command.register({
      name: 'foreman-review',
      description: 'Review the working changes with an agent, comments on lines: /foreman-review [base] · /foreman-review open · /foreman-review send',
      argumentHint: '[base] | open | send',
    }))
    await soft($.command.register({
      name: 'foreman-comment',
      description: 'Comment on a diff line: /foreman-comment <path:line> <text>, or select code with the mouse and /foreman-comment <text>',
      argumentHint: '[path:line] <text>',
    }))
    await $.tool.register({
      name: 'review_start',
      isDeferred: false,
      description: "Start an agent code review of the working changes against a base (default HEAD). Findings appear on lines in the Review pane for the owner to accept, dismiss or comment on.",
      inputSchema: { type: 'object', properties: { base: { type: 'string' } } },
    })
    return next(e)
  })

  on('agent.offer', { agent: REVIEWER }, () => ({ isOffered: false })).catch(() => ({ isOffered: false }))

  on('tool.run', { tool: 'mcp__reviewdesk__review_start' as unknown as RegExp }, async ($, e) => ({
    result: await startReview($, String((e as unknown as Record<string, unknown>).base ?? 'HEAD')),
  })).catch((_$, _e, next) => ({ result: `reviewdesk: review_start failed: ${String(next.error ?? 'unknown error').slice(0, 300)}` }))

  on('command.run', { command: 'foreman-review' }, async ($, e) => {
    const arg = String(e.args ?? '').trim()
    if (arg === 'send') return { text: await sendReview($) }
    if (arg === 'open') {
      await $.ui.open({ id: PANE, title: 'Review', focus: true })
      return { text: 'Review pane has the keyboard: j/k move, n next comment, a accept, d dismiss, s send, Tab to the comment field, Esc back to the prompt.' }
    }
    return { text: await startReview($, arg || 'HEAD') }
  })

  on('command.run', { command: 'foreman-comment' }, async ($, e) => {
    const arg = String(e.args ?? '').trim()
    const r = await read($, review)
    if (r.lines.length === 0) return { text: 'No review open. Run /foreman-review first.' }
    const at = /^(\S+):(\d+)\s+([\s\S]+)$/.exec(arg)
    if (at) return { text: await addComment($, at[1]!, Number(at[2]), at[3]!.trim()) }
    if (!arg) return { text: 'Usage: /foreman-comment <path:line> <text>, or select code and /foreman-comment <text>' }
    // A selection in the transcript: find its first line in the diff.
    const picked = await $.ui.selection()
    const first = picked?.text.split('\n').map(s => s.trim()).find(Boolean)
    const row = first ? r.lines.findIndex(l => l.kind !== '-' && l.kind !== '@' && l.text.trim() === first) : -1
    const target = row >= 0 ? r.lines[row]! : r.lines[r.selected]!
    return { text: await addComment($, target.path, target.line, arg) }
  })

  on('agent.report', async ($, e, next) => {
    const r = await read($, review)
    if (!r.agentId || e.agentId !== r.agentId) return next(e)
    const found = parseFindings(e.text)
    await update($, review, x => {
      let id = x.comments.reduce((m, c) => Math.max(m, c.id), 0)
      const fromAgent: Comment[] = found.map(f => ({ ...f, id: ++id, by: 'agent', status: 'open' }))
      const comments = [...x.comments, ...fromAgent]
      return { ...x, status: 'ready' as const, comments, selected: nextCommented({ ...x, comments, selected: -1 }) }
    })
    refresh($)
    $.ui.toast(`Review ready: ${found.length} finding${found.length === 1 ? '' : 's'}`)
    return { consumed: `review against ${r.base}: ${found.length} findings shown in the Review pane` }
  }).catch(($, e, next) => next(e))

  // Desktop app: right-click code in the transcript to comment on it.
  on('ui.render', { component: 'ContextMenu' }, async ($, e, next) => {
    const r = await read($, review)
    const text = e.props.code?.text ?? e.props.selection?.text
    if (r.lines.length === 0 || !text) return next(e)
    const first = text.split('\n').map(s => s.trim()).find(Boolean)
    const row = r.lines.findIndex(l => l.kind !== '-' && l.kind !== '@' && l.text.trim() === first)
    if (row < 0) return next(e)
    const { Button } = $.ui.resolve(e)
    const l = r.lines[row]!
    return (
      <Button
        key="comment"
        label={`Comment on ${l.path}:${l.line} for review`}
        onPress={async () => {
          await select($, () => row)
          await $.ui.open({ id: PANE, title: 'Review', focus: true })
        }}
      />
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Input } = $.ui.resolve(e)
    const r = await read($, review)
    if (r.lines.length === 0) {
      return <Text dimColor>No review open. Type /foreman-review, or ask the leader to review your changes.</Text>
    }
    const files = [...new Set(r.lines.map(l => l.path))]
    const sel = r.lines[r.selected]!
    const open = r.comments.filter(c => c.status === 'open').length
    const accepted = r.comments.filter(c => c.status === 'accepted').length
    const mine = r.comments.filter(c => c.by === 'you').length
    // Fit the window by rows drawn, comment boxes included, keeping the selected
    // line and its comments in view with a little context above.
    const room = Math.max(10, (e.props.scroll?.bodyRows ?? e.viewport?.rows ?? 30) - 10)
    const boxCols = Math.max(20, (e.props.bodyColumns ?? 70) - 12)
    const heightOf = (row: number): number => {
      const l = r.lines[row]!
      return 1 + r.comments
        .filter(c => c.path === l.path && c.line === l.line && l.kind !== '-' && l.kind !== '@' && rowOf(r.lines, c.path, c.line) === row)
        .reduce((h, c) => h + 3 + Math.ceil(c.text.length / boxCols) + (c.by === 'agent' && c.status === 'open' ? 1 : 0), 0)
    }
    let startAt = r.selected
    let used = heightOf(r.selected)
    while (startAt > 0 && r.selected - startAt < 3 && used + heightOf(startAt - 1) <= room / 3) used += heightOf(--startAt)
    let endAt = r.selected + 1
    while (endAt < r.lines.length && used + heightOf(endAt) <= room) used += heightOf(endAt++)
    while (startAt > 0 && used + heightOf(startAt - 1) <= room) used += heightOf(--startAt)
    const shown = r.lines.slice(startAt, endAt)
    const width = String(Math.max(...r.lines.map(l => l.line))).length
    const status =
      r.status === 'reviewing' ? '◐ agent reviewing…' : r.status === 'sent' ? `✓ sent: ${r.sentTo ?? ''}` : `${open} open · ${accepted} accepted · ${mine} yours`

    return (
      <Box flexDirection="column">
        <Text>
          <Text bold>Review</Text> <Text dimColor>vs {r.base} · {files.length} file{files.length > 1 ? 's' : ''} · </Text>
          <Text color={r.status === 'reviewing' ? 'warning' : 'success'}>{status}</Text>
        </Text>
        <Box gap={1} flexWrap="wrap">
          {files.map(f => (
            <Button
              key={`file:${f}`}
              label={f}
              plain
              dimColor={f !== sel.path}
              onPress={() => select($, x => x.lines.findIndex(l => l.path === f && l.kind === '+'))}
            />
          ))}
        </Box>
        <Text> </Text>
        {shown.map((l, i) => {
          const row = startAt + i
          const here = r.comments.filter(c => c.path === l.path && c.line === l.line && l.kind !== '-' && l.kind !== '@' && rowOf(r.lines, c.path, c.line) === row)
          const isSel = row === r.selected
          const num = l.kind === '@' ? ''.padStart(width) : String(l.line).padStart(width)
          const label = l.kind === '@' ? l.text : `${num} ${MARK[l.kind]} ${l.text}`
          return (
            <Box flexDirection="column">
              {isSel ? (
                <Text inverse wrap="truncate-end">▶{label}</Text>
              ) : l.kind === '@' ? (
                <Text color="suggestion" wrap="truncate-end"> {label}</Text>
              ) : (
                <Text
                  wrap="truncate-end"
                  color={l.kind === '+' ? 'success' : l.kind === '-' ? 'error' : undefined}
                  dimColor={l.kind === ' '}
                >
                  {' '}
                  {label}
                </Text>
              )}
              {here.map(c => (
                <Box flexDirection="column" marginLeft={width + 4} borderStyle="round" borderColor={c.by === 'agent' ? (c.severity === 'bug' ? 'error' : 'warning') : 'suggestion'} paddingX={1}>
                  <Text>
                    <Text bold>{c.by === 'agent' ? `🤖 ${c.severity}` : '🧑 you'}</Text>
                    <Text dimColor>{c.status === 'open' ? '' : ` · ${c.status}`}</Text>
                  </Text>
                  <Text dimColor={c.status === 'dismissed'} strikethrough={c.status === 'dismissed'}>{c.text}</Text>
                  {c.by === 'agent' && c.status === 'open' && (
                    <Box gap={1}>
                      <Button key={`accept-${c.id}`} label="Accept" hotkey={isSel ? 'a' : undefined} onPress={() => setStatus($, c.id, 'accepted')} />
                      <Button key={`dismiss-${c.id}`} label="Dismiss" hotkey={isSel ? 'd' : undefined} onPress={() => setStatus($, c.id, 'dismissed')} />
                    </Box>
                  )}
                </Box>
              ))}
            </Box>
          )
        })}
        <Text> </Text>
        <Box gap={1} flexWrap="wrap">
          <Button key="up" label="↑ line" hotkey="k" plain onPress={() => select($, x => x.selected - 1)} />
          <Button key="down" label="↓ line" hotkey="j" plain onPress={() => select($, x => x.selected + 1)} />
          <Button key="next" label="next comment" hotkey="n" plain onPress={() => select($, nextCommented)} />
          <Button key="send" label="Send review" hotkey="s" variant="primary" onPress={() => sendReview($)} />
        </Box>
        <Input
          key="comment"
          label={`${sel.path}:${sel.line} `}
          placeholder="comment on this line…"
          submitLabel="add"
          onSubmit={value => {
            if (value.trim()) void addComment($, sel.path, sel.line, value.trim())
          }}
        />
      </Box>
    )
  })
}
