import { expect, test } from 'bun:test'
import { ElementNode } from '../schema/nodes/element'
import { LevelNode } from '../schema/nodes/level'
import { WallNode } from '../schema/nodes/wall'
import type { AnyNode } from '../schema/types'
import { collectLevelWallSegments } from './wall-distance'

test('an opening snaps to walls that have a line, beside one that has none', () => {
  const wall = WallNode.parse({ start: [0, 0], end: [4, 0] })
  const shapeless = { ...ElementNode.parse({ bimClass: 'wall', containedIn: null }), type: 'wall' }
  const level = LevelNode.parse({ children: [shapeless.id, wall.id] })
  const nodes = Object.fromEntries([level, shapeless, wall].map((node) => [node.id, node]))
  const segments = collectLevelWallSegments(nodes as Record<string, AnyNode>, level.id)
  expect(segments.map((segment) => segment.wall.id)).toEqual([wall.id])
})
