import { earcut } from '@pascal-app/core/earcut'
import { validateElementSurfaceChart } from '@pascal-app/core/element-transform'
import { geometryBounds, type PlainMeshPart } from '@pascal-app/core/geometry'

export type Point2 = [number, number]
export type Point3 = [number, number, number]
export type PlanarSurface = {
  surfaceId: string
  frame: { origin: Point3; uAxis: Point3; normal: Point3 }
  polygon: Point2[]
  thickness: number
  cutMode: 'analytic-2d' | 'none'
}
const EPS = 1e-8
const cross = (a: Point2, b: Point2, c: Point2) =>
  (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
export const signedArea = (ring: Point2[]) => {
  const o = ring[0]!
  return ring.reduce((sum, a, i) => sum + cross(o, a, ring[(i + 1) % ring.length]!), 0) / 2
}
const coordinateScale = (points: Point2[]) => {
  let scale = Number.MIN_VALUE
  for (const p of points) scale = Math.max(scale, Math.abs(p[0]), Math.abs(p[1]))
  return scale
}
const onEdge = (p: Point2, a: Point2, b: Point2) => {
  const tolerance =
    Math.max(
      Number.MIN_VALUE,
      Math.abs(p[0]),
      Math.abs(p[1]),
      Math.abs(a[0]),
      Math.abs(a[1]),
      Math.abs(b[0]),
      Math.abs(b[1]),
    ) *
    Number.EPSILON *
    16
  return (
    Math.abs(cross(a, b, p)) <= tolerance * Math.hypot(b[0] - a[0], b[1] - a[1]) &&
    p[0] >= Math.min(a[0], b[0]) - tolerance &&
    p[0] <= Math.max(a[0], b[0]) + tolerance &&
    p[1] >= Math.min(a[1], b[1]) - tolerance &&
    p[1] <= Math.max(a[1], b[1]) + tolerance
  )
}
function intersects(a: Point2, b: Point2, c: Point2, d: Point2) {
  return (
    onEdge(a, c, d) ||
    onEdge(b, c, d) ||
    onEdge(c, a, b) ||
    onEdge(d, a, b) ||
    (cross(a, b, c) * cross(a, b, d) < 0 && cross(c, d, a) * cross(c, d, b) < 0)
  )
}
export function inside(p: Point2, ring: Point2[]): boolean {
  let hit = false
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[j]!,
      b = ring[i]!
    if (onEdge(p, a, b)) return false
    if (
      a[1] > p[1] !== b[1] > p[1] &&
      p[0] < ((b[0] - a[0]) * (p[1] - a[1])) / (b[1] - a[1]) + a[0]
    )
      hit = !hit
  }
  return hit
}
export function validRing(input: readonly Point2[], label = 'polygon'): Point2[] {
  const ring = input.map((p): Point2 => [p[0], p[1]])
  if (ring.length > 3 && ring[0]![0] === ring.at(-1)![0] && ring[0]![1] === ring.at(-1)![1])
    ring.pop()
  const scale = coordinateScale(ring)
  if (
    ring.length < 3 ||
    !ring.flat().every(Number.isFinite) ||
    Math.abs(signedArea(ring)) <= scale ** 2 * Number.EPSILON * 16
  )
    throw new Error(`Degenerate ${label}`)
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i]!,
      b = ring[(i + 1) % ring.length]!
    if (Math.hypot(a[0] - b[0], a[1] - b[1]) <= scale * Number.EPSILON * 16)
      throw new Error(`Degenerate ${label} edge`)
    for (let j = i + 1; j < ring.length; j++) {
      if (j === i + 1 || (i === 0 && j === ring.length - 1)) continue
      if (intersects(a, b, ring[j]!, ring[(j + 1) % ring.length]!))
        throw new Error(`Self-intersecting ${label}`)
    }
  }
  return signedArea(ring) > 0 ? ring : ring.reverse()
}
function ringsIntersect(a: Point2[], b: Point2[]) {
  return a.some((p, i) =>
    b.some((q, j) => intersects(p, a[(i + 1) % a.length]!, q, b[(j + 1) % b.length]!)),
  )
}
function distanceToEdge(p: Point2, a: Point2, b: Point2) {
  const dx = b[0] - a[0],
    dy = b[1] - a[1]
  const t = Math.max(
    0,
    Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (dx * dx + dy * dy)),
  )
  return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy)
}
export function validateHoles(outer: Point2[], holes: Point2[][], scale = coordinateScale(outer)) {
  // Four Float32 relative epsilons leave room for chart-to-world conversion rounding.
  const gap = scale * 2 ** -21
  const tooClose = (a: Point2[], b: Point2[]) =>
    a.some((p) => b.some((q, i) => distanceToEdge(p, q, b[(i + 1) % b.length]!) <= gap)) ||
    b.some((p) => a.some((q, i) => distanceToEdge(p, q, a[(i + 1) % a.length]!) <= gap))
  for (const [i, hole] of holes.entries()) {
    if (
      !hole.every((p) => inside(p, outer)) ||
      ringsIntersect(outer, hole) ||
      tooClose(outer, hole)
    )
      throw new Error('Cut outside surface or overlapping its edge')
    for (const prior of holes.slice(0, i))
      if (
        tooClose(prior, hole) ||
        ringsIntersect(prior, hole) ||
        inside(hole[0]!, prior) ||
        inside(prior[0]!, hole)
      )
        throw new Error('Overlapping cuts are not accepted')
  }
}

