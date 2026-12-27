import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import {
  type AnyNode,
  BuildingNode,
  CeilingNode,
  getWallArcData,
  getWallFaceOffsets,
  LevelNode,
  RoofNode,
  RoofSegmentNode,
  readOnlyNodeRecord,
  SlabNode,
  sceneRegistry,
  WallNode,
  ZoneNode,
} from '@pascal-app/core'
import { migrateCeilingRoomLinks, migrateRoomZones } from '@pascal-app/core/scene-migrations'
import { BoxGeometry, Mesh, MeshBasicMaterial } from 'three'
import {
  buildRoomAssembly,
  getRoomAssembly,
  resolveRoomAssemblyHeights,
} from './room-assembly-overlay'
import { describeZoneOutline, RoomSelectionIndex, type RoomSelectionRecord } from './room-selection'

const levelId = 'level_room_assembly'
const buildingId = 'building_room_assembly'

function wall(id: string, start: [number, number], end: [number, number], extra = {}) {
  return WallNode.parse({
    id: `wall_${id}`,
    parentId: levelId,
    start,
    end,
    thickness: 0.2,
    ...extra,
  })
}

function scene(walls: WallNode[], extra: AnyNode[] = []) {
  const raw = Object.fromEntries(
    [
      BuildingNode.parse({ id: buildingId, children: [levelId] }),
      LevelNode.parse({
        id: levelId,
        parentId: buildingId,
        children: [...walls, ...extra].map((node) => node.id),
      }),
      ...walls,
      ...extra,
    ].map((node) => [node.id, node]),
  )
  return migrateCeilingRoomLinks(migrateRoomZones(raw).nodes).nodes as Record<string, AnyNode>
}

// Two 4 x 4 rooms split by `shared`, with a T-stem into the east room.
function twoRooms(extraWalls: WallNode[] = []) {
  return scene([
    wall('south', [0, 0], [8, 0]),
    wall('east', [8, 0], [8, 4]),
    wall('north', [8, 4], [0, 4]),
    wall('west', [0, 4], [0, 0]),
    wall('shared', [4, 0], [4, 4]),
    ...extraWalls,
  ])
}

function roomAt(records: RoomSelectionRecord[], point: [number, number]) {
  const [x, z] = point
  return records.find(({ polygon }) => {
    const xs = polygon.map((p) => p[0])
    const zs = polygon.map((p) => p[1])
    return x > Math.min(...xs) && x < Math.max(...xs) && z > Math.min(...zs) && z < Math.max(...zs)
  })!
}

function withNodes(nodes: Record<string, AnyNode>, ...added: AnyNode[]) {
  const level = nodes[levelId] as LevelNode
  return {
    ...nodes,
    ...Object.fromEntries(added.map((node) => [node.id, node])),
    [levelId]: { ...level, children: [...level.children, ...added.map((node) => node.id)] },
  } as Record<string, AnyNode>
}

function yValues(array: Float32Array) {
  const ys = new Set<number>()
  for (let i = 1; i < array.length; i += 3) ys.add(Math.round(array[i]! * 1000) / 1000)
  return [...ys].sort((a, b) => a - b)
}

afterEach(() => sceneRegistry.clear())

describe('clear room faces', () => {
  test('the inner faces end at the partition and the corners', () => {
    const nodes = twoRooms()
    const room = roomAt(new RoomSelectionIndex(levelId).update(nodes), [2, 2])
    expect(room.clearPolygon[0]?.outer).toEqual([
      [0.1, 0.1],
      [3.9, 0.1],
      [3.9, 3.9],
      [0.1, 3.9],
    ])
    const volume = resolveRoomAssemblyHeights(room, nodes)!
    const highlight = getRoomAssembly(room.geometry, volume)
    expect(highlight.surfaces.subarray(0, volume.wallQuads.length)).toEqual(volume.wallQuads)
    expect(highlight.outline).toEqual(volume.outlineSegments)
  })

  test('a T-stem splits the host face into per-room t-ranges', () => {
    const nodes = twoRooms([wall('stem', [4, 2], [8, 2])])
    const records = new RoomSelectionIndex(levelId).update(nodes)
    const lower = roomAt(records, [6, 1])
    const upper = roomAt(records, [6, 3])
    for (const [room, zMin, zMax] of [
      [lower, 0.1, 1.9],
      [upper, 2.1, 3.9],
    ] as const) {
      const span = room.spans.find(({ boundaryId }) => boundaryId === 'wall_shared')!
      const shared = room.clearPolygon[0]!.outer.filter(([x]) => x === 4.1)
      expect(shared.map(([, z]) => z).sort()).toEqual([zMin, zMax])
      expect(zMin / 4).toBeGreaterThanOrEqual(span.t0 - 1e-6)
      expect(zMax / 4).toBeLessThanOrEqual(span.t1 + 1e-6)
    }
  })

  test('curved faces follow the offset arc', () => {
    const nodes = twoRooms()
    const curved = { ...(nodes.wall_shared as WallNode), curveOffset: 0.5 }
    const room = roomAt(
      new RoomSelectionIndex(levelId).update({ ...nodes, [curved.id]: curved }),
      [1, 2],
    )
    const arc = getWallArcData(curved)!
    const face = room.spans.find((s) => s.boundaryId === curved.id)!.face
    const radius = arc.radius - arc.direction * getWallFaceOffsets(curved)[face]
    const points = room.clearPolygon[0]!.outer.filter(([x]) => x > 3)
    expect(points.length).toBeGreaterThan(4)
    for (const [x, z] of points)
      expect(Math.hypot(x - arc.center.x, z - arc.center.y)).toBeCloseTo(radius, 2)
  })
})

