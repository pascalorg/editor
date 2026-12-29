import { afterEach, expect, test } from 'bun:test'
import { BuildingNode, LevelNode, SlabNode, useScene, WallNode } from '@pascal-app/core'
import { registerCompiledFrameSync } from '../../lib/compiled-frame-sync'
import { getPendingWallCount, registerPendingNodeReader } from './wall-inputs'

const stops: (() => void)[] = []
afterEach(() => {
  for (const stop of stops.splice(0)) stop()
  useScene.setState({ nodes: {} as never })
})

function compiler(owed: Set<string>) {
  stops.push(
    registerCompiledFrameSync({ sync() {}, settle: async () => {}, pending: () => owed.size }),
    registerPendingNodeReader((id) => owed.has(id)),
  )
}

const wall = (id: string, parentId: string, z: number) =>
  WallNode.parse({ id, parentId, start: [0, z], end: [4, z] })

test('counts the walls the compilers still owe, whatever else they owe, by level', () => {
  const nodes = [
    BuildingNode.parse({ id: 'building_a', children: ['level_0', 'level_1'] }),
    LevelNode.parse({
      id: 'level_0',
      parentId: 'building_a',
      level: 0,
      children: ['wall_a', 'wall_b'],
    }),
    LevelNode.parse({
      id: 'level_1',
      parentId: 'building_a',
      level: 1,
      children: ['wall_c', 'slab_a'],
    }),
    wall('wall_a', 'level_0', 0),
    wall('wall_b', 'level_0', 4),
    wall('wall_c', 'level_1', 0),
    SlabNode.parse({
      id: 'slab_a',
      parentId: 'level_1',
      polygon: [
        [0, 0],
        [4, 0],
        [4, 4],
      ],
    }),
  ]
  useScene.setState({ nodes: Object.fromEntries(nodes.map((n) => [n.id, n])) as never })
  const owed = new Set(['slab_a'])
  compiler(owed)
  expect(getPendingWallCount()).toBe(0)
  owed.add('wall_a')
  owed.add('wall_c')
  compiler(owed)
  expect(getPendingWallCount()).toBe(2)
  expect(getPendingWallCount('level_0')).toBe(1)
  expect(getPendingWallCount('level_1')).toBe(1)
  owed.clear()
  expect(getPendingWallCount('level_1')).toBe(0)
})