/** Native hole elimination chooses the correct angular sector at duplicated bridges.
 * Restore every collinear boundary vertex on cap edges so caps and walls share edges. */
function triangulate(outer: Point2[], holes: Point2[][]) {
  const points = [outer, ...holes].flat()
  let offset = outer.length
  const starts = holes.map((h) => {
    const start = offset
    offset += h.length
    return start
  })
  const indices = earcut(points.flat(), 2, starts)
  const triangles: [Point2, Point2, Point2][] = []
  const sliver = (a: Point2, b: Point2, c: Point2) =>
    Math.abs(cross(a, b, c)) <=
    Number.EPSILON *
      16 *
      Math.hypot(b[0] - a[0], b[1] - a[1]) *
      Math.hypot(c[0] - a[0], c[1] - a[1])
  for (let i = 0; i < indices.length; i += 3) {
    const a = points[indices[i]!]!,
      b = points[indices[i + 1]!]!,
      c = points[indices[i + 2]!]!
    if (!sliver(a, b, c)) triangles.push([a, b, c])
  }
  for (let i = 0; i < triangles.length; i++) {
    const tri = triangles[i]!
    let split = false
    for (let j = 0; j < 3 && !split; j++) {
      const a = tri[j]!,
        b = tri[(j + 1) % 3]!,
        c = tri[(j + 2) % 3]!
      const p = points.find((p) => p !== a && p !== b && onEdge(p, a, b))
      if (p) {
        triangles[i] = [a, p, c]
        triangles.push([p, b, c])
        i--
        split = true
      }
    }
  }
  const expected = signedArea(outer) - holes.reduce((sum, h) => sum + signedArea(h), 0)
  const actual = triangles.reduce((sum, [a, b, c]) => sum + cross(a, b, c) / 2, 0)
  if (
    expected <= 0 ||
    Math.abs(actual - expected) > coordinateScale(points) ** 2 * Number.EPSILON * points.length * 32
  )
    throw new Error('Degenerate cut subtraction: incomplete triangulation')
  return triangles
}

