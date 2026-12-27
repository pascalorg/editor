import {
  geometryShapeHash,
  isIsolatedOut,
  recordPerfBatchMerge,
  recordPerfBatchRebuild,
  recordPerfBatchRelease,
  registerIsolationBatch,
  sortBatchByGeometryThenDepth,
} from '@pascal-app/viewer'
import { BatchedMesh, type BufferGeometry, type Material, type Matrix4, type Object3D } from 'three'
import { guardBatchUpload } from './batch-upload'
import {
  type BatchCandidate,
  type BatchEntry,
  type GetLevelRoot,
  NODE_BATCH_SETTLE_MS,
  type NodeBatchStats,
  type NodeBatchStoreApi,
} from './types'

function skipRaycast() {}

function matricesEqual(a: Matrix4, b: Matrix4, epsilon = 1e-5): boolean {
  const ae = a.elements
  const be = b.elements
  for (let i = 0; i < 16; i++) {
    if (Math.abs(ae[i]! - be[i]!) > epsilon) return false
  }
  return true
}

type PackedGeometry = {
  id: number
  allocation: string
  pinned: boolean
  hash: string
  vertices: number
  indices: number
  reservedVertices: number
  reservedIndices: number
  refCount: number
}
type InstanceRecord = {
  entry: BatchEntry
  instanceId: number
  batchKey: string
  shapeHash: string
  packed: PackedGeometry
}
type BatchRecord = {
  unregister: () => void
  levelId: string
  batched: BatchedMesh
  geometryIds: Map<string, PackedGeometry>
  instances: InstanceRecord[]
  capacity: { instances: number; vertices: number; indices: number }
  used: { vertices: number; indices: number }
  highWater: { vertices: number; indices: number }
  emptySince: number | null
}

function attributeSignature(geometry: BufferGeometry): string {
  return `${Object.entries(geometry.attributes)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(
      ([name, attribute]) =>
        `${name}:${attribute.itemSize}:${attribute.normalized}:${attribute.array.constructor.name}`,
    )
    .join(',')}|${geometry.index ? 'i' : 'n'}`
}
const batchKey = (entry: BatchEntry) =>
  `${entry.levelId}|${entry.material.uuid}|${attributeSignature(entry.geometry)}|${entry.castShadow}|${entry.receiveShadow}`
const geometryKey = (entry: BatchEntry, shapeHash: string) =>
  entry.allocationKey ?? `shape:${shapeHash}`
const vertexCount = (geometry: BufferGeometry) => geometry.attributes.position?.count ?? 0
const indexCount = (geometry: BufferGeometry) => geometry.index?.count ?? vertexCount(geometry)
function reservation(entry: BatchEntry) {
  const reserve = (count: number) =>
    entry.allocationKey ? Math.max(count + 12, Math.ceil(count * 1.25)) : count
  return {
    vertices: reserve(vertexCount(entry.geometry)),
    indices: reserve(indexCount(entry.geometry)),
  }
}
function fitsSlot(packed: PackedGeometry, geometry: BufferGeometry): boolean {
  return (
    vertexCount(geometry) <= packed.reservedVertices &&
    indexCount(geometry) <= packed.reservedIndices
  )
}
function matches(packed: PackedGeometry, geometry: BufferGeometry, shapeHash: string): boolean {
  return (
    packed.hash === shapeHash &&
    packed.vertices === vertexCount(geometry) &&
    packed.indices === indexCount(geometry)
  )
}

/** Whether a dead unpinned slot can be reused in-place without wasting excess buffer space. */
function canReuseDeadSlot(packed: PackedGeometry, geometry: BufferGeometry): boolean {
  if (packed.pinned || packed.refCount > 0) return false
  const verts = vertexCount(geometry)
  const indices = indexCount(geometry)
  if (verts > packed.reservedVertices || indices > packed.reservedIndices) return false
  return (
    packed.reservedVertices <= Math.max(verts + 24, verts * 2) &&
    packed.reservedIndices <= Math.max(indices + 36, indices * 2)
  )
}

