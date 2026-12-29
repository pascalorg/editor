import { describe, expect, test } from 'bun:test'
import {
  applyHeightPatch,
  createTerrainField,
  flattenPatch,
  type HeightPatch,
  heightAt,
  type TerrainField,
} from '@pascal-app/core'
import {
  buildTerrainMesh,
  buildTerrainSkirt,
  HORIZON_PLANE_Y,
  patchUpdateRange,
  SKIRT_DROP,
  skirtRing,
  terrainBlockBase,
  terrainFootprint,
  updateTerrainMesh,
  updateTerrainSkirt,
} from './terrain-geometry'

function rampField(grade: number, cols = 5, rows = 5, spacing = 1): TerrainField {
  const field = createTerrainField({ cols, rows, spacing, step: 0.01 })
  const heights = new Int16Array(cols * rows)
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      heights[r * cols + c] = Math.round((c * spacing * grade) / field.step)
    }
  }
  return { ...field, heights }
}

describe('buildTerrainMesh', () => {
  test('emits one vertex per sample and two triangles per cell', () => {
    const field = createTerrainField({ cols: 5, rows: 4, spacing: 1 })
    const mesh = buildTerrainMesh(field)
    expect(mesh.positions).toHaveLength(5 * 4 * 3)
    expect(mesh.normals).toHaveLength(5 * 4 * 3)
    expect(mesh.uvs).toHaveLength(5 * 4 * 2)
    expect(mesh.indices).toHaveLength(4 * 3 * 6)
  })

  test('vertex positions match the field origin and spacing', () => {
    const field: TerrainField = {
      ...createTerrainField({ cols: 3, rows: 3, spacing: 2 }),
      origin: [10, 20],
    }
    const mesh = buildTerrainMesh(field)
    // Sample [2,1] -> world (10 + 2*2, 20 + 1*2) = (14, 22).
    const i = (1 * 3 + 2) * 3
    expect(mesh.positions[i]).toBeCloseTo(14, 6)
    expect(mesh.positions[i + 2]).toBeCloseTo(22, 6)
  })

  test('vertex Y carries the quantized height', () => {
    const field = rampField(1)
    const mesh = buildTerrainMesh(field)
    // Column 3 of row 0 is 3 m up on a 1:1 ramp.
    expect(mesh.positions[3 * 3 + 1]).toBeCloseTo(3, 5)
  })

  test('flat ground yields straight-up normals', () => {
    const mesh = buildTerrainMesh(createTerrainField({ cols: 4, rows: 4, spacing: 1 }))
    for (let i = 0; i < 16; i++) {
      expect(mesh.normals[i * 3 + 1]).toBeCloseTo(1, 6)
    }
  })

  test('every normal is unit length on a slope', () => {
    const mesh = buildTerrainMesh(rampField(0.5, 5, 5))
    for (let i = 0; i < 25; i++) {
      const len = Math.hypot(
        mesh.normals[i * 3] ?? 0,
        mesh.normals[i * 3 + 1] ?? 0,
        mesh.normals[i * 3 + 2] ?? 0,
      )
      expect(len).toBeCloseTo(1, 6)
    }
  })

  test('UVs span 0..1 across the field', () => {
    const mesh = buildTerrainMesh(createTerrainField({ cols: 3, rows: 3, spacing: 1 }))
    expect(mesh.uvs[0]).toBeCloseTo(0, 9)
    expect(mesh.uvs[1]).toBeCloseTo(0, 9)
    // Last sample [2,2].
    const last = (2 * 3 + 2) * 2
    expect(mesh.uvs[last]).toBeCloseTo(1, 9)
    expect(mesh.uvs[last + 1]).toBeCloseTo(1, 9)
  })

  test('indices stay in range and wind counter-clockwise seen from +Y', () => {
    const field = createTerrainField({ cols: 3, rows: 3, spacing: 1 })
    const mesh = buildTerrainMesh(field)
    const vertexCount = field.cols * field.rows
    for (const idx of mesh.indices) {
      expect(idx).toBeLessThan(vertexCount)
    }
    // Every triangle's face normal must point up (+Y), and therefore agree with
    // the analytic vertex normals. Checking the 3D cross product rather than a
    // 2D signed area, because the 2D shortcut has the opposite sign convention
    // in a Y-up right-handed frame and would assert the reverse.
    for (let t = 0; t < mesh.indices.length; t += 3) {
      const a = mesh.indices[t] ?? 0
      const b = mesh.indices[t + 1] ?? 0
      const c = mesh.indices[t + 2] ?? 0
      const abx = (mesh.positions[b * 3] ?? 0) - (mesh.positions[a * 3] ?? 0)
      const abz = (mesh.positions[b * 3 + 2] ?? 0) - (mesh.positions[a * 3 + 2] ?? 0)
      const acx = (mesh.positions[c * 3] ?? 0) - (mesh.positions[a * 3] ?? 0)
      const acz = (mesh.positions[c * 3 + 2] ?? 0) - (mesh.positions[a * 3 + 2] ?? 0)
      // Y component of (ab x ac).
      const normalY = abz * acx - abx * acz
      expect(normalY).toBeGreaterThan(0)
    }
  })

  test('a degenerate 1x1 field produces no triangles rather than throwing', () => {
    const mesh = buildTerrainMesh(createTerrainField({ cols: 1, rows: 1, spacing: 1 }))
    expect(mesh.indices).toHaveLength(0)
    expect(mesh.positions).toHaveLength(3)
  })
})

