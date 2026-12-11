import {
  geometryShapeHash,
  recordPerfBatchMerge,
  recordPerfBatchRebuild,
  recordPerfBatchRelease,
} from '@pascal-app/viewer'
import { Box3, BufferAttribute, BufferGeometry, Matrix4, Mesh, type Object3D, Sphere } from 'three'
import { bakeAttribute } from './static-meshes'
import {
  type BatchCandidate,
  type BatchEntry,
  type GetLevelRoot,
  NODE_BATCH_SETTLE_MS,
  type NodeBatchStoreApi,
} from './types'

export function batchDrawCounts(object: Object3D) {
  const segments: number = object.userData.visibleSlices ?? 0
  const merged = Number(segments > 0 && object.visible)
  return { segments, merged, mergedDrawCount: merged }
}

// Per material/level bucket, including old and replacement CPU buffers during a rebuild.
const MAX_BATCH_BYTES = 64 * 1024 * 1024

type Batch = {
  key: string
  mesh: Mesh & { instanceCount: number }
  levelId: string
  slices: Set<Slice>
  vertexEnd: number
  indexEnd: number
  deadBytes: number
  emptySince: number | null
}
type Slice = {
  batch: Batch
  entry: BatchEntry
  matrix: Matrix4
  stamp: string
  vertexStart: number
  vertices: number
  vertexCapacity: number
  indexCapacity: number
  indexStart: number
  indices: Uint32Array
  bounds: Box3
  joined: boolean
  visible: boolean
}

const attributeIds = new WeakMap<object, number>()
let nextId = 0
function attributeStamp(attribute: ReturnType<BufferGeometry['getAttribute']>) {
  let id = attributeIds.get(attribute)
  if (id === undefined) {
    id = ++nextId
    attributeIds.set(attribute, id)
  }
  const version = 'data' in attribute ? attribute.data.version : attribute.version
  return [id, version, attribute.count, attribute.normalized]
}

function geometryStamp(geometry: BufferGeometry) {
  return JSON.stringify([
    geometry.uuid,
    geometry.drawRange.start,
    geometry.drawRange.count,
    geometry.index && attributeStamp(geometry.index),
    Object.entries(geometry.attributes).map(([name, attribute]) => [
      name,
      ...attributeStamp(attribute),
    ]),
  ])
}

// Level-space transforms can pick up round-off when parent and level world
// matrices cancel. Keep comparing to the matrix actually baked into the slice.
function sameMatrix(a: Matrix4, b: Matrix4) {
  return a.elements.every((value, i) => Math.abs(value - b.elements[i]!) <= 1e-10)
}

function indexCount(geometry: BufferGeometry) {
  const available = geometry.index?.count ?? geometry.getAttribute('position').count
  return (
    3 *
    Math.floor(
      Math.max(0, Math.min(available - geometry.drawRange.start, geometry.drawRange.count)) / 3,
    )
  )
}

function writeIndices(slice: Slice) {
  const index = slice.batch.mesh.geometry.index!
  const { indices, indexStart } = slice
  if (slice.visible) index.array.set(indices, indexStart)
  else index.array.fill(0, indexStart, indexStart + indices.length)
  index.addUpdateRange(indexStart, indices.length)
  index.needsUpdate = true
}

function show(slice: Slice, visible: boolean) {
  if (slice.visible === visible) return
  slice.visible = visible
  const { mesh } = slice.batch
  mesh.userData.visibleSlices += visible ? 1 : -1
  mesh.visible = mesh.userData.visibleSlices > 0
  mesh.userData.batchVersion++
  writeIndices(slice)
}

