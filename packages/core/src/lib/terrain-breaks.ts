import { refuse } from '../agent-tools/refusal'
import type { TerrainBreakNode } from '../schema/nodes/terrain-break'
import { pointInPolygon, segmentsIntersect } from './polygon-relations'
import type { TerrainField } from './terrain-field'

export type TerrainBreakSide = 'left' | 'right'
export type TerrainBreakHeightValue = number | 'ground' | number[]
export type Point = [number, number]
type BreakShape = {
  line: Point[]
  left: TerrainBreakHeightValue
  right: TerrainBreakHeightValue
  batterDeg?: number
}
export const EPS = 1e-10
const FAR_RAY = 1e6
const AABB_PAD = 1e-2

function isFrozenLine(line: readonly Point[]): boolean {
  if (!Object.isFrozen(line)) return false
  for (let i = 0; i < line.length; i += 1) {
    const p = line[i]
    if (!Array.isArray(p) || !Object.isFrozen(p)) return false
  }
  return true
}

function pointOnSegmentCoords(
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
  eps: number,
): boolean {
  const dx = bx - ax
  const dz = bz - az
  const len = Math.hypot(dx, dz)
  if (len <= EPS) return Math.hypot(px - ax, pz - az) <= eps
  if (Math.abs(dx * (pz - az) - dz * (px - ax)) > eps * len) return false
  const dot = (px - ax) * dx + (pz - az) * dz
  return dot >= -eps * len && dot <= len * len + eps * len
}

function segmentsIntersectCoords(
  ax: number,
  az: number,
  bx: number,
  bz: number,
  cx: number,
  cz: number,
  dx: number,
  dz: number,
): boolean {
  const minABx = ax < bx ? ax : bx
  const maxABx = ax > bx ? ax : bx
  const minCDx = cx < dx ? cx : dx
  const maxCDx = cx > dx ? cx : dx
  if (maxABx < minCDx - AABB_PAD || maxCDx < minABx - AABB_PAD) return false
  const minABz = az < bz ? az : bz
  const maxABz = az > bz ? az : bz
  const minCDz = cz < dz ? cz : dz
  const maxCDz = cz > dz ? cz : dz
  if (maxABz < minCDz - AABB_PAD || maxCDz < minABz - AABB_PAD) return false

  const abx = bx - ax
  const abz = bz - az
  const cdx = dx - cx
  const cdz = dz - cz
  const o1 = abx * (cz - az) - abz * (cx - ax)
  const o2 = abx * (dz - az) - abz * (dx - ax)
  const o3 = cdx * (az - cz) - cdz * (ax - cx)
  const o4 = cdx * (bz - cz) - cdz * (bx - cx)
  if (Math.sign(o1) !== Math.sign(o2) && Math.sign(o3) !== Math.sign(o4)) return true

  const polyOn = (px: number, pz: number, s0x: number, s0z: number, s1x: number, s1z: number) => {
    const sdx = s1x - s0x
    const sdz = s1z - s0z
    if (Math.abs((px - s0x) * sdz - (pz - s0z) * sdx) > 1e-6) return false
    return (px - s0x) * (px - s1x) + (pz - s0z) * (pz - s1z) <= 1e-6
  }
  return (
    polyOn(cx, cz, ax, az, bx, bz) ||
    polyOn(dx, dz, ax, az, bx, bz) ||
    polyOn(ax, az, cx, cz, dx, dz) ||
    polyOn(bx, bz, cx, cz, dx, dz)
  )
}