export class NodeBatchStore implements NodeBatchStoreApi {
  private readonly batches = new Map<string, BatchRecord>()
  private readonly keysByNode = new Map<string, Set<string>>()
  private readonly instancesByNode = new Map<
    string,
    Array<{ record: BatchRecord; instance: InstanceRecord }>
  >()
  private readonly pending = new Map<BatchRecord, Set<number>>()
  private visibility: ((nodeId: string) => boolean) | null = null
  private instanceCount = 0
  private readonly counters = {
    releases: 0,
    joins: 0,
    geometryReplacements: 0,
    overflowRebuilds: 0,
    geometryBytesCopied: 0,
  }

  constructor(private readonly getLevelRoot: GetLevelRoot) {}

  join(candidates: BatchCandidate[], minEntriesForNewBatch: number): BatchEntry[] {
    this.flushReleases()
    const joined: BatchEntry[] = []
    const byBatch = new Map<string, Array<{ entry: BatchEntry; shapeHash: string }>>()
    for (const candidate of candidates) {
      for (const entry of candidate.entries) {
        if (vertexCount(entry.geometry) === 0) continue
        const key = batchKey(entry)
        const item = { entry, shapeHash: geometryShapeHash(entry.geometry) }
        const bucket = byBatch.get(key)
        if (bucket) bucket.push(item)
        else byBatch.set(key, [item])
      }
    }
    // Every material of a grouped source must join before that source can be hidden.
    // Prune to a fixed point: removing one source can make another bucket too small.
    let changed = true
    while (changed) {
      changed = false
      const rejected = new Set<BatchEntry['mesh']>()
      for (const [key, items] of byBatch) {
        if (
          (!this.batches.has(key) && items.length < minEntriesForNewBatch) ||
          !this.getLevelRoot(items[0]!.entry.levelId)
        )
          for (const { entry } of items) rejected.add(entry.mesh)
      }
      for (const [key, items] of byBatch) {
        const kept = items.filter(({ entry }) => !rejected.has(entry.mesh))
        if (kept.length === items.length) continue
        changed = true
        if (kept.length) byBatch.set(key, kept)
        else byBatch.delete(key)
      }
    }
    for (const [key, items] of byBatch) {
      let record = this.batches.get(key)
      if (!record && items.length < minEntriesForNewBatch) continue
      const root = this.getLevelRoot(items[0]!.entry.levelId)
      if (!root) continue
      const incomingKeys = new Set(
        items.map(({ entry, shapeHash }) => geometryKey(entry, shapeHash)),
      )
      let needed = this.requiredSpace(items, record, incomingKeys)
      if (!record) {
        record = this.createBatch(
          items[0]!.entry.levelId,
          items[0]!.entry.material,
          items[0]!.entry,
          root,
          items.length,
          needed.vertices,
          needed.indices,
        )
        this.batches.set(key, record)
      } else {
        const needsCompaction =
          !needed.overflow &&
          (record.highWater.vertices + needed.vertices > record.capacity.vertices ||
            record.highWater.indices + needed.indices > record.capacity.indices)
        const compacted = needsCompaction
          ? this.compactDeadGeometries(record, items, needed.grownDeadAllocations)
          : false
        // Compaction deletes dead slots that requiredSpace may have planned to reuse in-place.
        if (compacted) needed = this.requiredSpace(items, record, incomingKeys)
        if (
          needed.overflow ||
          record.instances.length + items.length > record.capacity.instances ||
          record.highWater.vertices + needed.vertices > record.capacity.vertices ||
          record.highWater.indices + needed.indices > record.capacity.indices
        ) {
          // Only resident geometry and this join wave survive compaction. Released
          // allocations must never contribute to the replacement container's size.
          const live = [
            ...record.instances.map(({ entry, shapeHash }) => ({ entry, shapeHash })),
            ...items,
          ]
          const size = this.requiredSpace(live)
          const survivors = record.instances
          const oldRecord = record
          this.disposeBatch(key, record)
          record = this.createBatch(
            items[0]!.entry.levelId,
            items[0]!.entry.material,
            items[0]!.entry,
            root,
            live.length,
            size.vertices,
            size.indices,
          )
          this.batches.set(key, record)
          for (const { entry } of survivors) {
            const other =
              this.instancesByNode
                .get(entry.nodeId)
                ?.filter(({ record: owner }) => owner !== oldRecord) ?? []
            this.instancesByNode.set(entry.nodeId, other)
          }
          for (const { entry, shapeHash } of survivors) {
            this.addEntry(key, record, entry, shapeHash, incomingKeys)
          }
          this.counters.overflowRebuilds++
        } else {
          if (compacted) recordPerfBatchRebuild()
          // Free dead pinned slots whose geometry grew past their old reservation
          // so addEntry allocates a fresh range in the existing BatchedMesh.
          for (const allocation of needed.grownDeadAllocations) {
            const packed = record.geometryIds.get(allocation)
            if (!packed || packed.refCount > 0) continue
            record.batched.deleteGeometry(packed.id)
            record.geometryIds.delete(allocation)
            record.used.vertices -= packed.reservedVertices
            record.used.indices -= packed.reservedIndices
          }
        }
      }
      for (const { entry, shapeHash } of items) {
        this.addEntry(key, record, entry, shapeHash, incomingKeys)
        this.instanceCount++
        this.counters.joins++
        joined.push(entry)
      }
      record.emptySince = null
    }
    if (joined.length > 0) recordPerfBatchMerge(joined.length)
    return joined
  }

