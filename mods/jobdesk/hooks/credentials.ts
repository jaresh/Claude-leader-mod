// The credential policy and redaction, pure: which tool may receive which
// stored credential, where an http tool sends it, and cutting values out of
// text. register.tsx fetches the values and applies these.

import type { CredPolicy, Layer, ToolDef } from '../types'

export const glob = (pattern: string, name: string) => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`).test(name)

/** Whether `tool` may receive credential `name`: listed in its policy, or a core tool that needs it. */
export function mayUse(policy: CredPolicy | undefined, tool: ToolDef & { layer?: Layer }, name: string): boolean {
  if (policy?.allow?.some(p => glob(p, tool.name))) return true
  return policy?.allow === undefined && tool.layer === 'core' && (tool.needs ?? []).includes(name)
}

/** The host an http tool calls, with the config's variables filled in; undefined when it can't be told. */
export function hostOf(tool: ToolDef, env: Record<string, string>): string | undefined {
  if (tool.type !== 'http' || !tool.request) return undefined
  const url = tool.request.url.replace(/\$\{([A-Z][A-Z0-9_]*)\}/g, (_, n: string) => env[n] ?? '').replace(/(?<!\$)\{[a-z][a-z0-9_]*\}/g, 'x')
  try {
    return new URL(url).hostname
  } catch {
    return undefined
  }
}

/** Every stored value fetched this session, cut out of text before a model sees it. */
export function redact(text: string, known: Map<string, string>): string {
  let out = text
  for (const [name, value] of known) if (value.length >= 4) out = out.split(value).join(`[credential ${name}]`)
  return out
}
