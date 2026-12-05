// The Copilot CLI runner's pure parts: the command line it is started with and
// what is read back from its output. Kept apart so they can be checked against
// `copilot --help` and adjusted in one place.
//
// NOTE: the flags below follow GitHub Copilot CLI as documented when this was
// written (`-p` prompt mode, `--model`, `--resume`, `--allow-all-tools`,
// `--deny-tool`, `--additional-mcp-config`). They have not been run against a real Copilot CLI here;
// verify them before relying on the permission flags.

export type CopilotRun = {
  /** The command, split on spaces: `copilot`, or `gh copilot --`. */
  command: string
  model: string
  prompt: string
  /** A Copilot session to continue, when one was seen in earlier output. */
  resume?: string
  /** The run covers read-only phases only: deny file writes. */
  readOnly: boolean
  /** An MCP config file for the jobdesk toolbox bridge, passed as `--additional-mcp-config @file`. */
  mcpConfig?: string
}

/**
 * Denied in every run, whatever the phase: outward actions, and the commands
 * that read the credential store (the toolbox reaches credentials through the
 * bridge instead, where jobdesk applies its policy).
 */
const ALWAYS_DENIED = ['shell(git push)', 'shell(gh pr)', 'shell(gh api)', 'shell(jobdesk-cred)', 'shell(security)', 'shell(secret-tool)']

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

export function copilotArgv(run: CopilotRun): string[] {
  const argv = run.command.trim().split(/\s+/)
  if (run.resume) argv.push('--resume', run.resume)
  argv.push('-p', run.prompt, '--model', run.model)
  if (run.mcpConfig) argv.push('--additional-mcp-config', `@${run.mcpConfig}`)
  if (run.readOnly) {
    argv.push('--allow-all-tools', '--deny-tool', 'write')
  } else {
    argv.push('--allow-all-tools')
  }
  for (const tool of ALWAYS_DENIED) argv.push('--deny-tool', tool)
  return argv
}

/** A progress line the worker prints: `JOB-PHASE: Implement · adding the flag`. */
export function phaseLine(line: string): { phase: string; note: string } | undefined {
  const m = /^\s*JOB-PHASE:\s*([^·:]+?)\s*(?:[·:-]\s*(.*))?$/.exec(line)
  return m ? { phase: m[1]!.trim(), note: (m[2] ?? '').trim() } : undefined
}

/** A Copilot session id, if the output names one (used to resume after a gate). */
export function sessionOf(text: string): string | undefined {
  return /\bsession(?:\s+id)?\s*[:=]\s*([0-9a-f][0-9a-f-]{7,})/i.exec(text)?.[1]
}

export const COPILOT_PROTOCOL = `You are a worker of the jobdesk system, run through Copilot CLI. A lead session gives you one job; the owner of the project answers its gates.

Rules:
- Work only on the phases you are told to run now, in order, then stop.
- At each phase start print one line on its own: JOB-PHASE: <phase name> · <one-line note>. Print another for notable progress.
- A run that ends at a gate phase ends with exactly one block, as the last thing you print:
  <job-input type="plan-approval|review">what the owner must decide, short: the plan or the summary of what to review</job-input>
- If you are blocked on something only the owner knows, end with <job-input type="question">your question</job-input>.
- When the last phase of the job is finished, end with <job-done>a short summary of the outcome</job-done>.
- Never push, open PRs, comment on GitHub or contact any outside service. Those need the owner.
- Use the jobdesk MCP server's tools (tb_…) for the systems they cover: they carry the credentials you need. Never look for tokens or passwords yourself, and never print one.
- In read-only phases you may read, search and run read-only commands, but not edit files.`