  private requiredSpace(
    items: ReadonlyArray<{ entry: BatchEntry; shapeHash: string }>,
    record?: BatchRecord,
    incomingKeys?: ReadonlySet<string>,
  ) {
    let vertices = 0
    let indices = 0
    let overflow = false
    const seen = new Set<string>()
    const claimedDead = new Set<PackedGeometry>()
    const grownDeadAllocations = new Set<string>()
    for (const { entry, shapeHash } of items) {
      const key = geometryKey(entry, shapeHash)
      if (seen.has(key)) continue
      seen.add(key)
      const packed = record?.geometryIds.get(key)
      if (packed) {
        if (!fitsSlot(packed, entry.geometry)) {
          if (packed.refCount === 0) {
            // Re-allocate this dead slot's range in existing headroom instead of rebuilding the whole batch.
            grownDeadAllocations.add(key)
            const size = reservation(entry)
            vertices += size.vertices
            indices += size.indices
          } else {
            overflow = true
          }
        }
      } else {
        let reused: PackedGeometry | null = null
        if (record && !entry.allocationKey) {
          for (const [allocKey, candidate] of record.geometryIds) {
            if (incomingKeys?.has(allocKey) || claimedDead.has(candidate)) continue
            if (canReuseDeadSlot(candidate, entry.geometry)) {
              reused = candidate
              claimedDead.add(candidate)
              break
            }
          }
        }
        if (!reused) {
          const size = reservation(entry)
          vertices += size.vertices
          indices += size.indices
        }
      }
    }
    return { vertices, indices, overflow, grownDeadAllocations }
  }

  /** Reclaim dead geometry slots (zero live instances) in-place before growing a batch. */
  private compactDeadGeometries(
    record: BatchRecord,
    incoming: ReadonlyArray<{ entry: BatchEntry; shapeHash: string }>,
    grownDeadAllocations: ReadonlySet<string>,
  ): boolean {
    const active = new Set<string>()
    for (const { packed } of record.instances) active.add(packed.allocation)
    for (const { entry, shapeHash } of incoming) {
      const alloc = geometryKey(entry, shapeHash)
      if (!grownDeadAllocations.has(alloc)) active.add(alloc)
    }
    let freed = false
    for (const [allocation, packed] of record.geometryIds) {
      if (active.has(allocation)) continue
      record.batched.deleteGeometry(packed.id)
      record.geometryIds.delete(allocation)
      record.used.vertices -= packed.reservedVertices
      record.used.indices -= packed.reservedIndices
      freed = true
    }
    if (freed) {
      record.batched.optimize()
      record.highWater.vertices = record.used.vertices
      record.highWater.indices = record.used.indices
    }
    return freed
  }

