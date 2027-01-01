import { intersection, pointInPolygon2D, type Ring } from '@pascal-app/core'
import { ShapeUtils, Vector2 } from 'three'
import type { TerrainMeshBuffers } from './terrain-geometry'

type Point = [number, number]
/** A corner of a clipped piece, as parts of its triangle's three. */
type Weights = [number, number, number]

/** The polygon clipper works on a 0.1 mm lattice: a corner it returns this near one is that one. */
const LATTICE_M = 8e-5
/** A triangle narrower than this in plan stands upright, and is clipped along its line. */
const UPRIGHT_M = 1e-4

/** The stretches of `a`–`b` inside the lot, as parts of its length. */
export function spansInLot(a: Point, b: Point, lot: Ring): [number, number][] {
  const dx = b[0] - a[0]
  const dz = b[1] - a[1]
  const cuts = [0, 1]
  for (let i = 0; i < lot.length; i++) {
    const p = lot[i] as Point
    const q = lot[(i + 1) % lot.length] as Point
    const ex = q[0] - p[0]
    const ez = q[1] - p[1]
    const denominator = dx * ez - dz * ex
    if (Math.abs(denominator) < 1e-12) continue
    const t = ((p[0] - a[0]) * ez - (p[1] - a[1]) * ex) / denominator
    const u = ((p[0] - a[0]) * dz - (p[1] - a[1]) * dx) / denominator
    if (t > 0 && t < 1 && u >= 0 && u <= 1) cuts.push(t)
  }
  cuts.sort((p, q) => p - q)
  const spans: [number, number][] = []
  for (let i = 1; i < cuts.length; i++) {
    const lo = cuts[i - 1] as number
    const hi = cuts[i] as number
    const mid = (lo + hi) / 2
    if (
      hi - lo > 1e-9 &&
      pointInPolygon2D([a[0] + dx * mid, a[1] + dz * mid], lot, { includeBoundary: true })
    )
      spans.push([lo, hi])
  }
  return spans
}

/** Whether an edge of the lot runs through the inside of the triangle, or may. */
function lotEdgeReaches(triangle: readonly Point[], lot: Ring): boolean {
  const xs = triangle.map(([x]) => x)
  const zs = triangle.map(([, z]) => z)
  const [minX, maxX] = [Math.min(...xs), Math.max(...xs)]
  const [minZ, maxZ] = [Math.min(...zs), Math.max(...zs)]
  return lot.some((p, i) => {
    const q = lot[(i + 1) % lot.length] as Point
    if (Math.max(p[0], q[0]) < minX || Math.min(p[0], q[0]) > maxX) return false
    if (Math.max(p[1], q[1]) < minZ || Math.min(p[1], q[1]) > maxZ) return false
    const sides = triangle.map(([x, z]) => (q[0] - p[0]) * (z - p[1]) - (q[1] - p[1]) * (x - p[0]))
    return !(sides.every((side) => side >= 0) || sides.every((side) => side <= 0))
  })
}

/** The part of an upright triangle between two places along the line it stands on. */
function between(along: Weights, lo: number, hi: number): Weights[] {
  let piece: Weights[] = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ]
  const at = (w: Weights) => w[0] * along[0] + w[1] * along[1] + w[2] * along[2]
  for (const inside of [(w: Weights) => at(w) - lo, (w: Weights) => hi - at(w)]) {
    piece = piece.flatMap((from, i) => {
      const to = piece[(i + 1) % piece.length] as Weights
      const [a, b] = [inside(from), inside(to)]
      const kept = a >= 0 ? [from] : []
      if (a * b >= 0) return kept
      const t = a / (a - b)
      return [...kept, from.map((value, k) => value + (to[k]! - value) * t) as Weights]
    })
  }
  return piece
}

function clipUpright(triangle: readonly [Point, Point, Point], lot: Ring): Weights[][] {
  const ends = [
    [0, 1],
    [1, 2],
    [2, 0],
  ] as const
  const length = ([i, j]: readonly [0 | 1 | 2, 0 | 1 | 2]) =>
    Math.hypot(triangle[j][0] - triangle[i][0], triangle[j][1] - triangle[i][1])
  const [i, j] = ends.reduce((best, pair) => (length(pair) > length(best) ? pair : best))
  const [a, b] = [triangle[i], triangle[j]]
  const [dx, dz] = [b[0] - a[0], b[1] - a[1]]
  const length2 = dx * dx + dz * dz
  if (length2 === 0) return []
  const along = triangle.map(([x, z]) => ((x - a[0]) * dx + (z - a[1]) * dz) / length2) as Weights
  return spansInLot(a, b, lot).flatMap(([lo, hi]) => {
    const piece = between(along, lo, hi)
    return piece.slice(2).map((corner, k) => [piece[0]!, piece[k + 1]!, corner])
  })
}

