import { type Camera, type Object3D, Quaternion, Vector3 } from 'three'
import {
  GRIP_GAP,
  type GripPart,
  gripWay,
  isPoint,
  POINT_GAP,
  pastOutline,
  ScreenPlaces,
  spaceGrips,
} from '../../../lib/grip-spacing'
import { isWithinDrawnDepth } from '../../../lib/projected-depth'

const _at = new Vector3()
const _edge = new Vector3()
const _shift = new Vector3()
const _turn = new Quaternion()
const _rigTurn = new Quaternion()

type Size = { width: number; height: number }
type Pixels = readonly [number, number]
type Grip = {
  part: GripPart
  held: boolean
  body: Object3D
  root: Object3D
  /** From the root up to the rig: what places it. */
  chain: Object3D[]
}
/** A rig as it was last looked at. Its grips are placed and shown again only when that changes. */
type Rig = {
  grips: (Grip | null)[]
  /** Everything the places on the screen come from, as numbers. */
  read: number[]
  look: number
  spaced: number
  /** Each outline's corners on the screen, and the added points with room beside them. */
  outlines?: { corners: Map<string | undefined, Pixels[]>; added: Grip[] }
  /** Where the pointer was, and how far it goes from there before an outline is reached or left. */
  pointer?: { from: Pixels | null; clear: number }
}
const rigs = new WeakMap<Object3D, Rig>()

const views = new WeakMap<Camera, { read: number[]; stamp: number }>()
let stamps = 0
/** Another number whenever the camera or the size of its view has changed. */
export function viewStamp(camera: Camera, { width, height }: Size): number {
  camera.updateWorldMatrix(true, false)
  const read = [width, height, ...camera.matrixWorld.elements, ...camera.projectionMatrix.elements]
  const known = views.get(camera)
  if (known && read.every((value, index) => value === known.read[index])) return known.stamp
  views.set(camera, { read, stamp: ++stamps })
  return stamps
}

const stands = ({ body, root, chain }: Grip, child: Object3D) =>
  body.parent === root &&
  chain.at(-1) === child &&
  chain.every((object, index) => object === child || object.parent === chain[index + 1])

/**
 * The grips of a rig: its children that say what they are (`userData.grip`), each with a body
 * (`userData.gripReach`) that stands in a root of its own and can be shifted or hidden there.
 */
function gripOf(child: Object3D, last: Grip | null | undefined): Grip | null {
  const part = child.userData.grip as GripPart | undefined
  if (!part) return null
  const held = !!child.userData.gripHeld
  if (last && stands(last, child)) return Object.assign(last, { part, held })
  let body: Object3D | undefined
  child.traverse((object) => {
    if (object.userData.gripReach) body ??= object
  })
  const root = body?.parent
  if (!body || !root || body === child) return null
  const chain = [root]
  while (chain.at(-1) !== child) chain.push(chain.at(-1)!.parent!)
  return { part, held, body, root, chain }
}

function look(rig: Object3D, camera: Camera, size: Size): Rig {
  const known: Rig = rigs.get(rig) ?? { grips: [], read: [], look: 0, spaced: -1 }
  rigs.set(rig, known)
  rig.updateWorldMatrix(true, false)
  const { read, grips } = known
  let changed = false
  let count = 0
  const note = (value: number) => {
    if (read[count] !== value) changed = true
    read[count++] = value
  }
  note(viewStamp(camera, size))
  for (const value of rig.matrixWorld.elements) note(value)
  note(rig.children.length)
  for (const [index, child] of rig.children.entries()) {
    const { body, part } = grips[index] ?? {}
    const grip = gripOf(child, grips[index])
    if (grip?.body !== body || grip?.part.role !== part?.role || grip?.part.shape !== part?.shape)
      changed = true
    grips[index] = grip
    if (!grip) continue
    note(grip.part.rank)
    note(grip.held ? 1 : 0)
    note(grip.body.userData.gripReach as number)
    for (const { position, quaternion } of grip.chain) {
      for (const value of [position.x, position.y, position.z]) note(value)
      for (const value of [quaternion.x, quaternion.y, quaternion.z, quaternion.w]) note(value)
    }
  }
  if (read.length !== count) changed = true
  read.length = count
  grips.length = rig.children.length
  if (changed) {
    known.look++
    known.outlines = undefined
    known.pointer = undefined
  }
  return known
}

function toPixels(point: Vector3, camera: Camera, { width, height }: Size): Pixels {
  point.project(camera)
  return [(point.x * width) / 2, (-point.y * height) / 2]
}

