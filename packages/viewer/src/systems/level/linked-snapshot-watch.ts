import type * as THREE from 'three'
import { linkedDrawState } from '../../lib/batch-upload-state'
import { getLayoutRevision, isLayoutObserved } from '../../lib/layer-pass'
import { linkedVisualSources, localPose } from '../../lib/linked-visual'
import { type HiddenReason, sceneMaskIgnoring } from '../../lib/scene-visibility'

/** Per-level visibility holds stripped when reading a prototype's canonical layer mask. */
export const LEVEL_SCOPED_REASONS: readonly HiddenReason[] = [
  'shadow-only',
  'isolated',
  'room-isolated',
  'distance-cull',
  'capture-hidden',
]

/** Rows compared per call before the clock counts, so ordinary prototypes are read whole. */
const MIN_ROWS_PER_SLICE = 256
/** The least a prototype reads once the ones before it have spent the slice. */
const MIN_ROWS_WHEN_LATE = 64

const leastRows = (deadline: number) =>
  performance.now() < deadline ? MIN_ROWS_PER_SLICE : MIN_ROWS_WHEN_LATE

const STAGED_BASE_VERSION = Symbol.for('pascal.stagedAttributeBaseVersion')
const STAGED_LAST_VERSION = Symbol.for('pascal.stagedAttributeLastVersion')

function publishedSourceVersion(source: { version: number }): number {
  const rec = source as { version: number } & Record<symbol, unknown>
  return rec[STAGED_LAST_VERSION] === rec.version && typeof rec[STAGED_BASE_VERSION] === 'number'
    ? rec[STAGED_BASE_VERSION]
    : rec.version
}

export type Attribute = THREE.BufferAttribute | THREE.InterleavedBufferAttribute
export function bufferVersion(attribute: Attribute) {
  return publishedSourceVersion('data' in attribute ? attribute.data : attribute)
}

/** Whether a door leaf carries this mesh: it moves by its pose alone, its geometry never changes. */
export function onSwingLeaf(mesh: THREE.Object3D): boolean {
  for (let object: THREE.Object3D | null = mesh; object; object = object.parent)
    if (object.userData.pascalSwingLeaf) return true
  return false
}

// Compiler pages publish children without registering a new semantic node. Observe their
// parent once, including same-size child replacements.
let inputRevision = 0
type ChildStamp = { revision: number }
const childRevisions = new WeakMap<THREE.Object3D, ChildStamp>()
function childRevision(object: THREE.Object3D) {
  let stamp = childRevisions.get(object)
  if (!stamp) {
    stamp = { revision: 0 }
    const current = stamp
    const changed = () => {
      current.revision++
      inputRevision++
    }
    object.addEventListener('childadded', changed)
    object.addEventListener('childremoved', changed)
    childRevisions.set(object, stamp)
  }
  return stamp
}

// Read unannounced edits directly. Installing numeric accessors on the prototype
// vectors makes ordinary Three transforms throughout the renderer polymorphic.
function poseSnapshot(object: THREE.Object3D, root: boolean) {
  const { position, quaternion, scale, userData } = object
  return {
    object,
    position,
    quaternion,
    scale,
    x: position.x,
    y: position.y,
    z: position.z,
    rotation: quaternion.clone(),
    sx: scale.x,
    sy: scale.y,
    sz: scale.z,
    visible: root ? undefined : object.visible,
    source: linkedVisualSources.get(object),
    dynamic: userData.dynamicPart,
    manual: !object.matrixAutoUpdate || !object.matrixWorldAutoUpdate || !!object.pivot,
  }
}

function drawSnapshot(mesh: THREE.Mesh, state = linkedDrawState(mesh)) {
  return {
    mesh,
    geometry: mesh.geometry,
    material: mesh.material,
    before: mesh.onBeforeRender,
    after: state.onAfterRender,
    depth: mesh.customDepthMaterial,
    distance: mesh.customDistanceMaterial,
    frustumCulled: state.frustumCulled,
    renderOrder: mesh.renderOrder,
    casts: mesh.castShadow,
    receives: mesh.receiveShadow,
  }
}

function poseChanged(row: ReturnType<typeof poseSnapshot>) {
  const { object, position: p, quaternion: q, scale: s } = row
  if (
    (row.visible !== undefined && object.visible !== row.visible) ||
    row.source !== linkedVisualSources.get(object) ||
    row.dynamic !== object.userData.dynamicPart
  )
    return true
  return (
    !row.manual &&
    (!object.matrixAutoUpdate ||
      !object.matrixWorldAutoUpdate ||
      !!object.pivot ||
      p.x !== row.x ||
      p.y !== row.y ||
      p.z !== row.z ||
      !q.equals(row.rotation) ||
      s.x !== row.sx ||
      s.y !== row.sy ||
      s.z !== row.sz)
  )
}

function drawChanged(row: ReturnType<typeof drawSnapshot>) {
  const { mesh } = row
  const state = linkedDrawState(mesh)
  return (
    mesh.geometry !== row.geometry ||
    mesh.material !== row.material ||
    mesh.onBeforeRender !== row.before ||
    state.onAfterRender !== row.after ||
    mesh.customDepthMaterial !== row.depth ||
    mesh.customDistanceMaterial !== row.distance ||
    state.frustumCulled !== row.frustumCulled ||
    mesh.renderOrder !== row.renderOrder ||
    mesh.receiveShadow !== row.receives
  )
}

/**
 * Three allows in-place edits without a scene or layout revision. Keep those reads synchronous,
 * but inspect shared resources once per prototype and allocate nothing on idle frames.
 */
