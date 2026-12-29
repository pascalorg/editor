import {
  geometryShapeHash,
  isIsolatedOut,
  recordPerfBatchMerge,
  recordPerfBatchRebuild,
  recordPerfBatchRelease,
  registerIsolationBatch,
} from '@pascal-app/viewer'
import { RenderCompiler } from '@pascal-app/viewer/engine'
import {
  Box3,
  BufferAttribute,
  type BufferGeometry,
  InstancedMesh,
  type Mesh,
  type Object3D,
  Sphere,
} from 'three'
import {
  addressSlice,
  allocateAttributes,
  type Batch,
  bake,
  canInstance,
  createBatch,
  dimensions,
  ENTITY_ATTRIBUTE,
  fitsReservation,
  grownCapacity,
  indexCount,
  instanceCapacity,
  packedVertexBytes,
  RangeQueue,
  type Slice,
  type Slot,
  show,
  stageSlice,
  updateBounds,
  vertexBytes,
  warnSpill,
  writeEntity,
  writeIndices,
} from './batch-geometry'
import { geometryStamp } from './grouped'
import {
  type BatchCandidate,
  type BatchEntry,
  type GetLevelRoot,
  type JoinOptions,
  type JoinSteps,
  NODE_BATCH_SETTLE_MS,
  type NodeBatchStoreApi,
} from './types'

type Keep = (nodeId: string) => boolean
/** One bucket, packed off to the side. Nothing it holds is drawn before `commit`. */
type Staged = {
  /** Vertex data a draw will need, copied nowhere yet. */
  geometry?: BufferGeometry
  /** See `JoinStep.mark`. */
  mark?: (room: number) => boolean
  commit: (keep: Keep) => void
}
const keepAll: Keep = () => true

export function batchDrawCounts(object: Object3D) {
  const segments: number = object.userData.visibleSlices ?? 0
  const merged = Number(segments > 0 && object.visible)
  return { segments, merged, mergedDrawCount: merged }
}

// Per material/level bucket, including old and replacement CPU buffers during a rebuild.
const MAX_BATCH_BYTES = 64 * 1024 * 1024
// An extra WebGPU draw must save at least this much duplicated vertex payload.
const MIN_SPLIT_SAVINGS = 512 * 1024

export class NodeBatchStore implements NodeBatchStoreApi {
  private readonly batches = new Map<string, Batch>()
  private readonly slicesByNode = new Map<string, Set<Slice>>()
  private readonly members = new Set<string>()
  private readonly dirty = new Set<Batch>()
  private readonly lamps = new Set<Batch>()
  private readonly deferredCompactions = new Set<Batch>()
  /** Buckets that suspended `joinSteps` have packed for: their buffers must stay as they are. */
  private held?: { batches: Set<Batch>; broken: boolean }
  private visibility: ((nodeId: string) => boolean) | null = null
  private instances = 0
  private counters = {
    releases: 0,
    joins: 0,
    geometryReplacements: 0,
    overflowRebuilds: 0,
    geometryBytesCopied: 0,
  }

  constructor(
    private readonly getLevelRoot: GetLevelRoot,
    private readonly maxBatchBytes = MAX_BATCH_BYTES,
  ) {}

  join(candidates: BatchCandidate[], minEntriesForNewBatch: number): BatchEntry[] {
    const steps = this.joinSteps(candidates, minEntriesForNewBatch)
    let step = steps.next()
    while (!step.done) step = steps.next()
    return step.value ?? []
  }

  /**
   * `join`, one packed bucket at a time. Each step hands out the geometry a draw will need, and
   * the last commits every bucket at once. Until then the store draws what it did, and may
   * release, hide or forget any member. `return()` drops what was packed. The result is null
   * when a bucket it had packed for was disposed meanwhile.
   */
  *joinSteps(
    candidates: BatchCandidate[],
    minEntriesForNewBatch: number,
    { keep: kept = keepAll, paced = false }: JoinOptions = {},
  ): JoinSteps {
    if (this.held) this.held.broken = true
    const held = { batches: new Set<Batch>(), broken: false }
    this.held = held
    const unpublished = new Map<string, BufferGeometry>()
    try {
      return yield* this.packWave(candidates, minEntriesForNewBatch, kept, paced, held, unpublished)
    } finally {
      for (const geometry of unpublished.values()) geometry.dispose()
      if (this.held === held) this.held = undefined
    }
  }

