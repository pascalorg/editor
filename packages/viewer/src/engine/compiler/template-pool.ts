import { type InstancedMesh, Matrix4, type Object3D } from 'three'
import { intersectsView, publishSpatialIndex } from './spatial-index'
import type {
  PassDrawList,
  SemanticHit,
  SpatialRecord,
  TemplateEpoch,
  TemplatePart,
  TemplatePatch,
  TemplatePool,
  TemplateSnapshot,
  TemplateView,
  TemplateVisibility,
} from './types'

function immutablePart(part: TemplatePart): TemplatePart {
  const ranges = part.ranges
    .map((range) => Object.freeze({ ...range }))
    .sort((a, b) => a.start - b.start)
  let end = 0
  for (const { start, count } of ranges) {
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(count) ||
      start < end ||
      start % 3 ||
      count <= 0 ||
      count % 3
    )
      throw new Error('Invalid template face ranges')
    end = start + count
  }
  if (
    !ranges.length ||
    !part.bounds.every(Number.isFinite) ||
    part.bounds.some((v, i) => i < 3 && v > part.bounds[i + 3]!)
  )
    throw new Error('Invalid template bounds or empty part')
  return Object.freeze({
    ...part,
    localMatrix: Object.freeze([...part.localMatrix]),
    bounds: Object.freeze([...part.bounds] as const),
    ranges: Object.freeze(ranges),
  })
}

/** Publish a whole generation or throw without mutating the previous one. */
export function compileTemplateParts(
  snapshot: TemplateSnapshot,
  epoch: TemplateEpoch,
): TemplatePatch {
  const { buildingId, prototypeId } = snapshot
  const parts = Object.freeze(snapshot.parts.map(immutablePart))
  const keys = new Set(parts.map((part) => part.key))
  if (keys.size !== parts.length) throw new Error('Duplicate template part')
  const occurrences = snapshot.occurrences.map((placement) => {
    if (!placement.overrides) return placement
    const overrides = Object.fromEntries(
      Object.entries(placement.overrides).map(([key, part]) => {
        if (!keys.has(key)) throw new Error('Unknown template override')
        return [key, part && immutablePart(part)]
      }),
    )
    return { ...placement, overrides }
  })
  return Object.freeze({
    buildingId,
    prototypeId,
    parts,
    ...publishSpatialIndex(epoch, parts, occurrences),
  })
}

/** Admitted opaque parts sample the room field at positionWorld. Room membership
 * remains on the slot for visibility and picks, never on a draw uniform. */
export function templateRenderKey(part: TemplatePart) {
  return JSON.stringify([
    part.materialKey,
    part.passMask,
    part.layerMask,
    part.receiveShadow,
    part.renderOrder,
    part.tier,
    // A shell draw must remain independently submittable when the entire
    // furniture list is gated, even for an identical material and shape.
    !!part.furniture,
  ])
}

export function templateBucketKey({ part, mirrored }: Pick<SpatialRecord, 'part' | 'mirrored'>) {
  return JSON.stringify([templateRenderKey(part), part.shapeKey, mirrored])
}

/** Logical ids belong to the immutable pool. Only the dense GPU indices move. */
export class TemplateSlots {
  private readonly physical: Uint32Array
  private readonly logical: Uint32Array
  private readonly scratch = new Matrix4()
  private readonly nodeIds: string[] = []
  private readonly subIds: string[] = []

  constructor(
    readonly mesh: InstancedMesh,
    private pool: TemplatePool,
  ) {
    this.physical = Uint32Array.from(pool.slots, (_, id) => id)
    this.logical = this.physical.slice()
    // The scene-matrix walk uses batchVersion for authored caster changes.
    // Opening linked distance gates for a nested shadow/probe pass only
    // changes visibleSlices. It must not dirty the next cached shadow map.
    Object.assign(mesh.userData, {
      nodeBatch: true,
      batchVersion: 0,
      visibleSlices: mesh.count,
      nodeIds: this.nodeIds,
      subIds: this.subIds,
    })
  }

  bind(pool: TemplatePool, inverse: Matrix4) {
    const { mesh, scratch } = this
    const initial = !this.nodeIds.length
    let moved = false
    for (const [id, slot] of pool.slots.entries()) {
      const index = this.physical[id]!
      const range = slot.part.ranges[0]!
      this.nodeIds[index] = range.nodeId
      this.subIds[index] = range.address
      if (!initial && slot.matrix.every((value, i) => value === this.pool.slots[id]!.matrix[i]))
        continue
      scratch.fromArray(slot.matrix).premultiply(inverse)
      if (!(scratch.determinant() > 0)) throw new Error('Invalid template winding')
      mesh.setMatrixAt(index, scratch)
      moved = true
    }
    this.pool = pool
    if (!moved) return
    mesh.userData.batchVersion++
    mesh.instanceMatrix.needsUpdate = true
    // Keep bounds conservative for every pass, including hidden slots.
    const count = mesh.count
    mesh.count = pool.slots.length
    mesh.computeBoundingBox()
    mesh.computeBoundingSphere()
    mesh.count = count
  }

