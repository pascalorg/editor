import { expect, test } from 'bun:test'
import { newestSceneEvent } from './newest-scene-event'

test('the highest version stands for the rest, even when its event was appended first', () => {
  const event = (eventId: number, version: number) => ({ eventId, version })
  expect(newestSceneEvent([])).toBeUndefined()
  expect(newestSceneEvent([event(1, 4), event(2, 5)])).toEqual(event(2, 5))
  expect(newestSceneEvent([event(101, 12), event(102, 11)])).toEqual(event(101, 12))
  expect(newestSceneEvent([event(1, 3), event(2, 3)])).toEqual(event(2, 3))
})
