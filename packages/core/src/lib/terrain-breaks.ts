import type { TerrainBreakNode } from '../schema/nodes/terrain-break'
import { pointInPolygon } from './polygon-relations'
import {
  AABB_PAD,
  cross,
  EPS,
  edgesOf,
  type LineCacheEntry,
  lineCacheEntry,
  openPolylineHalfPlane,
  type Point,
  pointOnSegmentCoords,
  rayEndpointsOf,
  type TerrainBreakSide,
  terrainBreakIsClosed,
  terrainBreakIsStraightOpen,
} from './terrain-break-line'

function pointOnSegment(p: Point, a: Point, b: Point, eps = 1e-8): boolean {
  const dx = b[0] - a[0]
  const dz = b[1] - a[1]
  const len = Math.hypot(dx, dz)
  if (len <= EPS) return Math.hypot(p[0] - a[0], p[1] - a[1]) <= eps
  if (Math.abs(cross(a, b, p)) > eps * len) return false
  const dot = (p[0] - a[0]) * dx + (p[1] - a[1]) * dz
  return dot >= -eps * len && dot <= len * len + eps * len
}

/** Evaluate a numeric side (uniform scalar or per-vertex array interpolated along the break line). */
export function evaluateNumericBreakSide(
  boundary: Pick<TerrainBreakNode, 'line' | 'left' | 'right'>,
  side: TerrainBreakSide,
  x: number,
  z: number,
): number | null {
  const value = boundary[side]
  if (value === 'ground') return null
  if (typeof value === 'number') return value
  const line = boundary.line
  let bestDist2 = Number.POSITIVE_INFINITY
  let bestHeight = value[0] ?? 0
  for (let i = 0; i < line.length - 1; i++) {
    const a = line[i] as Point
    const b = line[i + 1] as Point
    const dx = b[0] - a[0]
    const dz = b[1] - a[1]
    const len2 = dx * dx + dz * dz
    const t = len2 > EPS ? Math.max(0, Math.min(1, ((x - a[0]) * dx + (z - a[1]) * dz) / len2)) : 0
    const px = a[0] + dx * t
    const pz = a[1] + dz * t
    const d2 = (x - px) ** 2 + (z - pz) ** 2
    if (d2 < bestDist2) {
      bestDist2 = d2
      const ha = value[i] ?? 0
      const hb = value[i + 1] ?? ha
      bestHeight = ha + (hb - ha) * t
    }
  }
  return bestHeight
}

function isConvexEntry(entry: LineCacheEntry): boolean {
  if (!entry.isClosed) return false
  if (entry.convex !== undefined) return entry.convex
  const coords = entry.coords
  const ed = entry.edgeData
  const nPoints = coords.length / 2
  let ok = true
  for (let e = 0; e < ed.length; e += 8) {
    const ax = ed[e]!
    const az = ed[e + 1]!
    const dx = ed[e + 2]! - ax
    const dz = ed[e + 3]! - az
    for (let i = 0; i < nPoints; i += 1) {
      const px = coords[i * 2]!
      const pz = coords[i * 2 + 1]!
      if (dx * (pz - az) - dz * (px - ax) < -EPS) {
        ok = false
        break
      }
    }
    if (!ok) break
  }
  entry.convex = ok
  return ok
}

