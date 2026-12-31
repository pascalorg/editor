import {
  type AnyNode,
  BuildingNode,
  ItemNode,
  LevelNode,
  RoofNode,
  RoofSegmentNode,
  WallNode,
} from '../../schema'
import type { AgentToolCase, SceneGraph } from './cases'
import { twoRooms } from './dressing-scenes'

/**
 * The authoring operations both surfaces gained together (levels, copies in a pattern, room
 * dressing, roof hosts, a node's own fields), one accepted call and one refused call each at least:
 * what the core, MCP, chat and detached-scene runners must agree on.
 */

type Child = AnyNode & { children?: string[] }

function graph(...nodes: AnyNode[]): SceneGraph {
  const byId = Object.fromEntries(nodes.map((node) => [node.id, { ...node }])) as Record<
    string,
    Child
  >
  for (const node of Object.values(byId)) {
    const parent = node.parentId ? byId[node.parentId] : undefined
    if (parent && Array.isArray(parent.children) && !parent.children.includes(node.id as never))
      parent.children = [...parent.children, node.id] as never
  }
  return {
    nodes: byId,
    rootNodeIds: nodes.filter((node) => !node.parentId).map((node) => node.id),
  }
}

const seat = (id: string, x: number, light = false) =>
  ItemNode.parse({
    id,
    name: id,
    parentId: 'level_low',
    position: [x, 0, 2],
    asset: {
      id: `asset_${id}`,
      category: light ? 'lighting' : 'furniture',
      name: id,
      thumbnail: '',
      src: 'https://example.com/x.glb',
      dimensions: [0.5, 0.8, 0.5],
      ...(light
        ? {
            interactive: {
              controls: [],
              effects: [{ kind: 'light', color: '#ffffff', intensityRange: [0, 8], offset: [0, 0, 0] }],
            },
          }
        : {}),
    },
  })

const LINK = { prototypeLevelId: 'level_low', rotationDeg: 0, mirrorAxis: 'none' as const }

/** A storey with one wall and a chair, one over it that shows it when `linked`, and lamps. */
function storeys({ linked = false, lamps = 0 } = {}): SceneGraph {
  return graph(
    BuildingNode.parse({ id: 'building_n' }),
    LevelNode.parse({ id: 'level_low', parentId: 'building_n', level: 0, height: 3 }),
    LevelNode.parse({
      id: 'level_high',
      parentId: 'building_n',
      level: 1,
      height: 3,
      ...(linked ? { instanceOf: LINK } : {}),
    }),
    WallNode.parse({ id: 'wall_n', parentId: 'level_low', start: [0, 0], end: [4, 0], height: 2.5 }),
    seat('item_chair', 2),
    ...Array.from({ length: lamps }, (_, at) => seat(`item_lamp${at}`, 3 + at, true)),
  )
}

/** A 12 × 8 m gable at 45° whose ridge runs along x. */
const gable = (): SceneGraph =>
  graph(
    BuildingNode.parse({ id: 'building_n' }),
    LevelNode.parse({ id: 'level_low', parentId: 'building_n', level: 0, height: 3 }),
    RoofNode.parse({ id: 'roof_n', parentId: 'level_low' }),
    RoofSegmentNode.parse({
      id: 'rseg_n',
      parentId: 'roof_n',
      roofType: 'gable',
      width: 12,
      depth: 8,
      pitch: 45,
      wallHeight: 2,
      wallThickness: 0,
      deckThickness: 0.1,
      shingleThickness: 0.05,
      overhang: 0,
      gableOverhang: 0,
    }),
  )

const rooms = (): SceneGraph => twoRooms()
type Nodes = Readonly<Record<string, AnyNode>>
/** What stands on a level, or on another node, after the call. */
const heldBy = (nodes: Nodes, id: string) =>
  Object.values(nodes).filter((node) => node.parentId === id)
const copied = (result: Record<string, unknown>, nodes: Nodes) =>
  (result.copies as { copyId: string }[]).map(({ copyId }) => nodes[copyId]!)

