import { describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  BuildingNode,
  LevelNode,
  SpawnNode,
  WallNode,
  type ZoneNode,
} from '@pascal-app/core'
import { migrateCeilingRoomLinks, migrateRoomZones } from '@pascal-app/core/scene-migrations'
import { RoomSelectionIndex } from './room-selection'

const levelId = 'level_room_index'
const buildingId = 'building_room_index'

function wall(id: string, start: [number, number], end: [number, number]) {
  return WallNode.parse({ id: `wall_${id}`, parentId: levelId, start, end, thickness: 0.2 })
}

// Two 4 x 4 rooms split by `shared`.
function twoRooms() {
  const walls = [
    wall('south', [0, 0], [8, 0]),
    wall('east', [8, 0], [8, 4]),
    wall('north', [8, 4], [0, 4]),
    wall('west', [0, 4], [0, 0]),
    wall('shared', [4, 0], [4, 4]),
  ]
  const raw = Object.fromEntries(
    [
      BuildingNode.parse({ id: buildingId, children: [levelId] }),
      LevelNode.parse({ id: levelId, parentId: buildingId, children: walls.map((w) => w.id) }),
      ...walls,
    ].map((node) => [node.id, node]),
  )
  return migrateCeilingRoomLinks(migrateRoomZones(raw).nodes).nodes as Record<string, AnyNode>
}

describe('room index updates', () => {
  test('equal copies or unrelated edits describe no room again; a zone edit describes only its room', () => {
    const nodes = twoRooms()
    const index = new RoomSelectionIndex(levelId)
    const records = index.update(nodes)
    expect(records).toHaveLength(2)
    // An undo replay hands back equal copies of every node.
    expect(index.update(structuredClone(nodes))).toBe(records)
    const spawn = SpawnNode.parse({ parentId: levelId, position: [2, 0, 2] })
    expect(index.update({ ...nodes, [spawn.id]: spawn })).toBe(records)
    const [first, second] = records
    const zone = nodes[first!.zoneId] as ZoneNode
    const renamed = index.update({ ...nodes, [zone.id]: { ...zone, name: 'Study' } })
    expect(renamed.find((record) => record.zoneId === first!.zoneId)?.name).toBe('Study')
    expect(renamed.find((record) => record.zoneId === second!.zoneId)).toBe(second!)
  })

  test('a topology change keeps the floors of rooms it leaves alone and redescribes the rest', () => {
    const nodes = twoRooms()
    const index = new RoomSelectionIndex(levelId)
    const records = index.update(nodes)
    const far = wall('far', [20, 0], [24, 0])
    const after = index.update({ ...nodes, [far.id]: far })
    for (const record of records) {
      const next = after.find((candidate) => candidate.zoneId === record.zoneId)!
      expect(next.clearPolygon).toBe(record.clearPolygon)
      expect(next.context).toBe(index.topology.getLevelTopology(levelId)!.rooms[0]!.context)
    }
    const east = nodes.wall_east as WallNode
    const moved = index.update({ ...nodes, [east.id]: { ...east, thickness: 0.4 } })
    const floors = new Set(records.map((record) => record.clearPolygon))
    expect(moved.some((record) => !floors.has(record.clearPolygon))).toBe(true)
  })
})

test('a lower cut changes the visible area of an unchanged upper room', async () => {
  const { ZoneNode, computeRoomVolume } = await import('@pascal-app/core')
  const nodes = twoRooms()
  const level = nodes[levelId] as LevelNode
  const lower = LevelNode.parse({
    id: 'level_lower',
    parentId: buildingId,
    level: 0,
    height: 3,
    children: ['zone_lower'],
  })
  const hall = ZoneNode.parse({
    id: 'zone_lower',
    parentId: lower.id,
    name: 'Hall',
    spaceRole: 'room',
    polygon: [
      [-1, -1],
      [2, -1],
      [2, 5],
      [-1, 5],
    ],
    top: { value: 2 },
  })
  const before = {
    ...nodes,
    [lower.id]: lower,
    [levelId]: { ...level, level: 1 },
    [hall.id]: hall,
    [buildingId]: { ...(nodes[buildingId] as BuildingNode), children: [lower.id, level.id] },
  }
  const index = new RoomSelectionIndex(levelId)
  const full = index.update(before)
  const after = { ...before, [hall.id]: { ...hall, top: { value: 5 } } }
  const records = index.update(after)
  expect(records).toHaveLength(2)
  for (const record of records)
    expect(record.area).toBeCloseTo(
      computeRoomVolume(nodes[record.zoneId] as ZoneNode, after)!.floorArea,
    )
  const { viewerSidebarSections } = await import('./viewer-selection')
  const { buildUnitReport, roomCounts, UnitNode } = await import('@pascal-app/core')
  const rows = viewerSidebarSections(levelId, after, {
    _: ({ message }: { message: string }) => message,
  } as never).flatMap((s) => s.rows)
  const unit = UnitNode.parse({ members: records.map((r) => r.zoneId) })
  const measured = records.reduce((total, room) => total + room.area, 0)
  expect(rows.reduce((total, row) => total + row.areaM2, 0)).toBeCloseTo(measured)
  expect(buildUnitReport(unit, after).grossAreaM2).toBeCloseTo(measured)
  expect(roomCounts({ nodes: after, rootNodeIds: [level.id] }).modelledAreaM2).toBeCloseTo(measured)
  expect(index.update(before).map((r) => r.area)).toEqual(full.map((r) => r.area))
})
