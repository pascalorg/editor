import { refuse } from '../agent-tools/refusal'
import type { TerrainBreakNode } from '../schema/nodes/terrain-break'
import { pointInPolygon, segmentsIntersect } from './polygon-relations'
import {
  AABB_PAD,
  cross,
  edgesOf,
  type LineCacheEntry,
  lineCacheEntry,
  type Point,
  pointInTriangleCoords,
  segmentsIntersectCoords,
  type TerrainBreakSide,
  terrainBreakIsClosed,
} from './terrain-break-line'
import {
  evaluateNumericBreakSide,
  terrainBreakSideAt,
  terrainBreakSideAtEntry,
} from './terrain-breaks'
import type { TerrainField } from './terrain-field'

function planeHeight(points: Point[], heights: number[], x: number, z: number): number {
  const [a, b, c] = points as [Point, Point, Point]
  const [ha, hb, hc] = heights as [number, number, number]
  const det = cross(a, b, c)
  return (
    ha +
    ((hb - ha) * ((x - a[0]) * (c[1] - a[1]) - (z - a[1]) * (c[0] - a[0])) +
      (hc - ha) * ((b[0] - a[0]) * (z - a[1]) - (b[1] - a[1]) * (x - a[0]))) /
      det
  )
}

function triangleAvoidsBreaks(points: Point[], breaks: readonly TerrainBreakNode[]): boolean {
  const first = points[0]
  if (!first) return false
  return breaks.every((boundary) => {
    if (
      !terrainBreakIsClosed(boundary) ||
      terrainBreakSideAt(boundary, first[0], first[1]) === 'left'
    )
      return true
    const corner = boundary.line[0]
    if (corner && pointInPolygon(corner, points)) return false
    return points.every((a, i) => {
      const b = points[(i + 1) % points.length]
      return b && !edgesOf(boundary).some(([c, d]) => segmentsIntersect(a, b, c, d))
    })
  })
}

/** Extend the nearest wholly same-region source triangle, never a straddling triangle. */
export function isolatedTerrainPlane(
  field: TerrainField,
  accepts: (x: number, z: number) => boolean,
  x: number,
  z: number,
  sample?: (col: number, row: number) => number,
  breaks: readonly TerrainBreakNode[] = [],
): ((x: number, z: number) => number) | null {
  if (field.cols < 2 || field.rows < 2) return null
  const read = sample ?? ((col, row) => (field.heights[row * field.cols + col] ?? 0) * field.step)
  const u = Math.max(0, Math.min(field.cols - 1, (x - field.origin[0]) / field.spacing))
  const v = Math.max(0, Math.min(field.rows - 1, (z - field.origin[1]) / field.spacing))
  const col = Math.min(field.cols - 2, Math.floor(u))
  const row = Math.min(field.rows - 2, Math.floor(v))
  const point = (c: number, r: number): Point => [
    field.origin[0] + c * field.spacing,
    field.origin[1] + r * field.spacing,
  ]
  const containing: [number, number][] =
    u - col + v - row <= 1
      ? [
          [col, row],
          [col + 1, row],
          [col, row + 1],
        ]
      : [
          [col + 1, row + 1],
          [col, row + 1],
          [col + 1, row],
        ]
  const original = containing.map(([c, r]) => point(c, r))
  if (original.every(([px, pz]) => accepts(px, pz)) && triangleAvoidsBreaks(original, breaks)) {
    const heights = containing.map(([c, r]) => read(c, r))
    return (px, pz) => planeHeight(original, heights, px, pz)
  }
  for (let radius = 0; radius <= 32; radius++) {
    let best: { points: Point[]; indices: [number, number][]; distance: number } | undefined
    for (let r = Math.max(0, row - radius); r <= Math.min(field.rows - 2, row + radius); r++) {
      for (let c = Math.max(0, col - radius); c <= Math.min(field.cols - 2, col + radius); c++) {
        if (radius > 0 && Math.max(Math.abs(c - col), Math.abs(r - row)) !== radius) continue
        const triangles: [number, number][][] = [
          [
            [c, r],
            [c + 1, r],
            [c, r + 1],
          ],
          [
            [c + 1, r + 1],
            [c, r + 1],
            [c + 1, r],
          ],
        ]
        for (const indices of triangles) {
          const points = indices.map(([pc, pr]) => point(pc, pr))
          if (!points.every(([px, pz]) => accepts(px, pz)) || !triangleAvoidsBreaks(points, breaks))
            continue
          const distance = points.reduce((sum, [px, pz]) => sum + (px - x) ** 2 + (pz - z) ** 2, 0)
          if (!best || distance < best.distance) best = { points, indices, distance }
        }
      }
    }
    if (best) {
      const points = best.points
      const heights = best.indices.map(([c, r]) => read(c, r))
      return (px, pz) => planeHeight(points, heights, px, pz)
    }
  }
  return null
}