/** Moves the grips of one rig apart on the screen, each along its own way. */
export function spaceRigGrips(rig: Object3D, camera: Camera, size: Size) {
  const known = look(rig, camera, size)
  if (known.spaced === known.look) return
  known.spaced = known.look
  const grips = known.grips.filter((grip) => grip !== null)
  if (grips.length < 2) return
  rig.updateWorldMatrix(true, true)
  rig.getWorldQuaternion(_rigTurn)
  const places = grips.map(({ root }) => rig.worldToLocal(root.getWorldPosition(_at)).toArray())
  const middle = [0, 1, 2].map(
    (axis) => places.reduce((sum, place) => sum + place[axis]!, 0) / places.length,
  )
  const order = grips
    .map((grip, index) => ({ ...grip, at: places[index]! }))
    .sort((a, b) => a.part.rank - b.part.rank)
    .map((grip) => ({
      ...grip,
      out:
        grip.part.role === 'side'
          ? // A side's arrow stands clear of the side the way it points.
            _shift
              .set(1, 0, 0)
              .applyQuaternion(grip.root.getWorldQuaternion(_turn))
              .applyQuaternion(_turn.copy(_rigTurn).invert())
              .toArray()
          : gripWay(grip.part, grip.at, middle),
      reach: grip.body.userData.gripReach as number,
    }))
  const shifts = spaceGrips(order, ([x, y, z]) => {
    _at.set(x!, y!, z!).applyMatrix4(rig.matrixWorld)
    // A step beside it, across the view, tells how large things are drawn there.
    _edge.setFromMatrixColumn(camera.matrixWorld, 0).normalize().add(_at)
    const [px, py] = toPixels(_at, camera, size)
    if (!isWithinDrawnDepth(_at, camera)) return null
    const [ex, ey] = toPixels(_edge, camera, size)
    return { x: px, y: py, scale: Math.hypot(ex - px, ey - py) }
  })
  for (const [index, { body, root, out }] of order.entries()) {
    _shift.set(out?.[0] ?? 0, out?.[1] ?? 0, out?.[2] ?? 0).multiplyScalar(shifts[index]!)
    // The way is the rig's; the grip's body is placed in its own, turned frame.
    _shift.applyQuaternion(_rigTurn)
    _shift.applyQuaternion(root.getWorldQuaternion(_turn).invert())
    body.position.copy(_shift)
  }
}

/**
 * Where the pointer hovers, in pixels from the middle of the view as `toPixels`. Null where nothing
 * hovers: fingers say nothing before they press.
 */
export function hoverPoint(pointer: { x: number; y: number }, size: Size): Pixels | null {
  if (globalThis.matchMedia?.('(hover: none)').matches) return null
  return [(pointer.x * size.width) / 2, (-pointer.y * size.height) / 2]
}

/**
 * Which grips show: every corner that is not drawn over another, and the points that may be added
 * only around the outline the pointer is at, or all of them where nothing hovers (`pointer` null).
 * While one is held the others that would only clutter the drag (added points, the arrows of other
 * sides) are gone.
 */
export function revealRigGrips(
  rig: Object3D,
  camera: Camera,
  size: Size,
  pointer: Pixels | null,
  held: boolean,
) {
  const known = look(rig, camera, size)
  if (held) {
    known.outlines = known.pointer = undefined
    for (const grip of known.grips)
      if (grip?.part.role === 'add' || grip?.part.role === 'side')
        grip.body.visible = grip.held && grip.part.role === 'side'
    return
  }
  known.outlines ??= placeOutlines(known.grips, camera, size)
  const last = known.pointer
  if (
    last &&
    (pointer && last.from ? apart(last.from, pointer) < last.clear : pointer === last.from)
  )
    return
  let clear = Number.POSITIVE_INFINITY
  const open = new Set<string | undefined>()
  for (const [shape, corners] of known.outlines.corners) {
    const past = pointer ? pastOutline(pointer, corners) : 0
    clear = Math.min(clear, Math.abs(past))
    if (past <= 0) open.add(shape)
  }
  for (const { part, body } of known.outlines.added) body.visible = open.has(part.shape)
  known.pointer = { from: pointer, clear }
}

/** Shows what does not wait for the pointer, and finds what does. */
function placeOutlines(
  all: Rig['grips'],
  camera: Camera,
  size: Size,
): NonNullable<Rig['outlines']> {
  const corners = new Map<string | undefined, Pixels[]>()
  const shown = new ScreenPlaces<{ x: number; y: number }>(GRIP_GAP)
  const placed = all.flatMap((grip) => {
    if (!grip) return []
    const [x, y] = toPixels(grip.root.getWorldPosition(_at), camera, size)
    return [{ grip, x, y, ahead: isWithinDrawnDepth(_at, camera) }]
  })
  const free = (at: { x: number; y: number; ahead: boolean }, gap: number) =>
    at.ahead && shown.near(at, gap).every(({ x, y }) => apart([at.x, at.y], [x, y]) >= gap)
  for (const place of placed) {
    const { part, body } = place.grip
    if (part.role === 'side') body.visible = true
    if (!isPoint(part) || part.role === 'add') continue
    if (!corners.has(part.shape)) corners.set(part.shape, [])
    corners.get(part.shape)!.push([place.x, place.y])
    body.visible = free(place, POINT_GAP)
    if (body.visible) shown.add(place)
  }
  const added = placed.flatMap((place) => {
    if (place.grip.part.role !== 'add') return []
    place.grip.body.visible = false
    return free(place, GRIP_GAP) ? [place.grip] : []
  })
  return { corners, added }
}

const apart = (a: Pixels, b: Pixels) => Math.hypot(a[0] - b[0], a[1] - b[1])