  private findReusableDeadSlot(
    record: BatchRecord,
    geometry: BufferGeometry,
    incomingKeys: ReadonlySet<string>,
  ): PackedGeometry | null {
    for (const [allocKey, candidate] of record.geometryIds) {
      if (incomingKeys.has(allocKey)) continue
      if (canReuseDeadSlot(candidate, geometry)) return candidate
    }
    return null
  }

  private addEntry(
    key: string,
    record: BatchRecord,
    entry: BatchEntry,
    shapeHash: string,
    incomingKeys: ReadonlySet<string>,
  ) {
    const allocation = geometryKey(entry, shapeHash)
    let packed = record.geometryIds.get(allocation)
    if (!packed || !matches(packed, entry.geometry, shapeHash)) {
      let reusable =
        packed ??
        (!entry.allocationKey
          ? this.findReusableDeadSlot(record, entry.geometry, incomingKeys)
          : null)
      const size = reusable
        ? { vertices: reusable.reservedVertices, indices: reusable.reservedIndices }
        : reservation(entry)
      let id: number
      if (reusable) {
        if (reusable.allocation !== allocation) record.geometryIds.delete(reusable.allocation)
        id = reusable.id
        record.batched.setGeometryAt(id, entry.geometry)
        this.counters.geometryReplacements++
      } else {
        id = record.batched.addGeometry(entry.geometry, size.vertices, size.indices)
        record.used.vertices += size.vertices
        record.used.indices += size.indices
        record.highWater.vertices += size.vertices
        record.highWater.indices += size.indices
      }
      for (const attribute of Object.values(entry.geometry.attributes)) {
        this.counters.geometryBytesCopied +=
          size.vertices * attribute.itemSize * attribute.array.BYTES_PER_ELEMENT
      }
      if (entry.geometry.index)
        this.counters.geometryBytesCopied +=
          size.indices * record.batched.geometry.index!.array.BYTES_PER_ELEMENT
      if (reusable) {
        reusable.allocation = allocation
        reusable.pinned = Boolean(entry.allocationKey)
        reusable.hash = shapeHash
        reusable.vertices = vertexCount(entry.geometry)
        reusable.indices = indexCount(entry.geometry)
        packed = reusable
      } else {
        packed = {
          id,
          allocation,
          pinned: Boolean(entry.allocationKey),
          hash: shapeHash,
          vertices: vertexCount(entry.geometry),
          indices: indexCount(entry.geometry),
          reservedVertices: size.vertices,
          reservedIndices: size.indices,
          refCount: 0,
        }
      }
      record.geometryIds.set(allocation, packed)
    }
    const instanceId = record.batched.addInstance(packed.id)
    packed.refCount++
    const data = record.batched.userData
    if (entry.subId !== undefined || data.nodeIds) {
      // Old scenes allocate no address tables. Populate prior owners if an addressed
      // element joins a material bucket that already contains ordinary meshes.
      if (!data.nodeIds) {
        data.nodeIds = []
        data.subIds = []
        for (const previous of record.instances)
          data.nodeIds[previous.instanceId] = previous.entry.nodeId
      }
      data.nodeIds[instanceId] = entry.nodeId
      data.subIds[instanceId] = entry.subId
    }
    record.batched.setMatrixAt(instanceId, entry.matrixInLevel)
    record.batched.setVisibleAt(instanceId, this.shown(entry))
    const instance: InstanceRecord = {
      entry,
      instanceId,
      batchKey: key,
      shapeHash,
      packed,
    }
    record.instances.push(instance)
    let keys = this.keysByNode.get(entry.nodeId)
    if (!keys) {
      keys = new Set()
      this.keysByNode.set(entry.nodeId, keys)
    }
    keys.add(key)
    let instances = this.instancesByNode.get(entry.nodeId)
    if (!instances) {
      instances = []
      this.instancesByNode.set(entry.nodeId, instances)
    }
    instances.push({ record, instance })
  }

