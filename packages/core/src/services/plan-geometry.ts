import type { WallNode } from '../schema'

export type Vec2 = [number, number]
export type Vec3 = [number, number, number]

export function distance2D(a: Vec2, b: Vec2): number {
  const dx = b[0] - a[0]
  const dz = b[1] - a[1]
  return Math.sqrt(dx * dx + dz * dz)
}

export function wallLength(wall: Pick<WallNode, 'start' | 'end'>): number {
  return distance2D(wall.start, wall.end)
}

export function clamp(value: number, min: number, max: number): number {
  if (max < min) return (min + max) / 2
  return Math.max(min, Math.min(max, value))
}

export function wallLocalXFromT(
  wall: Pick<WallNode, 'start' | 'end'>,
  t: number,
  width: number,
): number {
  const length = wallLength(wall)
  return clamp(t * length, width / 2, length - width / 2)
}

export function projectWorldPointToWallLocalX(
  wall: Pick<WallNode, 'start' | 'end'>,
  position: Vec3,
): number {
  const [sx, sz] = wall.start
  const [ex, ez] = wall.end
  const dx = ex - sx
  const dz = ez - sz
  const len = Math.sqrt(dx * dx + dz * dz)
  if (len === 0) return 0
  const px = position[0] - sx
  const pz = position[2] - sz
  const distance = px * (dx / len) + pz * (dz / len)
  return clamp(distance, 0, len)
}

export function polygonArea(points: Vec2[]): number {
  if (points.length < 3) return 0
  let area = 0
  for (let i = 0; i < points.length; i++) {
    const current = points[i]!
    const next = points[(i + 1) % points.length]!
    area += current[0] * next[1] - next[0] * current[1]
  }
  return Math.abs(area) / 2
}

export function polygonBounds(points: Vec2[]): {
  minX: number
  maxX: number
  minZ: number
  maxZ: number
  width: number
  depth: number
  centerX: number
  centerZ: number
} {
  const xs = points.map((p) => p[0])
  const zs = points.map((p) => p[1])
  const minX = Math.min(...xs)
  const maxX = Math.max(...xs)
  const minZ = Math.min(...zs)
  const maxZ = Math.max(...zs)
  return {
    minX,
    maxX,
    minZ,
    maxZ,
    width: maxX - minX,
    depth: maxZ - minZ,
    centerX: (minX + maxX) / 2,
    centerZ: (minZ + maxZ) / 2,
  }
}

export function pointInBoundsWithPadding(
  x: number,
  z: number,
  bounds: ReturnType<typeof polygonBounds>,
  padding: number,
): boolean {
  return (
    x >= bounds.minX + padding &&
    x <= bounds.maxX - padding &&
    z >= bounds.minZ + padding &&
    z <= bounds.maxZ - padding
  )
}

/** The shortest distance from a point to the segment a–b. */
export function distanceToSegment(point: Vec2, a: Vec2, b: Vec2): number {
  const dx = b[0] - a[0]
  const dz = b[1] - a[1]
  const length2 = dx * dx + dz * dz
  const t =
    length2 === 0
      ? 0
      : Math.max(0, Math.min(1, ((point[0] - a[0]) * dx + (point[1] - a[1]) * dz) / length2))
  return Math.hypot(point[0] - (a[0] + t * dx), point[1] - (a[1] + t * dz))
}

export function pointOnSegment(point: Vec2, a: Vec2, b: Vec2, tolerance = 1e-6): boolean {
  // A segment of no length (an outline's repeated corner) is its one point, not every point.
  if (a[0] === b[0] && a[1] === b[1]) return distance2D(point, a) <= tolerance
  const cross = (point[1] - a[1]) * (b[0] - a[0]) - (point[0] - a[0]) * (b[1] - a[1])
  if (Math.abs(cross) > tolerance) return false
  const dot = (point[0] - a[0]) * (b[0] - a[0]) + (point[1] - a[1]) * (b[1] - a[1])
  if (dot < -tolerance) return false
  const lenSq = (b[0] - a[0]) ** 2 + (b[1] - a[1]) ** 2
  return dot <= lenSq + tolerance
}

export function pointInPolygon(point: Vec2, polygon: Vec2[], includeBoundary = true): boolean {
  if (polygon.length < 3) return false
  let inside = false
  const [x, z] = point

  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const a = polygon[i]!
    const b = polygon[j]!
    if (pointOnSegment(point, a, b)) return includeBoundary

    const intersects =
      a[1] > z !== b[1] > z && x < ((b[0] - a[0]) * (z - a[1])) / (b[1] - a[1]) + a[0]
    if (intersects) inside = !inside
  }

  return inside
}

export function polygonContainsPolygon(outer: Vec2[], inner: Vec2[]): boolean {
  return inner.every((point) => pointInPolygon(point, outer, true))
}

/** The convex hull of plan points, with no point on a straight side. */
export function convexHull(points: readonly Vec2[]): [number, number][] {
  if (points.length <= 1) return points.map(([x, z]) => [x, z])
  const sorted = [...points].sort((a, b) => (a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1]))
  const unique = sorted.filter(
    (pt, idx) => idx === 0 || pt[0] !== sorted[idx - 1]![0] || pt[1] !== sorted[idx - 1]![1],
  )
  if (unique.length <= 2) return unique.map(([x, z]) => [x, z])
  const cross = (o: Vec2, a: Vec2, b: Vec2) =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])
  const lower: Vec2[] = []
  for (const pt of unique) {
    while (
      lower.length >= 2 &&
      cross(lower[lower.length - 2]!, lower[lower.length - 1]!, pt) <= 0
    ) {
      lower.pop()
    }
    lower.push(pt)
  }
  const upper: Vec2[] = []
  for (let i = unique.length - 1; i >= 0; i--) {
    const pt = unique[i]!
    while (
      upper.length >= 2 &&
      cross(upper[upper.length - 2]!, upper[upper.length - 1]!, pt) <= 0
    ) {
      upper.pop()
    }
    upper.push(pt)
  }
  lower.pop()
  upper.pop()
  return [...lower, ...upper].map(([x, z]) => [x, z])
}
