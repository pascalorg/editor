import { describe, expect, test } from 'bun:test'
import { type RoomUse, roomUseOfName, roomUseOfZone } from './room-use'

const zone = (name: string, metadata?: Record<string, unknown>) =>
  ({ name, metadata }) as Parameters<typeof roomUseOfZone>[0]

describe('a room by its name', () => {
  test.each<[string, RoomUse | null]>([
    ['Pantry', 'other'],
    ["Butler's Pantry", 'other'],
    ['Kitchen Pantry', 'other'],
    ['Larder', 'other'],
    ['Cellar', 'other'],
    ['Wine Cellar', 'other'],
    ['Kitchen', 'kitchen'],
    ['Kitchen & Pantry', 'kitchen'],
    ['Cuisine', 'kitchen'],
    ['Parlour', 'living'],
    ['Parlor', 'living'],
    ['Parlour & Study', 'living'],
    ['Study', 'office'],
  ])('%s is %p', (name, use) => {
    expect(roomUseOfName(name)).toBe(use as RoomUse)
    expect(roomUseOfZone(zone(name))).toBe(use as RoomUse)
  })
})

describe("a zone's declared intent", () => {
  test.each<[string, string, RoomUse]>([
    ['Kitchen Store', 'storage', 'other'],
    ['Kitchen Annex', 'pantry', 'other'],
    ['The Oak Room', 'parlour', 'living'],
    ['The Oak Room', 'Kitchen', 'kitchen'],
    ['Bedroom 4', 'study', 'office'],
    ['Nave', 'nave', 'other'],
  ])('%s, declared %s, is %s', (name, intent, use) => {
    expect(roomUseOfZone(zone(name, { intent }))).toBe(use)
  })

  test('one that says nothing known, or is no text, leaves the name to say it', () => {
    for (const intent of ['zzz', '', '  ', 4, null, undefined])
      expect(roomUseOfZone(zone('Kitchen', { intent }))).toBe('kitchen')
  })
})
