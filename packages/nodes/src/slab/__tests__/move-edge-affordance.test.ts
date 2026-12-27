import { expect, test } from 'bun:test'
import {
  BuildingNode,
  createSceneApi,
  LevelNode,
  SlabNode,
  useScene,
  WallNode,
} from '@pascal-app/core'
import { slabDefinition } from '../definition'

test('shared point-list edge follows the normal, and snaps the edge to a wall band', () => {
  const building = BuildingNode.parse({})
  const level = LevelNode.parse({ parentId: building.id })
  const wall = WallNode.parse({ parentId: level.id, start: [0, 0], end: [4, 0], thickness: 0.1 })
  const slab = SlabNode.parse({
    parentId: level.id,
    polygon: [
      [0, 0.5],
      [4, 0.5],
      [4, 3],
      [0, 3],
    ],
    autoFromWalls: true,
  })
  useScene
    .getState()
    .setScene(Object.fromEntries([building, level, wall, slab].map((n) => [n.id, n])), [
      building.id,
    ])
  const scene = createSceneApi(useScene)
  const handles =
    typeof slabDefinition.handles === 'function'
      ? slabDefinition.handles(slab, scene)
      : slabDefinition.handles!
  const edge = handles[1]!
  if (edge.kind !== 'point') throw new Error('Expected an edge point')
  const snapped = edge.apply(slab, [3, 0.05, 0.04], scene, { altKey: false })
  // Only the outline: until the release a derived slab stays what it is, whoever drags it.
  expect(snapped).toEqual({
    polygon: [
      [0, 0],
      [4, 0],
      [4, 3],
      [0, 3],
    ],
  })
  const free = edge.apply(slab, [3, 0.05, 0.04], scene, { altKey: true })
  expect(free.polygon?.[0]?.[1]).toBeCloseTo(0.04)
  expect(free.polygon?.[0]?.[0]).toBe(0)
  const far = edge.apply(slab, [3, 0.05, 1.5], scene, { altKey: false })
  expect(far.polygon).toEqual([
    [0, 1.5],
    [4, 1.5],
    [4, 3],
    [0, 3],
  ])
})
