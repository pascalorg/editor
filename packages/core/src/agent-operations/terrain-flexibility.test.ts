import { describe, expect, test } from 'bun:test'
import { terrainBreaksOf } from '../lib/terrain-break-query'
import { terrainBreakSideAt } from '../lib/terrain-breaks'
import { encodeTerrainField } from '../lib/terrain-codec'
import { createTerrainField, heightAt } from '../lib/terrain-field'
import { persistedTerrainFieldOf } from '../lib/terrain-source-persisted'
import { type AnyNode, BuildingNode, LevelNode, SiteNode, type SlabNode } from '../schema'
import { addSiteSurface } from './site-works'
import { addTerrainBreak } from './terrain-break'
import { shapeSiteTerrain } from './terrain-sculpt'
import { setSiteWater } from './terrain-water'
import type { AgentContext, AgentOutcome, SceneNodes } from './types'

function applyOutcome(nodes: SceneNodes, outcome: AgentOutcome): SceneNodes {
  const next: SceneNodes = { ...nodes }
  for (const item of outcome.changes?.create ?? []) {
    next[item.node.id] = item.node
    const parent = next[item.parentId] as (AnyNode & { children?: string[] }) | undefined
    if (parent && Array.isArray(parent.children) && !parent.children.includes(item.node.id)) {
      next[item.parentId] = { ...parent, children: [...parent.children, item.node.id] } as AnyNode
    }
  }
  for (const update of outcome.changes?.update ?? []) {
    const prev = next[update.id]
    if (prev) next[update.id] = { ...prev, ...update.data } as AnyNode
  }
  for (const id of outcome.changes?.delete ?? []) {
    delete next[id]
  }
  return next
}

function makeScene(): { nodes: SceneNodes; siteId: string; levelId: string; ctx: AgentContext } {
  const field = createTerrainField({
    cols: 33,
    rows: 33,
    spacing: 0.5,
    origin: [-8, -8],
  })
  // Gently sloping hill in +x direction: y = (x + 8) * 0.25
  for (let r = 0; r < field.rows; r++) {
    for (let c = 0; c < field.cols; c++) {
      const x = field.origin[0] + c * field.spacing
      field.heights[r * field.cols + c] = Math.round((x + 8) * 25)
    }
  }
  const site = SiteNode.parse({
    terrainVersion: 2,
    id: 'site_flex',
    polygon: {
      type: 'polygon',
      points: [
        [-8, -8],
        [8, -8],
        [8, 8],
        [-8, 8],
      ],
    },
    terrain: encodeTerrainField(field),
    children: ['building_flex'],
  })
  const building = BuildingNode.parse({
    id: 'building_flex',
    parentId: site.id,
    children: ['level_flex'],
  })
  const level = LevelNode.parse({
    id: 'level_flex',
    parentId: building.id,
    level: 0,
    children: [],
  })
  return {
    nodes: { [site.id]: site, [building.id]: building, [level.id]: level },
    siteId: site.id,
    levelId: level.id,
    ctx: { activeLevelId: level.id },
  }
}

