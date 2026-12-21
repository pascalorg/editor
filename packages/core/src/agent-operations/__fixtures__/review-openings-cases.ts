import { BuildingNode, DoorNode, LevelNode, SlabNode, WallNode, WindowNode } from '../../schema'
import type { AgentToolCase, SceneGraph } from './cases'

const levelId = 'level_main'
const wallId = 'wall_rear'
const openingIds = Array.from({ length: 9 }, (_, i) => 'window_' + (i + 1))

function scene(): SceneGraph {
  const windows = openingIds.map((id, i) =>
    WindowNode.parse({
      id,
      mark: 'W' + (i + 1),
      parentId: wallId,
      wallId,
      position: [1 + 2 * i, 1.2, 0],
      width: 1.2,
      height: 0.8,
    }),
  )
  const rear = WallNode.parse({
    id: wallId,
    parentId: levelId,
    children: openingIds,
    start: [0, 0],
    end: [18, 0],
    height: 3,
  })
  const side = WallNode.parse({
    id: 'wall_side',
    parentId: levelId,
    children: ['door_side'],
    start: [0, 0],
    end: [0, 5],
    height: 3,
  })
  const door = DoorNode.parse({
    id: 'door_side',
    parentId: side.id,
    wallId: side.id,
    position: [2, 1, 0],
    width: 0.9,
    height: 2,
    handleHeight: 0.9,
  })
  const level = LevelNode.parse({
    id: levelId,
    parentId: 'building_main',
    children: [wallId, side.id],
  })
  const upper = LevelNode.parse({ id: 'level_upper', parentId: 'building_main', level: 1 })
  const building = BuildingNode.parse({ id: 'building_main', children: [levelId, upper.id] })
  return {
    nodes: Object.fromEntries(
      [building, level, upper, rear, side, door, ...windows].map((n) => [n.id, n]),
    ),
    rootNodeIds: [building.id],
  }
}

