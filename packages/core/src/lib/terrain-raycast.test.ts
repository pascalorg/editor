import { describe, expect, test } from 'bun:test'
import {
  applyHeightPatch,
  createTerrainField,
  flattenPatch,
  heightAt,
  type TerrainField,
} from './terrain-field'
import { raycastTerrain } from './terrain-raycast'

/** A field sloping up along +X at `grade` (rise per metre). */
function ramp(grade: number, cols = 33, rows = 33, spacing = 1): TerrainField {
  const field = createTerrainField({ cols, rows, spacing, step: 0.01 })
  const heights = new Int16Array(cols * rows)
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      heights[r * cols + c] = Math.round((c * spacing * grade) / field.step)
    }
  }
  return { ...field, heights }
}

describe('raycastTerrain — flat ground', () => {
  test('a straight-down ray hits Y=0 at its own XZ', () => {
    const field = createTerrainField({ cols: 33, rows: 33, spacing: 1 })
    const hit = raycastTerrain(field, [5, 10, 7], [0, -1, 0])
    expect(hit).not.toBeNull()
    expect(hit?.x).toBeCloseTo(5, 6)
    expect(hit?.z).toBeCloseTo(7, 6)
    expect(hit?.y).toBeCloseTo(0, 6)
    expect(hit?.t).toBeCloseTo(10, 5)
  })

  test('t is in units of the direction vector, matching Ray.at', () => {
    const field = createTerrainField({ cols: 33, rows: 33, spacing: 1 })
    // Direction of length 2 -> t should be half the distance travelled.
    const hit = raycastTerrain(field, [5, 10, 5], [0, -2, 0])
    expect(hit?.t).toBeCloseTo(5, 5)
  })

  test('agrees with the flat-plane solve it replaces', () => {
    const field = createTerrainField({ cols: 65, rows: 65, spacing: 0.5 })
    // Field spans 0..32 in X and Z; the flat-plane hit must land inside it for
    // the two to be comparable at all.
    const origin: [number, number, number] = [3, 12, 4]
    const dir: [number, number, number] = [0.4, -1, 0.25]
    const hit = raycastTerrain(field, origin, dir)
    // The legacy solve: t = -oy / dy.
    const tPlane = -origin[1] / dir[1]
    expect(hit?.t).toBeCloseTo(tPlane, 4)
    expect(hit?.x).toBeCloseTo(origin[0] + dir[0] * tPlane, 4)
    expect(hit?.z).toBeCloseTo(origin[2] + dir[2] * tPlane, 4)
  })
})

describe('raycastTerrain — slopes', () => {
  test('hits the analytic point on a 1:1 ramp', () => {
    // Ground: y = x. Ray from (0, 4, 5) heading +X and down at 45°: y = 4 - x.
    // Intersection where x = 4 - x -> x = 2, y = 2.
    const hit = raycastTerrain(ramp(1), [0, 4, 5], [1, -1, 0])
    expect(hit).not.toBeNull()
    expect(hit?.x).toBeCloseTo(2, 4)
    expect(hit?.y).toBeCloseTo(2, 4)
    expect(hit?.z).toBeCloseTo(5, 6)
  })

  test('the hit is on the surface — y equals the field height there', () => {
    const field = ramp(0.3, 65, 65, 0.5)
    const hit = raycastTerrain(field, [2, 9, 3], [0.7, -1, 0.3])
    expect(hit).not.toBeNull()
    // The defining property: the returned point lies on the surface.
    expect(hit?.y).toBeCloseTo(heightAt(field, hit?.x ?? 0, hit?.z ?? 0), 6)
  })

  test('a downhill ray does NOT report the flat-plane answer', () => {
    // This is the bug the function exists to fix: on a slope, the flat solve
    // lands at a different XZ than the real surface hit.
    const field = ramp(0.5, 65, 65, 0.5)
    const origin: [number, number, number] = [1, 8, 1]
    const dir: [number, number, number] = [1, -1, 0]
    const hit = raycastTerrain(field, origin, dir)
    const tPlane = -origin[1] / dir[1]
    const xPlane = origin[0] + dir[0] * tPlane
    expect(Math.abs((hit?.x ?? 0) - xPlane)).toBeGreaterThan(1)
  })

  test('does not step over a single-cell spike', () => {
    // One raised sample in an otherwise flat field. A ray aimed to pass just
    // above the flat ground must hit the spike, not the ground beyond it.
    const base = createTerrainField({ cols: 33, rows: 33, spacing: 1 })
    const heights = new Int16Array(base.heights)
    heights[16 * 33 + 16] = 500 // 5 m at step 0.01
    const field: TerrainField = { ...base, heights }
    // Sample [16,16] is at world (16, 16). Come in low from -X at that Z.
    const hit = raycastTerrain(field, [10, 2.4, 16], [1, -0.05, 0])
    expect(hit).not.toBeNull()
    // Must land on the spike's rising flank, well before the far side.
    expect(hit?.x).toBeLessThan(16)
    expect(hit?.x).toBeGreaterThan(11)
    expect(hit?.y).toBeGreaterThan(1)
  })
})

