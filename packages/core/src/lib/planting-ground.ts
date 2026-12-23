import type { PlantingNode } from '../schema/nodes/planting'
import { linearColor, type Rgb } from './color-rgb'
import { triangulatePlanPolygon } from './earcut'
import type { GroundRead } from './ground-read'
import { type PlantingPoint, plantingArea, plantingEdgeDistance } from './planting-outline'
import { valueNoise3 } from './seeded-noise'

/** The bed dome is absent when the owner asks to leave the existing ground exposed. */
export function plantingGroundLift(
  node: Pick<PlantingNode, 'ground'>,
  outline: readonly PlantingPoint[],
  x: number,
  z: number,
): number {
  if (node.ground === 'none') return 0
  const t = Math.min(1, plantingEdgeDistance(outline, x, z) / 0.9)
  return 0.025 + 0.12 * t * t * (3 - 2 * t)
}

const middle = (a: PlantingPoint, b: PlantingPoint): PlantingPoint => [
  (a[0] + b[0]) / 2,
  (a[1] + b[1]) / 2,
]

/**
 * Roots stand on the rendered, piecewise-linear soil, not just its smooth analytical envelope.
 * Only polygon topology is retained; no vertex/normal/colour buffers are allocated by planning.
 */
export function plantingSurfaceHeight(
  node: PlantingNode,
  outline: readonly PlantingPoint[],
  ground: GroundRead,
): GroundRead['heightAt'] {
  if (node.ground === 'none') return ground.heightAt
  const triangles = triangulatePlanPolygon(outline)
  const inside = (a: PlantingPoint, b: PlantingPoint, c: PlantingPoint, x: number, z: number) => {
    const denominator = (b[1] - c[1]) * (a[0] - c[0]) + (c[0] - b[0]) * (a[1] - c[1])
    if (Math.abs(denominator) < 1e-14) return null
    const u = ((b[1] - c[1]) * (x - c[0]) + (c[0] - b[0]) * (z - c[1])) / denominator
    const v = ((c[1] - a[1]) * (x - c[0]) + (a[0] - c[0]) * (z - c[1])) / denominator
    return u >= -1e-9 && v >= -1e-9 && u + v <= 1 + 1e-9 ? ([u, v, 1 - u - v] as const) : null
  }
  const sample = (
    a: PlantingPoint,
    b: PlantingPoint,
    c: PlantingPoint,
    x: number,
    z: number,
    depth: number,
  ): number | null => {
    const weights = inside(a, b, c, x, z)
    if (!weights) return null
    if (depth > 0) {
      const ab = middle(a, b)
      const bc = middle(b, c)
      const ca = middle(c, a)
      return (
        sample(a, ab, ca, x, z, depth - 1) ??
        sample(ab, b, bc, x, z, depth - 1) ??
        sample(ca, bc, c, x, z, depth - 1) ??
        sample(ab, bc, ca, x, z, depth - 1)
      )
    }
    if (ground.regionAt) {
      const region = ground.regionAt(x, z)
      for (const point of [a, b, c, middle(a, b), middle(b, c), middle(c, a)])
        if (ground.regionAt(...point) !== region) return Number.NaN
    }
    return (
      weights[0] * (ground.heightAt(...a) + plantingGroundLift(node, outline, ...a)) +
      weights[1] * (ground.heightAt(...b) + plantingGroundLift(node, outline, ...b)) +
      weights[2] * (ground.heightAt(...c) + plantingGroundLift(node, outline, ...c))
    )
  }
  return (x, z) => {
    for (const [a, b, c] of triangles) {
      const y = sample(
        outline[a] as PlantingPoint,
        outline[b] as PlantingPoint,
        outline[c] as PlantingPoint,
        x,
        z,
        2,
      )
      if (y !== null) return y
    }
    return Number.NaN
  }
}

type EdgingCorner = {
  /** Where the outer face of the side before this corner ends, and that of the next one starts. */
  arriving: PlantingPoint
  leaving: PlantingPoint
  width: number
  bevelled: boolean
}

/**
 * The outer corners of the edging. Neighbouring sides meet on a mitre, so a curve has no open
 * joints. A mitre too long to look right is cut off with a bevel. Where a tight inward bend has no
 * room for one, the rim narrows into the corner instead, so its sides still meet.
 */
function edgingCorners(
  outline: readonly PlantingPoint[],
  thickness: number,
  sign: number,
): EdgingCorner[] {
  const sides = outline.map((a, i) => {
    const b = outline[(i + 1) % outline.length] as PlantingPoint
    const length = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1
    return { x: (sign * (b[1] - a[1])) / length, z: (-sign * (b[0] - a[0])) / length, length }
  })
  return outline.map((p, i) => {
    const before = sides[(i + sides.length - 1) % sides.length] as (typeof sides)[number]
    const after = sides[i] as (typeof sides)[number]
    const open = 1 + before.x * after.x + before.z * after.z
    const turn = sign * (before.x * after.z - before.z * after.x)
    // How far past the corner, along each side, the mitre reaches.
    const reach = (thickness * Math.abs(turn)) / open
    if (turn >= 0 && !(reach <= thickness * 1.75))
      return {
        arriving: [p[0] + before.x * thickness, p[1] + before.z * thickness],
        leaving: [p[0] + after.x * thickness, p[1] + after.z * thickness],
        width: thickness,
        bevelled: true,
      }
    // An inward mitre runs back along both sides, and may take up to half of the shorter one.
    // Outward it only lengthens them, however short they are.
    const room = Math.min(before.length, after.length) / 2
    const width = turn < 0 && reach > room ? (room * open) / -turn : thickness
    const outer: PlantingPoint = [
      p[0] + ((before.x + after.x) / open) * width,
      p[1] + ((before.z + after.z) / open) * width,
    ]
    return { arriving: outer, leaving: outer, width, bevelled: false }
  })
}