describe('patchUpdateRange', () => {
  test('covers the patch rows widened by one on each side for normals', () => {
    const field = createTerrainField({ cols: 10, rows: 10, spacing: 1 })
    const range = patchUpdateRange(
      field,
      {
        col0: 3,
        row0: 4,
        cols: 2,
        rows: 2,
        heights: new Int16Array(4),
      },
      3,
    )
    expect(range).not.toBeNull()
    // Rows 3..6 inclusive -> vertices 30..69 -> elements 90..210.
    expect(range?.start).toBe(3 * 10 * 3)
    expect(range?.count).toBe(4 * 10 * 3)
  })

  test('clamps at the field edges', () => {
    const field = createTerrainField({ cols: 8, rows: 8, spacing: 1 })
    const range = patchUpdateRange(
      field,
      {
        col0: 0,
        row0: 0,
        cols: 1,
        rows: 1,
        heights: new Int16Array(1),
      },
      3,
    )
    // Starts at row 0, not -1.
    expect(range?.start).toBe(0)
  })

  test('scales with itemSize so uv (2) and position (3) ranges differ', () => {
    const field = createTerrainField({ cols: 8, rows: 8, spacing: 1 })
    const patch = { col0: 0, row0: 2, cols: 1, rows: 1, heights: new Int16Array(1) }
    const pos = patchUpdateRange(field, patch, 3)
    const uv = patchUpdateRange(field, patch, 2)
    expect(pos?.start).toBe(1 * 8 * 3)
    expect(uv?.start).toBe(1 * 8 * 2)
  })
})

