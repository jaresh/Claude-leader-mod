// What a tools file may hold, and how repeated operations are counted for
// retros: each rule as a table of inputs and what each must give, limits
// included (the last value allowed, the first refused).

import { expect, test } from 'claude-code/testing'

import { countOp, mergeLayers, missingEnv, opKey, parseToolFile, repeatedOps, schemaOf, toolOf, toolSummary } from './hooks/toolbox'

const shell = (extra: Record<string, unknown> = {}) => ({ name: 'my_tool', run: 'echo hi', ...extra })
const http = (request: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ name: 'my_api', type: 'http', request, ...extra })
const params = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `p${i}`, description: 'd' }))

test('a tool is refused when its name, parameters, snippet or request are not usable', () => {
  const refused: [string, unknown][] = [
    ['no name', { run: 'x' }],
    ['a name too short', shell({ name: 'ab' })],
    ['a name with capitals', shell({ name: 'MyTool' })],
    ['a name with a dash', shell({ name: 'my-tool' })],
    ['a number for a name', shell({ name: 7 })],
    ['not an object', 'my_tool'],
    ['null', null],
    ['nine parameters', shell({ params: params(9) })],
    ['a parameter with no name', shell({ params: [{ description: 'd' }] })],
    ['a parameter named in capitals', shell({ params: [{ name: 'Key' }] })],
    ['no snippet', { name: 'my_tool' }],
    ['a blank snippet', shell({ run: '   ' })],
    ['a snippet over 4000 characters', shell({ run: 'x'.repeat(4001) })],
    ['a snippet that is not text', shell({ run: ['echo'] })],
    ['an http tool with no request', { name: 'my_api', type: 'http' }],
    ['a request with no url', http({ method: 'GET' })],
    ['a request with a blank url', http({ url: '  ' })],
    ['a request with a url that is not text', http({ url: 5 })],
    ['an unknown method', http({ url: 'https://x', method: 'FETCH' })],
  ]
  for (const [why, raw] of refused) expect([why, toolOf(raw)]).toEqual([why, undefined])
  // The last values allowed.
  expect(toolOf(shell({ params: params(8) }))?.params).toHaveLength(8)
  expect(toolOf(shell({ run: 'x'.repeat(4000) }))?.run).toHaveLength(4000)
  expect(toolOf(shell({ name: 'abc' }))?.name).toBe('abc')
})

test('what a usable tool keeps: parameters flags, access, cache, text cut to size, the variables it needs', () => {
  const t = toolOf(
    shell({
      description: 'd'.repeat(400),
      params: [{ name: 'id', description: 'the id', optional: true, raw: true }, { name: 'q' }, { name: 'r', optional: 'yes', raw: 1 }],
      access: 'write',
      cache: false,
      category: 'c'.repeat(25),
      system: 's'.repeat(35),
      needs: ['MY_TOKEN', 'bad-name', 7],
    }),
  )!
  expect(t.params).toEqual([
    { name: 'id', description: 'the id', optional: true, raw: true },
    { name: 'q', description: '' },
    { name: 'r', description: '' },
  ])
  expect([t.type, t.access, t.cache, t.description.length, t.category, t.system, t.needs]).toEqual(['shell', 'write', false, 300, 'c'.repeat(20), 's'.repeat(30), ['MY_TOKEN', '7'].filter(n => /^[A-Z]/.test(n))])
  // Defaults: read access, cached, the name as its description, no flags.
  const plain = toolOf(shell())!
  expect([plain.access, 'cache' in plain, plain.description, plain.category, plain.system, plain.needs]).toEqual(['read', false, 'my_tool', undefined, undefined, undefined])
  expect(toolOf(shell({ cache: true }))!.cache).toBeUndefined()
  // A request makes an http tool even without a type; its headers become text; only bearer or basic auth is kept.
  const api = toolOf({
    name: 'my_api',
    request: { url: '${API_URL}/x', method: 'post', headers: { 'X-Count': 3, 'X-Key': '${API_KEY}' }, auth: 'token:${NOPE}', body: '{"a": 1}' },
    access: 'read',
  })!
  expect([api.type, api.request?.method, api.request?.headers, api.request?.auth, api.access, api.needs]).toEqual(['http', 'POST', { 'X-Count': '3', 'X-Key': '${API_KEY}' }, undefined, 'read', ['API_URL', 'API_KEY']])
  expect(toolOf(http({ url: 'https://x', auth: 'bearer:${T}' }))!.needs).toEqual(['T'])
  expect(toolOf(http({ url: 'https://x', headers: 'not an object' }))!.request?.headers).toBeUndefined()
  // A non-GET without an access of its own counts as a write; a GET as a read.
  expect([toolOf(http({ url: 'https://x', method: 'DELETE' }))!.access, toolOf(http({ url: 'https://x' }))!.access]).toEqual(['write', 'read'])
  expect(toolOf({ name: 'my_tool', type: 'shell', run: 'x', request: { url: 'https://x' } })!.type).toBe('shell')
})

