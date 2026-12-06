import { expect, test } from 'claude-code/testing'

const DIFF = `diff --git a/src/cli.ts b/src/cli.ts
index 1..2 100644
--- a/src/cli.ts
+++ b/src/cli.ts
@@ -5,4 +5,7 @@ export function main(argv: string[]): number {
   const args = argv.slice(2)
+  if (args[0] == '--version') {
+    console.log(VERSION)
+  }
   if (args.length === 0) {
-    console.log('usage: tool <file>')
+    console.log('usage: tool [--lines] <file>')
     return 1
`

const PANE = {
  plugin: 'reviewdesk',
  component: 'Pane',
  requestId: 'reviewdesk',
  props: { title: 'Review', isFocused: true, bodyColumns: 80, placement: 'dock', scroll: { offset: 0, bodyRows: 60 }, view: {} },
} as const

test('agent findings land on their lines; the owner accepts, comments and sends', async ($, on) => {
  const submitted: string[] = []
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('tool.register', (_, e) => ({ value: { tool: `mcp__reviewdesk__${e.name}` } }))
  on('agent.register', (_, e) => ({ value: { agent: `reviewdesk:${e.name}` } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.invalidate', () => ({ value: undefined }))
  on('session.cwd', () => ({ value: '/repo' }))
  on('process.run', () => ({ value: { exitCode: 0, stdout: DIFF, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('agent.spawn', () => ({ model: 'test' }))
  on('agent.list', () => ({ value: [{ id: 'r1', description: 'review against HEAD' }] }))
  on('tool.list', () => ({ value: [] }))
  on('prompt.submit', (_, e) => (submitted.push(e.text), { text: e.text }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))

  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const started = await $.command.run({ command: 'foreman-review', args: '' } as never)
  expect(started.text).toContain('Reviewing 1 file against HEAD')

  const report = await $.agent.report({
    agentId: 'r1',
    subagentType: 'reviewdesk:reviewer',
    provider: { plugin: 'reviewdesk', tier: 'user' },
    status: 'completed',
    text: 'Done.\n<findings>[{"path":"src/cli.ts","line":6,"severity":"bug","text":"--version never returns"}]</findings>',
  })
  expect(report.consumed).toContain('1 findings')

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  // Line 6 of the new file is the added `if`, and the finding sits under it, selected.
  expect((await ui.find({ type: 'Text', text: /▶\s*6 \+\s+if \(args\[0\] == '--version'\)/ }))).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /--version never returns/ })).toBeDefined()

  await ui.press({ key: 'accept-1' })
  await ui.input({ key: 'comment', text: 'Use === here' })
  expect(await ui.find({ type: 'Text', text: /Use === here/ })).toBeDefined()

  await ui.press({ key: 'send' })
  expect(submitted[0]).toContain('src/cli.ts:6 [reviewer, bug] --version never returns')
  expect(submitted[0]).toContain('src/cli.ts:6 [owner] Use === here')
  await ui.unmount()
})