describe('updateTerrainMesh — the dirty-rect path', () => {
  test('a patched rebuild matches a full rebuild exactly', () => {
    const before = createTerrainField({ cols: 17, rows: 17, spacing: 0.5 })
    const patch = flattenPatch(before, { minX: 2, minZ: 2, maxX: 5, maxZ: 5 }, 1.5)
    expect(patch).not.toBeNull()
    const after = applyHeightPatch(before, patch as never)

    const incremental = buildTerrainMesh(before)
    updateTerrainMesh(after, incremental, patch as never)
    const full = buildTerrainMesh(after)

    // Positions must agree everywhere — the incremental path is only allowed to
    // be cheaper, never different.
    expect(Array.from(incremental.positions)).toEqual(Array.from(full.positions))
  })

  test('normals agree too — the widened range catches neighbour shading', () => {
    const before = rampField(0.3, 17, 17, 0.5)
    const patch = flattenPatch(before, { minX: 2, minZ: 2, maxX: 5, maxZ: 5 }, 1)
    const after = applyHeightPatch(before, patch as never)

    const incremental = buildTerrainMesh(before)
    updateTerrainMesh(after, incremental, patch as never)
    const full = buildTerrainMesh(after)

    for (let i = 0; i < full.normals.length; i++) {
      expect(incremental.normals[i]).toBeCloseTo(full.normals[i] ?? 0, 6)
    }
  })

  test('does not reallocate the buffers', () => {
    const field = createTerrainField({ cols: 9, rows: 9, spacing: 1 })
    const mesh = buildTerrainMesh(field)
    const positions = mesh.positions
    updateTerrainMesh(field, mesh, {
      col0: 0,
      row0: 3,
      cols: 2,
      rows: 2,
      heights: new Int16Array(4),
    })
    expect(mesh.positions).toBe(positions)
  })
})

describe('updateTerrainMesh — local brush acceptance', () => {
  // The established full builder is the oracle, not the dirty updater's algorithm.
  // Non-binary spacing/origin also exercise rounding in world-space normal sampling.
  test.each([
    ['interior', 5, 3, 2, 3],
    ['top edge', 4, 0, 3, 1],
    ['bottom edge', 4, 8, 3, 1],
    ['left edge', 0, 3, 1, 3],
    ['right edge', 12, 3, 1, 3],
    ['clipped top-left', -2, -1, 4, 3],
    ['clipped bottom-right', 11, 7, 4, 4],
    ['full-width strip', 0, 4, 13, 1],
    ['full-height strip', 6, 0, 1, 9],
  ] as const)('matches the full builder at %s', (_name, col0, row0, cols, rows) => {
    const before: TerrainField = {
      ...createTerrainField({ cols: 13, rows: 9, origin: [-11.17, 3.29], spacing: 0.3 }),
      heights: Int16Array.from({ length: 13 * 9 }, (_, i) => {
        const c = i % 13
        const r = Math.floor(i / 13)
        return ((c * 71 + r * 113 + c * r * 19) % 601) - 300
      }),
    }
    const patch: HeightPatch = {
      col0,
      row0,
      cols,
      rows,
      heights: Int16Array.from({ length: cols * rows }, (_, i) => (i % 2 ? -1703 : 2309) + i),
    }
    const originalHeights = before.heights.slice()
    const originalPatch = patch.heights.slice()
    const after = applyHeightPatch(before, patch)
    const mesh = buildTerrainMesh(before)
    const references = { ...mesh }
    const full = buildTerrainMesh(after)

    updateTerrainMesh(after, mesh, patch)

    expect(mesh.positions).toEqual(full.positions)
    for (let i = 0; i < full.normals.length; i++) {
      expect(mesh.normals[i]).toBeCloseTo(full.normals[i]!, 6)
    }
    expect(mesh.uvs).toEqual(full.uvs)
    expect(mesh.indices).toEqual(full.indices)
    for (const name of ['positions', 'normals', 'uvs', 'indices'] as const) {
      expect(mesh[name]).toBe(references[name])
    }
    expect(before.heights).toEqual(originalHeights)
    expect(patch.heights).toEqual(originalPatch)
    expect(after.heights).not.toBe(before.heights)
  })

  test('does not rewrite XZ, UVs, clean Y values, or normals outside the one-cell halo', () => {
    const before = rampField(0.3, 17, 11, 0.5)
    const patch: HeightPatch = {
      col0: 7,
      row0: 4,
      cols: 2,
      rows: 2,
      heights: new Int16Array([300, -400, 500, -600]),
    }
    const after = applyHeightPatch(before, patch)
    const mesh = buildTerrainMesh(before)
    const expected = buildTerrainMesh(after)
    // Distinct, finite sentinels on forbidden destinations expose redundant writes
    // of the old value, without requiring a particular loop or typed-array API.
    for (let r = 0; r < before.rows; r++) {
      for (let c = 0; c < before.cols; c++) {
        const i = r * before.cols + c
        const dirty = c >= 7 && c <= 8 && r >= 4 && r <= 5
        const halo = c >= 6 && c <= 9 && r >= 3 && r <= 6
        for (let axis = 0; axis < 3; axis++) {
          const index = i * 3 + axis
          if (axis !== 1 || !dirty) {
            mesh.positions[index] = expected.positions[index] = 10000 + index
          }
          if (!halo) mesh.normals[index] = expected.normals[index] = -10000 - index
        }
      }
    }
    mesh.uvs.fill(12345)
    expected.uvs.fill(12345)
    const references = { ...mesh }

    updateTerrainMesh(after, mesh, patch)

    expect(mesh.positions).toEqual(expected.positions)
    expect(mesh.normals).toEqual(expected.normals)
    expect(mesh.uvs).toEqual(expected.uvs)
    expect(mesh.indices).toEqual(expected.indices)
    for (const name of ['positions', 'normals', 'uvs', 'indices'] as const) {
      expect(mesh[name]).toBe(references[name])
    }
  })

  test.each([
    ['left', -2, 3],
    ['right', 9, 3],
    ['above', 3, -2],
    ['below', 3, 9],
    ['diagonally outside', 9, 9],
  ] as const)('does not rewrite buffers for a patch wholly %s', (_name, col0, row0) => {
    const field = createTerrainField({ cols: 9, rows: 9 })
    const mesh = buildTerrainMesh(field)
    mesh.positions.fill(12345)
    mesh.normals.fill(-12345)
    mesh.uvs.fill(6789)
    const expected = {
      positions: mesh.positions.slice(),
      normals: mesh.normals.slice(),
      uvs: mesh.uvs.slice(),
      indices: mesh.indices.slice(),
    }
    const patch: HeightPatch = { col0, row0, cols: 2, rows: 2, heights: new Int16Array(4) }

    updateTerrainMesh(field, mesh, patch)

    expect(mesh).toEqual(expected)
    expect(patchUpdateRange(field, patch, 3)).toBeNull()
  })
})

