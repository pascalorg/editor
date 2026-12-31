import { type DoorNode, doorHandleStyle } from '@pascal-app/core'
import {
  type BufferGeometry,
  Group,
  MathUtils,
  Mesh,
  MeshBasicMaterial,
  type Object3D,
  type Vector2,
  Vector3,
} from 'three'
import {
  knobOnRose,
  leverOnPlate,
  leverOnRose,
  leverOnRoseCurved,
  pullBar,
  roundedBox,
  tube,
} from '../../lib/hardware-geometry'
import {
  type Contour,
  capSweepEnds,
  ellipseContour,
  ellipticalRingGeometry,
  halfEllipseContour,
  ringProfile,
  SurfaceBuilder,
  sweepContour,
} from './elliptical-sweep'

/** Hinges stand this far above and below the middle, as an angle round the leaf. */
const HINGE_ANGLE = MathUtils.degToRad(38)
const LEAF_DEPTH = 0.045
const LEAF_GAP = 0.004
const RIM_WIDTH = 0.09
const MOLDING_WIDTH = 0.018
const FIELD_RECESS = 0.01
const PLANK_WIDTH = 0.15
const GROOVE = 0.006
const STOP_WIDTH = 0.012
const STOP_DEPTH = 0.032

// The recipe's merge names every part by its slot, so one placeholder draws them all.
const placeholder = new MeshBasicMaterial()

type Slot = 'frame' | 'panel' | 'hardware'
type Side = -1 | 1

function addPart(
  parent: Object3D,
  slotId: Slot,
  geometry: BufferGeometry,
  x = 0,
  y = 0,
  z = 0,
  name = '',
) {
  const part = new Mesh(geometry, placeholder)
  part.userData.slotId = slotId
  part.name = name
  part.position.set(x, y, z)
  parent.add(part)
  return part
}