describe('raycastTerrain — misses and edges', () => {
  test('returns null for a ray pointing away from the field', () => {
    const field = createTerrainField({ cols: 33, rows: 33, spacing: 1 })
    expect(raycastTerrain(field, [5, 10, 5], [0, 1, 0])).toBeNull()
  })

  test('returns null when the ray misses the field in XZ', () => {
    const field = createTerrainField({ cols: 33, rows: 33, spacing: 1 })
    // Field spans x,z in [0,32]. Straight down at x = -50 is outside.
    expect(raycastTerrain(field, [-50, 10, -50], [0, -1, 0])).toBeNull()
  })

  test('a ray from outside still hits when it crosses the field', () => {
    const field = createTerrainField({ cols: 33, rows: 33, spacing: 1 })
    const hit = raycastTerrain(field, [-20, 5, 16], [1, -0.2, 0])
    expect(hit).not.toBeNull()
    expect(hit?.x).toBeGreaterThanOrEqual(0)
    expect(hit?.y).toBeCloseTo(0, 5)
  })

  test('a zero-length direction returns null instead of looping', () => {
    const field = createTerrainField({ cols: 33, rows: 33, spacing: 1 })
    expect(raycastTerrain(field, [5, 10, 5], [0, 0, 0])).toBeNull()
  })

  test('a horizontal ray inside the field terminates', () => {
    const field = createTerrainField({ cols: 129, rows: 129, spacing: 0.5 })
    const hit = raycastTerrain(field, [1, 5, 1], [1, 0, 0])
    expect(hit).toBeNull()
  })

  test('a ray fired upward from underground finds the surface above it', () => {
    const field = ramp(0.4, 33, 33, 1)
    const hit = raycastTerrain(field, [10, -2, 10], [0, 1, 0])
    expect(hit).not.toBeNull()
    expect(hit?.y).toBeCloseTo(4, 4)
    expect(hit?.x).toBeCloseTo(10, 6)
  })

  test('a downward ray from underground misses — there is no surface below it', () => {
    const field = ramp(0.4, 33, 33, 1)
    expect(raycastTerrain(field, [10, -2, 10], [0, -1, 0])).toBeNull()
  })

  test('an origin exactly on the surface hits at t = 0', () => {
    const field = ramp(0.5, 33, 33, 1)
    // Ground at x = 10 is 5 m.
    const hit = raycastTerrain(field, [10, 5, 10], [0, -1, 0])
    expect(hit?.t).toBeCloseTo(0, 6)
    expect(hit?.y).toBeCloseTo(5, 5)
  })

  test('respects a non-zero field origin', () => {
    const field: TerrainField = {
      ...createTerrainField({ cols: 33, rows: 33, spacing: 1 }),
      origin: [100, 200],
    }
    // Inside the shifted field.
    expect(raycastTerrain(field, [110, 5, 210], [0, -1, 0])).not.toBeNull()
    // Where the field used to be.
    expect(raycastTerrain(field, [10, 5, 10], [0, -1, 0])).toBeNull()
  })
})

describe('raycastTerrain — consistency with the write path', () => {
  test('picks up a flattened pad immediately after applyHeightPatch', () => {
    const before = ramp(0.5, 33, 33, 1)
    const patch = flattenPatch(before, { minX: 8, minZ: 8, maxX: 14, maxZ: 14 }, 3)
    expect(patch).not.toBeNull()
    const after = applyHeightPatch(before, patch as never)

    const hitBefore = raycastTerrain(before, [11, 20, 11], [0, -1, 0])
    const hitAfter = raycastTerrain(after, [11, 20, 11], [0, -1, 0])
    expect(hitBefore?.y).toBeCloseTo(5.5, 5)
    expect(hitAfter?.y).toBeCloseTo(3, 5)
  })
})