describe('buildTerrainSkirt — the horizon seam', () => {
  /** Top/bottom Y of the ring position at index `i`. */
  function span(positions: Float32Array, i: number): { top: number; bottom: number } {
    return { top: positions[i * 2 * 3 + 1] ?? 0, bottom: positions[(i * 2 + 1) * 3 + 1] ?? 0 }
  }

  test('one quad per boundary sample, closing the ring', () => {
    const field = createTerrainField({ cols: 5, rows: 4, spacing: 1 })
    const skirt = buildTerrainSkirt(field)
    const perimeter = 2 * 4 + 2 * 3
    // The first ring position is repeated at the end, so the strip closes without
    // a special-cased final quad.
    expect(skirt.positions).toHaveLength((perimeter + 1) * 2 * 3)
    expect(skirt.indices).toHaveLength(perimeter * 6)
  })

  test('the top edge follows the terrain wherever the terrain is above the disc', () => {
    const field = rampField(1, 5, 5)
    const skirt = buildTerrainSkirt(field)
    // Ring position 0 is sample [0,0] (height 0), and the ramp's far edge is 4 m.
    // Position 4 is sample [4,0] — the top of the ramp.
    expect(span(skirt.positions, 4).top).toBeCloseTo(4, 5)
    expect(skirt.positions[4 * 2 * 3]).toBeCloseTo(4, 5)
  })

  test('the span brackets both the terrain edge and the horizon plane', () => {
    // The correctness argument: whichever of the two is higher, a sightline through
    // the rim crosses the curtain, because the curtain covers the rim's whole Y
    // range at the rim's own XZ. Asserted on an excavated edge and a raised one.
    const base = createTerrainField({ cols: 5, rows: 5, spacing: 1 })
    const dug = applyHeightPatch(
      base,
      flattenPatch(base, { minX: -1, minZ: -1, maxX: 1, maxZ: 5 }, -3) as never,
    )
    const skirt = buildTerrainSkirt(dug)
    const perimeter = 2 * 4 + 2 * 4
    for (let i = 0; i < perimeter; i++) {
      const { top, bottom } = span(skirt.positions, i)
      // Float32 storage rounds the plane itself, so the bracket is asserted to
      // within a rounding step rather than exactly.
      expect(top).toBeGreaterThan(HORIZON_PLANE_Y - 1e-6)
      expect(bottom).toBeLessThan(HORIZON_PLANE_Y)
      expect(bottom).toBeLessThan(top)
    }
  })

  test('flat ground at the datum still spans the disc, so the rim is never open', () => {
    // The punch in the horizon disc exists whenever there is a field at all, so
    // even an untouched field has a rim to close.
    const skirt = buildTerrainSkirt(createTerrainField({ cols: 5, rows: 5, spacing: 1 }))
    const { top, bottom } = span(skirt.positions, 0)
    expect(top).toBeCloseTo(0, 6)
    expect(bottom).toBeLessThan(HORIZON_PLANE_Y)
  })

  test('every ring position is on the field boundary', () => {
    const field = createTerrainField({ cols: 5, rows: 5, spacing: 2 })
    const skirt = buildTerrainSkirt(field)
    const perimeter = 2 * 4 + 2 * 4
    const maxX = 8
    const maxZ = 8
    for (let i = 0; i <= perimeter; i++) {
      const x = skirt.positions[i * 2 * 3] ?? 0
      const z = skirt.positions[i * 2 * 3 + 2] ?? 0
      const onEdge = x === 0 || x === maxX || z === 0 || z === maxZ
      expect(onEdge).toBe(true)
      // And the pair shares its XZ — the quad is vertical.
      expect(skirt.positions[(i * 2 + 1) * 3]).toBe(x)
      expect(skirt.positions[(i * 2 + 1) * 3 + 2]).toBe(z)
    }
  })

  test('a fine grid under a lot stops adding points and spaces them out instead', () => {
    const lot: Array<[number, number]> = [
      [0, 0],
      [20, 0],
      [20, 20],
      [0, 20],
    ]
    const ringAt = (spacing: number) =>
      skirtRing(createTerrainField({ cols: 2, rows: 2, spacing }), lot)
    expect(ringAt(0.5)).toHaveLength(320 * 2)

    const ring = ringAt(1e-4)
    expect(ring.length / 2).toBeLessThanOrEqual(65_536 + lot.length)
    // The last side is walked to its end: the ring still closes on its first corner.
    expect(ring.at(-2)).toBe(0)
    expect(ring.at(-1)).toBeCloseTo(0, 2)
  })

  test('normals point outward and lie in the horizontal plane', () => {
    const field = createTerrainField({ cols: 5, rows: 5, spacing: 1 })
    const skirt = buildTerrainSkirt(field)
    const cx = 2
    const cz = 2
    const perimeter = 2 * 4 + 2 * 4
    for (let i = 0; i < perimeter; i++) {
      const base = i * 2 * 3
      const x = skirt.positions[base] ?? 0
      const z = skirt.positions[base + 2] ?? 0
      const nx = skirt.normals[base] ?? 0
      const ny = skirt.normals[base + 1] ?? 0
      const nz = skirt.normals[base + 2] ?? 0
      expect(ny).toBe(0)
      expect(Math.hypot(nx, nz)).toBeCloseTo(1, 6)
      // Outward: the normal agrees with the direction away from the field centre.
      expect(nx * (x - cx) + nz * (z - cz)).toBeGreaterThan(0)
    }
  })

  test('updateTerrainSkirt rewrites in place and matches a full rebuild', () => {
    const before = createTerrainField({ cols: 9, rows: 9, spacing: 1 })
    const patch = flattenPatch(before, { minX: -1, minZ: -1, maxX: 2, maxZ: 2 }, 2.5)
    const after = applyHeightPatch(before, patch as never)

    const skirt = buildTerrainSkirt(before)
    const positions = skirt.positions
    updateTerrainSkirt(after, skirt)
    expect(skirt.positions).toBe(positions)

    const full = buildTerrainSkirt(after)
    expect(Array.from(skirt.positions)).toEqual(Array.from(full.positions))
  })

  test('a degenerate field yields no skirt rather than throwing', () => {
    const skirt = buildTerrainSkirt(createTerrainField({ cols: 1, rows: 1, spacing: 1 }))
    expect(skirt.positions).toHaveLength(0)
    expect(skirt.indices).toHaveLength(0)
  })
})

