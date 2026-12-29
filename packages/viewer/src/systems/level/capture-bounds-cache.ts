import { Box3, type BufferGeometry, type Mesh, Object3D } from 'three'
import { CompilerStandIn } from '../../engine/compiler/stand-in'

/**
 * The boxes `Box3.setFromObject` gives, remembered between the slices of a room capture.
 *
 * A capture asks for the box of every held furnishing on every slice. Measuring them again costs
 * tens of milliseconds in a tower, and almost none has moved. Each pass still compares every pose,
 * child list and geometry box it reads, once per object, so a direct mutation is never missed.
 */
type Bounds = {
  standIn: boolean
  posePass: number
  parent: Object3D | null
  parentMoved: number
  /** Local pose or matrix (16), world matrix (16), then the geometry box (6). */
  seen: Float64Array
  /** Clock value of the last change to the world matrix. */
  moved: number
  boxPass: number
  /** Clock value when the box was last composed, and when it last changed. */
  composed: number
  changed: number
  children: number
  box: Box3
  sources?: { primitives: unknown[]; keys: string[] }
}

const WORLD = 16
const GEOMETRY = 32
const BOUNDS = Symbol('pascal:capture-bounds')
type Measured = Object3D & { [BOUNDS]?: Bounds }

let pass = 0
let clock = 0

/** Starts a slice: from here every pose is compared once more before its box is reused. */
export function beginCaptureBounds() {
  pass++
}

function boundsOf(object: Object3D): Bounds {
  const known = (object as Measured)[BOUNDS]
  if (known) return known
  const entry: Bounds = {
    standIn: object instanceof CompilerStandIn,
    posePass: -1,
    parent: null,
    parentMoved: -1,
    seen: new Float64Array(38).fill(Number.NaN),
    moved: 0,
    boxPass: -1,
    composed: -1,
    changed: 0,
    children: 0,
    box: new Box3(),
  }
  ;(object as Measured)[BOUNDS] = entry
  return entry
}

/** Copies a matrix over the remembered one and reports whether anything differed. */
function storeMatrix(seen: Float64Array, offset: number, next: ArrayLike<number>) {
  let changed = false
  for (let i = 0; i < 16; i++) {
    if (seen[offset + i] === next[i]) continue
    seen[offset + i] = next[i]!
    changed = true
  }
  return changed
}

function localChanged(object: Object3D, seen: Float64Array) {
  if (!object.matrixAutoUpdate) return storeMatrix(seen, 0, object.matrix.elements)
  // A pivot or an overridden composition reads more than these three. Compose it again.
  if (object.pivot || object.updateMatrix !== Object3D.prototype.updateMatrix) return true
  const { position: p, quaternion: q, scale: s } = object
  if (
    seen[0] === p.x &&
    seen[1] === p.y &&
    seen[2] === p.z &&
    seen[3] === q.x &&
    seen[4] === q.y &&
    seen[5] === q.z &&
    seen[6] === q.w &&
    seen[7] === s.x &&
    seen[8] === s.y &&
    seen[9] === s.z
  )
    return false
  seen[0] = p.x
  seen[1] = p.y
  seen[2] = p.z
  seen[3] = q.x
  seen[4] = q.y
  seen[5] = q.z
  seen[6] = q.w
  seen[7] = s.x
  seen[8] = s.y
  seen[9] = s.z
  return true
}

function worldMatches(object: Object3D, seen: Float64Array) {
  const world = object.matrixWorld.elements
  for (let i = 0; i < 16; i++) if (seen[WORLD + i] !== world[i]) return false
  return true
}

function pose(object: Object3D): Bounds {
  const entry = boundsOf(object)
  if (entry.posePass === pass) return entry
  entry.posePass = pass
  const { parent } = object
  const parentMoved = parent ? pose(parent).moved : 0
  const { seen } = entry
  const relocated = entry.parent !== parent || entry.parentMoved !== parentMoved
  if (
    !localChanged(object, seen) &&
    !relocated &&
    // A composed world matrix follows from the poses. Only a manual one can change by itself.
    (object.matrixWorldAutoUpdate || worldMatches(object, seen))
  )
    return entry
  entry.parent = parent
  entry.parentMoved = parentMoved
  // Bypass the stand-in override, which would build one proxy per compiled part. The flag still
  // has to reach the descendants nobody measured.
  const pending = object.matrixWorldNeedsUpdate
  Object3D.prototype.updateWorldMatrix.call(object, false, false, true)
  if (pending) object.matrixWorldNeedsUpdate = true
  if (storeMatrix(seen, WORLD, object.matrixWorld.elements)) entry.moved = ++clock
  return entry
}

