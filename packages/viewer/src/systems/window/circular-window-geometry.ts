import type { WindowNode } from '@pascal-app/core'
import {
  type BufferGeometry,
  Mesh,
  MeshBasicMaterial,
  type Object3D,
  Vector2,
  Vector3,
} from 'three'
import { ellipseContour, ellipticalRingGeometry, SurfaceBuilder } from '../door/elliptical-sweep'
import { addCircularSash } from './circular-window-sash'
import { circularSashMotion } from './window-pose'

/** How far the pane runs into the ring, so its edge never shows. */
const PANE_REBATE = 0.004
/** Clear radius under which the ring holds no pane, metres. */
const MIN_PANE_RADIUS = 0.005
/** Slivers of bar left where a strip grazes the round, square metres. */
const MIN_BAR_AREA = 1e-5

// The recipe's merge names every part by its slot, so one placeholder draws them all.
const placeholder = new MeshBasicMaterial()

type Span = readonly [number, number]

function addPart(
  parent: Object3D,
  slotId: 'frame' | 'glass',
  name: string,
  geometry: BufferGeometry,
) {
  const part = new Mesh(geometry, placeholder)
  part.userData.slotId = slotId
  part.name = name
  parent.add(part)
}

/** The part of a convex outline between two limits along one axis. */
function clipToSpan(outline: Vector2[], axis: 'x' | 'y', [from, to]: Span): Vector2[] {
  let polygon = outline
  for (const [edge, sign] of [
    [from, 1],
    [to, -1],
  ] as const) {
    const kept: Vector2[] = []
    for (let i = 0; i < polygon.length; i++) {
      const a = polygon[i]!
      const b = polygon[(i + 1) % polygon.length]!
      const da = sign * (a[axis] - edge)
      const db = sign * (b[axis] - edge)
      if (da >= 0) kept.push(a)
      if (da >= 0 !== db >= 0) kept.push(a.clone().lerp(b, da / (da - db)))
    }
    polygon = kept
  }
  return polygon
}

function areaOf(outline: Vector2[]) {
  let sum = 0
  for (let i = 0; i < outline.length; i++)
    sum += outline[i]!.cross(outline[(i + 1) % outline.length]!)
  return sum / 2
}

/** A convex counter-clockwise outline as a closed slab about z = 0, with `uvAt` on every face. */
function slabGeometry(
  outline: Vector2[],
  depth: number,
  uvAt: (p: Vector2, z: number, face: 'cap' | 'side') => Vector2,
): BufferGeometry {
  const surface = new SurfaceBuilder()
  const half = depth / 2
  const vertex = (p: Vector2, z: number, n: Vector3, face: 'cap' | 'side') => {
    const { x: u, y: v } = uvAt(p, z, face)
    return { p: new Vector3(p.x, p.y, z), n, u, v }
  }
  for (const side of [-1, 1]) {
    const n = new Vector3(0, 0, side)
    surface.convex(outline.map((p) => vertex(p, side * half, n, 'cap')))
  }
  for (let i = 0; i < outline.length; i++) {
    const a = outline[i]!
    const b = outline[(i + 1) % outline.length]!
    if (a.distanceToSquared(b) < 1e-14) continue
    const n = new Vector3(b.y - a.y, a.x - b.x, 0).normalize()
    surface.convex([
      vertex(a, -half, n, 'side'),
      vertex(b, -half, n, 'side'),
      vertex(b, half, n, 'side'),
      vertex(a, half, n, 'side'),
    ])
  }
  return surface.build()
}

/**
 * One sheet of glass. Its picture is laid flat across the whole round, 0..1 each way and the same on
 * both faces: upright from either side, and mirrored from behind as stained glass is.
 */
function paneGeometry(rx: number, ry: number, depth: number): BufferGeometry {
  const outline = ellipseContour(rx, ry)(0).map(({ a }) => a)
  return slabGeometry(
    outline,
    depth,
    ({ x, y }) => new Vector2(x / (2 * rx) + 0.5, y / (2 * ry) + 0.5),
  )
}

