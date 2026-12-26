import { afterAll, beforeAll, expect, test } from 'bun:test'
import {
  carriedPlace,
  FenceNode,
  groupParticipants,
  ItemNode,
  LawnNode,
  LevelNode,
  loadPlugin,
  MeasurementNode,
  nodeRegistry,
  placedPoints,
  placeOf,
  WallNode,
} from '@pascal-app/core'
import { duplicateNode, moveNode } from '@pascal-app/core/agent-operations'
import { builtinPlugin } from '../index'

let restore: () => void
beforeAll(async () => {
  restore = nodeRegistry._snapshot()
  await loadPlugin(builtinPlugin)
})
afterAll(() => restore())

const right = ([x, z]: [number, number]): [number, number] => [x + 10, z]

test('the built-in kinds that store more than the usual fields declare it', () => {
  const fence = FenceNode.parse({
    start: [0, 0],
    end: [4, 0],
    path: [
      [0, 0],
      [2, 1],
      [4, 0],
    ],
  })
  expect(carriedPlace(fence, right) as object).toEqual({
    start: [10, 0],
    end: [14, 0],
    path: [
      [10, 0],
      [12, 1],
      [14, 0],
    ],
  })
  const lawn = LawnNode.parse({
    outline: [
      [0, 0],
      [4, 0],
      [4, 4],
    ],
    strokes: [{ radiusM: 0.5, effect: 'bare', strength: 1, points: [[1, 1]] }],
  })
  expect(placedPoints(lawn)).toHaveLength(3)
  expect(carriedPlace(lawn, right)).toMatchObject({
    strokes: [{ radiusM: 0.5, points: [[11, 1]] }],
  })
  const measured = MeasurementNode.parse({
    measurement: {
      kind: 'distance',
      points: [
        [0, 1, 0],
        { kind: 'feature', reference: { nodeId: 'wall_a', featureId: 'x' }, fallback: [2, 1, 0] },
      ],
    },
  })
  expect(carriedPlace(measured, right)).toMatchObject({
    measurement: {
      points: [[10, 1, 0], { fallback: [12, 1, 0], reference: { nodeId: 'wall_a' } }],
    },
  })
  expect(
    placeOf(
      ItemNode.parse({
        asset: { id: 'a', name: 'a', category: 'a', src: '/a.glb', thumbnail: 'a' },
      }),
    ),
  ).toEqual({
    points: ['position'],
    yaw: 'rotation',
  })
})

test('a measurement with a point on a wall moves only with the wall, by hand and by an agent', () => {
  const wall = WallNode.parse({ id: 'wall_a', parentId: 'level_a', start: [0, 0], end: [4, 0] })
  const measure = (id: string, end: unknown) =>
    MeasurementNode.parse({
      ...{ id, parentId: 'level_a' },
      measurement: { kind: 'distance', points: [end, [4, 0, 0]] },
    })
  const bound = (nodeId: string) => ({
    ...{ kind: 'feature', reference: { nodeId, featureId: 'wall:start' }, fallback: [0, 0, 0] },
  })
  const level = LevelNode.parse({
    id: 'level_a',
    children: ['wall_a', 'measurement_a', 'measurement_b', 'measurement_c'],
  })
  const held = measure('measurement_a', bound(wall.id))
  const free = measure('measurement_b', [0, 0, 0])
  // Its wall is gone: it stands where it was last seen.
  const left = measure('measurement_c', bound('wall_gone'))
  const nodes = Object.fromEntries([level, wall, held, free, left].map((node) => [node.id, node]))
  const context = { activeLevelId: 'level_a' as const }
  expect(groupParticipants([held.id, free.id, left.id], 'level_a', nodes)).toEqual([
    free.id,
    left.id,
  ])
  expect(groupParticipants([held.id, wall.id], 'level_a', nodes)).toEqual([held.id, wall.id])
  const by: [number, number] = [10, 0]
  expect(() => moveNode(nodes, { id: held.id, by }, context)).toThrow('bound to wall_a')
  expect(() => duplicateNode(nodes, { ids: [held.id], offset: by }, context)).toThrow('bound to')
  for (const { id } of [free, left])
    expect(() => moveNode(nodes, { id, by }, context)).not.toThrow()
})
