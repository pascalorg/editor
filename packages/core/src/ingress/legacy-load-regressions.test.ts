import { expect, test } from 'bun:test'
import {
  DoorNode,
  GutterNode,
  LevelNode,
  RoofNode,
  SlabNode,
  StairNode,
  type WallNode,
} from '../schema'
import { LegacyCupolaNode } from '../schema/nodes/cupola'
import { LegacyWallNode } from '../schema/nodes/wall'
import { doorwayStepsFixture } from '../systems/slab/__fixtures__/doorway-steps'
import { normalizeScene } from './normalize-scene'

const finish = 'library:paint-red'
const polygon = [
  [-1, -1],
  [5, -1],
  [5, 5],
  [-1, 5],
]
function load(...children: any[]) {
  const level = LevelNode.parse({
    id: 'level_legacy',
    height: 3,
    children: children.map((node) => node.id),
  })
  const nodes = Object.fromEntries(
    [level, ...children.map((node) => ({ ...node, parentId: level.id }))].map((node) => [
      node.id,
      node,
    ]),
  )
  return normalizeScene({ nodes, rootNodeIds: [level.id] }).scene.nodes as Record<string, any>
}

for (const [kind, create, legacy, slot] of [
  ['wall', LegacyWallNode, { start: [0, 0], end: [4, 0], interiorMaterialPreset: finish }, 'a'],
  ['slab', SlabNode, { materialPreset: finish, polygon }, 'surface'],
  ['stair', StairNode, { treadMaterialPreset: finish }, 'treads'],
  ['gutter', GutterNode, { slots: { surface: finish } }, 'gutter'],
  ['cupola', LegacyCupolaNode, { slots: { body: finish } }, 'louvers'],
] as const) {
  test(`every load migrates legacy ${kind} finishes`, () => {
    const node = create.parse({ id: `${kind}_legacy`, ...legacy })
    const result = load(node)
    const migrated = result[node.id] ?? Object.values(result).find((value) => value.type === kind)
    expect(migrated.slots[slot]).toBe(finish)
  })
}

test('every load migrates inline material into a scene material', () => {
  const node = SlabNode.parse({
    id: 'slab_inline',
    polygon,
    material: { color: '#ff0000', roughness: 0.5, metalness: 0 },
  })
  const level = LevelNode.parse({ id: 'level_inline', children: [node.id] })
  node.parentId = level.id
  const result = normalizeScene({
    nodes: { [level.id]: level, [node.id]: node },
    rootNodeIds: [level.id],
  }).scene
  expect((result.nodes[node.id] as SlabNode).slots?.surface).toStartWith('scene:')
  expect(Object.keys(result.materials ?? {})).toHaveLength(1)
})

test('every load upgrades exterior floor thresholds', () => {
  const nodes = doorwayStepsFixture([0.05, 0.05, 0.05])
  const door = DoorNode.parse({
    id: 'door_threshold',
    parentId: 'wall_row_0',
    floorThresholdVersion: 0,
    position: [2, 1, 0],
  })
  nodes[door.id] = door
  ;(nodes.wall_row_0 as WallNode).children = [door.id]
  const result = normalizeScene({ nodes, rootNodeIds: ['level_row'] }).scene
  expect((result.nodes[door.id] as DoorNode).floorThresholdVersion).toBe(1)
})

test('every load removes buried ground pins and compacts level ordinals', () => {
  const wall = LegacyWallNode.parse({
    id: 'wall_ground',
    start: [0, 0],
    end: [4, 0],
    supportSlabId: 'ground',
  })
  const slab = SlabNode.parse({ id: 'slab_ground', polygon, elevation: 0.15, thickness: 0.15 })
  expect(load(wall, slab)[wall.id]).not.toHaveProperty('supportSlabId')
  const level = LevelNode.parse({ id: 'level_noncompact', level: 8, height: 3 })
  expect(
    (
      normalizeScene({ nodes: { [level.id]: level }, rootNodeIds: [level.id] }).scene.nodes[
        level.id
      ] as LevelNode
    ).level,
  ).toBe(0)
})

test('every load associates manual slab ownership', () => {
  const slab = SlabNode.parse({ id: 'slab_manual', polygon })
  expect(load(slab).level_legacy.metadata.floorOwnershipMigrated).toBe(true)
})

for (const source of ['stair', 'elevator'] as const) {
  test(`every load drops orphan ${source} cuts`, () => {
    const nodes = doorwayStepsFixture()
    const plate = Object.values(nodes).find((node) => node.type === 'slab') as SlabNode
    nodes[plate.id] = {
      ...plate,
      holes: [
        [
          [1, 1],
          [2, 1],
          [2, 2],
          [1, 2],
        ],
      ],
      holeMetadata: [{ source, [`${source}Id`]: `${source}_missing` }],
    }
    const result = normalizeScene({ nodes, rootNodeIds: ['level_row'] }).scene.nodes
    expect((result[plate.id] as SlabNode).holes).toEqual([])
    expect((result[plate.id] as SlabNode).holeMetadata).toEqual([])
  })
}

test('every load migrates base plate floorHeight', () => {
  const nodes = doorwayStepsFixture([0.05, 0.05, 0.05])
  const plate = Object.values(nodes).find(
    (node) => node.type === 'slab' && node.plateRole === 'base',
  ) as SlabNode
  nodes[plate.id] = { ...plate, floorHeight: 0.2 }
  ;(nodes.level_row as LevelNode).baseElevation = 3
  const result = normalizeScene({ nodes, rootNodeIds: ['level_row'] }).scene.nodes
  expect(result[plate.id]).not.toHaveProperty('floorHeight')
})

test('every load heals zero-length walls and duplicate children', () => {
  const bad = LegacyWallNode.parse({ id: 'wall_zero', start: [0, 0], end: [0, 0] })
  const good = LegacyWallNode.parse({ id: 'wall_good', start: [0, 0], end: [4, 0] })
  const result = load(bad, good, good)
  expect(result[bad.id]).toBeUndefined()
  expect(result.level_legacy.children.filter((id: string) => id === good.id)).toHaveLength(1)
})

test('every load fills roof finish roles from legacy top and wall finishes', () => {
  const node = RoofNode.parse({
    id: 'roof_legacy',
    topMaterialPreset: finish,
    wallMaterialPreset: finish,
  })
  expect(load(node)[node.id].edgeMaterialPreset).toBe(finish)
})