const LEVEL_CASES: AgentToolCase[] = [
  {
    name: 'a linked floor becomes a storey of its own, with the nodes it showed',
    tool: 'detach_level_instance',
    scene: () => storeys({ linked: true }),
    input: { levelId: 'level_high' },
    expect: {
      result: {
        ok: true,
        levelId: 'level_high',
        detachedFromPrototypeId: 'level_low',
        totalCreated: 2,
      },
      check: (_, nodes) => [
        ...((nodes.level_high as LevelNode).instanceOf ? ['the level is still linked'] : []),
        ...(heldBy(nodes, 'level_high').length === 2 ? [] : ['its wall and chair were not copied']),
      ],
    },
  },
  {
    name: 'a floor that is not linked has nothing to detach',
    tool: 'detach_level_instance',
    scene: () => storeys(),
    input: { levelId: 'level_high' },
    expect: { refusal: 'level_not_linked' },
  },
  {
    name: 'a level goes with everything on it, the next one taking its place in view',
    tool: 'remove_level',
    scene: () => storeys(),
    input: { levelId: 'level_low' },
    expect: {
      result: { ok: true, removedLevelId: 'level_low', newActiveLevelId: 'level_high' },
      absent: ['level_low', 'wall_n', 'item_chair'],
      present: ['level_high'],
    },
  },
  {
    name: 'a level a linked floor shows stays until that floor is detached',
    tool: 'remove_level',
    scene: () => storeys({ linked: true }),
    input: { levelId: 'level_low' },
    expect: { refusal: 'level_has_linked_instances', mentions: ['level_high'] },
  },
  {
    name: 'a level that holds the lamps goes only once that is acknowledged',
    tool: 'remove_level',
    scene: () => storeys({ lamps: 6 }),
    input: { levelId: 'level_low' },
    expect: { refusal: 'light_sources_cut', mentions: ['from 6 lights to 0'] },
  },
  {
    name: 'a level that holds the lamps, acknowledged',
    tool: 'remove_level',
    scene: () => storeys({ lamps: 6 }),
    input: { levelId: 'level_low', acknowledge: ['light_sources_cut'] },
    expect: { result: { ok: true, removedLevelId: 'level_low' }, absent: ['level_low'] },
  },
  {
    name: 'a level takes a floor index, the ones at or over it moving up',
    tool: 'reorder_level',
    scene: () => storeys(),
    input: { levelId: 'level_high', newFloorIndex: 0 },
    expect: {
      result: { ok: true, levelId: 'level_high', newFloorIndex: 0 },
      after: {
        level_high: { id: 'level_high', level: 0 },
        level_low: { id: 'level_low', level: 1 },
      },
    },
  },
  {
    name: 'only a level is reordered',
    tool: 'reorder_level',
    scene: () => storeys(),
    input: { levelId: 'wall_n', newFloorIndex: 0 },
    expect: { refusal: 'not_a_level' },
  },
]

const COPY_CASES: AgentToolCase[] = [
  {
    name: 'a wall mirrored across x = 6',
    tool: 'mirror_nodes',
    scene: () => storeys(),
    input: { ids: ['wall_n'], axis: 'x', axisCoord: 6 },
    expect: {
      result: { ok: true, axis: 'x', axisCoord: 6, totalCreated: 1, skippedIds: [] },
      check: (result, nodes) => {
        const copy = copied(result, nodes)[0] as WallNode
        const xs = [copy.start[0], copy.end[0]].sort((a, b) => a - b)
        return xs[0] === 8 && xs[1] === 12 ? [] : [`the copy runs from ${xs[0]} to ${xs[1]}`]
      },
    },
  },
  {
    name: 'a mirror that names a node the scene lacks',
    tool: 'mirror_nodes',
    scene: () => storeys(),
    input: { ids: ['wall_gone'], axis: 'x' },
    expect: { refusal: 'node_not_found' },
  },
  {
    name: 'a chair repeated round the origin, the step given in radians',
    tool: 'array_nodes',
    scene: () => storeys(),
    input: {
      ids: ['item_chair'],
      pattern: 'polar',
      count: 2,
      angleStepDeg: `${Math.PI / 2} rad`,
    },
    expect: {
      result: { ok: true, pattern: 'polar', count: 2, totalCreated: 2 },
      check: (result, nodes) => {
        // [2, 2] a quarter turn and a half turn round [0, 0].
        const at = copied(result, nodes)
          .map((copy) => (copy as ItemNode).position)
          .map(([x, , z]) => `${Math.round(x)},${Math.round(z)}`)
        return at.includes('2,-2') && at.includes('-2,-2') ? [] : [`copies at ${at.join(' ')}`]
      },
    },
  },
  {
    name: 'a polar array without its angle',
    tool: 'array_nodes',
    scene: () => storeys(),
    input: { ids: ['item_chair'], pattern: 'polar', count: 2 },
    expect: { refusal: 'array_angle_required' },
  },
]