  private swap(a: number, b: number) {
    if (a === b) return
    const { mesh, physical, logical, scratch } = this
    const first = logical[a]!
    const second = logical[b]!
    logical[a] = second
    logical[b] = first
    physical[first] = b
    physical[second] = a
    const { array } = mesh.instanceMatrix
    mesh.getMatrixAt(a, scratch)
    array.copyWithin(a * 16, b * 16, b * 16 + 16)
    mesh.setMatrixAt(b, scratch)
    mesh.instanceMatrix.needsUpdate = true
    for (const ids of [this.nodeIds, this.subIds]) {
      const value = ids[a]!
      ids[a] = ids[b]!
      ids[b] = value
    }
  }

  visible(id: number) {
    return this.physical[id]! < this.mesh.count
  }

  setVisible(id: number, show: boolean) {
    const { mesh, physical } = this
    const index = physical[id]
    if (index === undefined) throw new RangeError('Invalid template slot')
    if (this.visible(id) === show) return
    const boundary = show ? mesh.count : mesh.count - 1
    this.swap(index, boundary)
    mesh.count += show ? 1 : -1
    if (show && (id < boundary || physical[boundary]! < boundary)) {
      // renderWithSceneMatrices freezes the root before it opens shadow
      // gates. r187 can reuse that upload for the eye, so those temporary
      // additions must leave the entire eye prefix in place. On ordinary
      // edits restore canonical order as logical slots become available.
      let root: Object3D = mesh
      while (root.parent) root = root.parent
      if (root.matrixWorldAutoUpdate) {
        if (id < boundary) this.swap(id, boundary)
        if (physical[boundary]! < boundary) this.swap(physical[boundary]!, boundary)
      }
    }
    mesh.userData.visibleSlices = mesh.count
  }

  hit(index: number, face: number) {
    return resolveHit(this.pool.epoch, this.pool, this.logical[index]!, face)
  }
}

export function createTemplateDrawGate(
  batch: Pick<import('three').BatchedMesh, 'getVisibleAt' | 'setVisibleAt' | 'instanceCount'>,
  setDrawVisible?: (visible: boolean) => void,
) {
  let live = 0
  if (setDrawVisible) {
    for (let i = 0; i < batch.instanceCount; i++) if (batch.getVisibleAt(i)) live++
    setDrawVisible(live > 0)
  }
  return (slot: number, visible: boolean) => {
    if (batch.getVisibleAt(slot) === visible) return false
    batch.setVisibleAt(slot, visible)
    if (setDrawVisible) {
      live += visible ? 1 : -1
      if (visible ? live === 1 : live === 0) setDrawVisible(visible)
    }
    return true
  }
}

/** Each list owns its compact slot map. Re-entrant views never rewrite another view's picks. */
export function buildDrawLists(
  view: TemplateView,
  plan: TemplateVisibility,
  snapshot: TemplatePatch,
  capacity = 4096,
): PassDrawList {
  const stamp = snapshot.epoch
  const matches =
    typeof stamp === 'number'
      ? stamp === plan.epoch && !plan.generation && !plan.document
      : stamp.epoch === plan.document &&
        stamp.sequence === plan.epoch &&
        stamp.generation === plan.generation
  if (!matches || plan.viewKey !== view.key) throw new Error('Stale template visibility')
  if (!Number.isSafeInteger(capacity) || capacity <= 0)
    throw new RangeError('Invalid template capacity')
  const { epoch, buildingId, prototypeId } = snapshot
  const buckets = new Map<string, SpatialRecord[]>()
  const pools: TemplatePool[] = []
  // Every physical storey references the same immutable parts.
  const positive = new Map<TemplatePart, string>()
  const negative = new Map<TemplatePart, string>()
  for (const record of snapshot.records) {
    const { part } = record
    if (
      !(part.passMask & view.passMask) ||
      !(part.layerMask & (view.layerMask ?? -1)) ||
      (plan.visible && !plan.visible.has(record.handle)) ||
      !intersectsView(record.bounds, view.planes)
    )
      continue
    const keys = record.mirrored ? negative : positive
    let key = keys.get(part)
    if (key === undefined) {
      key = templateBucketKey(record)
      keys.set(part, key)
    }
    let slots = buckets.get(key)
    if (!slots || slots.length === capacity) {
      slots = []
      buckets.set(key, slots)
      pools.push(Object.freeze({ epoch, buildingId, prototypeId, slots }))
    }
    slots.push(record)
  }
  for (const pool of pools) Object.freeze(pool.slots)
  return Object.freeze({ epoch, viewKey: view.key, pools: Object.freeze(pools) })
}

export function resolveHit(
  epoch: TemplateEpoch,
  pool: TemplatePool,
  instanceId: number,
  faceIndex: number,
): SemanticHit | undefined {
  const matches =
    typeof epoch === 'number'
      ? epoch === pool.epoch
      : typeof pool.epoch !== 'number' &&
        epoch.epoch === pool.epoch.epoch &&
        epoch.sequence === pool.epoch.sequence &&
        epoch.generation === pool.epoch.generation
  if (!matches || !Number.isSafeInteger(faceIndex) || faceIndex < 0) return
  const record = pool.slots[instanceId]
  if (!record) return
  const offset = faceIndex * 3
  const range = record.part.ranges.find((r) => offset >= r.start && offset < r.start + r.count)
  if (!range) return
  return {
    buildingId: pool.buildingId,
    prototypeId: pool.prototypeId,
    levelId: record.levelId,
    address: range.address,
    nodeId: range.nodeId,
    partId: range.partId,
    faceIndex: ((range.sourceStart ?? 0) + offset - range.start) / 3,
  }
}