function pointInTriangleCoords(
  px: number,
  pz: number,
  t0x: number,
  t0z: number,
  t1x: number,
  t1z: number,
  t2x: number,
  t2z: number,
): boolean {
  const polyOn = (ax: number, az: number, bx: number, bz: number) => {
    const dx = bx - ax
    const dz = bz - az
    if (Math.abs((px - ax) * dz - (pz - az) * dx) > 1e-6) return false
    return (px - ax) * (px - bx) + (pz - az) * (pz - bz) <= 1e-6
  }
  if (polyOn(t0x, t0z, t1x, t1z) || polyOn(t1x, t1z, t2x, t2z) || polyOn(t2x, t2z, t0x, t0z)) {
    return true
  }
  let inside = false
  if (t0z > pz !== t2z > pz && px < ((t2x - t0x) * (pz - t0z)) / (t2z - t0z) + t0x) inside = !inside
  if (t1z > pz !== t0z > pz && px < ((t0x - t1x) * (pz - t1z)) / (t0z - t1z) + t1x) inside = !inside
  if (t2z > pz !== t1z > pz && px < ((t1x - t2x) * (pz - t2z)) / (t1z - t2z) + t2x) inside = !inside
  return inside
}

export function cross(a: Point, b: Point, p: Point): number {
  return (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0])
}

export function terrainBreakIsClosed(boundary: Pick<TerrainBreakNode, 'line'>): boolean {
  const a = boundary.line[0]
  const b = boundary.line.at(-1)
  return !!a && !!b && a[0] === b[0] && a[1] === b[1]
}

type LineCacheEntry = {
  coords: Float64Array
  frozen: boolean
  isClosed: boolean
  minX: number
  maxX: number
  minZ: number
  maxZ: number
  minEdgeLen: number
  /** 8 floats per edge: [ax, az, bx, bz, minX, maxX, minZ, maxZ] */
  edgeData: Float64Array
  edges?: [Point, Point][]
  convex?: boolean
  straightOpen?: boolean
  openHalfPlane?: Point[]
}
const lineCache = new WeakMap<object, LineCacheEntry>()

function lineCoordsMatch(coords: Float64Array, line: readonly Point[]): boolean {
  if (coords.length !== line.length * 2) return false
  for (let i = 0; i < line.length; i += 1) {
    const p = line[i]
    if (!p || !Object.is(coords[i * 2], p[0]) || !Object.is(coords[i * 2 + 1], p[1])) return false
  }
  return true
}

function lineCacheEntry(line: readonly Point[]): LineCacheEntry {
  let entry = lineCache.get(line)
  if (!entry || (!entry.frozen && !lineCoordsMatch(entry.coords, line))) {
    const n = line.length
    const coords = new Float64Array(n * 2)
    let minX = Number.POSITIVE_INFINITY
    let maxX = Number.NEGATIVE_INFINITY
    let minZ = Number.POSITIVE_INFINITY
    let maxZ = Number.NEGATIVE_INFINITY
    let allFinite = n > 0
    for (let i = 0; i < n; i += 1) {
      const p = line[i]
      const x = p ? p[0] : Number.NaN
      const z = p ? p[1] : Number.NaN
      coords[i * 2] = x
      coords[i * 2 + 1] = z
      if (Number.isFinite(x) && Number.isFinite(z)) {
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (z < minZ) minZ = z
        if (z > maxZ) maxZ = z
      } else {
        allFinite = false
      }
    }
    if (!allFinite) {
      minX = Number.NEGATIVE_INFINITY
      maxX = Number.POSITIVE_INFINITY
      minZ = Number.NEGATIVE_INFINITY
      maxZ = Number.POSITIVE_INFINITY
    }
    const edgeCount = Math.max(0, n - 1)
    const edgeData = new Float64Array(edgeCount * 8)
    let minEdgeLen = edgeCount > 0 ? Number.POSITIVE_INFINITY : 0
    for (let i = 0; i < edgeCount; i += 1) {
      const ax = coords[i * 2]!
      const az = coords[i * 2 + 1]!
      const bx = coords[(i + 1) * 2]!
      const bz = coords[(i + 1) * 2 + 1]!
      const base = i * 8
      edgeData[base] = ax
      edgeData[base + 1] = az
      edgeData[base + 2] = bx
      edgeData[base + 3] = bz
      edgeData[base + 4] = ax < bx ? ax : bx
      edgeData[base + 5] = ax > bx ? ax : bx
      edgeData[base + 6] = az < bz ? az : bz
      edgeData[base + 7] = az > bz ? az : bz
      const len = Math.hypot(bx - ax, bz - az)
      if (len < minEdgeLen) minEdgeLen = len
    }
    const isClosed =
      n > 0 && coords[0] === coords[(n - 1) * 2] && coords[1] === coords[(n - 1) * 2 + 1]
    entry = {
      coords,
      frozen: isFrozenLine(line),
      isClosed,
      minX,
      maxX,
      minZ,
      maxZ,
      minEdgeLen,
      edgeData,
    }
    lineCache.set(line, entry)
  }
  return entry
}

