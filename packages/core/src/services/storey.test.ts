import { describe, expect, test } from 'bun:test'
import { freeze } from '../document/values'
import { registerNodeQueries } from '../runtime/node-queries'
import { editRecord } from '../runtime/record-edits'
import { BuildingNode, DoorNode, LevelNode, SlabNode, WallNode, ZoneNode } from '../schema'
import type { AnyNode, AnyNodeId } from '../schema/types'
import { wallPlaneTopBoundaryRepro as reproFixture } from './__fixtures__/wall-plane-top-boundary-repro'
import { DEFAULT_LEVEL_HEIGHT } from './level-height'
import {
  CEILING_CLAMP_MARGIN,
  getCeilingClampBound,
  getCeilingMinHeight,
  getCoveringSlabUndersideAt,
  getLevelAbove,
  getLevelBelow,
  getLevelElevations,
  getStoredLevelHeight,
  getWallCoveringSlabs,
  getWallPlaneTop,
  isLevelBelowGrade,
  levelPlateUndersideWorldY,
} from './storey'

const buildNodes = (list: AnyNode[]): Record<AnyNodeId, AnyNode> =>
  Object.fromEntries(list.map((node) => [node.id, node])) as Record<AnyNodeId, AnyNode>

const level = (
  id: string,
  ordinal: number,
  opts: {
    baseElevation?: number
    height?: number
    parentId?: string | null
    children?: string[]
  } = {},
): LevelNode =>
  LevelNode.parse({
    id,
    level: ordinal,
    parentId: opts.parentId ?? null,
    children: opts.children ?? [],
    ...(opts.baseElevation === undefined ? {} : { baseElevation: opts.baseElevation }),
    ...(opts.height === undefined ? {} : { height: opts.height }),
  })

const building = (id: string, children: string[]): BuildingNode =>
  BuildingNode.parse({ id, children })

const slabNode = (
  id: string,
  opts: {
    polygon?: Array<[number, number]>
    holes?: Array<Array<[number, number]>>
    elevation?: number
    thickness?: number
    recessed?: boolean
  },
): SlabNode =>
  SlabNode.parse({
    id,
    polygon:
      opts.polygon ??
      ([
        [0, 0],
        [4, 0],
        [4, 4],
        [0, 4],
      ] as Array<[number, number]>),
    holes: opts.holes ?? [],
    ...(opts.elevation === undefined ? {} : { elevation: opts.elevation }),
    ...(opts.thickness === undefined ? {} : { thickness: opts.thickness }),
    ...(opts.recessed === undefined ? {} : { recessed: opts.recessed }),
  })

describe('getStoredLevelHeight', () => {
  test('returns the stored height when present', () => {
    expect(getStoredLevelHeight(level('level_a', 0, { height: 3.25 }))).toBe(3.25)
  })

  test('falls back to the default for unmigrated legacy levels', () => {
    expect(getStoredLevelHeight(level('level_a', 0))).toBe(DEFAULT_LEVEL_HEIGHT)
    expect(getStoredLevelHeight(level('level_a', 0))).toBe(2.5)
  })
})

function immutableSnapshot(list: AnyNode[]): Record<AnyNodeId, AnyNode> {
  const nodes: Record<string, AnyNode> = {}
  for (const node of list) nodes[node.id] = freeze(node)
  const all = Object.values(nodes)
  const query = (where: { type?: string | string[]; parentId?: string }) =>
    all.filter(
      (n) =>
        (!where.type || [where.type].flat().includes(n.type)) &&
        (where.parentId === undefined || n.parentId === where.parentId),
    )
  registerNodeQueries(nodes, query as never, undefined, { immutable: true })
  return nodes as Record<AnyNodeId, AnyNode>
}