export function terrainBreakSideAtEntry(
  entry: LineCacheEntry,
  boundary: Pick<TerrainBreakNode, 'line'>,
  x: number,
  z: number,
): TerrainBreakSide {
  if (entry.isClosed) {
    const ed = entry.edgeData
    if (isConvexEntry(entry)) {
      if (
        entry.minEdgeLen >= 1e-5 &&
        (x < entry.minX - AABB_PAD ||
          x > entry.maxX + AABB_PAD ||
          z < entry.minZ - AABB_PAD ||
          z > entry.maxZ + AABB_PAD)
      ) {
        return 'right'
      }
      for (let i = 0; i < ed.length; i += 8) {
        const ax = ed[i]!
        const az = ed[i + 1]!
        const bx = ed[i + 2]!
        const bz = ed[i + 3]!
        if ((bx - ax) * (z - az) - (bz - az) * (x - ax) < -EPS) return 'right'
      }
      return 'left'
    }
    if (
      x < entry.minX - AABB_PAD ||
      x > entry.maxX + AABB_PAD ||
      z < entry.minZ - AABB_PAD ||
      z > entry.maxZ + AABB_PAD
    ) {
      return 'right'
    }
    if (ed.length < 24) {
      for (let i = 0; i < ed.length; i += 8) {
        if (pointOnSegmentCoords(x, z, ed[i]!, ed[i + 1]!, ed[i + 2]!, ed[i + 3]!, 1e-9)) {
          return 'left'
        }
      }
      return 'right'
    }
    let inside = false
    for (let i = 0; i < ed.length; i += 8) {
      const ax = ed[i]!
      const az = ed[i + 1]!
      const bx = ed[i + 2]!
      const bz = ed[i + 3]!
      if (
        x >= ed[i + 4]! - AABB_PAD &&
        x <= ed[i + 5]! + AABB_PAD &&
        z >= ed[i + 6]! - AABB_PAD &&
        z <= ed[i + 7]! + AABB_PAD
      ) {
        if (pointOnSegmentCoords(x, z, ax, az, bx, bz, 1e-9)) return 'left'
        const dx = bx - ax
        const dz = bz - az
        if (
          Math.abs((x - ax) * dz - (z - az) * dx) <= 1e-6 &&
          (x - ax) * (x - bx) + (z - az) * (z - bz) <= 1e-6
        ) {
          return 'left'
        }
      }
      if (bz > z !== az > z && x < ((ax - bx) * (z - bz)) / (az - bz) + bx) {
        inside = !inside
      }
    }
    return inside ? 'left' : 'right'
  }
  const edges = edgesOf(boundary)
  if (terrainBreakIsStraightOpen(boundary)) {
    const [a, b] = edges[0] as [Point, Point]
    return (b[0] - a[0]) * (z - a[1]) - (b[1] - a[1]) * (x - a[0]) >= -EPS ? 'left' : 'right'
  }
  const p: Point = [x, z]
  const { startFar, endFar } = rayEndpointsOf(boundary.line)
  if (
    pointOnSegment(p, startFar, boundary.line[0] as Point, 1e-9) ||
    pointOnSegment(p, boundary.line.at(-1) as Point, endFar, 1e-9) ||
    edges.some(([a, b]) => pointOnSegment(p, a, b, 1e-9))
  ) {
    return 'left'
  }
  return pointInPolygon(p, openPolylineHalfPlane(boundary.line), { includeBoundary: true })
    ? 'left'
    : 'right'
}

export function terrainBreakSideAt(
  boundary: Pick<TerrainBreakNode, 'line'>,
  x: number,
  z: number,
): TerrainBreakSide {
  return terrainBreakSideAtEntry(lineCacheEntry(boundary.line), boundary, x, z)
}

export function clipSegmentToBox(
  ax: number,
  az: number,
  bx: number,
  bz: number,
  x0: number,
  z0: number,
  x1: number,
  z1: number,
  infiniteLine: boolean,
): readonly [number, number] | null {
  if (
    !infiniteLine &&
    (Math.max(ax, bx) < x0 ||
      Math.min(ax, bx) > x1 ||
      Math.max(az, bz) < z0 ||
      Math.min(az, bz) > z1)
  ) {
    return null
  }
  let t0 = infiniteLine ? Number.NEGATIVE_INFINITY : 0
  let t1 = infiniteLine ? Number.POSITIVE_INFINITY : 1
  const dx = bx - ax
  const dz = bz - az
  const clip = (p: number, q: number): boolean => {
    if (p === 0) return q >= 0
    const r = q / p
    if (p < 0) {
      if (r > t1) return false
      if (r > t0) t0 = r
    } else {
      if (r < t0) return false
      if (r < t1) t1 = r
    }
    return true
  }
  if (
    !(
      clip(-dx, ax - x0) &&
      clip(dx, x1 - ax) &&
      clip(-dz, az - z0) &&
      clip(dz, z1 - az) &&
      t0 <= t1
    )
  ) {
    return null
  }
  return [t0, t1]
}

function segmentIntersectsBox(
  ax: number,
  az: number,
  bx: number,
  bz: number,
  x0: number,
  z0: number,
  x1: number,
  z1: number,
): boolean {
  return clipSegmentToBox(ax, az, bx, bz, x0, z0, x1, z1, false) !== null
}

function pointInBox(p: Point, x0: number, z0: number, x1: number, z1: number): boolean {
  return p[0] >= x0 && p[0] <= x1 && p[1] >= z0 && p[1] <= z1
}