const ROOM_DRESSING_CASES: AgentToolCase[] = [
  {
    name: 'a skirting on one wall, sized in millimetres',
    tool: 'set_wall_trim',
    scene: rooms,
    input: { kind: 'skirting', wallIds: ['wall_w'], faces: 'both', height: '150 mm' },
    expect: {
      result: { ok: true, kind: 'skirting' },
      after: { wall_w: { skirting: { enabled: true, height: 0.15, sides: 'both' } } },
    },
  },
  {
    name: 'a trim that names no wall and no room',
    tool: 'set_wall_trim',
    scene: rooms,
    input: { kind: 'crown' },
    expect: { refusal: 'target_required' },
  },
  {
    name: "a room's walls and a wainscot, the shared wall's other room untouched",
    tool: 'dress_room',
    scene: rooms,
    input: {
      zoneIds: ['zone_salon'],
      wallFinish: 'library:preset-white',
      layers: [{ kind: 'wainscot', finish: 'library:preset-softwhite' }, { kind: 'skirting' }],
    },
    expect: {
      result: { written: true },
      after: { zone_salon: { wallMaterial: 'library:preset-white' } },
      check: (_, nodes) => {
        const other = nodes.wall_e as WallNode
        return other.faceRegions?.length || other.skirting?.enabled ? ['the bath was dressed'] : []
      },
    },
  },
  {
    name: 'a dressing of a wall, not a room',
    tool: 'dress_room',
    scene: rooms,
    input: { zoneIds: ['wall_s'], wallFinish: 'library:preset-white' },
    expect: { refusal: 'target_not_found' },
  },
  {
    name: 'two rooms side by side share the wall between them',
    tool: 'create_rooms',
    scene: () => storeys(),
    input: {
      levelId: 'level_high',
      rooms: [
        { name: 'Study', polygon: [[0, 0], [4, 0], [4, 3], [0, 3]] },
        { name: 'Den', polygon: [[4, 0], [8, 0], [8, 3], [4, 3]] },
      ],
    },
    expect: {
      result: { ok: true, levelId: 'level_high', count: 2 },
      check: (result) => {
        const rooms = result.rooms as { wallIds: string[]; reusedWalls: number }[]
        const shared = rooms[1]!.wallIds.filter((id) => rooms[0]!.wallIds.includes(id))
        return shared.length === 1 ? [] : [`the rooms share ${shared.length} walls`]
      },
    },
  },
  {
    name: 'one room of the batch crossing itself refuses them all',
    tool: 'create_rooms',
    scene: () => storeys(),
    input: {
      levelId: 'level_high',
      rooms: [
        { name: 'Study', polygon: [[0, 0], [4, 0], [4, 3], [0, 3]] },
        { name: 'Bow', polygon: [[10, 0], [14, 3], [14, 0], [10, 3]] },
      ],
    },
    expect: { refusal: 'invalid_polygon' },
  },
]

