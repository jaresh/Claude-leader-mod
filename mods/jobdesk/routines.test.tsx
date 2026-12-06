// Routines: daily checks jobdesk runs by itself. The rules only; register.tsx starts the jobs.

import { expect, test } from 'claude-code/testing'

import { checkStatus, debugTask, parseRoutines, routineDue } from './hooks/routines'

test('a routine needs a name, a time and a task; the rest is optional, and a broken one is skipped', () => {
  const got = parseRoutines([
    { name: 'nightly-check', at: '08:30', task: 'Read the nightly report.', playbook: 'nightly-check', debug: { playbook: 'nightly-triage', difficulty: 'hard' } },
    { name: 'quiet', at: '7:05', task: 'Check disk.', debug: false, difficulty: 'normal' },
    { name: 'nightly-check', at: '09:00', task: 'a second one with the same name' },
    { name: 'Bad Name', at: '08:00', task: 'x' },
    { name: 'late', at: '25:00', task: 'x' },
    { name: 'empty', at: '08:00', task: '  ' },
    'not an object',
  ])
  expect(got).toEqual([
    { name: 'nightly-check', at: '08:30', task: 'Read the nightly report.', playbook: 'nightly-check', debug: { playbook: 'nightly-triage', difficulty: 'hard' } },
    { name: 'quiet', at: '7:05', task: 'Check disk.', difficulty: 'normal', debug: false },
  ])
  expect(parseRoutines(undefined)).toEqual([])
})

test('a routine is due once its time has passed today, and not again the same day', () => {
  const r = { name: 'n', at: '08:30', task: 't' }
  const at = (h: number, m: number) => new Date(2026, 11, 7, h, m)
  expect(routineDue(r, at(8, 29), false)).toBe(false)
  expect(routineDue(r, at(8, 30), false)).toBe(true)
  // The leader started late: the check runs at once.
  expect(routineDue(r, at(14, 0), false)).toBe(true)
  expect(routineDue(r, at(14, 0), true)).toBe(false)
})

test("a check's status is its first STATUS line; without one it counts as red, so someone looks", () => {
  expect(checkStatus('STATUS: green: 14 tests OK, matrix exit 0')).toBe('green')
  expect(checkStatus('Ran it.\nSTATUS: RED: test_kernels_newest_first fails')).toBe('red')
  expect(checkStatus('All good, I think.')).toBe('unknown')
  const task = debugTask({ name: 'nightly-check', at: '08:30', task: 'Read the nightly report.' }, 'STATUS: red: tests exit 1', 40)
  expect(task).toContain('The daily routine "nightly-check" (job #40) reported a problem.')
  expect(task).toContain('STATUS: red: tests exit 1')
  expect(task).toContain('Change nothing.')
})