export function surfaceAxes(surface: PlanarSurface) {
  validateElementSurfaceChart(surface)
  const { uAxis: u, normal: n } = surface.frame
  const v: Point3 = [
    n[1] * u[2] - n[2] * u[1],
    n[2] * u[0] - n[0] * u[2],
    n[0] * u[1] - n[1] * u[0],
  ]
  // Frozen CutIntent horizontal exception: top/underside polygons are in local X/Z.
  const horizontal =
    (surface.surfaceId === 'top' || surface.surfaceId === 'underside') && Math.abs(n[1]) > 1 - EPS
  return { u: horizontal ? ([1, 0, 0] as Point3) : u, v: horizontal ? ([0, 0, 1] as Point3) : v, n }
}
export function extrude(
  surface: PlanarSurface,
  inputs: Point2[][] = [],
  arc?: { rise: number; segments: number },
): PlainMeshPart {
  const outer = validRing(surface.polygon, 'surface polygon')
  const holes = inputs
    .map((h) => validRing(h, 'aperture'))
    .sort((a, b) =>
      JSON.stringify(a) < JSON.stringify(b) ? -1 : JSON.stringify(a) > JSON.stringify(b) ? 1 : 0,
    )
  validateHoles(
    outer,
    holes,
    Math.max(coordinateScale(outer), ...surface.frame.origin.map(Math.abs)),
  )
  if (!Number.isFinite(surface.thickness) || surface.thickness <= 0)
    throw new Error('Invalid extrusion thickness')
  const { u, v, n } = surfaceAxes(surface)
  const o = surface.frame.origin
  const span = surface.thickness
  const radius = arc ? span ** 2 / (8 * arc.rise) + arc.rise / 2 : 0
  if (arc && (arc.rise > span / 2 || outer.some(([, y]) => radius + y <= 0)))
    throw new Error('Invalid arch rise or inside radius')
  const sweep = arc ? 4 * Math.atan((2 * arc.rise) / span) : 0
  const angle = (depth: number) => sweep * (0.5 - depth / span)
  const turn = (vector: Point3, depth: number): Point3 => {
    if (!arc) return vector
    const a = angle(depth),
      c = Math.cos(a),
      s = Math.sin(a)
    return [c * vector[0] + s * vector[1], -s * vector[0] + c * vector[1], vector[2]]
  }
  const point = (p: Point2, depth: number): Point3 => {
    if (arc) {
      const a = angle(depth)
      return [
        Math.fround((radius + p[1]) * Math.sin(a)),
        Math.fround(arc.rise + p[1] - 2 * (radius + p[1]) * Math.sin(a / 2) ** 2),
        Math.fround(-p[0]),
      ]
    }
    return [0, 1, 2].map((i) =>
      Math.fround(o[i]! + u[i]! * p[0] + v[i]! * p[1] - n[i]! * depth),
    ) as Point3
  }
  const positions: number[] = [],
    normals: number[] = [],
    uvs: number[] = []
  const triangle = (a: Point3, b: Point3, c: Point3, wanted: Point3) => {
    const ab = b.map((x, i) => x - a[i]!),
      ac = c.map((x, i) => x - a[i]!)
    const normal: Point3 = [
      ab[1]! * ac[2]! - ab[2]! * ac[1]!,
      ab[2]! * ac[0]! - ab[0]! * ac[2]!,
      ab[0]! * ac[1]! - ab[1]! * ac[0]!,
    ]
    const length = Math.hypot(...normal)
    if (length === 0 || !Number.isFinite(length)) throw new Error('Degenerate extrusion triangle')
    const flip = normal.reduce((sum, x, i) => sum + x * wanted[i]!, 0) < 0
    positions.push(...a, ...(flip ? c : b), ...(flip ? b : c))
    const unit = normal.map((x) => (x / length) * (flip ? -1 : 1)) as Point3
    // Caps share the authored chart on both sides. Reveals keep world-up vertical,
    // with extrusion depth horizontal on jambs instead of rotating the finish.
    const cap = Math.abs(unit.reduce((sum, x, i) => sum + x * n[i]!, 0)) > 0.99
    const up = [0, 1, 0].map((x, i) => x - unit[1] * unit[i]!)
    const upLength = Math.hypot(...up)
    const bAxis = cap ? v : upLength > EPS ? up.map((x) => x / upLength) : n
    const t = cap
      ? u
      : [
          bAxis[1]! * unit[2] - bAxis[2]! * unit[1],
          bAxis[2]! * unit[0] - bAxis[0]! * unit[2],
          bAxis[0]! * unit[1] - bAxis[1]! * unit[0],
        ]
    // An orthonormal chart preserves metre-scale finishes on tilted caps and cut reveals too.
    for (const vertex of [a, flip ? c : b, flip ? b : c]) {
      normals.push(...unit)
      uvs.push(
        vertex.reduce((sum, x, i) => sum + x * t[i]!, 0),
        vertex.reduce((sum, x, i) => sum + x * bAxis[i]!, 0),
      )
    }
  }
  for (const [a, b, c] of triangulate(outer, holes)) {
    triangle(point(a, 0), point(b, 0), point(c, 0), turn(n, 0))
    triangle(
      point(a, surface.thickness),
      point(b, surface.thickness),
      point(c, surface.thickness),
      turn(n.map((x) => -x) as Point3, span),
    )
  }
  for (const ring of [outer, ...holes.map((h) => [...h].reverse())])
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i]!,
        b = ring[(i + 1) % ring.length]!
      const outward = u.map((x, k) => x * (b[1] - a[1]) - v[k]! * (b[0] - a[0])) as Point3
      const steps = arc?.segments ?? 1
      for (let j = 0; j < steps; j++) {
        const start = (span * j) / steps,
          end = (span * (j + 1)) / steps
        const normal = turn(outward, (start + end) / 2)
        triangle(point(a, start), point(a, end), point(b, start), normal)
        triangle(point(b, start), point(a, end), point(b, end), normal)
      }
    }
  const part: PlainMeshPart = {
    partId: 'body',
    materialSlot: 'body',
    positions: new Float32Array(positions),
    normals: new Float32Array(normals),
    uvs: new Float32Array(uvs),
    bounds: [0, 0, 0, 0, 0, 0],
  }
  part.bounds = geometryBounds([part])
  return part
}