describe('getLevelElevations on a preview overlay', () => {
  // A raised ground floor plate carries the storey above it, so the stack depends on the plate.
  const room = ZoneNode.parse({
    id: 'zone_room',
    parentId: 'level_0',
    name: 'Room',
    spaceRole: 'room',
    polygon: [
      [0, 0],
      [6, 0],
      [6, 6],
      [0, 6],
    ],
  })
  const plate = SlabNode.parse({
    id: 'slab_plate',
    parentId: 'level_0',
    plateRole: 'base',
    elevation: 0.6,
    floorHeight: 0.6,
    polygon: room.polygon,
    zoneIds: [room.id],
  })
  const upper = WallNode.parse({ id: 'wall_up', parentId: 'level_1', start: [1, 1], end: [5, 1] })
  const lower = WallNode.parse({
    id: 'wall_low',
    parentId: 'level_0',
    start: [0, 0],
    end: [6, 0],
    children: [],
  })
  const door = DoorNode.parse({ id: 'door_draft', parentId: lower.id, wallId: lower.id })
  const scene = () =>
    immutableSnapshot([
      building('building_a', ['level_0', 'level_1']),
      level('level_0', 0, { height: 3, parentId: 'building_a' }),
      level('level_1', 1, { height: 3, parentId: 'building_a' }),
      room,
      plate,
      lower,
      upper,
    ])
  // The plain copy shares no memo: it is the stack computed from scratch.
  const fresh = (nodes: Record<AnyNodeId, AnyNode>) =>
    getLevelElevations({ ...nodes } as Record<AnyNodeId, AnyNode>)

  test('a draft opening and its host wall children share the source stack', () => {
    const base = scene()
    const overlay = editRecord(base)
    overlay[door.id] = door
    overlay[lower.id] = { ...lower, children: [door.id] } as AnyNode
    expect(getLevelElevations(overlay)).toBe(getLevelElevations(base))
    expect(getLevelElevations(overlay)).toEqual(fresh(overlay))
  })

  test('an edit the stack reads rebuilds it', () => {
    const base = scene()
    const lifted = editRecord(base)
    lifted[plate.id] = { ...plate, elevation: 1.2, floorHeight: 1.2 } as AnyNode
    const moved = editRecord(base)
    moved[upper.id] = { ...upper, start: [20, 20], end: [24, 20] } as AnyNode
    for (const overlay of [lifted, moved]) {
      expect(getLevelElevations(overlay)).not.toBe(getLevelElevations(base))
      expect(getLevelElevations(overlay)).toEqual(fresh(overlay))
    }
    expect(getLevelElevations(lifted).get('level_1')!.baseY).not.toBe(
      getLevelElevations(base).get('level_1')!.baseY,
    )
  })
})