/** The part of a convex outline between two uprights. */
function clipToStrip(outline: Vector2[], from: number, to: number): Vector2[] {
  let polygon = outline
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

/** Upright boards with a V joint between them, on both faces of the leaf. */
function addPlanks(surface: SurfaceBuilder, outline: Vector2[], depth: number, odd: boolean) {
  const xs = outline.map(({ x }) => x)
  const left = Math.min(...xs)
  const right = Math.max(...xs)
  let count = Math.max(1, Math.round((right - left) / PLANK_WIDTH))
  // A knob in the middle sits on a board, not on a joint.
  if (odd && count % 2 === 0) count += 1
  const pitch = (right - left) / count
  const groove = Math.min(GROOVE, pitch / 6)
  const strip = (face: Side, board: number, from: number, to: number, slope: number) => {
    // Depth falls towards the joint: on the board's right for a slope of 1, its left for -1.
    const n = new Vector3(slope, 0, face).normalize()
    surface.convex(
      clipToStrip(outline, from, to).map(({ x, y }) => ({
        p: new Vector3(x, y, face * (depth - (slope === 0 ? 0 : slope > 0 ? x - from : to - x))),
        n,
        // Each board is cut from its own length of timber.
        u: x + board * 0.37,
        v: y + board * 0.61,
      })),
    )
  }
  for (let board = 0; board < count; board++) {
    const from = left + board * pitch
    const to = from + pitch
    const flatFrom = board === 0 ? from : from + groove
    const flatTo = board === count - 1 ? to : to - groove
    for (const face of [-1, 1] as const) {
      strip(face, board, flatFrom, flatTo, 0)
      if (flatFrom > from) strip(face, board, from, flatFrom, -1)
      if (flatTo < to) strip(face, board, flatTo, to, 1)
    }
  }
}

/** A solid leaf centred on z = 0: a bent rim, a stepped moulding and a field of upright boards. */
function leafGeometry(contour: Contour, rim: number, odd: boolean): BufferGeometry {
  const surface = new SurfaceBuilder()
  const half = LEAF_DEPTH / 2
  const field = half - FIELD_RECESS
  const ease = 0.003
  const front = [
    // The wall goes on below the boards, to close the ends of their joints.
    { inset: rim + MOLDING_WIDTH, z: field - GROOVE },
    { inset: rim + MOLDING_WIDTH, z: field },
    { inset: rim + MOLDING_WIDTH / 3, z: half - 0.004 },
    { inset: rim, z: half - 0.004 },
    { inset: rim, z: half },
    { inset: ease, z: half },
    { inset: 0, z: half - ease },
  ]
  const back = front.map(({ inset, z }) => ({ inset, z: -z })).reverse()
  sweepContour(surface, contour, [...front, ...back])
  addPlanks(
    surface,
    contour(rim + MOLDING_WIDTH).map(({ a }) => a),
    field,
    odd,
  )
  return surface.build()
}

function handleGeometry(style: ReturnType<typeof doorHandleStyle>) {
  if (style === 'knob') return knobOnRose()
  if (style === 'bar') return pullBar(true)
  if (style === 'plate') return leverOnPlate()
  return style === 'lever-curved' ? leverOnRoseCurved() : leverOnRose()
}

/** Half the height a handle takes on the leaf face, metres. */
const handleReach = (style: ReturnType<typeof doorHandleStyle>) =>
  style === 'bar' ? 0.2 : style === 'plate' ? 0.11 : 0.028

type LeafSpec = {
  node: DoorNode
  /** Half-axes of the whole round, both leaves of a pair together. */
  rx: number
  ry: number
  rim: number
  hinge: Side
  /** The wall side the leaf opens into. */
  swingFace: Side
  frameDepth: number
  swingAngle: number
  pair: boolean
}

function addHandles(leaf: Object3D, toLeaf: Vector3, spec: LeafSpec) {
  const { node, rx, ry, rim, hinge, pair } = spec
  const half = LEAF_DEPTH / 2
  const center = node.handleSide === 'center'
  const style = center ? 'knob' : doorHandleStyle(node)
  const reach = handleReach(style)
  const limit = Math.max(0, 0.6 * ry - reach)
  const y = center ? 0 : MathUtils.clamp(node.handleHeight - node.height / 2, -limit, limit)
  // Tall handles stand on the boards, where the rim has curved away from their ends.
  const onField = (center && !pair) || style === 'bar' || style === 'plate'
  const inset = onField ? rim + MOLDING_WIDTH + 0.03 : rim / 2
  const chord =
    Math.max(rx - inset, 0) *
    Math.sqrt(Math.max(0, 1 - ((Math.abs(y) + reach) / Math.max(ry - inset, 1e-4)) ** 2))
  const x = pair
    ? hinge * (LEAF_GAP / 2 + inset)
    : center
      ? 0
      : (node.handleSide === 'left' ? -1 : 1) * chord
  const mount = onField ? half - FIELD_RECESS : half
  for (const face of [-1, 1] as const) {
    const part = addPart(
      leaf,
      'hardware',
      handleGeometry(style),
      x + toLeaf.x,
      y,
      face * mount + toLeaf.z,
      'door-handle',
    )
    if (center) part.scale.setScalar(MathUtils.clamp(Math.min(rx, ry) * 1.7, 0.6, 1.8))
    if (face < 0) part.rotateY(Math.PI)
    // A lever points to the hinges.
    if (face * hinge < 0 && style !== 'bar' && style !== 'knob') part.rotateZ(Math.PI)
  }
}

function addLeaf(root: Object3D, spec: LeafSpec) {
  const { node, rx, ry, rim, hinge, swingFace, frameDepth, pair } = spec
  // The leaf hangs flush with the face it opens from, its hinges in that plane: set back in the
  // reveal, the round would swing its shoulders into the jamb.
  const pivot = new Vector3(hinge * rx * Math.cos(HINGE_ANGLE), 0, (swingFace * frameDepth) / 2)
  const turn = swingFace * hinge
  const leaf = new Group()
  leaf.position.copy(pivot)
  leaf.rotation.y = turn * spec.swingAngle
  leaf.userData.pascalSwingLeaf = { axis: 'y', openRotationY: (turn * Math.PI) / 2 }
  root.add(leaf)

  const centerZ = (-swingFace * LEAF_DEPTH) / 2
  const contour = pair ? halfEllipseContour(rx, ry, hinge, LEAF_GAP / 2) : ellipseContour(rx, ry)
  addPart(
    leaf,
    'panel',
    leafGeometry(contour, rim, !pair),
    -pivot.x,
    0,
    centerZ,
    'door-circular-leaf',
  )
  if (node.handle) addHandles(leaf, new Vector3(-pivot.x, 0, centerZ), spec)

  const hinges = new Group()
  hinges.name = 'door-leaf-hinges'
  leaf.add(hinges)
  const strap = 0.45 * rx
  const proud = 0.005
  const strapDepth = proud + FIELD_RECESS + 0.001
  const strapZ = swingFace * (proud - strapDepth / 2)
  for (const end of [-1, 1]) {
    const y = end * ry * Math.sin(HINGE_ANGLE)
    addPart(
      hinges,
      'hardware',
      roundedBox(strap, 0.045, strapDepth),
      (-hinge * strap) / 2,
      y,
      strapZ,
    )
    addPart(hinges, 'hardware', tube(0.034, strapDepth), -hinge * strap, y, strapZ).rotateX(
      Math.PI / 2,
    )
    addPart(hinges, 'hardware', tube(0.009, 0.045), 0, y, 0)
    for (const side of [-1, 1])
      addPart(root, 'hardware', tube(0.009, 0.03), pivot.x, y + side * 0.0385, pivot.z)
    addPart(
      root,
      'hardware',
      roundedBox(0.026, 0.107, 0.006),
      pivot.x + hinge * 0.013,
      y,
      pivot.z + swingFace * 0.002,
    )
  }
}

/** The bead the leaf closes on, left open beside the hinges, where the leaf turns back into it. */
function addStops(
  root: Object3D,
  rx: number,
  ry: number,
  hinges: Side[],
  leafBack: number,
  face: Side,
  depth: number,
) {
  const clear = HINGE_ANGLE + MathUtils.degToRad(4)
  const arcs: [number, number][] =
    hinges.length === 2
      ? [
          [clear, Math.PI - clear],
          [Math.PI + clear, 2 * Math.PI - clear],
        ]
      : hinges[0] === 1
        ? [[clear, 2 * Math.PI - clear]]
        : [[clear - Math.PI, Math.PI - clear]]
  const far = leafBack - face * depth
  const profile = ringProfile(STOP_WIDTH, Math.min(leafBack, far), Math.max(leafBack, far))
  for (const [from, to] of arcs) {
    const surface = new SurfaceBuilder()
    const contour = ellipseContour(rx, ry, from, to)
    sweepContour(surface, contour, profile)
    capSweepEnds(surface, contour, profile)
    addPart(root, 'frame', surface.build(), 0, 0, 0, 'door-jamb-stop')
  }
}

/**
 * A round door about the middle of its opening: a jamb ring through the wall and one disc, or a pair
 * of half discs, on strap hinges. It has no sill bar: the ring closes under the leaf.
 */
export function addCircularDoor(
  root: Object3D,
  node: DoorNode & { frameDepth: number },
  swingAngle: number,
) {
  const { frameThickness, frameDepth } = node
  const jambX = node.width / 2 - frameThickness
  const jambY = node.height / 2 - frameThickness
  if (Math.min(jambX, jambY) <= 0.06) return
  addPart(
    root,
    'frame',
    ellipticalRingGeometry(
      node.width / 2,
      node.height / 2,
      frameThickness,
      -frameDepth / 2,
      frameDepth / 2,
    ),
    0,
    0,
    0,
    'door-circular-frame',
  )

  const pair = node.doorType === 'double' || node.doorType === 'french'
  const swingFace: Side = node.swingDirection === 'inward' ? 1 : -1
  const hinges: Side[] = pair ? [-1, 1] : [node.hingesSide === 'right' ? 1 : -1]
  const leafBack = swingFace * (frameDepth / 2 - LEAF_DEPTH - 0.001)
  const stopDepth = Math.min(STOP_DEPTH, frameDepth - LEAF_DEPTH - 0.001)
  if (stopDepth > 0.004) addStops(root, jambX, jambY, hinges, leafBack, swingFace, stopDepth)

  if (!node.segments.some(({ type }) => type !== 'empty')) return
  const rx = jambX - LEAF_GAP
  const ry = jambY - LEAF_GAP
  const rim = Math.min(RIM_WIDTH, 0.2 * Math.min(rx, ry))
  for (const hinge of hinges)
    addLeaf(root, { node, rx, ry, rim, hinge, swingFace, frameDepth, swingAngle, pair })
}
