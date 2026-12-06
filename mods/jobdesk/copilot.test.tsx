import { expect, test } from 'claude-code/testing'

import { bridgeConfig, copilotArgv, copilotEnv, phaseLine, sessionUuid, shellFailedReport, shellFailures, modelRefused } from './hooks/copilot'

const SID = '0f3a9c21-77aa-4b2c-8d3e-1234567890ab'

test('the Copilot command line, as Copilot CLI 1.0.61 reads it', () => {
  const plan = copilotArgv({ command: 'gh copilot --', model: 'claude-sonnet-4.5', prompt: 'P', session: SID, readOnly: true, secrets: ['JIRA_TOKEN', 'JOBDESK_VAULT_PASSPHRASE'] })
  expect(plan).toEqual([
    'gh', 'copilot', '--',
    '--session-id', SID, '-p', 'P', '--model', 'claude-sonnet-4.5',
    '--allow-all-tools', '--no-ask-user', '--disable-builtin-mcps', '--no-auto-update', '--no-color',
    '--deny-tool=write',
    '--deny-tool=shell(git push:*)', '--deny-tool=shell(gh pr:*)', '--deny-tool=shell(gh issue:*)', '--deny-tool=shell(gh api:*)', '--deny-tool=shell(gh release:*)',
    '--deny-tool=shell(jobdesk-cred:*)', '--deny-tool=shell(security:*)', '--deny-tool=shell(secret-tool:*)',
    '--secret-env-vars=JIRA_TOKEN,JOBDESK_VAULT_PASSPHRASE',
  ])
  // A phase that may write: no write denial, the outward ones stay; no secrets named, no flag.
  const fix = copilotArgv({ command: 'copilot', model: 'm', prompt: 'P', session: SID, readOnly: false })
  expect(fix).not.toContain('--deny-tool=write')
  expect(fix).toContain('--deny-tool=shell(git push:*)')
  expect(fix.some(a => a.startsWith('--secret-env-vars'))).toBe(false)
  expect(phaseLine('JOB-PHASE: Implement · adding the flag')).toEqual({ phase: 'Implement', note: 'adding the flag' })
  expect(phaseLine('JOB-PHASE: Verify')).toEqual({ phase: 'Verify', note: '' })
  expect(phaseLine('just output')).toBeUndefined()
})

test('a new session id is a v4 UUID, different each time', () => {
  let seed = 7
  const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647)
  const ids = Array.from({ length: 50 }, () => sessionUuid(rand))
  for (const id of ids) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  expect(new Set(ids).size).toBe(50)
})

test('a Copilot run gets the toolbox bridge, and no credential or passphrase in its environment', () => {
  const argv = copilotArgv({ command: 'copilot', model: 'm', prompt: 'P', session: SID, readOnly: false, mcpConfig: '/h/.claude/jobdesk/run/job-3-mcp.json' })
  expect(argv.slice(-2)).toEqual(['--additional-mcp-config', '@/h/.claude/jobdesk/run/job-3-mcp.json'])
  expect(argv).toContain('--deny-tool=shell(jobdesk-cred:*)')
  expect(copilotEnv(['JIRA_TOKEN', 'GH_TOKEN'])).toEqual({ JOBDESK_VAULT_PASSPHRASE: '', JIRA_TOKEN: '' })
  const config = JSON.parse(bridgeConfig('/m/bin/jobdesk-bridge', '/h/s.sock', '/h/t.json'))
  expect(config.mcpServers.jobdesk.args).toEqual(['/m/bin/jobdesk-bridge', '--socket', '/h/s.sock', '--tools', '/h/t.json'])
})

// The full Copilot flow (spawn, stream, gate, resume) is exercised live with tools/fake-copilot:
// the test kit's stand-in for a streaming child process is not used here.

test("a run whose shell never started is told apart from one that ran its commands", () => {
  // Copilot CLI 1.0.61's own output where /bin/bash is missing: two failed calls, then the answer the model expected.
  const real = [
    '✗ Print the requested greeting (shell)',
    '  │ echo hello-sim',
    '  └ <shellId: 0 exited with error: Failed to start bash process>',
    '',
    '✗ Print the requested greeting (shell)',
    '  │ echo hello-sim',
    '  └ <shellId: 1 exited with error: Failed to start bash process>',
    '',
    'hello-sim',
  ].join('\n')
  expect(shellFailures(real)).toBe(2)
  expect(shellFailures('✓ Run tests (shell)\n  └ OK\n<job-done>all good</job-done>')).toBe(0)
  expect(shellFailures('')).toBe(0)
  const said = shellFailedReport(2, real)
  expect(said).toContain('hello-sim')
  // The reason comes last, short enough to survive the 200 characters kept on the job.
  expect(said.slice(-200)).toContain("Copilot's shell could not start: 2 commands failed")
  expect(said.slice(-200)).toContain('/bin/bash')
  expect(shellFailedReport(1, 'x')).toContain('1 command failed')
  // A gate or a result built on commands that never ran is no longer one.
  const claimed = shellFailedReport(1, '<job-input type="plan-approval">4 tests pass</job-input>\n<job-done>ok</job-done>')
  expect(claimed).not.toContain('<job-input')
  expect(claimed).not.toContain('<job-done')
  expect(claimed).not.toContain('</job-')
})

test('a model the plan does not offer is told apart: Copilot refused the run before any work', () => {
  // Copilot CLI 1.0.61 on the free plan, asked for claude-sonnet-4.5.
  expect(modelRefused('Error: Model "claude-sonnet-4.5" from --model flag is not available.\n')).toBe(true)
  expect(modelRefused('AI Credits 0.17 (7s)\nthe model is available')).toBe(false)
})
