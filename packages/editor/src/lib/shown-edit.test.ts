import { expect, test } from 'bun:test'
import { type AnyNode, type HandleEditPlan, WallNode, ZoneNode } from '@pascal-app/core'
import { editKey } from './shown-edit'

const wall = (id: string, start: [number, number], extra = {}) =>
  WallNode.parse({ id: `wall_${id}`, parentId: 'level_a', start, end: [4, 4], ...extra })
const room = (id: string, boundary: string) =>
  ZoneNode.parse({
    id: `zone_${id}`,
    parentId: 'level_a',
    name: `Room by ${boundary === 'none' ? 'nothing' : 'a jog'}`,
    polygon: [
      [0, 0],
      [4, 0],
      [4, 4],
    ],
    boundaryWallIds: boundary === 'none' ? [] : [`wall_${boundary}`],
  })
const edit = (create: AnyNode[], rooms: AnyNode[], more: object = {}) =>
  ({
    changes: { create: create.map((node) => ({ node })), update: [], delete: [] },
    writes: [],
    rooms: rooms.map((node) => ({ op: 'create', node })),
    ...more,
  }) as unknown as HandleEditPlan
const key = (plan: HandleEditPlan) => editKey(plan, {} as never)

test('what an edit makes is known by what it is, whatever ids it gets and in whatever order', () => {
  const one = key(edit([wall('p', [0, 0])], [room('x', 'p'), room('y', 'none')]))
  expect(key(edit([wall('q', [0, 0])], [room('b', 'none'), room('a', 'q')]))).toBe(one)
  expect(key(edit([wall('q', [0, 1])], [room('b', 'none'), room('a', 'q')]))).not.toBe(one)
})

test('a room gone, a wall linked, or a new reason is another edit', () => {
  const one = key(edit([wall('p', [0, 0])], [room('x', 'p')]))
  const link = { port: 'end', target: 'wall_z', targetPort: 'start', mode: 'linked' }
  expect(key(edit([wall('p', [0, 0])], []))).not.toBe(one)
  expect(key(edit([wall('p', [0, 0], { links: [link] })], [room('x', 'p')]))).not.toBe(one)
  expect(key(edit([wall('p', [0, 0])], [room('x', 'p')], { notice: 'Joins' }))).not.toBe(one)
})

test('a save that gives the fields back in another order leaves the edit the same', () => {
  const cap = wall('p', [0, 0], { metadata: { owner: 'a', at: 'end' } })
  const saved = Object.fromEntries(
    Object.entries({ ...cap, metadata: { at: 'end', owner: 'a' } }).reverse(),
  )
  const gone = { changes: { create: [], update: [], delete: [cap.id] } } as never
  expect(editKey(gone, { [cap.id]: saved } as never)).toBe(editKey(gone, { [cap.id]: cap }))
})