describe('getLevelElevations', () => {
  test('single building matches a hand-computed prefix sum', () => {
    const nodes = buildNodes([
      building('building_a', ['level_0', 'level_1', 'level_2', 'level_3']),
      level('level_0', 0, { height: 3, parentId: 'building_a' }),
      level('level_1', 1, { height: 2.5, parentId: 'building_a' }),
      level('level_2', 2, { height: 2.75, parentId: 'building_a' }),
      level('level_3', 3, { height: 4, parentId: 'building_a' }),
    ])

    const elevations = getLevelElevations(nodes)
    expect(elevations.get('level_0')).toEqual({
      baseY: 0,
      height: 3,
      buildingId: 'building_a',
      ordinal: 0,
    })
    expect(elevations.get('level_1')?.baseY).toBe(3)
    expect(elevations.get('level_2')?.baseY).toBe(5.5)
    expect(elevations.get('level_3')?.baseY).toBe(8.25)
  })

  test('stacks two buildings independently with interleaved, unsorted ordinals', () => {
    const nodes = buildNodes([
      level('level_b1', 1, { height: 2.5, parentId: 'building_b' }),
      level('level_a2', 2, { height: 3, parentId: 'building_a' }),
      building('building_a', ['level_a0', 'level_a1', 'level_a2']),
      level('level_a0', 0, { height: 3.5, parentId: 'building_a' }),
      building('building_b', ['level_b0', 'level_b1']),
      level('level_b0', 0, { height: 4, parentId: 'building_b' }),
      level('level_a1', 1, { height: 3.25, parentId: 'building_a' }),
    ])

    const elevations = getLevelElevations(nodes)
    expect(elevations.get('level_a0')?.baseY).toBe(0)
    expect(elevations.get('level_a1')?.baseY).toBe(3.5)
    expect(elevations.get('level_a2')?.baseY).toBe(6.75)
    expect(elevations.get('level_b0')?.baseY).toBe(0)
    expect(elevations.get('level_b1')?.baseY).toBe(4)
    expect(elevations.get('level_a2')?.buildingId).toBe('building_a')
    expect(elevations.get('level_b1')?.buildingId).toBe('building_b')
  })

  test('applies an offset to its level and every higher level in the same building', () => {
    const nodes = buildNodes([
      building('building_a', ['level_a0', 'level_a1', 'level_a2']),
      building('building_b', ['level_b0', 'level_b1']),
      level('level_a0', 0, { height: 2.5, parentId: 'building_a' }),
      level('level_b0', 0, { height: 3, parentId: 'building_b' }),
      level('level_a1', 1, {
        baseElevation: 1.25,
        height: 3,
        parentId: 'building_a',
      }),
      level('level_b1', 1, { height: 3, parentId: 'building_b' }),
      level('level_a2', 2, { height: 2.8, parentId: 'building_a' }),
    ])

    const elevations = getLevelElevations(nodes)
    expect(elevations.get('level_a0')?.baseY).toBe(0)
    expect(elevations.get('level_b0')?.baseY).toBe(0)
    expect(elevations.get('level_a1')?.baseY).toBe(3.75)
    expect(elevations.get('level_b1')?.baseY).toBe(3)
    expect(elevations.get('level_a2')?.baseY).toBe(6.75)
  })

  test('allows negative offsets', () => {
    const nodes = buildNodes([
      building('building_a', ['level_ground', 'level_first']),
      level('level_ground', 0, {
        baseElevation: -0.75,
        height: 2.5,
        parentId: 'building_a',
      }),
      level('level_first', 1, { height: 3, parentId: 'building_a' }),
    ])

    const elevations = getLevelElevations(nodes)
    expect(elevations.get('level_ground')?.baseY).toBe(-0.75)
    expect(elevations.get('level_first')?.baseY).toBe(1.75)
  })

  test('negative ordinals stack from the lowest level up', () => {
    const nodes = buildNodes([
      building('building_a', ['level_basement', 'level_ground', 'level_upper']),
      level('level_upper', 1, { height: 3, parentId: 'building_a' }),
      level('level_basement', -1, { height: 2.25, parentId: 'building_a' }),
      level('level_ground', 0, { height: 2.5, parentId: 'building_a' }),
    ])

    const elevations = getLevelElevations(nodes)
    expect(elevations.get('level_basement')?.baseY).toBe(0)
    expect(elevations.get('level_ground')?.baseY).toBe(2.25)
    expect(elevations.get('level_upper')?.baseY).toBe(4.75)
  })

  test('duplicate and fractional ordinals stack stably without NaN', () => {
    const nodes = buildNodes([
      building('building_a', ['level_ground', 'level_mezz', 'level_dup_b', 'level_dup_a']),
      level('level_dup_b', 1, { height: 3, parentId: 'building_a' }),
      level('level_dup_a', 1, { height: 2.5, parentId: 'building_a' }),
      level('level_mezz', 0.5, { height: 1.5, parentId: 'building_a' }),
      level('level_ground', 0, { height: 2.5, parentId: 'building_a' }),
    ])

    const elevations = getLevelElevations(nodes)
    expect(elevations.get('level_ground')?.baseY).toBe(0)
    expect(elevations.get('level_mezz')?.baseY).toBe(2.5)
    // Stable sort: equal ordinals keep nodes-record insertion order.
    expect(elevations.get('level_dup_b')?.baseY).toBe(4)
    expect(elevations.get('level_dup_a')?.baseY).toBe(7)
    for (const elevation of elevations.values()) {
      expect(Number.isFinite(elevation.baseY)).toBe(true)
      expect(Number.isFinite(elevation.height)).toBe(true)
    }
  })

  test('levels missing height fall back to 2.5 for both height and stacking', () => {
    const nodes = buildNodes([
      building('building_a', ['level_0', 'level_1', 'level_2']),
      level('level_0', 0, { parentId: 'building_a' }),
      level('level_1', 1, { height: 3, parentId: 'building_a' }),
      level('level_2', 2, { parentId: 'building_a' }),
    ])

    const elevations = getLevelElevations(nodes)
    expect(elevations.get('level_0')?.height).toBe(2.5)
    expect(elevations.get('level_1')?.baseY).toBe(2.5)
    expect(elevations.get('level_2')?.baseY).toBe(5.5)
    expect(elevations.get('level_2')?.height).toBe(2.5)
  })

  test('resolves buildings via parentId, legacy children membership, and non-building parents', () => {
    const nodes = buildNodes([
      // level_direct is not in children; level_site has a non-building parentId.
      building('building_x', ['level_legacy', 'level_site']),
      level('level_direct', 0, { height: 3, parentId: 'building_x' }),
      level('level_legacy', 1, { height: 2.5, parentId: null }),
      level('level_site', 2, { height: 2.75, parentId: 'site_main' }),
    ])

    const elevations = getLevelElevations(nodes)
    expect(elevations.get('level_direct')?.buildingId).toBe('building_x')
    expect(elevations.get('level_legacy')?.buildingId).toBe('building_x')
    expect(elevations.get('level_site')?.buildingId).toBe('building_x')
    expect(elevations.get('level_direct')?.baseY).toBe(0)
    expect(elevations.get('level_legacy')?.baseY).toBe(3)
    expect(elevations.get('level_site')?.baseY).toBe(5.5)
  })

  test('levels with no resolvable building share one legacy stack from 0', () => {
    const nodes = buildNodes([
      level('level_orphan_1', 1, { height: 3 }),
      level('level_orphan_0', 0, { height: 2.75 }),
    ])

    const elevations = getLevelElevations(nodes)
    expect(elevations.get('level_orphan_0')).toEqual({
      baseY: 0,
      height: 2.75,
      buildingId: null,
      ordinal: 0,
    })
    expect(elevations.get('level_orphan_1')?.baseY).toBe(2.75)
  })
})

