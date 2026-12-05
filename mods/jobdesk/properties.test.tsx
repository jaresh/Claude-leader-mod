// Property tests: rules that hold for every input, checked on hundreds of
// random ones from a fixed seed (a failure names its seed and input, so it
// replays). The oracles here come from outside the code under test: bash's
// quoting rules, sums over the ledger, the policy's own definitions.

import { expect, test } from 'claude-code/testing'

import { addSpend, emptyLedger, route, setSpent, spent, standing } from './hooks/budget'
import type { BudgetConfig, Ledger, Runner } from './hooks/budget'
import { redact } from './hooks/credentials'
import { parseProposals } from './hooks/decide'
import { busy, readiness } from './hooks/queue'
import { httpCommand, parseToolFile } from './hooks/toolbox'

/** mulberry32: a small seeded generator, so every run sees the same inputs. */
function rng(seed: number) {
  let a = seed >>> 0
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const int = (n: number) => Math.floor(next() * n)
  const pick = <T,>(xs: readonly T[]): T => xs[int(xs.length)]!
  return { next, int, pick }
}

const HOSTILE = [...'ab xyz09', '$', '`', '"', "'", '\\', '\n', '(', ')', '{', '}', ';', '|', '&', '*', '?', '!', '#', '~', '%', '=', 'é', '😀', '${HOME}', '$(id)', '`id`', '\\"', '\\$']
const word = (r: ReturnType<typeof rng>, max = 12) => Array.from({ length: r.int(max) }, () => r.pick(HOSTILE)).join('')

/**
 * Reads one bash double-quoted word as bash does (the manual's "Double
 * Quotes"): `\` escapes only $ ` " \ and newline; an unescaped $ or ` starts an
 * expansion. Returns the literal text with each expansion as ⟦…⟧, or throws on
 * an expansion that is not ${NAME}.
 */
function bashDoubleQuoted(word: string): string {
  if (!word.startsWith('"') || !word.endsWith('"')) throw new Error(`not one double-quoted word: ${word}`)
  const s = word.slice(1, -1)
  let out = ''
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!
    if (c === '\\' && i + 1 < s.length && '$`"\\\n'.includes(s[i + 1]!)) {
      out += s[++i]
    } else if (c === '$') {
      const m = /^\$\{([A-Z][A-Z0-9_]*)\}/.exec(s.slice(i))
      if (!m) throw new Error(`a bare $ expands: ${s.slice(i, i + 12)}`)
      out += `⟦${m[1]}⟧`
      i += m[0].length - 1
    } else if (c === '`') {
      throw new Error('a backtick runs a command')
    } else if (c === '"') {
      throw new Error('an unescaped quote ends the word early')
    } else {
      out += c
    }
  }
  return out
}

test('every parameter value reaches the service as literal text: no expansion but the variables the tool names', () => {
  const [tool] = parseToolFile(
    JSON.stringify({
      tools: [
        {
          name: 'svc',
          type: 'http',
          params: [
            { name: 'id', description: 'i', raw: true },
            { name: 'q', description: 'q' },
          ],
          request: { method: 'POST', url: '${SVC_URL}/items/{id}?q={q}', auth: 'bearer:${SVC_TOKEN}', headers: { 'X-Note': 'n {q}' }, body: '{"id": {id}, "q": {q}}' },
        },
      ],
    }),
  ).tools
  const r = rng(1)
  for (let n = 0; n < 400; n++) {
    const id = word(r)
    const q = word(r)
    const cmd = httpCommand(tool!, { id, q })
    // The double-quoted words of the command, in order: auth header, X-Note header, body, url.
    const words = [...cmd.matchAll(/"(?:[^"\\]|\\.)*"/gs)].map(m => m[0])
    const read = words.map(bashDoubleQuoted)
    const ctx = `seed 1 #${n}: id=${JSON.stringify(id)} q=${JSON.stringify(q)}`
    expect([ctx, read]).toEqual([
      ctx,
      [
        'Authorization: Bearer ⟦SVC_TOKEN⟧',
        `X-Note: n ${q}`,
        'Content-Type: application/json',
        `{"id": ${JSON.stringify(id)}, "q": ${JSON.stringify(q)}}`,
        `⟦SVC_URL⟧/items/${id}?q=${encodeURIComponent(q)}`,
      ],
    ])
  }
})

