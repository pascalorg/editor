import { distance2D, pointInPolygon, type Vec2 } from '../services/plan-geometry'

export const EPS_M = 0.005

function distanceToSegment(point: Vec2, from: Vec2, to: Vec2): number {
  const dx = to[0] - from[0]
  const dz = to[1] - from[1]
  const lengthSq = dx * dx + dz * dz
  const t =
    lengthSq === 0
      ? 0
      : Math.max(0, Math.min(1, ((point[0] - from[0]) * dx + (point[1] - from[1]) * dz) / lengthSq))
  return distance2D(point, [from[0] + dx * t, from[1] + dz * t])
}

/** Signed Euclidean distance to the outline: negative inside. */
export function outlineDistance(point: Vec2, outline: Vec2[]): number {
  let nearest = Number.POSITIVE_INFINITY
  for (let i = 0; i < outline.length; i++) {
    const to = outline[(i + 1) % outline.length] as Vec2
    nearest = Math.min(nearest, distanceToSegment(point, outline[i] as Vec2, to))
  }
  return pointInPolygon(point, outline, true) ? -nearest : nearest
}

/** How far the batter has risen (or fallen) `u` metres from the pad edge. */
export function batterRise(u: number, run: number, riserM?: number): number {
  if (!riserM) return u / run
  return riserM * Math.floor(u / (run * riserM) + 1e-9)
}

/** The horizontal run of a bank that climbs `heightM`: where `batterRise` first reaches it. */
export function bankRunM(heightM: number, run: number, riserM?: number): number {
  if (heightM <= 0) return 0
  return riserM ? Math.ceil(heightM / riserM - 1e-9) * run * riserM : heightM * run
}

/** The convex hull of a set of points, counter-clockwise in the site frame (shoelace area positive). */
export function convexHull(points: Vec2[]): Vec2[] {
  const sorted = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const cross = (o: Vec2, a: Vec2, b: Vec2) =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])
  const half = (list: Vec2[]) => {
    const chain: Vec2[] = []
    for (const p of list) {
      while (
        chain.length >= 2 &&
        cross(chain[chain.length - 2] as Vec2, chain[chain.length - 1] as Vec2, p) <= 0
      )
        chain.pop()
      chain.push(p)
    }
    chain.pop()
    return chain
  }
  return [...half(sorted), ...half([...sorted].reverse())]
}