/** A break's edges, built once per line: every height read tests them, and a line is immutable. */
export function edgesOf(boundary: Pick<TerrainBreakNode, 'line'>): [Point, Point][] {
  const line = boundary.line
  const entry = lineCacheEntry(line)
  if (!entry.edges) {
    entry.edges = line.slice(1).map((to, i) => {
      const from = line[i] as Point
      return [
        [from[0], from[1]],
        [to[0], to[1]],
      ]
    })
  }
  return entry.edges
}

export function signedArea(line: readonly Point[]): number {
  let sum = 0
  for (let i = 1; i < line.length; i++) {
    const a = line[i - 1] as Point
    const b = line[i] as Point
    sum += a[0] * b[1] - b[0] * a[1]
  }
  return sum / 2
}

/** True when a closed ring is convex and CCW (all vertices lie on or left of every edge). */
export function terrainBreakIsConvex(boundary: Pick<TerrainBreakNode, 'line'>): boolean {
  if (!terrainBreakIsClosed(boundary)) return false
  const entry = lineCacheEntry(boundary.line)
  if (entry.convex !== undefined) return entry.convex
  const edges = edgesOf(boundary)
  let ok = true
  for (const [a, b] of edges) {
    for (const point of boundary.line) {
      if (cross(a, b, point) < -EPS) {
        ok = false
        break
      }
    }
    if (!ok) break
  }
  entry.convex = ok
  return ok
}

/** True when an open break is a single straight ordered line. */
export function terrainBreakIsStraightOpen(boundary: Pick<TerrainBreakNode, 'line'>): boolean {
  if (terrainBreakIsClosed(boundary)) return false
  const entry = lineCacheEntry(boundary.line)
  if (entry.straightOpen !== undefined) return entry.straightOpen
  const line = boundary.line
  const first = line[0] as Point
  const second = line[1] as Point
  const dx = second[0] - first[0]
  const dz = second[1] - first[1]
  const len = Math.hypot(dx, dz)
  let straight = len > EPS
  let prev = 0
  for (let i = 1; straight && i < line.length; i++) {
    const p = line[i] as Point
    const along = (p[0] - first[0]) * dx + (p[1] - first[1]) * dz
    if (Math.abs(cross(first, second, p)) > EPS * len || along <= prev) straight = false
    prev = along
  }
  entry.straightOpen = straight
  return straight
}

export function rayEndpointsOf(line: readonly Point[]): { startFar: Point; endFar: Point } {
  const p0 = line[0] as Point
  const p1 = line[1] as Point
  const pk = line.at(-1) as Point
  const pk1 = line.at(-2) as Point
  const sdx = p0[0] - p1[0]
  const sdz = p0[1] - p1[1]
  const slen = Math.hypot(sdx, sdz) || 1
  const edx = pk[0] - pk1[0]
  const edz = pk[1] - pk1[1]
  const elen = Math.hypot(edx, edz) || 1
  return {
    startFar: [p0[0] + (sdx / slen) * FAR_RAY, p0[1] + (sdz / slen) * FAR_RAY],
    endFar: [pk[0] + (edx / elen) * FAR_RAY, pk[1] + (edz / elen) * FAR_RAY],
  }
}

/**
 * Closed CCW polygon enclosing the `'left'` half-plane of an open polyline out to `FAR_RAY`.
 * Lets side classification and triangle splitting handle curved/bent open cliffs identically
 * to arbitrary simple polygons without reflex-corner ambiguity.
 */