  syncUnchangedNode(
    nodeId: string,
    candidate: BatchCandidate,
  ): 'same' | 'mesh-refs-changed' | 'changed' {
    const stored = this.instancesByNode.get(nodeId)
    if (!stored) return 'changed'
    const entries = candidate.entries.filter((entry) => vertexCount(entry.geometry) > 0)
    if (entries.length !== stored.length) return 'changed'

    const used = new Uint8Array(stored.length)
    const matched = new Array<BatchEntry>(stored.length)
    for (const entry of entries) {
      const bKey = batchKey(entry)
      const sHash = geometryShapeHash(entry.geometry)
      let matchIndex = -1
      for (let i = 0; i < stored.length; i++) {
        if (used[i]) continue
        const current = stored[i]!.instance
        if (
          current.batchKey !== bKey ||
          current.shapeHash !== sHash ||
          current.entry.subId !== entry.subId ||
          !matricesEqual(current.entry.matrixInLevel, entry.matrixInLevel)
        ) {
          continue
        }
        if (current.entry.mesh === entry.mesh) {
          matchIndex = i
          break
        }
        if (matchIndex === -1) matchIndex = i
      }
      if (matchIndex === -1) return 'changed'
      used[matchIndex] = 1
      matched[matchIndex] = entry
    }

    let meshRefsChanged = false
    for (let i = 0; i < stored.length; i++) {
      const next = matched[i]!
      if (stored[i]!.instance.entry.mesh !== next.mesh) {
        const { instance, record } = stored[i]!
        instance.entry = next
        record.batched.setVisibleAt(instance.instanceId, this.shown(next))
        meshRefsChanged = true
      }
    }
    return meshRefsChanged ? 'mesh-refs-changed' : 'same'
  }

  private shown(entry: BatchEntry): boolean {
    return !isIsolatedOut(entry.mesh) && (this.visibility?.(entry.nodeId) ?? true)
  }

  private syncVisibility(record: BatchRecord): void {
    const pending = this.pending.get(record)
    for (const { entry, instanceId } of record.instances) {
      // Released sources already draw themselves before the next flush.
      if (!pending?.has(instanceId)) record.batched.setVisibleAt(instanceId, this.shown(entry))
    }
  }

  /** Filter packed draws without changing materials, geometry or membership. */
  setVisibility(visible: ((nodeId: string) => boolean) | null): void {
    if (visible === null && this.visibility === null) return
    this.visibility = visible
    for (const record of this.batches.values()) this.syncVisibility(record)
  }

  release(nodeId: string): boolean {
    const instances = this.instancesByNode.get(nodeId)
    if (!instances) return false
    for (const { record, instance } of instances) {
      // Interactions reveal sources synchronously; hide their packed draws now,
      // then compact bookkeeping once for all releases in the frame.
      record.batched.setVisibleAt(instance.instanceId, false)
      if (record.batched.userData.nodeIds) {
        delete record.batched.userData.nodeIds[instance.instanceId]
        delete record.batched.userData.subIds[instance.instanceId]
      }
      let doomed = this.pending.get(record)
      if (!doomed) {
        doomed = new Set()
        this.pending.set(record, doomed)
      }
      doomed.add(instance.instanceId)
      this.instanceCount--
    }
    this.instancesByNode.delete(nodeId)
    this.keysByNode.delete(nodeId)
    this.counters.releases++
    recordPerfBatchRelease()
    return true
  }

  flushReleases(now = performance.now()): void {
    for (const [record, doomed] of this.pending) {
      for (const id of doomed) {
        record.batched.deleteInstance(id)
        if (record.batched.userData.nodeIds) {
          delete record.batched.userData.nodeIds[id]
          delete record.batched.userData.subIds[id]
        }
      }
      const kept: InstanceRecord[] = []
      for (const item of record.instances) {
        if (doomed.has(item.instanceId)) {
          item.packed.refCount = Math.max(0, item.packed.refCount - 1)
        } else {
          kept.push(item)
        }
      }
      record.instances = kept
      if (record.instances.length === 0) record.emptySince = now
    }
    this.pending.clear()
  }

  pruneEmpty(
    now = performance.now(),
    retainedLevels: ReadonlySet<string> = new Set(),
    earliestDisposalAt = 0,
    settleMs = NODE_BATCH_SETTLE_MS,
  ): boolean {
    let pending = false
    for (const [key, record] of this.batches) {
      if (
        record.emptySince !== null &&
        now - record.emptySince >= settleMs &&
        now >= earliestDisposalAt &&
        !retainedLevels.has(record.levelId)
      )
        this.disposeBatch(key, record)
      else if (record.emptySince !== null && !retainedLevels.has(record.levelId)) pending = true
    }
    return pending
  }