/** Where the panes and the bars between them stand over `size`, centred on 0. */
function divide(ratios: readonly number[], size: number, bar: number) {
  const whole: Span = [-size / 2, size / 2]
  const sum = ratios.reduce((a, b) => a + b, 0)
  const usable = size - (ratios.length - 1) * bar
  const panes: Span[] = []
  const bars: Span[] = []
  if (ratios.length < 2 || !(sum > 0) || !(usable > 0) || !(bar > 0))
    return { panes: [whole], bars }
  let at = whole[0]
  for (const [i, ratio] of ratios.entries()) {
    const end = i === ratios.length - 1 ? whole[1] : at + (ratio / sum) * usable
    panes.push([at, end])
    if (i < ratios.length - 1) bars.push([end, end + bar])
    at = end + bar
  }
  return { panes, bars }
}

/**
 * The glazing bars, each cut to the ring's own inner outline so it meets the ring all across and
 * never crosses it. Uprights run whole and rails stop against them, so no two faces share a plane.
 */
function addBars(root: Object3D, node: WindowNode, rx: number, ry: number, depth: number) {
  const outline = ellipseContour(rx, ry)(0).map(({ a }) => a)
  const columns = divide(node.columnRatios, 2 * rx, node.columnDividerThickness)
  // Rows are listed from the top.
  const rows = divide([...node.rowRatios].reverse(), 2 * ry, node.rowDividerThickness)
  const add = (x: Span, y: Span, upright: boolean) => {
    const shape = clipToSpan(clipToSpan(outline, 'x', x), 'y', y)
    if (shape.length < 3 || areaOf(shape) < MIN_BAR_AREA) return
    // Metres, with the grain along the bar as it is along the ring.
    const geometry = slabGeometry(shape, depth, (p, z, face) => {
      const along = upright ? p.y : p.x
      const across = upright ? p.x - x[0] : p.y - y[0]
      return new Vector2(face === 'cap' ? across : z, along)
    })
    addPart(root, 'frame', 'window-circular-bar', geometry)
  }
  for (const x of columns.bars) add(x, [-ry, ry], true)
  for (const y of rows.bars) for (const x of columns.panes) add(x, y, false)
}

/** A ring `rail` wide with one pane in it, and the bars that divide the pane when it has any. */
function addGlazedRing(
  parent: Object3D,
  node: WindowNode,
  round: { rx: number; ry: number; rail: number; depth: number },
  depths: { bar: number; glass: number },
  divided: boolean,
) {
  const { rx, ry, depth } = round
  const ring = Math.max(0, Math.min(round.rail, Math.min(rx, ry) - MIN_PANE_RADIUS))
  if (ring > 1e-4) addRing(parent, rx, ry, ring, depth)
  const paneX = rx - ring
  const paneY = ry - ring
  if (Math.min(paneX, paneY) < MIN_PANE_RADIUS) return
  const rebate = Math.min(PANE_REBATE, ring / 2)
  addPart(
    parent,
    'glass',
    'window-circular-glass',
    paneGeometry(paneX + rebate, paneY + rebate, depths.glass),
  )
  if (divided) addBars(parent, node, paneX, paneY, depths.bar)
}

const addRing = (parent: Object3D, rx: number, ry: number, ring: number, depth: number) =>
  addPart(
    parent,
    'frame',
    'window-circular-frame',
    ellipticalRingGeometry(rx, ry, ring, -depth / 2, depth / 2),
  )

/**
 * A round window about the middle of its opening: a ring through the wall that holds one pane, or a
 * sash with the pane in it, and the bars that divide the pane. It has no sill, stool or shutters:
 * those hang on straight edges.
 */
export function addCircularWindow(
  root: Object3D,
  node: WindowNode & { frameDepth: number },
  depths: { sash: number; bar: number; glass: number },
  exterior: number,
) {
  const { frameDepth, frameThickness } = node
  const rx = node.width / 2
  const ry = node.height / 2
  const motion = circularSashMotion(node, exterior)
  if (!motion) {
    addGlazedRing(root, node, { rx, ry, rail: frameThickness, depth: frameDepth }, depths, true)
    return
  }
  const ring = Math.max(0, Math.min(frameThickness, Math.min(rx, ry) - MIN_PANE_RADIUS))
  if (ring > 1e-4) addRing(root, rx, ry, ring, frameDepth)
  addCircularSash(
    root,
    node,
    rx - ring,
    ry - ring,
    depths.sash,
    motion,
    exterior,
    (sash, x, y, rail, depth) =>
      addGlazedRing(
        sash,
        node,
        { rx: x, ry: y, rail, depth },
        { bar: Math.min(depths.bar, depth * 0.75), glass: Math.min(depths.glass, depth / 3) },
        // Bars in a sash are a choice of their own, as in a rectangular one.
        node.sashGrid === true,
      ),
  )
}