function bake(slice: Slice, destination: BufferGeometry) {
  const { geometry, matrixInLevel } = slice.entry
  let bytes = slice.indices.byteLength
  for (const [name, source] of Object.entries(geometry.attributes)) {
    const target = destination.getAttribute(name) as BufferAttribute
    const start = slice.vertexStart * source.itemSize
    const view = (target.array as Float32Array).subarray(
      start,
      start + source.count * source.itemSize,
    )
    const attribute = bakeAttribute(name, source, view, matrixInLevel)
    if (name === 'position') slice.bounds.setFromBufferAttribute(attribute)
    bytes += view.byteLength
  }
  const mirrored = matrixInLevel.determinant() < 0
  for (let i = 0; i < slice.indices.length; i++) {
    const src = geometry.drawRange.start + i
    slice.indices[i] = slice.vertexStart + (geometry.index?.getX(src) ?? src)
  }
  if (mirrored) {
    for (let i = 0; i < slice.indices.length; i += 3) {
      const second = slice.indices[i + 1]!
      slice.indices[i + 1] = slice.indices[i + 2]!
      slice.indices[i + 2] = second
    }
  }
  slice.matrix.copy(matrixInLevel)
  if (slice.visible) destination.index!.array.set(slice.indices, slice.indexStart)
  return bytes
}

function updateBounds(batch: Batch) {
  const geometry = batch.mesh.geometry
  geometry.boundingBox ??= new Box3()
  geometry.boundingSphere ??= new Sphere()
  const box = geometry.boundingBox
  box.makeEmpty()
  for (const slice of batch.slices) if (slice.visible) box.union(slice.bounds)
  box.getBoundingSphere(geometry.boundingSphere)
}

function createBatch(entry: BatchEntry, key: string): Batch {
  const mesh = Object.assign(new Mesh(new BufferGeometry(), entry.material), { instanceCount: 0 })
  mesh.name = 'item-batch'
  mesh.userData = {
    nodeBatch: true,
    glbBatch: true,
    pascalExport: 'strip',
    shadowBoundsSource: false,
    batchVersion: 0,
    visibleSlices: 0,
    ...(entry.subId === undefined ? {} : { nodeIds: [], subIds: [] }),
  }
  mesh.castShadow = entry.castShadow
  mesh.receiveShadow = entry.receiveShadow
  mesh.matrixAutoUpdate = false
  mesh.visible = false
  mesh.raycast = () => {}
  return {
    key,
    mesh,
    levelId: entry.levelId,
    slices: new Set(),
    vertexEnd: 1,
    indexEnd: 0,
    deadBytes: 0,
    emptySince: null,
  }
}

type Slot = {
  entry: BatchEntry
  previous?: Slice
  stamp: string
  vertices: number
  count: number
  modified: boolean
}

function dimensions(batch: Batch) {
  let liveVertices = 0
  let liveIndices = 0
  let liveSlices = 0
  let idleIndices = 0
  let idleVertices = 0
  for (const slice of batch.slices) {
    if (slice.joined) {
      liveVertices += slice.vertices
      liveIndices += slice.indices.length
      liveSlices++
    } else {
      idleVertices += slice.vertices
      idleIndices += slice.indices.length
    }
  }
  const geometry = batch.mesh.geometry
  // The merged buffers also contain holes from forgotten reservations. Each
  // retained slice additionally owns a cached index array for visibility.
  const resident = Object.values(geometry.attributes).reduce(
    (n, a) => n + a.array.byteLength,
    (geometry.index?.array.byteLength ?? 0) + 4 * (liveIndices + idleIndices),
  )
  return {
    liveVertices,
    liveIndices,
    liveSlices,
    idleVertices,
    idleIndices,
    idleSlices: batch.slices.size - liveSlices,
    resident,
  }
}

function vertexBytes(source: BufferGeometry) {
  return Object.values(source.attributes).reduce((n, a) => n + 4 * a.itemSize, 0)
}

function allocateAttributes(source: BufferGeometry, vertices: number) {
  const geometry = new BufferGeometry()
  for (const [name, attribute] of Object.entries(source.attributes)) {
    const data = new Float32Array(vertices * attribute.itemSize)
    if (name === 'normal') data[1] = 1
    if (name === 'tangent') {
      data[0] = 1
      data[3] = 1
    }
    geometry.setAttribute(name, new BufferAttribute(data, attribute.itemSize))
  }
  return geometry
}

