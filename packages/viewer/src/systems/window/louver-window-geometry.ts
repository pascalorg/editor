import { isCircularOpening, type WindowNode } from '@pascal-app/core'
import {
  type BufferGeometry,
  Mesh,
  MeshBasicMaterial,
  type Object3D,
  Vector2,
  Vector3,
} from 'three'
import {
  type Contour,
  type ContourEdge,
  ELLIPSE_SEGMENTS,
  ellipseContour,
  ringProfile,
  SurfaceBuilder,
  sweepContour,
} from '../door/elliptical-sweep'

const DEFAULT_ANGLE_DEG = 42
const MIN_SLATS = 6
const MAX_SLATS = 32
/**
 * The least face width of the frame and mullions: a section that carries its slats, from 0.04 m on a
 * small vent to 0.14 m on a belfry. New windows get a glazed window's slim frame, a hairline here.
 */
export function louverMemberWidth({ width, height }: Pick<WindowNode, 'width' | 'height'>) {
  return clamp(Math.min(width, height) * 0.045, 0.04, 0.14)
}

/** How far slats and mullions run into the frame, so their ends never show. */
const REBATE = 0.004
/** Clear opening under which the frame holds no slats, metres. */
const MIN_CLEAR = 0.02
/** Slats keep this share of the frame's depth, so none stands proud of it or of a mullion. */
const SLAT_DEPTH = 0.88
/** Mullions sit just inside the frame's faces, so the two never share a plane. */
const MULLION_DEPTH = 0.96
/**
 * How much further a slat falls than the spacing where the wall is deep enough: seen from the street,
 * a belfry's slats then hide the chamber behind them.
 */
const OVERLAP = 1.35
/** The steps `buildOpeningCutoutShape` cuts an arch with: the frame's outside is the wall's cut. */
const ARCH_STEPS = 32
const CORNER_STEPS = ELLIPSE_SEGMENTS / 4

// The recipe's merge names every part by its slot, so one placeholder draws them all.
const placeholder = new MeshBasicMaterial()

type LouverNode = WindowNode & { frameDepth: number }
type Span = readonly [number, number]

const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max)

function rectangleContour(halfWidth: number, halfHeight: number): Contour {
  return (inset) => {
    const x = halfWidth - inset
    const y = halfHeight - inset
    const corners = [new Vector2(-x, -y), new Vector2(x, -y), new Vector2(x, y), new Vector2(-x, y)]
    return corners.map((a, i) => {
      const b = corners[(i + 1) % 4]!
      const n = new Vector2(b.y - a.y, a.x - b.x).normalize()
      return { a, b, na: n, nb: n }
    })
  }
}

/** Straight sides under a half ellipse, on the points the wall is cut with. */
function archContour(halfWidth: number, halfHeight: number, archHeight: number): Contour {
  return (inset) => {
    const rx = halfWidth - inset
    const top = halfHeight - inset
    const bottom = -halfHeight + inset
    const rise = clamp(archHeight - inset, 0.01, top - bottom)
    const at = (i: number) => {
      const t = 1 - (2 * i) / ARCH_STEPS
      const s = Math.sqrt(Math.max(1 - t * t, 0))
      return {
        p: new Vector2(rx * t, top - rise + rise * s),
        n: new Vector2(rise * t, rx * s).normalize(),
      }
    }
    const right = new Vector2(rx, bottom)
    const left = new Vector2(-rx, bottom)
    const [down, east, west] = [new Vector2(0, -1), new Vector2(1, 0), new Vector2(-1, 0)]
    const edges: ContourEdge[] = [
      { a: left, b: right, na: down, nb: down },
      { a: right, b: at(0).p, na: east, nb: east },
    ]
    for (let i = 0; i < ARCH_STEPS; i++) {
      const from = at(i)
      const to = at(i + 1)
      edges.push({ a: from.p, b: to.p, na: from.n, nb: to.n })
    }
    edges.push({ a: at(ARCH_STEPS).p, b: left, na: west, nb: west })
    return edges
  }
}

