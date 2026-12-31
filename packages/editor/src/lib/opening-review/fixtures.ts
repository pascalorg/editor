import {
  type AnyNode,
  type AnyNodeDefinition,
  DoorNode,
  ELEMENT_BASE_KINDS,
  type ElementBaseSlug,
  LevelNode,
  nodeRegistry,
  registerNode,
  SlabNode,
  WallNode,
  WindowNode,
  ZoneNode,
} from '@pascal-app/core'
import { openingRules } from '@pascal-app/core/building'
import { buildLevelRows, levelEligibleIds } from './query'

export function registerFixtureNodes() {
  const restore = nodeRegistry._snapshot()
  nodeRegistry._reset()

  const roles = {
    ...openingRules,
    wall: { role: 'host' },
    zone: { role: 'space' },
  }
  for (const [kind, schema] of Object.entries({
    window: WindowNode,
    door: DoorNode,
    wall: WallNode,
    zone: ZoneNode,
  })) {
    registerNode({
      kind,
      extensions: { 'pascal:editor/floorplan': { data: roles[kind as keyof typeof roles] } },
      ...(ELEMENT_BASE_KINDS[kind as ElementBaseSlug]
        ? {
            elementBase: true,
            schemaVersion: ELEMENT_BASE_KINDS[kind as ElementBaseSlug]!.version,
          }
        : { schemaVersion: 1 }),
      schema,
      category: 'structure',
      capabilities: { selectable: {} },
      defaults: () => ({}),
      renderer: { kind: 'parametric', module: async () => ({ default: () => null }) },
    } as AnyNodeDefinition)
  }
  return restore
}

type Fixture = {
  windows: WindowNode[]
  door: DoorNode
  ids: string[]
  rear: WallNode
  other: WallNode
  extra: WindowNode
  room: ZoneNode
  level: LevelNode
  nodes: Record<string, AnyNode>
  rows(eligible?: ReturnType<typeof levelEligibleIds>): ReturnType<typeof buildLevelRows>
}

export function fixture(): Fixture {
  const windows = Array.from({ length: 9 }, (_, i) =>
    WindowNode.parse({
      id: `window_${i + 1}`,
      mark: `W${i + 1}`,
      parentId: 'wall_rear',
      wallId: 'wall_rear',
      position: [2 * i + 1, 1.2, 0],
      width: 1.2,
      height: 0.8,
    }),
  )
  const door = DoorNode.parse({ id: 'door_patio', parentId: 'wall_rear', wallId: 'wall_rear' })
  const ids = windows.map((node) => node.id)
  const rear = WallNode.parse({
    id: 'wall_rear',
    name: 'Rear',
    parentId: 'level_ground',
    start: [0, 0],
    end: [18, 0],
    thickness: 0.2,
    height: 3,
    frontSide: 'exterior',
    children: [...ids, door.id],
  })
  const other = WallNode.parse({
    id: 'wall_other',
    parentId: 'level_ground',
    start: [0, 0],
    end: [18, 0],
    children: ['window_other'],
  })
  const extra = WindowNode.parse({
    id: 'window_other',
    wallId: other.id,
    parentId: other.id,
    name: 'Study',
    width: 1.2001,
    height: 0.8,
  })
  const room = ZoneNode.parse({
    id: 'zone_kitchen',
    name: 'Kitchen',
    roomNumber: 'A12',
    spaceRole: 'room',
    parentId: 'level_ground',
    polygon: [
      [0, 0],
      [1, 0],
      [1, 1],
    ],
  })
  const level = LevelNode.parse({ id: 'level_ground', children: [rear.id, other.id, room.id] })
  const upper = LevelNode.parse({ id: 'level_upper', level: 1, children: ['wall_upper'] })
  const upperWall = WallNode.parse({
    ...other,
    id: 'wall_upper',
    containedIn: undefined,
    parentId: upper.id,
    children: ['window_upper'],
  })
  const upstairs = WindowNode.parse({
    ...extra,
    hostedBy: undefined,
    id: 'window_upper',
    parentId: upperWall.id,
    wallId: upperWall.id,
    mark: 'W1',
  })
  const nodes: Record<string, AnyNode> = Object.fromEntries(
    [...windows, door, rear, other, extra, room, level, upper, upperWall, upstairs].map((node) => [
      node.id,
      node,
    ]),
  )
  function rows(eligible = levelEligibleIds(nodes, level.id, 'building', [])) {
    return buildLevelRows(nodes, level.id, eligible, 'metric')
  }
  return { windows, door, ids, rear, other, extra, room, level, nodes, rows }
}

export function splitFloor(
  supportSlabId: string,
  x: number,
): { nodes: Record<string, AnyNode>; window: WindowNode } {
  const slab = (id: string, left: number, right: number, elevation: number) =>
    SlabNode.parse({
      id,
      parentId: 'level_sill',
      polygon: [
        [left, -4],
        [right, -4],
        [right, 4],
        [left, 4],
      ],
      elevation,
    })
  const wall = WallNode.parse({
    id: 'wall_sill',
    parentId: 'level_sill',
    start: [5, 4],
    end: [-5, 4],
    thickness: 0.2,
    height: 3,
    children: ['window_sill'],
    supportSlabId,
  })
  const window = WindowNode.parse({
    id: 'window_sill',
    parentId: wall.id,
    wallId: wall.id,
    position: [x, 0.5, 0],
    width: 2,
    height: 1,
  })
  const nodes: Record<string, AnyNode> = {
    level_sill: LevelNode.parse({
      id: 'level_sill',
      children: ['slab_house', 'slab_garage', wall.id],
    }),
    slab_house: slab('slab_house', -5, 0, 0.4),
    slab_garage: slab('slab_garage', 0, 5, -0.2),
    [wall.id]: wall,
    [window.id]: window,
  }
  return { nodes, window }
}