export function openPolylineHalfPlane(line: readonly Point[]): Point[] {
  const entry = lineCacheEntry(line)
  if (entry.openHalfPlane) return entry.openHalfPlane
  const { startFar, endFar } = rayEndpointsOf(line)
  const cx = ((line[0]?.[0] ?? 0) + (line.at(-1)?.[0] ?? 0)) / 2
  const cz = ((line[0]?.[1] ?? 0) + (line.at(-1)?.[1] ?? 0)) / 2
  const aEnd = Math.atan2(endFar[1] - cz, endFar[0] - cx)
  let aStart = Math.atan2(startFar[1] - cz, startFar[0] - cx)
  while (aStart <= aEnd + 1e-6) aStart += Math.PI * 2
  const arcSteps = 8
  const poly: Point[] = [startFar, ...line, endFar]
  for (let i = 1; i < arcSteps; i++) {
    const angle = aEnd + ((aStart - aEnd) * i) / arcSteps
    poly.push([cx + Math.cos(angle) * FAR_RAY, cz + Math.sin(angle) * FAR_RAY])
  }
  entry.openHalfPlane = poly
  return poly
}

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

function validateSideHeight(
  value: TerrainBreakHeightValue,
  lineLength: number,
  closed: boolean,
): void {
  if (value === 'ground') return
  if (typeof value === 'number') {
    if (!Number.isFinite(value))
      refuse('invalid_input', 'Terrain-break side heights must be finite numbers or ground.')
    return
  }
  if (!Array.isArray(value) || value.length !== lineLength || !value.every(Number.isFinite)) {
    refuse(
      'invalid_input',
      `Per-vertex terrain-break heights must be an array of ${lineLength} finite numbers matching line.length.`,
    )
  }
  if (closed && Math.abs((value[0] ?? 0) - (value.at(-1) ?? 0)) > 1e-6) {
    refuse(
      'invalid_input',
      'A closed terrain break with per-vertex heights must repeat the first height at the closing vertex.',
    )
  }
}

