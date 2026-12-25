import { expect, test } from 'bun:test'
import {
  type AnyNode,
  BuildingNode,
  DoorNode,
  LevelNode,
  SiteNode,
  SlabNode,
  WallNode,
  WindowNode,
  ZoneNode,
} from '@pascal-app/core'
import { ELEMENT_ACTIVATIONS } from '@pascal-app/core/schema'
import { createBuiltinGeometryBuilder } from '../geometry'

const size: [number, number][] = [
  [0, 0],
  [6, 0],
  [6, 4],
  [0, 4],
]
const parentId = 'level_a'
const walls = size.map((start, i) =>
  WallNode.parse({
    id: `wall_${i}`,
    parentId,
    start,
    end: size[(i + 1) % 4],
    height: 2.5,
    children: i === 0 ? ['door_a', 'window_a'] : [],
  }),
)
const drawn = [
  ...walls,
  SlabNode.parse({ id: 'slab_a', parentId, polygon: size }),
  ZoneNode.parse({ id: 'zone_a', parentId, name: 'Room', polygon: size }),
  DoorNode.parse({ id: 'door_a', parentId: 'wall_0', wallId: 'wall_0', position: [1.5, 1.05, 0] }),
  WindowNode.parse({
    id: 'window_a',
    parentId: 'wall_0',
    wallId: 'wall_0',
    position: [4, 1.4, 0],
  }),
]
/** One of each class as a file or an agent leaves it, with a place and no shape. */
const classes = [
  ...new Set(Object.values(ELEMENT_ACTIVATIONS).map((kind) => kind.bimClass)),
].filter((type) => type !== 'elevator' && type !== 'site')
const shapeless = classes.map((type) => ({
  object: 'node',
  id: `${type}_none`,
  type,
  parentId,
  containedIn: parentId,
  visible: true,
  metadata: {},
  position: [0, 0, 8],
  rotation: [0, 0, 0],
  params: {},
  slots: {},
  children: [],
  shapeSource: { kind: 'none' },
}))

function scene(extra: readonly object[]) {
  const all = [...drawn, ...(extra as AnyNode[])]
  const hosted = new Set(['door_a', 'window_a'])
  const level = LevelNode.parse({
    id: parentId,
    parentId: 'building_a',
    children: all.map(({ id }) => id).filter((id) => !hosted.has(id)),
  })
  const building = BuildingNode.parse({
    id: 'building_a',
    parentId: 'site_a',
    children: [level.id],
  })
  const site = SiteNode.parse({ id: 'site_a', children: [building.id] })
  return Object.fromEntries([site, building, level, ...all].map((node) => [node.id, node]))
}

test.each(classes)('a %s without a shape changes nothing of the house it stands in', (type) => {
  const build = (nodes: Record<string, AnyNode>) => {
    const geometryOf = createBuiltinGeometryBuilder(nodes as never)
    return drawn.map((node) => geometryOf(node as AnyNode)?.geometryHash)
  }
  const alone = build(scene([]))
  // Only the room itself has no geometry.
  expect(alone.filter((hash) => !hash)).toHaveLength(1)
  const extra = shapeless.filter((node) => node.type === type)
  expect(build(scene(extra))).toEqual(alone)
  expect(() => createBuiltinGeometryBuilder(scene(extra) as never)(extra[0] as never)).not.toThrow()
})