describe('raycastTerrain — first contact on the rendered triangles', () => {
  const ridge = createTerrainField({ cols: 33, rows: 33, spacing: 1, step: 0.01 })
  ridge.heights[16 * 33 + 16] = 100

  test('finds the rising face even when both crossings fit between half-cell probes', () => {
    // At z = 15.95 the section rises from x = 15.05 to 16, stays at
    // 0.95 to x = 16.05 and falls to zero at 17. At y = 0.90 the two
    // roots are 0.70 and 0.85. Both probes at 0.50 and 1.00 are above it.
    for (let cm = 31; cm <= 94; cm++) {
      const y = cm / 100
      const hit = raycastTerrain(ridge, [15.25, y, 15.95], [1, 0, 0])
      expect(hit?.t).toBeCloseTo(y - 0.2, 9)
      expect(hit?.x).toBeCloseTo(15.05 + y, 9)
    }
  })

  test('keeps the ray parameter for reverse, grazing, inside and scaled rays', () => {
    expect(raycastTerrain(ridge, [15.25, 0.9, 15.95], [2, 0, 0])?.t).toBeCloseTo(0.35, 10)
    expect(raycastTerrain(ridge, [16, 0.9, 15.95], [1, 0, 0])?.t).toBeCloseTo(0.1, 10)
    expect(raycastTerrain(ridge, [17, 0.95, 15.95], [-1, 0, 0])?.t).toBeCloseTo(0.95, 10)
    expect(raycastTerrain(ridge, [15, 0.951, 15.95], [1, 0, 0])).toBeNull()
    expect(raycastTerrain(ridge, [17, 1, 17], [-1, 0, -1])?.t).toBe(1)
  })

  test('crosses the diagonal twice within one cell and follows a shared edge', () => {
    const field = createTerrainField({ cols: 2, rows: 2, spacing: 1, step: 0.01 })
    field.heights.set([-10, 10, 10, -10])
    expect(raycastTerrain(field, [0, 0.09, 0], [1, 0, 1])?.t).toBeCloseTo(0.475, 10)
    expect(raycastTerrain(field, [1, 0.09, 1], [-1, 0, -1])?.t).toBeCloseTo(0.475, 10)
    expect(raycastTerrain(field, [-1, 0.1, 2], [1, 0, -1])?.t).toBe(1)
  })

  test('uses the current step even if the sample buffer is shared', () => {
    const field = createTerrainField({ cols: 3, rows: 2, spacing: 0.25, step: 0.003 })
    field.heights.set([0, 100, 0, 0, 100, 0])
    expect(raycastTerrain(field, [0, 0.9, 0], [1, 0, 0])).toBeNull()
    const rescaled = { ...field, step: 0.01 }
    expect(raycastTerrain(rescaled, [0, 0.9, 0], [1, 0, 0])?.t).toBeCloseTo(0.225, 10)
  })

  test('distinguishes a nearly parallel hit from a coplanar start', () => {
    const flat = createTerrainField({ cols: 8, rows: 2, spacing: 1 })
    expect(raycastTerrain(flat, [0, 1e-12, 0], [1, -2e-13, 0])?.t).toBeCloseTo(5, 9)
    expect(raycastTerrain(flat, [0, 1e-12, 0], [1, 0, 0])).toBeNull()
  })

  test('crosses a long strip beyond the old step limit and rejects incomplete grids', () => {
    const field = createTerrainField({ cols: 5001, rows: 2, spacing: 0.25, step: 0.003 })
    field.heights[5000] = 2
    expect(raycastTerrain(field, [0, 0.003, 0], [1, 0, 0])?.t).toBeCloseTo(1249.875, 9)
    expect(
      raycastTerrain(
        { ...field, rows: 1, heights: field.heights.slice(0, 5001) },
        [1, 1, 0],
        [0, -1, 0],
      ),
    ).toBeNull()
    expect(raycastTerrain(field, [0, 1, 0], [Number.NaN, -1, 0])).toBeNull()
  })

  test('touches a zero-height diagonal between two negative triangles', () => {
    const field = createTerrainField({ cols: 2, rows: 2, spacing: 1, step: 0.01 })
    field.heights.set([-1, 0, 0, -1])
    expect(raycastTerrain(field, [0, 0, 0.25], [1, 0, 0])?.t).toBe(0.75)
    expect(raycastTerrain(field, [1, 0, 0.25], [-1, 0, 0])?.t).toBe(0.25)
    expect(raycastTerrain(field, [0, 1e-12, 0.25], [1, 0, 0])).toBeNull()
    // The two endpoints have opposite signs and cancel exactly in sample units.
    const sloped = { ...field, heights: new Int16Array([-10, 3, -5, -10]) }
    expect(raycastTerrain(sloped, [0, 0, 0.375], [1, 0, 0])?.t).toBe(0.625)
  })

  test('hits a shared vertex when the two edge times differ by roundoff', () => {
    const field = createTerrainField({ cols: 33, rows: 33, spacing: 0.75, step: 0.01 })
    field.heights.fill(-10)
    field.heights[16 * 33 + 16] = 0
    expect(raycastTerrain(field, [11, 0, 13], [1, 0, -1])?.t).toBeCloseTo(1, 12)
    expect(raycastTerrain(field, [11, 0, 13.000001], [1, 0, -1])).toBeNull()
  })

  test('recognizes a vertex at entry even when spacing does not divide back exactly', () => {
    for (const offset of [0, 1_000_000]) {
      const field = createTerrainField({ origin: [offset, offset], cols: 9, rows: 9, spacing: 0.1 })
      field.heights.fill(-100)
      field.heights[3 * field.cols + 3] = 0
      field.heights[3] = 0
      const p = offset + 3 * field.spacing
      expect(heightAt(field, p, p)).toBe(0)
      expect(raycastTerrain(field, [p, 0, p], [1, 0, 0])?.t).toBe(0)
      expect(raycastTerrain(field, [p, 0, p], [0, 1, 0])?.t).toBe(0)
      expect(raycastTerrain(field, [p, 0, offset - 1], [0, 0, 1])?.t).toBe(1)
      expect(raycastTerrain(field, [p + 1e-6, 0, p], [1, 0, 0])).toBeNull()
    }
  })
})