export function validateTerrainBreak(boundary: BreakShape): void {
  const line = boundary.line
  if (
    !Array.isArray(line) ||
    line.length < 2 ||
    line.length > 513 ||
    line.some((p) => !Array.isArray(p) || p.length !== 2 || !p.every(Number.isFinite))
  )
    refuse('invalid_input', 'A terrain break needs 2 to 513 finite [x,z] points.')
  if (boundary.left === 'ground' && boundary.right === 'ground')
    refuse('invalid_input', 'At least one terrain-break side must have a numeric height.')
  if (
    boundary.batterDeg !== undefined &&
    (!Number.isFinite(boundary.batterDeg) || boundary.batterDeg < 0 || boundary.batterDeg > 60)
  )
    refuse('invalid_input', 'Terrain-break batterDeg must be between 0 and 60 degrees.')
  const closed = terrainBreakIsClosed(boundary)
  validateSideHeight(boundary.left, line.length, closed)
  validateSideHeight(boundary.right, line.length, closed)
  const edges = edgesOf(boundary)
  if (edges.some(([a, b]) => !Number.isFinite(Math.hypot(b[0] - a[0], b[1] - a[1]))))
    refuse('invalid_input', 'Terrain-break edge lengths must be finite.')
  if (edges.some(([a, b]) => Math.hypot(b[0] - a[0], b[1] - a[1]) <= EPS))
    refuse('unsupported_geometry', 'A terrain break cannot have a collapsed edge.')

  // Reject 180° fold-back reversals at consecutive segments for both open and closed lines.
  for (let i = 1; i < edges.length; i++) {
    const [a, b] = edges[i - 1] as [Point, Point]
    const [, c] = edges[i] as [Point, Point]
    const dx1 = b[0] - a[0]
    const dz1 = b[1] - a[1]
    const dx2 = c[0] - b[0]
    const dz2 = c[1] - b[1]
    const dot = dx1 * dx2 + dz1 * dz2
    const cr = dx1 * dz2 - dz1 * dx2
    if (dot < 0 && Math.abs(cr) <= EPS * Math.hypot(dx1, dz1) * Math.hypot(dx2, dz2)) {
      refuse('unsupported_geometry', 'A terrain break cannot fold back onto itself.')
    }
  }

  // Non-adjacent edges may never intersect.
  for (let i = 0; i < edges.length; i++) {
    for (let j = i + 2; j < edges.length; j++) {
      if (closed && i === 0 && j === edges.length - 1) continue
      const a = edges[i]
      const b = edges[j]
      if (a && b && segmentsIntersect(a[0], a[1], b[0], b[1]))
        refuse('unsupported_geometry', 'A terrain break cannot intersect itself.')
    }
  }

  if (!closed) {
    if (edges.length > 1 && !terrainBreakIsStraightOpen(boundary)) {
      // Ensure the extended start/end rays do not cross each other or interior polyline segments.
      const { startFar, endFar } = rayEndpointsOf(line)
      const p0 = line[0] as Point
      const pk = line.at(-1) as Point
      if (segmentsIntersect(startFar, p0, pk, endFar))
        refuse(
          'unsupported_geometry',
          'An open polyline terrain break cannot have converging end rays that intersect.',
        )
      for (let i = 1; i < edges.length; i++) {
        const [a, b] = edges[i] as [Point, Point]
        if (segmentsIntersect(startFar, p0, a, b))
          refuse(
            'unsupported_geometry',
            'An open polyline terrain break cannot loop across its start extension.',
          )
      }
      for (let i = 0; i < edges.length - 1; i++) {
        const [a, b] = edges[i] as [Point, Point]
        if (segmentsIntersect(pk, endFar, a, b))
          refuse(
            'unsupported_geometry',
            'An open polyline terrain break cannot loop across its end extension.',
          )
      }
    }
    return
  }

  if (line.length < 4)
    refuse('unsupported_geometry', 'A closed terrain break needs a simple CCW ring.')
  const area = signedArea(line)
  if (Math.abs(area) <= EPS)
    refuse('unsupported_geometry', 'A closed terrain break must enclose area.')
  if (area < 0)
    refuse(
      'unsupported_geometry',
      'Closed terrain breaks must be wound counterclockwise (left side inside).',
    )
}

export function terrainLinePolygonCrossings(from: Point, to: Point, polygon: Point[]): number[] {
  const dx = to[0] - from[0]
  const dz = to[1] - from[1]
  const length2 = dx * dx + dz * dz
  const result: number[] = []
  for (let i = 0; i < polygon.length; i++) {
    const a = polygon[i]
    const b = polygon[(i + 1) % polygon.length]
    if (!a || !b) refuse('invalid_polygon', 'The property has a missing corner.')
    const ex = b[0] - a[0]
    const ez = b[1] - a[1]
    const ax = a[0] - from[0]
    const az = a[1] - from[1]
    const det = dx * ez - dz * ex
    if (Math.abs(det) <= EPS) {
      if (Math.abs(dx * az - dz * ax) <= EPS)
        result.push(
          (ax * dx + az * dz) / length2,
          ((b[0] - from[0]) * dx + (b[1] - from[1]) * dz) / length2,
        )
      continue
    }
    const u = (ax * dz - az * dx) / det
    if (u >= -EPS && u <= 1 + EPS) result.push((ax * ez - az * ex) / det)
  }
  return result.sort((a, b) => a - b)
}