function stageSlice(
  batch: Batch,
  slot: Slot,
  vertexStart: number,
  indexStart: number,
  visible: boolean,
): Slice {
  return {
    batch,
    entry: slot.entry,
    stamp: slot.stamp,
    vertices: slot.vertices,
    vertexCapacity: slot.vertices,
    indexCapacity: slot.count,
    indices: new Uint32Array(slot.count),
    vertexStart,
    indexStart,
    visible,
    joined: true,
    bounds: new Box3(),
    matrix: new Matrix4(),
  }
}

function warnSpill(
  batch: Batch,
  slots: Slot[],
  requestedBytes: number,
  reason: string,
  limit: number,
) {
  const contributions = new Map<string, number>()
  const stride = vertexBytes(slots[0]?.entry.geometry ?? batch.mesh.geometry)
  function count(id: string, vertices: number, indices: number) {
    contributions.set(id, (contributions.get(id) ?? 0) + vertices * stride + indices * 8)
  }
  for (const s of batch.slices) if (s.joined) count(s.entry.nodeId, s.vertices, s.indices.length)
  for (const s of slots) count(s.entry.nodeId, s.vertices, s.count)
  console.warn('[node-batch] buffer spill', {
    reason,
    key: batch.key,
    level: batch.levelId,
    material: (batch.mesh.material as BatchEntry['material']).uuid,
    ...dimensions(batch),
    requestedBytes,
    limit,
    topNodeIds: [...contributions]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([id]) => id),
  })
}

