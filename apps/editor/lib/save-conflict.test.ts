import { describe, expect, test } from 'bun:test'
import { conflictVersionOf, createSaveConflictTracker, reloadEditor } from './save-conflict'

// The editor loaded v10 and its autosave went out at v10; an agent wrote v11 and another tab v12.
const loaded = 10
const show = (tracker: ReturnType<typeof createSaveConflictTracker>, version: number) =>
  tracker.applyGraph(version, () => {})

describe('a feed event before the refused save', () => {
  test('of the version that won: the editor already shows it, so no prompt', () => {
    const tracker = createSaveConflictTracker(loaded)
    show(tracker, 12)
    tracker.refused(12)
    expect(tracker.open).toBe(false)
  })

  test('of an intermediate version: the editor is still behind, so the prompt shows', () => {
    const tracker = createSaveConflictTracker(loaded)
    show(tracker, 11)
    tracker.refused(12)
    expect(tracker.open).toBe(true)
  })
})

describe('a feed event after the refused save', () => {
  test('an intermediate graph keeps the prompt; the version that won closes it', () => {
    const tracker = createSaveConflictTracker(loaded)
    tracker.refused(12)
    expect(tracker.open).toBe(true)
    show(tracker, 11)
    expect(tracker.open).toBe(true)
    show(tracker, 12)
    expect(tracker.open).toBe(false)
  })

  test('two refusals, in either order, need the newer version shown', () => {
    const tracker = createSaveConflictTracker(loaded)
    tracker.refused(14)
    tracker.refused(12)
    show(tracker, 12)
    expect(tracker.open).toBe(true)
    show(tracker, 14)
    expect(tracker.open).toBe(false)
  })
})

test('when the server does not say which version won, the prompt shows and the feed cannot close it', () => {
  const tracker = createSaveConflictTracker(loaded)
  show(tracker, 12)
  tracker.refused(undefined)
  expect(tracker.open).toBe(true)
  tracker.refused(13)
  show(tracker, 1000)
  expect(tracker.open).toBe(true)
  tracker.dismissed()
  expect(tracker.open).toBe(false)
})

test('a graph that fails to apply does not count as shown', () => {
  const tracker = createSaveConflictTracker(loaded)
  const failure = new Error('saved by a newer version')
  const result = tracker.applyGraph(12, () => {
    throw failure
  })
  expect(result).toEqual({ ok: false, error: failure })
  // Its version was never on screen: a save refused at it still raises the prompt...
  tracker.refused(12)
  expect(tracker.open).toBe(true)
  // ...and a later failure does not close an open one.
  tracker.applyGraph(12, () => {
    throw failure
  })
  expect(tracker.open).toBe(true)
  expect(show(tracker, 12)).toEqual({ ok: true })
  expect(tracker.open).toBe(false)
})

test('the version the editor loaded counts as shown; nothing else does', () => {
  const tracker = createSaveConflictTracker(loaded)
  tracker.refused(10)
  expect(tracker.open).toBe(false)
  tracker.refused(11)
  expect(tracker.open).toBe(true)
})

describe('Reload', () => {
  test('is a full page load', () => {
    let reloads = 0
    reloadEditor({ reload: () => void reloads++ })
    expect(reloads).toBe(1)
  })

  test('after it, the editor starts at the version that won, with no prompt', () => {
    const tracker = createSaveConflictTracker(12)
    expect(tracker.open).toBe(false)
    tracker.refused(12)
    expect(tracker.open).toBe(false)
  })
})

test('the version a 409 reports is read only when it is a plain version number', () => {
  expect(conflictVersionOf({ error: 'version_conflict', currentVersion: 12 })).toBe(12)
  expect(conflictVersionOf({ error: 'version_conflict', currentVersion: 0 })).toBe(0)
  expect(conflictVersionOf({ error: 'version_conflict' })).toBeUndefined()
  expect(conflictVersionOf({ currentVersion: '12' })).toBeUndefined()
  expect(conflictVersionOf({ currentVersion: -1 })).toBeUndefined()
  expect(conflictVersionOf({ currentVersion: 1.5 })).toBeUndefined()
  expect(conflictVersionOf(null)).toBeUndefined()
})