/** A rectangle with its corners rounded: top left, top right, bottom right, bottom left. */
function roundedContour(
  halfWidth: number,
  halfHeight: number,
  radii: readonly [number, number, number, number],
): Contour {
  const [topLeft, topRight, bottomRight, bottomLeft] = radii
  // Counter-clockwise from the bottom right corner, each with the way its middle lies.
  const corners = [
    [bottomRight, 1, -1, -Math.PI / 2],
    [topRight, 1, 1, 0],
    [topLeft, -1, 1, Math.PI / 2],
    [bottomLeft, -1, -1, Math.PI],
  ] as const
  return (inset) => {
    const points = corners.flatMap(([radius, sx, sy, start]) => {
      const r = Math.max(radius - inset, 0)
      return Array.from({ length: CORNER_STEPS + 1 }, (_, i) => {
        const angle = start + (Math.PI / 2) * (i / CORNER_STEPS)
        const n = new Vector2(Math.cos(angle), Math.sin(angle))
        const middle = new Vector2(sx * (halfWidth - inset - r), sy * (halfHeight - inset - r))
        return { p: middle.addScaledVector(n, r), n }
      })
    })
    return points.map((from, i) => {
      const to = points[(i + 1) % points.length]!
      return { a: from.p, b: to.p, na: from.n, nb: to.n }
    })
  }
}

function cornerRadii(node: WindowNode): [number, number, number, number] {
  const { width, height } = node
  if (node.openingRadiusMode !== 'individual') {
    const r = clamp(node.cornerRadius, 0, Math.min(width, height) / 2)
    return [r, r, r, r]
  }
  const [tl, tr, br, bl] = node.openingCornerRadii.map((r) => Math.max(r, 0)) as [
    number,
    number,
    number,
    number,
  ]
  const fit = Math.min(
    1,
    width / Math.max(tl + tr, bl + br, 1e-6),
    height / Math.max(tl + bl, tr + br, 1e-6),
  )
  return [tl * fit, tr * fit, br * fit, bl * fit]
}

function openingContour(node: WindowNode): Contour {
  const halfWidth = node.width / 2
  const halfHeight = node.height / 2
  if (isCircularOpening(node)) return ellipseContour(halfWidth, halfHeight)
  if (node.openingShape === 'arch')
    return archContour(halfWidth, halfHeight, clamp(node.archHeight, 0.01, node.height))
  if (node.openingShape === 'rounded')
    return roundedContour(halfWidth, halfHeight, cornerRadii(node))
  return rectangleContour(halfWidth, halfHeight)
}

/** How far a convex outline reaches along one axis where the other is `at`. */
function reachAt(outline: readonly Vector2[], along: 'x' | 'y', at: number): Span {
  const across = along === 'x' ? 'y' : 'x'
  let min = Number.POSITIVE_INFINITY
  let max = Number.NEGATIVE_INFINITY
  for (let i = 0; i < outline.length; i++) {
    const a = outline[i]!
    const b = outline[(i + 1) % outline.length]!
    const [low, high] = a[across] <= b[across] ? [a, b] : [b, a]
    if (at < low[across] - 1e-9 || at > high[across] + 1e-9) continue
    const rise = high[across] - low[across]
    const ends =
      rise < 1e-9
        ? [low[along], high[along]]
        : [low[along] + (high[along] - low[along]) * clamp((at - low[across]) / rise, 0, 1)]
    min = Math.min(min, ...ends)
    max = Math.max(max, ...ends)
  }
  return min <= max ? [min, max] : [0, 0]
}

/** The part of a convex section whose x lies within `span`. */
function clipSection(section: Vector2[], [from, to]: Span): Vector2[] {
  let polygon = section
  for (const [edge, sign] of [
    [from, 1],
    [to, -1],
  ] as const) {
    const kept: Vector2[] = []
    for (let i = 0; i < polygon.length; i++) {
      const a = polygon[i]!
      const b = polygon[(i + 1) % polygon.length]!
      const da = sign * (a.x - edge)
      const db = sign * (b.x - edge)
      if (da >= 0) kept.push(a)
      if (da >= 0 !== db >= 0) kept.push(a.clone().lerp(b, da / (da - db)))
    }
    polygon = kept
  }
  return polygon
}

/**
 * A bar with a convex section, running `along` one axis from side to side of a convex outline. The
 * section is given as (across, z). Each of its edges is split where the outline turns, so the bar's
 * ends follow the outline exactly: they never cross it and leave no gap. UVs are metres, with the
 * grain along the bar.
 */