const review = { tool: 'review_openings', scene, readOnly: true }
export const REVIEW_OPENINGS_CASES: AgentToolCase[] = [
  {
    ...review,
    name: 'nine windows retain individual sills without changing the scene',
    input: { levelId, openingIds, height: '1600 mm' },
    expect: {
      result: {
        levelId,
        unit: 'm',
        ready: true,
        proposedIds: openingIds,
        affectedWallIds: [wallId],
      },
      check(result) {
        const rows = result.rows as {
          id: string
          wallId: string
          issue: string | null
          before: { height: number }
          after: { sill: number; height: number; head: number }
        }[]
        return rows.length === 9 &&
          rows.every(
            (row, i) =>
              row.id === openingIds[i] &&
              row.wallId === wallId &&
              row.issue === null &&
              row.before.height === 0.8 &&
              row.after.height === 1.6 &&
              Math.abs(row.after.sill - 0.8) < 1e-9 &&
              Math.abs(row.after.head - 2.4) < 1e-9,
          )
          ? []
          : ['Opening identities or heights drifted.']
      },
    },
  },
  {
    ...review,
    name: 'a shared proposal checks moving neighbours against one another',
    input: { levelId, openingIds: openingIds.slice(1, 3), width: 2.3 },
    expect: {
      result: { ready: false, proposedIds: [] },
      contains: {
        rows: [
          { id: 'window_3', issue: 'overlap' },
          { id: 'window_2', issue: 'overlap' },
        ],
      },
    },
  },
  {
    ...review,
    name: 'one over-height row blocks a mixed request',
    input: { levelId, openingIds: ['door_side', 'window_2'], height: 2.4 },
    expect: {
      result: { ready: false, proposedIds: [] },
      contains: {
        rows: [
          { id: 'window_2', issue: 'bounds' },
          { id: 'door_side', issue: null },
        ],
      },
    },
  },
  {
    ...review,
    name: 'a nominal door width accepts inches without changing the rough opening',
    input: { levelId, openingIds: ['door_side'], width: '36 in' },
    expect: {
      result: { ready: true, proposedIds: ['door_side'] },
      check(result) {
        const rows = result.rows as { after: { width: number } }[]
        return Math.abs(rows[0]!.after.width - 0.9144) < 1e-9 ? [] : ['Incorrect nominal width.']
      },
    },
  },
  {
    ...review,
    name: 'a door does not accept a window sill',
    input: { levelId, openingIds: ['door_side'], sill: 0 },
    expect: {
      result: { ready: false },
      contains: { rows: [{ id: 'door_side', issue: 'unsupported' }] },
    },
  },
  {
    ...review,
    name: 'no target from another level may slip in',
    input: { levelId: 'level_upper', openingIds, height: 1.6 },
    expect: { refusal: 'opening_out_of_scope' },
  },
  {
    ...review,
    name: 'a missing target cannot yield partial results',
    input: { levelId, openingIds: ['window_1', 'window_deleted'], height: 1.6 },
    expect: { refusal: 'opening_out_of_scope' },
  },
  {
    ...review,
    name: 'duplicate IDs cannot increase the changed count',
    input: { levelId, openingIds: ['window_1', 'window_1'], height: 1.6 },
    expect: { refusal: 'duplicate_opening' },
  },
  {
    ...review,
    name: 'an empty change is refused',
    input: { levelId, openingIds },
    expect: { refusal: 'opening_dimension_required' },
  },
  {
    ...review,
    name: 'each preview matches a single Data review',
    input: { levelId, openingIds, height: 1.6, sill: 0.4 },
    expect: { refusal: 'multiple_opening_dimensions' },
  },
  {
    ...review,
    name: 'a wall cannot stand in for an opening',
    input: { levelId, openingIds: [wallId], height: 1.6 },
    expect: { refusal: 'not_an_opening' },
  },
  {
    ...review,
    name: 'rows already at target do not block the remaining proposal',
    input: { levelId, openingIds: ['door_side', 'window_2'], height: 2 },
    expect: {
      result: { ready: true, proposedIds: ['window_2'], affectedWallIds: [wallId] },
      contains: { rows: [{ id: 'door_side', issue: 'unchanged' }] },
    },
  },
  {
    ...review,
    name: 'a selection proxy cannot be reviewed as an independent window',
    scene() {
      const graph = scene()
      const window = graph.nodes.window_2 as WindowNode
      window.metadata = { nodeSelectionProxyId: wallId }
      return graph
    },
    input: { levelId, openingIds: ['window_2'], height: 1.6 },
    expect: {
      result: { ready: false, proposedIds: [] },
      contains: { rows: [{ id: 'window_2', issue: 'unsupported' }] },
    },
  },
  {
    ...review,
    name: 'a blocked height cannot silently move the sill down to the lower floor',
    scene() {
      const graph = scene()
      const level = graph.nodes[levelId] as LevelNode
      // These placements use current wall-relative coordinates, not legacy floor offsets.
      level.metadata = { floorOwnershipMigrated: true }
      const upper = graph.nodes.level_upper as LevelNode
      upper.metadata = { floorOwnershipMigrated: true }
      const rear = graph.nodes[wallId] as WallNode
      const window = graph.nodes.window_2 as WindowNode
      const high = SlabNode.parse({
        id: 'slab_house',
        parentId: levelId,
        polygon: [
          [0, -4],
          [9, -4],
          [9, 0],
          [0, 0],
        ],
        elevation: 0.4,
      })
      const low = SlabNode.parse({
        id: 'slab_garage',
        parentId: levelId,
        polygon: [
          [9, -4],
          [18, -4],
          [18, 0],
          [9, 0],
        ],
        elevation: -0.2,
      })
      graph.nodes[high.id] = high
      graph.nodes[low.id] = low
      level.children.push(high.id, low.id)
      rear.supportSlabId = low.id
      window.position = [3, 0.4, 0]
      return graph
    },
    input: { levelId, openingIds: ['window_2'], height: 3.2 },
    expect: {
      result: { ready: false, proposedIds: [] },
      contains: { rows: [{ id: 'window_2', issue: 'bounds', after: null }] },
      check(result) {
        const rows = result.rows as { before: { sill: number } }[]
        return Math.abs(rows[0]!.before.sill - 0.6) < 1e-9 ? [] : ['Expected a raised opening.']
      },
    },
  },
]