describe('getLevelAbove', () => {
  test('returns the next-higher ordinal in the same building, skipping ordinal gaps', () => {
    const nodes = buildNodes([
      building('building_a', ['level_0', 'level_2', 'level_5']),
      level('level_0', 0, { parentId: 'building_a' }),
      level('level_5', 5, { parentId: 'building_a' }),
      level('level_2', 2, { parentId: 'building_a' }),
    ])

    expect(getLevelAbove('level_0', nodes)?.id).toBe('level_2')
    expect(getLevelAbove('level_2', nodes)?.id).toBe('level_5')
    expect(getLevelAbove('level_5', nodes)).toBeNull()
  })

  test('never crosses into another building', () => {
    const nodes = buildNodes([
      building('building_a', ['level_a0']),
      building('building_b', ['level_b0', 'level_b1']),
      level('level_a0', 0, { parentId: 'building_a' }),
      level('level_b0', 0, { parentId: 'building_b' }),
      level('level_b1', 1, { parentId: 'building_b' }),
    ])

    expect(getLevelAbove('level_a0', nodes)).toBeNull()
    expect(getLevelAbove('level_b0', nodes)?.id).toBe('level_b1')
  })

  test('orphan levels resolve within the shared legacy stack', () => {
    const nodes = buildNodes([
      level('level_orphan_0', 0, { height: 2.75 }),
      level('level_orphan_1', 1, { height: 3 }),
    ])

    expect(getLevelAbove('level_orphan_0', nodes)?.id).toBe('level_orphan_1')
    expect(getLevelAbove('level_orphan_1', nodes)).toBeNull()
  })

  test('returns null for an unknown level id', () => {
    const nodes = buildNodes([level('level_0', 0)])
    expect(getLevelAbove('level_missing', nodes)).toBeNull()
  })
})

describe('getLevelBelow', () => {
  test('returns the next-lower ordinal in the same building, skipping ordinal gaps', () => {
    const nodes = buildNodes([
      building('building_a', ['level_0', 'level_2', 'level_5']),
      level('level_0', 0, { parentId: 'building_a' }),
      level('level_5', 5, { parentId: 'building_a' }),
      level('level_2', 2, { parentId: 'building_a' }),
    ])

    expect(getLevelBelow('level_5', nodes)?.id).toBe('level_2')
    expect(getLevelBelow('level_2', nodes)?.id).toBe('level_0')
    expect(getLevelBelow('level_0', nodes)).toBeNull()
  })

  test('never crosses into another building', () => {
    const nodes = buildNodes([
      building('building_a', ['level_a0']),
      building('building_b', ['level_b0', 'level_b1']),
      level('level_a0', 0, { parentId: 'building_a' }),
      level('level_b0', 0, { parentId: 'building_b' }),
      level('level_b1', 1, { parentId: 'building_b' }),
    ])

    expect(getLevelBelow('level_a0', nodes)).toBeNull()
    expect(getLevelBelow('level_b1', nodes)?.id).toBe('level_b0')
  })

  test('returns null for an unknown level id', () => {
    const nodes = buildNodes([level('level_0', 0)])
    expect(getLevelBelow('level_missing', nodes)).toBeNull()
  })
})

// Two stacked levels in one building; `slabs` become children of the level
// above the queried one.
const stackedNodes = (slabs: SlabNode[], queriedHeight = 2.5, aboveBaseElevation = 0) =>
  buildNodes([
    building('building_a', ['level_0', 'level_1']),
    level('level_0', 0, { height: queriedHeight, parentId: 'building_a' }),
    level('level_1', 1, {
      baseElevation: aboveBaseElevation,
      height: 2.5,
      parentId: 'building_a',
      children: slabs.map((node) => node.id),
    }),
    ...slabs,
  ])

