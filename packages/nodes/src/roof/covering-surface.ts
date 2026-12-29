import { type BufferGeometry, Vector3 } from 'three'

export const TOP_SLOT = 3
/** A face this much upward (unit normal Y) is covering, not an edge band. */
const UPWARD = 0.02
/** How far CSG interpolation may leave a vertex off its own plane or edge, metres. */
const WELD = 0.003
/** A split shorter than this in one line is a T-junction, not an opening, metres. */
const JOIN = 0.006
/** Sheathing and underlay lie at most this far under the covering they carry, metres. */
const BUILD_UP = 0.3
const DOWN = new Vector3(0, -1, 0)

export type Span = [start: number, end: number]

/** A cone's vertical axis and horizontal reach, in the shell's own frame. */
export type ConeAxis = { x: number; z: number; radius: number }

/**
 * One plane of the finished covering, as the shell was really built: trims, valleys, dormers and
 * hidden parts under another wing are already cut out of its triangles. `triangles` hold
 * (across, down) metres; `down` is the fall line.
 */
export type RoofFacet = {
  normal: Vector3
  offset: number
  across: Vector3
  down: Vector3
  triangles: number[][]
  minAcross: number
  maxAcross: number
  cone: ConeAxis | null
  /** The shell's own texture coordinates, continued over the plane. */
  uvAt(across: number, down: number): [number, number]
}

/** A convex line between two facets: a ridge or hip, or the break of a mansard or gambrel. */
export type RoofCrease = {
  a: Vector3
  b: Vector3
  axis: Vector3
  length: number
  kind: 'ridge' | 'break'
  sides: [CreaseSide, CreaseSide]
}
export type CreaseSide = { facet: RoofFacet; inward: Vector3 }

type Corner = { point: Vector3; u: number; v: number }
type SourceTriangle = { corners: [Corner, Corner, Corner]; normal: Vector3; area: number }

function sourceTriangles(geometry: BufferGeometry): SourceTriangle[] {
  const position = geometry.getAttribute('position')
  const uv = geometry.getAttribute('uv')
  const index = geometry.index
  const result: SourceTriangle[] = []
  const corner = (slot: number): Corner => {
    const i = index ? index.getX(slot) : slot
    return {
      point: new Vector3().fromBufferAttribute(position, i),
      u: uv ? uv.getX(i) : 0,
      v: uv ? uv.getY(i) : 0,
    }
  }
  const total = index?.count ?? position?.count ?? 0
  for (const group of geometry.groups) {
    if (group.materialIndex !== TOP_SLOT) continue
    const end = Math.min(total, group.start + group.count)
    for (let i = group.start; i + 2 < end; i += 3) {
      const corners: SourceTriangle['corners'] = [corner(i), corner(i + 1), corner(i + 2)]
      const [a, b, c] = corners
      const normal = b.point.clone().sub(a.point).cross(c.point.clone().sub(a.point))
      const doubled = normal.length()
      if (!(doubled > 1e-7)) continue
      normal.divideScalar(doubled)
      if (normal.y <= UPWARD) continue
      result.push({ corners, normal, area: doubled / 2 })
    }
  }
  // Large triangles define the planes; the slivers CSG leaves beside them join by position.
  return result.sort((a, b) => b.area - a.area)
}

function affineUv(triangle: SourceTriangle, across: Vector3, down: Vector3): RoofFacet['uvAt'] {
  const [a, b, c] = triangle.corners
  const x0 = a.point.dot(across)
  const y0 = a.point.dot(down)
  const x1 = b.point.dot(across) - x0
  const y1 = b.point.dot(down) - y0
  const x2 = c.point.dot(across) - x0
  const y2 = c.point.dot(down) - y0
  const det = x1 * y2 - x2 * y1
  const solve = (p: number, q: number, r: number) => {
    const dx = ((q - p) * y2 - (r - p) * y1) / det
    const dy = ((r - p) * x1 - (q - p) * x2) / det
    return (x: number, y: number) => p + dx * (x - x0) + dy * (y - y0)
  }
  const u = solve(a.u, b.u, c.u)
  const v = solve(a.v, b.v, c.v)
  return (x, y) => [u(x, y), v(x, y)]
}

/** A cone's facets fall straight away from its axis, inside its own circle. */
function coneOf(facet: RoofFacet, points: Vector3[], cones: readonly ConeAxis[]): ConeAxis | null {
  for (const cone of cones) {
    let x = 0
    let z = 0
    let inside = true
    for (const point of points) {
      const dx = point.x - cone.x
      const dz = point.z - cone.z
      x += dx
      z += dz
      if (Math.hypot(dx, dz) > cone.radius) inside = false
    }
    const reach = Math.hypot(x, z)
    if (!inside || reach < 1e-6) continue
    const fall = Math.hypot(facet.down.x, facet.down.z)
    // Half of one facet of the coarsest native cone, with room for a cut facet's centre.
    if (fall > 1e-6 && (x * facet.down.x + z * facet.down.z) / (reach * fall) > 0.99) return cone
  }
  return null
}

