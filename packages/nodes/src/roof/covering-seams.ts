import type { RoofCovering } from '@pascal-app/core'
import { BufferAttribute, BufferGeometry, Vector3 } from 'three'
import {
  type ConeAxis,
  facetPoint,
  facetReach,
  facetSpans,
  intersectSpans,
  type RoofCrease,
  type RoofFacet,
  roofCreases,
  roofFacets,
  type Span,
  subtractSpan,
} from './covering-surface'

export type SeamCovering = Extract<RoofCovering, { profile: 'standing-seam' }>

/** Seams above this in one shell are spaced wider instead of growing without bound. */
const MAX_SEAMS = 4096
/** Sheet this level is a membrane, with no fall line for a seam to follow. */
const LEVEL = 0.9995
/** Seams are folded shut just short of every edge, metres. */
const END_CLEARANCE = 0.02
const MIN_SEAM = 0.15
/** Feet and flanges sink this far, so no edge of them floats over the sheet. */
const SINK = 0.004
/** The flat wing of a ridge roll on each slope, metres from the ridge line. */
const FLANGE = 0.12
const FLANGE_LIFT = 0.006

type Section = { offset: number; height: number; nx: number; ny: number }

/** Indexed triangles with analytic normals; the caller owns the finished geometry. */
class Sheet {
  readonly positions: number[] = []
  readonly normals: number[] = []
  readonly uvs: number[] = []
  readonly indices: number[] = []

  vertex(point: Vector3, normal: Vector3, uv: [number, number]): number {
    this.positions.push(point.x, point.y, point.z)
    this.normals.push(normal.x, normal.y, normal.z)
    this.uvs.push(uv[0], uv[1])
    return this.positions.length / 3 - 1
  }

  /** Quads between two rows of equal length, counter-clockwise seen from outside. */
  strip(first: readonly number[], second: readonly number[]) {
    for (let i = 0; i + 1 < first.length; i++) {
      const a = first[i]!
      const b = first[i + 1]!
      const c = second[i + 1]!
      const d = second[i]!
      this.indices.push(a, b, c, a, c, d)
    }
  }

  build(): BufferGeometry | null {
    if (!this.indices.length || !this.positions.every(Number.isFinite)) return null
    const geometry = new BufferGeometry()
    geometry.setAttribute('position', new BufferAttribute(new Float32Array(this.positions), 3))
    geometry.setAttribute('normal', new BufferAttribute(new Float32Array(this.normals), 3))
    geometry.setAttribute('uv', new BufferAttribute(new Float32Array(this.uvs), 2))
    geometry.setIndex(this.indices)
    geometry.computeBoundingBox()
    geometry.computeBoundingSphere()
    return geometry
  }
}

/** A crisp fold when low, a rounded roll when tall: a flat crown on steep, slightly battered sides. */
function seamSection(relief: number): Section[] {
  const half = relief * 0.42
  return [
    { offset: -half * 1.25, height: -SINK, nx: -0.97, ny: 0.24 },
    { offset: -half, height: relief * 0.7, nx: -0.92, ny: 0.39 },
    { offset: -half * 0.45, height: relief, nx: -0.26, ny: 0.97 },
    { offset: half * 0.45, height: relief, nx: 0.26, ny: 0.97 },
    { offset: half, height: relief * 0.7, nx: 0.92, ny: 0.39 },
    { offset: half * 1.25, height: -SINK, nx: 0.97, ny: 0.24 },
  ]
}