function clipLying(triangle: readonly [Point, Point, Point], lot: Ring): Weights[][] {
  const [a, b, c] = triangle
  const area = (b[1] - c[1]) * (a[0] - c[0]) + (c[0] - b[0]) * (a[1] - c[1])
  return intersection([...triangle], lot).flatMap(({ outer, holes }) => {
    const rings = [outer, ...holes].map((ring) => ring.map(([x, z]) => new Vector2(x, z)))
    const corners = rings.flat().map(({ x, y: z }): Weights => {
      const near = triangle.findIndex(([px, pz]) => Math.hypot(px - x, pz - z) < LATTICE_M)
      if (near >= 0) return [+(near === 0), +(near === 1), +(near === 2)]
      const wa = ((b[1] - c[1]) * (x - c[0]) + (c[0] - b[0]) * (z - c[1])) / area
      const wb = ((c[1] - a[1]) * (x - c[0]) + (a[0] - c[0]) * (z - c[1])) / area
      return [wa, wb, 1 - wa - wb]
    })
    return ShapeUtils.triangulateShape(rings[0]!, rings.slice(1)).map((face) => {
      const [p, q, r] = face.map((index) => corners[index]!) as [Weights, Weights, Weights]
      // The sign of this is that of the piece's winding against its triangle's.
      const turn = (q[1] - p[1]) * (r[2] - p[2]) - (q[2] - p[2]) * (r[1] - p[1])
      return turn < 0 ? [p, r, q] : [p, q, r]
    })
  })
}

/**
 * The ground inside the property line. A triangle the line does not reach keeps its corners; one it
 * crosses is cut, and what its corners carry goes with the cut. Corners left over are taken out.
 */
export function clipGroundToLot(buffers: TerrainMeshBuffers, lot: Ring): TerrainMeshBuffers {
  if (lot.length < 3) return buffers
  const { positions, normals, uvs, indices } = buffers
  const from: [source: number[], weights: Weights][] = []
  const kept = new Map<number, number>()
  const faces: number[] = []
  const corner = (source: number[], weights: Weights) => {
    const whole = weights.indexOf(1)
    const index = whole < 0 ? undefined : kept.get(source[whole]!)
    if (index !== undefined) return index
    if (whole >= 0) kept.set(source[whole]!, from.length)
    return from.push([source, weights]) - 1
  }
  let changed = false
  for (let i = 0; i < indices.length; i += 3) {
    const source = [...indices.subarray(i, i + 3)]
    const triangle = source.map((id) => [positions[id * 3]!, positions[id * 3 + 2]!]) as [
      Point,
      Point,
      Point,
    ]
    const [a, b, c] = triangle
    const pieces = () => {
      const sides = [Math.hypot(b[0] - a[0], b[1] - a[1]), Math.hypot(c[0] - b[0], c[1] - b[1])]
      const longest = Math.max(...sides, Math.hypot(a[0] - c[0], a[1] - c[1]))
      const area2 = Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]))
      return area2 < UPRIGHT_M * longest ? clipUpright(triangle, lot) : clipLying(triangle, lot)
    }
    if (lotEdgeReaches(triangle, lot)) {
      changed = true
      for (const piece of pieces()) for (const weights of piece) faces.push(corner(source, weights))
    } else if (
      pointInPolygon2D([(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3], lot, {
        includeBoundary: true,
      })
    ) {
      faces.push(corner(source, [1, 0, 0]), corner(source, [0, 1, 0]), corner(source, [0, 0, 1]))
    } else changed = true
  }
  if (!changed) return buffers
  const carry = (values: Float32Array, size: number) => {
    const out = new Float32Array(from.length * size)
    for (const [i, [source, weights]] of from.entries())
      for (let axis = 0; axis < size; axis++)
        out[i * size + axis] = source.reduce(
          (sum, id, k) => sum + values[id * size + axis]! * weights[k]!,
          0,
        )
    return out
  }
  const facing = carry(normals, 3)
  for (let i = 0; i < facing.length; i += 3) {
    const length = Math.hypot(facing[i]!, facing[i + 1]!, facing[i + 2]!) || 1
    for (let axis = 0; axis < 3; axis++) facing[i + axis]! /= length
  }
  return {
    positions: carry(positions, 3),
    normals: facing,
    uvs: carry(uvs, 2),
    indices: Uint32Array.from(faces),
    noShadowCast: buffers.noShadowCast,
  }
}
