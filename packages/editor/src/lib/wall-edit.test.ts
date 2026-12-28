import { expect, test } from 'bun:test'
import { type LostRoom, ZoneNode } from '@pascal-app/core'
import { deletedRoomsNotice, lostRoomsNotice } from './wall-edit'

const room = (name: string) => ZoneNode.parse({ id: `zone_${name}`, name, polygon: [] })
const joins = (settings: string[]): LostRoom[] => [
  { kind: 'joins', room: room('Pantry'), into: room('Study'), settings },
]

test('a room that ends is told of with the settings that go with it', () => {
  const settings = ['roomNumber', 'wallFinish', 'ceilingHeight', 'floor']
  const lost = 'Lost with it: Room number, Wall finish, Ceiling height, Floor.'
  expect(lostRoomsNotice(joins(settings))).toBe(`Pantry will join Study. ${lost}`)
  expect(deletedRoomsNotice(joins(settings))).toBe(`Pantry joined Study. ${lost}`)
  expect(lostRoomsNotice([{ kind: 'goes', room: room('Pantry'), into: null, settings }])).toBe(
    `Pantry will no longer be a room. ${lost}`,
  )
  expect(lostRoomsNotice(joins([]))).toBe('Pantry will join Study.')
})
