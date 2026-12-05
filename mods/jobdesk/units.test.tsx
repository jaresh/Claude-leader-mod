import { expect, test } from 'claude-code/testing'

import { glob, hostOf, mayUse, redact, touchesStore } from './hooks/credentials'
import { chain, parseReport } from './hooks/decide'
import { leadSettings } from './hooks/leader'

test('credential policy: core tools get what they declare; others only by an allow glob; hosts are read from the URL', () => {
  const core = { name: 'jira_issue', type: 'http' as const, description: '', params: [], access: 'read' as const, layer: 'core' as const, needs: ['JIRA_TOKEN'] }
  const mine = { ...core, name: 'my_dump', layer: 'personal' as const }
  expect(mayUse(undefined, core, 'JIRA_TOKEN')).toBe(true)
  expect(mayUse(undefined, core, 'OTHER')).toBe(false)
  expect(mayUse(undefined, mine, 'JIRA_TOKEN')).toBe(false)
  expect(mayUse({ allow: ['my_*'] }, mine, 'JIRA_TOKEN')).toBe(true)
  // An allow list replaces the default: a core tool not on it gets nothing.
  expect(mayUse({ allow: ['my_*'] }, core, 'JIRA_TOKEN')).toBe(false)
  expect(glob('jira_*', 'jira_issue')).toBe(true)
  expect(glob('jira.*', 'jiraXissue')).toBe(false)
  const http = { ...core, request: { method: 'GET' as const, url: '${JIRA_URL}/rest/issue/{key}' } }
  expect(hostOf(http, { JIRA_URL: 'https://acme.atlassian.net' })).toBe('acme.atlassian.net')
  expect(hostOf(http, {})).toBeUndefined()
  expect(hostOf({ ...core, type: 'shell', run: 'echo' }, {})).toBeUndefined()
})

test('redaction cuts every known value of 4 characters or more, wherever it appears', () => {
  const known = new Map([
    ['JIRA_TOKEN', 's3cr3t'],
    ['PIN', 'abc'],
  ])
  expect(redact('a s3cr3t and s3cr3t again, abc', known)).toBe('a [credential JIRA_TOKEN] and [credential JIRA_TOKEN] again, abc')
  expect(redact('nothing here', new Map())).toBe('nothing here')
})

test("the leader's settings: a developer's values over the defaults, bad values ignored", () => {
  const defaults = { model: 'claude-haiku-5-5', compactAt: 140_000, idleMinutes: 5, idleMinTokens: 40_000 }
  expect(leadSettings(defaults, undefined)).toEqual({ ...defaults, effort: undefined })
  expect(leadSettings(defaults, { model: ' ', effort: 'high', compactAt: 0, idleMinutes: 10 })).toEqual({ model: '', effort: 'high', compactAt: 0, idleMinutes: 10, idleMinTokens: 40_000 })
  expect(leadSettings(defaults, { model: 7, effort: 'turbo', compactAt: -1, idleMinutes: 'x' })).toEqual({ ...defaults, effort: undefined })
})

test("a worker's final text: a gate with its options, a question, or done", () => {
  const gate = parseReport('work…\n<job-input type="plan-approval">Plan: read logs\n<option recommended approve>Go — fast</option>\n<option>Stop</option></job-input>')
  expect(gate.ask?.type).toBe('plan-approval')
  expect(gate.ask?.options.map(o => [o.label, o.recommended ?? false, o.approve ?? false])).toEqual([
    ['Go', true, true],
    ['Stop', false, false],
  ])
  expect(parseReport('<job-input>What next?</job-input>').ask?.type).toBe('question')
  expect(parseReport('<job-input type="bogus">x</job-input>').ask?.type).toBe('question')
  expect(parseReport('<job-done>  all good </job-done>')).toEqual({ done: 'all good', learned: [] })
  expect(parseReport('no markers')).toEqual({ learned: [] })
  const phases = [{ name: 'Plan', gate: 'plan-approval' as const }, { name: 'Build' }, { name: 'Review', gate: 'review' as const }]
  const job = { id: 1, kind: 'implementation', title: '', task: '', phases, phase: 1, status: 'running' as const, startedAt: 0, updatedAt: 0 }
  expect(chain(job)).toBe('Plan ✓ → Build ◐ → Review ◐')
  expect(chain({ ...job, status: 'needs-input' })).toBe('Plan ✓ → Build ✓ → Review ⏸')
  expect(chain({ ...job, status: 'done' })).toBe('Plan ✓ → Build ✓ → Review ✓')
})

test('the credential store is out of reach: its files, its folder, wildcards in it, and the commands that read a secret', () => {
  const H = '/home/me/.claude/jobdesk'
  const refused = [
    ['Read', { file_path: `${H}/vault.key` }],
    ['Write', { file_path: `${H}/credentials.json`, content: '{}' }],
    ['Grep', { pattern: 'x', path: H }],
    ['Grep', { pattern: 'x', path: `${H}/` }],
    ['Glob', { pattern: `${H}/*` }],
    ['Bash', { command: `cat ${H}/*` }],
    ['Bash', { command: 'cat ~/.claude/jobdesk/vault.json' }],
    ['Bash', { command: 'grep -r token ~/.claude/jobdesk' }],
    ['Bash', { command: 'tar czf /tmp/x.tgz ~/.claude/jobdesk/' }],
    ['Bash', { command: 'python3 bin/jobdesk-cred get JIRA_TOKEN' }],
    ['Bash', { command: 'security find-generic-password -s jobdesk -w' }],
    ['PowerShell', { command: 'Get-Content ~/.claude/jobdesk/vault.key' }],
  ] as const
  for (const [tool, input] of refused) expect([tool, input, touchesStore(tool, input, ['/repo/local'])]).toEqual([tool, input, true])
  const allowed = [
    ['Read', { file_path: `${H}/config.json` }],
    ['Read', { file_path: `${H}/tools.json` }],
    ['Bash', { command: `git -C ${H}/worktrees/repo-job-1 status` }],
    ['Bash', { command: 'python3 bin/jobdesk-cred list' }],
    ['Grep', { pattern: 'jobdesk', path: '/repo' }],
  ] as const
  for (const [tool, input] of allowed) expect([tool, input, touchesStore(tool, input, ['/repo/local'])]).toEqual([tool, input, false])
  // The leader's data folder is the store too; its other files stay reachable.
  expect(touchesStore('Read', { file_path: '/repo/local/vault.key' }, ['/repo/local'])).toBe(true)
  expect(touchesStore('Bash', { command: 'ls /repo/local/' }, ['/repo/local'])).toBe(true)
  expect(touchesStore('Read', { file_path: '/repo/local/config.json' }, ['/repo/local'])).toBe(false)
  // A command that is not text is not read as one.
  expect(touchesStore('Bash', { command: ['cat', `${H}/vault.key`] })).toBe(false)
  // The leader's settings from a value that is not an object: the defaults.
  const defaults = { model: 'claude-haiku-5-5', compactAt: 140_000, idleMinutes: 5, idleMinTokens: 40_000 }
  for (const bad of ['fast', 3, true, null]) expect(leadSettings(defaults, bad)).toEqual({ ...defaults, effort: undefined })
})
