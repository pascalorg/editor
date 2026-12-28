import {
  containsPoint,
  getRoofSegmentSurfaceY,
  intersection,
  type MultiPolygon,
  normalizeRoofSegmentTrim,
  type Ring,
  type RoofSegmentNode,
  union,
} from '@pascal-app/core'

type Surface = NonNullable<RoofSegmentNode['fittedSurface']>
const projection = new WeakMap<Surface, MultiPolygon>()

// Fit and plan share split vertices. Project once per immutable source,
// before applying the segment's editable scale or either parent transform.
function project(source: Surface): MultiPolygon {
  const cached = projection.get(source)
  if (cached) return cached
  const { positions, indices } = source
  const points: Ring = []
  for (let i = 0; i < positions.length; i += 3) points.push([positions[i]!, positions[i + 2]!])
  // Project the underside of a closed sheet once. Discard near-vertical
  // side faces whose sub-millimetre projections form spurious slivers.
  const front: MultiPolygon = [],
    back: MultiPolygon = []
  let frontArea = 0,
    backArea = 0
  const batches: MultiPolygon[] = []
  for (let i = 0; i < indices.length; i += 3) {
    const a = points[indices[i]!]!,
      b = points[indices[i + 1]!]!,
      c = points[indices[i + 2]!]!
    const area = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
    const ya = positions[3 * indices[i]! + 1]!,
      yb = positions[3 * indices[i + 1]! + 1]!,
      yc = positions[3 * indices[i + 2]! + 1]!
    if (
      Math.abs(area) < 1e-8 ||
      Math.abs(area) <
        0.02 *
          Math.hypot(
            (b[0] - a[0]) * (yc - ya) - (c[0] - a[0]) * (yb - ya),
            (b[1] - a[1]) * (yc - ya) - (c[1] - a[1]) * (yb - ya),
          )
    )
      continue
    if (area > 0) {
      back.push({ outer: [a, b, c], holes: [] })
      backArea += area
    } else {
      front.push({ outer: [a, b, c], holes: [] })
      frontArea -= area
    }
  }
  const faces = backArea >= 0.99 * frontArea ? back : front
  for (let i = 0; i < faces.length; i += 512) batches.push(union([faces.slice(i, i + 512)]))
  const result = batches.length === 1 ? batches[0]! : union(batches)
  projection.set(source, result)
  return result
}

const plans = new WeakMap<RoofSegmentNode, MultiPolygon>()

export function localFittedPlan(seg: RoofSegmentNode) {
  const source = seg.fittedSurface
  if (!source || seg.roofType !== 'shed' || seg.roofSystem === 'glazed') return null
  const cached = plans.get(seg)
  if (cached) return cached
  const scale = (points: Ring): Ring =>
    points.map(([x, z]) => [(x * seg.width) / source.width, (z * seg.depth) / source.depth])
  let polygons = project(source).map((p) => ({ outer: scale(p.outer), holes: p.holes.map(scale) }))
  // Edges and unequal corner cuts live in metres in the resized segment frame.
  // Intersect the actual source, retaining windows, disconnected pieces and even
  // a genuinely empty result (null is reserved for a synthetic roof).
  const t = normalizeRoofSegmentTrim(seg)
  if (Object.values(t).some((value) => value > 0)) {
    const left = -seg.width / 2 + t.left,
      right = seg.width / 2 - t.right
    const back = -seg.depth / 2 + t.back,
      front = seg.depth / 2 - t.front
    const boundary: Ring = [
      [left + t.backLeftX, back],
      [right - t.backRightX, back],
      [right, back + t.backRightZ],
      [right, front - t.frontRightZ],
      [right - t.frontRightX, front],
      [left + t.frontLeftX, front],
      [left, front - t.frontLeftZ],
      [left, back + t.backLeftZ],
    ]
    polygons = intersection(polygons, boundary)
  }
  plans.set(seg, polygons)
  return polygons
}

export function fittedPlan(
  seg: RoofSegmentNode,
  transform: (x: number, z: number) => readonly [number, number],
) {
  const polygons = localFittedPlan(seg)
  if (!polygons) return null
  const ring = (points: Ring): Ring => points.map(([x, z]) => [...transform(x, z)])
  return polygons.map((p) => ({ outer: ring(p.outer), holes: p.holes.map(ring) }))
}

// The renderer adds the measured vertex residuals to the edited slope.
// Interpolate those same residuals in source space, choosing the upper
// sheet when the source includes both faces. Void hits have no support.
export function fittedSurfaceY(seg: RoofSegmentNode, lx: number, lz: number): number | null {
  const source = seg.fittedSurface
  const plan = localFittedPlan(seg)
  if (!source || !plan || !containsPoint(plan, [lx, lz])) return null
  const x = (lx * source.width) / seg.width,
    z = (lz * source.depth) / seg.depth
  const { positions: p, indices } = source
  let highest = -Infinity
  for (let i = 0; i < indices.length; i += 3) {
    const a = 3 * indices[i]!,
      b = 3 * indices[i + 1]!,
      c = 3 * indices[i + 2]!
    const dx = x - p[a]!,
      dz = z - p[a + 2]!
    const bx = p[b]! - p[a]!,
      bz = p[b + 2]! - p[a + 2]!
    const cx = p[c]! - p[a]!,
      cz = p[c + 2]! - p[a + 2]!
    const det = bx * cz - cx * bz
    if (Math.abs(det) < 1e-12) continue
    const u = (dx * cz - dz * cx) / det,
      v = (dz * bx - dx * bz) / det
    if (u < -1e-7 || v < -1e-7 || u + v > 1 + 1e-7) continue
    highest = Math.max(highest, (1 - u - v) * p[a + 1]! + u * p[b + 1]! + v * p[c + 1]!)
  }
  return Number.isFinite(highest) ? getRoofSegmentSurfaceY(seg, lx, lz) + highest : null
}