/** One seam from `span[0]` down to `span[1]` along (dx, dy) in the facet, closed at both ends. */
function addSeam(
  sheet: Sheet,
  facet: RoofFacet,
  section: readonly Section[],
  relief: number,
  [x, y, dx, dy]: [number, number, number, number],
  [start, end]: Span,
) {
  const along = facet.across.clone().multiplyScalar(dx).addScaledVector(facet.down, dy)
  // Perpendicular in the facet's own (across, down) metres.
  const sx = -dy
  const sy = dx
  const side = facet.across.clone().multiplyScalar(sx).addScaledVector(facet.down, sy)
  const row = (t: number, scale: number, lean: number) =>
    section.map(({ offset, height, nx, ny }) => {
      const u = x + dx * t + sx * offset
      const v = y + dy * t + sy * offset
      const lift = height > 0 ? height * scale : height
      const normal = side
        .clone()
        .multiplyScalar(nx)
        .addScaledVector(facet.normal, ny)
        .addScaledVector(along, lean)
        .normalize()
      const unrolled = offset + Math.sign(offset) * Math.max(0, lift)
      return sheet.vertex(
        facetPoint(facet, u, v, lift),
        normal,
        facet.uvAt(x + dx * t + sx * unrolled, y + dy * t + sy * unrolled),
      )
    })
  const fold = relief * 0.6
  const rows = [
    row(start, 0, -1.2),
    row(start + fold, 1, -0.3),
    row(end - fold, 1, 0.3),
    row(end, 0, 1.2),
  ]
  // side x along = -normal, so walking the section from + to - keeps the outside in front.
  for (let i = 0; i + 1 < rows.length; i++)
    sheet.strip([...rows[i]!].reverse(), [...rows[i + 1]!].reverse())
}

/** Keeps seams clear of a ridge flange, or folded shut against a bare ridge. */
function clearCreases(
  spans: Span[],
  facet: RoofFacet,
  creases: readonly RoofCrease[],
  clearance: number,
  [x, y, dx, dy]: [number, number, number, number],
): Span[] {
  let result = spans
  for (const crease of creases) {
    const side = crease.sides.find((candidate) => candidate.facet === facet)
    if (!side) continue
    const ix = side.inward.dot(facet.across)
    const iy = side.inward.dot(facet.down)
    const rate = dx * ix + dy * iy
    if (Math.abs(rate) < 1e-4) continue
    const from = (x - crease.a.dot(facet.across)) * ix + (y - crease.a.dot(facet.down)) * iy
    const near = (-clearance - from) / rate
    const far = (clearance - from) / rate
    const middle = facetPoint(facet, x + (dx * -from) / rate, y + (dy * -from) / rate)
    const along = middle.sub(crease.a).dot(crease.axis)
    const slack = clearance / Math.max(0.05, Math.abs(rate))
    if (along < -slack || along > crease.length + slack) continue
    result = subtractSpan(result, [Math.min(near, far), Math.max(near, far)])
  }
  return result
}

function planarSeams(
  sheet: Sheet,
  facet: RoofFacet,
  creases: readonly RoofCrease[],
  covering: SeamCovering,
  spacing: number,
  clearance: number,
) {
  const section = seamSection(covering.relief)
  const half = covering.relief * 0.42 * 1.25
  const width = facet.maxAcross - facet.minAcross
  // Full bays centred on the slope, so opposite slopes line up at the ridge.
  const bays = Math.max(1, Math.floor(width / spacing + 1e-6))
  const first = (facet.minAcross + facet.maxAcross) / 2 - (bays * spacing) / 2
  for (let i = 0; i <= bays; i++) {
    const x = first + i * spacing
    const covered = intersectSpans(
      intersectSpans(facetSpans(facet, x - half, 0, 0, 1), facetSpans(facet, x, 0, 0, 1)),
      facetSpans(facet, x + half, 0, 0, 1),
    ).map(([start, end]): Span => [start + END_CLEARANCE, end - END_CLEARANCE])
    const line: [number, number, number, number] = [x, 0, 0, 1]
    for (const span of clearCreases(covered, facet, creases, clearance, line))
      if (span[1] - span[0] >= MIN_SEAM) addSeam(sheet, facet, section, covering.relief, line, span)
  }
}

