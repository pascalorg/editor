import { Vector2 } from 'three'

export function pointInPolygon(x: number, z: number, poly: [number, number][]) {
  let inside = false
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, zi] = poly[i]!
    const [xj, zj] = poly[j]!
    if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside
  }
  return inside
}

export function polygonArea(poly: [number, number][]) {
  let a = 0
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++)
    a += (poly[j]![0] + poly[i]![0]) * (poly[j]![1] - poly[i]![1])
  return a / 2
}

export function polygonCentroid(poly: [number, number][]) {
  let cx = 0
  let cz = 0
  let a = 0
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const f = poly[j]![0] * poly[i]![1] - poly[i]![0] * poly[j]![1]
    cx += (poly[j]![0] + poly[i]![0]) * f
    cz += (poly[j]![1] + poly[i]![1]) * f
    a += f
  }
  if (Math.abs(a) < 1e-9) return new Vector2(poly[0]?.[0] ?? 0, poly[0]?.[1] ?? 0)
  return new Vector2(cx / (3 * a), cz / (3 * a))
}

/** A point inside the polygon and outside its holes: the centroid when it is, else a scan. */
export function interiorPoint(poly: [number, number][], holes: [number, number][][] = []) {
  const inside = (x: number, z: number) =>
    pointInPolygon(x, z, poly) && !holes.some((hole) => pointInPolygon(x, z, hole))
  const c = polygonCentroid(poly)
  if (inside(c.x, c.y)) return c
  let minX = Number.POSITIVE_INFINITY
  let minZ = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxZ = Number.NEGATIVE_INFINITY
  for (const [x, z] of poly) {
    minX = Math.min(minX, x)
    maxX = Math.max(maxX, x)
    minZ = Math.min(minZ, z)
    maxZ = Math.max(maxZ, z)
  }
  for (let n = 4; n <= 32; n *= 2)
    for (let j = 1; j < n; j++)
      for (let i = 1; i < n; i++) {
        const x = minX + ((maxX - minX) * i) / n
        const z = minZ + ((maxZ - minZ) * j) / n
        if (inside(x, z)) return new Vector2(x, z)
      }
  return c
}