test('a tools file: bad entries dropped, settings only for well-named text values, layers merged with the later one winning', () => {
  const file = parseToolFile(JSON.stringify({ tools: [shell(), { name: 'x' }], env: { GOOD_URL: 'https://x', bad_name: 'y', NUMBER: 5 }, disable: ['old_tool', 3] }))
  expect([file.tools.map(t => t.name), file.env, file.disable]).toEqual([['my_tool'], { GOOD_URL: 'https://x' }, ['old_tool', '3']])
  expect(parseToolFile('{}')).toEqual({ tools: [], env: {}, disable: [] })
  const merged = mergeLayers([
    { layer: 'core', file: { tools: [toolOf(shell({ run: 'core' }))!, toolOf(shell({ name: 'old_tool' }))!], env: { A: '1', B: '1' } } },
    { layer: 'personal', file: { tools: [toolOf(shell({ run: 'mine' }))!], env: { B: '2' }, disable: ['old_tool'] } },
  ])
  expect(merged.tools.map(t => [t.name, t.run, t.layer, t.overrides])).toEqual([['my_tool', 'mine', 'personal', 'core']])
  expect([merged.env, merged.disabled]).toEqual([{ A: '1', B: '2' }, ['old_tool']])
  // A variable counts as missing only when neither the config nor the environment has it.
  const t = toolOf(shell({ needs: ['A_URL', 'B_TOKEN', 'C_KEY'] }))!
  expect(missingEnv(t, { A_URL: 'x' }, { B_TOKEN: 'y', C_KEY: '' })).toEqual(['C_KEY'])
  expect(missingEnv(toolOf(shell())!, {}, {})).toEqual([])
  expect(schemaOf(toolOf(shell({ params: [{ name: 'a', description: 'A', optional: true }, { name: 'b', description: 'B' }] }))!)).toEqual({
    type: 'object',
    properties: { a: { type: 'string', description: 'A' }, b: { type: 'string', description: 'B' } },
    required: ['b'],
  })
  expect(toolSummary(toolOf(shell({ run: 'gh pr view\n  "$1"' }))!)).toBe('gh pr view "$1"')
  expect(toolSummary(toolOf(http({ url: 'https://x/{id}' }, { pick: '.a' }))!)).toBe('GET https://x/{id} | .a')
  expect(toolSummary(toolOf(http({ url: 'https://x' }))!)).toBe('GET https://x')
})

test('repeated operations: a command shape counted per job, kept to the most used, and the ones worth a tool', () => {
  expect(opKey('gh run view 4411 --log-failed | tail -5')).toBe('gh run view N --log-failed')
  expect(opKey('git show 1a2b3c4d5e')).toBe('git show SHA')
  expect(opKey('curl -s "https://x?a=1" https://api.example.com/v1')).toBe('curl -s "…" URL')
  expect(opKey('npm test -- src/a.ts --watch=false')).toBe('npm test -- PATH --watch=false')
  expect(opKey('a b c d e f g h')).toBe('a b c d e f')
  for (const plain of ['ls -la', 'cat x', 'rg foo', 'cd src && npm test', '   ']) expect([plain, opKey(plain)]).toEqual([plain, undefined])
  // Counting: the first example is kept, plain reads leave the counts as they were.
  let ops = countOp(undefined, 'gh run view 1 --log')
  ops = countOp(ops, 'gh run view 2 --log')
  expect(ops).toEqual({ 'gh run view N --log': { n: 2, example: 'gh run view 1 --log' } })
  expect(countOp(ops, 'ls')).toBe(ops)
  expect(countOp(undefined, `make ${'x'.repeat(300)}`)!['make x' + 'x'.repeat(299)]?.example).toHaveLength(200)
  // Only the 30 most used shapes are kept.
  let many: ReturnType<typeof countOp>
  for (let i = 0; i < 31; i++) many = countOp(many, `tool${i} run`)
  many = countOp(many, 'tool30 run')
  expect(Object.keys(many!)).toHaveLength(30)
  expect(many!['tool30 run']!.n).toBe(2)
  // Worth a tool: seen in 2 jobs, or 3 times in all; most jobs first, then most times; at most 15.
  const rec = (job: number, ops: Record<string, { n: number; example: string }>) => ({ job, ops }) as never
  const found = repeatedOps([
    rec(1, { 'a x': { n: 1, example: 'a 1' }, 'b x': { n: 2, example: 'b 1' }, 'c x': { n: 1, example: 'c 1' } }),
    rec(2, { 'a x': { n: 1, example: 'a 2' }, 'd x': { n: 3, example: 'd 1' } }),
    rec(3, { 'b x': { n: 1, example: 'b 2' }, 'a x': { n: 1, example: 'a 3' } }),
  ])
  expect(found).toEqual([
    { op: 'a x', jobs: [1, 2, 3], times: 3, example: 'a 1' },
    { op: 'b x', jobs: [1, 3], times: 3, example: 'b 1' },
    { op: 'd x', jobs: [2], times: 3, example: 'd 1' },
  ])
  expect(repeatedOps([rec(1, { 'e x': { n: 2, example: 'e' } })])).toEqual([])
  const twenty = Array.from({ length: 20 }, (_, i) => rec(i, { [`op${i}`]: { n: 3 + i, example: '' } }))
  const top = repeatedOps(twenty)
  expect([top.length, top[0]!.op, top[14]!.op]).toEqual([15, 'op19', 'op5'])
})