/**
 * Count or emit the same bounded surface. Triangulate the actual polygon rather than a centroid
 * fan (which would fill a concavity). Subdivision samples the shared dome and Site terrain.
 */
export function plantingGroundGeometry(
  node: PlantingNode,
  outline: readonly PlantingPoint[],
  ground: GroundRead,
  emitTriangle?: (a: Rgb, b: Rgb, c: Rgb, color: Rgb, part: 'ground' | 'edging') => void,
): number {
  let triangles = 0
  const home = (a: Rgb, b: Rgb, c: Rgb) => {
    if (![...a, ...b, ...c].every(Number.isFinite)) return false
    if (!ground.regionAt) return true
    const region = ground.regionAt(a[0], a[2])
    return (
      ground.regionAt(b[0], b[2]) === region &&
      ground.regionAt(c[0], c[2]) === region &&
      ground.regionAt((a[0] + b[0]) / 2, (a[2] + b[2]) / 2) === region &&
      ground.regionAt((b[0] + c[0]) / 2, (b[2] + c[2]) / 2) === region &&
      ground.regionAt((c[0] + a[0]) / 2, (c[2] + a[2]) / 2) === region
    )
  }
  let part: 'ground' | 'edging' = 'ground'
  const emit = (a: Rgb, b: Rgb, c: Rgb, color: Rgb) => {
    // The rim stands outside the bed, maybe over a paving beside it: its sides are checked whole.
    if (part === 'edging' ? ![...a, ...b, ...c].every(Number.isFinite) : !home(a, b, c)) return
    triangles++
    if (emitTriangle) emitTriangle(a, b, c, color, part)
  }
  if (node.ground !== 'none') {
    const color = linearColor(node.ground === 'soil' ? '#594333' : '#49392b')
    const height = (p: PlantingPoint): Rgb => [
      p[0],
      ground.heightAt(p[0], p[1]) + plantingGroundLift(node, outline, ...p),
      p[1],
    ]
    const face = (a: PlantingPoint, b: PlantingPoint, c: PlantingPoint, depth: number) => {
      if (depth > 0) {
        const ab = middle(a, b)
        const bc = middle(b, c)
        const ca = middle(c, a)
        face(a, ab, ca, depth - 1)
        face(ab, b, bc, depth - 1)
        face(ca, bc, c, depth - 1)
        face(ab, bc, ca, depth - 1)
        return
      }
      const pa = height(a)
      const pb = height(b)
      const pc = height(c)
      const tone =
        0.9 +
        0.15 * valueNoise3(node.seed, (a[0] + b[0] + c[0]) * 0.9, 0, (a[1] + b[1] + c[1]) * 0.9)
      const shade: Rgb = [color[0] * tone, color[1] * tone, color[2] * tone]
      if ((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]) > 0) emit(pa, pc, pb, shade)
      else emit(pa, pb, pc, shade)
    }
    for (const [a, b, c] of triangulatePlanPolygon(outline))
      face(outline[a] as PlantingPoint, outline[b] as PlantingPoint, outline[c] as PlantingPoint, 2)
  }
  if (node.edging !== 'none') {
    part = 'edging'
    const color = linearColor(node.edging === 'steel' ? '#555a55' : '#99958a')
    const thickness = node.edging === 'steel' ? 0.015 : 0.065
    const rise = node.edging === 'steel' ? 0.065 : 0.09
    // Wound the other way, an outline turns every face inside out.
    const sign = plantingArea(outline) > 0 ? 1 : -1
    const quad = (a: Rgb, b: Rgb, c: Rgb, d: Rgb) => {
      if (sign > 0) {
        emit(a, b, c, color)
        emit(a, c, d, color)
      } else {
        emit(a, c, b, color)
        emit(a, d, c, color)
      }
    }
    const at = (p: PlantingPoint, lift: number): Rgb => [p[0], lift, p[1]]
    const corners = edgingCorners(outline, thickness, sign)
    for (let i = 0; i < outline.length; i++) {
      const next = (i + 1) % outline.length
      const a = outline[i] as PlantingPoint
      const b = outline[next] as PlantingPoint
      if (ground.regionAt) {
        // A side across a step in the ground would bridge it.
        const region = ground.regionAt(...a)
        if (ground.regionAt(...b) !== region || ground.regionAt(...middle(a, b)) !== region)
          continue
      }
      const from = corners[i] as EdgingCorner
      const to = corners[next] as EdgingCorner
      const ya = ground.heightAt(...a)
      const yb = ground.heightAt(...b)
      const ai = at(a, ya + rise)
      const bi = at(b, yb + rise)
      const ao = at(from.leaving, ya + rise)
      const bo = at(to.arriving, yb + rise)
      // Split from the narrower end, or a rim that narrows would fold over itself.
      if (to.width <= from.width) quad(ai, bi, bo, ao)
      else quad(bi, bo, ao, ai)
      quad(at(from.leaving, ya - 0.02), ao, bo, at(to.arriving, yb - 0.02))
      // The soil meets the rim below its top, so the side facing the bed shows too.
      quad(at(b, yb - 0.02), bi, ai, at(a, ya - 0.02))
      if (from.bevelled) {
        const corner = at(from.arriving, ya + rise)
        if (sign > 0) emit(ai, ao, corner, color)
        else emit(ai, corner, ao, color)
        quad(at(from.arriving, ya - 0.02), corner, ao, at(from.leaving, ya - 0.02))
      }
    }
  }
  return triangles
}