function triangleAvoidsEntries(
  t0x: number,
  t0z: number,
  t1x: number,
  t1z: number,
  t2x: number,
  t2z: number,
  overlappingClosed: ReadonlyArray<{ boundary: TerrainBreakNode; entry: LineCacheEntry }>,
): boolean {
  if (overlappingClosed.length === 0) return true
  let tMinX = t0x < t1x ? t0x : t1x
  if (t2x < tMinX) tMinX = t2x
  let tMaxX = t0x > t1x ? t0x : t1x
  if (t2x > tMaxX) tMaxX = t2x
  let tMinZ = t0z < t1z ? t0z : t1z
  if (t2z < tMinZ) tMinZ = t2z
  let tMaxZ = t0z > t1z ? t0z : t1z
  if (t2z > tMaxZ) tMaxZ = t2z
  const padMinX = tMinX - AABB_PAD
  const padMaxX = tMaxX + AABB_PAD
  const padMinZ = tMinZ - AABB_PAD
  const padMaxZ = tMaxZ + AABB_PAD

  for (let bi = 0; bi < overlappingClosed.length; bi += 1) {
    const { boundary, entry } = overlappingClosed[bi]!
    if (
      padMaxX < entry.minX ||
      padMinX > entry.maxX ||
      padMaxZ < entry.minZ ||
      padMinZ > entry.maxZ
    ) {
      continue
    }
    if (terrainBreakSideAtEntry(entry, boundary, t0x, t0z) === 'left') continue
    const coords = entry.coords
    if (coords.length >= 2) {
      const cx = coords[0]!
      const cz = coords[1]!
      if (
        cx >= padMinX &&
        cx <= padMaxX &&
        cz >= padMinZ &&
        cz <= padMaxZ &&
        pointInTriangleCoords(cx, cz, t0x, t0z, t1x, t1z, t2x, t2z)
      ) {
        return false
      }
    }
    const ed = entry.edgeData
    for (let i = 0; i < ed.length; i += 8) {
      if (
        ed[i + 5]! < padMinX ||
        ed[i + 4]! > padMaxX ||
        ed[i + 7]! < padMinZ ||
        ed[i + 6]! > padMaxZ
      ) {
        continue
      }
      const ax = ed[i]!
      const az = ed[i + 1]!
      const bx = ed[i + 2]!
      const bz = ed[i + 3]!
      if (
        segmentsIntersectCoords(t0x, t0z, t1x, t1z, ax, az, bx, bz) ||
        segmentsIntersectCoords(t1x, t1z, t2x, t2z, ax, az, bx, bz) ||
        segmentsIntersectCoords(t2x, t2z, t0x, t0z, ax, az, bx, bz)
      ) {
        return false
      }
    }
  }
  return true
}

/**
 * Which of a grid's triangles the search of `isolatedTerrainPlane` may take, for one region:
 * triangle `2 * (row * (cols - 1) + col) + t` (t = 0 the lower, 1 the upper one of a cell) has
 * all its corners accepted and avoids the breaks. It is a property of the grid, the breaks and
 * the region alone, so one table serves every read in that region.
 */