describe('getCoveringSlabUndersideAt', () => {
  test('expresses a flush deck underside in the queried level local Y', () => {
    // Flush deck occupying [-0.3, 0] above the plane: underside sits at
    // storeyHeight + (0 - 0.3) = 2.2 over the queried level's floor.
    const nodes = stackedNodes([slabNode('slab_deck', { elevation: 0, thickness: 0.3 })])
    expect(getCoveringSlabUndersideAt('level_0', nodes, 2, 2)).toBeCloseTo(2.2)
  })

  test('includes positive and negative offsets in the covering plane', () => {
    const slab = slabNode('slab_deck', { elevation: 0, thickness: 0.3 })

    expect(getCoveringSlabUndersideAt('level_0', stackedNodes([slab], 2.5, 0.4), 2, 2)).toBeCloseTo(
      2.6,
    )
    expect(
      getCoveringSlabUndersideAt('level_0', stackedNodes([slab], 2.5, -0.4), 2, 2),
    ).toBeCloseTo(1.8)
  })

  test('returns null outside the slab polygon', () => {
    const nodes = stackedNodes([slabNode('slab_deck', { elevation: 0, thickness: 0.3 })])
    expect(getCoveringSlabUndersideAt('level_0', nodes, 10, 10)).toBeNull()
  })

  test('a hole in the slab vetoes coverage', () => {
    const nodes = stackedNodes([
      slabNode('slab_deck', {
        elevation: 0,
        thickness: 0.3,
        holes: [
          [
            [1, 1],
            [3, 1],
            [3, 3],
            [1, 3],
          ],
        ],
      }),
    ])
    expect(getCoveringSlabUndersideAt('level_0', nodes, 2, 2)).toBeNull()
    expect(getCoveringSlabUndersideAt('level_0', nodes, 0.5, 0.5)).toBeCloseTo(2.2)
  })

  test('recessed pools never cover', () => {
    const nodes = stackedNodes([
      slabNode('slab_pool', { elevation: -1, thickness: 0.3, recessed: true }),
    ])
    expect(getCoveringSlabUndersideAt('level_0', nodes, 2, 2)).toBeNull()
  })

  test('the lowest underside wins among overlapping covering slabs', () => {
    const nodes = stackedNodes([
      // Default floor slab occupying [0, 0.05]: underside at the plane (2.5).
      slabNode('slab_floor', {}),
      slabNode('slab_deck', { elevation: 0, thickness: 0.3 }),
    ])
    expect(getCoveringSlabUndersideAt('level_0', nodes, 2, 2)).toBeCloseTo(2.2)
  })

  test('returns null when there is no level above', () => {
    const nodes = stackedNodes([slabNode('slab_deck', { elevation: 0, thickness: 0.3 })])
    expect(getCoveringSlabUndersideAt('level_1', nodes, 2, 2)).toBeNull()
  })
})

