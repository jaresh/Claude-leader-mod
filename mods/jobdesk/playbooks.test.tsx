// Playbooks, the pure part: what a retro may save, how the list changes, how
// a playbook's jobs are counted, and when it has earned a cheaper model.

import { expect, test } from 'claude-code/testing'

import { counted, endVerdict, outcomeVerdict, parsePlaybook, PLAYBOOK_MAX, playbookLine, playbookSection, proven, PROVEN, statsKey, withPlaybook } from './hooks/playbooks'
import type { Job } from './types'

const steps = ['bump the version in VERSION', 'run make test: all green', 'add the entry to CHANGELOG.md']
const job = (over: Partial<Job> = {}): Job => ({ id: 1, kind: 'implementation', title: 't', task: 't', phases: [], phase: 0, status: 'done', startedAt: 0, updatedAt: 0, playbook: { name: 'release' }, ...over })

test('a playbook a retro proposes: a usable name and 1 to 10 steps, everything on one line and cut to size', () => {
  expect(parsePlaybook({ name: 'release', about: ' cut  a release ', when: 'release jobs', steps: [...steps, ' ', 'x'.repeat(400)] })).toEqual({
    name: 'release', about: 'cut a release', when: 'release jobs', steps: [...steps, 'x'.repeat(300)],
  })
  expect(parsePlaybook({ name: 'Release Notes', steps })).toBeUndefined()
  expect(parsePlaybook({ name: 'release', steps: [] })).toBeUndefined()
  expect(parsePlaybook({ name: 'release', steps: Array.from({ length: 11 }, (_, i) => `step ${i}`) })).toBeUndefined()
  expect(parsePlaybook({ name: 'release', steps: 'one step' })).toBeUndefined()
  expect(parsePlaybook('release')).toBeUndefined()
})

test('the playbook list: a new name is added, the same name replaced, a drop removes it, the oldest go past the limit', () => {
  const a = { name: 'a', about: '', when: '', steps: ['1'] }
  const b = { name: 'b', about: '', when: '', steps: ['1'] }
  expect(withPlaybook(undefined, 'a', a)).toEqual([a])
  const fixed = { ...a, steps: ['2'] }
  expect(withPlaybook([a, b], 'a', fixed)).toEqual([b, fixed])
  expect(withPlaybook([a, b], 'a', undefined)).toEqual([b])
  const many = Array.from({ length: PLAYBOOK_MAX }, (_, i) => ({ ...a, name: `p${i}` }))
  expect(withPlaybook(many, 'new', b).map(p => p.name)).toEqual([...many.slice(1).map(p => p.name), 'b'])
})

test(`a playbook earns a cheaper model after ${PROVEN} successes in a row; one failure takes it back`, () => {
  let s = counted(undefined, 'worked')
  for (let i = 1; i < PROVEN; i++) {
    expect(proven(s)).toBe(false)
    s = counted(s, 'worked')
  }
  expect([proven(s), s]).toEqual([true, { worked: PROVEN, failed: 0, streak: PROVEN }])
  s = counted(s, 'failed')
  expect([proven(s), s]).toEqual([false, { worked: PROVEN, failed: 1, streak: 0 }])
  expect(proven(undefined)).toBe(false)
  expect([statsKey('app', 'release'), statsKey(undefined, 'release')]).toEqual(['app/release', '/release'])
})

test('a playbook job is counted at its end when nothing more will tell, else when its branch settles', () => {
  const sentBack = { answers: [{ at: 1, phase: 'Plan', type: 'plan-approval' as const, decision: 'changes' as const }] }
  expect(endVerdict(job({ playbook: undefined }))).toBeUndefined()
  expect(endVerdict(job({ status: 'cancelled' }))).toBeUndefined()
  expect(endVerdict(job({ status: 'cancelled', ...sentBack } as Partial<Job>))).toBe('failed')
  expect(endVerdict(job({ status: 'failed' }))).toBe('failed')
  expect(endVerdict(job(sentBack as Partial<Job>))).toBe('failed')
  expect(endVerdict(job())).toBe('worked')
  const tree = { worktree: { path: '/w', branch: 'jobdesk/1', base: 'abc' } } as Partial<Job>
  expect(endVerdict(job(tree))).toBeUndefined()
  // Its branch: merged and not reverted worked, reverted failed; unmerged or unsettled says nothing.
  const at = { checkedAt: 1 }
  expect(outcomeVerdict(job(tree), { ...at, final: true, merged: true, reverted: false })).toBe('worked')
  expect(outcomeVerdict(job(tree), { ...at, final: true, merged: true, reverted: true })).toBe('failed')
  expect(outcomeVerdict(job(tree), { ...at, final: true, merged: false })).toBeUndefined()
  expect(outcomeVerdict(job(tree), { ...at, final: false, merged: true })).toBeUndefined()
  // A job sent back was counted when it ended: not again.
  expect(outcomeVerdict(job({ ...tree, ...sentBack } as Partial<Job>), { ...at, final: true, merged: true })).toBeUndefined()
})

test('what a worker reads is a recipe it may follow or adapt; what the leader reads is one line', () => {
  const pb = { name: 'release', about: 'cut a release', when: 'release jobs', steps }
  const section = playbookSection(pb, { worked: 3, failed: 1, streak: 2 })
  expect(section).toContain('Playbook "release": cut a release. It worked 3 of 4 times here.')
  expect(section).toContain('offered, not imposed: follow it, adapt it, or skip it and say in your report why')
  expect(section).toContain('Fits: release jobs\n1. bump the version in VERSION\n2. run make test: all green\n3. add the entry to CHANGELOG.md')
  expect(playbookSection({ ...pb, about: '', when: '' }, undefined)).not.toContain('It worked')
  expect(playbookLine(pb, { worked: 3, failed: 0, streak: 3 }, 'app')).toBe('release (app): release jobs, worked 3/3, runs a tier down')
  expect(playbookLine(pb, undefined)).toBe('release: release jobs')
})
