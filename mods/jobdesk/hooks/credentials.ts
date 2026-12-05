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
  if (!tool.request) return undefined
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

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** The store's folders: the leader's data folder, and ~/.claude/jobdesk where earlier versions kept it. */
function storeFolders(dirs: readonly string[]): string {
  return [...dirs.map(d => escape(d.replace(/\/+$/, ''))), '\\.claude\\/jobdesk'].join('|')
}
/** Commands that would read a secret out of a store. */
const STORE_READS = /jobdesk-cred\S*\s+get\b|find-generic-password|secret-tool\s+lookup|vault\.key|vault\.json/

/**
 * Whether a tool call reaches into the credential store: a store file by
 * path, the folder or a wildcard in it, or a command that reads a secret.
 * Other files there (config.json, tools.json, worktrees/...) stay reachable.
 */
export function touchesStore(tool: string, input: Record<string, unknown>, dirs: readonly string[] = []): boolean {
  const folders = storeFolders(dirs)
  // Files of the store that no agent may read or change: the vault, its key, the policy and the index.
  const STORE_FILES = new RegExp(`(?:${folders})\\/(vault\\.json|vault\\.key|credentials\\.json|credentials-index\\.json)`)
  // The store's folder itself, or a wildcard in it: `cat local/*`, a Grep or Glob over the folder.
  const STORE_FOLDER = new RegExp(`(?:${folders})\\/?(?=$|[\\s'"*?[{;|&)>])`)
  const paths = [input.file_path, input.notebook_path, input.path, input.pattern].filter((v): v is string => typeof v === 'string')
  if (paths.some(p => STORE_FILES.test(p) || STORE_FOLDER.test(p))) return true
  // A command on any tool, not only Bash: a shell by another name reads the store just as well.
  const command = typeof input.command === 'string' ? input.command : ''
  return STORE_READS.test(command) || STORE_FILES.test(command) || STORE_FOLDER.test(command)
}
