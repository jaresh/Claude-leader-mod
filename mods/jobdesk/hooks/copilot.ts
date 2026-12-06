// The Copilot CLI runner's pure parts: the command line it is started with and
// what is read back from its output. Kept apart so they can be checked against
// `copilot --help` and adjusted in one place.
//
// Checked against GitHub Copilot CLI 1.0.61 (`copilot --help`, `copilot help
// permissions`, a real `-p` run). /foreman-doctor checks the flags against the
// installed CLI's help.

export type CopilotRun = {
  /** The command, split on spaces: `copilot`, or `gh copilot --`. */
  command: string
  model: string
  prompt: string
  /** The job's Copilot session: jobdesk names it at the first run, and the same id resumes it after a gate. */
  session: string
  /** The run covers read-only phases only: deny file writes. */
  readOnly: boolean
  /** An MCP config file for the jobdesk toolbox bridge, passed as `--additional-mcp-config @file`. */
  mcpConfig?: string
  /** Variable names Copilot strips from its shell and MCP environments and redacts from its output. */
  secrets?: readonly string[]
}

/**
 * Denied in every run, whatever the phase: outward actions, and the commands
 * that read the credential store (the toolbox reaches credentials through the
 * bridge instead, where jobdesk applies its policy).
 */
const ALWAYS_DENIED = [
  // `:*` matches the command's stem, so every subcommand and option is covered (`gh pr create`, `git push --force`).
  'shell(git push:*)',
  'shell(gh pr:*)',
  'shell(gh issue:*)',
  'shell(gh api:*)',
  'shell(gh release:*)',
  'shell(jobdesk-cred:*)',
  'shell(security:*)',
  'shell(secret-tool:*)',
]

/** Variables Copilot logs in with: never blanked, even when the store also holds them. */
const COPILOT_AUTH = new Set(['COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN'])

/**
 * The environment set over Copilot's: every stored credential's name blanked,
 * so a value exported in the leader's shell doesn't reach the Copilot process,
 * and the vault passphrase blanked, so Copilot can't open the vault.
 */
export function copilotEnv(stored: readonly string[]): Record<string, string> {
  const env: Record<string, string> = { JOBDESK_VAULT_PASSPHRASE: '' }
  for (const name of stored) if (!COPILOT_AUTH.has(name)) env[name] = ''
  return env
}

/** The MCP config that has Copilot start the bridge to jobdesk's toolbox. */
export function bridgeConfig(bridge: string, socket: string, tools: string): string {
  return JSON.stringify({
    mcpServers: {
      jobdesk: { type: 'local', command: 'python3', args: [bridge, '--socket', socket, '--tools', tools], tools: ['*'] },
    },
  })
}

/**
 * The command line of one run. `--session-id` names a new session or resumes
 * the job's own; the worker never asks Copilot's own questions (it asks the
 * owner through its gates); Copilot's built-in GitHub MCP server is off, as it
 * could comment on PRs: GitHub goes through the toolbox. Lists take the `=`
 * form, as their values are optional.
 */
export function copilotArgv(run: CopilotRun): string[] {
  const argv = run.command.trim().split(/\s+/)
  argv.push('--session-id', run.session, '-p', run.prompt, '--model', run.model)
  argv.push('--allow-all-tools', '--no-ask-user', '--disable-builtin-mcps', '--no-auto-update', '--no-color')
  if (run.readOnly) argv.push('--deny-tool=write')
  for (const tool of ALWAYS_DENIED) argv.push(`--deny-tool=${tool}`)
  if (run.secrets?.length) argv.push(`--secret-env-vars=${run.secrets.join(',')}`)
  if (run.mcpConfig) argv.push('--additional-mcp-config', `@${run.mcpConfig}`)
  return argv
}

/** A random UUID (v4 form) for a new Copilot session; `rand` gives numbers in [0, 1). */
export function sessionUuid(rand: () => number): string {
  const hex = Array.from({ length: 32 }, () => Math.floor(rand() * 16).toString(16))
  hex[12] = '4'
  hex[16] = ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16)
  const h = hex.join('')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

/** A progress line the worker prints: `JOB-PHASE: Implement · adding the flag`. */
export function phaseLine(line: string): { phase: string; note: string } | undefined {
  const m = /^\s*JOB-PHASE:\s*([^·:]+?)\s*(?:[·:-]\s*(.*))?$/.exec(line)
  return m ? { phase: m[1]!.trim(), note: (m[2] ?? '').trim() } : undefined
}

/**
 * Copilot CLI starts its shell as /bin/bash. Where that path is missing (NixOS, some containers)
 * every shell call fails, and the model may still write the output it expected: a report whose
 * commands never ran. The run's own output says so, one line per failed call.
 */
export const SHELL_FAILED = /Failed to start bash process/g

/** How many of a run's shell calls could not start, from its output. */
export function shellFailures(output: string): number {
  return output.match(SHELL_FAILED)?.length ?? 0
}

/**
 * What the owner reads instead of a report whose commands could not run: the worker's text with its
 * gate and done markers made inert (a plan or a result built on commands that never ran is not one to
 * approve), then why, last, as the end of a report is the part that is kept.
 */
export function shellFailedReport(failures: number, output: string): string {
  const inert = output.replace(/<(\/?)job-(input|done)\b/g, '[$1job-$2')
  return `The worker's report, unverified:\n${inert}\n\nCopilot's shell could not start: ${failures} command${failures === 1 ? '' : 's'} failed, so nothing in this report was run. Copilot runs its shell as /bin/bash; see /foreman-doctor.`
}

export const COPILOT_PROTOCOL =`You are a worker of the jobdesk system, run through Copilot CLI. A lead session gives you one job; the owner of the project answers its gates.

Rules:
- Work only on the phases you are told to run now, in order, then stop.
- At each phase start print one line on its own: JOB-PHASE: <phase name> · <one-line note>. Print another for notable progress.
- A run that ends at a gate phase ends with exactly one block, as the last thing you print:
  <job-input type="plan-approval|review">what the owner must decide, short: the plan or the summary of what to review</job-input>
- If you are blocked on something only the owner knows, end with <job-input type="question">your question</job-input>.
- When the last phase of the job is finished, end with <job-done>a short summary of the outcome</job-done>.
- When you could not do what the job asks (a merge conflict, a command that failed, something missing) and stopped, end with <job-failed>what stopped you and what is left as it was</job-failed> instead.
- Never push, open PRs, comment on GitHub or contact any outside service. Those need the owner.
- Use the jobdesk MCP server's tools (tb_…) for the systems they cover: they carry the credentials you need. Never look for tokens or passwords yourself, and never print one.
- In read-only phases you may read, search and run read-only commands, but not edit files.`

/** Copilot refused the run's model before doing any work: the plan does not offer it. */
export function modelRefused(output: string): boolean {
  return /Model "[^"]+" from --model flag is not available/.test(output)
}