describe('terrain & landscaper flexibility upgrades', () => {
  test('add_site_surface exposes terrainMode: "draped" and custom elevation clearance on paving', () => {
    const { nodes, levelId, ctx } = makeScene()
    const out = addSiteSurface(
      nodes,
      {
        kind: 'driveway',
        corners: [
          [-6, -2],
          [6, 2],
        ],
        terrainMode: 'draped',
        elevation: 0.04,
        materialPreset: 'library:gravel',
      },
      ctx,
    )
    expect(out.result).toMatchObject({
      ok: true,
      kind: 'driveway',
      levelId,
      terrainMode: 'draped',
      elevation: 0.04,
    })
    const created = out.changes?.create?.[0]?.node as SlabNode
    expect(created.terrainMode).toBe('draped')
    expect(created.elevation).toBe(0.04)
    expect(created.materialPreset).toBe('library:gravel')

    // Lawn rejects terrainMode since lawns always drape natively.
    expect(() =>
      addSiteSurface(
        nodes,
        {
          kind: 'lawn',
          corners: [
            [-4, -4],
            [4, 4],
          ],
          terrainMode: 'flat',
        },
        ctx,
      ),
    ).toThrow(/paving-only/)
  })

  test('set_site_water supports primary ocean + multiple secondary bounded water elevations', () => {
    const { nodes, siteId, ctx } = makeScene()
    const oceanOut = setSiteWater(
      nodes,
      { levelM: -35, extent: 'coast', shoreDirection: 'south', shoreStyle: 'cliff' },
      ctx,
    )
    const afterOcean = applyOutcome(nodes, oceanOut)
    expect((afterOcean[siteId] as SiteNode).water?.levelM).toBe(-35)

    // Add a hilltop pond at +3.5 m without touching the ocean at -35 m.
    const pondOut = setSiteWater(
      afterOcean,
      {
        waterId: 'hilltop-pond',
        name: 'Hilltop Pond',
        levelM: 3.5,
        extent: 'polygon',
        polygon: [
          [2, -3],
          [6, -3],
          [6, 1],
          [2, 1],
        ],
        color: '#2e8b8b',
      },
      ctx,
    )
    const afterPond = applyOutcome(afterOcean, pondOut)
    const site = afterPond[siteId] as SiteNode
    expect(site.water?.levelM).toBe(-35)
    expect(site.waters).toHaveLength(1)
    expect(site.waters?.[0]).toMatchObject({
      id: 'hilltop-pond',
      name: 'Hilltop Pond',
      levelM: 3.5,
      extent: 'polygon',
    })

    // Remove the secondary pond while preserving the primary ocean.
    const clearOut = setSiteWater(afterPond, { waterId: 'hilltop-pond', levelM: null }, ctx)
    const afterClear = applyOutcome(afterPond, clearOut)
    const siteAfterClear = afterClear[siteId] as SiteNode
    expect(siteAfterClear.water?.levelM).toBe(-35)
    expect(siteAfterClear.waters).toBeUndefined()
  })

  test('shape_site_terrain(verb: "paint") creates, updates, and clears soft terrain material zones', () => {
    const { nodes, siteId, ctx } = makeScene()
    const paintOut = shapeSiteTerrain(
      nodes,
      {
        verb: 'paint',
        surface: 'gravel',
        zoneId: 'courtyard-gravel',
        area: { x: 0, z: 0, radiusM: 4 },
        softness: 1.2,
        strength: 0.9,
      },
      ctx,
    )
    const afterPaint = applyOutcome(nodes, paintOut)
    const site = afterPaint[siteId] as SiteNode
    expect(site.terrainZones).toHaveLength(1)
    expect(site.terrainZones?.[0]).toMatchObject({
      id: 'courtyard-gravel',
      surface: 'gravel',
      softnessM: 1.2,
      strength: 0.9,
    })

    // Clear the zone cleanly.
    const clearOut = shapeSiteTerrain(
      afterPaint,
      {
        verb: 'paint',
        surface: 'clear',
        zoneId: 'courtyard-gravel',
        area: { x: 0, z: 0, radiusM: 4 },
      },
      ctx,
    )
    const afterClear = applyOutcome(afterPaint, clearOut)
    expect((afterClear[siteId] as SiteNode).terrainZones).toBeUndefined()
  })

  test('add_terrain_break supports concave L-rings, curved open polylines, multiple open breaks, batterDeg, per-vertex profiles, and reports masked tile edits', () => {
    const { nodes, siteId, ctx } = makeScene()
    // 1. Concave L-shaped closed retaining wall with batterDeg = 15°
    const lRing: [number, number][] = [
      [-6, -6],
      [2, -6],
      [2, -2],
      [-2, -2],
      [-2, 2],
      [-6, 2],
      [-6, -6],
    ]
    const lOut = addTerrainBreak(
      nodes,
      { line: lRing, kind: 'retaining', left: 5, right: 'ground', batterDeg: 15 },
      ctx,
    )
    const afterL = applyOutcome(nodes, lOut)
    const siteL = afterL[siteId] as SiteNode
    const fieldL = persistedTerrainFieldOf(siteL, afterL)!
    expect(terrainBreaksOf(siteL, afterL)).toHaveLength(1)
    expect(lOut.result.batterDeg).toBe(15)
    // Inside the two arms of the L → 5 m; inside the concave notch (0, 0) → original ground!
    expect(heightAt(fieldL, -4, -4)).toBe(5)
    expect(heightAt(fieldL, -4, 0)).toBe(5)
    expect(heightAt(fieldL, 0, -4)).toBe(5)
    expect(heightAt(fieldL, 0, 0)).toBeCloseTo(2, 1) // (0 + 8) * 0.25 = 2.0

    // 2. Sculpting over the numeric side of the L-ring emits a loud maskedByBreaks warning!
    const maskedOut = shapeSiteTerrain(
      afterL,
      {
        verb: 'raise',
        heightM: 1,
        area: { x: -4, z: -4, radiusM: 1.5 },
      },
      ctx,
    )
    expect(maskedOut.result.maskedByBreaks).toBeDefined()
    expect(
      (maskedOut.result.maskedByBreaks as Array<{ maskedSamples: number }>)[0]!.maskedSamples,
    ).toBeGreaterThan(0)
    expect(String(maskedOut.result.warning)).toContain('override')

    // 3. Curved multi-segment open polyline + second non-crossing open break + per-vertex ramped height!
    const poly1: [number, number][] = [
      [-8, -2],
      [-2, -1],
      [2, -2],
      [8, -2],
    ]
    const poly2: [number, number][] = [
      [-8, 4],
      [0, 5],
      [8, 4],
    ]
    const open1 = addTerrainBreak(
      nodes,
      { line: poly1, kind: 'cliff', left: [4, 5, 6, 7], right: 'ground', batterDeg: 20 },
      ctx,
    )
    const after1 = applyOutcome(nodes, open1)
    // Converging end rays (poly2 sloping down toward poly1) are caught as crossing_breaks.
    expect(() =>
      addTerrainBreak(after1, { line: poly2, kind: 'retaining', left: 'ground', right: 0 }, ctx),
    ).toThrow(/may not cross/)
    // Truly non-crossing curved open break composes cleanly with poly1!
    const poly2Parallel: [number, number][] = [
      [-8, 4],
      [-4, 4],
      [0, 5],
      [4, 4],
      [8, 4],
    ]
    const open2 = addTerrainBreak(
      after1,
      { line: poly2Parallel, kind: 'retaining', left: 'ground', right: 0 },
      ctx,
    )
    const after2 = applyOutcome(after1, open2)
    const site2 = after2[siteId] as SiteNode
    const breaks2 = terrainBreaksOf(site2, after2)
    expect(breaks2).toHaveLength(2)
    const field2 = persistedTerrainFieldOf(site2, after2)!
    const open1Break = breaks2.find((b) => b.id === open1.result.breakId)!
    const open2Break = breaks2.find((b) => b.id === open2.result.breakId)!
    // Along +x direction, +z is 'left' and -z is 'right':
    // (-7.5, 0) is left of poly1 (z=-2) and right of poly2Parallel (z=4);
    // (-7.5, 6) is left of BOTH poly1 and poly2Parallel (where poly2Parallel has 'ground' and poly1 has [4..7]).
    expect(terrainBreakSideAt(open1Break, -7.5, 6)).toBe('left')
    expect(terrainBreakSideAt(open2Break, -7.5, 6)).toBe('left')
    expect(terrainBreakSideAt(open2Break, -7.5, 0)).toBe('right')
    // Per-vertex ramped height: orthogonal projection of (-7.5, 6) onto [-8,-2]->[-2,-1] gives t = (0.5*6 + 8*1)/37 = 11/37
    expect(heightAt(field2, -7.5, 6)).toBeCloseTo(4 + 11 / 37, 6)
    expect(heightAt(field2, 7.5, 6)).toBeCloseTo(6 + (5.5 / 6) * 1, 6)
    // Midpoint (0, 5.5) projects onto [-2,-1]->[2,-2]
    expect(heightAt(field2, 0, 5.5)).toBeGreaterThan(5)
    expect(heightAt(field2, 0, 5.5)).toBeLessThan(6)
  })
})