function addBar(
  surface: SurfaceBuilder,
  outline: readonly Vector2[],
  along: 'x' | 'y',
  section: Vector2[],
) {
  const across = along === 'x' ? 'y' : 'x'
  const levels = outline.map((p) => p[across])
  const bounds: Span = [Math.min(...levels), Math.max(...levels)]
  const clipped = clipSection(section, bounds)
  if (clipped.length < 3) return
  const place = (s: Vector2, at: number) =>
    along === 'x' ? new Vector3(at, s.x, s.y) : new Vector3(s.x, at, s.y)

  const ring: Array<{ s: Vector2; reach: Span; u: number }> = []
  const normals: Vector3[] = []
  let u = 0
  for (let i = 0; i < clipped.length; i++) {
    const a = clipped[i]!
    const b = clipped[(i + 1) % clipped.length]!
    const length = a.distanceTo(b)
    if (length < 1e-9) continue
    const outward = new Vector2(b.y - a.y, a.x - b.x).normalize()
    const cuts = [...new Set(levels.map((level) => (level - a.x) / (b.x - a.x)))].filter(
      (t) => t > 1e-6 && t < 1 - 1e-6,
    )
    for (const t of [0, ...cuts.sort((p, q) => p - q)]) {
      const s = a.clone().lerp(b, t)
      ring.push({ s, reach: reachAt(outline, along, s.x), u: u + t * length })
      normals.push(place(outward, 0))
    }
    u += length
  }

  for (let i = 0; i < ring.length; i++) {
    const a = ring[i]!
    const b = ring[(i + 1) % ring.length]!
    const n = normals[i]!
    const vertex = (from: typeof a, end: 0 | 1, at: number) => ({
      p: place(from.s, from.reach[end]),
      n,
      u: at,
      v: from.reach[end],
    })
    const next = i === ring.length - 1 ? u : b.u
    surface.convex([vertex(a, 0, a.u), vertex(a, 1, a.u), vertex(b, 1, next), vertex(b, 0, next)])
  }
  // Between two turns of the outline an end is flat. Closed as one polygon it would not be, and part
  // of it would lie in the bar's own face and flicker there.
  const turns = [...new Set(levels)].sort((p, q) => p - q)
  for (let i = 1; i < turns.length; i++) {
    const band = clipSection(clipped, [turns[i - 1]!, turns[i]!])
    if (band.length < 3) continue
    for (const end of [0, 1] as const) {
      const n = along === 'x' ? new Vector3(end * 2 - 1, 0, 0) : new Vector3(0, end * 2 - 1, 0)
      surface.convex(
        band.map((s) => ({ p: place(s, reachAt(outline, along, s.x)[end]), n, u: s.x, v: s.y })),
      )
    }
  }
}

/** A rectangle `length` × `thickness` about the origin, its corners cut, counter-clockwise. */
function chamferedSection(length: number, thickness: number): Vector2[] {
  const x = length / 2
  const y = thickness / 2
  const c = Math.min(thickness * 0.2, 0.006, length * 0.2)
  return [
    new Vector2(-x + c, -y),
    new Vector2(x - c, -y),
    new Vector2(x, -y + c),
    new Vector2(x, y - c),
    new Vector2(x - c, y),
    new Vector2(-x + c, y),
    new Vector2(-x, y - c),
    new Vector2(-x, -y + c),
  ]
}

/** How the slats fill `clearHeight`: their number, spacing, slope and section. */
export function louverLayout(node: LouverNode, clearHeight: number) {
  const angle = (clamp(node.louverAngleDeg ?? DEFAULT_ANGLE_DEG, 0, 80) * Math.PI) / 180
  const depth = node.frameDepth * SLAT_DEPTH
  // 0.12 m on a house window, growing to 0.55 m on a 15 m bay, but never further apart than a slat
  // in this wall can fall: the sky would show between them. Flat slats hide nothing at any spacing.
  const byHeight = clamp(0.12 + (node.height - 1.6) * 0.032, 0.12, 0.55)
  const fall = depth * Math.tan(angle) * 0.75
  const pitch = node.louverPitch ?? (angle > 0.2 ? Math.min(byHeight, fall) : byHeight)
  const count = clamp(Math.round(clearHeight / pitch), MIN_SLATS, MAX_SLATS)
  const spacing = clearHeight / count
  const thickness = Math.min(clamp(spacing * 0.12, 0.008, 0.05), spacing / 3, depth / 3)
  const inDepth = (depth - thickness * Math.sin(angle)) / Math.cos(angle)
  const length = Math.min((spacing * OVERLAP) / Math.max(Math.sin(angle), 1e-3), inDepth)
  return { angle, count, spacing, thickness, length }
}

