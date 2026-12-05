// The toolbox: tools the leader and workers call instead of working the same
// commands out again. Three layers, a later one winning on a name: core (ships
// with the mod in toolbox/, one file per system: the team's setup), project
// (the repo's .claude/jobdesk/tools.json and tools/*.json) and personal
// (~/.claude/jobdesk/tools.json, tools/*.json and config.json, never in the
// repo). Two types: `shell` (a bash snippet) and `http` (a request, built here
// into a curl command). Also the pure parts of spotting repeated operations in
// jobs, which a retro may turn into new tools.

import type { Layer, OpCount, RetroRecord, ToolDef, ToolFile, Toolbox, ToolRequest } from '../types'

export const TOOL_PREFIX = 'tb_'
const NAME = /^[a-z][a-z0-9_]{2,40}$/
const PARAM = /^[a-z][a-z0-9_]{0,30}$/
const ENV_NAME = /^[A-Z][A-Z0-9_]*$/
const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'])
/** `${VAR}` in a template. */
const ENV_REF = /\$\{([A-Z][A-Z0-9_]*)\}/g
/** `{param}` in a template (not `${VAR}`). */
const PARAM_REF = /(?<!\$)\{([a-z][a-z0-9_]*)\}/g

function requestOf(raw: unknown): ToolRequest | undefined {
  const r = raw as Record<string, unknown>
  if (typeof r?.url !== 'string' || !r.url.trim()) return undefined
  const method = String(r.method ?? 'GET').toUpperCase()
  if (!METHODS.has(method)) return undefined
  const request: ToolRequest = { method: method as ToolRequest['method'], url: r.url }
  if (r.headers && typeof r.headers === 'object') {
    request.headers = Object.fromEntries(Object.entries(r.headers as Record<string, unknown>).map(([k, v]) => [k, String(v)]))
  }
  if (typeof r.auth === 'string' && /^(bearer|basic):/.test(r.auth)) request.auth = r.auth
  if (typeof r.body === 'string') request.body = r.body
  return request
}

/** The variables a request's templates name. */
function envRefs(request: ToolRequest): string[] {
  const text = [request.url, request.auth ?? '', request.body ?? '', ...Object.values(request.headers ?? {})].join('\n')
  return [...new Set([...text.matchAll(ENV_REF)].map(m => m[1]!))]
}

/** One tool definition from a file, checked; undefined when it is not usable. */
export function toolOf(raw: unknown): ToolDef | undefined {
  const t = raw as Record<string, unknown>
  if (typeof t?.name !== 'string' || !NAME.test(t.name)) return undefined
  const type = t.type === 'http' || (t.type === undefined && t.request !== undefined) ? 'http' : 'shell'
  const params = Array.isArray(t.params) ? t.params : []
  if (params.length > 8) return undefined
  const checked: ToolDef['params'] = []
  for (const p of params) {
    const q = p as Record<string, unknown>
    if (typeof q?.name !== 'string' || !PARAM.test(q.name)) return undefined
    checked.push({ name: q.name, description: String(q.description ?? ''), ...(q.optional === true ? { optional: true } : {}), ...(q.raw === true ? { raw: true } : {}) })
  }
  const tool: ToolDef = {
    name: t.name,
    type,
    description: String(t.description ?? '').slice(0, 300) || t.name,
    params: checked,
    access: t.access === 'write' ? 'write' : 'read',
  }
  if (t.cache === false) tool.cache = false
  if (type === 'shell') {
    if (typeof t.run !== 'string' || !t.run.trim() || t.run.length > 4000) return undefined
    tool.run = t.run
  } else {
    const request = requestOf(t.request)
    if (!request) return undefined
    tool.request = request
    if (typeof t.pick === 'string' && t.pick.trim()) tool.pick = t.pick
    // Writing methods act outside unless the file says otherwise for a read-only POST (a search).
    if (request.method !== 'GET' && t.access === undefined) tool.access = 'write'
  }
  if (typeof t.category === 'string') tool.category = t.category.slice(0, 20)
  if (typeof t.system === 'string') tool.system = t.system.slice(0, 30)
  const needs = new Set(Array.isArray(t.needs) ? t.needs.map(String).filter(n => ENV_NAME.test(n)) : [])
  if (tool.request) for (const n of envRefs(tool.request)) needs.add(n)
  if (needs.size) tool.needs = [...needs]
  return tool
}

