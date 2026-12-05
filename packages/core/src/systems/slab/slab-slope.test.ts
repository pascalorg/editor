import { describe, expect, test } from 'bun:test'
import {
  DEFAULT_SLAB_ELEVATION,
  getSlabBottomElevationAtPoint,
  getSlabElevationAtPoint,
  getSlabMaxElevation,
  getSlabSlopePlane,
  getSlabSurfaceNormal,
  hasSlabSlope,
  intersectRayWithSlabPlane,
  MAX_SLAB_SLOPE_DEGREES,
  SlabNode,
  sampleSlabSlopePlane,
  slabSlopeEqual,
} from '../../index'

const RECT_4X2: Array<[number, number]> = [
  [0, 0],
  [4, 0],
  [4, 2],
  [0, 2],
]

describe('SlabNode slope schema & pure plane math', () => {
  test('legacy flat slabs without slope parse unchanged (E-003)', () => {
    const slab = SlabNode.parse({ polygon: RECT_4X2 })
    expect(slab.slope).toBeUndefined()
    expect(slab.elevation).toBe(DEFAULT_SLAB_ELEVATION)
    expect(hasSlabSlope(slab)).toBe(false)
    expect(getSlabElevationAtPoint(slab, 2, 1)).toBeCloseTo(DEFAULT_SLAB_ELEVATION, 6)
    expect(getSlabMaxElevation(slab)).toBeCloseTo(DEFAULT_SLAB_ELEVATION, 6)
    expect(getSlabSurfaceNormal(slab)).toEqual([0, 1, 0])
  })

  test('validates slope bounds (0..45 degrees)', () => {
    expect(
      SlabNode.safeParse({ polygon: RECT_4X2, slope: { direction: 90, pitch: 45 } }).success,
    ).toBe(true)
    expect(
      SlabNode.safeParse({ polygon: RECT_4X2, slope: { direction: 0, pitch: -1 } }).success,
    ).toBe(false)
    expect(
      SlabNode.safeParse({
        polygon: RECT_4X2,
        slope: { direction: 0, pitch: MAX_SLAB_SLOPE_DEGREES + 1 },
      }).success,
    ).toBe(false)
  })

  test('anchors elevation at the low edge along cardinal and diagonal directions', () => {
    const pitch = 10
    const grade = Math.tan((pitch * Math.PI) / 180)
    const eastRamp = SlabNode.parse({
      polygon: RECT_4X2,
      elevation: 0.05,
      thickness: 0.15,
      slope: { direction: 0, pitch },
    })

    expect(hasSlabSlope(eastRamp)).toBe(true)
    expect(getSlabElevationAtPoint(eastRamp, 0, 1)).toBeCloseTo(0.05, 6)
    expect(getSlabElevationAtPoint(eastRamp, 2, 1)).toBeCloseTo(0.05 + 2 * grade, 6)
    expect(getSlabElevationAtPoint(eastRamp, 4, 1)).toBeCloseTo(0.05 + 4 * grade, 6)
    expect(getSlabBottomElevationAtPoint(eastRamp, 4, 1)).toBeCloseTo(0.05 + 4 * grade - 0.15, 6)
    expect(getSlabMaxElevation(eastRamp)).toBeCloseTo(0.05 + 4 * grade, 6)

    // Flipping direction 180° keeps the new low edge (x = 4) at elevation 0.05
    const westRamp = SlabNode.parse({
      polygon: RECT_4X2,
      elevation: 0.05,
      slope: { direction: 180, pitch },
    })
    expect(getSlabElevationAtPoint(westRamp, 4, 1)).toBeCloseTo(0.05, 6)
    expect(getSlabElevationAtPoint(westRamp, 0, 1)).toBeCloseTo(0.05 + 4 * grade, 6)

    // +Z direction slopes across the 2 m depth
    const southRamp = SlabNode.parse({
      polygon: RECT_4X2,
      elevation: 0.1,
      slope: { direction: 90, pitch },
    })
    expect(getSlabElevationAtPoint(southRamp, 2, 0)).toBeCloseTo(0.1, 6)
    expect(getSlabElevationAtPoint(southRamp, 2, 2)).toBeCloseTo(0.1 + 2 * grade, 6)

    // Diagonal 45° direction
    const diag = SlabNode.parse({
      polygon: [
        [0, 0],
        [2, 0],
        [2, 2],
        [0, 2],
      ],
      elevation: 0,
      slope: { direction: 45, pitch: 45 },
    })
    expect(getSlabElevationAtPoint(diag, 0, 0)).toBeCloseTo(0, 6)
    expect(getSlabElevationAtPoint(diag, 2, 2)).toBeCloseTo(2 * Math.SQRT2, 6)
  })

  test('is translation-invariant and keeps the low edge pinned when extending the high edge', () => {
    const base = SlabNode.parse({
      polygon: RECT_4X2,
      elevation: 0.05,
      slope: { direction: 0, pitch: 8 },
    })
    const shifted = SlabNode.parse({
      polygon: RECT_4X2.map(([x, z]) => [x + 12.5, z - 7.25] as [number, number]),
      elevation: 0.05,
      slope: { direction: 0, pitch: 8 },
    })
    expect(getSlabElevationAtPoint(shifted, 12.5 + 3, -7.25 + 1)).toBeCloseTo(
      getSlabElevationAtPoint(base, 3, 1),
      6,
    )

    const extended = SlabNode.parse({
      polygon: [
        [0, 0],
        [6, 0],
        [6, 2],
        [0, 2],
      ],
      elevation: 0.05,
      slope: { direction: 0, pitch: 8 },
    })
    // Low edge stays pinned at 0.05 and x = 2 keeps the exact same height
    expect(getSlabElevationAtPoint(extended, 0, 1)).toBeCloseTo(0.05, 6)
    expect(getSlabElevationAtPoint(extended, 2, 1)).toBeCloseTo(
      getSlabElevationAtPoint(base, 2, 1),
      6,
    )
    expect(getSlabMaxElevation(extended)).toBeGreaterThan(getSlabMaxElevation(base))
  })

  test('ignores slope on recessed slabs, base plates, and auto-derived floor plates', () => {
    const recessed = SlabNode.parse({
      polygon: RECT_4X2,
      elevation: -0.5,
      recessed: true,
      slope: { direction: 0, pitch: 15 },
    })
    const basePlate = SlabNode.parse({
      polygon: RECT_4X2,
      elevation: 0.05,
      plateRole: 'base',
      slope: { direction: 0, pitch: 15 },
    })
    const autoPlate = SlabNode.parse({
      polygon: RECT_4X2,
      elevation: 0.05,
      boundary: 'auto',
      slope: { direction: 0, pitch: 15 },
    })

    for (const slab of [recessed, basePlate, autoPlate]) {
      expect(hasSlabSlope(slab)).toBe(false)
      expect(getSlabSlopePlane(slab).sloped).toBe(false)
      expect(getSlabElevationAtPoint(slab, 4, 1)).toBeCloseTo(slab.elevation, 6)
    }
  })

  test('computes an upward unit normal perpendicular to the sloped surface up to 45°', () => {
    const steep = SlabNode.parse({
      polygon: RECT_4X2,
      elevation: 0,
      slope: { direction: 0, pitch: 45 },
    })
    const normal = getSlabSurfaceNormal(steep)
    expect(Math.hypot(normal[0], normal[1], normal[2])).toBeCloseTo(1, 6)
    expect(normal[1]).toBeCloseTo(Math.SQRT1_2, 6)
    // Uphill tangent along +X is (1, tan(45°), 0) = (1, 1, 0)
    expect(normal[0] * 1 + normal[1] * 1 + normal[2] * 0).toBeCloseTo(0, 6)
  })

  test('intersects vertical, oblique, and horizontal rays with the sloped plane', () => {
    const ramp = SlabNode.parse({
      polygon: RECT_4X2,
      elevation: 0.1,
      slope: { direction: 0, pitch: 45 }, // y = 0.1 + x
    })

    // Straight downward ray at x = 2.5, z = 1 hits y = 2.6
    const down = intersectRayWithSlabPlane(ramp, [2.5, 5, 1], [0, -1, 0])
    expect(down).not.toBeNull()
    expect(down!.x).toBeCloseTo(2.5, 6)
    expect(down!.y).toBeCloseTo(2.6, 6)
    expect(down!.z).toBeCloseTo(1, 6)

    // Horizontal ray at y = 2.1 heading +X from x = 0 hits x = 2.0, y = 2.1
    const horiz = intersectRayWithSlabPlane(ramp, [0, 2.1, 1], [1, 0, 0])
    expect(horiz).not.toBeNull()
    expect(horiz!.x).toBeCloseTo(2.0, 6)
    expect(horiz!.y).toBeCloseTo(2.1, 6)

    // Ray pointing away returns null
    expect(intersectRayWithSlabPlane(ramp, [0, 2.1, 1], [-1, 0, 0])).toBeNull()
  })

  test('ignores slope on all reconciler-owned plateRole values (base, platform, sunken)', () => {
    for (const plateRole of ['base', 'platform', 'sunken'] as const) {
      const plate = SlabNode.parse({
        polygon: RECT_4X2,
        elevation: 0.2,
        plateRole,
        slope: { direction: 0, pitch: 15 },
      })
      expect(hasSlabSlope(plate)).toBe(false)
      expect(getSlabElevationAtPoint(plate, 4, 1)).toBeCloseTo(0.2, 6)
    }
  })

  test('clamps elevation queries outside the slab span to [minTop, maxTop]', () => {
    const ramp = SlabNode.parse({
      polygon: RECT_4X2,
      elevation: 0.1,
      slope: { direction: 0, pitch: 45 }, // span [0, 4] → top [0.1, 4.1]
    })
    // Item origin slightly past the low edge (x = -0.2) stays at low-edge elevation 0.1
    expect(getSlabElevationAtPoint(ramp, -0.2, 1)).toBeCloseTo(0.1, 6)
    // Item origin slightly past the high edge (x = 4.2) stays at high-edge elevation 4.1
    expect(getSlabElevationAtPoint(ramp, 4.2, 1)).toBeCloseTo(4.1, 6)
  })

  test('slabSlopeEqual compares direction and pitch', () => {
    expect(slabSlopeEqual(undefined, undefined)).toBe(true)
    expect(slabSlopeEqual({ direction: 0, pitch: 5 }, { direction: 0, pitch: 5 })).toBe(true)
    expect(slabSlopeEqual({ direction: 0, pitch: 5 }, { direction: 90, pitch: 5 })).toBe(false)
    expect(slabSlopeEqual({ direction: 0, pitch: 5 }, undefined)).toBe(false)
  })

  test('normalizes huge finite directions like Number.MAX_VALUE before radians conversion (no NaN)', () => {
    const slab = SlabNode.parse({
      id: 'slab_max_dir',
      polygon: [
        [0, 0],
        [4, 0],
        [4, 2],
        [0, 2],
      ],
      elevation: 0.1,
      thickness: 0.15,
      slope: { direction: Number.MAX_VALUE, pitch: 15 },
    })
    const plane = getSlabSlopePlane(slab)
    expect(Number.isFinite(plane.dirX)).toBe(true)
    expect(Number.isFinite(plane.dirZ)).toBe(true)
    expect(Number.isFinite(plane.maxTop)).toBe(true)
    expect(Number.isFinite(sampleSlabSlopePlane(plane, 2, 1))).toBe(true)
    const normal = getSlabSurfaceNormal(slab)
    expect(normal.every(Number.isFinite)).toBe(true)
  })

  test('getSlabSlopePlane guards non-finite polygon coordinates without propagating NaN', () => {
    const base = SlabNode.parse({
      polygon: RECT_4X2,
      elevation: 0.25,
      slope: { direction: 0, pitch: 15 },
    })
    const corrupted = {
      ...base,
      polygon: [
        [Number.NaN, 0],
        [Number.NaN, 2],
        [Number.NaN, 4],
      ] as Array<[number, number]>,
    }
    const plane = getSlabSlopePlane(corrupted)
    expect(plane.sloped).toBe(false)
    expect(plane.minTop).toBeCloseTo(0.25, 6)
    expect(plane.maxTop).toBeCloseTo(0.25, 6)
    expect(sampleSlabSlopePlane(plane, 1, 1)).toBeCloseTo(0.25, 6)
  })

  test('clampSlabElevationForWalls clamps narrow uphill sloped slabs without false wall-cap escape or prototype-key NaN', async () => {
    const { clampSlabElevationForWalls, getSlabElevationUpperBound, MIN_WALL_HEIGHT, WallNode } =
      await import('../../index')
    const storeyHeight = 3.0
    const wall = WallNode.parse({
      id: 'wall_uphill_clamp',
      start: [0, 0],
      end: [4, 0],
      thickness: 0.2,
    })
    const flatFloor = SlabNode.parse({
      id: 'slab_flat_majority',
      polygon: [
        [0, -0.1],
        [3, -0.1],
        [3, 0.1],
        [0, 0.1],
      ],
      elevation: 0.1,
      thickness: 0.05,
    })
    // Narrow sloped strip within WALL_CAP_SLACK of the wall body, overlapping [2.5, 4] (rise = 1.5 at 45°)
    const uphillRamp = {
      ...SlabNode.parse({
        id: 'slab_uphill_strip',
        polygon: [
          [2.5, -0.1],
          [4, -0.1],
          [4, 0.1],
          [2.5, 0.1],
        ],
        elevation: 0.2,
        thickness: 0.05,
        slope: { direction: 0, pitch: 45 },
      }),
      // Also exercise Object.prototype key safety on carriedMaxBySlab
      id: 'toString' as SlabNode['id'],
    }
    const expectedBound = storeyHeight - MIN_WALL_HEIGHT - 1.5 // 3.0 - 0.2 - 1.5 = 1.3
    const clamped = clampSlabElevationForWalls(
      3.1,
      uphillRamp,
      [wall],
      [flatFloor, uphillRamp],
      storeyHeight,
    )
    expect(clamped.clamped).toBe(true)
    expect(clamped.elevation).toBeCloseTo(expectedBound, 5)
    expect(
      getSlabElevationUpperBound(uphillRamp, [wall], [flatFloor, uphillRamp], storeyHeight),
    ).toBeCloseTo(expectedBound, 5)
  })

  test('computeWallSlabSupport preferredSlabId on cross-sloped slab resolves lower face elevation', async () => {
    const { computeWallSlabSupport, WallNode } = await import('../../index')
    const wall = WallNode.parse({
      id: 'wall_cross_pref',
      start: [0, 2],
      end: [4, 2],
      thickness: 0.2, // faces at z = 1.9 and z = 2.1
    })
    // Slopes along +Z (direction = 90°) at 45° from z = 0..4 -> z=1.9 is 2.0, z=2.1 is 2.2
    const crossSlab = SlabNode.parse({
      id: 'slab_cross_pref',
      polygon: [
        [0, 0],
        [4, 0],
        [4, 4],
        [0, 4],
      ],
      elevation: 0.1,
      slope: { direction: 90, pitch: 45 },
    })
    const support = computeWallSlabSupport(wall, [crossSlab], [wall], crossSlab.id)
    expect(support.electedSlabId).toBe(crossSlab.id)
    // Lower face is z = 1.9 -> 0.1 + 1.9 = 2.0 (not upper face 2.2)
    expect(support.elevation).toBeCloseTo(2.0, 4)
  })

  test('liftedManualSlab parity across stair rise, stair base, and fence construction support on sloped decks', async () => {
    const {
      BuildingNode,
      FenceNode,
      LevelNode,
      liftedManualSlab,
      resolveFenceConstructionSupport,
      resolveStairTotalRise,
      SiteNode,
      StairNode,
      StairSegmentNode,
      spatialGridManager,
      stairBaseElevation,
      useScene,
      ZoneNode,
    } = await import('../../index')

    const site = SiteNode.parse({ id: 'site_lift_slope' })
    const building = BuildingNode.parse({ id: 'building_lift_slope', parentId: site.id })
    const level = LevelNode.parse({ id: 'level_lift_slope', parentId: building.id, level: 0 })
    const roomZone = ZoneNode.parse({
      id: 'zone_lift_slope',
      name: 'Room',
      parentId: level.id,
      spaceRole: 'room',
      polygon: [
        [0, 0],
        [10, 0],
        [10, 10],
        [0, 10],
      ],
    })
    // Base floor plate raised from reference 0.05 to 0.55 -> footprintLift = +0.50 m
    const basePlate = SlabNode.parse({
      id: 'slab_base_plate',
      parentId: level.id,
      plateRole: 'base',
      boundary: 'auto',
      elevation: 0.55,
      floorHeight: 0.55,
      referenceFloorElevation: 0.05,
      zoneIds: [roomZone.id],
      polygon: [
        [0, 0],
        [10, 0],
        [10, 10],
        [0, 10],
      ],
    })
    const pitchDeg = 10
    const tanPitch = Math.tan((pitchDeg * Math.PI) / 180)
    // Manual sloped deck wholly inside the base footprint: authored 0.30, lifted to 0.80 at low edge (x=2)
    const deck = SlabNode.parse({
      id: 'slab_lifted_deck',
      parentId: level.id,
      polygon: [
        [2, 2],
        [6, 2],
        [6, 6],
        [2, 6],
      ],
      elevation: 0.3,
      thickness: 0.15,
      slope: { direction: 0, pitch: pitchDeg },
    })
    const seg = StairSegmentNode.parse({
      id: 'sseg_lift_slope',
      segmentType: 'stair',
      width: 1,
      length: 2,
      height: 1,
    })
    // Stair starts at (4, 0, 0.5) outside deck and arrives at z = 0.5 + 2 = 2.5 on deck at x = 4
    const stair = StairNode.parse({
      id: 'stair_lift_slope',
      parentId: level.id,
      position: [4, 0, 0.5],
      rotation: 0,
      stairType: 'straight',
      deckSlabId: deck.id,
      supportSlabId: basePlate.id,
      children: [seg.id],
    })
    const stairOnDeck = StairNode.parse({
      id: 'stair_on_lifted_deck',
      parentId: level.id,
      position: [4, 0, 3],
      rotation: 0,
      stairType: 'straight',
      supportSlabId: deck.id,
      children: [seg.id],
    })
    const fence = FenceNode.parse({
      id: 'fence_on_lifted_deck',
      parentId: level.id,
      start: [4, 4],
      end: [6, 4],
    })
    const nodes = {
      [site.id]: { ...site, children: [building.id] },
      [building.id]: { ...building, children: [level.id] },
      [level.id]: {
        ...level,
        children: [roomZone.id, basePlate.id, deck.id, stair.id, stairOnDeck.id, fence.id],
      },
      [roomZone.id]: roomZone,
      [basePlate.id]: basePlate,
      [deck.id]: deck,
      [seg.id]: { ...seg, parentId: stair.id },
      [stair.id]: stair,
      [stairOnDeck.id]: stairOnDeck,
      [fence.id]: fence,
    }

    expect(liftedManualSlab(nodes, deck).elevation).toBeCloseTo(0.8, 5)
    // Deck surface at x = 4 (2m into [2..6] span) is 0.8 + 2 * tan(10°); stair base on basePlate is 0.55
    const expectedDeckAt4 = 0.8 + 2 * tanPitch
    expect(resolveStairTotalRise(stair, nodes)).toBeCloseTo(expectedDeckAt4 - 0.55, 4)
    expect(stairBaseElevation(stairOnDeck, nodes, level.id)).toBeGreaterThanOrEqual(
      expectedDeckAt4 - 1e-4,
    )

    const prevNodes = useScene.getState().nodes
    try {
      useScene.setState({ nodes })
      spatialGridManager.clear()
      spatialGridManager.handleNodeCreated(basePlate, level.id)
      spatialGridManager.handleNodeCreated(deck, level.id)
      const supportedFence = resolveFenceConstructionSupport(fence, level.id, nodes, {
        preferredSupportSlabId: deck.id,
        constructionElevation: expectedDeckAt4,
      })
      expect(supportedFence.supportSlabId).toBe(deck.id)
      // Construction elevation matches lifted sloped deck at fence.start=(4,4), so supportOffset stays undefined (0)
      expect(supportedFence.supportOffset).toBeUndefined()
    } finally {
      spatialGridManager.clear()
      useScene.setState({ nodes: prevNodes })
    }
  })
})