export class NodeBatchStore implements NodeBatchStoreApi {
  private readonly batches = new Map<string, Batch>()
  private readonly slicesByNode = new Map<string, Set<Slice>>()
  // Partially admitted nodes keep drawing these sources individually. An
  // unrelated dirty mark must not release all their already-packed siblings.
  private readonly skipped = new Map<string, Map<number, { entry: BatchEntry; stamp: string }>>()
  private readonly members = new Set<string>()
  private readonly dirty = new Set<Batch>()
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
          entry.material.uuid,
          entry.subId !== undefined,
          entry.castShadow,
          entry.receiveShadow,
          attributes.map(([name, a]) => [name, a.itemSize]).sort(),
        ])
        const wave = waves.get(key)
        if (wave) wave.push(entry)
        else waves.set(key, [entry])
      }
    // Every material of a grouped source must join before that source can be hidden.
    // Prune to a fixed point: removing one source can make another bucket too small.
    const joined: BatchEntry[] = []
    // Stage all material buckets before hiding any grouped source. After a
    // spill, replan without its meshes (including their other materials).
    const failed = new Set<string>()
    const staged = new Map<string, () => void>()
    while (waves.size) {
      for (const [key, items] of waves) {
        const entries = items.filter((e) => !rejected.has(e.mesh))
        if (entries.length !== items.length) staged.delete(key)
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
        const batch = existing ?? createBatch(first, key)
        let slots = this.planSlots(batch, entries)
        if (!slots.length) continue
        let plan = this.admit(batch, slots)
        // The old buffers can dominate the peak even when the final live
        // geometry fits. Compact separately, then match reservations again.
        if (plan.overflow.length && this.compact(batch)) {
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
        try {
          const commit = plan.rebuild
            ? this.stageRebuild(batch, slots)
            : this.stageReuse(batch, slots)
          staged.set(key, () => {
            commit()
            batch.emptySince = null
            for (const { entry, modified, previous } of slots) {
              if (modified && previous) this.counters.geometryReplacements++
              this.members.add(entry.nodeId)
              joined.push(entry)
            }
            batch.mesh.instanceCount += slots.length
            this.instances += slots.length
            this.counters.joins += slots.length
            this.dirty.add(batch)
            if (!existing) {
              this.batches.set(key, batch)
              root.add(batch.mesh)
            }
          })
        } catch (error) {
          if (!(error instanceof RangeError)) throw error
          warnSpill(batch, slots, plan.peak, 'allocation', this.maxBatchBytes)
          for (const slot of slots) {
            rejected.add(slot.entry.mesh)
            failed.add(slot.entry.nodeId)
          }
        }
      }
      if ([...waves.values()].some((items) => items.some((e) => rejected.has(e.mesh)))) continue
      for (const commit of staged.values()) commit()
      break
    }
    for (const { nodeId, entries } of candidates) {
      if (!failed.has(nodeId)) this.forgetReleased(nodeId)
      if (!rejected.size || !this.members.has(nodeId)) continue
      const skipped = new Map<number, { entry: BatchEntry; stamp: string }>()
      entries.forEach((entry, i) => {
        if (rejected.has(entry.mesh))
          skipped.set(i, { entry, stamp: geometryStamp(entry.geometry) })
      })
      if (skipped.size) this.skipped.set(nodeId, skipped)
    }
    this.flushReleases()
    if (joined.length) recordPerfBatchMerge(joined.length)
    return joined
  }

  syncUnchangedNode(
    nodeId: string,
    candidate: BatchCandidate,
  ): 'same' | 'mesh-refs-changed' | 'changed' {
    const slices = [...(this.slicesByNode.get(nodeId) ?? [])].filter((slice) => slice.joined)
    const skipped = this.skipped.get(nodeId)
    if (slices.length + (skipped?.size ?? 0) !== candidate.entries.length) return 'changed'
    const matched = new Map<Slice, BatchEntry>()
    for (const [i, entry] of candidate.entries.entries()) {
      const rejected = skipped?.get(i)
      if (rejected) {
        const old = rejected.entry
        if (
          old.mesh !== entry.mesh ||
          old.material !== entry.material ||
          old.levelId !== entry.levelId ||
          old.castShadow !== entry.castShadow ||
          old.receiveShadow !== entry.receiveShadow ||
          old.partIndex !== entry.partIndex ||
          old.subId !== entry.subId ||
          rejected.stamp !== geometryStamp(entry.geometry)
        )
          return 'changed'
        continue
      }
      const slice = slices.find(
        (s) =>
          !matched.has(s) &&
          s.entry.levelId === entry.levelId &&
          s.entry.subId === entry.subId &&
          s.entry.partIndex === entry.partIndex &&
          s.entry.material === entry.material &&
          s.entry.castShadow === entry.castShadow &&
          s.entry.receiveShadow === entry.receiveShadow &&
          sameMatrix(s.matrix, entry.matrixInLevel) &&
          (s.stamp === geometryStamp(entry.geometry) ||
            (s.entry.geometry !== entry.geometry &&
              s.stamp === geometryStamp(s.entry.geometry) &&
              geometryShapeHash(s.entry.geometry) === geometryShapeHash(entry.geometry))),
      )
      if (!slice) return 'changed'
      matched.set(slice, entry)
    }
    // A remount of a partial node needs a full rejoin to transfer only
    // admitted mesh holds. The fast remount path transfers the whole node.
    if (skipped && [...matched].some(([slice, entry]) => slice.entry.mesh !== entry.mesh))
      return 'changed'
    let replaced = false
    for (const [slice, entry] of matched) {
      replaced ||= slice.entry.mesh !== entry.mesh
      slice.stamp = geometryStamp(entry.geometry)
      slice.entry = entry
    }
    return replaced ? 'mesh-refs-changed' : 'same'
  }

  private removeSlice(slice: Slice) {
    slice.batch.slices.delete(slice)
    const slices = this.slicesByNode.get(slice.entry.nodeId)!
    slices.delete(slice)
    if (!slices.size) this.slicesByNode.delete(slice.entry.nodeId)
  }

  forgetReleased(nodeId: string) {
    for (const slice of this.slicesByNode.get(nodeId) ?? []) {
      if (slice.joined) continue
      slice.batch.deadBytes +=
        slice.vertexCapacity * vertexBytes(slice.batch.mesh.geometry) + slice.indexCapacity * 4
      this.dirty.add(slice.batch)
      this.removeSlice(slice)
    }
  }

  private planSlots(batch: Batch, entries: BatchEntry[]) {
    const slots: Slot[] = []
    const planned = new Map<string, BatchEntry[]>()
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
        !sameMatrix(previous.matrix, entry.matrixInLevel) ||
        (stamp !== previous.stamp &&
          (entry.geometry === previous.entry.geometry ||
            geometryShapeHash(entry.geometry) !== geometryShapeHash(previous.entry.geometry)))
      slots.push({ entry, previous, stamp, vertices, count, modified })
    }
    // A remount can replace a mesh object while its old slot is still hidden.
    // Reserve all exact matches first so an earlier remount cannot take a
    // sibling's slot. Re-bake the new source even when its dimensions match.
    const claimed = new Set(slots.map((slot) => slot.previous))
    for (const slot of slots) {
      if (slot.previous || slot.entry.allocationKey !== undefined) continue
      const reservations = this.slicesByNode.get(slot.entry.nodeId)
      if (!reservations) continue
      for (const slice of reservations) {
        if (
          slice.batch === batch &&
          !slice.joined &&
          !claimed.has(slice) &&
          slice.entry.allocationKey === undefined &&
          slice.entry.partIndex === slot.entry.partIndex &&
          slice.entry.subId === slot.entry.subId &&
          slice.vertices === slot.vertices &&
          slice.indices.length === slot.count
        ) {
          slot.previous = slice
          claimed.add(slice)
          break
        }
      }
    }
    return slots
  }

  private admit(batch: Batch, slots: Slot[]) {
    // An unchanged reservation already owns all of its buffers.
    if (slots.every((slot) => !slot.modified)) return { rebuild: false, peak: 0, overflow: [] }
    const { liveVertices, liveIndices, resident } = dimensions(batch)
    const stride = vertexBytes(slots[0]!.entry.geometry) + (batch.mesh.userData.nodeIds ? 4 : 0)
    // A growing batch can append to a previously reserved tail. Stage only
    // the changed slices; live GPU attributes and their offsets stay intact.
    const geometry = batch.mesh.geometry
    if (geometry.index) {
      let vertexEnd = batch.vertexEnd
      let indexEnd = batch.indexEnd
      let peak = resident
      const fits = slots.every((s) => {
        if (s.modified) peak += s.vertices * stride + s.count * 4
        if (s.previous)
          return s.previous.vertexCapacity >= s.vertices && s.previous.indexCapacity >= s.count
        vertexEnd += s.vertices
        indexEnd += s.count
        return (
          vertexEnd <= geometry.getAttribute('position').count && indexEnd <= geometry.index!.count
        )
      })
      if (fits && peak <= this.maxBatchBytes) return { rebuild: false, peak, overflow: [] }
    }
    // Only live slices and accepted reservations enter a replacement. Count
    // both the merged index and per-slice cached indices at four bytes each.
    let replacement = (1 + liveVertices) * stride + liveIndices * 8
    let scratch = 0
    let rebuild = false
    let peak = resident
    const overflow: BatchEntry[] = []
    for (const slot of slots) {
      const size = slot.vertices * stride + slot.count * 8
      const growth: boolean =
        rebuild ||
        slot.previous?.vertices !== slot.vertices ||
        slot.previous.indices.length !== slot.count
      const editBytes = slot.modified ? slot.vertices * stride + slot.count * 4 : 0
      const requested = resident + (growth ? replacement + size : scratch + editBytes)
      peak = Math.max(peak, requested)
      if (requested > this.maxBatchBytes) {
        overflow.push(slot.entry)
        continue
      }
      rebuild = growth
      replacement += size
      scratch += editBytes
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
  }

  private stageReuse(batch: Batch, slots: Slot[]) {
    const updates = slots.map((slot) => {
      const visible = this.visibility?.(slot.entry.nodeId) ?? true
      if (!slot.modified) return { slot, visible }
      // A fitting edit keeps its GPU allocation. Bake into scratch first,
      // so a later material failure can still discard the entire source.
      const scratch = allocateAttributes(slot.entry.geometry, slot.vertices)
      const baked = stageSlice(batch, slot, 0, 0, false)
      const bytes = bake(baked, scratch)
      return { slot, visible, scratch, baked, bytes }
    })
    return () => {
      for (const { slot, visible, scratch, baked, bytes } of updates) {
        const slice = slot.previous ?? baked!
        if (!slot.previous) {
          slice.vertexStart = batch.vertexEnd
          slice.indexStart = batch.indexEnd
          batch.vertexEnd += slot.vertices
          batch.indexEnd += slot.count
          batch.mesh.geometry.setDrawRange(0, batch.indexEnd)
          this.addSlice(slice)
          const ids = batch.mesh.userData.nodeIds as string[] | undefined
          if (ids) {
            const entity = batch.mesh.geometry.getAttribute('pascalEntity') as BufferAttribute
            entity.array.fill(ids.length, slice.vertexStart, batch.vertexEnd)
            entity.addUpdateRange(slice.vertexStart, slot.vertices)
            entity.needsUpdate = true
          }
        }
        if (scratch && baked) {
          for (const [name, attr] of Object.entries(scratch.attributes)) {
            const target = batch.mesh.geometry.getAttribute(name) as BufferAttribute
            const start = slice.vertexStart * attr.itemSize
            target.array.set(attr.array, start)
            target.addUpdateRange(start, attr.array.length)
            target.needsUpdate = true
          }
          // Release cleared the old draw. Keep the reservation for subsequent
          // regrowth; the unreached suffix remains degenerate after a shrink.
          slice.vertices = slot.vertices
          slice.indices = baked.indices
          for (let i = 0; i < slice.indices.length; i++) slice.indices[i]! += slice.vertexStart
          slice.bounds.copy(baked.bounds)
          slice.matrix.copy(baked.matrix)
          this.counters.geometryBytesCopied += bytes!
        }
        slice.entry = slot.entry
        slice.stamp = slot.stamp
        slice.joined = true
        if (batch.mesh.userData.nodeIds) {
          const index = batch.mesh.geometry.getAttribute('pascalEntity').getX(slice.vertexStart)
          batch.mesh.userData.nodeIds[index] = slot.entry.nodeId
          batch.mesh.userData.subIds[index] = slot.entry.subId
        }
        show(slice, visible)
      }
    }
  }

  private stageRebuild(batch: Batch, slots: Slot[]) {
    const previous = batch.mesh.geometry
    const base = [...batch.slices].filter((s) => s.joined)
    const source = slots[0]?.entry.geometry ?? previous
    const { liveVertices, liveIndices, resident, idleSlices } = dimensions(batch)
    const addressed = batch.mesh.userData.nodeIds !== undefined
    const vertices = slots.reduce((n, s) => n + s.vertices, 1 + liveVertices)
    const indices = slots.reduce((n, s) => n + s.count, liveIndices)
    const stride = vertexBytes(source) + (addressed && !source.hasAttribute('pascalEntity') ? 4 : 0)
    // Keep cold buckets and compactions tight. After the first growth reserve
    // up to another live set, within the old + new + cached-indices budget.
    const growing =
      previous.index &&
      liveVertices &&
      !idleSlices &&
      !batch.deadBytes &&
      slots.some((s) => !s.previous)
    const payload = (vertices - 1) * stride + indices * 4
    const freeBytes = this.maxBatchBytes - resident - vertices * stride - indices * 8
    const extra = growing && freeBytes >= payload ? 1 : 0
    const geometry = allocateAttributes(source, vertices + Math.floor((vertices - 1) * extra))
    if (addressed && !geometry.hasAttribute('pascalEntity')) {
      geometry.setAttribute(
        'pascalEntity',
        new BufferAttribute(new Float32Array(geometry.getAttribute('position').count), 1),
      )
    }
    geometry.setIndex(
      new BufferAttribute(new Uint32Array(indices + Math.floor(indices * extra)), 1),
    )
    geometry.setDrawRange(0, indices)
    let vertexStart = 1
    let indexStart = 0
    let bytes = 0
    const packed: Slice[] = []
    const pack = (slot: Slot, visible: boolean) => {
      const slice = stageSlice(batch, slot, vertexStart, indexStart, visible)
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
        if (visible) geometry.index!.array.set(slice.indices, indexStart)
        slice.bounds.copy(old.bounds)
        slice.matrix.copy(old.matrix)
      }
      if (addressed) {
        geometry
          .getAttribute('pascalEntity')
          .array.fill(packed.length, vertexStart, vertexStart + slice.vertices)
      }
      packed.push(slice)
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
      )
    for (const slot of slots) pack(slot, this.visibility?.(slot.entry.nodeId) ?? true)
    return () => {
      for (const slice of batch.slices) this.removeSlice(slice)
      for (const slice of packed) this.addSlice(slice)
      batch.mesh.geometry = geometry
      if (addressed) {
        batch.mesh.userData.nodeIds = packed.map((slice) => slice.entry.nodeId)
        batch.mesh.userData.subIds = packed.map((slice) => slice.entry.subId)
      }
      batch.mesh.userData.visibleSlices = packed.reduce((n, s) => n + Number(s.visible), 0)
      batch.mesh.visible = batch.mesh.userData.visibleSlices > 0
      batch.mesh.userData.batchVersion++
      batch.vertexEnd = vertexStart
      batch.indexEnd = indexStart
      batch.deadBytes = 0
      this.counters.geometryBytesCopied += bytes
      if (previous.index) this.counters.overflowRebuilds++
      recordPerfBatchRebuild()
      previous.dispose()
    }
  }

  setVisibility(visible: ((nodeId: string) => boolean) | null) {
    if (!visible && !this.visibility) return
    this.visibility = visible
    const changed = new Set<Batch>()
    for (const id of this.members) {
      const shown = visible?.(id) ?? true
      for (const slice of this.slicesByNode.get(id)!) {
        if (!slice.joined || shown === slice.visible) continue
        show(slice, shown)
        changed.add(slice.batch)
      }
    }
    for (const batch of changed) updateBounds(batch)
  }

  release(nodeId: string) {
    if (!this.members.delete(nodeId)) return false
    this.skipped.delete(nodeId)
    for (const slice of this.slicesByNode.get(nodeId)!) {
      if (!slice.joined) continue
      if (slice.visible) show(slice, false)
      else slice.batch.mesh.userData.batchVersion++
      slice.joined = false
      const { mesh } = slice.batch
      if (mesh.userData.nodeIds) {
        const index = mesh.geometry.getAttribute('pascalEntity').getX(slice.vertexStart)
        delete mesh.userData.nodeIds[index]
        delete mesh.userData.subIds[index]
      }
      slice.batch.mesh.instanceCount--
      this.instances--
      this.dirty.add(slice.batch)
    }
    this.counters.releases++
    recordPerfBatchRelease()
    return true
  }

  private compact(batch: Batch) {
    const { resident, liveVertices, liveIndices, idleSlices } = dimensions(batch)
    if (
      !idleSlices &&
      !batch.deadBytes &&
      !Array.from(batch.slices).some(
        (s) => s.vertices < s.vertexCapacity || s.indices.length < s.indexCapacity,
      )
    )
      return false
    const peak = resident + (1 + liveVertices) * vertexBytes(batch.mesh.geometry) + 8 * liveIndices
    if (peak > this.maxBatchBytes) return false
    let commit: () => void
    try {
      commit = this.stageRebuild(batch, [])
    } catch (error) {
      if (!(error instanceof RangeError)) throw error
      warnSpill(batch, [], peak, 'allocation', this.maxBatchBytes)
      return false
    }
    commit()
    this.dirty.add(batch)
    return true
  }

  flushReleases(now = performance.now()) {
    for (const batch of this.dirty) {
      if (!batch.mesh.instanceCount) batch.emptySince ??= now
      else if (
        batch.deadBytes > 0 &&
        batch.deadBytes >
          0.4 *
            ((batch.mesh.geometry.getAttribute('position').count - 1) *
              vertexBytes(batch.mesh.geometry) +
              batch.mesh.geometry.index!.array.byteLength)
      ) {
        this.compact(batch)
      }
      updateBounds(batch)
    }
    this.dirty.clear()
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
    for (const slice of batch.slices) {
      if (slice.joined) this.release(slice.entry.nodeId)
      this.removeSlice(slice)
    }
    this.dirty.delete(batch)
    batch.mesh.removeFromParent()
    batch.mesh.geometry.dispose()
    this.batches.delete(key)
  }
}
