import { describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  getSlabMaxElevation,
  LevelNode,
  MIN_SLAB_THICKNESS,
  SlabNode,
  WallNode,
} from '@pascal-app/core'
import {
  applySlabAnchorElevationChange,
  applySlabBaseElevationChange,
  applySlabElevationPreset,
  applySlabRecessDepthChange,
  applySlabThicknessChange,
  applySlabTopChange,
  clampSlabSlope,
  getSlabAnchorElevation,
  getSlabBaseElevation,
  getSlabRecessDepth,
  resolveSlabSlopeDirectionUpdate,
  resolveSlabSlopePitchUpdate,
} from '../elevation-limit'

function slab(overrides: Partial<SlabNode> = {}): SlabNode {
  return SlabNode.parse({ polygon: [], ...overrides })
}

describe('solid slab vertical interval', () => {
  test('changes thickness upward from a grounded underside', () => {
    const grounded = slab({ elevation: 0.1, thickness: 0.1 })

    expect(applySlabThicknessChange(grounded, 0.25)).toEqual({
      elevation: 0.25,
      thickness: 0.25,
      recessed: false,
    })
    expect(getSlabBaseElevation(grounded)).toBe(0)
  })

  test('changes thickness upward from a floating underside', () => {
    const floating = slab({ elevation: 0.5, thickness: 0.2 })

    expect(applySlabThicknessChange(floating, 0.4)).toEqual({
      elevation: 0.7,
      thickness: 0.4,
      recessed: false,
    })
  })

  test('clamps thickness without moving the authored underside', () => {
    const floating = slab({ elevation: 0.5, thickness: 0.2 })

    expect(applySlabThicknessChange(floating, 0)).toEqual({
      elevation: 0.3 + MIN_SLAB_THICKNESS,
      thickness: MIN_SLAB_THICKNESS,
      recessed: false,
    })
  })

  test('moves the underside anchor without changing thickness', () => {
    const floating = slab({ elevation: 0.5, thickness: 0.2 })

    expect(applySlabBaseElevationChange(floating, 0.8)).toEqual({
      elevation: 1,
    })
  })
})

describe('applySlabTopChange', () => {
  test('moves a solid slab while preserving thickness', () => {
    const floating = slab({ elevation: 0.5, thickness: 0.2 })

    expect(applySlabTopChange(floating, 0.7)).toEqual({
      elevation: 0.7,
      recessed: false,
    })
    expect(applySlabTopChange(floating, 0.1)).toEqual({
      elevation: 0.1,
      recessed: false,
    })
    expect(getSlabBaseElevation({ ...floating, ...applySlabTopChange(floating, 0.1) })).toBeCloseTo(
      -0.1,
    )
  })

  test('keeps the grounded pool cross-zero gesture', () => {
    const grounded = slab({ elevation: 0.1, thickness: 0.1 })
    const intoPool = applySlabTopChange(grounded, -0.15)

    expect(intoPool).toEqual({ elevation: -0.15, recessed: true })

    const pool = { ...grounded, ...intoPool }
    expect(applySlabTopChange(pool, -0.3)).toEqual({
      elevation: -0.3,
      recessed: true,
    })
    expect(applySlabTopChange(pool, 0.08)).toEqual({
      elevation: 0.08,
      thickness: 0.08,
      recessed: false,
      recessedRimElevation: undefined,
    })
  })
})

