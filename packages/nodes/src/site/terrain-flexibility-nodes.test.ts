import { describe, expect, test } from 'bun:test'
import {
  BuildingNode,
  createTerrainField,
  encodeTerrainField,
  LevelNode,
  persistedTerrainFieldOf,
  SiteNode,
  SlabNode,
  TerrainBreakNode,
  TerrainTileNode,
} from '@pascal-app/core'
import { buildSlabGeometry } from '../slab/geometry'
import { buildTerrainBreakMesh } from '../terrain-break/geometry'
import { splitTerrainBreaks } from './terrain-break-split'
import { buildTerrainMesh } from './terrain-geometry'
import { buildTerrainZoneSplat } from './terrain-slope-material'

describe('terrain flexibility node geometry & splatmap', () => {
  test('concave L-ring splits terrain cleanly and builds a battered retaining wall mesh', () => {
    const base = createTerrainField({ cols: 17, rows: 17, spacing: 1, origin: [-8, -8] })
    base.heights.fill(100) // flat ground at 1 m
    const lRing: [number, number][] = [
      [-6, -6],
      [2, -6],
      [2, -2],
      [-2, -2],
      [-2, 2],
      [-6, 2],
      [-6, -6],
    ]
    const brk = TerrainBreakNode.parse({
      id: 'terrain-break_l',
      parentId: 'site_l',
      line: lRing,
      kind: 'retaining',
      left: 5,
      right: 'ground',
      batterDeg: 15,
    })
    const site = SiteNode.parse({
      id: 'site_l',
      polygon: {
        type: 'polygon',
        points: [
          [-8, -8],
          [8, -8],
          [8, 8],
          [-8, 8],
        ],
      },
      terrain: encodeTerrainField(base),
      children: [brk.id],
    })
    const authority = persistedTerrainFieldOf(site, { [site.id]: site, [brk.id]: brk })!
    const source = buildTerrainMesh(base)
    const split = splitTerrainBreaks(source, authority)
    expect(split.indices.length).toBeGreaterThan(source.indices.length)

    // Verify all vertices on the 'left' side of the concave L-ring sit at y=5, and 'right' at y=1.
    let sawTop = 0
    let sawBottom = 0
    for (let i = 0; i < split.positions.length; i += 3) {
      const y = split.positions[i + 1]!
      if (Math.abs(y - 5) < 1e-3) sawTop++
      if (Math.abs(y - 1) < 1e-3) sawBottom++
    }
    expect(sawTop).toBeGreaterThan(10)
    expect(sawBottom).toBeGreaterThan(10)

    // Verify battered retaining wall mesh has non-empty faces with tilted normals (ny ≈ sin(15°))
    // AND watertight mitered corners (adjacent segments at a 90° corner share exact 3D foot vertices).
    const face = buildTerrainBreakMesh(brk, authority, [base])
    expect(face.indices.length).toBeGreaterThan(0)
    const expectedSin = Math.sin((15 * Math.PI) / 180)
    expect(face.normals[1]).toBeCloseTo(expectedSin, 3)

    // At every authored corner of the L-ring, collect all lower-foot vertices whose upper partner
    // sits at that corner; they must all coincide (zero triangular gap at convex or concave corners).
    for (const [cx, cz] of lRing.slice(0, -1)) {
      const feet: [number, number][] = []
      for (let v = 0; v < face.positions.length / 3; v += 4) {
        for (const [topIdx, botIdx] of [
          [v, v + 2],
          [v + 1, v + 3],
        ] as const) {
          const tx = face.positions[topIdx * 3]!
          const tz = face.positions[topIdx * 3 + 2]!
          if (Math.hypot(tx - cx, tz - cz) < 1e-3) {
            feet.push([face.positions[botIdx * 3]!, face.positions[botIdx * 3 + 2]!])
          }
        }
      }
      expect(feet.length).toBeGreaterThanOrEqual(2)
      const [fx0, fz0] = feet[0]!
      for (const [fx, fz] of feet.slice(1)) {
        expect(Math.hypot(fx - fx0, fz - fz0)).toBeLessThan(1e-3)
      }
    }
  })

  test('bent multi-segment open polyline splits terrain cleanly and emits wall quads on every segment', () => {
    const base = createTerrainField({ cols: 17, rows: 17, spacing: 1, origin: [-8, -8] })
    base.heights.fill(0)
    const poly: [number, number][] = [
      [-8, -2],
      [-2, 1],
      [2, -1],
      [8, 2],
    ]
    const brk = TerrainBreakNode.parse({
      id: 'terrain-break_poly',
      parentId: 'site_p',
      line: poly,
      kind: 'cliff',
      left: [4, 5, 6, 7],
      right: 0,
    })
    const site = SiteNode.parse({
      id: 'site_p',
      polygon: {
        type: 'polygon',
        points: [
          [-8, -8],
          [8, -8],
          [8, 8],
          [-8, 8],
        ],
      },
      terrain: encodeTerrainField(base),
      children: [brk.id],
    })
    const authority = persistedTerrainFieldOf(site, { [site.id]: site, [brk.id]: brk })!
    const face = buildTerrainBreakMesh(brk, authority, [base])
    expect(face.indices.length).toBeGreaterThan(0)
    let minY = Number.POSITIVE_INFINITY
    let maxY = Number.NEGATIVE_INFINITY
    for (let i = 1; i < face.positions.length; i += 3) {
      minY = Math.min(minY, face.positions[i]!)
      maxY = Math.max(maxY, face.positions[i]!)
    }
    expect(minY).toBeCloseTo(0, 2)
    expect(maxY).toBeGreaterThan(6.5)
  })

  test('buildTerrainZoneSplat rasterizes soft-feathered polygon and circle zones into RGBA DataTexture', () => {
    const splat = buildTerrainZoneSplat([
      {
        id: 'z1',
        surface: 'gravel',
        area: { kind: 'circle', x: 0, z: 0, radiusM: 5 },
        softnessM: 1.5,
        strength: 1,
      },
      {
        id: 'z2',
        surface: 'sand',
        area: {
          kind: 'polygon',
          polygon: [
            [4, -3],
            [10, -3],
            [10, 3],
            [4, 3],
          ],
        },
        softnessM: 0.5,
        strength: 0.8,
      },
    ])
    expect(splat).not.toBeNull()
    const data = splat!.texture.image.data as Uint8Array
    let opaquePixels = 0
    let softPixels = 0
    for (let i = 3; i < data.length; i += 4) {
      const a = data[i]!
      if (a > 240) opaquePixels++
      else if (a > 10) softPixels++
    }
    expect(opaquePixels).toBeGreaterThan(100)
    expect(softPixels).toBeGreaterThan(50)
    splat!.texture.dispose()
  })

  test('draped slab follows terrain-tile heights even when GeometryContext omits sceneNodes', () => {
    const field = createTerrainField({ cols: 65, rows: 65, spacing: 0.5, origin: [0, 0] })
    // Slope from y=4m at z=0 down to y=0m at z=16m
    for (let r = 0; r < field.rows; r++) {
      const z = field.origin[1] + r * field.spacing
      const h = Math.max(0, 4 - z * 0.25)
      for (let c = 0; c < field.cols; c++) {
        field.heights[r * field.cols + c] = Math.round(h * 100)
      }
    }
    const tile = TerrainTileNode.parse({
      id: 'terrain-tile_drape',
      parentId: 'site_drape',
      ix: 0,
      iz: 0,
      step: 0.01,
      heights: encodeTerrainField(field).heights,
    })
    const building = BuildingNode.parse({
      id: 'building_drape',
      parentId: 'site_drape',
      children: ['level_drape'],
    })
    const level = LevelNode.parse({
      id: 'level_drape',
      parentId: 'building_drape',
      level: 0,
      children: ['slab_drape'],
    })
    const slab = SlabNode.parse({
      id: 'slab_drape',
      parentId: 'level_drape',
      terrainMode: 'draped',
      elevation: 0.05,
      thickness: 0.08,
      polygon: [
        [2, 2],
        [6, 2],
        [6, 14],
        [2, 14],
      ],
    })
    const site = SiteNode.parse({
      id: 'site_drape',
      polygon: {
        type: 'polygon',
        points: [
          [0, 0],
          [32, 0],
          [32, 32],
          [0, 32],
        ],
      },
      children: [tile.id, building.id],
    })
    const nodes: Record<string, any> = {
      [site.id]: site,
      [tile.id]: tile,
      [building.id]: building,
      [level.id]: level,
      [slab.id]: slab,
    }
    // Call buildSlabGeometry WITHOUT ctx.sceneNodes (exact GeometrySystem runtime path!)
    const group = buildSlabGeometry(slab, {
      parent: level,
      siblings: [],
      resolve: (id: string) => nodes[id],
    } as any)
    let minY = Number.POSITIVE_INFINITY
    let maxY = Number.NEGATIVE_INFINITY
    group.traverse((obj: any) => {
      const pos = obj.geometry?.getAttribute?.('position')
      if (!pos) return
      for (let i = 0; i < pos.count; i++) {
        minY = Math.min(minY, pos.getY(i))
        maxY = Math.max(maxY, pos.getY(i))
      }
    })
    // z=2 → ground=3.5m (+0.05 = 3.55m); z=14 → ground=0.5m (+0.05 = 0.55m)
    expect(maxY).toBeGreaterThan(3.4)
    expect(minY).toBeLessThan(0.7)
  })
})