/** The frame's drawn face width, and the height it leaves the slats. */
function louverFrame(node: WindowNode) {
  const { frameThickness, width, height } = node
  const member = louverMemberWidth(node)
  const rail = clamp(Math.max(frameThickness, member), 0, Math.min(width, height) / 2 - 0.005)
  return { member, rail, clearHeight: height - 2 * rail }
}

/** How far apart the slats stand as drawn, and the least and most the frame's height allows. */
export function louverSpacing(node: LouverNode) {
  const { clearHeight } = louverFrame(node)
  return {
    spacing: louverLayout(node, clearHeight).spacing,
    min: clearHeight / MAX_SLATS,
    max: clearHeight / MIN_SLATS,
  }
}

/** Where the mullions stand across the clear width, centred on 0. */
function mullionCentres(node: WindowNode, clearWidth: number, thickness: number): number[] {
  const ratios = node.columnRatios
  const sum = ratios.reduce((a, b) => a + b, 0)
  const usable = clearWidth - (ratios.length - 1) * thickness
  if (ratios.length < 2 || !(sum > 0) || !(usable > 0) || !(thickness > 0)) return []
  let at = -clearWidth / 2
  return ratios.slice(0, -1).map((ratio) => {
    at += (ratio / sum) * usable + thickness
    return at - thickness / 2
  })
}

function addPart(parent: Object3D, name: string, geometry: BufferGeometry) {
  const part = new Mesh(geometry, placeholder)
  // One slot for the whole louver: the merge draws it as one mesh, and one paint covers it.
  part.userData.slotId = 'frame'
  part.name = name
  parent.add(part)
}

/**
 * Fixed sloping slats in a frame, with no glass: a belfry's abat-sons, a slatted opening, a vent.
 * Every slat falls toward the outside and is cut to the frame's own inner outline at each height, so
 * arches and rounds hold them edge to edge. Mullions are deeper than the slats, so one slat runs the
 * whole width through them, whatever the bays.
 */
export function addLouverWindow(root: Object3D, node: LouverNode, exterior: number) {
  const { frameDepth, width } = node
  const contour = openingContour(node)
  const { member, rail, clearHeight } = louverFrame(node)
  if (rail > 1e-4) {
    const frame = new SurfaceBuilder()
    sweepContour(frame, contour, ringProfile(rail, -frameDepth / 2, frameDepth / 2))
    addPart(root, 'window-louver-frame', frame.build())
  }
  const clearWidth = width - 2 * rail
  if (Math.min(clearWidth, clearHeight) < MIN_CLEAR) return
  const seat = contour(Math.max(rail - REBATE, 0)).map(({ a }) => a)

  const mullion = Math.max(node.columnDividerThickness, member)
  const mullions = mullionCentres(node, clearWidth, mullion)
  if (mullions.length > 0) {
    const surface = new SurfaceBuilder()
    const section = chamferedSection(mullion, frameDepth * MULLION_DEPTH)
    for (const x of mullions)
      addBar(
        surface,
        seat,
        'y',
        section.map((p) => new Vector2(p.x + x, p.y)),
      )
    addPart(root, 'window-louver-mullions', surface.build())
  }

  const { angle, count, spacing, thickness, length } = louverLayout(node, clearHeight)
  // The section is (height, depth): its length runs out through the wall and down.
  const outward = new Vector2(-Math.sin(angle), exterior * Math.cos(angle))
  const upward = new Vector2(Math.cos(angle), exterior * Math.sin(angle))
  const section = chamferedSection(length, thickness).map((p) =>
    outward.clone().multiplyScalar(p.x).addScaledVector(upward, p.y),
  )
  // Mirrored outside to inside, the section turns the other way round.
  if (exterior > 0) section.reverse()
  const slats = new SurfaceBuilder()
  for (let i = 0; i < count; i++) {
    const y = clearHeight / 2 - spacing * (i + 0.5)
    addBar(
      slats,
      seat,
      'x',
      section.map((p) => new Vector2(p.x + y, p.y)),
    )
  }
  addPart(root, 'window-louver-slats', slats.build())
}