export function isolatedTriangleFlags(
  field: TerrainField,
  accepts: (x: number, z: number) => boolean,
  breaks: readonly TerrainBreakNode[],
): Uint8Array {
  const cols = field.cols - 1
  const rows = field.rows - 1
  if (cols <= 0 || rows <= 0) return new Uint8Array(0)
  const flags = new Uint8Array(cols * rows * 2)
  const accepted = new Uint8Array(field.cols * field.rows)
  const ox = field.origin[0]
  const oz = field.origin[1]
  const spacing = field.spacing
  for (let r = 0; r < field.rows; r++) {
    const pz = oz + r * spacing
    const rowOff = r * field.cols
    for (let c = 0; c < field.cols; c++) {
      accepted[rowOff + c] = accepts(ox + c * spacing, pz) ? 1 : 0
    }
  }

  const fx1 = ox + cols * spacing
  const fz1 = oz + rows * spacing
  const overlappingClosed: Array<{ boundary: TerrainBreakNode; entry: LineCacheEntry }> = []
  for (let i = 0; i < breaks.length; i += 1) {
    const boundary = breaks[i]!
    const entry = lineCacheEntry(boundary.line)
    if (!entry.isClosed) continue
    if (
      fx1 < entry.minX - AABB_PAD ||
      ox > entry.maxX + AABB_PAD ||
      fz1 < entry.minZ - AABB_PAD ||
      oz > entry.maxZ + AABB_PAD
    ) {
      continue
    }
    overlappingClosed.push({ boundary, entry })
  }

  if (overlappingClosed.length === 0) {
    for (let r = 0; r < rows; r++) {
      const r0 = r * field.cols
      const r1 = (r + 1) * field.cols
      for (let c = 0; c < cols; c++) {
        const a00 = accepted[r0 + c] === 1
        const a10 = accepted[r0 + c + 1] === 1
        const a01 = accepted[r1 + c] === 1
        const a11 = accepted[r1 + c + 1] === 1
        const base = 2 * (r * cols + c)
        if (a00 && a10 && a01) flags[base] = 1
        if (a11 && a01 && a10) flags[base + 1] = 1
      }
    }
    return flags
  }

  for (let r = 0; r < rows; r++) {
    const r0 = r * field.cols
    const r1 = (r + 1) * field.cols
    const z0 = oz + r * spacing
    const z1 = oz + (r + 1) * spacing
    for (let c = 0; c < cols; c++) {
      const a00 = accepted[r0 + c] === 1
      const a10 = accepted[r0 + c + 1] === 1
      const a01 = accepted[r1 + c] === 1
      const a11 = accepted[r1 + c + 1] === 1
      const base = 2 * (r * cols + c)
      const x0 = ox + c * spacing
      const x1 = ox + (c + 1) * spacing
      if (a00 && a10 && a01 && triangleAvoidsEntries(x0, z0, x1, z0, x0, z1, overlappingClosed)) {
        flags[base] = 1
      }
      if (a11 && a01 && a10 && triangleAvoidsEntries(x1, z1, x0, z1, x1, z0, overlappingClosed)) {
        flags[base + 1] = 1
      }
    }
  }
  return flags
}

/**
 * `isolatedTerrainPlane` read from a table of the triangles it may take (see
 * `isolatedTriangleFlags`): the same triangle, in the same order of search and tie-break, so the
 * same plane, without testing a triangle against the breaks again.
 */
function triangleCoords(
  c: number,
  r: number,
  upper: boolean,
): [number, number, number, number, number, number] {
  return upper ? [c + 1, r + 1, c, r + 1, c + 1, r] : [c, r, c + 1, r, c, r + 1]
}

function findIsolatedTriangleFlagged(
  field: TerrainField,
  flags: Uint8Array,
  x: number,
  z: number,
): number {
  if (field.cols < 2 || field.rows < 2) return -1
  const ox = field.origin[0]
  const oz = field.origin[1]
  const s = field.spacing
  const u = Math.max(0, Math.min(field.cols - 1, (x - ox) / s))
  const v = Math.max(0, Math.min(field.rows - 1, (z - oz) / s))
  const col = Math.min(field.cols - 2, Math.floor(u))
  const row = Math.min(field.rows - 2, Math.floor(v))
  const cols = field.cols - 1
  const lower = u - col + v - row <= 1
  const directIdx = 2 * (row * cols + col) + (lower ? 0 : 1)
  if (flags[directIdx] === 1) return directIdx
  for (let radius = 0; radius <= 32; radius++) {
    let bestIdx = -1
    let bestDist = 0
    const take = (c: number, r: number) => {
      const base = 2 * (r * cols + c)
      const lowerAccepted = flags[base] === 1
      const upperAccepted = flags[base + 1] === 1
      if (!lowerAccepted && !upperAccepted) return
      const dx0 = ox + c * s - x
      const dx1 = ox + (c + 1) * s - x
      const dz0 = oz + r * s - z
      const dz1 = oz + (r + 1) * s - z
      const d10 = dx1 * dx1 + dz0 * dz0
      const d01 = dx0 * dx0 + dz1 * dz1
      if (lowerAccepted) {
        let distance = 0
        distance += dx0 * dx0 + dz0 * dz0
        distance += d10
        distance += d01
        if (bestIdx < 0 || distance < bestDist) {
          bestIdx = base
          bestDist = distance
        }
      }
      if (upperAccepted) {
        let distance = 0
        distance += dx1 * dx1 + dz1 * dz1
        distance += d01
        distance += d10
        if (bestIdx < 0 || distance < bestDist) {
          bestIdx = base + 1
          bestDist = distance
        }
      }
    }
    // The cells at exactly this Chebyshev radius, in the order a row-by-row scan of the square
    // meets them: the whole row at the top and bottom of the ring, its two ends between.
    const rowLo = Math.max(0, row - radius)
    const rowHi = Math.min(field.rows - 2, row + radius)
    const colLo = Math.max(0, col - radius)
    const colHi = Math.min(field.cols - 2, col + radius)
    for (let r = rowLo; r <= rowHi; r++) {
      if (radius === 0 || Math.abs(r - row) === radius) {
        for (let c = colLo; c <= colHi; c++) take(c, r)
      } else {
        if (col - radius >= 0) take(col - radius, r)
        if (col + radius <= field.cols - 2) take(col + radius, r)
      }
    }
    if (bestIdx >= 0) return bestIdx
  }
  return -1
}