describe('anchor-relative slab presets', () => {
  test('keeps a raised solid slab on its underside anchor', () => {
    const raised = slab({ elevation: 0.8, thickness: 0.2 })

    expect(getSlabAnchorElevation(raised)).toBeCloseTo(0.6)
    const standard = applySlabElevationPreset(raised, 0.05)
    expect(standard).toEqual({
      elevation: expect.any(Number),
      thickness: 0.05,
      recessed: false,
      recessedRimElevation: undefined,
    })
    expect(standard.elevation).toBeCloseTo(0.65)

    const thick = applySlabElevationPreset(raised, 0.15)
    expect(thick).toEqual({
      elevation: expect.any(Number),
      thickness: 0.15,
      recessed: false,
      recessedRimElevation: undefined,
    })
    expect(thick.elevation).toBeCloseTo(0.75)
  })

  test('sinks below the current anchor and returns to a solid without losing it', () => {
    const raised = slab({ elevation: 0.8, thickness: 0.2, fillToTerrain: true })
    const recessedPatch = applySlabElevationPreset(raised, -0.15)

    expect(recessedPatch).toEqual({
      elevation: expect.any(Number),
      recessed: true,
      recessedRimElevation: expect.any(Number),
      fillToTerrain: undefined,
    })
    expect(recessedPatch.elevation).toBeCloseTo(0.45)
    expect(recessedPatch.recessedRimElevation).toBeCloseTo(0.6)

    const recessed = { ...raised, ...recessedPatch } as SlabNode
    expect(getSlabAnchorElevation(recessed)).toBeCloseTo(0.6)
    expect(getSlabRecessDepth(recessed)).toBeCloseTo(0.15)
    const restored = applySlabElevationPreset(recessed, 0.05)
    expect(restored).toEqual({
      elevation: expect.any(Number),
      thickness: 0.05,
      recessed: false,
      recessedRimElevation: undefined,
    })
    expect(restored.elevation).toBeCloseTo(0.65)
  })

  test('moves a recessed rim and resizes its depth independently', () => {
    const recessed = slab({
      elevation: 0.45,
      recessed: true,
      recessedRimElevation: 0.6,
    })

    const moved = applySlabAnchorElevationChange(recessed, 0.8)
    expect(moved).toEqual({
      elevation: expect.any(Number),
      recessedRimElevation: 0.8,
    })
    expect(moved.elevation).toBeCloseTo(0.65)
    expect(applySlabRecessDepthChange(recessed, 0.25)).toEqual({ elevation: 0.35 })
  })

  test('clears slope when a sloped solid slab switches to recessed', () => {
    const sloped = slab({
      elevation: 0.05,
      thickness: 0.05,
      slope: { direction: 0, pitch: 8 },
    })
    expect(applySlabElevationPreset(sloped, -0.15).slope).toBeUndefined()
    expect(applySlabElevationPreset(sloped, -0.15).recessed).toBe(true)
    expect(applySlabTopChange(sloped, -0.1).slope).toBeUndefined()
    expect(applySlabTopChange(sloped, -0.1).recessed).toBe(true)
  })

  test('clampSlabSlope caps pitch so high edge stays under plane-bound wall storey clearance', () => {
    const level = LevelNode.parse({
      id: 'level_0',
      height: 2.5,
      children: ['slab_0', 'wall_0'],
    })
    const wall = WallNode.parse({
      id: 'wall_0',
      parentId: level.id,
      start: [0, 1],
      end: [4, 1],
    })
    const sloped = SlabNode.parse({
      id: 'slab_0',
      parentId: level.id,
      polygon: [
        [0, 0],
        [4, 0],
        [4, 2],
        [0, 2],
      ],
      elevation: 0.5,
      thickness: 0.1,
    })
    const nodes: Record<AnyNodeId, AnyNode> = {
      [level.id]: level,
      [wall.id]: wall,
      [sloped.id]: sloped,
    }

    // 45° over 4m would reach 4.5m (> 2.5 - MIN_WALL_HEIGHT); clampSlabSlope must cap it.
    const clamped = clampSlabSlope(nodes, sloped, { direction: 0, pitch: 45 })
    expect(clamped).toBeDefined()
    expect(clamped!.pitch).toBeLessThan(45)
    expect(getSlabMaxElevation({ ...sloped, slope: clamped })).toBeLessThanOrEqual(2.5)

    // Without a level wall, 45° passes through unchanged and normalizes negative direction.
    const free = clampSlabSlope(
      { [sloped.id]: { ...sloped, parentId: null } },
      { ...sloped, parentId: null },
      { direction: -30, pitch: 45 },
    )
    expect(free).toEqual({ direction: 330, pitch: 45 })

    // A wall touching only the low end (x = 0) of a long 10m ramp should not over-clamp pitch.
    const longRamp = SlabNode.parse({
      id: 'slab_long',
      parentId: level.id,
      polygon: [
        [0, 0],
        [10, 0],
        [10, 2],
        [0, 2],
      ],
      elevation: 0.2,
      thickness: 0.1,
    })
    const lowWall = WallNode.parse({
      id: 'wall_low',
      parentId: level.id,
      start: [0, 0.2],
      end: [0, 1.8],
      thickness: 0.1,
    })
    const lowLevel = LevelNode.parse({
      id: level.id,
      height: 2.5,
      children: [longRamp.id, lowWall.id],
    })
    const lowClamped = clampSlabSlope(
      { [lowLevel.id]: lowLevel, [longRamp.id]: longRamp, [lowWall.id]: lowWall },
      longRamp,
      { direction: 0, pitch: 20 },
    )
    expect(lowClamped).toEqual({ direction: 0, pitch: 20 })
  })

  test('clampSlabSlope rejects non-finite slope inputs safely', () => {
    const level = LevelNode.parse({ id: 'level_nan', height: 2.5, children: ['slab_nan'] })
    const slab = SlabNode.parse({
      id: 'slab_nan',
      parentId: level.id,
      polygon: [
        [0, 0],
        [4, 0],
        [4, 2],
        [0, 2],
      ],
      elevation: 0.1,
      thickness: 0.1,
    })
    const nodes = { [level.id]: level, [slab.id]: slab }
    expect(clampSlabSlope(nodes, slab, { direction: 0, pitch: Number.NaN })).toBeUndefined()
    expect(
      clampSlabSlope(nodes, slab, { direction: Number.POSITIVE_INFINITY, pitch: 10 }),
    ).toBeUndefined()
  })

  test('resolveSlabSlopePitchUpdate escapes a constrained +X wall at 0° and resolveSlabSlopeDirectionUpdate never wipes active slope', () => {
    // Place slab at elevation = 1.98 (0.02m below flat cap 2.0; eastWall inner face at x=3.9 rises +0.0087m <= 2.0 at 180°,
    // whereas 0° rises +0.35m to 2.33m and clamps to ~0.28°; at elevation = 2.0 with exterior-justified wall at x=4.1, 0° is undefined).
    const eastWall = WallNode.parse({
      id: 'wall_east_tight',
      parentId: 'level_dir',
      start: [4.1, 0],
      end: [4.1, 2],
      thickness: 0.2,
    })
    const level = LevelNode.parse({
      id: 'level_dir',
      height: 2.5,
      children: ['slab_dir', eastWall.id],
    })
    const flatAtCap = SlabNode.parse({
      id: 'slab_dir',
      parentId: level.id,
      polygon: [
        [0, 0],
        [4, 0],
        [4, 2],
        [0, 2],
      ],
      elevation: 2.0,
      thickness: 0.15,
    })
    const nodes: Record<AnyNodeId, AnyNode> = {
      [level.id]: level,
      [eastWall.id]: eastWall,
      [flatAtCap.id]: flatAtCap,
    }

    // Default 0° (+X uphill) is blocked because eastWall at x=4 is already at MIN_WALL_HEIGHT,
    // so pitching up from flat falls back to 180° (-X uphill, keeping x=4 at minProj=2.0!).
    expect(clampSlabSlope(nodes, flatAtCap, { direction: 0, pitch: 5 })).toBeUndefined()
    const pitchedFromFlat = resolveSlabSlopePitchUpdate(nodes, flatAtCap, 5)
    expect(pitchedFromFlat).toEqual({ direction: 180, pitch: 5 })
    expect(
      resolveSlabSlopePitchUpdate(nodes, { ...flatAtCap, slope: pitchedFromFlat }, 0),
    ).toBeUndefined()

    // Scrubbing Direction across blocked 0° or clicking Flip 180° preserves active slope instead of wiping to undefined.
    const slopedWest: SlabNode = { ...flatAtCap, slope: { direction: 180, pitch: 5 } }
    const nodesSloped = { ...nodes, [slopedWest.id]: slopedWest }
    expect(resolveSlabSlopeDirectionUpdate(nodesSloped, slopedWest, 0)).toEqual({
      direction: 180,
      pitch: 5,
    })
    expect(resolveSlabSlopeDirectionUpdate(nodesSloped, slopedWest, 360, 180)).toEqual({
      direction: 180,
      pitch: 5,
    })

    // Rotating +90° from 270° when 0° and 90° are blocked by eastWall steps to valid 180°.
    const slopedFrom270: SlabNode = { ...flatAtCap, slope: { direction: 270, pitch: 5 } }
    expect(
      resolveSlabSlopeDirectionUpdate(
        { ...nodes, [slopedFrom270.id]: slopedFrom270 },
        slopedFrom270,
        360,
        90,
      ),
    ).toEqual({ direction: 180, pitch: 5 })

    // If a slab already exceeds flat wall clearance (`!fitsPitch(0)`), dragging Pitch > 0 preserves
    // the existing slope instead of silently deleting `slab.slope`.
    const overCapSloped: SlabNode = {
      ...flatAtCap,
      elevation: 2.2,
      slope: { direction: 180, pitch: 4 },
    }
    expect(
      resolveSlabSlopePitchUpdate(
        { ...nodes, [overCapSloped.id]: overCapSloped },
        overCapSloped,
        6,
      ),
    ).toEqual({ direction: 180, pitch: 4 })
  })
})