export class PrototypeWatch {
  /** Where the next slice starts. A part in motion is found again at the row that caught it. */
  cursor = 0
  private readonly poses: ReturnType<typeof poseSnapshot>[] = []
  private readonly draws: ReturnType<typeof drawSnapshot>[] = []
  private readonly buffers: { source: { version: number }; version: number }[] = []
  private readonly masks: { mesh: THREE.Object3D; observed: number; base: number }[] = []
  private readonly revisions = new Map<ChildStamp, number>()
  private readonly roots = new Set<THREE.Object3D>()
  private validated = 0
  private layout = 0
  /** The layout revision being read, and the next row to read of it. */
  private layoutTarget = 0
  private layoutCursor = 0
  readonly watched = new Set<object>()
  readonly checks: (() => boolean)[] = []

  pose(object: THREE.Object3D, root: boolean) {
    const row = poseSnapshot(object, root)
    this.poses.push(row)
    if (row.manual) this.checks.push(localPose(object))
    return row
  }

  /** Returns the canonical mask, without the holds of any one level. */
  mask(mesh: THREE.Object3D) {
    const base = sceneMaskIgnoring(mesh, LEVEL_SCOPED_REASONS)
    this.masks.push({ mesh, observed: mesh.layers.mask, base })
    return base
  }

  children(object: THREE.Object3D) {
    const stamp = childRevision(object)
    this.revisions.set(stamp, stamp.revision)
  }

  draw(mesh: THREE.Mesh) {
    const row = drawSnapshot(mesh)
    this.draws.push(row)
    return row
  }

  buffer(buffer: Attribute | THREE.Texture | null | undefined) {
    if (!buffer) return
    const source = 'data' in buffer ? buffer.data : buffer
    if (this.watched.has(source)) return
    this.watched.add(source)
    this.buffers.push({ source, version: publishedSourceVersion(source) })
  }

  /** The snapshot is complete: everything it read is current. */
  seal(objects: readonly (THREE.Object3D | undefined)[]) {
    for (const object of objects) {
      if (!object) continue
      let root = object
      while (root.parent) root = root.parent
      this.roots.add(root)
    }
    this.validated = inputRevision
    this.layout = getLayoutRevision()
  }

  private listsChanged() {
    for (const [stamp, revision] of this.revisions) if (stamp.revision !== revision) return true
    return false
  }

  private layoutRowChanged(index: number) {
    const entry = this.masks[index]
    if (!entry) {
      const row = this.draws[index - this.masks.length]!
      return row.mesh.castShadow !== row.casts
    }
    const mask = entry.mesh.layers.mask
    if (mask === entry.observed) return false
    if (sceneMaskIgnoring(entry.mesh, LEVEL_SCOPED_REASONS) !== entry.base) return true
    // A persistent distance hold changes the presentation mask once.
    entry.observed = mask
    return false
  }

  /**
   * What a moved layout revision may have changed. A slice resumes where the last one stopped, and
   * a revision counts as read only once every row was compared after it.
   */
  private layoutChanged(deadline: number) {
    const total = this.masks.length + this.draws.length
    if (!this.layoutCursor) this.layoutTarget = getLayoutRevision()
    const least = leastRows(deadline)
    for (let row = 1; this.layoutCursor < total; row++) {
      if (this.layoutRowChanged(this.layoutCursor)) return true
      this.layoutCursor++
      if (row >= least && row % 32 === 0 && performance.now() >= deadline) return false
    }
    this.layoutCursor = 0
    this.layout = this.layoutTarget
    return false
  }

  /** An announced layout change is still being read. */
  get unread() {
    return this.layoutCursor > 0
  }

  private rowChanged(index: number) {
    const { poses, draws, buffers, checks } = this
    let i = index
    if (i < poses.length) return poseChanged(poses[i]!)
    i -= poses.length
    if (i < draws.length) return drawChanged(draws[i]!)
    i -= draws.length
    if (i < buffers.length)
      return publishedSourceVersion(buffers[i]!.source) !== buffers[i]!.version
    return checks[i - buffers.length]!()
  }

  private directChanges(deadline: number) {
    const total = this.poses.length + this.draws.length + this.buffers.length + this.checks.length
    if (this.cursor >= total) this.cursor = 0
    const least = leastRows(deadline)
    for (let row = 1; row <= total; row++) {
      if (this.rowChanged(this.cursor)) return true
      this.cursor = (this.cursor + 1) % total
      if (row >= least && row % 32 === 0 && performance.now() >= deadline) break
    }
    return false
  }

  /**
   * Announced child lists are always seen. Announced masks and direct writes are seen when their
   * cursor comes round.
   */
  idle(deadline = Number.POSITIVE_INFINITY) {
    if (this.validated !== inputRevision) {
      if (this.listsChanged()) return false
      this.validated = inputRevision
    }
    let observed = true
    for (const root of this.roots) if (!isLayoutObserved(root)) observed = false
    // Without an observer no revision tells when to look again, so every row is read now.
    if (!observed || this.layout !== getLayoutRevision())
      if (this.layoutChanged(observed ? deadline : Number.POSITIVE_INFINITY)) return false
    return !this.directChanges(deadline)
  }

  changed() {
    this.layoutCursor = 0
    if (this.listsChanged() || this.layoutChanged(Number.POSITIVE_INFINITY)) return true
    if (this.directChanges(Number.POSITIVE_INFINITY)) return true
    this.validated = inputRevision
    return false
  }
}