  private *packWave(
    candidates: BatchCandidate[],
    minEntriesForNewBatch: number,
    kept: Keep,
    paced: boolean,
    held: { batches: Set<Batch>; broken: boolean },
    unpublished: Map<string, BufferGeometry>,
  ): JoinSteps {
    const rejected = new Set<BatchEntry['mesh']>()
    const waves = new Map<string, BatchEntry[]>()
    for (const { entries } of candidates)
      for (const entry of entries) {
        const { geometry } = entry
        const attributes = Object.entries(geometry.attributes)
        if (
          !geometry.attributes.position ||
          !indexCount(geometry) ||
          attributes.some(
            ([, a]) => a.itemSize > 4 || a.count !== geometry.attributes.position!.count,
          )
        ) {
          rejected.add(entry.mesh)
          continue
        }
        const key = JSON.stringify([
          entry.levelId,
          entry.linkedVisual,
          !!entry.emitter,
          entry.subId !== undefined,
          entry.material.uuid,
          entry.roomId,
          entry.renderOrder ?? 0,
          entry.castShadow,
          entry.receiveShadow,
          attributes.map(([name, a]) => [name, a.itemSize]).sort(),
        ])
        const wave = waves.get(key)
        if (wave) wave.push(entry)
        else waves.set(key, [entry])
      }
    // A material-major merge is still preferable for small, mixed parts. For
    // dense exact repeats the vertex cost dominates. Keep one immutable shape,
    // including across delayed arrivals, and never instance reflected poses.
    const instanced = new Set<string>()
    for (const [key, entries] of [...waves]) {
      const byShape = new Map<BufferGeometry, BatchEntry[]>()
      for (const entry of entries) {
        const { geometry } = entry
        if (
          !entry.sharedShape ||
          entry.emitter ||
          entry.allocationKey ||
          Array.isArray(entry.mesh.material) ||
          geometry.getAttribute('position').count < 512 ||
          !canInstance(entry.matrixInLevel)
        )
          continue
        const parts = byShape.get(geometry) ?? []
        parts.push(entry)
        byShape.set(geometry, parts)
      }
      const taken = new Set<BatchEntry>()
      for (const [geometry, parts] of byShape) {
        const id = `${key}/${geometry.uuid}`
        if (!this.batches.has(id)) {
          if (parts.length < Math.max(2, minEntriesForNewBatch)) continue
          // Borrowing the only shape in a new bucket costs no extra draw. A
          // split (including a later wave into a packed bucket) must pay for
          // itself. Count Float32 attributes as they would be baked by pack().
          const split = parts.length !== entries.length || this.batches.has(key)
          const bytes = geometry.getAttribute('position').count * vertexBytes(geometry)
          if (split && bytes * (parts.length - 1) < MIN_SPLIT_SAVINGS) continue
        }
        instanced.add(id)
        waves.set(id, parts)
        for (const part of parts) taken.add(part)
      }
      if (taken.size)
        waves.set(
          key,
          entries.filter((entry) => !taken.has(entry)),
        )
    }
    // Every material of a grouped source must join before that source can be hidden.
    // Prune to a fixed point: removing one source can make another bucket too small.
    const joined: BatchEntry[] = []
    // Stage all material buckets before hiding any grouped source. After a
    // spill, replan without its meshes (including their other materials).
    const failed = new Set<string>()
    const staged = new Map<string, (keep: Keep) => void>()
    while (waves.size) {
      for (const [key, items] of waves) {
        const entries = items.filter((e) => !rejected.has(e.mesh))
        if (entries.length !== items.length) {
          staged.delete(key)
          unpublished.get(key)?.dispose()
          unpublished.delete(key)
        }
        if (!entries.length) {
          waves.delete(key)
          continue
        }
        waves.set(key, entries)
        if (staged.has(key)) continue
        const first = entries[0]!
        const existing = this.batches.get(key)
        const root = this.getLevelRoot(first.levelId)
        if (!root || (!existing && entries.length < minEntriesForNewBatch)) {
          for (const e of entries) rejected.add(e.mesh)
          continue
        }
        const capacity = instanced.has(key) ? instanceCapacity(entries.length) : 0
        const batch = existing ?? createBatch(first, key, capacity)
        let slots = this.planSlots(batch, entries)
        if (!slots.length) continue
        let plan = batch.active
          ? { rebuild: false, overflow: [], peak: 0 }
          : this.admit(batch, slots)
        // The old buffers can dominate the peak even when the final live
        // geometry fits. Compact separately, then match reservations again.
        if (plan.overflow.length && this.compact(batch, true)) {
          slots = this.planSlots(batch, entries)
          plan = this.admit(batch, slots)
        }
        if (plan.overflow.length) {
          warnSpill(batch, slots, plan.peak, 'budget', this.maxBatchBytes)
          for (const entry of plan.overflow) {
            rejected.add(entry.mesh)
            failed.add(entry.nodeId)
          }
          continue
        }
        let bucket: Staged
        try {
          bucket = batch.active
            ? this.stageInstances(batch, slots)
            : plan.rebuild
              ? this.stageRebuild(batch, slots)
              : this.stageInPlace(batch, slots, paced)
          staged.set(key, (keep) => {
            const live = slots.filter(({ entry }) => keep(entry.nodeId))
            if (!live.length) return
            bucket.commit(keep)
            unpublished.delete(key)
            batch.emptySince = null
            for (const { entry, modified, previous } of live) {
              if (!batch.active && modified && previous) this.counters.geometryReplacements++
              this.members.add(entry.nodeId)
              joined.push(entry)
            }
            batch.mesh.instanceCount += live.length
            this.instances += live.length
            this.counters.joins += live.length
            if (!existing) {
              this.batches.set(key, batch)
              if (first.emitter) this.lamps.add(batch)
              root.add(batch.mesh)
              this.watchIsolation(batch)
            }
          })
        } catch (error) {
          if (!(error instanceof RangeError)) throw error
          warnSpill(batch, slots, plan.peak, 'allocation', this.maxBatchBytes)
          for (const slot of slots) {
            rejected.add(slot.entry.mesh)
            failed.add(slot.entry.nodeId)
          }
          continue
        }
        held.batches.add(batch)
        if (bucket.geometry) unpublished.set(key, bucket.geometry)
        const { geometry = batch.mesh.geometry, mark } = bucket
        yield { mesh: batch.mesh, geometry, mark }
        if (held.broken) return null
      }
      if ([...waves.values()].some((items) => items.some((e) => rejected.has(e.mesh)))) continue
      break
    }
    const verdicts = new Map(candidates.map(({ nodeId }) => [nodeId, kept(nodeId)]))
    const keep: Keep = (nodeId) => verdicts.get(nodeId)!
    for (const commit of staged.values()) commit(keep)
    for (const { nodeId } of candidates)
      if (!failed.has(nodeId) && keep(nodeId)) this.forgetReleased(nodeId)
    held.batches.clear()
    this.flushReleases(undefined, !paced)
    if (joined.length) recordPerfBatchMerge(joined.length)
    return joined
  }