/**
 * Conservative `[minH, maxH]` over `points` across all valid triangles in the first
 * non-empty Chebyshev ring centered at `(col, row)` of `field`.
 */
export function isolatedCellPlaneRange(
  field: TerrainField,
  flags: Uint8Array,
  col: number,
  row: number,
  points: readonly (readonly [number, number])[],
  sample?: (col: number, row: number) => number,
): readonly [number, number] | null {
  if (field.cols < 2 || field.rows < 2 || points.length === 0) return null
  const c0 = Math.max(0, Math.min(field.cols - 2, col))
  const r0 = Math.max(0, Math.min(field.rows - 2, row))
  const ox = field.origin[0]
  const oz = field.origin[1]
  const s = field.spacing
  const cols = field.cols - 1
  for (let radius = 0; radius <= 32; radius += 1) {
    let found = false
    let minH = Number.POSITIVE_INFINITY
    let maxH = Number.NEGATIVE_INFINITY
    const evalTri = (tc: number, tr: number, upper: boolean) => {
      const idx = 2 * (tr * cols + tc) + (upper ? 1 : 0)
      if (flags[idx] !== 1) return
      found = true
      const [ac, ar, bc, br, cc, cr] = triangleCoords(tc, tr, upper)
      const ax = ox + ac * s
      const az = oz + ar * s
      const bx = ox + bc * s
      const bz = oz + br * s
      const cx = ox + cc * s
      const cz = oz + cr * s
      const ha = readCellCornerHeight(field, ac, ar, sample)
      const hb = readCellCornerHeight(field, bc, br, sample)
      const hc = readCellCornerHeight(field, cc, cr, sample)
      for (const pt of points) {
        const h = evalScalarPlane(ax, az, bx, bz, cx, cz, ha, hb, hc, pt[0], pt[1])
        if (h < minH) minH = h
        if (h > maxH) maxH = h
      }
    }
    const rowLo = Math.max(0, r0 - radius)
    const rowHi = Math.min(field.rows - 2, r0 + radius)
    const colLo = Math.max(0, c0 - radius)
    const colHi = Math.min(field.cols - 2, c0 + radius)
    for (let r = rowLo; r <= rowHi; r += 1) {
      if (radius === 0 || Math.abs(r - r0) === radius) {
        for (let c = colLo; c <= colHi; c += 1) {
          evalTri(c, r, false)
          evalTri(c, r, true)
        }
      } else {
        if (c0 - radius >= 0) {
          evalTri(c0 - radius, r, false)
          evalTri(c0 - radius, r, true)
        }
        if (c0 + radius <= field.cols - 2) {
          evalTri(c0 + radius, r, false)
          evalTri(c0 + radius, r, true)
        }
      }
    }
    if (found) return [minH, maxH]
  }
  return null
}