describe('room assembly geometry', () => {
  test('the highlight encloses the room between the floor finish and the ceiling', () => {
    const base = twoRooms()
    const initial = roomAt(new RoomSelectionIndex(levelId).update(base), [2, 2])
    const polygon: [number, number][] = [
      [0.1, 0.1],
      [3.9, 0.1],
      [3.9, 3.9],
      [0.1, 3.9],
    ]
    const nodes = withNodes(
      { ...base, wall_south: { ...(base.wall_south as WallNode), height: 2.1 } },
      SlabNode.parse({ parentId: levelId, polygon, zoneIds: [initial.zoneId], elevation: 0.3 }),
      CeilingNode.parse({ parentId: levelId, polygon, zoneId: initial.zoneId, height: 2.4 }),
    )
    const room = roomAt(new RoomSelectionIndex(levelId).update(nodes), [2, 2])
    const resolved = resolveRoomAssemblyHeights(room, nodes)
    expect(resolved?.baseY).toBe(0.3)
    expect(resolved?.maxTopY).toBe(2.4)
    const assembly = buildRoomAssembly(resolved)
    expect(yValues(assembly.floor)).toEqual([0.305])
    expect(yValues(assembly.surfaces)).toEqual([0.3, 2.4])
    expect(yValues(assembly.outline)).toEqual([0.3, 2.4])
    expect(assembly.floor.length).toBeGreaterThan(0)
  })

  test('cache hits on the same topology revision and misses on topology or height change', () => {
    const index = new RoomSelectionIndex(levelId)
    const nodes = twoRooms()
    const room = roomAt(index.update(nodes), [2, 2])
    const indexed = readOnlyNodeRecord(nodes)
    const volume = resolveRoomAssemblyHeights(room, indexed)
    const first = getRoomAssembly(room.geometry, volume)
    const zone = nodes[room.zoneId]!
    const next = readOnlyNodeRecord({
      ...nodes,
      [zone.id]: { ...zone, name: 'Kitchen' } as AnyNode,
    })
    const renamed = roomAt(index.update(next), [2, 2])
    expect(renamed.geometry).toBe(room.geometry)
    expect(getRoomAssembly(renamed.geometry, resolveRoomAssemblyHeights(renamed, next))).toBe(first)
    const live = resolveRoomAssemblyHeights(
      room,
      indexed,
      new Map([[room.zoneId, { top: { value: 5 } }]]),
    )
    expect(getRoomAssembly(room.geometry, live)).not.toBe(first)
    expect(live?.meanTopY).toBe(5)
    const moved = roomAt(
      index.update({
        ...nodes,
        wall_shared: { ...(nodes.wall_shared as WallNode), start: [5, 0], end: [5, 4] },
      }),
      [2, 2],
    )
    expect(moved.geometry).not.toBe(room.geometry)
    const rebuilt = getRoomAssembly(moved.geometry, volume)
    expect(rebuilt).not.toBe(first)
    expect(rebuilt.floor.length).toBeGreaterThan(0)
  })

  test('building and resolving never touch the rendered wall meshes', () => {
    const nodes = twoRooms()
    const room = roomAt(new RoomSelectionIndex(levelId).update(nodes), [2, 2])
    const meshes = room.boundaryWallIds.map((id) => {
      const mesh = new Mesh(new BoxGeometry(), new MeshBasicMaterial())
      mesh.userData = { batched: true, pascalId: id }
      sceneRegistry.nodes.set(id, mesh)
      return {
        mesh,
        material: mesh.material,
        geometry: mesh.geometry,
        layers: mesh.layers.mask,
        userData: structuredClone(mesh.userData),
        visible: mesh.visible,
      }
    })
    getRoomAssembly(room.geometry, resolveRoomAssemblyHeights(room, nodes))
    for (const { mesh, material, geometry, layers, userData, visible } of meshes) {
      expect(mesh.material).toBe(material)
      expect(mesh.geometry).toBe(geometry)
      expect(mesh.layers.mask).toBe(layers)
      expect(mesh.userData).toEqual(userData)
      expect(mesh.visible).toBe(visible)
    }
    for (const file of ['./room-assembly-overlay.ts', '../components/rooms/room-highlight.tsx']) {
      const source = readFileSync(new URL(file, import.meta.url), 'utf8')
      expect(source).not.toMatch(/\.material\s*=[^=]|userData|sceneRegistry\.nodes\.set/)
    }
  })
})

