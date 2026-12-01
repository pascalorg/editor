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
  test('equal content in new objects, or an unrelated edit, describes no room again', () => {
    const nodes = twoRooms()
    const index = new RoomSelectionIndex(levelId)
    const records = index.update(nodes)
    expect(records).toHaveLength(2)
    // An undo replay hands back equal copies of every node.
    expect(index.update(structuredClone(nodes))).toBe(records)
    const spawn = SpawnNode.parse({ parentId: levelId, position: [2, 0, 2] })
    expect(index.update({ ...nodes, [spawn.id]: spawn })).toBe(records)
  })

  test('an edit to one room describes that room alone', () => {
    const nodes = twoRooms()
    const index = new RoomSelectionIndex(levelId)
    const [first, second] = index.update(nodes)
    const zone = nodes[first!.zoneId] as ZoneNode
    const renamed = index.update({ ...nodes, [zone.id]: { ...zone, name: 'Study' } })
    expect(renamed.find((record) => record.zoneId === first!.zoneId)?.name).toBe('Study')
    expect(renamed.find((record) => record.zoneId === second!.zoneId)).toBe(second!)
  })

  test('a new topology revision keeps the clear floor of rooms it leaves alone', () => {
    const nodes = twoRooms()
    const index = new RoomSelectionIndex(levelId)
    const records = index.update(nodes)
    const revision = index.topology.getLevelTopology(levelId)?.revision
    const far = wall('far', [20, 0], [24, 0])
    const after = index.update({ ...nodes, [far.id]: far })
    expect(index.topology.getLevelTopology(levelId)?.revision).not.toBe(revision)
    expect(after).toHaveLength(2)
    for (const record of records) {
      const next = after.find((candidate) => candidate.zoneId === record.zoneId)!
      expect(next.clearPolygon).toBe(record.clearPolygon)
      expect(next.boundaryWallIds).toBe(record.boundaryWallIds)
      expect(next.context).toBe(index.topology.getLevelTopology(levelId)!.rooms[0]!.context)
    }
  })

  test('moving a wall of one room describes it again with its new floor', () => {
    const nodes = twoRooms()
    const index = new RoomSelectionIndex(levelId)
    const records = index.update(nodes)
    const east = nodes.wall_east as WallNode
    const after = index.update({ ...nodes, [east.id]: { ...east, thickness: 0.4 } })
    const changed = after.filter(
      (record) =>
        record.clearPolygon !==
        records.find((before) => before.zoneId === record.zoneId)?.clearPolygon,
    )
    expect(changed.length).toBeGreaterThan(0)
  })
})