/** A tools file's text, read loosely: bad entries are dropped, not fatal. */
export function parseToolFile(text: string): ToolFile {
  const raw = JSON.parse(text) as Record<string, unknown>
  const tools = (Array.isArray(raw.tools) ? raw.tools : []).map(toolOf).filter((t): t is ToolDef => t !== undefined)
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries((raw.env as Record<string, unknown>) ?? {})) if (ENV_NAME.test(k) && typeof v === 'string') env[k] = v
  const disable = Array.isArray(raw.disable) ? raw.disable.map(String) : []
  return { tools, env, disable }
}

/** The layers merged: a later layer's tool replaces an earlier one's of the same name. */
export function mergeLayers(layers: { layer: Layer; file: ToolFile }[]): Omit<Toolbox, 'uses'> {
  const byName = new Map<string, ToolDef & { layer: Layer; overrides?: Layer }>()
  const env: Record<string, string> = {}
  const disabled = new Set<string>()
  for (const { layer, file } of layers) {
    Object.assign(env, file.env)
    for (const name of file.disable ?? []) disabled.add(name)
    for (const tool of file.tools) {
      const before = byName.get(tool.name)
      byName.set(tool.name, { ...tool, layer, ...(before ? { overrides: before.layer } : {}) })
    }
  }
  return { tools: [...byName.values()].filter(t => !disabled.has(t.name)), env, disabled: [...disabled] }
}

/** The variables a tool needs that the config does not set (the environment may still). */
export function missingEnv(tool: ToolDef, env: Record<string, string>, host: Record<string, string | undefined>): string[] {
  return (tool.needs ?? []).filter(n => !env[n] && !host[n])
}