  syncUnchangedNode(
    nodeId: string,
    candidate: BatchCandidate,
  ): 'same' | 'mesh-refs-changed' | 'changed' {
    const slices = [...(this.slicesByNode.get(nodeId) ?? [])].filter((slice) => slice.joined)
    if (slices.length !== candidate.entries.length) return 'changed'
    const matched = new Map<Slice, BatchEntry>()
    for (const entry of candidate.entries) {
      const slice = slices.find(
        (s) =>
          !matched.has(s) &&
          s.entry.levelId === entry.levelId &&
          s.entry.linkedVisual === entry.linkedVisual &&
          s.entry.emitter === entry.emitter &&
          s.entry.subId === entry.subId &&
          s.entry.partIndex === entry.partIndex &&
          s.entry.material === entry.material &&
          s.entry.roomId === entry.roomId &&
          s.entry.renderOrder === entry.renderOrder &&
          s.entry.castShadow === entry.castShadow &&
          s.entry.receiveShadow === entry.receiveShadow &&
          s.matrix.equals(entry.matrixInLevel) &&
          (!s.batch.active || s.entry.geometry === entry.geometry) &&
          (s.stamp === geometryStamp(entry.geometry) ||
            (s.entry.geometry !== entry.geometry &&
              s.stamp === geometryStamp(s.entry.geometry) &&
              geometryShapeHash(s.entry.geometry) === geometryShapeHash(entry.geometry))),
      )
      if (!slice) return 'changed'
      matched.set(slice, entry)
    }
    let replaced = false
    for (const [slice, entry] of matched) {
      const swapped = slice.entry.mesh !== entry.mesh
      slice.stamp = geometryStamp(entry.geometry)
      slice.entry = entry
      if (!swapped) continue
      replaced = true
      // A layer hold sits on the mesh: the new one may not carry what hid the old one.
      const shown = this.shown(entry)
      if (shown === slice.visible) continue
      show(slice, shown)
      this.dirty.add(slice.batch)
    }
    return replaced ? 'mesh-refs-changed' : 'same'
  }

  private shown({ nodeId, mesh }: BatchEntry): boolean {
    return !isIsolatedOut(mesh) && (this.visibility?.(nodeId) ?? true)
  }

  private watchIsolation(batch: Batch): void {
    batch.unwatchIsolation?.()
    batch.unwatchIsolation = registerIsolationBatch(batch.mesh, () => this.syncShown(batch))
  }

  private syncShown(batch: Batch): void {
    let changed = false
    for (const slice of batch.slices) {
      // A released slice keeps its place, but its source already draws itself.
      if (!slice.joined) continue
      const shown = this.shown(slice.entry)
      if (shown === slice.visible) continue
      show(slice, shown)
      changed = true
    }
    if (changed) updateBounds(batch)
  }

  private removeSlice(slice: Slice) {
    slice.batch.cachedIndices -= slice.indices.length
    slice.batch.slices.delete(slice)
    const slices = this.slicesByNode.get(slice.entry.nodeId)!
    slices.delete(slice)
    if (!slices.size) this.slicesByNode.delete(slice.entry.nodeId)
  }

  forgetReleased(nodeId: string) {
    for (const slice of this.slicesByNode.get(nodeId) ?? []) {
      if (slice.joined) continue
      this.forgetSlice(slice)
    }
  }

  private forgetSlice(slice: Slice) {
    if (!slice.batch.active)
      slice.batch.deadBytes +=
        slice.vertices * vertexBytes(slice.batch.mesh.geometry) + slice.indices.byteLength
    this.dirty.add(slice.batch)
    this.removeSlice(slice)
  }

