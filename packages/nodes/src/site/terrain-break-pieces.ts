import {
  openPolylineHalfPlane,
  type TerrainBreakNode,
  terrainBreakIsClosed,
  terrainBreakIsConvex,
  terrainBreakIsStraightOpen,
} from '@pascal-app/core'

export type Point = [number, number]
export type Side = 'left' | 'right'
export type Piece = { points: Point[]; sides: Side[] }
export const EPSILON = 1e-9

export function distance(a: Point, b: Point, p: Point): number {
  const dx = b[0] - a[0]
  const dz = b[1] - a[1]
  return (dx * (p[1] - a[1]) - dz * (p[0] - a[0])) / Math.hypot(dx, dz)
}

function halfPlane(points: Point[], a: Point, b: Point, side: Side): Point[] {
  const result: Point[] = []
  const sign = side === 'left' ? 1 : -1
  for (let i = 0; i < points.length; i++) {
    const p = points[i] as Point
    const q = points[(i + 1) % points.length] as Point
    const dp = distance(a, b, p) * sign
    const dq = distance(a, b, q) * sign
    if (dp >= -EPSILON) result.push(p)
    if ((dp > EPSILON && dq < -EPSILON) || (dp < -EPSILON && dq > EPSILON)) {
      const t = dp / (dp - dq)
      result.push([p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t])
    }
  }
  return result.filter((p, i) => {
    const q = result[(i + result.length - 1) % result.length] as Point
    return Math.hypot(p[0] - q[0], p[1] - q[1]) > EPSILON
  })
}

const triCache = new WeakMap<object, [Point, Point, Point][]>()

function cross2(a: Point, b: Point, c: Point): number {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
}

function pointInTriCCW(p: Point, a: Point, b: Point, c: Point): boolean {
  return cross2(a, b, p) >= -EPSILON && cross2(b, c, p) >= -EPSILON && cross2(c, a, p) >= -EPSILON
}

/** Ear-clipping triangulation of a simple CCW polygon (no closing duplicate vertex). */
function triangulateSimpleCCW(ring: readonly Point[]): [Point, Point, Point][] {
  const verts = ring.slice()
  const out: [Point, Point, Point][] = []
  let guard = verts.length * verts.length + 4
  while (verts.length > 3 && guard-- > 0) {
    let clipped = false
    for (let i = 0; i < verts.length; i++) {
      const prev = verts[(i + verts.length - 1) % verts.length] as Point
      const curr = verts[i] as Point
      const next = verts[(i + 1) % verts.length] as Point
      if (cross2(prev, curr, next) <= EPSILON) continue
      let hasInside = false
      for (let j = 0; j < verts.length; j++) {
        if (j === i || j === (i + verts.length - 1) % verts.length || j === (i + 1) % verts.length)
          continue
        if (pointInTriCCW(verts[j] as Point, prev, curr, next)) {
          hasInside = true
          break
        }
      }
      if (hasInside) continue
      out.push([prev, curr, next])
      verts.splice(i, 1)
      clipped = true
      break
    }
    if (!clipped) break
  }
  if (verts.length === 3) {
    out.push([verts[0] as Point, verts[1] as Point, verts[2] as Point])
  }
  return out
}

export function polygonTrianglesOf(edge: TerrainBreakNode): [Point, Point, Point][] {
  const cached = triCache.get(edge.line)
  if (cached) return cached
  const ring = terrainBreakIsClosed(edge)
    ? edge.line.slice(0, -1)
    : openPolylineHalfPlane(edge.line)
  const tris = triangulateSimpleCCW(ring)
  triCache.set(edge.line, tris)
  return tris
}

function clipConvexByTriangle(poly: Point[], tri: [Point, Point, Point]): Point[] {
  let out = poly
  for (let i = 0; i < 3 && out.length >= 3; i++) {
    out = halfPlane(out, tri[i] as Point, tri[(i + 1) % 3] as Point, 'left')
  }
  return out
}

function subtractTriangleFromConvex(poly: Point[], tri: [Point, Point, Point]): Point[][] {
  const out: Point[][] = []
  let inside = poly
  for (let i = 0; i < 3 && inside.length >= 3; i++) {
    const a = tri[i] as Point
    const b = tri[(i + 1) % 3] as Point
    const outside = halfPlane(inside, a, b, 'right')
    if (outside.length >= 3) out.push(outside)
    inside = halfPlane(inside, a, b, 'left')
  }
  return out
}

export function partition(piece: Piece, edge: TerrainBreakNode): Piece[] {
  const closed = terrainBreakIsClosed(edge)
  if (!closed && terrainBreakIsStraightOpen(edge)) {
    const first = edge.line[0] as Point
    const last = edge.line.at(-1) as Point
    return (['left', 'right'] as const).map((side) => ({
      points: halfPlane(piece.points, first, last, side),
      sides: [...piece.sides, side],
    }))
  }
  if (closed && terrainBreakIsConvex(edge)) {
    const result: Piece[] = []
    let inside = piece.points
    for (let i = 0; i < edge.line.length - 1 && inside.length >= 3; i++) {
      const a = edge.line[i] as Point
      const b = edge.line[i + 1] as Point
      result.push({
        points: halfPlane(inside, a, b, 'right'),
        sides: [...piece.sides, 'right'],
      })
      inside = halfPlane(inside, a, b, 'left')
    }
    result.push({ points: inside, sides: [...piece.sides, 'left'] })
    return result
  }
  // Concave closed ring OR multi-segment open polyline: exact triangle decomposition of the left region.
  const tris = polygonTrianglesOf(edge)
  const result: Piece[] = []
  let remainingRight: Point[][] = [piece.points]
  for (const tri of tris) {
    const inside = clipConvexByTriangle(piece.points, tri)
    if (inside.length >= 3) {
      result.push({ points: inside, sides: [...piece.sides, 'left'] })
      remainingRight = remainingRight.flatMap((poly) => subtractTriangleFromConvex(poly, tri))
    }
  }
  for (const poly of remainingRight) {
    if (poly.length >= 3) result.push({ points: poly, sides: [...piece.sides, 'right'] })
  }
  return result
}