/**
 * Corner, interior vertex, and edge-intersection points needed to bound an affine plane
 * over each break-partitioned subregion inside `[x0, x1] × [z0, z1]`.
 */
export function cellBreakClipPoints(
  breaks: readonly TerrainBreakNode[],
  x0: number,
  z0: number,
  x1: number,
  z1: number,
): Point[] {
  const points: Point[] = [
    [x0, z0],
    [x1, z0],
    [x0, z1],
    [x1, z1],
  ]
  const pushClipped = (a: Point, b: Point, infiniteLine: boolean) => {
    const span = clipSegmentToBox(a[0], a[1], b[0], b[1], x0, z0, x1, z1, infiniteLine)
    if (!span) return
    const dx = b[0] - a[0]
    const dz = b[1] - a[1]
    if (Number.isFinite(span[0])) points.push([a[0] + span[0] * dx, a[1] + span[0] * dz])
    if (Number.isFinite(span[1]) && span[1] !== span[0]) {
      points.push([a[0] + span[1] * dx, a[1] + span[1] * dz])
    }
  }
  for (const boundary of breaks) {
    if (terrainBreakIsClosed(boundary)) {
      for (const [a, b] of edgesOf(boundary)) {
        if (pointInBox(a, x0, z0, x1, z1)) points.push(a)
        pushClipped(a, b, false)
      }
      continue
    }
    if (terrainBreakIsStraightOpen(boundary)) {
      const [a, b] = edgesOf(boundary)[0] as [Point, Point]
      pushClipped(a, b, true)
      continue
    }
    for (const vertex of boundary.line) {
      if (pointInBox(vertex, x0, z0, x1, z1)) points.push(vertex)
    }
    const poly = openPolylineHalfPlane(boundary.line)
    for (let i = 0; i < poly.length; i += 1) {
      pushClipped(poly[i] as Point, poly[(i + 1) % poly.length] as Point, false)
    }
  }
  return points
}

/** True when `boundary` (within tolerance) can cross or enter `[x0, x1] × [z0, z1]`. */
export function boxCrossesTerrainBreak(
  boundary: Pick<TerrainBreakNode, 'line'>,
  x0: number,
  z0: number,
  x1: number,
  z1: number,
): boolean {
  const pad = 1e-4
  const ex0 = x0 - pad
  const ez0 = z0 - pad
  const ex1 = x1 + pad
  const ez1 = z1 + pad
  const entry = lineCacheEntry(boundary.line)
  if (entry.isClosed) {
    if (ex1 < entry.minX || ex0 > entry.maxX || ez1 < entry.minZ || ez0 > entry.maxZ) {
      return false
    }
    const ed = entry.edgeData
    if (ed.length >= 2 && ed[0]! >= ex0 && ed[0]! <= ex1 && ed[1]! >= ez0 && ed[1]! <= ez1) {
      return true
    }
    for (let i = 0; i < ed.length; i += 8) {
      if (ed[i + 5]! < ex0 || ed[i + 4]! > ex1 || ed[i + 7]! < ez0 || ed[i + 6]! > ez1) continue
      if (segmentIntersectsBox(ed[i]!, ed[i + 1]!, ed[i + 2]!, ed[i + 3]!, ex0, ez0, ex1, ez1))
        return true
    }
    return false
  }
  const edges = edgesOf(boundary)
  if (terrainBreakIsStraightOpen(boundary)) {
    const [a, b] = edges[0] as [Point, Point]
    const tol = pad * Math.hypot(b[0] - a[0], b[1] - a[1]) + pad
    const c00 = cross(a, b, [x0, z0])
    const c10 = cross(a, b, [x1, z0])
    const c01 = cross(a, b, [x0, z1])
    const c11 = cross(a, b, [x1, z1])
    const allLeft = c00 > tol && c10 > tol && c01 > tol && c11 > tol
    const allRight = c00 < -tol && c10 < -tol && c01 < -tol && c11 < -tol
    return !(allLeft || allRight)
  }
  const poly = openPolylineHalfPlane(boundary.line)
  const first = poly[0]
  if (first && pointInBox(first, ex0, ez0, ex1, ez1)) return true
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i] as Point
    const b = poly[(i + 1) % poly.length] as Point
    if (segmentIntersectsBox(a[0], a[1], b[0], b[1], ex0, ez0, ex1, ez1)) return true
  }
  return false
}