  private planSlots(batch: Batch, entries: BatchEntry[]) {
    const slots: Slot[] = []
    const planned = new Map<string, BatchEntry[]>()
    const claimed = new Set<Slice>()
    for (const entry of entries) {
      const matches = (other: BatchEntry) =>
        other.partIndex === entry.partIndex &&
        (other.mesh === entry.mesh ||
          (!!entry.allocationKey && other.allocationKey === entry.allocationKey))
      const peers = planned.get(entry.nodeId)
      if (peers?.some(matches)) continue
      if (peers) peers.push(entry)
      else planned.set(entry.nodeId, [entry])
      const previous = [...(this.slicesByNode.get(entry.nodeId) ?? [])].find(
        (s) => s.batch === batch && matches(s.entry),
      )
      if (previous?.joined) continue
      const stamp = geometryStamp(entry.geometry)
      const vertices = entry.geometry.getAttribute('position').count
      const count = indexCount(entry.geometry)
      const modified =
        !previous ||
        vertices !== previous.vertices ||
        count !== previous.indices.length ||
        !previous.matrix.equals(entry.matrixInLevel) ||
        (stamp !== previous.stamp &&
          (entry.geometry === previous.entry.geometry ||
            geometryShapeHash(entry.geometry) !== geometryShapeHash(previous.entry.geometry)))
      if (previous) claimed.add(previous)
      slots.push({ entry, previous, stamp, vertices, count, modified })
    }
    // A model that unmounted and came back has new meshes around the same shape. Its own idle
    // reservation still holds that shape, so nothing needs to be packed again.
    for (const slot of slots) {
      if (slot.previous) continue
      const { entry, stamp, vertices, count } = slot
      for (const slice of this.slicesByNode.get(entry.nodeId) ?? []) {
        if (
          slice.batch !== batch ||
          slice.joined ||
          claimed.has(slice) ||
          slice.entry.partIndex !== entry.partIndex ||
          slice.vertices !== vertices ||
          slice.indices.length !== count ||
          !slice.matrix.equals(entry.matrixInLevel) ||
          (slice.stamp !== stamp &&
            geometryShapeHash(slice.entry.geometry) !== geometryShapeHash(entry.geometry))
        )
          continue
        claimed.add(slice)
        slot.previous = slice
        slot.modified = false
        break
      }
    }
    return slots
  }

  private admit(batch: Batch, slots: Slot[]) {
    // An unchanged reservation already owns all of its buffers.
    if (slots.every((slot) => !slot.modified)) return { rebuild: false, peak: 0, overflow: [] }
    const stride = packedVertexBytes(slots[0]!.entry)
    const resident = batch.vertexCapacity * stride + (batch.indexCapacity + batch.cachedIndices) * 4
    let live: ReturnType<typeof dimensions> | undefined
    let vertexTail = batch.vertexTail
    let indexTail = batch.indexTail
    let newBytes = 0
    let packedBytes = 0
    let rebuild = false
    let peak = resident
    const overflow: BatchEntry[] = []
    for (const slot of slots) {
      const append = !fitsReservation(slot)
      const nextVertex = vertexTail + (append ? slot.vertices : 0)
      const nextIndex = indexTail + (append ? slot.count : 0)
      const grows = nextVertex > batch.vertexCapacity || nextIndex > batch.indexCapacity
      const bytes = slot.vertices * stride + slot.count * 8
      // An append bakes into unused tail space and allocates only its index cache.
      // An occupied reservation needs scratch so a grouped source can still roll back.
      const staging = slot.modified ? slot.count * 4 + (append ? 0 : slot.vertices * stride) : 0
      let requested = resident + newBytes + staging
      if (grows) {
        live ??= dimensions(batch)
        requested =
          resident + (1 + live.liveVertices) * stride + live.liveIndices * 8 + packedBytes + bytes
      }
      peak = Math.max(peak, requested)
      if (requested > this.maxBatchBytes) {
        overflow.push(slot.entry)
        continue
      }
      rebuild = grows
      vertexTail = nextVertex
      indexTail = nextIndex
      packedBytes += bytes
      newBytes += staging
    }
    return { rebuild, peak, overflow }
  }

  private addSlice(slice: Slice) {
    const id = slice.entry.nodeId
    let slices = this.slicesByNode.get(id)
    if (!slices) {
      slices = new Set()
      this.slicesByNode.set(id, slices)
    }
    slices.add(slice)
    slice.batch.slices.add(slice)
    slice.batch.cachedIndices += slice.indices.length
    addressSlice(slice)
  }

