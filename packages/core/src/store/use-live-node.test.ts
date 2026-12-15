import { expect, test } from 'bun:test'
import { withHostLocalTransform } from './use-live-node'

const hosted = { id: 'item_a', parentId: 'shelf_a', position: [1, 2, 3], rotation: [0.1, 0.2, 0.3] }

test('a host-local transform moves and turns the node in place and keeps its host', () => {
  expect(
    withHostLocalTransform(hosted, { position: [4, 5, 6], rotation: 1, hostLocal: true }),
  ).toEqual({ id: 'item_a', parentId: 'shelf_a', position: [4, 5, 6], rotation: [0.1, 1, 0.3] })
  expect(
    withHostLocalTransform(
      { id: 'spawn_a', position: [0, 0, 0], rotation: 0 },
      { position: [1, 0, 1], rotation: 2, hostLocal: true },
    ),
  ).toEqual({ id: 'spawn_a', position: [1, 0, 1], rotation: 2 })
})

test('a level-frame mover transform is left to the systems that read it', () => {
  expect(withHostLocalTransform(hosted, { position: [4, 5, 6], rotation: 1 })).toBe(hosted)
  expect(withHostLocalTransform(hosted, undefined)).toBe(hosted)
})
