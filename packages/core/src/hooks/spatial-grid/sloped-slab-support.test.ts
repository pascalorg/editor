import { describe, expect, test } from 'bun:test'
import { z } from 'zod'
import { authorScene } from '../../agent-operations/author-scene'
import { authorScenePayload } from '../../agent-tools/author-scene'
import { electedIntentPlate, floorSupport } from '../../lib/floor-placed-intent'
import {
  floorFinishTopAt,
  slabScriptSurface,
  slabSurfaceScriptInputs,
} from '../../lib/floor-script'
import { selectSlabSupportForItem } from '../../lib/item-slab-support'
import { getRenderableSlabPolygon } from '../../lib/slab-polygon'
import { itemFrame } from '../../procedural-items/node-frames'
import { nodeRegistry, registerNode } from '../../registry'
import { coreDefinitions } from '../../registry/core-definitions'
import {
  type AnyNode,
  BuildingNode,
  CabinetModuleNode,
  CabinetNode,
  FenceNode,
  ItemNode,
  LevelNode,
  SiteNode,
  SlabNode,
  StairNode,
  StairSegmentNode,
  WallNode,
  ZoneNode,
} from '../../schema'
import { boxBodies } from '../../spatial/usage-field/boxes'
import { levelFloors } from '../../spatial/usage-field/floors'
import {
  floorUnder,
  floorUnderFootprints,
  type SupportCache,
} from '../../spatial/usage-field/support'
import {
  getSlabSlopePlane,
  intersectRayWithSlabPlane,
  sampleSlabSlopePlane,
} from '../../systems/slab/slab-slope'
import { clampSlabElevationForWalls, computeWallSlabSupport } from '../../systems/slab/slab-support'
import { stairBaseElevation } from '../../systems/stair/stair-base-elevation'
import { resolveStairTotalRise } from '../../systems/stair/stair-rise-query'
import { getFloorPlacedElevation } from './floor-placed-elevation'
import { SpatialGridManager, spatialGridManager } from './spatial-grid-manager'
import { countBulkSlabChanges, markSlabChangeDependents } from './spatial-grid-sync'
import {
  resolveFenceConstructionSupport,
  resolveFenceSupportSlabPatch,
  resolveSupportSlabPatch,
  resolveWallSupportSlabPatch,
} from './support-host-patch'

const RAMP_POLYGON: Array<[number, number]> = [
  [0, 0],
  [4, 0],
  [4, 2],
  [0, 2],
]

function makeRamp(overrides: Partial<SlabNode> = {}) {
  return SlabNode.parse({
    id: 'slab_ramp',
    parentId: 'level_0',
    polygon: RAMP_POLYGON,
    elevation: 0.1,
    thickness: 0.15,
    slope: { direction: 0, pitch: 45 }, // grade = 1.0 → y(x, z) = 0.1 + x
    ...overrides,
  })
}

function makeItem(id: string, x: number, z: number, supportSlabId?: string) {
  return ItemNode.parse({
    id,
    parentId: 'level_0',
    position: [x, 0, z],
    rotation: [0, 0, 0],
    scale: [1, 1, 1],
    ...(supportSlabId ? { supportSlabId } : {}),
    asset: {
      id: 'chair',
      category: 'furniture',
      name: 'Chair',
      thumbnail: '/thumb.png',
      src: '/chair.glb',
      dimensions: [0.5, 0.8, 0.5],
      attachTo: undefined,
    },
  })
}