  private stageInstances(batch: Batch, slots: Slot[]): Staged {
    const mesh = batch.mesh as InstancedMesh & { instanceCount: number }
    const needed = mesh.instanceCount + slots.length
    const replacement =
      needed > mesh.instanceMatrix.count
        ? createBatch(slots[0]!.entry, batch.key, instanceCapacity(needed))
        : undefined
    const updates = slots.map((slot) => {
      const slice = stageSlice(batch, { ...slot, count: 0 }, 0, 0, false)
      slice.matrix.copy(slot.entry.matrixInLevel)
      const geometry = slot.entry.geometry
      if (!geometry.boundingBox) geometry.computeBoundingBox()
      slice.bounds.copy(geometry.boundingBox!).applyMatrix4(slice.matrix)
      return { slice, previous: slot.previous }
    })
    const commit = (keep: Keep) => {
      if (replacement) {
        const parent = mesh.parent!
        const next = replacement.mesh as InstancedMesh & { instanceCount: number }
        next.instanceCount = mesh.instanceCount
        next.userData.batchVersion = mesh.userData.batchVersion + 1
        next.userData.visibleSlices = mesh.userData.visibleSlices
        next.visible = mesh.visible
        for (const slice of batch.active!) {
          next.setMatrixAt(replacement.active!.length, slice.matrix)
          replacement.active!.push(slice)
        }
        next.count = replacement.active!.length
        batch.active = replacement.active
        batch.mesh = next
        this.watchIsolation(batch)
        mesh.removeFromParent()
        mesh.dispose()
        parent.add(next)
      }
      for (const { slice, previous } of updates) {
        if (!keep(slice.entry.nodeId)) continue
        if (previous && batch.slices.has(previous)) this.removeSlice(previous)
        this.addSlice(slice)
        show(slice, this.shown(slice.entry))
      }
      this.dirty.add(batch)
    }
    return { commit }
  }

  /**
   * Bakes into the buffers of a drawn geometry, where no visible index reads: past its draw
   * range, or in the idle reservation of a released member.
   */
  private stageInPlace(batch: Batch, slots: Slot[], paced: boolean): Staged {
    const geometry = batch.mesh.geometry
    const index = geometry.index!
    const writes = new RangeQueue()
    let vertexTail = batch.vertexTail
    let indexTail = batch.indexTail
    let entity: number = batch.mesh.userData.nodeIds?.length ?? 0
    const updates = slots.map((slot) => {
      if (!fitsReservation(slot)) {
        // This memory is outside the published draw range. A failed sibling material
        // never exposes it, and the next append overwrites it before publication.
        const appended = stageSlice(batch, slot, vertexTail, indexTail, false, entity++)
        const bytes = bake(appended, geometry)
        writeEntity(appended, geometry)
        index.array.set(appended.indices, indexTail)
        vertexTail += slot.vertices
        indexTail += slot.count
        return { slot, appended, bytes }
      }
      if (!slot.modified) return { slot }
      const previous = slot.previous!
      if (paced) {
        // The reservation loses its old shape now, so that no later join takes it for that shape.
        previous.matrix.elements.fill(Number.NaN)
        const baked = stageSlice(batch, slot, previous.vertexStart, 0, false)
        const bytes = bake(baked, geometry)
        writes.addVertices(geometry, previous.vertexStart, slot.vertices)
        return { slot, baked, bytes }
      }
      const scratch = allocateAttributes(slot.entry.geometry, slot.vertices)
      const baked = stageSlice(batch, slot, 0, 0, false)
      const bytes = bake(baked, scratch)
      return { slot, scratch, baked, bytes }
    })
    if (vertexTail !== batch.vertexTail) {
      writes.addVertices(geometry, batch.vertexTail, vertexTail - batch.vertexTail)
      writes.add(index, batch.indexTail, indexTail - batch.indexTail)
    }
    const commit = (keep: Keep) => {
      let addedVisibleSlice = false
      writes.publish()
      for (const { slot, appended, scratch, baked, bytes } of updates) {
        this.counters.geometryBytesCopied += bytes ?? 0
        const kept = keep(slot.entry.nodeId)
        const visible = kept && this.shown(slot.entry)
        if (appended) {
          appended.visible = visible
          if (!visible) writeIndices(appended)
          if (!kept) {
            batch.deadBytes += bytes!
            continue
          }
          if (slot.previous && batch.slices.has(slot.previous)) this.forgetSlice(slot.previous)
          this.addSlice(appended)
          if (visible) {
            addedVisibleSlice = true
            batch.mesh.userData.visibleSlices++
            geometry.boundingBox!.union(appended.bounds)
          }
          continue
        }
        if (!kept) continue
        const slice = slot.previous!
        // Forgotten since it was packed: its place is still there, counted as dead.
        if (!batch.slices.has(slice)) {
          batch.deadBytes -= slice.vertices * vertexBytes(geometry) + slice.indices.byteLength
          this.addSlice(slice)
        }
        if (baked) {
          if (scratch) {
            for (const [name, attr] of Object.entries(scratch.attributes)) {
              const target = geometry.getAttribute(name) as BufferAttribute
              const start = slice.vertexStart * attr.itemSize
              target.array.set(attr.array, start)
              target.addUpdateRange(start, attr.array.length)
              target.needsUpdate = true
            }
            for (let i = 0; i < baked.indices.length; i++)
              baked.indices[i] = baked.indices[i]! + slice.vertexStart
          }
          slice.indices.set(baked.indices)
          slice.bounds.copy(baked.bounds)
          slice.matrix.copy(baked.matrix)
        }
        slice.entry = slot.entry
        slice.stamp = slot.stamp
        slice.joined = true
        addressSlice(slice)
        show(slice, visible)
        if (visible) geometry.boundingBox!.union(slice.bounds)
      }
      if (indexTail !== batch.indexTail) {
        geometry.setDrawRange(0, indexTail)
        batch.vertexTail = vertexTail
        batch.indexTail = indexTail
        // Shadow reuse keys on the mesh's content revision, including a newly appended caster.
        if (addedVisibleSlice) batch.mesh.userData.batchVersion++
        batch.mesh.visible = batch.mesh.userData.visibleSlices > 0
      }
      geometry.boundingBox!.getBoundingSphere(geometry.boundingSphere!)
    }
    return { mark: (room) => writes.mark(room, true), commit }
  }

