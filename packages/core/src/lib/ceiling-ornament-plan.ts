import type { CeilingMedallionConfig } from '../schema'

type Pt = readonly [number, number]

/** What an ornament without a finish of its own is drawn in: plaster white. */
export const CEILING_ORNAMENT_DEFAULT_COLOR = '#f5f2eb'

const clamp01 = (v: number) => Math.max(0, Math.min(1, v))

function pointInRing(pt: Pt, ring: readonly Pt[]): boolean {
  const [px, pz] = pt
  let inside = false
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, zi] = ring[i]!
    const [xj, zj] = ring[j]!
    if (zi > pz !== zj > pz && px < ((xj - xi) * (pz - zi)) / (zj - zi) + xi) {
      inside = !inside
    }
  }
  return inside
}

/** Whether a plan point lies on a ceiling: inside its outline and out of its holes. */
export function pointInCeiling(
  pt: Pt,
  polygon: readonly Pt[],
  holes: readonly (readonly Pt[])[],
): boolean {
  if (!pointInRing(pt, polygon)) return false
  for (const hole of holes) {
    if (hole.length >= 3 && pointInRing(pt, hole)) return false
  }
  return true
}

function polygonCentroid(poly: readonly Pt[]): [number, number] | null {
  if (poly.length < 3) return null
  let area2 = 0
  let cx = 0
  let cz = 0
  for (let i = 0; i < poly.length; i++) {
    const [x0, z0] = poly[i]!
    const [x1, z1] = poly[(i + 1) % poly.length]!
    const cross = x0 * z1 - x1 * z0
    area2 += cross
    cx += (x0 + x1) * cross
    cz += (z0 + z1) * cross
  }
  if (Math.abs(area2) < 1e-6) return null
  return [cx / (3 * area2), cz / (3 * area2)]
}

/** Find a clean interior centre for non-convex/L-shaped ceilings when centroid falls outside. */
function interiorPointFallback(
  polygon: readonly Pt[],
  holes: readonly (readonly Pt[])[],
): [number, number] | null {
  let minX = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let minZ = Number.POSITIVE_INFINITY
  let maxZ = Number.NEGATIVE_INFINITY
  for (const [x, z] of polygon) {
    if (x < minX) minX = x
    if (x > maxX) maxX = x
    if (z < minZ) minZ = z
    if (z > maxZ) maxZ = z
  }
  const steps = 9
  let best: [number, number] | null = null
  let bestDist = -1
  for (let ix = 1; ix < steps; ix++) {
    for (let iz = 1; iz < steps; iz++) {
      const candidate: [number, number] = [
        minX + ((maxX - minX) * ix) / steps,
        minZ + ((maxZ - minZ) * iz) / steps,
      ]
      if (!pointInCeiling(candidate, polygon, holes)) continue
      const d = minDistToRing(candidate, polygon)
      if (d > bestDist) {
        bestDist = d
        best = candidate
      }
    }
  }
  return best
}

function minDistToRing(pt: Pt, ring: readonly Pt[]): number {
  let best = Number.POSITIVE_INFINITY
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i]!
    const b = ring[(i + 1) % ring.length]!
    const dx = b[0] - a[0]
    const dz = b[1] - a[1]
    const lenSq = dx * dx + dz * dz
    const t = lenSq < 1e-12 ? 0 : clamp01(((pt[0] - a[0]) * dx + (pt[1] - a[1]) * dz) / lenSq)
    const d = Math.hypot(pt[0] - (a[0] + dx * t), pt[1] - (a[1] + dz * t))
    if (d < best) best = d
  }
  return best
}

/**
 * Resolve the medallion's [x, z] placement centre on a ceiling.
 * Returns null if the polygon is degenerate or an automatic centre falls inside a ceiling hole.
 */
export function resolveMedallionCenter(
  polygon: readonly Pt[],
  holes: readonly (readonly Pt[])[],
  config: Pick<CeilingMedallionConfig, 'at' | 'offset'>,
): [number, number] | null {
  if (polygon.length < 3) return null
  if (config.at) return [config.at[0], config.at[1]]
  const base = polygonCentroid(polygon)
  const dx = config.offset?.[0] ?? 0
  const dz = config.offset?.[1] ?? 0
  if (base) {
    const shifted: [number, number] = [base[0] + dx, base[1] + dz]
    if (pointInCeiling(shifted, polygon, holes)) return shifted
    // If centroid itself fell inside a hole (e.g. skylight shaft), skip automatic placement.
    if (pointInRing(shifted, polygon)) return null
  }
  const interior = interiorPointFallback(polygon, holes)
  if (!interior) return null
  const shifted: [number, number] = [interior[0] + dx, interior[1] + dz]
  return pointInCeiling(shifted, polygon, holes) ? shifted : null
}