/** Radial seams; every second one stops as the bays close up towards the point. */
function conicalSeams(
  sheet: Sheet,
  cone: ConeAxis,
  facets: readonly RoofFacet[],
  creases: readonly RoofCrease[],
  covering: SeamCovering,
  spacing: number,
  clearance: number,
) {
  const section = seamSection(covering.relief)
  const count = Math.max(8, Math.round((2 * Math.PI * cone.radius) / spacing / 4) * 4)
  for (let i = 0; i < count; i++) {
    const angle = ((i + 0.5) / count) * Math.PI * 2
    const radial = new Vector3(Math.cos(angle), 0, Math.sin(angle))
    const nearest = cone.radius * (i % 2 ? 0.45 : i % 4 ? 0.2 : 0.06)
    for (const facet of facets) {
      const fall = -facet.normal.dot(radial) / facet.normal.y
      if (fall > -1e-4) continue
      const run = Math.hypot(1, fall)
      const direction = radial.clone().setY(fall).divideScalar(run)
      const apex = new Vector3(cone.x, 0, cone.z)
      apex.y = (facet.offset - facet.normal.x * cone.x - facet.normal.z * cone.z) / facet.normal.y
      const line: [number, number, number, number] = [
        apex.dot(facet.across),
        apex.dot(facet.down),
        direction.dot(facet.across),
        direction.dot(facet.down),
      ]
      const spans = facetSpans(facet, ...line)
        .filter(([, end]) => end > 0)
        .map(
          ([start, end]): Span => [
            Math.max(start + END_CLEARANCE, nearest * run),
            end - END_CLEARANCE,
          ],
        )
      let drawn = false
      for (const span of clearCreases(spans, facet, creases, clearance, line)) {
        if (span[1] - span[0] < MIN_SEAM) continue
        addSeam(sheet, facet, section, covering.relief, line, span)
        drawn = true
      }
      // A seam on the joint of two facets belongs to one of them.
      if (drawn) break
    }
  }
}