  private stageRebuild(batch: Batch, slots: Slot[], compactForBudget = false): Staged {
    const previous = batch.mesh.geometry
    const base = [...batch.slices].filter((s) => s.joined)
    const source = slots[0]?.entry.geometry ?? previous
    const { liveVertices, liveIndices, resident } = dimensions(batch)
    const vertices = slots.reduce((n, s) => n + s.vertices, 1 + liveVertices)
    const indices = slots.reduce((n, s) => n + s.count, liveIndices)
    const emitter = slots[0]?.entry.emitter ?? this.lamps.has(batch)
    const stride = slots[0] ? packedVertexBytes(slots[0].entry) : vertexBytes(previous)
    const expanding = !!previous.index && slots.length > 0
    let vertexCapacity = grownCapacity(vertices, 4096, expanding)
    let indexCapacity = grownCapacity(indices, 12288, expanding)
    // Headroom is optional. Admission guarantees at least the tightly packed replacement fits.
    if (
      compactForBudget ||
      resident + vertexCapacity * stride + 4 * (indices + indexCapacity) > this.maxBatchBytes
    ) {
      vertexCapacity = vertices
      indexCapacity = indices
    }
    const geometry = allocateAttributes(source, vertexCapacity)
    if (emitter && !geometry.hasAttribute(RenderCompiler.emitterAttribute)) {
      geometry.setAttribute(
        RenderCompiler.emitterAttribute,
        new BufferAttribute(new Float32Array(vertexCapacity * 4), 4),
      )
    }
    const addressed = !!batch.mesh.userData.nodeIds
    if (addressed && !geometry.hasAttribute(ENTITY_ATTRIBUTE)) {
      const entities = new BufferAttribute(new Float32Array(vertexCapacity), 1)
      geometry.setAttribute(ENTITY_ATTRIBUTE, entities)
    }
    geometry.setIndex(new BufferAttribute(new Uint32Array(indexCapacity), 1))
    geometry.setDrawRange(0, indices)
    let vertexStart = 1
    let indexStart = 0
    let bytes = 0
    const packed: { slice: Slice; survivor?: Slice }[] = []
    const pack = (slot: Slot, visible: boolean, survivor?: Slice) => {
      const slice = stageSlice(batch, slot, vertexStart, indexStart, visible, packed.length)
      if (slot.modified) bytes += bake(slice, geometry)
      else {
        const old = slot.previous!
        for (const [name, attr] of Object.entries(previous.attributes)) {
          const start = old.vertexStart * attr.itemSize
          const data = attr.array.subarray(start, start + slice.vertices * attr.itemSize)
          geometry.getAttribute(name).array.set(data, vertexStart * attr.itemSize)
          bytes += data.byteLength
        }
        for (let i = 0; i < slice.indices.length; i++)
          slice.indices[i] = old.indices[i]! + vertexStart - old.vertexStart
        bytes += slice.indices.byteLength
        slice.bounds.copy(old.bounds)
        slice.matrix.copy(old.matrix)
      }
      writeEntity(slice, geometry)
      if (visible) geometry.index!.array.set(slice.indices, indexStart)
      packed.push({ slice, survivor })
      vertexStart += slice.vertices
      indexStart += slice.indices.length
    }
    for (const old of base)
      pack(
        {
          previous: old,
          entry: old.entry,
          stamp: old.stamp,
          vertices: old.vertices,
          count: old.indices.length,
          modified: false,
        },
        old.visible,
        old,
      )
    for (const slot of slots) pack(slot, this.shown(slot.entry))
    const commit = (keep: Keep) => {
      // Members may have been released, hidden or forgotten since they were packed.
      const states = packed.map(({ slice: { entry }, survivor }) => {
        if (survivor) return batch.slices.has(survivor) ? survivor : undefined
        if (!keep(entry.nodeId)) return undefined
        return { joined: true, visible: this.shown(entry) }
      })
      for (const slice of batch.slices) this.removeSlice(slice)
      batch.mesh.geometry = geometry
      if (addressed) {
        // The length also reserves the rows that were released while this was packed.
        batch.mesh.userData.nodeIds = new Array(packed.length)
        batch.mesh.userData.subIds = new Array(packed.length)
      }
      let visibleSlices = 0
      let deadBytes = 0
      for (const [i, { slice, survivor }] of packed.entries()) {
        const state = states[i]
        const visible = state?.visible ?? false
        if (visible !== slice.visible) {
          slice.visible = visible
          writeIndices(slice)
        }
        if (!state) {
          deadBytes += slice.vertices * stride + slice.indices.byteLength
          continue
        }
        if (survivor) {
          slice.entry = survivor.entry
          slice.stamp = survivor.stamp
        }
        slice.joined = state.joined
        visibleSlices += Number(visible)
        this.addSlice(slice)
      }
      batch.mesh.userData.visibleSlices = visibleSlices
      batch.mesh.visible = batch.mesh.userData.visibleSlices > 0
      batch.mesh.userData.batchVersion++
      batch.vertexCapacity = vertexCapacity
      batch.indexCapacity = indexCapacity
      batch.vertexTail = vertexStart
      batch.indexTail = indexStart
      batch.deadBytes = deadBytes
      this.dirty.add(batch)
      this.counters.geometryBytesCopied += bytes
      if (previous.index && slots.length) this.counters.overflowRebuilds++
      recordPerfBatchRebuild()
      previous.dispose()
    }
    return { geometry, commit }
  }