test('redaction: no stored value of 4 characters or more survives, whatever the values and the text', () => {
  const r = rng(2)
  const letters = [...'abcdXY12$"']
  for (let n = 0; n < 500; n++) {
    const known = new Map<string, string>()
    for (let k = 0; k < 1 + r.int(4); k++) known.set(`K${k}`, Array.from({ length: 1 + r.int(7) }, () => r.pick(letters)).join(''))
    const values = [...known.values()]
    const text = Array.from({ length: r.int(8) }, () => (r.next() < 0.5 ? r.pick(values) : r.pick(letters))).join('')
    const out = redact(text, known)
    for (const v of values) if (v.length >= 4) expect([n, text, v, out.includes(v)]).toEqual([n, text, v, false])
    // Text that holds no value comes back as it was.
    if (!values.some(v => v.length >= 4 && text.includes(v))) expect(out).toBe(text)
  }
})

test('the ledger: today and the month are the sums of what was added, and a set figure reads back', () => {
  const r = rng(3)
  const day = 86_400_000
  const base = new Date(2026, 4, 15, 12).getTime()
  for (let n = 0; n < 200; n++) {
    let l: Ledger = emptyLedger()
    const adds: { at: number; runner: Runner; usd: number }[] = []
    for (let k = 0; k < r.int(12); k++) {
      const add = { at: base + (r.int(40) - 20) * day, runner: r.pick(['claude', 'copilot'] as const), usd: Math.round(r.next() * 500) / 100 }
      adds.push(add)
      l = addSpend(l, add.runner, add.usd, add.at)
    }
    const sum = (f: (a: (typeof adds)[number]) => boolean) => Math.round(adds.filter(f).reduce((s, a) => s + a.usd, 0) * 100) / 100
    const sameMonth = (t: number) => new Date(t).getMonth() === new Date(base).getMonth() && new Date(t).getFullYear() === new Date(base).getFullYear()
    const sameDay = (t: number) => new Date(t).toDateString() === new Date(base).toDateString()
    for (const runner of ['claude', 'copilot'] as const) {
      const got = spent(l, runner, base)
      expect([n, runner, Math.round(got.today * 100) / 100, Math.round(got.month * 100) / 100]).toEqual([n, runner, sum(a => a.runner === runner && sameDay(a.at)), sum(a => a.runner === runner && sameMonth(a.at))])
    }
    const target = Math.round(r.next() * 9000) / 100
    const set = setSpent(l, 'claude', 'month', target, base)
    // The month can be set to any figure at or above what earlier days hold; today never goes below zero.
    const earlier = spent(l, 'claude', base).month - spent(l, 'claude', base).today
    expect(Math.round(spent(set, 'claude', base).month * 100) / 100).toBe(Math.round(Math.max(target, earlier) * 100) / 100)
    expect(spent(set, 'claude', base).today >= 0).toBe(true)
  }
})

test('routing: never to a runner at its limit unless forced, always where asked while it has room, exactly one answer', () => {
  const r = rng(4)
  const now = new Date(2026, 4, 15, 12).getTime()
  for (let n = 0; n < 600; n++) {
    const limits = () => (r.next() < 0.2 ? undefined : { daily: r.next() < 0.5 ? 10 + r.int(40) : undefined, monthly: r.next() < 0.7 ? 100 + r.int(400) : undefined })
    const cfg: BudgetConfig = { claude: limits(), copilot: limits(), switchAt: r.pick([0.5, 0.7, 0.8, 1]), prefer: r.pick([undefined, 'claude', 'copilot'] as const) }
    let l = emptyLedger()
    l = addSpend(l, 'claude', r.int(60), now)
    l = addSpend(l, 'copilot', r.int(600), now)
    const requested = r.pick(['auto', 'claude', 'copilot'] as const)
    const force = r.next() < 0.2
    const got = route(requested, force, cfg, l, now)
    const ctx = [n, requested, force, JSON.stringify(cfg)]
    expect([...ctx, got.runner === undefined, got.refused === undefined]).toEqual([...ctx, got.refused !== undefined, got.runner !== undefined])
    const first: Runner = requested === 'auto' ? (cfg.prefer ?? 'claude') : requested
    if (force) {
      expect([...ctx, got.runner]).toEqual([...ctx, first])
      continue
    }
    if (got.runner) {
      const s = standing(cfg, l, got.runner, now)
      expect([...ctx, s.state === 'out']).toEqual([...ctx, false])
      // A runner the developer set no limits for is used only when it was the one asked for.
      if (s.state === 'off') expect([...ctx, got.runner]).toEqual([...ctx, first])
    }
    const own = standing(cfg, l, first, now)
    if (own.state === 'ok' || own.state === 'off') expect([...ctx, got.runner]).toEqual([...ctx, first])
    if (got.runner && got.runner !== first) expect([...ctx, typeof got.note]).toEqual([...ctx, 'string'])
  }
})