/**
 * The punch is what makes a pit visible: the horizon disc is a solid plate at
 * `HORIZON_PLANE_Y`, so without a hole in it every excavation is roofed over and
 * digging reads as no change at all. These assert the two properties the punch has
 * to hold — it covers the whole field, and it stays inside the rim the skirt closes.
 */
describe('terrainFootprint — the horizon punch', () => {
  test('the hole covers every interior sample of the field', () => {
    const field = createTerrainField({ cols: 9, rows: 9, spacing: 2 })
    const [[minX, minZ], , [maxX, maxZ]] = terrainFootprint(field) as [
      [number, number],
      [number, number],
      [number, number],
      [number, number],
    ]
    // A sample left outside the hole is a column of disc standing over the terrain
    // there — the exact "excavation capped by the horizon" failure.
    for (let row = 1; row < field.rows - 1; row++) {
      for (let col = 1; col < field.cols - 1; col++) {
        const x = field.origin[0] + col * field.spacing
        const z = field.origin[1] + row * field.spacing
        expect(x).toBeGreaterThan(minX)
        expect(x).toBeLessThan(maxX)
        expect(z).toBeGreaterThan(minZ)
        expect(z).toBeLessThan(maxZ)
      }
    }
  })

  test('the hole stays inside the rim, by half a cell on every side', () => {
    const field = createTerrainField({ cols: 5, rows: 7, spacing: 4 })
    const footprint = terrainFootprint(field)
    const half = field.spacing / 2
    const edgeMinX = field.origin[0]
    const edgeMinZ = field.origin[1]
    const edgeMaxX = field.origin[0] + (field.cols - 1) * field.spacing
    const edgeMaxZ = field.origin[1] + (field.rows - 1) * field.spacing
    // Inset, never outset. Punching *wider* than the terrain edge would open a gap
    // the skirt does not span — the skirt's curtain sits at the rim's exact XZ, so
    // it can only close a hole that stops at or inside that rim.
    expect(footprint).toEqual([
      [edgeMinX + half, edgeMinZ + half],
      [edgeMaxX - half, edgeMinZ + half],
      [edgeMaxX - half, edgeMaxZ - half],
      [edgeMinX + half, edgeMaxZ - half],
    ])
  })

  test('every skirt ring position lies outside the punched hole', () => {
    // The overlap that stops the z-fight, stated as the invariant that matters:
    // the curtain is always on the disc side of the hole's edge, so there is a band
    // of doubled coverage rather than two coplanar edges fighting along the rim.
    const field = rampField(0.4, 9, 9, 1)
    const skirt = buildTerrainSkirt(field)
    const [[minX, minZ], , [maxX, maxZ]] = terrainFootprint(field) as [
      [number, number],
      [number, number],
      [number, number],
      [number, number],
    ]
    const count = skirt.positions.length / 3
    expect(count).toBeGreaterThan(0)
    for (let index = 0; index < count; index++) {
      const x = skirt.positions[index * 3] as number
      const z = skirt.positions[index * 3 + 2] as number
      const outside = x <= minX || x >= maxX || z <= minZ || z >= maxZ
      expect(outside).toBe(true)
    }
  })

  test('an off-grid origin carries through, so the punch is not centred on assumption', () => {
    const base = createTerrainField({ cols: 5, rows: 5, spacing: 1 })
    const field: TerrainField = { ...base, origin: [17.5, -3.25] }
    const footprint = terrainFootprint(field)
    expect(footprint[0]).toEqual([18, -2.75])
    expect(footprint[2]).toEqual([21, 0.25])
  })

  test('a degenerate field yields an inverted footprint rather than throwing', () => {
    // 1×1 has no cells, so min crosses max. The renderer only punches when there is
    // a grid to punch, and `ShapeGeometry` tolerates it — worth pinning that this
    // returns rather than throws, since it is reachable from a malformed import.
    const footprint = terrainFootprint(createTerrainField({ cols: 1, rows: 1, spacing: 1 }))
    expect(footprint).toHaveLength(4)
    expect(footprint[0]![0]).toBeGreaterThan(footprint[1]![0])
  })
})