// A preview, a commit or a moved storey each rewrite one of these.
function standInChanged(object: CompilerStandIn, entry: Bounds) {
  const { compiler, nodeId } = object
  if (!compiler.identity || !compiler.storeys) return true
  entry.sources ??= { primitives: [], keys: [] }
  const { primitives, keys } = entry.sources
  let changed = storeMatrix(entry.seen, 0, object.matrix.elements)
  let i = 0
  let storeyId: string | undefined
  for (const key of compiler.identity.nodes.get(nodeId) ?? []) {
    const primitive = compiler.identity.slots.get(key)?.primitive
    if (keys[i] !== key || primitives[i] !== primitive) {
      keys[i] = key
      primitives[i] = primitive
      changed = true
    }
    i++
    if (!primitive || primitive.storeyId === storeyId) continue
    storeyId = primitive.storeyId
    const storey = compiler.storeys.get(storeyId)
    if (storey && pose(storey).moved > entry.composed) changed = true
  }
  if (keys.length !== i) {
    keys.length = primitives.length = i
    changed = true
  }
  return changed
}

const noGeometry = new Box3()
function geometryBox(object: Object3D) {
  const { geometry, boundingBox } = object as Mesh & { boundingBox?: Box3 | null }
  if (!geometry) return noGeometry
  if (boundingBox !== undefined) {
    if (!boundingBox) (object as unknown as BufferGeometry).computeBoundingBox()
    return (object as unknown as BufferGeometry).boundingBox!
  }
  if (!geometry.boundingBox) geometry.computeBoundingBox()
  return geometry.boundingBox!
}

function geometryChanged(seen: Float64Array, { min, max }: Box3) {
  if (
    seen[GEOMETRY] === min.x &&
    seen[GEOMETRY + 1] === min.y &&
    seen[GEOMETRY + 2] === min.z &&
    seen[GEOMETRY + 3] === max.x &&
    seen[GEOMETRY + 4] === max.y &&
    seen[GEOMETRY + 5] === max.z
  )
    return false
  min.toArray(seen, GEOMETRY)
  max.toArray(seen, GEOMETRY + 3)
  return true
}

const scratch = new Box3()
function measure(object: Object3D): Bounds {
  const entry = boundsOf(object)
  if (entry.boxPass === pass) return entry
  entry.boxPass = pass
  if (entry.standIn) {
    if (!standInChanged(object as CompilerStandIn, entry)) return entry
    entry.composed = clock
    const { compiler, nodeId } = object as CompilerStandIn
    compiler.expandNodeBounds(nodeId, scratch.makeEmpty())
  } else {
    pose(object)
    let stale = entry.composed < 0 || entry.moved > entry.composed
    const own = geometryBox(object)
    if (geometryChanged(entry.seen, own)) stale = true
    let children = object.children.length
    for (const child of object.children) {
      if (measure(child).changed > entry.composed) stale = true
      children = (children * 31 + child.id) | 0
    }
    if (entry.children !== children) stale = true
    entry.children = children
    if (!stale) return entry
    entry.composed = clock
    scratch.copy(own).applyMatrix4(object.matrixWorld)
    for (const child of object.children) scratch.union((child as Measured)[BOUNDS]!.box)
  }
  if (!entry.box.equals(scratch)) {
    entry.box.copy(scratch)
    entry.changed = ++clock
  }
  return entry
}

/** World box of `object` and its descendants. Valid until the next {@link beginCaptureBounds}. */
export function captureBoundsOf(object: Object3D): Readonly<Box3> {
  return measure(object).box
}

/** Whether `object` can appear in a capture of `bounds`. An unmeasurable object always can. */
export function touchesCapture(object: Object3D, bounds: Box3) {
  const { box } = measure(object)
  return box.isEmpty() || box.intersectsBox(bounds)
}