const insideFlat = (t: readonly number[], x: number, y: number) => {
  const side = (i: number, j: number) =>
    (t[j]! - t[i]!) * (y - t[i + 1]!) - (t[j + 1]! - t[i + 1]!) * (x - t[i]!)
  const [a, b, c] = [side(0, 2), side(2, 4), side(4, 0)]
  return (a >= 0 && b >= 0 && c >= 0) || (a <= 0 && b <= 0 && c <= 0)
}

/** The shell also carries the sheathing in the covering's slot: drop what lies just under a covering. */
function dropBuried(facets: RoofFacet[]): RoofFacet[] {
  for (const lower of facets) {
    const over = facets.filter((facet) => {
      const gap = facet.offset - lower.offset
      return gap > WELD && gap < BUILD_UP && facet.normal.dot(lower.normal) > 0.99
    })
    if (!over.length) continue
    lower.triangles = lower.triangles.filter((t) => {
      const cx = (t[0]! + t[2]! + t[4]!) / 3
      const cy = (t[1]! + t[3]! + t[5]!) / 3
      return ![0, 2, 4].every((i) => {
        // Just inside each corner: the two layers rarely end on the same line.
        const point = facetPoint(lower, cx + (t[i]! - cx) * 0.9, cy + (t[i + 1]! - cy) * 0.9)
        return over.some((facet) => {
          const u = point.dot(facet.across)
          const v = point.dot(facet.down)
          return facet.triangles.some((other) => insideFlat(other, u, v))
        })
      })
    })
  }
  return facets.filter((facet) => facet.triangles.length > 0)
}

/** The covering planes of a finished shell (`TOP_SLOT` faces that look up). */
export function roofFacets(geometry: BufferGeometry, cones: readonly ConeAxis[] = []): RoofFacet[] {
  const facets: Array<RoofFacet & { points: Vector3[] }> = []
  for (const triangle of sourceTriangles(geometry)) {
    const points = triangle.corners.map((corner) => corner.point)
    let facet = facets.find(
      (candidate) =>
        candidate.normal.dot(triangle.normal) > 0.98 &&
        points.every(
          (point) => Math.abs(point.dot(candidate.normal) - candidate.offset) < WELD / 2,
        ),
    )
    if (!facet) {
      const normal = triangle.normal
      const down = DOWN.clone().projectOnPlane(normal)
      if (down.lengthSq() < 1e-8) down.set(0, 0, 1).projectOnPlane(normal)
      down.normalize()
      const across = new Vector3().crossVectors(down, normal).normalize()
      facet = {
        normal,
        offset: points[0]!.dot(normal),
        across,
        down,
        triangles: [],
        minAcross: Number.POSITIVE_INFINITY,
        maxAcross: Number.NEGATIVE_INFINITY,
        cone: null,
        uvAt: affineUv(triangle, across, down),
        points: [],
      }
      facets.push(facet)
    }
    const flat = points.flatMap((point) => [point.dot(facet.across), point.dot(facet.down)])
    facet.triangles.push(flat)
    facet.points.push(...points)
    facet.minAcross = Math.min(facet.minAcross, flat[0]!, flat[2]!, flat[4]!)
    facet.maxAcross = Math.max(facet.maxAcross, flat[0]!, flat[2]!, flat[4]!)
  }
  for (const facet of facets) facet.cone = coneOf(facet, facet.points, cones)
  return dropBuried(facets)
}

export function facetPoint(facet: RoofFacet, across: number, down: number, lift = 0): Vector3 {
  return new Vector3()
    .addScaledVector(facet.across, across)
    .addScaledVector(facet.down, down)
    .addScaledVector(facet.normal, facet.offset + lift)
}

export function mergeSpans(spans: Span[], gap = JOIN): Span[] {
  const result: Span[] = []
  for (const [start, end] of spans.sort((a, b) => a[0] - b[0])) {
    const last = result.at(-1)
    if (last && start <= last[1] + gap) last[1] = Math.max(last[1], end)
    else result.push([start, end])
  }
  return result
}

export function intersectSpans(first: readonly Span[], second: readonly Span[]): Span[] {
  return first.flatMap(([a, b]) =>
    second.flatMap(([c, d]): Span[] => {
      const start = Math.max(a, c)
      const end = Math.min(b, d)
      return end > start ? [[start, end]] : []
    }),
  )
}

export function subtractSpan(spans: readonly Span[], [from, to]: Span): Span[] {
  return spans.flatMap(([start, end]): Span[] => {
    if (to <= start || from >= end) return [[start, end]]
    const parts: Span[] = []
    if (from > start) parts.push([start, from])
    if (to < end) parts.push([to, end])
    return parts
  })
}