describe('getWallPlaneTop', () => {
  const wallAt = (
    start: [number, number],
    end: [number, number],
  ): { start: [number, number]; end: [number, number] } => ({ start, end })

  test('no covering slab → the stored level height', () => {
    const nodes = stackedNodes([], 3)
    expect(getWallPlaneTop(wallAt([0.5, 2], [3.5, 2]), 'level_0', nodes)).toBe(3)
  })

  test('a flush thick deck above clamps the plane to its underside', () => {
    const nodes = stackedNodes([slabNode('slab_deck', { elevation: 0, thickness: 0.3 })])
    expect(getWallPlaneTop(wallAt([0.5, 2], [3.5, 2]), 'level_0', nodes)).toBeCloseTo(2.2)
  })

  test('uses offset-aware floor spacing for positive and negative wall clamps', () => {
    const slab = slabNode('slab_deck', { elevation: 0, thickness: 0.3 })
    const wall = wallAt([0.5, 2], [3.5, 2])

    expect(getWallPlaneTop(wall, 'level_0', stackedNodes([slab], 2.5, 0.4))).toBeCloseTo(2.6)
    expect(getWallPlaneTop(wall, 'level_0', stackedNodes([slab], 2.5, -0.4))).toBeCloseTo(1.8)
  })

  test('a slab covering only part of the span clamps via the min of the samples', () => {
    // Deck over x ∈ [3.5, 6]: start (0,2) and chord midpoint (2,2) miss it,
    // only the end sample (4,2) lands inside — the min still clamps.
    const nodes = stackedNodes([
      slabNode('slab_deck', {
        polygon: [
          [3.5, 0],
          [6, 0],
          [6, 4],
          [3.5, 4],
        ],
        elevation: 0,
        thickness: 0.3,
      }),
    ])
    expect(getWallPlaneTop(wallAt([0, 2], [4, 2]), 'level_0', nodes)).toBeCloseTo(2.2)
  })

  test('a recessed slab above is ignored', () => {
    const nodes = stackedNodes([
      slabNode('slab_pool', { elevation: -1, thickness: 0.3, recessed: true }),
    ])
    expect(getWallPlaneTop(wallAt([0.5, 2], [3.5, 2]), 'level_0', nodes)).toBe(2.5)
  })

  test('falls back to the default height when the level does not resolve', () => {
    const nodes = stackedNodes([])
    expect(getWallPlaneTop(wallAt([0.5, 2], [3.5, 2]), 'level_missing', nodes)).toBe(
      DEFAULT_LEVEL_HEIGHT,
    )
  })

  test('repro project: both boundary walls clamp to the covering slab underside', () => {
    // Real scene subset (project_O1z9NLOylyb5kFX4): the level-1 auto slab's
    // polygon derives from the level-0 wall CENTERLINES, so every perimeter
    // wall's samples sit exactly ON the polygon boundary. Wall 2 (min-x edge)
    // clamped while Wall 1 (max-z edge) ran full height — ray-cast
    // pointInPolygon includes min-side boundaries and excludes max-side ones.
    const nodes = reproFixture as unknown as Record<AnyNodeId, AnyNode>
    const levelId = 'level_pomuk0sbwec15mf3'
    const wall1 = nodes['wall_39bnnq29h824ryy0' as AnyNodeId] as WallNode
    const wall2 = nodes['wall_on4rj410n69n3rzf' as AnyNodeId] as WallNode
    // storeyHeight 2.7 + (slab elevation 0.19757… - thickness 0.5)
    const underside = 2.7 + (0.19757210573188194 - 0.5)
    expect(getWallPlaneTop(wall1, levelId, nodes)).toBeCloseTo(underside)
    expect(getWallPlaneTop(wall2, levelId, nodes)).toBeCloseTo(underside)
  })

  test('all four rectangle walls under a same-footprint covering slab clamp', () => {
    // The repro shape distilled: wall centerlines lie exactly on the covering
    // slab's polygon edges. Every orientation must clamp identically.
    const nodes = stackedNodes([slabNode('slab_deck', { elevation: 0, thickness: 0.3 })])
    const walls: Array<[[number, number], [number, number]]> = [
      [
        [0, 0],
        [4, 0],
      ],
      [
        [4, 0],
        [4, 4],
      ],
      [
        [4, 4],
        [0, 4],
      ],
      [
        [0, 4],
        [0, 0],
      ],
    ]
    for (const [start, end] of walls) {
      expect(getWallPlaneTop(wallAt(start, end), 'level_0', nodes)).toBeCloseTo(2.2)
    }
  })

  test('a diagonal wall under the covering slab clamps', () => {
    const nodes = stackedNodes([slabNode('slab_deck', { elevation: 0, thickness: 0.3 })])
    expect(getWallPlaneTop(wallAt([0.5, 0.5], [3.5, 3.5]), 'level_0', nodes)).toBeCloseTo(2.2)
  })

  test('a wall fully outside the covering slab keeps the storey height', () => {
    const nodes = stackedNodes([slabNode('slab_deck', { elevation: 0, thickness: 0.3 })])
    expect(getWallPlaneTop(wallAt([6, 0], [6, 4]), 'level_0', nodes)).toBe(2.5)
  })

  test('a wall partially overlapping the covering slab clamps', () => {
    const nodes = stackedNodes([slabNode('slab_deck', { elevation: 0, thickness: 0.3 })])
    expect(getWallPlaneTop(wallAt([2, 2], [8, 2]), 'level_0', nodes)).toBeCloseTo(2.2)
  })
})