const HOSTED_CASES: AgentToolCase[] = [
  {
    name: 'a dormer with its window on the slope it names',
    tool: 'add_dormer',
    scene: gable,
    input: { segmentId: 'rseg_n' },
    expect: {
      result: { roofId: 'roof_n', segmentId: 'rseg_n' },
      check: ({ dormerId, windowId }, nodes) =>
        nodes[windowId as string]?.parentId === dormerId ? [] : ['no dormer with its window'],
    },
  },
  {
    name: 'a dormer on a roof the scene lacks',
    tool: 'add_dormer',
    scene: gable,
    input: { segmentId: 'rseg_gone' },
    expect: { refusal: 'invalid_roof_host' },
  },
  {
    name: 'a chimney seated on the covering over its point',
    tool: 'add_roof_element',
    scene: gable,
    input: { kind: 'chimney', id: 'roof_n', point: [2, 2] },
    expect: {
      result: { ok: true, kind: 'chimney' },
      check: ({ id }, nodes) =>
        nodes[id as string]?.parentId === 'rseg_n' ? [] : ['no chimney on the segment'],
    },
  },
  {
    name: 'a chimney beside the roof',
    tool: 'add_roof_element',
    scene: gable,
    input: { kind: 'chimney', id: 'rseg_n', point: [40, 40] },
    expect: { refusal: 'roof_point_outside_segment' },
  },
  {
    name: 'a bookshelf turned a quarter, by its default size',
    tool: 'add_shelf',
    scene: () => storeys(),
    input: { x: 1, z: 1, rotation: 90, level: 'level_low' },
    expect: {
      result: { ok: true },
      check: ({ shelfId }, nodes) => {
        return nodes[shelfId as string]?.parentId === 'level_low'
          ? []
          : ['no shelf on the level named']
      },
    },
  },
  {
    name: 'a shelf on a level the scene lacks',
    tool: 'add_shelf',
    scene: () => storeys(),
    input: { x: 1, z: 1, level: 'level_gone' },
    expect: { refusal: 'level_not_found' },
  },
]

const UPDATE_NODE_CASES: AgentToolCase[] = [
  {
    name: 'a wall renamed, its own id restated',
    tool: 'update_node',
    scene: () => storeys(),
    input: { id: 'wall_n', data: { id: 'wall_n', type: 'wall', name: 'North' } },
    expect: { result: { ok: true }, after: { wall_n: { id: 'wall_n', name: 'North' } } },
  },
  {
    name: 'a chair moved to the storey over it',
    tool: 'update_node',
    scene: () => storeys(),
    input: { id: 'item_chair', data: { parentId: 'level_high' } },
    expect: { result: { ok: true }, after: { item_chair: { parentId: 'level_high' } } },
  },
  ...(
    [
      ['another id', { id: 'wall_other' }, 'identity_change'],
      ['another type', { type: 'fence' }, 'identity_change'],
      ['another list of children', { children: ['item_chair'] }, 'immutable_field'],
      ['a parent that holds no children', { parentId: 'guide_none' }, 'invalid_parent'],
    ] as const
  ).map(
    ([what, data, refusal]): AgentToolCase => ({
      name: `an update giving a wall ${what}`,
      tool: 'update_node',
      scene: () => storeys(),
      input: { id: 'wall_n', data },
      expect: { refusal },
    }),
  ),
  {
    name: 'a level moved under its own wall',
    tool: 'update_node',
    scene: () => storeys(),
    input: { id: 'level_low', data: { parentId: 'wall_n' } },
    expect: { refusal: 'invalid_parent', mentions: ['hierarchy cycle'] },
  },
  {
    name: 'a batched update giving a wall another id changes nothing',
    tool: 'run_batch',
    scene: () => storeys(),
    input: {
      calls: [
        { tool: 'update_node', input: { id: 'wall_n', data: { name: 'North' } } },
        { tool: 'update_node', input: { id: 'wall_n', data: { id: 'wall_other' } } },
      ],
    },
    expect: { refusal: 'batch_call_refused', mentions: ['identity_change'] },
  },
]

export const NEW_OPERATION_CASES: AgentToolCase[] = [
  ...LEVEL_CASES,
  ...COPY_CASES,
  ...ROOM_DRESSING_CASES,
  ...HOSTED_CASES,
  ...UPDATE_NODE_CASES,
]