/** Where a line in the facet's (across, down) metres runs over covering that is really there. */
export function facetSpans(facet: RoofFacet, x: number, y: number, dx: number, dy: number): Span[] {
  const spans: Span[] = []
  for (const t of facet.triangles) {
    let start = Number.NEGATIVE_INFINITY
    let end = Number.POSITIVE_INFINITY
    const winding =
      (t[2]! - t[0]!) * (t[5]! - t[1]!) - (t[4]! - t[0]!) * (t[3]! - t[1]!) < 0 ? -1 : 1
    for (let i = 0; i < 6; i += 2) {
      const ax = t[i]!
      const ay = t[i + 1]!
      const ex = t[(i + 2) % 6]! - ax
      const ey = t[(i + 3) % 6]! - ay
      const inside = winding * (ex * (y - ay) - ey * (x - ax))
      const rate = winding * (ex * dy - ey * dx)
      if (Math.abs(rate) < 1e-9) {
        if (inside < -1e-7) end = Number.NEGATIVE_INFINITY
      } else if (rate > 0) start = Math.max(start, -inside / rate)
      else end = Math.min(end, -inside / rate)
    }
    if (end - start > 1e-5) spans.push([start, end])
  }
  return mergeSpans(spans)
}

/** How far the covering reaches from a point of its own edge before it stops, up to `limit`. */
export function facetReach(
  facet: RoofFacet,
  origin: Vector3,
  inward: Vector3,
  limit: number,
): number {
  // Start just inside: the edge itself may sit a rounding error off the triangles.
  const x = origin.dot(facet.across)
  const y = origin.dot(facet.down)
  const dx = inward.dot(facet.across)
  const dy = inward.dot(facet.down)
  const span = facetSpans(facet, x, y, dx, dy).find(([start, end]) => start < JOIN && end > JOIN)
  return span ? Math.min(limit, span[1]) : 0
}

/** Triangle edges of `facet` along a line, split by the side its covering lies on. */
function edgesAlong(
  facet: RoofFacet,
  origin: Vector3,
  axis: Vector3,
): { left: Span[]; right: Span[] } {
  const ox = origin.dot(facet.across)
  const oy = origin.dot(facet.down)
  const ax = axis.dot(facet.across)
  const ay = axis.dot(facet.down)
  const side = (x: number, y: number) => ax * (y - oy) - ay * (x - ox)
  const left: Span[] = []
  const right: Span[] = []
  for (const t of facet.triangles) {
    for (let i = 0; i < 6; i += 2) {
      const j = (i + 2) % 6
      const k = (i + 4) % 6
      if (Math.abs(side(t[i]!, t[i + 1]!)) > WELD || Math.abs(side(t[j]!, t[j + 1]!)) > WELD)
        continue
      const away = side(t[k]!, t[k + 1]!)
      if (Math.abs(away) <= WELD) continue
      const along = (n: number) => ax * (t[n]! - ox) + ay * (t[n + 1]! - oy)
      const span: Span = [Math.min(along(i), along(j)), Math.max(along(i), along(j))]
      ;(away > 0 ? left : right).push(span)
    }
  }
  return { left: mergeSpans(left), right: mergeSpans(right) }
}

/**
 * Every ridge, hip and slope break of the finished covering, only where both planes still meet.
 * A valley is concave and never returned; neither are the facet joints of a cone.
 */
export function roofCreases(facets: readonly RoofFacet[]): RoofCrease[] {
  const creases: RoofCrease[] = []
  for (let i = 0; i < facets.length; i++) {
    for (let j = i + 1; j < facets.length; j++) {
      const first = facets[i]!
      const second = facets[j]!
      const cosine = first.normal.dot(second.normal)
      if (cosine > 0.9976 || (first.cone && first.cone === second.cone)) continue
      const axis = new Vector3().crossVectors(first.normal, second.normal).normalize()
      const det = 1 - cosine * cosine
      const origin = new Vector3()
        .addScaledVector(first.normal, (first.offset - second.offset * cosine) / det)
        .addScaledVector(second.normal, (second.offset - first.offset * cosine) / det)
      const own = edgesAlong(first, origin, axis)
      if (!own.left.length && !own.right.length) continue
      const other = edgesAlong(second, origin, axis)
      const inward = (facet: RoofFacet, sign: number) =>
        new Vector3().crossVectors(facet.normal, axis).multiplyScalar(sign).normalize()
      for (const a of ['left', 'right'] as const) {
        for (const b of ['left', 'right'] as const) {
          const inA = inward(first, a === 'left' ? 1 : -1)
          const inB = inward(second, b === 'left' ? 1 : -1)
          // Convex: each plane falls below the other, continued.
          if (inA.dot(second.normal) >= -1e-4 || inB.dot(first.normal) >= -1e-4) continue
          for (const [start, end] of intersectSpans(own[a], other[b])) {
            if (end - start < 0.05) continue
            creases.push({
              a: origin.clone().addScaledVector(axis, start),
              b: origin.clone().addScaledVector(axis, end),
              axis,
              length: end - start,
              kind:
                Math.min(inA.y, inB.y) < -1e-3 && Math.max(inA.y, inB.y) > 1e-3 ? 'break' : 'ridge',
              sides: [
                { facet: first, inward: inA },
                { facet: second, inward: inB },
              ],
            })
          }
        }
      }
    }
  }
  return creases
}