/** A round metal roll with a flat wing on each slope, following one ridge, hip or slope break. */
function addRoll(sheet: Sheet, crease: RoofCrease, relief: number) {
  const { a, axis, length, sides } = crease
  const outward = sides[0].facet.normal.clone().add(sides[1].facet.normal).normalize()
  const radius = Math.max(0.035, relief * 1.15)
  const reachAt = (t: number) => {
    const origin = a.clone().addScaledVector(axis, t)
    return sides.map(({ facet, inward }) => facetReach(facet, origin, inward, FLANGE))
  }
  // The section only changes where a slope is narrower than the flange.
  const stations = [0, 0.02, 0.05, 0.1, 0.18, 0.3]
    .flatMap((t) => [t, length - t])
    .concat(Array.from({ length: Math.floor(length / 0.5) }, (_, i) => (i + 1) * 0.5))
    .filter((t) => t >= 0 && t <= length)
    .sort((p, q) => p - q)
    .filter((t, i, all) => i === 0 || t - all[i - 1]! > 1e-3)
    .map((t) => ({ t, reach: reachAt(Math.min(length - 1e-3, Math.max(1e-3, t))) }))
  const rings = stations.filter(({ reach }, i) => {
    const before = stations[i - 1]?.reach
    const after = stations[i + 1]?.reach
    return (
      !before ||
      !after ||
      reach.some((r, k) => Math.abs(r - before[k]!) > 1e-3 || Math.abs(r - after[k]!) > 1e-3)
    )
  })
  sides.forEach(({ facet, inward }, sideIndex) => {
    // The roll's quarter on this slope: from its crown round to where it meets the flange.
    const lateral = inward.clone().addScaledVector(outward, -inward.dot(outward)).normalize()
    const centre = radius * 0.5
    const rows = rings.map(({ t, reach }) => {
      const origin = a.clone().addScaledVector(axis, t)
      const row: number[] = []
      const add = (point: Vector3, normal: Vector3, unrolled: number) => {
        const flat = origin.clone().addScaledVector(inward, unrolled)
        row.push(
          sheet.vertex(point, normal, facet.uvAt(flat.dot(facet.across), flat.dot(facet.down))),
        )
      }
      const arc = 4
      for (let i = 0; i <= arc; i++) {
        const angle = (i / arc) * Math.PI * 0.62
        const normal = outward
          .clone()
          .multiplyScalar(Math.cos(angle))
          .addScaledVector(lateral, Math.sin(angle))
        const point = origin
          .clone()
          .addScaledVector(outward, centre)
          .addScaledVector(normal, radius)
        add(point, normal, radius * angle)
      }
      // Where the slope runs out (a hip's foot) the wing stays tucked under the roll, never folded.
      const inner = radius * 0.95
      const width = Math.max(inner, reach[sideIndex]!)
      add(
        origin.clone().addScaledVector(inward, inner).addScaledVector(facet.normal, FLANGE_LIFT),
        facet.normal,
        inner,
      )
      const lip = origin.clone().addScaledVector(inward, width)
      const edge = lip.clone().addScaledVector(facet.normal, FLANGE_LIFT)
      add(edge, facet.normal, width)
      // The lip folds down into the sheet: its own corner, so the flange stays flat-shaded.
      add(edge, inward, width)
      add(lip.addScaledVector(facet.normal, -SINK), inward, width)
      return row
    })
    // Which way round is outside depends on which slope lies left of the axis.
    const flip = lateral.clone().cross(axis).dot(outward) < 0
    for (let i = 0; i + 1 < rows.length; i++)
      if (flip) sheet.strip(rows[i + 1]!, rows[i]!)
      else sheet.strip(rows[i]!, rows[i + 1]!)
    for (const [row, normal] of [
      [rings[0]!, axis.clone().negate()],
      [rings.at(-1)!, axis.clone()],
    ] as const) {
      const origin = a.clone().addScaledVector(axis, row.t)
      const uv = facet.uvAt(origin.dot(facet.across), origin.dot(facet.down))
      const hub = sheet.vertex(origin.clone().addScaledVector(outward, -SINK), normal, uv)
      const rim = Array.from({ length: 5 }, (_, i) => {
        const angle = (i / 4) * Math.PI * 0.62
        const point = origin
          .clone()
          .addScaledVector(outward, centre + radius * Math.cos(angle))
          .addScaledVector(lateral, radius * Math.sin(angle))
        return sheet.vertex(point, normal, uv)
      })
      const front = flip === normal.dot(axis) > 0
      for (let i = 0; i + 1 < rim.length; i++)
        sheet.indices.push(hub, ...(front ? [rim[i + 1]!, rim[i]!] : [rim[i]!, rim[i + 1]!]))
    }
  })
}

/**
 * Raised seams, and with `caps` the ridge rolls, for one finished shell: a single mesh in the
 * shell's own frame and texture coordinates, so it wears the shell's own top material.
 */
export function createStandingSeamGeometry(
  shell: BufferGeometry,
  covering: SeamCovering,
  cones: readonly ConeAxis[] = [],
): BufferGeometry | null {
  const facets = roofFacets(shell, cones)
  if (!facets.length) return null
  const creases = roofCreases(facets)
  const clearance = covering.caps ? FLANGE + 0.01 : END_CLEARANCE
  const falling = facets.filter((facet) => facet.normal.y < LEVEL)
  const planar = falling.filter((facet) => !facet.cone)
  const total = planar.reduce(
    (sum, facet) => sum + (facet.maxAcross - facet.minAcross) / covering.width,
    0,
  )
  const spacing = covering.width * Math.max(1, Math.ceil(total / MAX_SEAMS))
  const sheet = new Sheet()
  for (const facet of planar) planarSeams(sheet, facet, creases, covering, spacing, clearance)
  for (const cone of cones) {
    const own = falling.filter((facet) => facet.cone === cone)
    if (own.length) conicalSeams(sheet, cone, own, creases, covering, spacing, clearance)
  }
  if (covering.caps) for (const crease of creases) addRoll(sheet, crease, covering.relief)
  return sheet.build()
}