  pruneDetached(): Set<string> {
    const orphaned = new Set<string>()
    const detached: Array<[string, BatchRecord]> = []
    for (const [key, record] of this.batches) {
      const root = this.getLevelRoot(record.levelId)
      if (root && record.batched.parent === root) continue
      for (const { entry } of record.instances) orphaned.add(entry.nodeId)
      detached.push([key, record])
    }
    for (const id of orphaned) this.release(id)
    for (const [key, record] of detached) this.disposeBatch(key, record)
    return orphaned
  }

  has(nodeId: string): boolean {
    return this.keysByNode.has(nodeId)
  }
  nodeIds(): ReadonlySet<string> {
    return new Set(this.keysByNode.keys())
  }
  disposeLevel(levelId: string): void {
    for (const [key, record] of this.batches) {
      if (record.levelId !== levelId) continue
      for (const { entry } of record.instances) this.release(entry.nodeId)
      this.flushReleases()
      this.disposeBatch(key, record)
    }
  }
  disposeAll(): void {
    for (const [key, record] of this.batches) this.disposeBatch(key, record)
    this.keysByNode.clear()
    this.instancesByNode.clear()
    this.pending.clear()
    this.instanceCount = 0
  }
  stats(): NodeBatchStats {
    return {
      batches: this.batches.size,
      instances: this.instanceCount,
      nodes: this.keysByNode.size,
      ...this.counters,
    }
  }

  private createBatch(
    levelId: string,
    material: Material,
    shadows: Pick<BatchEntry, 'castShadow' | 'receiveShadow'>,
    root: Object3D,
    instanceCount: number,
    vertices: number,
    indices: number,
  ): BatchRecord {
    // 2× headroom so steady-state joins (an item placed, an item released and
    // re-joined) never pay a rebuild; overflow re-sizes to 2× the new need.
    const batched = new BatchedMesh(
      Math.max(8, instanceCount * 2),
      Math.max(1024, vertices * 2),
      Math.max(1024, indices * 2),
      material,
    )
    batched.name = 'item-batch'
    guardBatchUpload(batched)
    // GLTFExporter would serialize the packed multi-draw buffers as one
    // garbage mesh; exports must never carry a batch. The batch system also
    // releases everything on 'thumbnail:before-capture' so the real item
    // meshes are back on the scene layer for the export clone — this marker
    // is the backstop for any capture path that skips the emit.
    batched.userData.pascalExport = 'strip'
    batched.userData.shadowBoundsSource = false
    batched.castShadow = shadows.castShadow
    batched.receiveShadow = shadows.receiveShadow
    batched.perObjectFrustumCulled = true
    batched.setCustomSort(sortBatchByGeometryThenDepth)
    // Whole-container culling would use a bounding sphere computed at first
    // cull — instances joining farther out later could vanish with the whole
    // batch. Per-instance culling above already handles visibility.
    batched.frustumCulled = false
    batched.matrixAutoUpdate = false
    batched.matrix.identity()
    batched.raycast = skipRaycast
    root.add(batched)
    recordPerfBatchRebuild()
    const record: BatchRecord = {
      unregister: registerIsolationBatch(batched, () => this.syncVisibility(record)),
      levelId,
      batched,
      geometryIds: new Map(),
      instances: [],
      emptySince: null,
      capacity: {
        instances: Math.max(8, instanceCount * 2),
        vertices: Math.max(1024, vertices * 2),
        indices: Math.max(1024, indices * 2),
      },
      used: { vertices: 0, indices: 0 },
      highWater: { vertices: 0, indices: 0 },
    }
    return record
  }

  private disposeBatch(key: string, record: BatchRecord): void {
    this.pending.delete(record)
    record.unregister()
    record.batched.removeFromParent()
    record.batched.dispose()
    this.batches.delete(key)
  }
}