describe('the lot block — a skirt along the property line', () => {
  test('a huge virtual field uses its height bounds without scanning empty space', () => {
    const field: TerrainField = {
      origin: [0, 0],
      cols: 20_001,
      rows: 20_001,
      spacing: 0.5,
      step: 0.01,
      heights: new Int16Array(0),
      heightBounds: [-12, 3],
      readHeightAt: () => {
        throw new Error('Sparse lot scanned for its skirt floor')
      },
    }
    expect(terrainBlockBase(field)).toBe(-13)
  })

  // A dented lot inside a 21 x 21 m field on a 10% grade, wound clockwise on
  // purpose: the ring must come out in the field perimeter's own direction.
  const lot: [number, number][] = [
    [2, 2],
    [2, 18],
    [10, 14],
    [18, 18],
    [18, 2],
  ]
  const field = rampField(0.1, 21, 21, 1)

  test('the ring walks the lot the perimeter’s way round, a point at least every half cell', () => {
    const ring = skirtRing(field, lot)
    let area = 0
    const n = ring.length / 2
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n
      area +=
        (ring[i * 2] ?? 0) * (ring[j * 2 + 1] ?? 0) - (ring[j * 2] ?? 0) * (ring[i * 2 + 1] ?? 0)
      const step = Math.hypot(
        (ring[j * 2] ?? 0) - (ring[i * 2] ?? 0),
        (ring[j * 2 + 1] ?? 0) - (ring[i * 2 + 1] ?? 0),
      )
      expect(step).toBeLessThanOrEqual(field.spacing / 2 + 1e-6)
    }
    expect(area).toBeGreaterThan(0)
    expect(
      skirtRing(field, [
        [0, 0],
        [1, 1],
      ]),
    ).toHaveLength(0)
  })

  test('its top lies on the ground, its bottom on one flat base under the lowest point', () => {
    const skirt = buildTerrainSkirt(field, skirtRing(field, lot))
    const base = terrainBlockBase(field)
    expect(base).toBeLessThanOrEqual(HORIZON_PLANE_Y - SKIRT_DROP + 1e-6)
    const count = skirt.positions.length / 6
    for (let i = 0; i < count; i++) {
      const top = i * 6
      const x = skirt.positions[top] ?? 0
      const z = skirt.positions[top + 2] ?? 0
      expect(skirt.positions[top + 1] ?? 0).toBeCloseTo(heightAt(field, x, z), 4)
      expect(skirt.positions[top + 4] ?? 0).toBeCloseTo(base, 5)
      expect(skirt.positions[top + 4] ?? 0).toBeLessThan(skirt.positions[top + 1] ?? 0)
    }
    // thicker uphill: the edge's depth follows the grade
    const depthAt = (i: number) =>
      (skirt.positions[i * 6 + 1] ?? 0) - (skirt.positions[i * 6 + 4] ?? 0)
    const xs = Array.from({ length: count }, (_, i) => skirt.positions[i * 6] ?? 0)
    const low = xs.indexOf(Math.min(...xs))
    const high = xs.indexOf(Math.max(...xs))
    expect(depthAt(high) - depthAt(low)).toBeCloseTo(1.6, 1)
  })

  test('faces point out of the lot, and a sculpt rewrite matches a rebuild', () => {
    const ring = skirtRing(field, lot)
    const skirt = buildTerrainSkirt(field, ring)
    const n = ring.length / 2
    let cx = 0
    let cz = 0
    for (let i = 0; i < n; i++) {
      cx += (ring[i * 2] ?? 0) / n
      cz += (ring[i * 2 + 1] ?? 0) / n
    }
    // on the straight west edge (x = 2) the normal is -x
    const west = Array.from({ length: n }, (_, i) => i).find(
      (i) => ring[i * 2] === 2 && (ring[i * 2 + 1] ?? 0) > 4 && (ring[i * 2 + 1] ?? 0) < 16,
    ) as number
    expect(skirt.normals[west * 6] ?? 0).toBeCloseTo(-1, 5)
    expect(cx).toBeGreaterThan(2)

    const patch = flattenPatch(field, { minX: 6, minZ: 6, maxX: 14, maxZ: 14 }, -2) as HeightPatch
    const dug = applyHeightPatch(field, patch)
    updateTerrainSkirt(dug, skirt)
    expect(Array.from(skirt.positions)).toEqual(Array.from(buildTerrainSkirt(dug, ring).positions))
  })

  test('a dab re-reads the ring points in its rectangle alone, and leaves a full rewrite’s buffers', () => {
    const ring = skirtRing(field, lot)
    const skirt = buildTerrainSkirt(field, ring)
    // Raised ground over the lot's west edge: the block's base (its lowest point) does not move.
    const bounds = { minX: 0, minZ: 5, maxX: 5, maxZ: 9 }
    const raised = applyHeightPatch(field, flattenPatch(field, bounds, 3) as HeightPatch)
    const before = Array.from(skirt.positions)
    const range = updateTerrainSkirt(raised, skirt, {
      minX: bounds.minX - 1,
      minZ: bounds.minZ - 1,
      maxX: bounds.maxX + 1,
      maxZ: bounds.maxZ + 1,
    })
    expect(Array.from(skirt.positions)).toEqual(
      Array.from(buildTerrainSkirt(raised, ring).positions),
    )
    expect(Array.from(skirt.normals)).toEqual(Array.from(buildTerrainSkirt(raised, ring).normals))
    // The points on the west edge between z 4 and 10, of a ring of some hundred and thirty.
    const moved = before.flatMap((value, index) =>
      value === skirt.positions[index] ? [] : [index],
    )
    expect(moved.length).toBeGreaterThan(0)
    expect(range).not.toBeNull()
    expect(range?.start).toBeLessThanOrEqual(moved[0] as number)
    expect((range?.start ?? 0) + (range?.count ?? 0)).toBeGreaterThan(moved.at(-1) as number)
    expect(range?.count).toBeLessThan(skirt.positions.length / 5)
    // A dab away from the property line touches no point of it.
    expect(updateTerrainSkirt(raised, skirt, { minX: 8, minZ: 6, maxX: 12, maxZ: 10 })).toBeNull()
  })

  test('a dab that lowers the block’s base moves every bottom vertex: the whole skirt is rewritten', () => {
    const ring = skirtRing(field, lot)
    const skirt = buildTerrainSkirt(field, ring)
    const bounds = { minX: 6, minZ: 6, maxX: 14, maxZ: 12 }
    const dug = applyHeightPatch(field, flattenPatch(field, bounds, -2) as HeightPatch)
    const range = updateTerrainSkirt(dug, skirt, bounds)
    expect(range).toEqual({ start: 0, count: skirt.positions.length })
    expect(Array.from(skirt.positions)).toEqual(Array.from(buildTerrainSkirt(dug, ring).positions))
  })
})
