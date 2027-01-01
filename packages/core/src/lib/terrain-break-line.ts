import type { TerrainBreakNode } from '../schema/nodes/terrain-break'

export type TerrainBreakSide = 'left' | 'right'
export type TerrainBreakHeightValue = number | 'ground' | number[]
export type Point = [number, number]
export type BreakShape = {
  line: Point[]
  left: TerrainBreakHeightValue
  right: TerrainBreakHeightValue
  batterDeg?: number
}
export const EPS = 1e-10
const FAR_RAY = 1e6
export const AABB_PAD = 1e-2

function isFrozenLine(line: readonly Point[]): boolean {
  if (!Object.isFrozen(line)) return false
  for (let i = 0; i < line.length; i += 1) {
    const p = line[i]
    if (!Array.isArray(p) || !Object.isFrozen(p)) return false
  }
  return true
}

export function pointOnSegmentCoords(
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

export function segmentsIntersectCoords(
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

export function pointInTriangleCoords(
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

export type LineCacheEntry = {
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

export function lineCacheEntry(line: readonly Point[]): LineCacheEntry {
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