export function validateTerrainBreakLotSpan(boundary: TerrainBreakNode, polygon: Point[]): void {
  if (terrainBreakIsClosed(boundary)) return
  if (polygon.length < 3 || polygon.some((point) => !point.every(Number.isFinite)))
    refuse('invalid_polygon', 'The site needs a finite property polygon.')
  const from = boundary.line[0]
  const to = boundary.line.at(-1)
  if (!from || !to) refuse('invalid_input', 'A terrain break needs two endpoints.')
  if (terrainBreakIsStraightOpen(boundary)) {
    const crossings = terrainLinePolygonCrossings(from, to, polygon)
    if (crossings.some((t) => t < -EPS || t > 1 + EPS))
      refuse(
        'unsupported_geometry',
        'An open terrain break must cover the whole lot crossing; extend its endpoints before enlarging the property.',
      )
    return
  }
  // Multi-segment open polyline: neither end ray may travel through the interior of the lot.
  const firstNext = boundary.line[1] as Point
  const lastPrev = boundary.line.at(-2) as Point
  const startCrossings = terrainLinePolygonCrossings(from, firstNext, polygon)
  const endCrossings = terrainLinePolygonCrossings(lastPrev, to, polygon)
  if (startCrossings.some((t) => t < -EPS) || endCrossings.some((t) => t > 1 + EPS)) {
    refuse(
      'unsupported_geometry',
      'An open terrain break must cover the whole lot crossing; extend its endpoints to the property boundary.',
    )
  }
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

function terrainBreakSideAtEntry(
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

export function terrainBreakFacts(boundary: TerrainBreakNode, field: TerrainField) {
  validateTerrainBreak(boundary)
  const exact = boundary.left !== 'ground' && boundary.right !== 'ground'
  const batterRad = ((boundary.batterDeg ?? 0) * Math.PI) / 180
  const slantFactor = batterRad > 0 ? 1 / Math.cos(batterRad) : 1
  let lengthM = 0
  let faceAreaM2 = 0
  let dropMinM = Number.POSITIVE_INFINITY
  let dropMaxM = Number.NEGATIVE_INFINITY
  const left = { minM: Number.POSITIVE_INFINITY, maxM: Number.NEGATIVE_INFINITY }
  const right = { minM: Number.POSITIVE_INFINITY, maxM: Number.NEGATIVE_INFINITY }
  let sampleCount = 0
  for (const [a, b] of edgesOf(boundary)) {
    const length = Math.hypot(b[0] - a[0], b[1] - a[1])
    lengthM += length
    const count = exact ? 1 : Math.max(1, Math.ceil(length / field.spacing))
    if (sampleCount + count + 1 > 20_000)
      refuse('sampling_limit', 'Terrain-break facts exceed 20,000 samples.')
    let previous = 0
    for (let i = 0; i <= count; i++) {
      const x = a[0] + (b[0] - a[0]) * (i / count)
      const z = a[1] + (b[1] - a[1]) * (i / count)
      const lh = terrainBreakHeightAt(field, boundary, 'left', x, z)
      const rh = terrainBreakHeightAt(field, boundary, 'right', x, z)
      if (!Number.isFinite(lh) || !Number.isFinite(rh))
        refuse('no_terrain', 'Terrain-break traces must be finite.')
      left.minM = Math.min(left.minM, lh)
      left.maxM = Math.max(left.maxM, lh)
      right.minM = Math.min(right.minM, rh)
      right.maxM = Math.max(right.maxM, rh)
      const drop = lh - rh
      dropMinM = Math.min(dropMinM, Math.abs(drop))
      dropMaxM = Math.max(dropMaxM, Math.abs(drop))
      if (i > 0) {
        const span = length / count
        if (previous * drop < 0) dropMinM = 0
        const vertArea =
          previous * drop < 0
            ? (span * (previous * previous + drop * drop)) /
              (2 * (Math.abs(previous) + Math.abs(drop)))
            : (span * (Math.abs(previous) + Math.abs(drop))) / 2
        faceAreaM2 += vertArea * slantFactor
      }
      previous = drop
      sampleCount++
    }
  }
  return {
    breakId: boundary.id,
    line: boundary.line,
    kind: boundary.kind,
    ...(boundary.batterDeg ? { batterDeg: boundary.batterDeg } : {}),
    lengthM,
    left,
    right,
    dropMinM,
    dropMaxM,
    faceAreaM2,
    ...(!exact
      ? {
          sampling: {
            approximate: true as const,
            method: 'side_isolated_trace_trapezoids',
            spacingM: field.spacing,
            sampleCount,
          },
        }
      : {}),
  }
}