test('a roof-bound room highlight follows the ridge and refreshes when it moves', () => {
  const roof = RoofNode.parse({
    id: 'roof_loft',
    parentId: levelId,
    position: [0, 3, 0],
    children: ['rseg_loft'],
  })
  const segment = RoofSegmentNode.parse({
    id: 'rseg_loft',
    parentId: roof.id,
    width: 8,
    depth: 6,
    pitch: 45,
    roofType: 'gable',
    overhang: 0,
  })
  const zone = ZoneNode.parse({
    id: 'zone_loft',
    name: 'Loft',
    parentId: levelId,
    polygon: [
      [-4, -3],
      [4, -3],
      [4, 3],
      [-4, 3],
    ],
    spaceRole: 'room',
    top: { target: roof.id, feature: 'underside', offset: 0 },
  })
  const room = describeZoneOutline(levelId, zone)
  const nodes = scene([], [roof, zone])
  nodes[segment.id] = segment
  const highlight = (graph: Record<string, AnyNode>) =>
    getRoomAssembly(room.geometry, resolveRoomAssemblyHeights(room, graph))
  const first = highlight(nodes)
  expect(first.floor.length).toBeGreaterThan(0)
  expect(first.outline.length).toBeGreaterThan(0)
  const peak = Math.max(...yValues(first.surfaces))
  expect(peak).toBeGreaterThan(5)
  const live = resolveRoomAssemblyHeights(room, nodes, new Map([[segment.id, { pitch: 30 }]]))
  expect(live!.maxTopY).toBeLessThan(peak - 0.5)
  expect(highlight(nodes).surfaces).toEqual(first.surfaces)
  const raised = highlight({ ...nodes, [roof.id]: { ...roof, position: [0, 4, 0] } })
  expect(Math.max(...yValues(raised.surfaces))).toBeCloseTo(peak + 1)
})

test('a top preview reuses the roof over two joined openings until the outline or roof changes', () => {
  const roof = RoofNode.parse({
    id: 'roof_a',
    parentId: levelId,
    position: [0, 3, 0],
    children: ['rseg_a'],
  })
  const segment = RoofSegmentNode.parse({
    id: 'rseg_a',
    parentId: roof.id,
    width: 6,
    depth: 6,
    pitch: 45,
    roofType: 'gable',
  })
  const top = { target: roof.id, feature: 'underside', offset: 0 }
  const zone = ZoneNode.parse({
    id: 'zone_loft',
    name: 'Loft',
    parentId: levelId,
    spaceRole: 'room',
    top,
    polygon: [
      [-3, -3],
      [3, -3],
      [3, 3],
      [-3, 3],
    ],
  })
  const lower = (id: string, x: number) =>
    ZoneNode.parse({
      id,
      name: id,
      spaceRole: 'room',
      parentId: 'level_lower',
      top: { value: 5 },
      polygon: [
        [x, 0],
        [x + 1, 0],
        [x + 1, 1],
        [x, 1],
      ],
    })
  const nodes = readOnlyNodeRecord(
    Object.fromEntries(
      [
        BuildingNode.parse({ id: buildingId, children: ['level_lower', levelId] }),
        LevelNode.parse({
          id: 'level_lower',
          parentId: buildingId,
          level: 0,
          height: 3,
          children: ['zone_a', 'zone_b'],
        }),
        LevelNode.parse({
          id: levelId,
          parentId: buildingId,
          level: 1,
          height: 3,
          children: [roof.id, zone.id],
        }),
        RoofNode.parse({ id: 'roof_other', parentId: levelId }),
        lower('zone_a', -1),
        lower('zone_b', 0),
        zone,
        roof,
        segment,
      ].map((n) => [n.id, n]),
    ),
  )
  const room = describeZoneOutline(levelId, zone)
  const preview = (fields: Record<string, unknown>) =>
    resolveRoomAssemblyHeights(room, nodes, new Map([[zone.id, fields]]))
  const offer = resolveRoomAssemblyHeights(room, nodes)
  expect(offer?.floorArea).toBe(34)
  expect(preview({ top: { value: 2 } })?.meanTopY).toBe(2)
  expect(preview({ top: { ...top } }) === offer).toBeTrue()
  expect(
    preview({
      polygon: [
        [-2, -2],
        [2, -2],
        [2, 2],
        [-2, 2],
      ],
    })?.floorArea,
  ).toBe(14)
  const unrelated = new Map([['roof_other', { position: [0, 5, 0] }]])
  expect(resolveRoomAssemblyHeights(room, nodes, unrelated) === offer).toBeTrue()
  const raised = new Map([[roof.id, { position: [0, 4, 0] }]])
  expect(resolveRoomAssemblyHeights(room, nodes, raised)?.maxTopY).toBeCloseTo(offer!.maxTopY + 1)
})
