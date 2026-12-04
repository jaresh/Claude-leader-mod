import { expect, test } from 'claude-code/testing'

import { httpCommand, opKey, parseToolFile, toolArgv } from './hooks/toolbox'

test('http tools become a curl command: parameters literal and encoded, variables expanded by bash', () => {
  const file = parseToolFile(
    JSON.stringify({
      tools: [
        {
          name: 'jira_search',
          type: 'http',
          params: [{ name: 'jql', description: 'q' }],
          request: { method: 'GET', url: '${JIRA_URL}/search?jql={jql}', auth: 'basic:${JIRA_EMAIL}:${JIRA_TOKEN}' },
          pick: '.issues[] | .key',
        },
        { name: 'svc_post', type: 'http', params: [{ name: 'q', description: 'q' }], request: { method: 'POST', url: '${SVC}/s', body: '{"query": {q}}' } },
        { name: 'bad', type: 'http', request: { method: 'FETCH', url: 'x' } },
      ],
    }),
  )
  expect(file.tools.map(t => t.name)).toEqual(['jira_search', 'svc_post'])
  const [search, post] = file.tools
  expect(search!.needs).toEqual(['JIRA_URL', 'JIRA_EMAIL', 'JIRA_TOKEN'])
  expect(search!.access).toBe('read')
  // A POST without an access of its own is a write.
  expect(post!.access).toBe('write')
  const cmd = httpCommand(search!, { jql: 'project = "X" and $HOME' })
  expect(cmd).toContain('-u "${JIRA_EMAIL}:${JIRA_TOKEN}"')
  expect(cmd).toContain('"${JIRA_URL}/search?jql=project%20%3D%20%22X%22%20and%20%24HOME"')
  expect(cmd).toContain(`jq '.issues[] | .key'`)
  const body = httpCommand(post!, { q: 'a "b" $(rm -rf x)' })
  expect(body).toContain('--data-binary "{\\"query\\": \\"a \\\\\\"b\\\\\\" \\$(rm -rf x)\\"}"')
  expect(toolArgv(search!, { jql: 'x' }, 'CHECK; ').slice(0, 2)).toEqual(['bash', '-c'])
  expect(opKey('gh run view 4411 --log-failed | tail -5')).toBe('gh run view N --log-failed')
  expect(opKey('curl -s https://api.example.com/x')).toBe('curl -s URL')
  expect(opKey('ls -la')).toBeUndefined()
})