describe('getCeilingClampBound', () => {
  const ceilingPolygon: Array<[number, number]> = [
    [0, 0],
    [4, 0],
    [4, 4],
    [0, 4],
  ]

  test('with no covering slab the bound is the storey plane minus the margin', () => {
    const nodes = stackedNodes([])
    expect(getCeilingClampBound('level_0', nodes, ceilingPolygon)).toBeCloseTo(
      2.5 - CEILING_CLAMP_MARGIN,
    )
  })

  test('a covering deck lowers the bound to its underside minus the margin', () => {
    const nodes = stackedNodes([slabNode('slab_deck', { elevation: 0, thickness: 0.3 })])
    expect(getCeilingClampBound('level_0', nodes, ceilingPolygon)).toBeCloseTo(
      2.2 - CEILING_CLAMP_MARGIN,
    )
  })

  test('uses offset-aware floor spacing for positive and negative ceiling clamps', () => {
    const slab = slabNode('slab_deck', { elevation: 0, thickness: 0.3 })

    expect(
      getCeilingClampBound('level_0', stackedNodes([slab], 2.5, 0.4), ceilingPolygon),
    ).toBeCloseTo(2.6 - CEILING_CLAMP_MARGIN)
    expect(
      getCeilingClampBound('level_0', stackedNodes([slab], 2.5, -0.4), ceilingPolygon),
    ).toBeCloseTo(1.8 - CEILING_CLAMP_MARGIN)
  })

  test('a slab covering only the interior is caught by the centroid sample', () => {
    // Deck hovers over the middle of the ceiling — every vertex sample
    // misses, only the centroid (2, 2) lands inside it.
    const nodes = stackedNodes([
      slabNode('slab_deck', {
        polygon: [
          [1.5, 1.5],
          [2.5, 1.5],
          [2.5, 2.5],
          [1.5, 2.5],
        ],
        elevation: 0,
        thickness: 0.3,
      }),
    ])
    expect(getCeilingClampBound('level_0', nodes, ceilingPolygon)).toBeCloseTo(
      2.2 - CEILING_CLAMP_MARGIN,
    )
  })

  test('returns Infinity for an unresolvable level', () => {
    const nodes = stackedNodes([])
    expect(getCeilingClampBound('level_missing', nodes, ceilingPolygon)).toBe(
      Number.POSITIVE_INFINITY,
    )
  })

  test('vertices on the covering slab boundary clamp identically on every side', () => {
    // Two mirrored strips share an edge with the 4x4 deck: one along its
    // min-z edge, one along its max-z edge. Their interiors and centroids sit
    // outside the deck, so only the shared-edge vertices can register —
    // ray-cast pointInPolygon used to admit the min-side vertices and reject
    // the max-side ones, giving orientation-dependent clamps.
    const nodes = stackedNodes([slabNode('slab_deck', { elevation: 0, thickness: 0.3 })])
    const minSideStrip: Array<[number, number]> = [
      [0, -1],
      [4, -1],
      [4, 0],
      [0, 0],
    ]
    const maxSideStrip: Array<[number, number]> = [
      [0, 4],
      [4, 4],
      [4, 5],
      [0, 5],
    ]
    expect(getCeilingClampBound('level_0', nodes, minSideStrip)).toBeCloseTo(
      2.2 - CEILING_CLAMP_MARGIN,
    )
    expect(getCeilingClampBound('level_0', nodes, maxSideStrip)).toBeCloseTo(
      2.2 - CEILING_CLAMP_MARGIN,
    )
  })
})

describe('getCeilingMinHeight', () => {
  // Ground 3.2 m + upper 3.2 m: the roof level's floor sits 6.4 m above grade.
  const roofStack = () =>
    buildNodes([
      building('building_a', ['level_0', 'level_1', 'level_roof']),
      level('level_0', 0, { height: 3.2, parentId: 'building_a' }),
      level('level_1', 1, { height: 3.2, parentId: 'building_a' }),
      level('level_roof', 2, { height: 2.5, parentId: 'building_a' }),
    ])

  test('a level above grade lets a ceiling hang down to grade', () => {
    const nodes = roofStack()
    expect(getCeilingMinHeight('level_roof', nodes, 0.5)).toBeCloseTo(-6.39)
    expect(getCeilingMinHeight('level_1', nodes, 0)).toBeCloseTo(-3.19)
  })

  test('the ground storey keeps the caller floor unchanged', () => {
    const nodes = roofStack()
    expect(getCeilingMinHeight('level_0', nodes, 0.5)).toBe(0.5)
    expect(getCeilingMinHeight('level_0', nodes, 0)).toBe(0)
  })

  test('an unresolvable level keeps the caller floor', () => {
    expect(getCeilingMinHeight('level_missing', roofStack(), 0.5)).toBe(0.5)
  })
})

describe('isLevelBelowGrade', () => {
  /** A basement and the storey over it, each standing on one slab: the owner's numbers (13 Oct). */
  const stack = (
    basement: { baseElevation: number; height: number },
    slabTop: number,
    position: [number, number, number] = [0, 0, 0],
  ) => {
    const slab = (id: string, parentId: string) =>
      SlabNode.parse({
        id,
        parentId,
        polygon: [
          [0, 0],
          [4, 0],
          [4, 4],
        ],
        elevation: slabTop,
      })
    return buildNodes([
      BuildingNode.parse({ id: 'building_a', children: ['level_b', 'level_g'], position }),
      level('level_b', -1, { ...basement, parentId: 'building_a', children: ['slab_b'] }),
      level('level_g', 0, { height: 3, parentId: 'building_a', children: ['slab_g'] }),
      slab('slab_b', 'level_b'),
      slab('slab_g', 'level_g'),
    ])
  }
  // The villa: Lower Ground at -3.63 m, 3.4 m tall, on a 0.28 m plate: its floor at -3.35 m.
  const villa = stack({ baseElevation: -3.63, height: 3.4 }, 0.28)
  // The Victor: parking at -2.66 m but 2.5 m tall, on 0.05 m slabs: Floor 1 sits at -0.11 m.
  const victor = stack({ baseElevation: -2.66, height: 2.5 }, 0.05)

  test("the villa's Lower Ground is below grade and the storey over it is not", () => {
    expect(isLevelBelowGrade(villa, 'level_b')).toBe(true)
    expect(isLevelBelowGrade(villa, 'level_g')).toBe(false)
  })

  test("the Victor's parking is below grade; its Floor 1, a few centimetres under the lawn, is not", () => {
    expect(isLevelBelowGrade(victor, 'level_b')).toBe(true)
    expect(isLevelBelowGrade(victor, 'level_g')).toBe(false)
  })

  test("the building's own height on the site lifts its floors", () => {
    const raised = stack({ baseElevation: -3.63, height: 3.4 }, 0.28, [0, 3.5, 0])
    expect(isLevelBelowGrade(raised, 'level_b')).toBe(false)
  })

  test('an id that is no level is not below grade', () => {
    expect(isLevelBelowGrade(villa, 'level_missing')).toBe(false)
    expect(isLevelBelowGrade(villa, 'slab_b')).toBe(false)
  })
})

