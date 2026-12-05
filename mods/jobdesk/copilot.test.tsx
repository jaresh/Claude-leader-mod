import { expect, test } from 'claude-code/testing'

import { bridgeConfig, copilotArgv, copilotEnv, phaseLine, sessionUuid } from './hooks/copilot'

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