describe('sloped slab support, raycasting, dirtying, usage-field & authoring', () => {
  test('lifts items, hosts, and candidates to the exact sloped surface height at their XZ position', () => {
    const ramp = makeRamp()
    const mgr = new SpatialGridManager()
    mgr.handleNodeCreated(ramp, 'level_0')

    expect(mgr.getSlabElevationAt('level_0', 0.5, 1)).toBeCloseTo(0.6, 6)
    expect(mgr.getSlabElevationAt('level_0', 2.0, 1)).toBeCloseTo(2.1, 6)
    expect(mgr.getSlabElevationAt('level_0', 3.5, 1)).toBeCloseTo(3.6, 6)

    const lowSupport = mgr.getSlabSupportForItem('level_0', [0.5, 0, 1], [0.5, 0.8, 0.5], [0, 0, 0])
    const highSupport = mgr.getSlabSupportForItem(
      'level_0',
      [3.5, 0, 1],
      [0.5, 0.8, 0.5],
      [0, 0, 0],
    )
    expect(lowSupport.slabId).toBe(ramp.id)
    expect(lowSupport.elevation).toBeCloseTo(0.6, 6)
    expect(highSupport.slabId).toBe(ramp.id)
    expect(highSupport.elevation).toBeCloseTo(3.6, 6)

    expect(
      mgr.getHostSlabElevationForFootprint(
        'level_0',
        ramp.id,
        [2.5, 0, 1],
        [0.5, 0.8, 0.5],
        [0, 0, 0],
      ),
    ).toBeCloseTo(2.6, 6)
    expect(
      mgr.getSupportCandidatesForFootprint('level_0', [1.5, 0, 1], [0.5, 0.8, 0.5], [0, 0, 0]),
    ).toEqual([{ slabId: ramp.id, elevation: expect.closeTo(1.6, 6) }])
  })

  test('getPointedSupportSurface intersects oblique and horizontal rays with the sloped plane', () => {
    const ramp = makeRamp()
    const mgr = new SpatialGridManager()
    mgr.handleNodeCreated(ramp, 'level_0')

    // Straight downward ray at x = 2.5, z = 1 hits y = 2.6
    const down = mgr.getPointedSupportSurface('level_0', [2.5, 6, 1], [0, -1, 0])
    expect(down.slabId).toBe(ramp.id)
    expect(down.elevation).toBeCloseTo(2.6, 6)
    expect(down.point?.[0]).toBeCloseTo(2.5, 6)
    expect(down.point?.[1]).toBeCloseTo(1, 6)

    // Horizontal ray at y = 2.1 heading +X from x = -1 hits the inclined ramp at x = 2.0
    const horiz = mgr.getPointedSupportSurface('level_0', [-1, 2.1, 1], [1, 0, 0])
    expect(horiz.slabId).toBe(ramp.id)
    expect(horiz.elevation).toBeCloseTo(2.1, 6)
    expect(horiz.point?.[0]).toBeCloseTo(2.0, 6)
  })

  test('slope edits mark overlapping dependents dirty and count as bulk slab changes', () => {
    const flat = makeRamp({ slope: undefined })
    const sloped = makeRamp({ slope: { direction: 0, pitch: 12 } })
    const wall = WallNode.parse({
      id: 'wall_on_ramp',
      parentId: 'level_0',
      start: [1, 1],
      end: [3, 1],
      height: 2.5,
    })
    const nodes = {
      level_0: LevelNode.parse({ id: 'level_0', level: 0, children: [sloped.id, wall.id] }),
      [sloped.id]: sloped,
      [wall.id]: wall,
    }
    const prevNodes = { ...nodes, [flat.id]: flat }

    const dirty = new Set<string>()
    markSlabChangeDependents(flat, sloped, nodes, (id) => dirty.add(id), prevNodes)
    expect(dirty.has(wall.id)).toBe(true)
    expect(countBulkSlabChanges(nodes, prevNodes)).toBe(1)
  })

  test('clampSlabElevationForWalls accounts for the high end of a sloped slab', () => {
    const ramp = makeRamp({ slope: { direction: 0, pitch: 15 } }) // span 4 m → rise ~1.072 m
    const wall = WallNode.parse({
      id: 'wall_edge',
      parentId: 'level_0',
      start: [0, 0],
      end: [4, 0],
      height: 2.5,
    })
    const result = clampSlabElevationForWalls(2.0, ramp, [wall], [ramp], 2.5)
    expect(result.clamped).toBe(true)
    expect(result.elevation + 4 * Math.tan((15 * Math.PI) / 180)).toBeLessThanOrEqual(2.5)
  })

  test('usage-field resolves sloped height under items and marks sloped floor regions approximate', () => {
    const ramp = makeRamp()
    const item = makeItem('item_chair', 3, 1, ramp.id)
    const level = LevelNode.parse({
      id: 'level_0',
      parentId: 'building_0',
      level: 0,
      children: [ramp.id, item.id],
    })
    const building = BuildingNode.parse({ id: 'building_0', children: [level.id] })
    const nodes = {
      [building.id]: building,
      [level.id]: level,
      [ramp.id]: ramp,
      [item.id]: item,
    }
    const cache: SupportCache = new Map()
    const y = floorUnder(
      item,
      { position: item.position, dimensions: item.asset.dimensions, rotation: item.rotation },
      nodes,
      level.id,
      cache,
    )
    expect(y).toBeCloseTo(3.1, 6)

    const { floors } = levelFloors(nodes)
    const regions = floors.get(level.id) ?? []
    expect(regions.some((r) => r.nodeId === ramp.id && r.shape === 'approx')).toBe(true)
  })

  test('authorScene persists slope on authored slabs', () => {
    const payload = authorScenePayload.parse({
      levels: [
        {
          name: 'Ground',
          slabs: [
            {
              name: 'Entry Ramp',
              polygon: RAMP_POLYGON,
              top: 0.05,
              thickness: 0.15,
              slope: { direction: 90, pitch: 4.8 },
            },
          ],
        },
      ],
    })
    const building = BuildingNode.parse({ id: 'building_0', parentId: 'site_0', children: [] })
    const site = SiteNode.parse({ id: 'site_0', children: [building.id] })
    const outcome = authorScene(
      { [site.id]: site, [building.id]: building },
      { payload },
      { activeLevelId: null },
    )
    const slabId = outcome.result.ids['slab/0/0']!
    const created = outcome.changes.create?.find((entry) => entry.node.id === slabId)?.node
    expect(created?.type).toBe('slab')
    expect((created as SlabNode).slope).toEqual({ direction: 90, pitch: 4.8 })
  })

  test('grounded sloped slabs keep their authored polygon instead of expanding into adjacent walls', () => {
    const groundedRamp = SlabNode.parse({
      id: 'slab_grounded_ramp',
      parentId: 'level_0',
      polygon: RAMP_POLYGON,
      elevation: 0.05,
      thickness: 0.05,
      slope: { direction: 0, pitch: 10 },
    })
    const adjacentWall = WallNode.parse({
      id: 'wall_edge',
      parentId: 'level_0',
      start: [0, 0],
      end: [0, 2],
      thickness: 0.2,
    })
    const rendered = getRenderableSlabPolygon(groundedRamp, {
      walls: [adjacentWall],
      siblingSlabs: [],
    })
    expect(rendered).toEqual(RAMP_POLYGON)
  })

  test('walls along a sloped slab receive sloped baseSegments and faceDatum matching the ramp plane', () => {
    const ramp = makeRamp({
      elevation: 0.1,
      slope: { direction: 0, pitch: 15 }, // grade = tan(15°) ≈ 0.26795
    })
    const uphillWall = WallNode.parse({
      id: 'wall_uphill',
      parentId: 'level_0',
      start: [0.5, 1],
      end: [3.5, 1],
    })
    const crossWall = WallNode.parse({
      id: 'wall_high_end',
      parentId: 'level_0',
      start: [3.5, 0.2],
      end: [3.5, 1.8],
    })

    const uphillSupport = computeWallSlabSupport(uphillWall, [ramp], [uphillWall])
    expect(uphillSupport.electedSlabId).toBe(ramp.id)
    expect(uphillSupport.baseSegments.length).toBe(1)
    const seg = uphillSupport.baseSegments[0]!
    const grade = Math.tan((15 * Math.PI) / 180)
    expect(seg.elevation).toBeCloseTo(0.1 + 0.5 * grade, 4)
    expect(seg.endElevation).toBeCloseTo(0.1 + 3.5 * grade, 4)
    expect(uphillSupport.baseElevation).toBeCloseTo(0.1 + 0.5 * grade, 4)
    expect(uphillSupport.elevation).toBeCloseTo(0.1 + 3.5 * grade, 4)

    const crossSupport = computeWallSlabSupport(crossWall, [ramp], [crossWall])
    expect(crossSupport.electedSlabId).toBe(ramp.id)
    // Cross-wall thickness is 0.1m (faces at x = 3.45 and 3.55); base takes the lower downhill face
    // so the wall never floats above the ramp, while faceDatum tracks each face independently.
    expect(crossSupport.baseSegments[0]!.elevation).toBeCloseTo(0.1 + 3.45 * grade, 4)
    expect(crossSupport.baseSegments[0]!.endElevation).toBeUndefined()
    expect(crossSupport.faceDatum.a[0]!.elevation).toBeCloseTo(0.1 + 3.45 * grade, 4)
    expect(crossSupport.faceDatum.b[0]!.elevation).toBeCloseTo(0.1 + 3.55 * grade, 4)
  })

  test('steep sloped slab with rise > storeyHeight still clamps when overlapping a plane-bound wall and sibling slab', () => {
    const steepRamp = makeRamp({
      elevation: 0.2,
      slope: { direction: 0, pitch: 45 }, // rise = 4.0m > 2.5m storey height
    })
    const flatFloor = SlabNode.parse({
      id: 'slab_flat_sibling',
      parentId: 'level_0',
      polygon: [
        [-2, -2],
        [6, -2],
        [6, 4],
        [-2, 4],
      ],
      elevation: 0.05,
      thickness: 0.05,
    })
    const wall = WallNode.parse({
      id: 'wall_plane_bound',
      parentId: 'level_0',
      start: [1, 1],
      end: [3, 1],
    })
    const clamped = clampSlabElevationForWalls(0.2, steepRamp, [wall], [flatFloor, steepRamp], 2.5)
    expect(clamped.clamped).toBe(true)
    // Wall spans x = [1, 3], so the ramp reaches elevation + 3.0 along the wall.
    expect(clamped.elevation + 3).toBeLessThanOrEqual(2.5)
  })

  test('stairs on sloped slabs sample point elevation for both base and deck landing rise', () => {
    const ramp = makeRamp({
      elevation: 0.1,
      slope: { direction: 0, pitch: 45 }, // y(x, z) = 0.1 + x
    })
    const deck = SlabNode.parse({
      id: 'slab_upper_deck',
      parentId: 'level_0',
      polygon: [
        [2, 0],
        [6, 0],
        [6, 2],
        [2, 2],
      ],
      elevation: 2.0,
      thickness: 0.1,
      slope: { direction: 0, pitch: 45 }, // y(x, z) = 2.0 + (x - 2)
    })
    const level = LevelNode.parse({
      id: 'level_0',
      children: [ramp.id, deck.id, 'stair_0'],
    })
    const seg = StairSegmentNode.parse({
      id: 'sseg_0',
      parentId: 'stair_0',
      length: 1,
      width: 1,
      stepCount: 5,
    })
    const stair = StairNode.parse({
      id: 'stair_0',
      parentId: level.id,
      position: [2.5, 0, 0.5],
      supportSlabId: ramp.id,
      deckSlabId: deck.id,
      children: [seg.id],
    })
    const nodes = {
      [level.id]: level,
      [ramp.id]: ramp,
      [deck.id]: deck,
      [stair.id]: stair,
      [seg.id]: seg,
    }
    // Base sits at x = 2.5 on ramp (0.1 + 2.5 = 2.6)
    expect(stairBaseElevation(stair, nodes, level.id)).toBeCloseTo(2.6, 4)
    // Landing centroid is at x = 2.5 on deck (2.0 + 0.5 = 2.5) — wait, elevate deck so rise > 0
    const higherDeck = { ...deck, elevation: 5.0 }
    const rise = resolveStairTotalRise(stair, { ...nodes, [deck.id]: higherDeck })
    // Deck at x = 2.5 sits at 5.0 + 0.5 = 5.5; rise = 5.5 - 2.6 = 2.9 (not flat 5.0 - 2.6 = 2.4)
    expect(rise).toBeCloseTo(2.9, 2)
  })

  test('resolveFenceConstructionSupport computes supportOffset against sloped slab surface at fence start', () => {
    const ramp = makeRamp({
      elevation: 0.1,
      slope: { direction: 0, pitch: 45 }, // y(2, 1) = 2.1
    })
    const level = LevelNode.parse({ id: 'level_0', children: [ramp.id] })
    const fence = FenceNode.parse({
      id: 'fence_ramp',
      parentId: level.id,
      start: [2, 1],
      end: [3, 1],
    })
    const nodes = { [level.id]: level, [ramp.id]: ramp }
    spatialGridManager.clearLevel(level.id)
    spatialGridManager.handleNodeCreated(ramp, level.id)
    try {
      const patched = resolveFenceConstructionSupport(fence, level.id, nodes, {
        constructionElevation: 2.1,
        preferredSupportSlabId: ramp.id,
      })
      expect(patched.supportSlabId).toBe(ramp.id)
      expect(patched.supportOffset).toBeUndefined()
    } finally {
      spatialGridManager.clearLevel(level.id)
    }
  })

  test('authorScene allows a steep ramp that overlaps a wall only at its low landing', () => {
    const payload = authorScenePayload.parse({
      levels: [
        {
          name: 'Ground',
          walls: [{ id: 'w1', start: [0, 0], end: [0, 4], height: 2.4, thickness: 0.2 }],
          slabs: [
            {
              name: 'Entry Ramp',
              // Low edge along x = 0 (overlaps w1 at elevation ~0.1m <= 1.2m), rises east to ~2.41m at x = 4
              polygon: RAMP_POLYGON,
              top: 0.1,
              thickness: 0.15,
              slope: { direction: 0, pitch: 30 },
            },
          ],
        },
      ],
    })
    const building = BuildingNode.parse({ id: 'building_0', parentId: 'site_0', children: [] })
    const site = SiteNode.parse({ id: 'site_0', children: [building.id] })
    const outcome = authorScene(
      { [site.id]: site, [building.id]: building },
      { payload },
      { activeLevelId: null },
    )
    expect(outcome.result.defects.some((d) => d.code === 'slab_over_wall')).toBe(false)
    expect(outcome.result.slabs).toBe(1)
  })

  test('authorScene flags slab_over_wall when a sloped slab high end exceeds half the wall height', () => {
    const payload = authorScenePayload.parse({
      levels: [
        {
          name: 'Ground',
          walls: [{ id: 'w1', start: [0, 1], end: [4, 1], height: 2.4, thickness: 0.15 }],
          slabs: [
            {
              name: 'Steep Ramp',
              polygon: RAMP_POLYGON,
              top: 0.1,
              thickness: 0.15,
              slope: { direction: 0, pitch: 30 }, // rise ≈ 2.31m → maxTop ≈ 2.41m > 1.2m
            },
          ],
        },
      ],
    })
    const building = BuildingNode.parse({ id: 'building_0', parentId: 'site_0', children: [] })
    const site = SiteNode.parse({ id: 'site_0', children: [building.id] })
    const outcome = authorScene(
      { [site.id]: site, [building.id]: building },
      { payload },
      { activeLevelId: null },
    )
    expect(outcome.result.defects.some((d) => d.code === 'slab_over_wall')).toBe(true)
  })

  test('pointer cap keeps a sloped host slab when cursor grabs downhill within the item footprint', () => {
    const ramp = makeRamp({
      elevation: 0.1,
      slope: { direction: 0, pitch: 20 }, // grade ≈ 0.364
    })
    const mgr = new SpatialGridManager()
    mgr.handleNodeCreated(ramp, 'level_0')
    const grade = Math.tan((20 * Math.PI) / 180)
    // Item 1.2m wide centered at x = 2.0 (origin elevation = 0.1 + 2.0*grade ≈ 0.828)
    // Downhill footprint corner sits at x = 1.4 (elevation ≈ 0.610).
    // Cursor hit slightly downhill at x = 1.6 gives maxElevation = 0.1 + 1.6*grade ≈ 0.682.
    const cursorCap = 0.1 + 1.6 * grade
    const support = mgr.getSlabSupportForItem(
      'level_0',
      [2.0, 0, 1.0],
      [1.2, 0.8, 0.8],
      [0, 0, 0],
      cursorCap,
    )
    expect(support.slabId).toBe(ramp.id)
    expect(support.elevation).toBeCloseTo(0.1 + 2.0 * grade, 4)

    // Meanwhile, aiming at the ground floor (maxElevation = 0.05) below a raised ramp still rejects the ramp
    const raisedRamp = makeRamp({
      id: 'slab_overhead_ramp',
      elevation: 2.0,
      slope: { direction: 0, pitch: 15 },
    })
    const mgr2 = new SpatialGridManager()
    mgr2.handleNodeCreated(raisedRamp, 'level_0')
    const belowCap = mgr2.getSlabSupportForItem(
      'level_0',
      [2.0, 0, 1.0],
      [1.2, 0.8, 0.8],
      [0, 0, 0],
      0.05,
    )
    expect(belowCap.slabId).toBeNull()
  })

  test('wall clamp subtracts only the rise along overlapping plane-bound walls, not full-ramp rise', () => {
    // 10m ramp rising 15° (full rise ≈ 2.68m > storeyHeight 2.5m)
    const longRamp = SlabNode.parse({
      id: 'slab_long_ramp',
      parentId: 'level_0',
      polygon: [
        [0, 0],
        [10, 0],
        [10, 2],
        [0, 2],
      ],
      elevation: 0.2,
      thickness: 0.1,
      slope: { direction: 0, pitch: 15 },
    })
    // Plane-bound wall ONLY along the low edge (x = 0)
    const lowEndWall = WallNode.parse({
      id: 'wall_low_end',
      parentId: 'level_0',
      start: [0, 0.2],
      end: [0, 1.8],
      thickness: 0.1,
    })
    const clamped = clampSlabElevationForWalls(0.5, longRamp, [lowEndWall], [longRamp], 2.5)
    // At x = 0, wall sees nearly 0 rise, so elevation 0.5 is well below 2.5 - MIN_WALL_HEIGHT and stays unclamped.
    expect(clamped.clamped).toBe(false)
    expect(clamped.elevation).toBeCloseTo(0.5, 4)
  })

  test('clampSlabElevationForWalls clamps a ramp-carried segment even when a flat floor wins wall election', () => {
    const flatFloor = SlabNode.parse({
      id: 'slab_flat_winner',
      parentId: 'level_0',
      polygon: [
        [0, -1],
        [7, -1],
        [7, 1],
        [0, 1],
      ],
      elevation: 0.1,
      thickness: 0.15,
    })
    const ramp = SlabNode.parse({
      id: 'slab_ramp_tail',
      parentId: 'level_0',
      polygon: [
        [7, -1],
        [10, -1],
        [10, 1],
        [7, 1],
      ],
      elevation: 1.5,
      thickness: 0.15,
      slope: { direction: 0, pitch: 26.565 }, // rise = 1.5m over 3m -> high end 3.0m > storey 2.5m
    })
    const wall = WallNode.parse({
      id: 'wall_shared',
      parentId: 'level_0',
      start: [0, 0],
      end: [10, 0],
      thickness: 0.2,
    })
    const clamped = clampSlabElevationForWalls(1.5, ramp, [wall], [flatFloor, ramp], 2.5)
    expect(clamped.clamped).toBe(true)
    expect(clamped.elevation).toBeLessThanOrEqual(0.85)
  })

  test('sloped election pools equal-height flat slabs so two 30% flats still beat a 40% higher flat', () => {
    const flatA = SlabNode.parse({
      id: 'slab_flat_a',
      parentId: 'level_0',
      polygon: [
        [0, -1],
        [3, -1],
        [3, 1],
        [0, 1],
      ],
      elevation: 0.5,
      thickness: 0.15,
    })
    const flatB = SlabNode.parse({
      id: 'slab_flat_b',
      parentId: 'level_0',
      polygon: [
        [3, -1],
        [6, -1],
        [6, 1],
        [3, 1],
      ],
      elevation: 0.5,
      thickness: 0.15,
    })
    const higherFlat = SlabNode.parse({
      id: 'slab_flat_high',
      parentId: 'level_0',
      polygon: [
        [6, -1],
        [10, -1],
        [10, 1],
        [6, 1],
      ],
      elevation: 0.8,
      thickness: 0.15,
    })
    const lowRampUnder = SlabNode.parse({
      id: 'slab_low_ramp',
      parentId: 'level_0',
      polygon: [
        [0, -1],
        [4, -1],
        [4, 1],
        [0, 1],
      ],
      elevation: 0.05,
      thickness: 0.1,
      slope: { direction: 0, pitch: 5 },
    })
    const wall = WallNode.parse({
      id: 'wall_pooled',
      parentId: 'level_0',
      start: [0, 0],
      end: [10, 0],
      thickness: 0.2,
    })
    const withoutRamp = computeWallSlabSupport(wall, [flatA, flatB, higherFlat], [wall])
    const withRamp = computeWallSlabSupport(wall, [flatA, flatB, higherFlat, lowRampUnder], [wall])
    expect(withoutRamp.elevation).toBeCloseTo(0.5, 4)
    expect(withRamp.elevation).toBeCloseTo(0.5, 4)
  })

  test('pointer cap excludes overhanging downhill corners over a hole in a sloped ramp', () => {
    const ramp = makeRamp({
      elevation: 0.5,
      slope: { direction: 0, pitch: 30 },
    })
    const holedRamp = SlabNode.parse({
      ...ramp,
      id: 'slab_holed_ramp',
      holes: [
        [
          [0, 0],
          [0.5, 0],
          [0.5, 2],
          [0, 2],
        ],
      ],
    })
    const mgr = new SpatialGridManager()
    mgr.handleNodeCreated(holedRamp, 'level_0')
    // Solid contact starts at x=0.5 (elev ~0.789m); cap at 0.65m must reject the ramp despite downhill corner over hole at x=0.1
    const support = mgr.getSlabSupportForItem(
      'level_0',
      [0.7, 0, 1.0],
      [1.2, 0.8, 0.8],
      [0, 0, 0],
      0.65,
    )
    expect(support.slabId).toBeNull()
  })

  test('editing a sloped deck polygon invalidates deck-attached stairs via markSlabChangeDependents', () => {
    const deckBefore = makeRamp({ elevation: 0.2, slope: { direction: 0, pitch: 15 } })
    const deckAfter = SlabNode.parse({
      ...deckBefore,
      polygon: [
        [-1, 0],
        [4, 0],
        [4, 2],
        [-1, 2],
      ],
    })
    const stair = StairNode.parse({
      id: 'stair_deck_ref',
      parentId: 'level_0',
      position: [6, 0, 1],
      rotation: 0,
      deckSlabId: deckBefore.id,
      children: [],
    })
    const level = LevelNode.parse({
      id: 'level_0',
      children: [deckAfter.id, stair.id],
    })
    const nodes = { [level.id]: level, [deckAfter.id]: deckAfter, [stair.id]: stair } as Record<
      string,
      AnyNode
    >
    const dirty: string[] = []
    markSlabChangeDependents(deckBefore, deckAfter, nodes, (id) => dirty.push(id))
    expect(dirty).toContain(stair.id)
  })

  test('selectSlabSupportForItem respects ground pin and platform-over-base precedence', () => {
    const base = SlabNode.parse({
      id: 'slab_base',
      parentId: 'level_0',
      plateRole: 'base',
      polygon: [
        [0, 0],
        [4, 0],
        [4, 4],
        [0, 4],
      ],
      elevation: 0.1,
      thickness: 0.1,
    })
    const platform = SlabNode.parse({
      id: 'slab_platform',
      parentId: 'level_0',
      plateRole: 'platform',
      polygon: [
        [0, 0],
        [4, 0],
        [4, 4],
        [0, 4],
      ],
      elevation: 0.4,
      thickness: 0.1,
    })
    const fp = {
      position: [2, 0, 2] as [number, number, number],
      dimensions: [0.6, 0.8, 0.6] as [number, number, number],
      rotation: [0, 0, 0] as [number, number, number],
    }
    const groundPick = selectSlabSupportForItem([base, platform], fp, (slab) => slab.polygon, {
      preferredSlabId: 'ground',
    })
    expect(groundPick).toBeUndefined()

    const platformPick = selectSlabSupportForItem([base, platform], fp, (slab) => slab.polygon, {
      preferredSlabId: base.id,
    })
    expect(platformPick?.id).toBe(platform.id)
  })

  test('overhead sloped slab whose underside sits above fixed wallTop along the wall is excluded as a ceiling slab', () => {
    // Cap overhangs wall start by 0.04m (within wall-cap slack): global low end is 2.58 - 0.10 = 2.48 < 2.5,
    // but along the wall [0.04, 4.0] the underside is >= 2.62 - 0.10 = 2.52 >= 2.5.
    const overheadRamp = SlabNode.parse({
      id: 'slab_overhead_ramp',
      parentId: 'level_0',
      polygon: [
        [0, -0.1],
        [4, -0.1],
        [4, 0.1],
        [0, 0.1],
      ],
      elevation: 2.58,
      thickness: 0.1,
      slope: { direction: 0, pitch: 45 },
    })
    const wall = WallNode.parse({
      id: 'wall_under_high_end',
      parentId: 'level_0',
      start: [0.04, 0],
      end: [4, 0],
      height: 2.5,
      thickness: 0.2,
    })
    const support = computeWallSlabSupport(wall, [overheadRamp], [wall])
    expect(support.electedSlabId).toBeNull()
    expect(support.elevation).toBe(0)
  })

  test('multi-footprint cabinet run pinned to a sloped slab uses highest footprint in both floorPlaced and itemFrame', () => {
    const restoreRegistry = nodeRegistry._snapshot()
    const level = LevelNode.parse({ id: 'level_0', level: 0, children: [] })
    const ramp = makeRamp({
      id: 'slab_ramp',
      elevation: 0.1,
      slope: { direction: 0, pitch: 45 }, // y(x, z) = 0.1 + x
    })
    const overheadDeck = SlabNode.parse({
      id: 'slab_deck',
      parentId: level.id,
      polygon: RAMP_POLYGON,
      elevation: 4.2,
      thickness: 0.15,
    })
    // Downhill module is listed FIRST so any early-return on footprints[0] yields 0.9 instead of 3.3.
    const downhillMod = CabinetModuleNode.parse({
      id: 'cabinet-module_downhill',
      parentId: 'cabinet_run',
      position: [-1.2, 0, 0],
      width: 0.6,
      depth: 0.6,
    })
    const uphillMod = CabinetModuleNode.parse({
      id: 'cabinet-module_uphill',
      parentId: 'cabinet_run',
      position: [1.2, 0, 0],
      width: 0.6,
      depth: 0.6,
    })
    const pinnedRun = CabinetNode.parse({
      id: 'cabinet_run',
      parentId: level.id,
      position: [2.0, 0, 1.0],
      supportSlabId: ramp.id,
      children: [downhillMod.id, uphillMod.id],
    })
    const unpinnedRun = { ...pinnedRun, supportSlabId: undefined }

    nodeRegistry._reset()
    registerNode({
      kind: 'cabinet',
      schemaVersion: 1,
      schema: z.object({ type: z.literal('cabinet') }) as never,
      category: 'furniture',
      defaults: () => ({}) as never,
      capabilities: { floorPlaced: coreDefinitions.cabinet!.floorPlaced },
    })
    spatialGridManager.clearLevel(level.id)
    try {
      // Single sloped slab: multi-footprint height samples do not count as stacked-slab ambiguity.
      spatialGridManager.handleNodeCreated(ramp, level.id)
      const rampOnlyNodes: Record<string, AnyNode> = {
        [level.id]: level,
        [ramp.id]: ramp,
        [unpinnedRun.id]: unpinnedRun,
        [downhillMod.id]: downhillMod,
        [uphillMod.id]: uphillMod,
      }
      expect(resolveSupportSlabPatch(unpinnedRun, rampOnlyNodes)).toEqual({
        supportSlabId: undefined,
      })

      // Add overhead deck: pinned run stays on ramp (ignoring 4.2m deck) and sits at uphill 3.3m (not 0.9m).
      spatialGridManager.handleNodeCreated(overheadDeck, level.id)
      const stackedNodes: Record<string, AnyNode> = {
        [level.id]: level,
        [ramp.id]: ramp,
        [overheadDeck.id]: overheadDeck,
        [pinnedRun.id]: pinnedRun,
        [downhillMod.id]: downhillMod,
        [uphillMod.id]: uphillMod,
      }
      expect(resolveSupportSlabPatch(unpinnedRun, stackedNodes, { maxElevation: 3.4 })).toEqual({
        supportSlabId: ramp.id,
      })

      expect(
        getFloorPlacedElevation({
          node: pinnedRun,
          nodes: stackedNodes,
          position: pinnedRun.position,
          rotation: pinnedRun.rotation,
        }),
      ).toBeCloseTo(3.3, 6)

      const frame = itemFrame(pinnedRun, {
        nodes: stackedNodes,
        parent: level,
      })
      expect(frame.position[1]).toBeCloseTo(3.3, 6)
    } finally {
      spatialGridManager.clearLevel(level.id)
      restoreRegistry()
    }
  })

  test('multi-footprint run pinned to a base plate uses the highest covering platform across footprints', () => {
    const restoreRegistry = nodeRegistry._snapshot()
    const level = LevelNode.parse({ id: 'level_0', level: 0, children: [] })
    const basePlate = SlabNode.parse({
      id: 'slab_base',
      parentId: level.id,
      plateRole: 'base',
      polygon: RAMP_POLYGON,
      elevation: 0.05,
      thickness: 0.15,
    })
    const lowPlatform = SlabNode.parse({
      id: 'slab_platform_low',
      parentId: level.id,
      plateRole: 'platform',
      polygon: [
        [0, 0],
        [2, 0],
        [2, 2],
        [0, 2],
      ],
      elevation: 0.25,
      thickness: 0.1,
    })
    const highPlatform = SlabNode.parse({
      id: 'slab_platform_high',
      parentId: level.id,
      plateRole: 'platform',
      polygon: [
        [2, 0],
        [4, 0],
        [4, 2],
        [2, 2],
      ],
      elevation: 0.55,
      thickness: 0.1,
    })
    const modA = CabinetModuleNode.parse({
      id: 'cabinet-module_a',
      parentId: 'cabinet_base_run',
      position: [-1.0, 0, 0],
      width: 0.6,
      depth: 0.6,
    })
    const modB = CabinetModuleNode.parse({
      id: 'cabinet-module_b',
      parentId: 'cabinet_base_run',
      position: [1.0, 0, 0],
      width: 0.6,
      depth: 0.6,
    })
    const run = CabinetNode.parse({
      id: 'cabinet_base_run',
      parentId: level.id,
      position: [2.0, 0, 1.0],
      supportSlabId: basePlate.id,
      children: [modA.id, modB.id],
    })

    nodeRegistry._reset()
    registerNode({
      kind: 'cabinet',
      schemaVersion: 1,
      schema: z.object({ type: z.literal('cabinet') }) as never,
      category: 'furniture',
      defaults: () => ({}) as never,
      capabilities: { floorPlaced: coreDefinitions.cabinet!.floorPlaced },
    })
    spatialGridManager.clearLevel(level.id)
    try {
      spatialGridManager.handleNodeCreated(basePlate, level.id)
      spatialGridManager.handleNodeCreated(lowPlatform, level.id)
      spatialGridManager.handleNodeCreated(highPlatform, level.id)
      const nodes: Record<string, AnyNode> = {
        [level.id]: level,
        [basePlate.id]: basePlate,
        [lowPlatform.id]: lowPlatform,
        [highPlatform.id]: highPlatform,
        [run.id]: run,
        [modA.id]: modA,
        [modB.id]: modB,
      }

      expect(
        getFloorPlacedElevation({
          node: run,
          nodes,
          position: run.position,
          rotation: run.rotation,
        }),
      ).toBeCloseTo(0.55, 6)
      expect(itemFrame(run, { nodes, parent: level }).position[1]).toBeCloseTo(0.55, 6)
    } finally {
      spatialGridManager.clearLevel(level.id)
      restoreRegistry()
    }
  })

  test('sampleSlabSlopePlane falls back to minTop on non-finite sample coordinates', () => {
    const plane = getSlabSlopePlane(
      makeRamp({ elevation: 0.15, slope: { direction: 0, pitch: 20 } }),
    )
    expect(sampleSlabSlopePlane(plane, Number.NaN, 1)).toBeCloseTo(0.15, 6)
    expect(sampleSlabSlopePlane(plane, 1, Number.POSITIVE_INFINITY)).toBeCloseTo(0.15, 6)
  })

  test('resolveFaceDatum piecewise-clamps sloped endElevation against raised room floor without dropping slope', () => {
    const level = LevelNode.parse({
      id: 'level_room_ramp',
      level: 0,
      children: ['zone_raised', 'slab_ramp_outside', 'wall_r0', 'wall_r1', 'wall_r2', 'wall_r3'],
    })
    const w0 = WallNode.parse({
      id: 'wall_r0',
      parentId: level.id,
      start: [0, 0],
      end: [4, 0],
      thickness: 0.2,
    })
    const w1 = WallNode.parse({
      id: 'wall_r1',
      parentId: level.id,
      start: [4, 0],
      end: [4, 4],
      thickness: 0.2,
    })
    const w2 = WallNode.parse({
      id: 'wall_r2',
      parentId: level.id,
      start: [4, 4],
      end: [0, 4],
      thickness: 0.2,
    })
    const w3 = WallNode.parse({
      id: 'wall_r3',
      parentId: level.id,
      start: [0, 4],
      end: [0, 0],
      thickness: 0.2,
    })
    const raisedRoom = ZoneNode.parse({
      id: 'zone_raised',
      parentId: level.id,
      name: 'Raised Room',
      spaceRole: 'room',
      polygon: [
        [0, 0],
        [4, 0],
        [4, 4],
        [0, 4],
      ],
      floor: { elevation: 0.6 },
    })
    // Sloped ramp along w0 running downhill from 0.8m at x=0 down to 0.0m at x=4 (direction=180°, span=4m, grade=0.2)
    const downhillRamp = SlabNode.parse({
      id: 'slab_ramp_outside',
      parentId: level.id,
      polygon: [
        [0, -1],
        [4, -1],
        [4, 1],
        [0, 1],
      ],
      elevation: 0,
      thickness: 0.15,
      slope: { direction: 180, pitch: (Math.atan(0.2) * 180) / Math.PI },
    })
    const walls = [w0, w1, w2, w3]
    const nodes: Record<string, AnyNode> = Object.fromEntries(
      [level, raisedRoom, downhillRamp, ...walls].map((n) => [n.id, n]),
    )

    const support = computeWallSlabSupport(
      w0,
      [downhillRamp],
      walls,
      undefined,
      undefined,
      0,
      nodes,
    )
    // Room face sits on the +Z side of w0 (start=[0,0]->end=[4,0], left/normal=[0,1] or [0,-1]):
    // whichever face touches the room at 0.6m must clamp at 0.6m where ramp > 0.6m (x in [0,1])
    // and slope down from 0.6m to 0.0m over x in [1,4] instead of staying flat at 0.6m!
    const allSegments = [...support.faceDatum.a, ...support.faceDatum.b]
    const minEndpoint = Math.min(
      ...allSegments.flatMap((seg) =>
        seg.endElevation !== undefined ? [seg.elevation, seg.endElevation] : [seg.elevation],
      ),
    )
    expect(minEndpoint).toBeCloseTo(0, 4)
    expect(allSegments.some((seg) => seg.endElevation !== undefined)).toBe(true)
  })

  test('reshaping a flat manual deck into or out of a lifted base plate dirties deck-attached stairs', () => {
    const level = LevelNode.parse({ id: 'level_deck_poly', level: 0, children: [] })
    const basePlate = SlabNode.parse({
      id: 'slab_base_deck_poly',
      parentId: level.id,
      plateRole: 'base',
      floorHeight: 0.3,
      referenceFloorElevation: 0.05,
      polygon: [
        [0, 0],
        [2, 0],
        [2, 2],
        [0, 2],
      ],
      elevation: 0.3,
      thickness: 0.15,
    })
    const deckBefore = SlabNode.parse({
      id: 'slab_flat_deck',
      parentId: level.id,
      polygon: [
        [0, 0],
        [2, 0],
        [2, 2],
        [0, 2],
      ],
      elevation: 1.2,
      thickness: 0.15,
    })
    const deckAfter = {
      ...deckBefore,
      polygon: [
        [0, 0],
        [3, 0],
        [3, 2],
        [0, 2],
      ] as [number, number][],
    }
    const seg = StairSegmentNode.parse({
      id: 'sseg_flat_deck',
      parentId: 'stair_flat_deck',
      segmentType: 'stair',
      width: 1,
      length: 2.4,
      height: 1.2,
      stepCount: 6,
    })
    const stair = StairNode.parse({
      id: 'stair_flat_deck',
      parentId: level.id,
      position: [6, 0, 1],
      deckSlabId: deckBefore.id,
      children: [seg.id],
    })
    level.children = [basePlate.id, deckAfter.id, stair.id]
    const prevNodes: Record<string, AnyNode> = {
      [level.id]: level,
      [basePlate.id]: basePlate,
      [deckBefore.id]: deckBefore,
      [stair.id]: stair,
      [seg.id]: seg,
    }
    const nextNodes: Record<string, AnyNode> = {
      ...prevNodes,
      [deckAfter.id]: deckAfter,
    }
    const dirty: string[] = []
    markSlabChangeDependents(deckBefore, deckAfter, nextNodes, (id) => dirty.push(id), prevNodes)
    expect(dirty).toContain(stair.id)
  })

  test('multi-footprint cabinet run grabbed downhill under a pointer cap rides at uphill ramp height without drop jump', () => {
    const restoreRegistry = nodeRegistry._snapshot()
    const level = LevelNode.parse({ id: 'level_0', level: 0, children: [] })
    const ramp = makeRamp({
      id: 'slab_ramp_drag',
      elevation: 0.1,
      slope: { direction: 0, pitch: 45 }, // y(x, z) = 0.1 + x
    })
    const overheadDeck = SlabNode.parse({
      id: 'slab_deck_drag',
      parentId: level.id,
      polygon: RAMP_POLYGON,
      elevation: 4.5,
      thickness: 0.15,
    })
    const downhillMod = CabinetModuleNode.parse({
      id: 'cabinet-module_drag_lo',
      parentId: 'cabinet_drag_run',
      position: [-1.2, 0, 0], // x = 0.8 -> ramp y = 0.9
      width: 0.6,
      depth: 0.6,
    })
    const uphillMod = CabinetModuleNode.parse({
      id: 'cabinet-module_drag_hi',
      parentId: 'cabinet_drag_run',
      position: [1.2, 0, 0], // x = 3.2 -> ramp y = 3.3
      width: 0.6,
      depth: 0.6,
    })
    const run = CabinetNode.parse({
      id: 'cabinet_drag_run',
      parentId: level.id,
      position: [2.0, 0, 1.0],
      children: [downhillMod.id, uphillMod.id],
    })

    nodeRegistry._reset()
    registerNode({
      kind: 'cabinet',
      schemaVersion: 1,
      schema: z.object({ type: z.literal('cabinet') }) as never,
      category: 'furniture',
      defaults: () => ({}) as never,
      capabilities: { floorPlaced: coreDefinitions.cabinet!.floorPlaced },
    })
    spatialGridManager.clearLevel(level.id)
    try {
      spatialGridManager.handleNodeCreated(ramp, level.id)
      spatialGridManager.handleNodeCreated(overheadDeck, level.id)
      const nodes: Record<string, AnyNode> = {
        [level.id]: level,
        [ramp.id]: ramp,
        [overheadDeck.id]: overheadDeck,
        [run.id]: run,
        [downhillMod.id]: downhillMod,
        [uphillMod.id]: uphillMod,
      }

      // Cursor grabs downhill module at y = 0.95 (above downhill contact ~0.6, below uphill 3.3 and below 4.5m deck).
      const dragPreviewY = getFloorPlacedElevation({
        node: run,
        nodes,
        position: run.position,
        rotation: run.rotation,
        maxElevation: 0.95,
      })
      expect(dragPreviewY).toBeCloseTo(3.3, 6)

      const patch = resolveSupportSlabPatch(run, nodes, { maxElevation: 0.95 })
      expect(patch).toEqual({ supportSlabId: ramp.id })

      const committedRun = { ...run, ...patch }
      const committedY = getFloorPlacedElevation({
        node: committedRun,
        nodes: { ...nodes, [run.id]: committedRun },
        position: committedRun.position,
        rotation: committedRun.rotation,
      })
      expect(committedY).toBeCloseTo(dragPreviewY, 6)
    } finally {
      spatialGridManager.clearLevel(level.id)
      restoreRegistry()
    }
  })

  test('usage-field boxBodies lifts multi-footprint cabinets to uphill sloped height and sloped slabs suppress flat surfaceScript', () => {
    const building = BuildingNode.parse({ id: 'building_uf', children: ['level_0'] })
    const level = LevelNode.parse({
      id: 'level_0',
      parentId: building.id,
      level: 0,
      children: ['slab_base_uf', 'slab_ramp_uf', 'cabinet_uf'],
    })
    const basePlate = SlabNode.parse({
      id: 'slab_base_uf',
      parentId: level.id,
      plateRole: 'base',
      floorHeight: 0.3,
      referenceFloorElevation: 0.05,
      polygon: [
        [-1, -1],
        [5, -1],
        [5, 3],
        [-1, 3],
      ],
      elevation: 0.3,
      thickness: 0.15,
    })
    const ramp = makeRamp({
      id: 'slab_ramp_uf',
      parentId: level.id,
      elevation: 0.1,
      slope: { direction: 0, pitch: 45 }, // unlifted y(x) = 0.1 + x; lifted (+0.25) = 0.35 + x
    })
    const modLo = CabinetModuleNode.parse({
      id: 'cabinet-module_uf_lo',
      parentId: 'cabinet_uf',
      position: [-1.0, 0, 0], // x = 1.0 -> lifted y = 1.35
      width: 0.6,
      depth: 0.6,
    })
    const modHi = CabinetModuleNode.parse({
      id: 'cabinet-module_uf_hi',
      parentId: 'cabinet_uf',
      position: [1.0, 0, 0], // x = 3.0 -> lifted y = 3.35
      width: 0.6,
      depth: 0.6,
    })
    const run = CabinetNode.parse({
      id: 'cabinet_uf',
      parentId: level.id,
      position: [2.0, 0, 1.0],
      supportSlabId: ramp.id,
      children: [modLo.id, modHi.id],
    })
    const nodes = Object.fromEntries(
      [building, level, basePlate, ramp, run, modLo, modHi].map((n) => [n.id, n]),
    )
    const prisms = boxBodies(nodes as never).nodes.find((n) => n.nodeId === run.id)?.prisms ?? []
    expect(prisms).toHaveLength(2)
    // footprintLift(basePlate) = 0.30 - 0.05 = 0.25 -> ramp y at x=3.0 is 0.1 + 0.25 + 3.0 = 3.35
    expect(prisms[0]!.z0).toBeCloseTo(3.35, 5)
    expect(prisms[1]!.z0).toBeCloseTo(3.35, 5)

    // Sloped slabs do not expose flat 2D surfaceScript inputs or flat surfaceScript top,
    // even when a surfaceScript payload was attached while the slab was flat.
    const scriptedRamp = {
      ...ramp,
      surfaceScript: {
        manifest: { bounds: { min: [0, 0, 0], max: [4, 0.03, 2] } },
      },
    } as unknown as SlabNode
    const nodesWithScript = { ...nodes, [ramp.id]: scriptedRamp }
    expect(slabSurfaceScriptInputs(nodesWithScript, ramp.id)).toBeNull()
    expect(slabScriptSurface(nodesWithScript, ramp.id)).toBeNull()
    expect(floorFinishTopAt(nodesWithScript, level.id, ramp.id, 3, 1)).toBeNull()
  })

  test('pins supportSlabId when a multi-footprint cabinet caps out a flat deck at matching center height', () => {
    const restoreRegistry = nodeRegistry._snapshot()
    const level = LevelNode.parse({ id: 'level_cross_cap', children: [] })
    spatialGridManager.clearLevel(level.id)
    try {
      nodeRegistry._reset()
      registerNode({
        kind: 'cabinet',
        schemaVersion: 1,
        schema: z.object({ type: z.literal('cabinet') }) as never,
        category: 'furniture',
        defaults: () => ({}) as never,
        capabilities: { floorPlaced: coreDefinitions.cabinet!.floorPlaced },
      })
      const ramp = SlabNode.parse({
        id: 'slab_cross_ramp',
        parentId: level.id,
        polygon: [
          [0.6, 0],
          [1.4, 0],
          [1.4, 2],
          [0.6, 2],
        ],
        elevation: 0,
        thickness: 0.1,
        slope: { direction: 0, pitch: 45 }, // y(x) = x - 0.6 -> center at x=1.0 is 0.4, min over [0.8, 1.2] is 0.2
      })
      const deck = SlabNode.parse({
        id: 'slab_cross_deck',
        parentId: level.id,
        polygon: [
          [0, 0],
          [0.5, 0],
          [0.5, 2],
          [0, 2],
        ],
        elevation: 0.4,
        thickness: 0.1,
      })
      spatialGridManager.handleNodeCreated(ramp, level.id)
      spatialGridManager.handleNodeCreated(deck, level.id)

      const modRamp = CabinetModuleNode.parse({
        id: 'cabinet-module_cross_ramp',
        parentId: 'cabinet_cross',
        position: [1.0, 0, 1.0],
        width: 0.4,
        depth: 0.4,
      })
      const modDeck = CabinetModuleNode.parse({
        id: 'cabinet-module_cross_deck',
        parentId: 'cabinet_cross',
        position: [0.25, 0, 1.0],
        width: 0.4,
        depth: 0.4,
      })
      const cab = CabinetNode.parse({
        id: 'cabinet_cross',
        parentId: level.id,
        position: [0, 0, 0],
        children: [modRamp.id, modDeck.id],
      })
      level.children = [ramp.id, deck.id, cab.id]
      const nodes: Record<string, AnyNode> = {
        [level.id]: level,
        [ramp.id]: ramp,
        [deck.id]: deck,
        [cab.id]: cab,
        [modRamp.id]: modRamp,
        [modDeck.id]: modDeck,
      }

      // Both candidate slab centers sample to 0.4, yet maxElevation=0.3 caps out the flat deck
      // while accepting the ramp (min contact elevation 0.2 <= 0.3).
      const patch = resolveSupportSlabPatch(cab, nodes, { maxElevation: 0.3 })
      expect(patch.supportSlabId).toBe(ramp.id)

      const pinnedCab = { ...cab, ...patch }
      const pinnedNodes = { ...nodes, [cab.id]: pinnedCab }
      const committedLift = getFloorPlacedElevation({
        node: pinnedCab,
        nodes: pinnedNodes,
        position: pinnedCab.position,
      })
      const frameLift = itemFrame(pinnedCab, { nodes: pinnedNodes, parent: level }).position[1]
      expect(committedLift).toBeCloseTo(0.4, 5)
      expect(frameLift).toBeCloseTo(0.4, 5)
    } finally {
      spatialGridManager.clearLevel(level.id)
      restoreRegistry()
    }
  })

  test('ramp crown nick does not beat origin landing slab, while ramp toe overlap lifts to uphill contact', () => {
    const restoreRegistry = nodeRegistry._snapshot()
    const level = LevelNode.parse({ id: 'level_ramp_edges', children: [] })
    spatialGridManager.clearLevel(level.id)
    try {
      nodeRegistry._reset()
      registerNode({
        kind: 'item',
        schemaVersion: 1,
        schema: z.object({ type: z.literal('item') }) as never,
        category: 'furniture',
        defaults: () => ({}) as never,
        capabilities: { floorPlaced: coreDefinitions.item!.floorPlaced },
      })

      // Ramp from x = 0 (y = 0.1) to x = 4 (y = 4.1), z in [0, 2]
      const ramp = makeRamp({ id: 'slab_edge_ramp', parentId: level.id, elevation: 0.1 })
      // Adjacent flat patio past the high end: x in [4, 8], y = 0.1
      const highEndPatio = SlabNode.parse({
        id: 'slab_patio_after_crown',
        parentId: level.id,
        polygon: [
          [4, 0],
          [8, 0],
          [8, 2],
          [4, 2],
        ],
        elevation: 0.1,
        thickness: 0.1,
      })
      // Bottom landing before the low toe: x in [-4, 0], y = 0.1
      const bottomLanding = SlabNode.parse({
        id: 'slab_landing_before_toe',
        parentId: level.id,
        polygon: [
          [-4, 0],
          [0, 0],
          [0, 2],
          [-4, 2],
        ],
        elevation: 0.1,
        thickness: 0.1,
      })

      spatialGridManager.handleNodeCreated(ramp, level.id)
      spatialGridManager.handleNodeCreated(highEndPatio, level.id)
      spatialGridManager.handleNodeCreated(bottomLanding, level.id)

      // 1. Crown nick: 1.0m-wide table centered on highEndPatio at x = 4.35 (spans [3.85, 4.85], nicking 15 cm of ramp crown).
      //    Must stay on highEndPatio at y = 0.1 instead of floating 4.0m in mid-air at the ramp crown (4.1).
      const crownItem = ItemNode.parse({
        ...makeItem('item_crown_nick', 4.35, 1.0),
        parentId: level.id,
        asset: { ...makeItem('item_crown_nick', 4.35, 1.0).asset, dimensions: [1.0, 0.8, 1.0] },
      })
      // 2. Toe overlap: 1.0m-wide table centered on bottomLanding at x = -0.2 (spans [-0.7, +0.3], extending 30 cm uphill onto ramp toe).
      //    Must lift to y(0.3) = 0.1 + 0.3 = 0.4 so its uphill edge never clips into the ramp!
      const toeItem = ItemNode.parse({
        ...makeItem('item_toe_overlap', -0.2, 1.0),
        parentId: level.id,
        asset: { ...makeItem('item_toe_overlap', -0.2, 1.0).asset, dimensions: [1.0, 0.8, 1.0] },
      })

      level.children = [ramp.id, highEndPatio.id, bottomLanding.id, crownItem.id, toeItem.id]
      const nodes: Record<string, AnyNode> = {
        [level.id]: level,
        [ramp.id]: ramp,
        [highEndPatio.id]: highEndPatio,
        [bottomLanding.id]: bottomLanding,
        [crownItem.id]: crownItem,
        [toeItem.id]: toeItem,
      }

      const crownSupport = spatialGridManager.getSlabSupportForItem(
        level.id,
        crownItem.position,
        crownItem.asset.dimensions,
        crownItem.rotation,
      )
      expect(crownSupport.slabId).toBe(highEndPatio.id)
      expect(crownSupport.elevation).toBeCloseTo(0.1, 6)
      expect(
        getFloorPlacedElevation({
          node: crownItem,
          nodes,
          position: crownItem.position,
          rotation: crownItem.rotation,
        }),
      ).toBeCloseTo(0.1, 6)
      expect(itemFrame(crownItem, { nodes, parent: level }).position[1]).toBeCloseTo(0.1, 6)

      const toeSupport = spatialGridManager.getSlabSupportForItem(
        level.id,
        toeItem.position,
        toeItem.asset.dimensions,
        toeItem.rotation,
      )
      expect(toeSupport.slabId).toBe(ramp.id)
      expect(toeSupport.elevation).toBeCloseTo(0.4, 6)
      expect(
        getFloorPlacedElevation({
          node: toeItem,
          nodes,
          position: toeItem.position,
          rotation: toeItem.rotation,
        }),
      ).toBeCloseTo(0.4, 6)
      expect(itemFrame(toeItem, { nodes, parent: level }).position[1]).toBeCloseTo(0.4, 6)
    } finally {
      spatialGridManager.clearLevel(level.id)
      restoreRegistry()
    }
  })

  test('getSlabSlopePlane sanitizes non-finite elevation and intersectRayWithSlabPlane clamps fringe caps', () => {
    const nanRamp = {
      ...makeRamp({ elevation: 0.2, slope: { direction: 0, pitch: 20 } }),
      elevation: Number.NaN,
    }
    const nanPlane = getSlabSlopePlane(nanRamp)
    expect(Number.isFinite(nanPlane.minTop)).toBe(true)
    expect(Number.isFinite(nanPlane.maxTop)).toBe(true)

    //Raised sloped slab (x in [0, 4], y = 0.6 + x, minTop = 0.6, maxTop = 4.6).
    const raisedRamp = makeRamp({
      id: 'slab_fringe_ramp',
      elevation: 0.6,
      thickness: 0.15,
      slope: { direction: 0, pitch: 45 },
    })
    // Direct rays downhill of minProj (x = -0.08) and uphill of maxProj (x = 4.2) hit the
    // clamped [minTop, maxTop] caps matching sampleSlabSlopePlane rather than extrapolating.
    const lowHit = intersectRayWithSlabPlane(raisedRamp, [-0.08, 3, 1], [0, -1, 0])
    expect(lowHit).not.toBeNull()
    expect(lowHit!.y).toBeCloseTo(0.6, 6)
    const highHit = intersectRayWithSlabPlane(raisedRamp, [4.2, 6, 1], [0, -1, 0])
    expect(highHit).not.toBeNull()
    expect(highHit!.y).toBeCloseTo(4.6, 6)

    const mgr = new SpatialGridManager()
    mgr.handleNodeCreated(raisedRamp, 'level_0')
    const pointed = mgr.getPointedSupportSurface('level_0', [0, 3, 1], [0, -1, 0])
    expect(pointed.slabId).toBe(raisedRamp.id)
    expect(pointed.elevation).toBeCloseTo(0.6, 6)
    const elected = mgr.getSlabSupportForItem(
      'level_0',
      [0.2, 0, 1],
      [0.4, 0.8, 0.4],
      [0, 0, 0],
      pointed.elevation,
    )
    expect(elected.slabId).toBe(raisedRamp.id)
  })

  test('clampSlabElevationForWalls subtracts base-plate constructionLift and curved walls sample interior sloped dips', () => {
    const level = LevelNode.parse({ id: 'level_lift_clamp', height: 2.5, children: [] })
    const roomZone = ZoneNode.parse({
      id: 'zone_lift_clamp',
      name: 'Room',
      parentId: level.id,
      spaceRole: 'room',
      polygon: [
        [0, 0],
        [6, 0],
        [6, 6],
        [0, 6],
      ],
    })
    // Base plate adds +0.40 m constructionLift (floorHeight 0.45 - reference 0.05)
    const basePlate = SlabNode.parse({
      id: 'slab_base_lift_clamp',
      parentId: level.id,
      plateRole: 'base',
      boundary: 'auto',
      elevation: 0.45,
      floorHeight: 0.45,
      referenceFloorElevation: 0.05,
      zoneIds: [roomZone.id],
      polygon: [
        [0, 0],
        [6, 0],
        [6, 6],
        [0, 6],
      ],
    })
    // 2m-long sloped slab at 45° (rise = 2m? Use ~14.04° -> grade = 0.25 -> rise = 0.50 m over x in [1, 3])
    const pitch = (Math.atan(0.25) * 180) / Math.PI
    const manualRamp = SlabNode.parse({
      id: 'slab_manual_lift_clamp',
      parentId: level.id,
      polygon: [
        [1, 1],
        [3, 1],
        [3, 3],
        [1, 3],
      ],
      elevation: 0.2,
      thickness: 0.1,
      slope: { direction: 0, pitch },
    })
    const storeyWall = WallNode.parse({
      id: 'wall_lift_clamp',
      parentId: level.id,
      start: [1, 2],
      end: [3, 2],
      thickness: 0.15,
    })
    level.children = [roomZone.id, basePlate.id, manualRamp.id, storeyWall.id]
    const nodes: Record<string, AnyNode> = {
      [level.id]: level,
      [roomZone.id]: roomZone,
      [basePlate.id]: basePlate,
      [manualRamp.id]: manualRamp,
      [storeyWall.id]: storeyWall,
    }
    // storeyHeight = 2.5, MIN_WALL_HEIGHT = 0.5 -> max lifted crown = 2.0.
    // With lift = +0.40 and rise = +0.50, max unlifted proposedElevation = 2.0 - 0.50 - 0.40 = 1.10!
    const clamped = clampSlabElevationForWalls(
      1.35,
      manualRamp,
      [storeyWall],
      [basePlate, manualRamp],
      2.5,
      nodes,
    )
    expect(clamped.clamped).toBe(true)
    expect(clamped.elevation).toBeCloseTo(1.1, 4)

    // Curved wall whose endpoints (x = 4, z = 0 and x = 4, z = 4) sit under the high crown (y = 2.9, underside 2.8 >= wallTop 2.5)
    // while its mid-arc bulges toward x = 1 where the ramp dips to y = 2.15 (underside 2.05 < 2.5): must NOT be filtered out as a ceiling cap!
    const ceilingLikeRamp = SlabNode.parse({
      id: 'slab_curved_dip',
      parentId: level.id,
      polygon: [
        [0, -0.5],
        [4.5, -0.5],
        [4.5, 4.5],
        [0, 4.5],
      ],
      elevation: 1.9,
      thickness: 0.1,
      slope: { direction: 0, pitch: (Math.atan(0.25) * 180) / Math.PI }, // y(0)=1.9, y(4.5)=3.025 -> at x=4: y=2.9 (bot=2.8 >= 2.5); at x~1: y=2.15 (bot=2.05 < 2.5)
    })
    const curvedWall = WallNode.parse({
      id: 'wall_curved_dip',
      parentId: level.id,
      start: [4, 0],
      end: [4, 4],
      curveOffset: 3.0, // bulges toward -X or +X; test whichever sign bulges into x < 2
      height: 2.5,
      thickness: 0.2,
    })
    const curvedWallAlt = { ...curvedWall, curveOffset: -3.0 }
    const supPos = computeWallSlabSupport(curvedWall, [ceilingLikeRamp], [curvedWall])
    const supNeg = computeWallSlabSupport(curvedWallAlt, [ceilingLikeRamp], [curvedWallAlt])
    expect(
      supPos.electedSlabId === ceilingLikeRamp.id || supNeg.electedSlabId === ceilingLikeRamp.id,
    ).toBe(true)
  })

  test('getSupportCandidatesForFootprint and resolveSupportSlabPatch ignore adjacent sloped ramp crown nick', () => {
    const level = LevelNode.parse({ id: 'level_base_nick', children: [] })
    const basePlate = SlabNode.parse({
      id: 'slab_base_landing',
      parentId: level.id,
      plateRole: 'base',
      boundary: 'auto',
      polygon: [
        [4, 0],
        [8, 0],
        [8, 2],
        [4, 2],
      ],
      elevation: 0,
      thickness: 0.1,
    })
    const adjacentManualRamp = makeRamp({
      id: 'slab_manual_ramp',
      parentId: level.id,
      elevation: 0.1,
      slope: { direction: 0, pitch: 45 }, // crown at x = 4 is y = 4.1
    })
    const unpinnedChair = ItemNode.parse({
      ...makeItem('item_base_nick', 4.35, 1.0),
      parentId: level.id,
      asset: {
        id: 'wide-chair',
        category: 'furniture',
        name: 'Wide Chair',
        thumbnail: '/thumb.png',
        src: '/chair.glb',
        dimensions: [1.0, 0.8, 0.8], // x in [3.85, 4.85] -> nicks [3.85, 4.0] of ramp crown while origin is at 4.35 on basePlate
        attachTo: undefined,
      },
    })
    const pinnedChair = { ...unpinnedChair, supportSlabId: basePlate.id }
    level.children = [basePlate.id, adjacentManualRamp.id, unpinnedChair.id]
    const nodes: Record<string, AnyNode> = {
      [level.id]: level,
      [basePlate.id]: basePlate,
      [adjacentManualRamp.id]: adjacentManualRamp,
      [unpinnedChair.id]: unpinnedChair,
    }
    const emptyMap = new Map()
    const mgr = new SpatialGridManager(0.5, {
      nodes: () => nodes as never,
      overrides: () => emptyMap as never,
      transforms: () => emptyMap as never,
      effective: (node) => node,
    })
    mgr.handleNodeCreated(basePlate, level.id)
    mgr.handleNodeCreated(adjacentManualRamp, level.id)

    const cands = mgr.getSupportCandidatesForFootprint(
      level.id,
      unpinnedChair.position,
      [1.0, 0.8, 0.8],
      unpinnedChair.rotation,
    )
    expect(cands.map((c) => c.slabId)).toEqual([basePlate.id])

    const restoreRegistry = nodeRegistry._snapshot()
    spatialGridManager.clearLevel(level.id)
    try {
      nodeRegistry._reset()
      registerNode({
        kind: 'item',
        schemaVersion: 1,
        schema: z.object({ type: z.literal('item') }) as never,
        category: 'furniture',
        defaults: () => ({}) as never,
        capabilities: { floorPlaced: coreDefinitions.item!.floorPlaced },
      })
      spatialGridManager.handleNodeCreated(basePlate, level.id)
      spatialGridManager.handleNodeCreated(adjacentManualRamp, level.id)
      // Because the adjacent sloped ramp crown nick is filtered out of candidates,
      // the 0 m ground-flush base plate has no competing candidate elevation and stays unpinned.
      const patch = resolveSupportSlabPatch(unpinnedChair, nodes)
      expect(patch).toEqual({ supportSlabId: undefined })
      const elev = getFloorPlacedElevation({
        node: pinnedChair,
        nodes: { ...nodes, [unpinnedChair.id]: pinnedChair },
        position: pinnedChair.position,
        rotation: pinnedChair.rotation,
      })
      const frame = itemFrame(pinnedChair, {
        nodes: { ...nodes, [unpinnedChair.id]: pinnedChair },
        parent: level,
      })
      expect(elev).toBeCloseTo(0, 5)
      expect(frame.position[1]).toBeCloseTo(0, 5)
    } finally {
      spatialGridManager.clearLevel(level.id)
      restoreRegistry()
    }
  })

  test('resolveWallSupportSlabPatch preserves capped-out ground election under preferredSlabId: null and detects overlapping sloped slab ambiguity', () => {
    const levelId = 'level_wall_audit_fixes'
    const level = LevelNode.parse({ id: levelId, level: 0, children: [] })
    const deck = SlabNode.parse({
      id: 'slab_raised_deck',
      parentId: levelId,
      polygon: [
        [0, 0],
        [4, 0],
        [4, 4],
        [0, 4],
      ],
      elevation: 1.5,
      thickness: 0.2,
    })
    const wallUnderDeck = WallNode.parse({
      id: 'wall_under_deck',
      parentId: levelId,
      start: [0.5, 2],
      end: [3.5, 2],
      height: 2.5,
    })
    const nodes: Record<string, AnyNode> = {
      [level.id]: { ...level, children: [deck.id, wallUnderDeck.id] },
      [deck.id]: deck,
      [wallUnderDeck.id]: wallUnderDeck,
    }
    spatialGridManager.clearLevel(levelId)
    try {
      spatialGridManager.handleNodeCreated(deck, levelId)
      // Pointer aimed at ground (maxElevation = 0) with preferredSlabId: null must persist 'ground',
      // not short-circuit on `null === null` and let uncapped election lift the wall onto the 1.5m deck.
      const cappedWallPatch = resolveWallSupportSlabPatch(wallUnderDeck, nodes, {
        preferredSlabId: null,
        maxElevation: 0,
      })
      expect(cappedWallPatch).toEqual({ supportSlabId: 'ground' })

      // Two overlapping sloped slabs sharing nominal `elevation: 0` produce distinct sampled support
      // elevations under a wall and therefore persist the winning supportSlabId.
      spatialGridManager.clearLevel(levelId)
      const rampA = SlabNode.parse({
        id: 'slab_zero_ramp_a',
        parentId: levelId,
        polygon: [
          [0, 0],
          [4, 0],
          [4, 4],
          [0, 4],
        ],
        elevation: 0,
        thickness: 0.15,
        slope: { direction: 0, pitch: 5 },
      })
      const rampB = SlabNode.parse({
        id: 'slab_zero_ramp_b',
        parentId: levelId,
        polygon: [
          [0, 0],
          [4, 0],
          [4, 4],
          [0, 4],
        ],
        elevation: 0,
        thickness: 0.15,
        slope: { direction: 0, pitch: 12 },
      })
      spatialGridManager.handleNodeCreated(rampA, levelId)
      spatialGridManager.handleNodeCreated(rampB, levelId)
      const twoRampNodes: Record<string, AnyNode> = {
        [level.id]: { ...level, children: [rampA.id, rampB.id, wallUnderDeck.id] },
        [rampA.id]: rampA,
        [rampB.id]: rampB,
        [wallUnderDeck.id]: wallUnderDeck,
      }
      const ambiguousWallPatch = resolveWallSupportSlabPatch(wallUnderDeck, twoRampNodes)
      expect(ambiguousWallPatch).toEqual({ supportSlabId: rampB.id })
    } finally {
      spatialGridManager.clearLevel(levelId)
    }
  })

  test('crown nicks do not lift multi-footprint hosts in getHostSlabElevationForFootprint, pinned reads, capped drags, or capped commits', () => {
    const levelId = 'level_crown_nick_multi_fp'
    const level = LevelNode.parse({ id: levelId, level: 0, children: [] })
    const ramp = makeRamp({
      id: 'slab_cn_ramp',
      parentId: levelId,
      elevation: 0.1,
      thickness: 0.15,
      slope: { direction: 0, pitch: 45 }, // y(x) = 0.1 + x over x in [0, 4], crown = 4.1 at x = 4
    })
    const lowLanding = SlabNode.parse({
      id: 'slab_cn_landing_low',
      parentId: levelId,
      polygon: [
        [4, 0],
        [8, 0],
        [8, 2],
        [4, 2],
      ],
      elevation: 0,
      thickness: 0.1,
    })
    const midLanding = SlabNode.parse({
      ...lowLanding,
      id: 'slab_cn_landing_mid',
      elevation: 2.0,
    })
    const flushLanding = SlabNode.parse({
      ...lowLanding,
      id: 'slab_cn_landing_flush',
      elevation: 4.1,
    })
    const mezzanine = SlabNode.parse({
      ...lowLanding,
      id: 'slab_cn_mezzanine',
      elevation: 4.5,
      thickness: 0.15,
    })
    const commitLanding = SlabNode.parse({
      ...lowLanding,
      id: 'slab_cn_landing_commit',
      elevation: 1.0,
    })

    const fp1 = {
      position: [1.0, 0, 1.0] as [number, number, number],
      dimensions: [0.5, 0.8, 0.5] as [number, number, number],
      rotation: [0, 0, 0] as [number, number, number],
    }
    const fp2 = {
      position: [4.35, 0, 1.0] as [number, number, number],
      dimensions: [1.0, 0.8, 0.8] as [number, number, number], // x in [3.85, 4.85] nicks ramp crown [3.85, 4.0]
      rotation: [0, 0, 0] as [number, number, number],
    }
    const fpOnRamp = {
      position: [3.0, 0, 1.0] as [number, number, number],
      dimensions: [0.5, 0.8, 0.5] as [number, number, number],
      rotation: [0, 0, 0] as [number, number, number],
    }

    const restoreRegistry = nodeRegistry._snapshot()
    spatialGridManager.clearLevel(levelId)
    try {
      let activeFootprints = [fp1, fp2]
      nodeRegistry._reset()
      registerNode({
        kind: 'item',
        schemaVersion: 1,
        schema: z.object({ type: z.literal('item') }) as never,
        category: 'furniture',
        defaults: () => ({}) as never,
        capabilities: {
          floorPlaced: {
            footprints: () => activeFootprints,
          },
        },
      })

      const pinnedItem = ItemNode.parse({
        ...makeItem('item_cn_pinned', 1.0, 1.0, ramp.id),
        parentId: levelId,
      })
      const unpinnedItem = ItemNode.parse({
        ...makeItem('item_cn_unpinned', 1.0, 1.0),
        parentId: levelId,
      })

      // 1) Low landing (0) + ramp crown nick (3.95..4.1): reject nick, keep genuine ramp hit & flush landing.
      const baseNodes: Record<string, AnyNode> = {
        [level.id]: {
          ...level,
          children: [ramp.id, lowLanding.id, pinnedItem.id, unpinnedItem.id],
        },
        [ramp.id]: ramp,
        [lowLanding.id]: lowLanding,
        [pinnedItem.id]: pinnedItem,
        [unpinnedItem.id]: unpinnedItem,
      }
      spatialGridManager.handleNodeCreated(ramp, levelId)
      spatialGridManager.handleNodeCreated(lowLanding, levelId)

      expect(
        spatialGridManager.getHostSlabElevationForFootprint(
          levelId,
          ramp.id,
          fp2.position,
          fp2.dimensions,
          fp2.rotation,
        ),
      ).toBeNull()
      expect(
        spatialGridManager.getHostSlabElevationForFootprint(
          levelId,
          ramp.id,
          fpOnRamp.position,
          fpOnRamp.dimensions,
          fpOnRamp.rotation,
        ),
      ).toBeCloseTo(3.1, 6)

      // Pinned read paths stay at fp1's ramp height (1.1), not crown nick (4.1)
      expect(
        getFloorPlacedElevation({
          node: pinnedItem,
          nodes: baseNodes,
          position: pinnedItem.position,
          rotation: pinnedItem.rotation,
        }),
      ).toBeCloseTo(1.1, 6)
      expect(
        itemFrame(pinnedItem, { nodes: baseNodes, parent: baseNodes[levelId] }).position[1],
      ).toBeCloseTo(1.1, 6)
      expect(
        floorUnderFootprints(
          pinnedItem,
          activeFootprints,
          pinnedItem.position,
          baseNodes,
          levelId,
          new Map(),
        ),
      ).toBeCloseTo(1.1, 6)

      // Capped drag (maxElevation = 1.1) stays at 1.1
      expect(
        getFloorPlacedElevation({
          node: unpinnedItem,
          nodes: baseNodes,
          position: unpinnedItem.position,
          rotation: unpinnedItem.rotation,
          maxElevation: 1.1,
        }),
      ).toBeCloseTo(1.1, 6)

      // 2) Flush upper landing (4.1): ramp crown contact is flush with landing, so allowed.
      spatialGridManager.clearLevel(levelId)
      spatialGridManager.handleNodeCreated(ramp, levelId)
      spatialGridManager.handleNodeCreated(flushLanding, levelId)
      expect(
        spatialGridManager.getHostSlabElevationForFootprint(
          levelId,
          ramp.id,
          fp2.position,
          fp2.dimensions,
          fp2.rotation,
        ),
      ).toBeCloseTo(4.1, 6)

      // 3) Overhead mezzanine (4.5) above low landing (0) and mid landing (2.0):
      // capped drag at maxElevation 1.1 must still ignore ramp crown nick (4.1)
      spatialGridManager.clearLevel(levelId)
      const mezzLowNodes: Record<string, AnyNode> = {
        ...baseNodes,
        [level.id]: { ...level, children: [ramp.id, lowLanding.id, mezzanine.id, unpinnedItem.id] },
        [mezzanine.id]: mezzanine,
      }
      spatialGridManager.handleNodeCreated(ramp, levelId)
      spatialGridManager.handleNodeCreated(lowLanding, levelId)
      spatialGridManager.handleNodeCreated(mezzanine, levelId)
      expect(
        getFloorPlacedElevation({
          node: unpinnedItem,
          nodes: mezzLowNodes,
          position: unpinnedItem.position,
          rotation: unpinnedItem.rotation,
          maxElevation: 1.1,
        }),
      ).toBeCloseTo(1.1, 6)

      spatialGridManager.clearLevel(levelId)
      const mezzMidNodes: Record<string, AnyNode> = {
        [level.id]: { ...level, children: [ramp.id, midLanding.id, mezzanine.id, unpinnedItem.id] },
        [ramp.id]: ramp,
        [midLanding.id]: midLanding,
        [mezzanine.id]: mezzanine,
        [unpinnedItem.id]: unpinnedItem,
      }
      spatialGridManager.handleNodeCreated(ramp, levelId)
      spatialGridManager.handleNodeCreated(midLanding, levelId)
      spatialGridManager.handleNodeCreated(mezzanine, levelId)
      expect(
        getFloorPlacedElevation({
          node: unpinnedItem,
          nodes: mezzMidNodes,
          position: unpinnedItem.position,
          rotation: unpinnedItem.rotation,
          maxElevation: 1.1,
        }),
      ).toBeCloseTo(1.1, 6)

      // 4) Capped commit: fp1 at x = 0.5 (y = 0.6 on ramp), fp2 on commitLanding (1.0) nicking ramp crown (4.1).
      // Ramp crown nick must NOT beat commitLanding.
      spatialGridManager.clearLevel(levelId)
      activeFootprints = [{ ...fp1, position: [0.5, 0, 1.0] }, fp2]
      const commitItem = ItemNode.parse({
        ...makeItem('item_cn_commit', 0.5, 1.0),
        parentId: levelId,
      })
      const commitNodes: Record<string, AnyNode> = {
        [level.id]: { ...level, children: [ramp.id, commitLanding.id, commitItem.id] },
        [ramp.id]: ramp,
        [commitLanding.id]: commitLanding,
        [commitItem.id]: commitItem,
      }
      spatialGridManager.handleNodeCreated(ramp, levelId)
      spatialGridManager.handleNodeCreated(commitLanding, levelId)
      expect(resolveSupportSlabPatch(commitItem, commitNodes, { maxElevation: 1.1 })).toEqual({
        supportSlabId: commitLanding.id,
      })

      // 5) Overhead mezzanine at 3.95, 4.05, 4.1, and 4.5 above low landing (0) and mid landing (2.0):
      // preview -> commit -> uncapped pinned read must all reject the 4.1 crown nick.
      activeFootprints = [fp1, fp2]
      for (const mezzElev of [3.95, 4.05, 4.1, 4.5]) {
        const mezzAt = SlabNode.parse({
          ...lowLanding,
          id: `slab_cn_mezz_${Math.round(mezzElev * 100)}`,
          elevation: mezzElev,
          thickness: 0.15,
        })
        for (const landing of [lowLanding, midLanding]) {
          spatialGridManager.clearLevel(levelId)
          const roundTripNodes: Record<string, AnyNode> = {
            [level.id]: {
              ...level,
              children: [ramp.id, landing.id, mezzAt.id, unpinnedItem.id],
            },
            [ramp.id]: ramp,
            [landing.id]: landing,
            [mezzAt.id]: mezzAt,
            [unpinnedItem.id]: unpinnedItem,
          }
          spatialGridManager.handleNodeCreated(ramp, levelId)
          spatialGridManager.handleNodeCreated(landing, levelId)
          spatialGridManager.handleNodeCreated(mezzAt, levelId)

          expect(
            spatialGridManager.getHostSlabElevationForFootprint(
              levelId,
              ramp.id,
              fp2.position,
              fp2.dimensions,
              fp2.rotation,
              1.1,
            ),
          ).toBeNull()
          expect(
            getFloorPlacedElevation({
              node: unpinnedItem,
              nodes: roundTripNodes,
              position: unpinnedItem.position,
              rotation: unpinnedItem.rotation,
              maxElevation: 1.1,
            }),
          ).toBeCloseTo(1.1, 6)
          const committed = resolveSupportSlabPatch(unpinnedItem, roundTripNodes, {
            maxElevation: 1.1,
          })
          expect(committed.supportSlabId).toBe(ramp.id)
          const committedNode = { ...unpinnedItem, ...committed }
          const committedNodes = { ...roundTripNodes, [unpinnedItem.id]: committedNode }
          expect(
            getFloorPlacedElevation({
              node: committedNode,
              nodes: committedNodes,
              position: committedNode.position,
              rotation: committedNode.rotation,
            }),
          ).toBeCloseTo(1.1, 6)
          expect(
            itemFrame(committedNode, {
              nodes: committedNodes,
              parent: committedNodes[levelId],
            }).position[1],
          ).toBeCloseTo(1.1, 6)
          expect(
            floorUnderFootprints(
              committedNode,
              activeFootprints,
              committedNode.position,
              committedNodes,
              levelId,
              new Map(),
            ),
          ).toBeCloseTo(1.1, 6)
          expect(
            floorSupport(committedNodes, levelId)
              .under(committedNode)
              .map((s) => s.id),
          ).toEqual([ramp.id])
        }

        // Fence preferred-host check under overhead mezzanine (4.05/4.1/4.5) with cap 3.95.
        // At mezzElev === 3.95 the mezzanine sits flush at the fence cap rather than overhead.
        if (mezzElev > 3.95) {
          spatialGridManager.clearLevel(levelId)
          const nickFence = FenceNode.parse({
            id: 'fence_cn_nick',
            parentId: levelId,
            start: [3.85, 1.0],
            end: [4.85, 1.0],
            thickness: 0.1,
            t: 0.8,
          })
          const fenceNodes: Record<string, AnyNode> = {
            [level.id]: { ...level, children: [ramp.id, lowLanding.id, mezzAt.id, nickFence.id] },
            [ramp.id]: ramp,
            [lowLanding.id]: lowLanding,
            [mezzAt.id]: mezzAt,
            [nickFence.id]: nickFence,
          }
          spatialGridManager.handleNodeCreated(ramp, levelId)
          spatialGridManager.handleNodeCreated(lowLanding, levelId)
          spatialGridManager.handleNodeCreated(mezzAt, levelId)
          expect(
            resolveFenceSupportSlabPatch(nickFence, fenceNodes, {
              preferredSlabId: ramp.id,
              maxElevation: 3.95,
            }),
          ).toEqual({ supportSlabId: lowLanding.id })
        }
      }

      // 6) Mid landing (2.0) without low landing under cap 1.1 still rejects crown nick (4.1)
      spatialGridManager.clearLevel(levelId)
      spatialGridManager.handleNodeCreated(ramp, levelId)
      spatialGridManager.handleNodeCreated(midLanding, levelId)
      expect(
        spatialGridManager.getHostSlabElevationForFootprint(
          levelId,
          ramp.id,
          fp2.position,
          fp2.dimensions,
          fp2.rotation,
          1.1,
        ),
      ).toBeNull()

      // 7) Preferred ramp commit with fp1 (0.6) and fp2 on commitLanding (1.0), cap 1.1:
      // must pick commitLanding (1.0) rather than dropping to 0.6 on ramp.
      spatialGridManager.clearLevel(levelId)
      activeFootprints = [{ ...fp1, position: [0.5, 0, 1.0] }, fp2]
      spatialGridManager.handleNodeCreated(ramp, levelId)
      spatialGridManager.handleNodeCreated(commitLanding, levelId)
      expect(
        resolveSupportSlabPatch(commitItem, commitNodes, {
          preferredSlabId: ramp.id,
          maxElevation: 1.1,
        }),
      ).toEqual({ supportSlabId: commitLanding.id })

      // 8) floorSupport.under / electedIntentPlate is independent of footprint ordering,
      // and pinned priority wins over a higher unpinned mid landing (2.0).
      for (const order of [
        [fp2, fp1],
        [fp1, fp2],
      ]) {
        activeFootprints = order
        const orderedNodes: Record<string, AnyNode> = {
          [level.id]: { ...level, children: [ramp.id, midLanding.id, pinnedItem.id] },
          [ramp.id]: ramp,
          [midLanding.id]: midLanding,
          [pinnedItem.id]: pinnedItem,
        }
        expect(
          floorSupport(orderedNodes, levelId)
            .under(pinnedItem)
            .map((s) => s.id),
        ).toEqual([ramp.id])
        expect(electedIntentPlate(orderedNodes, pinnedItem)?.id).toBe(ramp.id)
      }

      // 9) Equal authored slab.elevation (0.1) landing vs sloped ramp crown nick: tie-break must NOT resurrect ramp,
      // including when another footprint legitimately sits at 4.1.
      activeFootprints = [fp2]
      const eqLanding = SlabNode.parse({
        ...lowLanding,
        id: 'slab_cn_eq_landing',
        elevation: 0.1,
      })
      const eqNodes: Record<string, AnyNode> = {
        [level.id]: { ...level, children: [ramp.id, eqLanding.id, pinnedItem.id] },
        [ramp.id]: ramp,
        [eqLanding.id]: eqLanding,
        [pinnedItem.id]: pinnedItem,
      }
      expect(
        floorSupport(eqNodes, levelId)
          .under(pinnedItem)
          .map((s) => s.id),
      ).toEqual([eqLanding.id])

      const fpFlush41 = {
        position: [10.0, 0, 1.0] as [number, number, number],
        dimensions: [0.5, 0.8, 0.5] as [number, number, number],
        rotation: [0, 0, 0] as [number, number, number],
      }
      const farLanding41 = SlabNode.parse({
        id: 'slab_cn_far_41',
        parentId: levelId,
        polygon: [
          [9, 0],
          [11, 0],
          [11, 2],
          [9, 2],
        ],
        elevation: 4.1,
        thickness: 0.1,
      })
      activeFootprints = [fp2, fpFlush41]
      const tieNodes41: Record<string, AnyNode> = {
        [level.id]: {
          ...level,
          children: [ramp.id, eqLanding.id, farLanding41.id, pinnedItem.id],
        },
        [ramp.id]: ramp,
        [eqLanding.id]: eqLanding,
        [farLanding41.id]: farLanding41,
        [pinnedItem.id]: pinnedItem,
      }
      expect(
        floorSupport(tieNodes41, levelId)
          .under(pinnedItem)
          .map((s) => s.id),
      ).toEqual([farLanding41.id])

      // 10) All-footprints-crown-nicked fallback returns nonzero commitLanding (1.0), not bare ground (0)
      activeFootprints = [fp2]
      spatialGridManager.clearLevel(levelId)
      spatialGridManager.handleNodeCreated(ramp, levelId)
      spatialGridManager.handleNodeCreated(commitLanding, levelId)
      expect(
        getFloorPlacedElevation({
          node: pinnedItem,
          nodes: commitNodes,
          position: fp2.position,
          rotation: fp2.rotation,
        }),
      ).toBeCloseTo(1.0, 6)
      expect(
        floorSupport(commitNodes, levelId)
          .under(pinnedItem)
          .map((s) => s.id),
      ).toEqual([commitLanding.id])

      // 11) Base and platform plates are always flat (hasSlabSlope === false), while a manual
      // sloped ramp crown nick is rejected cleanly and does not override higherFloor;
      // a non-overlapping preferred base does not force platform precedence.
      const slopedBase = SlabNode.parse({ ...ramp, id: 'slab_cn_base_ramp', plateRole: 'base' })
      const nonOverlappingBase = SlabNode.parse({
        id: 'slab_cn_far_base',
        parentId: levelId,
        polygon: [
          [20, 0],
          [22, 0],
          [22, 2],
          [20, 2],
        ],
        elevation: 0,
        thickness: 0.1,
        plateRole: 'base',
      })
      const plat = SlabNode.parse({
        ...lowLanding,
        id: 'slab_cn_plat',
        elevation: 1.0,
        plateRole: 'platform',
      })
      const higherFloor = SlabNode.parse({
        ...lowLanding,
        id: 'slab_cn_higher',
        elevation: 2.0,
      })
      expect(
        selectSlabSupportForItem([slopedBase, plat, higherFloor], fp2, (s) => s.polygon, {
          preferredSlabId: slopedBase.id,
        })?.id,
      ).toBe(plat.id)
      expect(
        selectSlabSupportForItem([ramp, plat, higherFloor], fp2, (s) => s.polygon, {
          preferredSlabId: ramp.id,
        })?.id,
      ).toBe(higherFloor.id)
      expect(
        selectSlabSupportForItem([nonOverlappingBase, plat, higherFloor], fp2, (s) => s.polygon, {
          preferredSlabId: nonOverlappingBase.id,
        })?.id,
      ).toBe(higherFloor.id)

      // 12) 3-footprint preferred-host commit must compare against completed accepted-slope expansion
      // (fp1=0.6 on ramp, fp2=3.1 on ramp, fp3=1.0 on commitLanding, cap=1.1, preferred=commitLanding -> ramp 3.1).
      const fpRamp06 = { ...fp1, position: [0.5, 0, 1.0] as [number, number, number] }
      const fpRamp31 = { ...fp1, position: [3.0, 0, 1.0] as [number, number, number] }
      const fpCommit10 = { ...fp1, position: [5.5, 0, 1.0] as [number, number, number] }
      activeFootprints = [fpRamp06, fpRamp31, fpCommit10]
      spatialGridManager.clearLevel(levelId)
      spatialGridManager.handleNodeCreated(ramp, levelId)
      spatialGridManager.handleNodeCreated(commitLanding, levelId)
      expect(
        getFloorPlacedElevation({
          node: commitItem,
          nodes: commitNodes,
          position: commitItem.position,
          rotation: commitItem.rotation,
          maxElevation: 1.1,
        }),
      ).toBeCloseTo(3.1, 6)
      expect(
        resolveSupportSlabPatch(commitItem, commitNodes, {
          preferredSlabId: commitLanding.id,
          maxElevation: 1.1,
        }),
      ).toEqual({ supportSlabId: ramp.id })

      // 12b) Unaccepted preferred ramp must NOT expand uphill capped-out contact when another slab beats it at the toe.
      const midSlab08 = SlabNode.parse({
        id: 'slab_cn_mid_08',
        parentId: levelId,
        polygon: [
          [0, 0],
          [1, 0],
          [1, 2],
          [0, 2],
        ],
        elevation: 0.8,
        thickness: 0.1,
      })
      const mid08Nodes: Record<string, AnyNode> = {
        [level.id]: {
          ...level,
          children: [ramp.id, midSlab08.id, commitLanding.id, commitItem.id],
        },
        [ramp.id]: ramp,
        [midSlab08.id]: midSlab08,
        [commitLanding.id]: commitLanding,
        [commitItem.id]: commitItem,
      }
      spatialGridManager.clearLevel(levelId)
      spatialGridManager.handleNodeCreated(ramp, levelId)
      spatialGridManager.handleNodeCreated(midSlab08, levelId)
      spatialGridManager.handleNodeCreated(commitLanding, levelId)

      activeFootprints = [fpRamp06, fpRamp31]
      for (const cap of [0.84, 1.1]) {
        expect(
          getFloorPlacedElevation({
            node: commitItem,
            nodes: mid08Nodes,
            position: commitItem.position,
            rotation: commitItem.rotation,
            maxElevation: cap,
          }),
        ).toBeCloseTo(0.8, 6)
        const patch2 = resolveSupportSlabPatch(commitItem, mid08Nodes, {
          preferredSlabId: ramp.id,
          maxElevation: cap,
        })
        expect(patch2).toEqual({ supportSlabId: midSlab08.id })
        expect(
          getFloorPlacedElevation({
            node: { ...commitItem, ...patch2 },
            nodes: { ...mid08Nodes, [commitItem.id]: { ...commitItem, ...patch2 } },
            position: commitItem.position,
            rotation: commitItem.rotation,
          }),
        ).toBeCloseTo(0.8, 6)
      }

      activeFootprints = [fpRamp06, fpRamp31, fpCommit10]
      expect(
        getFloorPlacedElevation({
          node: commitItem,
          nodes: mid08Nodes,
          position: commitItem.position,
          rotation: commitItem.rotation,
          maxElevation: 1.1,
        }),
      ).toBeCloseTo(1.0, 6)
      const patch3 = resolveSupportSlabPatch(commitItem, mid08Nodes, {
        preferredSlabId: ramp.id,
        maxElevation: 1.1,
      })
      expect(patch3).toEqual({ supportSlabId: commitLanding.id })
      expect(
        getFloorPlacedElevation({
          node: { ...commitItem, ...patch3 },
          nodes: { ...mid08Nodes, [commitItem.id]: { ...commitItem, ...patch3 } },
          position: commitItem.position,
          rotation: commitItem.rotation,
        }),
      ).toBeCloseTo(1.0, 6)

      // Control without midSlab08: ramp IS accepted on fpRamp06 so uphill fpRamp31 (3.1) wins.
      spatialGridManager.clearLevel(levelId)
      spatialGridManager.handleNodeCreated(ramp, levelId)
      spatialGridManager.handleNodeCreated(commitLanding, levelId)
      expect(
        getFloorPlacedElevation({
          node: commitItem,
          nodes: commitNodes,
          position: commitItem.position,
          rotation: commitItem.rotation,
          maxElevation: 1.1,
        }),
      ).toBeCloseTo(3.1, 6)
      const controlPatch = resolveSupportSlabPatch(commitItem, commitNodes, {
        preferredSlabId: ramp.id,
        maxElevation: 1.1,
      })
      expect(controlPatch).toEqual({ supportSlabId: ramp.id })
      expect(
        getFloorPlacedElevation({
          node: { ...commitItem, ...controlPatch },
          nodes: { ...commitNodes, [commitItem.id]: { ...commitItem, ...controlPatch } },
          position: commitItem.position,
          rotation: commitItem.rotation,
        }),
      ).toBeCloseTo(3.1, 6)

      // Near-tie (0.6 vs 0.625, within 0.05 epsilon) and exact-tie (0.6 vs 0.6) in both slab insertion orders:
      // unaccepted preferred ramp must NOT jump to 3.1 above the preview winner.
      activeFootprints = [fpRamp06, fpRamp31]
      const flat0625 = SlabNode.parse({
        ...midSlab08,
        id: 'slab_cn_flat_0625',
        elevation: 0.625,
      })
      for (const order of [
        [ramp, flat0625],
        [flat0625, ramp],
      ]) {
        spatialGridManager.clearLevel(levelId)
        for (const s of order) spatialGridManager.handleNodeCreated(s, levelId)
        const nearNodes: Record<string, AnyNode> = {
          [level.id]: { ...level, children: [...order.map((s) => s.id), commitItem.id] },
          [ramp.id]: ramp,
          [flat0625.id]: flat0625,
          [commitItem.id]: commitItem,
        }
        expect(
          getFloorPlacedElevation({
            node: commitItem,
            nodes: nearNodes,
            position: commitItem.position,
            rotation: commitItem.rotation,
            maxElevation: 0.84,
          }),
        ).toBeCloseTo(0.625, 6)
        const nearPatch = resolveSupportSlabPatch(commitItem, nearNodes, {
          preferredSlabId: ramp.id,
          maxElevation: 0.84,
        })
        expect(nearPatch).toEqual({ supportSlabId: flat0625.id })
        expect(
          getFloorPlacedElevation({
            node: { ...commitItem, ...nearPatch },
            nodes: { ...nearNodes, [commitItem.id]: { ...commitItem, ...nearPatch } },
            position: commitItem.position,
            rotation: commitItem.rotation,
          }),
        ).toBeCloseTo(0.625, 6)
      }

      const flat06 = SlabNode.parse({
        ...midSlab08,
        id: 'slab_cn_flat_06',
        elevation: 0.6,
      })
      for (const order of [
        [ramp, flat06],
        [flat06, ramp],
      ]) {
        spatialGridManager.clearLevel(levelId)
        for (const s of order) spatialGridManager.handleNodeCreated(s, levelId)
        const exactNodes: Record<string, AnyNode> = {
          [level.id]: { ...level, children: [...order.map((s) => s.id), commitItem.id] },
          [ramp.id]: ramp,
          [flat06.id]: flat06,
          [commitItem.id]: commitItem,
        }
        const previewElev = getFloorPlacedElevation({
          node: commitItem,
          nodes: exactNodes,
          position: commitItem.position,
          rotation: commitItem.rotation,
          maxElevation: 0.84,
        })
        const exactPatch = resolveSupportSlabPatch(commitItem, exactNodes, {
          preferredSlabId: ramp.id,
          maxElevation: 0.84,
        })
        const readBackElev = getFloorPlacedElevation({
          node: { ...commitItem, ...exactPatch },
          nodes: { ...exactNodes, [commitItem.id]: { ...commitItem, ...exactPatch } },
          position: commitItem.position,
          rotation: commitItem.rotation,
        })
        expect(readBackElev).toBeCloseTo(previewElev, 6)
      }

      // 13) Base-pinned multi-footprint intent preserves covering platform in both footprint orders.
      const wideBase = SlabNode.parse({
        id: 'slab_cn_wide_base',
        parentId: levelId,
        polygon: [
          [0, 0],
          [8, 0],
          [8, 2],
          [0, 2],
        ],
        elevation: 0,
        thickness: 0.1,
        plateRole: 'base',
      })
      const halfPlat = SlabNode.parse({
        id: 'slab_cn_half_plat',
        parentId: levelId,
        polygon: [
          [0, 0],
          [4, 0],
          [4, 2],
          [0, 2],
        ],
        elevation: 0.5,
        thickness: 0.1,
        plateRole: 'platform',
      })
      const basePinnedItem = ItemNode.parse({
        ...makeItem('item_cn_base_pin', 1.0, 1.0, wideBase.id),
        parentId: levelId,
      })
      const fpOnPlat = { ...fp1, position: [1.0, 0, 1.0] as [number, number, number] }
      const fpOffPlat = { ...fp1, position: [5.5, 0, 1.0] as [number, number, number] }
      const basePlatNodes: Record<string, AnyNode> = {
        [level.id]: { ...level, children: [wideBase.id, halfPlat.id, basePinnedItem.id] },
        [wideBase.id]: wideBase,
        [halfPlat.id]: halfPlat,
        [basePinnedItem.id]: basePinnedItem,
      }
      for (const order of [
        [fpOnPlat, fpOffPlat],
        [fpOffPlat, fpOnPlat],
      ]) {
        activeFootprints = order
        expect(
          floorSupport(basePlatNodes, levelId)
            .under(basePinnedItem)
            .map((s) => s.id),
        ).toEqual([halfPlat.id])
        expect(electedIntentPlate(basePlatNodes, basePinnedItem)?.id).toBe(halfPlat.id)
      }

      // 14) Bare-ground overhang, standalone flush toeFloor, and stacked subFloorToe + flush toeFloor
      // all anchor pinnedOriginCap under 4.05/4.1 mezzanines (all 5 readers incl. two-flight stairBaseElevation).
      const fpToeOverhang = {
        position: [-0.1, 0, 1.0] as [number, number, number],
        dimensions: [0.5, 0.8, 0.5] as [number, number, number],
        rotation: [0, 0, 0] as [number, number, number],
      }
      const subFloorToe = SlabNode.parse({
        id: 'slab_cn_subfloor_toe',
        parentId: levelId,
        polygon: [
          [-4, 0],
          [0, 0],
          [0, 2],
          [-4, 2],
        ],
        elevation: 0,
        thickness: 0.1,
        plateRole: 'base',
      })
      const flushToeFloor = SlabNode.parse({
        id: 'slab_cn_flush_toe',
        parentId: levelId,
        polygon: [
          [-4, 0],
          [0, 0],
          [0, 2],
          [-4, 2],
        ],
        elevation: 0.1,
        thickness: 0.1,
      })
      const holeRamp = SlabNode.parse({
        ...ramp,
        id: 'slab_cn_hole_ramp',
        holes: [
          [
            [0.2, -1],
            [3.7, -1],
            [3.7, 3],
            [0.2, 3],
          ],
        ],
      })
      const toeSeg1 = StairSegmentNode.parse({
        id: 'sseg_cn_toe_1',
        parentId: 'stair_cn_toe',
        segmentType: 'stair',
        length: 0.5,
        width: 0.5,
        stepCount: 2,
        height: 0.1,
      })
      const toeSeg2 = StairSegmentNode.parse({
        id: 'sseg_cn_toe_2',
        parentId: 'stair_cn_toe',
        segmentType: 'landing',
        attachmentSide: 'front',
        length: 3.7,
        width: 0.5,
        stepCount: 1,
        height: 0.1,
      })
      const toeSeg3 = StairSegmentNode.parse({
        id: 'sseg_cn_toe_3',
        parentId: 'stair_cn_toe',
        segmentType: 'stair',
        attachmentSide: 'front',
        length: 1.0,
        width: 0.8,
        stepCount: 2,
        height: 0.1,
      })
      const toeStair = StairNode.parse({
        id: 'stair_cn_toe',
        parentId: levelId,
        position: [-0.35, 0, 1.0],
        rotation: Math.PI / 2,
        supportSlabId: holeRamp.id,
        children: [toeSeg1.id, toeSeg2.id, toeSeg3.id],
      })
      const toeSetups: Array<{ key: string; slabs: SlabNode[] }> = [
        { key: 'bg', slabs: [] },
        { key: 'fl', slabs: [flushToeFloor] },
        { key: 'st', slabs: [subFloorToe, flushToeFloor] },
      ]
      const crownCases: Array<{ cx: number; mezzElev: number }> = [
        { cx: 4.35, mezzElev: 4.05 },
        { cx: 4.35, mezzElev: 4.1 },
        { cx: 4.43, mezzElev: 4.05 },
        { cx: 4.47, mezzElev: 4.1 },
      ]
      for (const toeSetup of toeSetups) {
        for (const { cx, mezzElev } of crownCases) {
          const fpCrown = { ...fp2, position: [cx, 0, 1.0] as [number, number, number] }
          activeFootprints = [fpToeOverhang, fpCrown]
          const shiftedSeg2 = { ...toeSeg2, length: cx - 0.5 - 0.15 }
          const mezzAt = SlabNode.parse({
            ...lowLanding,
            id: `slab_cn_toe_mezz_${toeSetup.key}_${Math.round(cx * 100)}_${Math.round(mezzElev * 100)}`,
            elevation: mezzElev,
            thickness: 0.15,
          })
          const toeItem = ItemNode.parse({
            ...makeItem('item_cn_toe', -0.1, 1.0),
            parentId: levelId,
          })
          const toeSlabs = [ramp, ...toeSetup.slabs, lowLanding, mezzAt]
          const toeNodes: Record<string, AnyNode> = {
            [level.id]: {
              ...level,
              children: [...toeSlabs.map((s) => s.id), toeItem.id],
            },
            ...Object.fromEntries(toeSlabs.map((s) => [s.id, s])),
            [toeItem.id]: toeItem,
          }
          spatialGridManager.clearLevel(levelId)
          for (const s of toeSlabs) spatialGridManager.handleNodeCreated(s, levelId)

          expect(
            getFloorPlacedElevation({
              node: toeItem,
              nodes: toeNodes,
              position: toeItem.position,
              rotation: toeItem.rotation,
              maxElevation: 0.25,
            }),
          ).toBeCloseTo(0.25, 6)
          const committedToe = resolveSupportSlabPatch(toeItem, toeNodes, { maxElevation: 0.25 })
          expect(committedToe).toEqual({ supportSlabId: ramp.id })
          const committedToeNode = { ...toeItem, ...committedToe }
          const committedToeNodes = { ...toeNodes, [toeItem.id]: committedToeNode }
          expect(
            getFloorPlacedElevation({
              node: committedToeNode,
              nodes: committedToeNodes,
              position: committedToeNode.position,
              rotation: committedToeNode.rotation,
            }),
          ).toBeCloseTo(0.25, 6)
          expect(
            itemFrame(committedToeNode, {
              nodes: committedToeNodes,
              parent: committedToeNodes[levelId],
            }).position[1],
          ).toBeCloseTo(0.25, 6)
          expect(
            floorUnderFootprints(
              committedToeNode,
              activeFootprints,
              committedToeNode.position,
              committedToeNodes,
              levelId,
              new Map(),
            ),
          ).toBeCloseTo(0.25, 6)
          expect(
            floorSupport(committedToeNodes, levelId)
              .under(committedToeNode)
              .map((s) => s.id),
          ).toEqual([ramp.id])

          const stairToeSlabs = [holeRamp, ...toeSetup.slabs, lowLanding, mezzAt]
          const stairToeNodes: Record<string, AnyNode> = {
            [level.id]: {
              ...level,
              children: [...stairToeSlabs.map((s) => s.id), toeStair.id],
            },
            ...Object.fromEntries(stairToeSlabs.map((s) => [s.id, s])),
            [toeStair.id]: toeStair,
            [toeSeg1.id]: toeSeg1,
            [toeSeg2.id]: shiftedSeg2,
            [toeSeg3.id]: toeSeg3,
          }
          expect(stairBaseElevation(toeStair, stairToeNodes, levelId)).toBeCloseTo(0.25, 6)
        }
      }

      // 15) Reshaped-away base pin must NOT prioritize an unrelated platform across any of the 5 readers.
      const movedBase = SlabNode.parse({
        id: 'slab_cn_moved_base',
        parentId: levelId,
        polygon: [
          [20, 0],
          [22, 0],
          [22, 2],
          [20, 2],
        ],
        elevation: 0,
        thickness: 0.1,
        plateRole: 'base',
      })
      const unrelatedPlat = SlabNode.parse({
        id: 'slab_cn_unrelated_plat',
        parentId: levelId,
        polygon: [
          [0, 0],
          [2, 0],
          [2, 2],
          [0, 2],
        ],
        elevation: 0.5,
        thickness: 0.1,
        plateRole: 'platform',
      })
      const movedBaseItem = ItemNode.parse({
        ...makeItem('item_cn_moved_base', 1.0, 1.0, movedBase.id),
        parentId: levelId,
      })
      const movedBaseNodes: Record<string, AnyNode> = {
        [level.id]: {
          ...level,
          children: [movedBase.id, unrelatedPlat.id, higherFloor.id, movedBaseItem.id],
        },
        [movedBase.id]: movedBase,
        [unrelatedPlat.id]: unrelatedPlat,
        [higherFloor.id]: higherFloor,
        [movedBaseItem.id]: movedBaseItem,
      }
      spatialGridManager.clearLevel(levelId)
      spatialGridManager.handleNodeCreated(movedBase, levelId)
      spatialGridManager.handleNodeCreated(unrelatedPlat, levelId)
      spatialGridManager.handleNodeCreated(higherFloor, levelId)
      const fpUnrelPlat = { ...fp1, position: [1.0, 0, 1.0] as [number, number, number] }
      const fpHigher = { ...fp1, position: [5.5, 0, 1.0] as [number, number, number] }
      for (const order of [
        [fpUnrelPlat, fpHigher],
        [fpHigher, fpUnrelPlat],
      ]) {
        activeFootprints = order
        expect(
          getFloorPlacedElevation({
            node: movedBaseItem,
            nodes: movedBaseNodes,
            position: movedBaseItem.position,
            rotation: movedBaseItem.rotation,
          }),
        ).toBeCloseTo(2.0, 6)
        expect(
          itemFrame(movedBaseItem, {
            nodes: movedBaseNodes,
            parent: movedBaseNodes[levelId],
          }).position[1],
        ).toBeCloseTo(2.0, 6)
        expect(
          floorUnderFootprints(
            movedBaseItem,
            activeFootprints,
            movedBaseItem.position,
            movedBaseNodes,
            levelId,
            new Map(),
          ),
        ).toBeCloseTo(2.0, 6)
        expect(
          floorSupport(movedBaseNodes, levelId)
            .under(movedBaseItem)
            .map((s) => s.id),
        ).toEqual([higherFloor.id])
      }
      const mbSeg1 = StairSegmentNode.parse({
        id: 'sseg_cn_mb_1',
        parentId: 'stair_cn_mb',
        segmentType: 'stair',
        length: 2.75,
        width: 0.5,
        stepCount: 4,
        height: 0.4,
      })
      const mbSeg2 = StairSegmentNode.parse({
        id: 'sseg_cn_mb_2',
        parentId: 'stair_cn_mb',
        segmentType: 'stair',
        attachmentSide: 'front',
        length: 2.75,
        width: 0.5,
        stepCount: 4,
        height: 0.4,
      })
      for (const [position, rotation] of [
        [[0.5, 0, 1.0], Math.PI / 2] as [[number, number, number], number],
        [[6.0, 0, 1.0], -Math.PI / 2] as [[number, number, number], number],
      ]) {
        const mbStair = StairNode.parse({
          id: 'stair_cn_mb',
          parentId: levelId,
          position,
          rotation,
          supportSlabId: movedBase.id,
          children: [mbSeg1.id, mbSeg2.id],
        })
        const mbStairNodes: Record<string, AnyNode> = {
          [level.id]: {
            ...level,
            children: [movedBase.id, unrelatedPlat.id, higherFloor.id, mbStair.id],
          },
          [movedBase.id]: movedBase,
          [unrelatedPlat.id]: unrelatedPlat,
          [higherFloor.id]: higherFloor,
          [mbStair.id]: mbStair,
          [mbSeg1.id]: mbSeg1,
          [mbSeg2.id]: mbSeg2,
        }
        expect(stairBaseElevation(mbStair, mbStairNodes, levelId)).toBeCloseTo(2.0, 6)
      }

      // 16) floorSupport.under must NOT merge nearby distinct floor heights (e.g. 0.05 vs 0.08, < 0.05 epsilon),
      // while still treating equal sloped + flat contact heights within 1e-6 floating-point tolerance as the same level.
      const base005 = SlabNode.parse({
        id: 'slab_cn_base_005',
        parentId: levelId,
        polygon: [
          [0, 0],
          [8, 0],
          [8, 2],
          [0, 2],
        ],
        elevation: 0.05,
        thickness: 0.05,
      })
      const raised008 = SlabNode.parse({
        id: 'slab_cn_raised_008',
        parentId: levelId,
        polygon: [
          [0, 0],
          [2, 0],
          [2, 2],
          [0, 2],
        ],
        elevation: 0.08,
        thickness: 0.08,
      })
      const stepItem = ItemNode.parse({
        ...makeItem('item_cn_step', 1.5, 1.0),
        parentId: levelId,
      })
      const stepNodes: Record<string, AnyNode> = {
        [level.id]: { ...level, children: [base005.id, raised008.id, stepItem.id] },
        [base005.id]: base005,
        [raised008.id]: raised008,
        [stepItem.id]: stepItem,
      }
      activeFootprints = [
        {
          position: [1.5, 0, 1.0],
          dimensions: [2.0, 0.8, 0.8], // x in [0.5, 2.5]: 1.5m share on base005 vs 0.5m share on raised008
          rotation: [0, 0, 0],
        },
      ]
      expect(
        floorSupport(stepNodes, levelId)
          .under(stepItem)
          .map((s) => s.id),
      ).toEqual([raised008.id])
      expect(electedIntentPlate(stepNodes, stepItem)?.id).toBe(raised008.id)

      const flat11 = SlabNode.parse({
        id: 'slab_cn_flat_11',
        parentId: levelId,
        polygon: [
          [0, 0],
          [4, 0],
          [4, 2],
          [0, 2],
        ],
        elevation: 1.1,
        thickness: 0.1,
      })
      const eqSlopeItem = ItemNode.parse({
        ...makeItem('item_cn_eq_slope', 1.0, 1.0),
        parentId: levelId,
      })
      const eqSlopeNodes: Record<string, AnyNode> = {
        [level.id]: { ...level, children: [ramp.id, flat11.id, eqSlopeItem.id] },
        [ramp.id]: ramp,
        [flat11.id]: flat11,
        [eqSlopeItem.id]: eqSlopeItem,
      }
      activeFootprints = [fp1] // ramp height at x = 1.0 is 0.1 + 1.0 * tan(45deg) = 1.1
      expect(
        floorSupport(eqSlopeNodes, levelId)
          .under(eqSlopeItem)
          .map((s) => s.id)
          .sort(),
      ).toEqual([flat11.id, ramp.id])
    } finally {
      spatialGridManager.clearLevel(levelId)
      restoreRegistry()
    }
  })
})