function evalScalarPlane(
  ax: number,
  az: number,
  bx: number,
  bz: number,
  cx: number,
  cz: number,
  ha: number,
  hb: number,
  hc: number,
  x: number,
  z: number,
): number {
  const det = (bx - ax) * (cz - az) - (bz - az) * (cx - ax)
  return (
    ha +
    ((hb - ha) * ((x - ax) * (cz - az) - (z - az) * (cx - ax)) +
      (hc - ha) * ((bx - ax) * (z - az) - (bz - az) * (x - ax))) /
      det
  )
}

function readCellCornerHeight(
  field: TerrainField,
  c: number,
  r: number,
  sample?: (col: number, row: number) => number,
): number {
  return sample ? sample(c, r) : (field.heights[r * field.cols + c] ?? 0) * field.step
}

export function hasIsolatedTerrainPlaneFlagged(
  field: TerrainField,
  flags: Uint8Array,
  x: number,
  z: number,
): boolean {
  return findIsolatedTriangleFlagged(field, flags, x, z) >= 0
}

export function readIsolatedTerrainPlaneFlagged(
  field: TerrainField,
  flags: Uint8Array,
  x: number,
  z: number,
  px: number,
  pz: number,
  sample?: (col: number, row: number) => number,
): number | null {
  const idx = findIsolatedTriangleFlagged(field, flags, x, z)
  if (idx < 0) return null
  const upper = (idx & 1) === 1
  const cell = (idx - (idx & 1)) / 2
  const cols = field.cols - 1
  const c = cell % cols
  const r = (cell - c) / cols
  const ox = field.origin[0]
  const oz = field.origin[1]
  const s = field.spacing
  const [ac, ar, bc, br, cc, cr] = triangleCoords(c, r, upper)
  return evalScalarPlane(
    ox + ac * s,
    oz + ar * s,
    ox + bc * s,
    oz + br * s,
    ox + cc * s,
    oz + cr * s,
    readCellCornerHeight(field, ac, ar, sample),
    readCellCornerHeight(field, bc, br, sample),
    readCellCornerHeight(field, cc, cr, sample),
    px,
    pz,
  )
}

export function isolatedTerrainPlaneFlagged(
  field: TerrainField,
  flags: Uint8Array,
  x: number,
  z: number,
  sample?: (col: number, row: number) => number,
): ((x: number, z: number) => number) | null {
  const idx = findIsolatedTriangleFlagged(field, flags, x, z)
  if (idx < 0) return null
  const upper = (idx & 1) === 1
  const cell = (idx - (idx & 1)) / 2
  const cols = field.cols - 1
  const c = cell % cols
  const r = (cell - c) / cols
  const ox = field.origin[0]
  const oz = field.origin[1]
  const s = field.spacing
  const [ac, ar, bc, br, cc, cr] = triangleCoords(c, r, upper)
  const ax = ox + ac * s
  const az = oz + ar * s
  const bx = ox + bc * s
  const bz = oz + br * s
  const cx = ox + cc * s
  const cz = oz + cr * s
  const ha = readCellCornerHeight(field, ac, ar, sample)
  const hb = readCellCornerHeight(field, bc, br, sample)
  const hc = readCellCornerHeight(field, cc, cr, sample)
  return (px: number, pz: number) => evalScalarPlane(ax, az, bx, bz, cx, cz, ha, hb, hc, px, pz)
}

export function isolatedTerrainHeight(
  field: TerrainField,
  accepts: (x: number, z: number) => boolean,
  x: number,
  z: number,
  breaks: readonly TerrainBreakNode[] = [],
  sample?: (col: number, row: number) => number,
): number {
  const read = isolatedTerrainPlane(field, accepts, x, z, sample, breaks)
  if (read) return read(x, z)
  refuse(
    'unsupported_geometry',
    'Keep-ground needs a same-side source triangle within 32 grid cells; widen the ground region or give a numeric side.',
  )
}

export function terrainBreakHeightAt(
  field: TerrainField,
  boundary: TerrainBreakNode,
  side: TerrainBreakSide,
  x: number,
  z: number,
): number {
  const numeric = evaluateNumericBreakSide(boundary, side, x, z)
  if (numeric !== null) return numeric
  if (field.readHeightOnSide) return field.readHeightOnSide(boundary, side, x, z)
  if (!field.heights.length)
    refuse('unsupported_geometry', 'A virtual ground trace needs an explicit side-isolated reader.')
  return isolatedTerrainHeight(
    field,
    (px, pz) => terrainBreakSideAt(boundary, px, pz) === side,
    x,
    z,
    [boundary],
  )
}