/** Text inside bash double quotes, `${VAR}` kept as a variable when `keepEnv`, all else literal. */
function dq(text: string, keepEnv: boolean): string {
  const esc = (s: string) => s.replace(/[\\"`$]/g, c => `\\${c}`)
  if (!keepEnv) return esc(text)
  let out = ''
  let last = 0
  for (const m of text.matchAll(ENV_REF)) {
    out += esc(text.slice(last, m.index)) + m[0]
    last = m.index! + m[0].length
  }
  return out + esc(text.slice(last))
}

/** A template with `{param}` filled in: the parameter's text stays literal, `${VAR}` stays a variable. */
function fill(template: string, values: Record<string, string>, encode: (value: string, param: string) => string): string {
  let out = ''
  let last = 0
  for (const m of template.matchAll(PARAM_REF)) {
    out += dq(template.slice(last, m.index), true) + dq(encode(values[m[1]!] ?? '', m[1]!), false)
    last = m.index! + m[0].length
  }
  return `"${out}${dq(template.slice(last), true)}"`
}

/** The bash command an http tool runs for these parameter values. */
export function httpCommand(tool: ToolDef, values: Record<string, string>): string {
  const req = tool.request!
  const raw = new Set(tool.params.filter(p => p.raw).map(p => p.name))
  const url = fill(req.url, values, (v, p) => (raw.has(p) ? v : encodeURIComponent(v)))
  const parts = ['curl', '-sS', '--fail-with-body', '-X', req.method]
  if (req.auth?.startsWith('bearer:')) parts.push('-H', fill(`Authorization: Bearer ${req.auth.slice(7)}`, values, v => v))
  if (req.auth?.startsWith('basic:')) parts.push('-u', fill(req.auth.slice(6), values, v => v))
  for (const [k, v] of Object.entries(req.headers ?? {})) parts.push('-H', fill(`${k}: ${v}`, values, x => x))
  if (req.body !== undefined) {
    if (!Object.keys(req.headers ?? {}).some(k => k.toLowerCase() === 'content-type')) parts.push('-H', '"Content-Type: application/json"')
    parts.push('--data-binary', fill(req.body, values, v => JSON.stringify(v)))
  }
  parts.push(url)
  const pick = tool.pick ? ` | { if command -v jq >/dev/null; then jq '${tool.pick.replace(/'/g, `'\\''`)}'; else cat; fi; }` : ''
  return `set -o pipefail; ${parts.join(' ')}${pick}`
}

/**
 * The argv that runs a tool: bash with the needs check, then the shell snippet
 * with the parameters as $1, $2, … or the http tool's curl command.
 */
export function toolArgv(tool: ToolDef, input: Record<string, unknown>, needsCheck: string): string[] {
  const values = Object.fromEntries(tool.params.map(p => [p.name, input[p.name] === undefined ? '' : String(input[p.name])]))
  if (tool.type === 'http') return ['bash', '-c', needsCheck + httpCommand(tool, values), tool.name]
  return ['bash', '-c', needsCheck + tool.run!, tool.name, ...tool.params.map(p => values[p.name]!)]
}

/**
 * A command reduced to its shape, so the same operation on different inputs
 * counts as one: quoted text, numbers, hashes and paths become placeholders.
 */
export function opKey(command: string): string | undefined {
  const first = command.split(/\s*(?:&&|\|\||;|\|)\s*/)[0]?.trim() ?? ''
  if (!first) return undefined
  const words = first
    .replace(/"[^"]*"|'[^']*'/g, '"…"')
    .split(/\s+/)
    .slice(0, 6)
    .map(w => (/^\d+$/.test(w) ? 'N' : /^[0-9a-f]{7,40}$/.test(w) ? 'SHA' : /^https?:/.test(w) ? 'URL' : /[/.]/.test(w) && !w.startsWith('-') ? 'PATH' : w))
  // Plain reads and moves around the tree are not operations worth a tool.
  if (/^(cd|ls|cat|head|tail|echo|pwd|true|sed|grep|rg|find|wc)$/.test(words[0] ?? '')) return undefined
  return words.join(' ')
}

/** Adds one command to a job's operation counts. */
export function countOp(ops: Record<string, OpCount> | undefined, command: string): Record<string, OpCount> | undefined {
  const key = opKey(command)
  if (!key) return ops
  const next = { ...ops }
  const was = next[key]
  next[key] = { n: (was?.n ?? 0) + 1, example: was?.example ?? command.slice(0, 200) }
  // Keep the most used few, and always the one just counted: a new shape would otherwise tie last and never build a count.
  const others = Object.entries(next).filter(([k]) => k !== key).sort((a, b) => b[1].n - a[1].n).slice(0, 29)
  return Object.fromEntries([...others, [key, next[key]!]])
}

/** Operations seen in two or more queued jobs, or three or more times in all: candidates for a tool. */
export function repeatedOps(records: RetroRecord[]): { op: string; jobs: number[]; times: number; example: string }[] {
  const seen = new Map<string, { jobs: number[]; times: number; example: string }>()
  for (const r of records) {
    for (const [op, c] of Object.entries(r.ops ?? {})) {
      const s = seen.get(op) ?? { jobs: [], times: 0, example: c.example }
      s.jobs.push(r.job)
      s.times += c.n
      seen.set(op, s)
    }
  }
  return [...seen.entries()]
    .filter(([, s]) => s.jobs.length >= 2 || s.times >= 3)
    .map(([op, s]) => ({ op, ...s }))
    .sort((a, b) => b.jobs.length - a.jobs.length || b.times - a.times)
    .slice(0, 15)
}

/** The input schema of a toolbox tool: one string per parameter. */
export function schemaOf(tool: ToolDef): Record<string, unknown> {
  return {
    type: 'object',
    properties: Object.fromEntries(tool.params.map(p => [p.name, { type: 'string', description: p.description }])),
    required: tool.params.filter(p => !p.optional).map(p => p.name),
  }
}

/** The tools file after adding or replacing `tool`. */
export function upsertTool(file: ToolFile | undefined, tool: ToolDef): ToolFile {
  const tools = (file?.tools ?? []).filter(t => t.name !== tool.name)
  return { ...file, tools: [...tools, tool] }
}

/** One line on what a tool does, for listings and proposals. */
export function toolSummary(tool: ToolDef): string {
  if (tool.request) return `${tool.request.method} ${tool.request.url}${tool.pick ? ` | ${tool.pick}` : ''}`
  return (tool.run ?? '').replace(/\s+/g, ' ')
}