  setVisibility(
    visible: ((nodeId: string) => boolean) | null,
    options?: { preserveBatchVersion?: boolean },
  ) {
    if (!visible && !this.visibility) return
    if (options?.preserveBatchVersion) {
      this.setNodeVisibility(this.members, visible, options)
      return
    }
    this.visibility = visible
    for (const batch of this.batches.values()) this.syncShown(batch)
  }

  /** Update only changed slots. A shrinking instance draw also needs its visible union. */
  setNodeVisibility(
    nodeIds: Iterable<string>,
    visible: ((nodeId: string) => boolean) | null,
    options?: { preserveBatchVersion?: boolean },
  ) {
    this.visibility = visible
    const bumpBatchVersion = !options?.preserveBatchVersion
    const shownByBatch = new Map<Batch, Slice[]>()
    const hiddenBatches = new Set<Batch>()
    for (const id of nodeIds) {
      if (!this.members.has(id)) continue
      const slices = this.slicesByNode.get(id)
      if (!slices) continue
      for (const slice of slices) {
        if (!slice.joined) continue
        const shown = this.shown(slice.entry)
        if (shown === slice.visible) continue
        show(slice, shown, bumpBatchVersion)
        if (shown) {
          let list = shownByBatch.get(slice.batch)
          if (!list) {
            list = []
            shownByBatch.set(slice.batch, list)
          }
          list.push(slice)
        } else {
          hiddenBatches.add(slice.batch)
        }
      }
    }
    for (const [batch, shownSlices] of shownByBatch) {
      // A pending release can shrink the old box even in a show-only update.
      if (batch.active && (hiddenBatches.has(batch) || this.dirty.has(batch))) {
        hiddenBatches.add(batch)
        continue
      }
      hiddenBatches.delete(batch)
      const geometry = batch.mesh instanceof InstancedMesh ? batch.mesh : batch.mesh.geometry
      geometry.boundingBox ??= new Box3()
      geometry.boundingSphere ??= new Sphere()
      const box = geometry.boundingBox
      const sphere = geometry.boundingSphere
      if (batch.mesh.userData.visibleSlices === shownSlices.length) {
        box.makeEmpty()
      }
      for (const slice of shownSlices) {
        box.union(slice.bounds)
      }
      box.getBoundingSphere(sphere)
    }
    for (const batch of hiddenBatches) {
      if (batch.active) updateBounds(batch)
      else if (batch.mesh.userData.visibleSlices === 0) {
        const geometry = batch.mesh.geometry
        geometry.boundingBox ??= new Box3()
        geometry.boundingBox.makeEmpty()
        geometry.boundingSphere ??= new Sphere()
        geometry.boundingSphere.center.set(0, 0, 0)
        geometry.boundingSphere.radius = 0
      }
    }
  }

  release(nodeId: string) {
    if (!this.members.delete(nodeId)) return false
    for (const slice of this.slicesByNode.get(nodeId)!) {
      if (!slice.joined) continue
      if (slice.visible) show(slice, false)
      else slice.batch.mesh.userData.batchVersion++
      slice.joined = false
      addressSlice(slice)
      slice.batch.mesh.instanceCount--
      this.instances--
      this.dirty.add(slice.batch)
    }
    this.counters.releases++
    recordPerfBatchRelease()
    return true
  }

  private compact(batch: Batch, forBudget = false) {
    const { resident, liveVertices, liveIndices, idleSlices } = dimensions(batch)
    if (!idleSlices && !batch.deadBytes) return false
    const peak = resident + (1 + liveVertices) * vertexBytes(batch.mesh.geometry) + 8 * liveIndices
    if (peak > this.maxBatchBytes) return false
    let staged: Staged
    try {
      staged = this.stageRebuild(batch, [], forBudget)
    } catch (error) {
      if (!(error instanceof RangeError)) throw error
      warnSpill(batch, [], peak, 'allocation', this.maxBatchBytes)
      return false
    }
    staged.commit(keepAll)
    this.dirty.add(batch)
    return true
  }