test('retro proposals: any JSON is read without throwing, and only well-formed proposals come out', () => {
  const r = rng(5)
  const atom = () => r.pick<unknown>([null, 1, 'x', true, [], {}, 'workflow', 'tool', 'auto-gate', 'retro', 'Plan', 'plan-approval'])
  const obj = (depth: number): unknown => {
    if (depth > 2 || r.next() < 0.3) return atom()
    if (r.next() < 0.3) return Array.from({ length: r.int(4) }, () => obj(depth + 1))
    const keys = ['type', 'kind', 'phase', 'phases', 'text', 'title', 'why', 'evidence', 'recommended', 'tool', 'name', 'gate']
    return Object.fromEntries(Array.from({ length: r.int(6) }, () => [r.pick(keys), obj(depth + 1)]))
  }
  for (let n = 0; n < 500; n++) {
    const raw = Array.from({ length: r.int(5) }, () => obj(0))
    const out = parseProposals(`<retro-proposals>${JSON.stringify(raw)}</retro-proposals>`)!
    for (const p of out) {
      expect([n, ['workflow', 'worker-guidance', 'leader-guidance', 'tool', 'auto-gate'].includes(p.type)]).toEqual([n, true])
      if (p.type === 'workflow' || p.type === 'auto-gate') expect([n, p.kind !== 'retro' && /^[a-z][a-z-]*$/.test(p.kind ?? '')]).toEqual([n, true])
      if (p.type === 'workflow') expect([n, (p.phases ?? []).length > 0]).toEqual([n, true])
      if (p.type === 'auto-gate') expect([n, typeof p.phase === 'string' && p.phase.length > 0]).toEqual([n, true])
      expect([n, p.evidence.every(Number.isInteger)]).toEqual([n, true])
    }
    expect(out.length <= Math.min(raw.length, 8)).toBe(true)
  }
  expect(parseProposals('<retro-proposals>not json</retro-proposals>')).toEqual([])
  expect(parseProposals('no block')).toBeUndefined()
})

test('the queue: a job is ready exactly when every job it waits for is done; a failed or cancelled one breaks it', () => {
  const r = rng(6)
  const statuses = ['queued', 'running', 'needs-input', 'done', 'failed', 'cancelled'] as const
  for (let n = 0; n < 400; n++) {
    const all = Array.from({ length: 1 + r.int(6) }, (_, i) => ({ id: i + 1, kind: r.pick(['implementation', 'retro']), runner: r.pick(['claude', 'copilot'] as const), status: r.pick(statuses) })) as never as Parameters<typeof busy>[1]
    const after = Array.from({ length: r.int(4) }, () => 1 + r.int(all.length))
    const got = readiness({ after } as never, all)
    const deps = after.map(id => all.find(j => j.id === id)!)
    const broken = deps.some(d => d.status === 'failed' || d.status === 'cancelled')
    const open = deps.some(d => d.status !== 'done')
    expect([n, 'broken' in got, 'waitsFor' in got, got.ready]).toEqual([n, broken, !broken && open, !broken && !open])
    for (const runner of ['claude', 'copilot'] as const) {
      expect([n, runner, busy(runner, all)]).toEqual([n, runner, all.filter(j => j.status === 'running' && j.kind !== 'retro' && j.runner === runner).length])
    }
  }
})
