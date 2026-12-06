// What became of a finished job's branch: merged and how soon, CI on its PR,
// reverted or not, and when the check stops. The rules only; register.tsx asks git and gh.

import { expect, test } from 'claude-code/testing'

import { ciOf, describeOutcome, firstPr, outcomeOf, REVERT_WINDOW, revertedShas, WATCH_FOR } from './hooks/outcome'
import type { BranchFacts } from './hooks/outcome'

const HOUR = 3_600_000
const END = 0
const SHA = 'bbb2222aaaa1111'
const facts = (over: Partial<BranchFacts> = {}): BranchFacts => ({ tip: SHA, commits: [SHA], inDefault: false, laterMessages: [], ...over })

test('CI: failed if any check failed, pending while one runs, passed when all succeed', () => {
  expect(ciOf(undefined)).toBe('none')
  expect(ciOf([])).toBe('none')
  expect(ciOf([{ conclusion: 'SUCCESS' }, { conclusion: 'FAILURE' }])).toBe('failed')
  expect(ciOf([{ state: 'PENDING' }, { conclusion: 'FAILURE' }])).toBe('failed')
  expect(ciOf([{ conclusion: 'CANCELLED' }])).toBe('failed')
  expect(ciOf([{ conclusion: 'SUCCESS' }, { status: 'IN_PROGRESS', conclusion: '' }])).toBe('pending')
  expect(ciOf([{ conclusion: 'SUCCESS' }, { state: 'SUCCESS' }])).toBe('passed')
})

test('a branch that reached the default branch is merged, and when, when git knows', () => {
  const o = outcomeOf(facts({ inDefault: true, landedAt: 2 * HOUR }), END, HOUR)
  expect(o).toMatchObject({ merged: true, mergedAt: 2 * HOUR, final: false, tip: SHA })
  expect(describeOutcome(o, END)).toBe('merged 2h after it ended')
  expect(describeOutcome(outcomeOf(facts({ inDefault: true }), END, HOUR), END)).toBe('merged')
})

test('a squash-merged PR counts as merged, at its merge time, with its CI and number', () => {
  const pr = { number: 12, state: 'MERGED', mergedAt: '1970-01-01T02:00:00Z', url: 'https://example.test/pull/12', statusCheckRollup: [{ conclusion: 'FAILURE' }] }
  const o = outcomeOf(facts({ pr }), END, HOUR)
  expect(o).toMatchObject({ merged: true, mergedAt: 2 * HOUR, ci: 'failed', pr: { number: 12, state: 'merged' } })
  expect(describeOutcome(o, END)).toBe('merged 2h after it ended · CI failed · PR #12')
})

test('a revert of one of the branch commits is a revert, and settles the outcome', () => {
  const later = ['Revert "add flag"\n\nThis reverts commit bbb2222aaaa.\n']
  const o = outcomeOf(facts({ inDefault: true, landedAt: HOUR, laterMessages: later }), END, 2 * HOUR)
  expect(o).toMatchObject({ merged: true, reverted: true, final: true })
  expect(describeOutcome(o, END)).toBe('merged 1h after it ended · then reverted')
})

test('a revert of some other commit does not count', () => {
  const o = outcomeOf(facts({ inDefault: true, landedAt: HOUR, laterMessages: ['This reverts commit 9999999aaa.'] }), END, 2 * HOUR)
  expect(o.reverted).toBe(false)
  expect(o.final).toBe(false)
})

test('a merge stays open to a revert for two weeks, then the outcome is final', () => {
  const merged = facts({ inDefault: true, landedAt: HOUR })
  expect(outcomeOf(merged, END, HOUR + REVERT_WINDOW - 1).final).toBe(false)
  expect(outcomeOf(merged, END, HOUR + REVERT_WINDOW).final).toBe(true)
})

test('an open PR with checks running is not merged yet, and is watched on', () => {
  const pr = { number: 5, state: 'OPEN', mergedAt: null, url: 'https://example.test/pull/5', statusCheckRollup: [{ status: 'IN_PROGRESS', conclusion: '' }] }
  const o = outcomeOf(facts({ pr }), END, HOUR)
  expect(o).toMatchObject({ merged: false, final: false, ci: 'pending', pr: { number: 5, state: 'open' } })
  expect(describeOutcome(o, END)).toBe('not merged yet · CI pending · PR #5 open')
})

test('a PR closed without merging, or a branch deleted without a merge, is final', () => {
  const closed = outcomeOf(facts({ pr: { number: 3, state: 'CLOSED', mergedAt: null, url: 'u', statusCheckRollup: [] } }), END, HOUR)
  expect(closed).toMatchObject({ merged: false, final: true, note: 'PR closed without merging' })
  const gone = outcomeOf(facts({ tip: undefined, commits: [] }), END, HOUR)
  expect(gone).toMatchObject({ final: true, note: 'branch deleted without merging' })
})

test('a branch with no commits of its own has no changes to watch', () => {
  expect(outcomeOf(facts({ commits: [] }), END, HOUR)).toMatchObject({ merged: false, final: true, note: 'no changes' })
})

test('a job never merged is watched for thirty days, then its check stops', () => {
  expect(outcomeOf(facts(), END, WATCH_FOR - 1).final).toBe(false)
  expect(outcomeOf(facts(), END, WATCH_FOR)).toMatchObject({ final: true, note: 'not merged in 30 days' })
})

test('the first PR of gh pr list, and none for empty, missing or broken output', () => {
  expect(firstPr('[{"number":4}]')).toEqual({ number: 4 })
  expect(firstPr('[]')).toBeUndefined()
  expect(firstPr(undefined)).toBeUndefined()
  expect(firstPr('not json')).toBeUndefined()
})

test('a revert of the merge commit that brought the branch in is a revert too: that is how a --no-ff merge is undone', () => {
  // Day 6: "Revert Merge branch 'jobdesk/job-22-…'" names the merge commit 2c1fbc7, none of the job's own commits.
  const later = ['Revert "Merge branch \'jobdesk/job-22-mxbr9ela\'"\n\nThis reverts commit 2c1fbc7, reversing\nchanges made to 536bd05.\n']
  expect(revertedShas(later)).toEqual(['2c1fbc7'])
  expect(revertedShas(['no revert here', 'This reverts commit abcdef1.\nThis reverts commit abcdef1.'])).toEqual(['abcdef1'])
  // register.tsx checks the merge's parents; what it found settles the outcome.
  const o = outcomeOf(facts({ inDefault: true, landedAt: HOUR, laterMessages: later, mergeReverted: true }), END, 2 * HOUR)
  expect(o).toMatchObject({ merged: true, reverted: true, final: true })
  expect(describeOutcome(o, END)).toBe('merged 1h after it ended · then reverted')
  expect(outcomeOf(facts({ inDefault: true, landedAt: HOUR, laterMessages: later }), END, 2 * HOUR).reverted).toBe(false)
})
