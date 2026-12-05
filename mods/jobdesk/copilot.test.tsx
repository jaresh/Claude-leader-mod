import { expect, test } from 'claude-code/testing'

import { bridgeConfig, copilotArgv, copilotEnv, phaseLine, sessionOf } from './hooks/copilot'

test('the Copilot command line denies writes in read-only phases and outward actions always', () => {
  const plan = copilotArgv({ command: 'gh copilot --', model: 'claude-sonnet-4.5', prompt: 'P', readOnly: true })
  expect(plan.slice(0, 3)).toEqual(['gh', 'copilot', '--'])
  expect(plan).toContain('write')
  expect(plan).toContain('shell(git push)')
  const fix = copilotArgv({ command: 'copilot', model: 'm', prompt: 'P', readOnly: false, resume: 'abc12345' })
  expect(fix.slice(0, 3)).toEqual(['copilot', '--resume', 'abc12345'])
  expect(fix).not.toContain('write')
  expect(phaseLine('JOB-PHASE: Implement · adding the flag')).toEqual({ phase: 'Implement', note: 'adding the flag' })
  expect(phaseLine('just output')).toBeUndefined()
  expect(sessionOf('Session ID: 0f3a9c21-77aa')).toBe('0f3a9c21-77aa')
})

test('a Copilot run gets the toolbox bridge, and no credential or passphrase in its environment', () => {
  const argv = copilotArgv({ command: 'copilot', model: 'm', prompt: 'P', readOnly: false, mcpConfig: '/h/.claude/jobdesk/run/job-3-mcp.json' })
  expect(argv).toContain('--additional-mcp-config')
  expect(argv).toContain('@/h/.claude/jobdesk/run/job-3-mcp.json')
  expect(argv).toContain('shell(jobdesk-cred)')
  expect(copilotEnv(['JIRA_TOKEN', 'GH_TOKEN'])).toEqual({ JOBDESK_VAULT_PASSPHRASE: '', JIRA_TOKEN: '' })
  const config = JSON.parse(bridgeConfig('/m/bin/jobdesk-bridge', '/h/s.sock', '/h/t.json'))
  expect(config.mcpServers.jobdesk.args).toEqual(['/m/bin/jobdesk-bridge', '--socket', '/h/s.sock', '--tools', '/h/t.json'])
})

// The full Copilot flow (spawn, stream, gate, resume) is exercised live with tools/fake-copilot:
// the test kit's stand-in for a streaming child process is not used here.