  // A merged draw has no instance ID. Give each bulb's vertices the same
  // linear RGB gain and switch. Only changed bulbs upload an attribute range.
  private refreshLamps() {
    for (const batch of this.lamps) {
      const state = batch.mesh.geometry.getAttribute(
        RenderCompiler.emitterAttribute,
      ) as BufferAttribute
      // Initial WebGPU allocation maps the whole array and does not drain
      // updateRanges. Queuing them now would resend every bulb on switch #1.
      const initial = state.version === 0
      if (initial) state.needsUpdate = true
      for (const slice of batch.slices) {
        if (!slice.joined) continue
        const gain = RenderCompiler.managedEmitter(slice.entry.mesh)?.radiance
        if (!gain) continue
        const start = slice.vertexStart
        if (
          state.getX(start) === Math.fround(gain.x) &&
          state.getY(start) === Math.fround(gain.y) &&
          state.getZ(start) === Math.fround(gain.z) &&
          state.getW(start) === Math.fround(gain.w)
        )
          continue
        for (let i = start; i < start + slice.vertices; i++)
          state.setXYZW(i, gain.x, gain.y, gain.z, gain.w)
        if (!initial) {
          state.addUpdateRange(start * 4, slice.vertices * 4)
          state.needsUpdate = true
        }
      }
    }
  }

  /**
   * `compacted` hears of each repacked draw and answers with the bytes the frame can still copy.
   * Without room left, the other buckets wait for a later call.
   */
  flushReleases(
    now = performance.now(),
    allowCompaction = true,
    compacted?: (mesh: Mesh) => number,
  ) {
    let room = Number.POSITIVE_INFINITY
    this.refreshLamps()
    if (allowCompaction && this.deferredCompactions.size) {
      // Recheck the live bucket after any intervening edits or rejoins.
      for (const batch of this.deferredCompactions) this.dirty.add(batch)
      this.deferredCompactions.clear()
    }
    for (const batch of this.dirty) {
      if (!batch.mesh.instanceCount) batch.emptySince ??= now
      else if (
        batch.deadBytes > 0 &&
        batch.deadBytes >
          0.5 * ((batch.vertexTail - 1) * vertexBytes(batch.mesh.geometry) + 4 * batch.indexTail)
      ) {
        if (allowCompaction && room > 0 && !this.held?.batches.has(batch)) {
          if (this.compact(batch) && compacted) room = compacted(batch.mesh)
        } else this.deferredCompactions.add(batch)
      }
      updateBounds(batch)
    }
    this.dirty.clear()
    return this.deferredCompactions.size > 0
  }

  pruneEmpty(
    now = performance.now(),
    retainedLevels: ReadonlySet<string> = new Set(),
    earliestDisposalAt = 0,
    settleMs = NODE_BATCH_SETTLE_MS,
    awaitingRejoin?: ReadonlySet<string>,
  ): boolean {
    let pending = false
    for (const [key, batch] of this.batches) {
      if (batch.emptySince === null) continue
      if (this.held?.batches.has(batch)) {
        pending = true
        continue
      }
      // Hover/selection can last longer than the quiet window. The interaction
      // schedules its own wake when it ends, and can restore this buffer then.
      if (
        awaitingRejoin?.size &&
        Array.from(batch.slices).some((slice) => awaitingRejoin.has(slice.entry.nodeId))
      ) {
        if (!retainedLevels.has(batch.levelId)) pending = true
        continue
      }
      if (
        now - batch.emptySince >= settleMs &&
        now >= earliestDisposalAt &&
        !retainedLevels.has(batch.levelId)
      )
        this.disposeBatch(key, batch)
      else if (!retainedLevels.has(batch.levelId)) pending = true
    }
    return pending
  }

  pruneDetached() {
    const orphaned = new Set<string>()
    for (const [key, batch] of this.batches) {
      if (batch.mesh.parent && batch.mesh.parent === this.getLevelRoot(batch.levelId)) continue
      for (const slice of batch.slices) if (slice.joined) orphaned.add(slice.entry.nodeId)
      this.disposeBatch(key, batch)
    }
    return orphaned
  }

  someNode(predicate: (id: string) => boolean) {
    for (const id of this.members) if (predicate(id)) return true
    return false
  }
  has(nodeId: string) {
    return this.members.has(nodeId)
  }
  nodeIds(): ReadonlySet<string> {
    return this.members
  }
  disposeLevel(levelId: string) {
    for (const [key, batch] of this.batches)
      if (batch.levelId === levelId) this.disposeBatch(key, batch)
  }
  disposeAll() {
    for (const [key, batch] of this.batches) this.disposeBatch(key, batch)
  }
  stats() {
    let merged = 0
    for (const { mesh } of this.batches.values()) if (mesh.visible) merged++
    return {
      merged,
      batches: this.batches.size,
      instances: this.instances,
      nodes: this.members.size,
      ...this.counters,
    }
  }

  private disposeBatch(key: string, batch: Batch) {
    if (this.held?.batches.has(batch)) this.held.broken = true
    for (const slice of batch.slices) {
      if (slice.joined) this.release(slice.entry.nodeId)
      this.removeSlice(slice)
    }
    this.dirty.delete(batch)
    this.deferredCompactions.delete(batch)
    this.lamps.delete(batch)
    batch.unwatchIsolation?.()
    batch.mesh.removeFromParent()
    if (batch.mesh instanceof InstancedMesh) batch.mesh.dispose()
    else batch.mesh.geometry.dispose()
    this.batches.delete(key)
  }
}