describe('levelPlateUndersideWorldY', () => {
  const house = (
    slabs: Array<{ id: string; elevation?: number; thickness?: number; recessed?: boolean }>,
  ) =>
    buildNodes([
      BuildingNode.parse({ id: 'building_a', children: ['level_b'], position: [0, -2.7, 0] }),
      level('level_b', -1, {
        height: 2.9,
        parentId: 'building_a',
        children: slabs.map((slab) => slab.id),
      }),
      ...slabs.map((slab) => slabNode(slab.id, { ...slab })),
    ])

  test('is the underside of the lowest plate, never above the walls’ base', () => {
    // The default plate: its top is 0.05 over the base and it is 0.05 thick, so the base is the underside.
    expect(levelPlateUndersideWorldY(house([{ id: 'slab_a' }]), 'level_b')).toBeCloseTo(-2.7, 9)
    // A thick plate reaches under the base; a raised one leaves the base the lowest.
    expect(
      levelPlateUndersideWorldY(house([{ id: 'slab_a', thickness: 0.2 }]), 'level_b'),
    ).toBeCloseTo(-2.7 + 0.05 - 0.2, 9)
    expect(
      levelPlateUndersideWorldY(house([{ id: 'slab_a', elevation: 0.28 }]), 'level_b'),
    ).toBeCloseTo(-2.7, 9)
  })

  test('takes the lowest of several plates and skips a recessed one', () => {
    const nodes = house([
      { id: 'slab_a' },
      { id: 'slab_b', elevation: 0, thickness: 0.3 },
      { id: 'slab_c', elevation: -1, thickness: 0.1, recessed: true },
    ])
    expect(levelPlateUndersideWorldY(nodes, 'level_b')).toBeCloseTo(-2.7 - 0.3, 9)
  })

  test('is the walls’ base for a level with no plate, and null for an id that is no level', () => {
    expect(levelPlateUndersideWorldY(house([]), 'level_b')).toBeCloseTo(-2.7, 9)
    expect(levelPlateUndersideWorldY(house([{ id: 'slab_a' }]), 'slab_a')).toBeNull()
    expect(levelPlateUndersideWorldY(house([]), 'level_missing')).toBeNull()
  })
})

test('covering queries inspect local slab polygons independently of storey size', () => {
  for (const count of [100, 6000]) {
    let polygonReads = 0
    const slabs = Array.from({ length: count }, (_, i) => {
      const slab = slabNode(`slab_scale${i}`, {
        polygon: [
          [i * 10, 0],
          [i * 10 + 4, 0],
          [i * 10 + 4, 4],
          [i * 10, 4],
        ],
        elevation: 0,
        thickness: 0.3 + i * 0.0001,
      })
      const polygon = slab.polygon
      Object.defineProperty(slab, 'polygon', {
        get: () => {
          polygonReads++
          return polygon
        },
      })
      return slab
    })
    const nodes = stackedNodes(slabs, 3)
    const wall = { start: [0, 0], end: [4, 0], thickness: 0.2 } as WallNode
    expect(getWallPlaneTop(wall, 'level_0', nodes)).toBeCloseTo(2.7)
    polygonReads = 0
    expect(getWallPlaneTop(wall, 'level_0', nodes)).toBeCloseTo(2.7)
    expect(polygonReads).toBeLessThan(10)
    polygonReads = 0
    expect(getWallCoveringSlabs(wall, 'level_0', nodes).map(({ slab }) => slab.id)).toEqual([
      slabs[0]!.id,
    ])
    expect(polygonReads).toBeLessThan(10)
    const changed = { ...nodes[slabs[0]!.id], thickness: 0.7 } as SlabNode
    nodes[changed.id] = changed
    expect(getWallPlaneTop(wall, 'level_0', nodes)).toBeCloseTo(2.3)
  }
})
