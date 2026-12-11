import {
  geometryShapeHash,
  recordPerfBatchMerge,
  recordPerfBatchRebuild,
  recordPerfBatchRelease,
} from '@pascal-app/viewer'
import {
  Box3,
  BufferAttribute,
  BufferGeometry,
  InstancedMesh,
  Matrix4,
  Mesh,
  type Object3D,
  Sphere,
} from 'three'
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
// Minimum merged copy savings required before trading a merged slice for an instanced draw.
const MIN_INSTANCED_SAVED_BYTES = 8 * 1024
// Leave 2 vertex buffer slots for `instanceMatrix` + `previousInstanceMatrix` within WebGPU's 8-buffer ReferenceAttribute limit.
const MAX_INSTANCED_ATTRIBUTES = 6
const INSTANCE_MATRIX_BYTES = 16 * 4

type BatchMesh = Mesh & { instanceCount: number }
type InstancedBatchMesh = InstancedMesh & { instanceCount: number }

type MergedBatch = {
  kind: 'merged'
  key: string
  mesh: BatchMesh
  levelId: string
  slices: Set<Slice>
  vertexEnd: number
  indexEnd: number
  deadBytes: number
  emptySince: number | null
}

type InstancedBatch = {
  kind: 'instanced'
  key: string
  mesh: InstancedBatchMesh
  geometry: BufferGeometry
  geometryStamp: string
  posStamp: string
  localBounds: Box3
  levelId: string
  slots: Set<InstancedSlot>
  table: Array<InstancedSlot | null>
  gpuVisible: Uint8Array
  freeIndices: number[]
  usedEnd: number
  visibleCount: number
  capacity: number
  emptySince: number | null
  geometryDisposed: boolean
  onGeometryDispose: () => void
}

type BatchContainer = MergedBatch | InstancedBatch

type Slice = {
  kind: 'merged'
  batch: MergedBatch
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

type InstancedSlot = {
  kind: 'instanced'
  batch: InstancedBatch
  entry: BatchEntry
  matrix: Matrix4
  stamp: string
  bounds: Box3
  slotIndex: number
  joined: boolean
  visible: boolean
}

type BatchSlot = Slice | InstancedSlot

type PromoteSpec = {
  batch: MergedBatch
  entry: BatchEntry
  slice: Slice
}

type InstancedSlotPlan = {
  entry: BatchEntry
  previous?: InstancedSlot
  stamp: string
}

const attributeIds = new WeakMap<object, number>()
let nextId = 0
function objectId(value: object) {
  let id = attributeIds.get(value)
  if (id === undefined) {
    id = ++nextId
    attributeIds.set(value, id)
  }
  return id
}

function attributeStamp(attribute: ReturnType<BufferGeometry['getAttribute']>) {
  const id = objectId(attribute)
  const backing = 'data' in attribute ? attribute.data : attribute
  const backingId = backing === attribute ? id : objectId(backing)
  const arrayId = backing.array && typeof backing.array === 'object' ? objectId(backing.array) : 0
  const offset = 'offset' in attribute ? attribute.offset : 0
  const stride = 'data' in attribute ? attribute.data.stride : attribute.itemSize
  return [
    id,
    backingId,
    arrayId,
    backing.version,
    attribute.count,
    attribute.itemSize,
    attribute.normalized,
    offset,
    stride,
  ] as const
}

function positionStamp(attribute: ReturnType<BufferGeometry['getAttribute']> | undefined) {
  return attribute ? attributeStamp(attribute).join(':') : ''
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

function copyFloat32Matrix(target: Matrix4, source: Matrix4) {
  const dst = target.elements
  const src = source.elements
  for (let i = 0; i < 16; i++) dst[i] = Math.fround(src[i]!)
  return target
}

function sameMatrixElements(array: ArrayLike<number>, offset: number, elements: readonly number[]) {
  for (let i = 0; i < 16; i++) {
    if (array[offset + i]! !== Math.fround(elements[i]!)) return false
  }
  return true
}

function fitInstancedSlotBounds(target: Box3, localBounds: Box3, matrix: Matrix4) {
  target.copy(localBounds).applyMatrix4(matrix)
  if (target.isEmpty()) return target
  const m = matrix.elements
  const lx = Math.max(Math.abs(localBounds.min.x), Math.abs(localBounds.max.x))
  const ly = Math.max(Math.abs(localBounds.min.y), Math.abs(localBounds.max.y))
  const lz = Math.max(Math.abs(localBounds.min.z), Math.abs(localBounds.max.z))
  const ex =
    (Math.abs(m[0]!) * lx + Math.abs(m[4]!) * ly + Math.abs(m[8]!) * lz + Math.abs(m[12]!)) * 5e-7
  const ey =
    (Math.abs(m[1]!) * lx + Math.abs(m[5]!) * ly + Math.abs(m[9]!) * lz + Math.abs(m[13]!)) * 5e-7
  const ez =
    (Math.abs(m[2]!) * lx + Math.abs(m[6]!) * ly + Math.abs(m[10]!) * lz + Math.abs(m[14]!)) * 5e-7
  target.min.set(target.min.x - ex, target.min.y - ey, target.min.z - ez)
  target.max.set(target.max.x + ex, target.max.y + ey, target.max.z + ez)
  return target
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

function vertexBytes(source: BufferGeometry) {
  return Object.values(source.attributes).reduce((n, a) => n + 4 * a.itemSize, 0)
}

function sourceCopyBytes(geometry: BufferGeometry) {
  return geometry.getAttribute('position')!.count * vertexBytes(geometry) + indexCount(geometry) * 8
}

function mergedKeyFor(entry: BatchEntry) {
  const attributes = Object.entries(entry.geometry.attributes)
  return JSON.stringify([
    entry.levelId,
    entry.material.uuid,
    entry.subId !== undefined,
    entry.castShadow,
    entry.receiveShadow,
    attributes.map(([name, a]) => [name, a.itemSize]).sort(),
  ])
}

function instancedKeyFor(entry: BatchEntry) {
  return JSON.stringify([
    'inst',
    entry.levelId,
    entry.material.uuid,
    entry.geometry.uuid,
    entry.castShadow,
    entry.receiveShadow,
  ])
}

function canInstanceEntry(entry: BatchEntry): boolean {
  if (entry.allocationKey !== undefined || entry.subId !== undefined) return false
  if (entry.matrixInLevel.determinant() < 0) return false
  const { geometry } = entry
  if (geometry.hasAttribute('tangent')) return false
  if (Object.keys(geometry.attributes).length > MAX_INSTANCED_ATTRIBUTES) return false
  const available = geometry.index?.count ?? geometry.getAttribute('position')!.count
  return (
    available % 3 === 0 && geometry.drawRange.start === 0 && geometry.drawRange.count >= available
  )
}

const localBoundsCache = new WeakMap<BufferGeometry, { posStamp: string; box: Box3 }>()

function computeLocalBounds(geometry: BufferGeometry): Box3 {
  const pos = geometry.getAttribute('position')
  if (!pos) return new Box3()
  const posStamp = positionStamp(pos)
  const cached = localBoundsCache.get(geometry)
  if (cached && cached.posStamp === posStamp) {
    return cached.box.clone()
  }
  const box = new Box3().setFromBufferAttribute(pos as BufferAttribute)
  localBoundsCache.set(geometry, { posStamp, box })
  return box.clone()
}

function findMatchingSlice(batch: MergedBatch, entry: BatchEntry): Slice | undefined {
  for (const slice of batch.slices) {
    if (
      slice.joined &&
      slice.entry.nodeId === entry.nodeId &&
      slice.entry.partIndex === entry.partIndex &&
      slice.entry.mesh === entry.mesh &&
      slice.entry.geometry === entry.geometry
    ) {
      return slice
    }
  }
  return undefined
}

function writeIndices(slice: Slice) {
  const index = slice.batch.mesh.geometry.index!
  const { indices, indexStart } = slice
  if (slice.visible) index.array.set(indices, indexStart)
  else index.array.fill(0, indexStart, indexStart + indices.length)
  index.addUpdateRange(indexStart, indices.length)
  index.needsUpdate = true
}

function showMerged(slice: Slice, visible: boolean) {
  if (slice.visible === visible) return
  slice.visible = visible
  const { mesh } = slice.batch
  mesh.userData.visibleSlices += visible ? 1 : -1
  mesh.visible = mesh.userData.visibleSlices > 0
  mesh.userData.batchVersion++
  writeIndices(slice)
}

function writeZeroScaleMatrix(array: Float32Array, slotIndex: number, source?: Matrix4) {
  const offset = slotIndex * 16
  array.fill(0, offset, offset + 15)
  if (source) {
    array[offset + 12] = source.elements[12]!
    array[offset + 13] = source.elements[13]!
    array[offset + 14] = source.elements[14]!
  }
  array[offset + 15] = 1
}

function showInstanced(slot: InstancedSlot, visible: boolean, recordRange = true) {
  if (slot.visible === visible) return
  slot.visible = visible
  const { batch } = slot
  const { mesh, table, gpuVisible } = batch
  const idx = slot.slotIndex
  if (visible) {
    batch.visibleCount++
    if (idx >= mesh.count) {
      for (let k = mesh.count; k < idx; k++) {
        if (gpuVisible[k] === 1) {
          writeZeroScaleMatrix(mesh.instanceMatrix.array as Float32Array, k, table[k]?.matrix)
          gpuVisible[k] = 0
          if (recordRange) {
            mesh.instanceMatrix.addUpdateRange(k * 16, 16)
            mesh.instanceMatrix.needsUpdate = true
          }
        }
      }
      mesh.count = idx + 1
    }
    const unchangedOnGpu =
      gpuVisible[idx] === 1 &&
      sameMatrixElements(mesh.instanceMatrix.array as Float32Array, idx * 16, slot.matrix.elements)
    if (!unchangedOnGpu) {
      mesh.setMatrixAt(idx, slot.matrix)
      gpuVisible[idx] = 1
      if (recordRange) {
        mesh.instanceMatrix.addUpdateRange(idx * 16, 16)
        mesh.instanceMatrix.needsUpdate = true
      }
    }
  } else {
    batch.visibleCount--
    while (mesh.count > 0 && !table[mesh.count - 1]?.visible) {
      mesh.count--
    }
    if (idx < mesh.count) {
      writeZeroScaleMatrix(mesh.instanceMatrix.array as Float32Array, idx, slot.matrix)
      if (gpuVisible[idx] === 1) {
        gpuVisible[idx] = 0
        if (recordRange) {
          mesh.instanceMatrix.addUpdateRange(idx * 16, 16)
          mesh.instanceMatrix.needsUpdate = true
        }
      }
    }
  }
  mesh.userData.visibleSlices = batch.visibleCount
  mesh.visible = !batch.geometryDisposed && batch.visibleCount > 0
  mesh.userData.batchVersion++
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

function updateMergedBounds(batch: MergedBatch) {
  const geometry = batch.mesh.geometry
  geometry.boundingBox ??= new Box3()
  geometry.boundingSphere ??= new Sphere()
  const box = geometry.boundingBox
  box.makeEmpty()
  for (const slice of batch.slices) if (slice.visible) box.union(slice.bounds)
  box.getBoundingSphere(geometry.boundingSphere)
}

function updateInstancedBounds(batch: InstancedBatch) {
  const { mesh } = batch
  const pos = batch.geometry.getAttribute('position')
  const posStamp = positionStamp(pos)
  if (batch.posStamp !== posStamp) {
    batch.localBounds.copy(computeLocalBounds(batch.geometry))
    batch.posStamp = posStamp
    for (const slot of batch.slots) {
      if (slot.joined) fitInstancedSlotBounds(slot.bounds, batch.localBounds, slot.matrix)
    }
  }
  mesh.boundingBox ??= new Box3()
  mesh.boundingSphere ??= new Sphere()
  const box = mesh.boundingBox
  box.makeEmpty()
  for (const slot of batch.slots) if (slot.visible) box.union(slot.bounds)
  box.getBoundingSphere(mesh.boundingSphere)
  const attr = pos && ('data' in pos ? pos.data : pos)
  mesh.userData.batchPositionAttr = pos ?? null
  mesh.userData.batchPositionData = attr ?? null
  mesh.userData.batchPositionArray = attr?.array ?? null
  mesh.userData.batchPositionVersion = attr?.version ?? 0
  mesh.userData.batchPositionCount = pos?.count ?? 0
  mesh.userData.batchPositionItemSize = pos?.itemSize ?? 0
  mesh.userData.batchPositionNormalized = pos?.normalized ?? false
  mesh.userData.batchPositionOffset = pos && 'offset' in pos ? pos.offset : 0
  mesh.userData.batchPositionStride = pos && 'data' in pos ? pos.data.stride : (pos?.itemSize ?? 0)
}

function updateBatchBounds(batch: BatchContainer) {
  if (batch.kind === 'merged') updateMergedBounds(batch)
  else updateInstancedBounds(batch)
}

function initBatchObject<T extends Mesh>(
  mesh: T,
  entry: Pick<BatchEntry, 'castShadow' | 'receiveShadow' | 'subId'>,
): T & { instanceCount: number } {
  const out = Object.assign(mesh, { instanceCount: 0 })
  out.name = 'item-batch'
  out.userData = {
    nodeBatch: true,
    glbBatch: true,
    pascalExport: 'strip',
    shadowBoundsSource: false,
    batchVersion: 0,
    visibleSlices: 0,
    ...(entry.subId === undefined ? {} : { nodeIds: [], subIds: [] }),
  }
  out.castShadow = entry.castShadow
  out.receiveShadow = entry.receiveShadow
  out.matrixAutoUpdate = false
  out.visible = false
  out.raycast = () => {}
  return out
}

function createMergedBatch(entry: BatchEntry, key: string): MergedBatch {
  const mesh = initBatchObject(new Mesh(new BufferGeometry(), entry.material), entry)
  return {
    kind: 'merged',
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

function createInstancedMesh(
  geometry: BufferGeometry,
  material: BatchEntry['material'],
  capacity: number,
  options: Pick<BatchEntry, 'castShadow' | 'receiveShadow' | 'subId'>,
): InstancedBatchMesh {
  const mesh = initBatchObject(new InstancedMesh(geometry, material, capacity), options)
  const arr = mesh.instanceMatrix.array as Float32Array
  arr.fill(0)
  for (let i = 0; i < capacity; i++) arr[i * 16 + 15] = 1
  mesh.count = 0
  return mesh
}

function createInstancedBatch(
  entry: BatchEntry,
  key: string,
  mesh: InstancedBatchMesh,
  capacity: number,
  onGeometryDispose: () => void,
): InstancedBatch {
  return {
    kind: 'instanced',
    key,
    mesh,
    geometry: entry.geometry,
    geometryStamp: geometryStamp(entry.geometry),
    posStamp: positionStamp(entry.geometry.getAttribute('position')),
    localBounds: computeLocalBounds(entry.geometry),
    levelId: entry.levelId,
    slots: new Set(),
    table: new Array<InstancedSlot | null>(capacity).fill(null),
    gpuVisible: new Uint8Array(capacity),
    freeIndices: [],
    usedEnd: 0,
    visibleCount: 0,
    capacity,
    emptySince: null,
    geometryDisposed: false,
    onGeometryDispose,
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

function dimensions(batch: MergedBatch, excluded?: ReadonlySet<Slice>) {
  let liveVertices = 0
  let liveIndices = 0
  let liveSlices = 0
  let idleIndices = 0
  let idleVertices = 0
  let idleSlices = 0
  let excludedIndices = 0
  for (const slice of batch.slices) {
    if (excluded?.has(slice)) {
      excludedIndices += slice.indices.length
      continue
    }
    if (slice.joined) {
      liveVertices += slice.vertices
      liveIndices += slice.indices.length
      liveSlices++
    } else {
      idleVertices += slice.vertices
      idleIndices += slice.indices.length
      idleSlices++
    }
  }
  const geometry = batch.mesh.geometry
  // The merged buffers also contain holes from forgotten reservations. Each
  // retained slice (including slices staged for promotion until commit) owns a
  // cached index array for visibility.
  const resident = Object.values(geometry.attributes).reduce(
    (n, a) => n + a.array.byteLength,
    (geometry.index?.array.byteLength ?? 0) + 4 * (liveIndices + idleIndices + excludedIndices),
  )
  return {
    liveVertices,
    liveIndices,
    liveSlices,
    idleVertices,
    idleIndices,
    idleSlices,
    resident,
  }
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
  batch: MergedBatch,
  slot: Slot,
  vertexStart: number,
  indexStart: number,
  visible: boolean,
): Slice {
  return {
    kind: 'merged',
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
  batch: MergedBatch,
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

function warnInstancedSpill(
  key: string,
  first: BatchEntry,
  existing: InstancedBatch | undefined,
  entries: BatchEntry[],
  requestedBytes: number,
  reason: string,
  limit: number,
) {
  const contributions = new Map<string, number>()
  if (existing) {
    for (const s of existing.slots) {
      if (s.joined)
        contributions.set(
          s.entry.nodeId,
          (contributions.get(s.entry.nodeId) ?? 0) + INSTANCE_MATRIX_BYTES,
        )
    }
  }
  for (const e of entries) {
    contributions.set(e.nodeId, (contributions.get(e.nodeId) ?? 0) + INSTANCE_MATRIX_BYTES)
  }
  const liveSlices = existing ? existing.mesh.instanceCount : 0
  console.warn('[node-batch] buffer spill', {
    reason,
    key,
    level: first.levelId,
    material: first.material.uuid,
    liveVertices: first.geometry.getAttribute('position')?.count ?? 0,
    liveIndices: indexCount(first.geometry),
    liveSlices,
    idleVertices: 0,
    idleIndices: 0,
    idleSlices: existing ? existing.slots.size - liveSlices : 0,
    resident: existing ? existing.capacity * INSTANCE_MATRIX_BYTES : 0,
    requestedBytes,
    limit,
    topNodeIds: [...contributions]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([id]) => id),
  })
}

export class NodeBatchStore implements NodeBatchStoreApi {
  private readonly batches = new Map<string, BatchContainer>()
  private readonly disposedInstanced = new Set<InstancedBatch>()
  private readonly slicesByNode = new Map<string, Set<BatchSlot>>()
  // Partially admitted nodes keep drawing these sources individually. An
  // unrelated dirty mark must not release all their already-packed siblings.
  private readonly skipped = new Map<string, Map<number, { entry: BatchEntry; stamp: string }>>()
  private readonly members = new Set<string>()
  private readonly dirty = new Set<BatchContainer>()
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

  private isAlreadyJoined(entry: BatchEntry): boolean {
    const slots = this.slicesByNode.get(entry.nodeId)
    if (!slots) return false
    for (const slot of slots) {
      if (!slot.joined) continue
      if (
        slot.entry.material === entry.material &&
        slot.entry.levelId === entry.levelId &&
        slot.entry.castShadow === entry.castShadow &&
        slot.entry.receiveShadow === entry.receiveShadow &&
        slot.entry.subId === entry.subId &&
        slot.entry.partIndex === entry.partIndex &&
        (slot.entry.mesh === entry.mesh ||
          (!!entry.allocationKey && slot.entry.allocationKey === entry.allocationKey))
      ) {
        return true
      }
    }
    return false
  }

  join(candidates: BatchCandidate[], minEntriesForNewBatch: number): BatchEntry[] {
    const rejected = new Set<BatchEntry['mesh']>()
    const validEntries: BatchEntry[] = []
    const seenByNode = new Map<string, BatchEntry[]>()
    for (const { entries } of candidates) {
      for (const entry of entries) {
        if (this.isAlreadyJoined(entry)) continue
        const seen = seenByNode.get(entry.nodeId)
        const matches = (other: BatchEntry) =>
          other.material === entry.material &&
          other.levelId === entry.levelId &&
          other.castShadow === entry.castShadow &&
          other.receiveShadow === entry.receiveShadow &&
          other.subId === entry.subId &&
          other.partIndex === entry.partIndex &&
          (other.mesh === entry.mesh ||
            (!!entry.allocationKey && other.allocationKey === entry.allocationKey))
        if (seen?.some(matches)) continue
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
        if (seen) seen.push(entry)
        else seenByNode.set(entry.nodeId, [entry])
        validEntries.push(entry)
      }
    }
    // Every material of a grouped source must join before that source can be hidden.
    // Prune to a fixed point: removing one source can make another bucket too small.
    const joined: BatchEntry[] = []
    // Stage all material buckets before hiding any grouped source. After a
    // spill, replan without its meshes (including their other materials).
    const failed = new Set<string>()
    let stagedInstanced: Array<() => void> = []
    let stagedMerged: Array<() => void> = []
    let abortCleanups: Array<() => void> = []

    const rejectEntries = (items: BatchEntry[], isFailure: boolean) => {
      for (const e of items) {
        rejected.add(e.mesh)
        if (isFailure) failed.add(e.nodeId)
      }
    }

    while (true) {
      stagedInstanced = []
      stagedMerged = []
      abortCleanups = []
      const prevRejectedSize = rejected.size
      const live = validEntries.filter((e) => !rejected.has(e.mesh))
      if (!live.length) break

      // Partition eligible repeated geometries into instanced containers,
      // keeping singletons / mirrored / addressed / tangent / mutable sources merged.
      const instGroups = new Map<string, BatchEntry[]>()
      const mergedWaves = new Map<string, BatchEntry[]>()
      const addMerged = (key: string, entry: BatchEntry) => {
        const wave = mergedWaves.get(key)
        if (wave) wave.push(entry)
        else mergedWaves.set(key, [entry])
      }

      for (const entry of live) {
        if (canInstanceEntry(entry)) {
          const ikey = instancedKeyFor(entry)
          const group = instGroups.get(ikey)
          if (group) group.push(entry)
          else instGroups.set(ikey, [entry])
        } else {
          addMerged(mergedKeyFor(entry), entry)
        }
      }

      type InstancedWave = { entries: BatchEntry[]; promote: PromoteSpec[] }
      const instancedWaves = new Map<string, InstancedWave>()
      const promoteSpecs: PromoteSpec[] = []
      const promotedSlices = new Set<Slice>()

      for (const [ikey, group] of instGroups) {
        const first = group[0]!
        const existingContainer = this.batches.get(ikey)
        const existing =
          existingContainer?.kind === 'instanced' && !existingContainer.geometryDisposed
            ? existingContainer
            : undefined
        if (existing) {
          instancedWaves.set(ikey, { entries: group, promote: [] })
          continue
        }
        const mkey = mergedKeyFor(first)
        const mergedContainer = this.batches.get(mkey)
        const promote: PromoteSpec[] = []
        if (mergedContainer?.kind === 'merged') {
          for (const slice of mergedContainer.slices) {
            if (
              slice.joined &&
              slice.entry.geometry === first.geometry &&
              canInstanceEntry(slice.entry)
            ) {
              promote.push({
                batch: mergedContainer,
                entry: slice.entry,
                slice,
              })
            }
          }
        }
        const total = group.length + promote.length
        const saved = (total - 1) * sourceCopyBytes(first.geometry) - total * INSTANCE_MATRIX_BYTES
        if (total >= Math.max(2, minEntriesForNewBatch) && saved >= MIN_INSTANCED_SAVED_BYTES) {
          instancedWaves.set(ikey, { entries: group, promote })
          for (const spec of promote) {
            promoteSpecs.push(spec)
            promotedSlices.add(spec.slice)
          }
        } else {
          for (const entry of group) addMerged(mkey, entry)
        }
      }

      // Stage instanced waves first; nothing mutates external scene or store until commit.
      for (const [key, { entries, promote }] of instancedWaves) {
        const first = entries[0]!
        const existingContainer = this.batches.get(key)
        const existing =
          existingContainer?.kind === 'instanced' && !existingContainer.geometryDisposed
            ? existingContainer
            : undefined
        const root = this.getLevelRoot(first.levelId)
        const totalWave = entries.length + promote.length
        if (!root || (!existing && totalWave < minEntriesForNewBatch)) {
          rejectEntries(entries, false)
          continue
        }

        const planned = this.planInstancedSlots(existing, entries)
        const slotsCount = planned.length + promote.length
        if (!slotsCount) continue

        const currentJoined = existing ? existing.mesh.instanceCount : 0
        const needed = currentJoined + slotsCount
        const maxCount = Math.floor(this.maxBatchBytes / INSTANCE_MATRIX_BYTES)

        if (!existing) {
          if (needed * INSTANCE_MATRIX_BYTES > this.maxBatchBytes) {
            const fit = Math.max(0, maxCount - promote.length)
            const overflowSlots = planned.slice(fit)
            warnInstancedSpill(
              key,
              first,
              undefined,
              overflowSlots.map((s) => s.entry),
              needed * INSTANCE_MATRIX_BYTES,
              'budget',
              this.maxBatchBytes,
            )
            rejectEntries(overflowSlots.length ? overflowSlots.map((s) => s.entry) : entries, true)
            continue
          }
          let mesh: InstancedBatchMesh
          try {
            mesh = createInstancedMesh(first.geometry, first.material, needed, first)
          } catch (error) {
            if (!(error instanceof RangeError)) throw error
            warnInstancedSpill(
              key,
              first,
              undefined,
              entries,
              needed * INSTANCE_MATRIX_BYTES,
              'allocation',
              this.maxBatchBytes,
            )
            rejectEntries(entries, true)
            continue
          }
          abortCleanups.push(() => mesh.dispose())
          stagedInstanced.push(() => {
            const onGeometryDispose = () => {
              if (batch.geometryDisposed) return
              batch.geometryDisposed = true
              batch.geometry.removeEventListener('dispose', onGeometryDispose)
              if (batch.mesh.instanceCount === 0) {
                this.disposeBatch(key, batch)
              } else {
                batch.mesh.visible = false
                if (this.batches.get(key) === batch) this.batches.delete(key)
                this.disposedInstanced.add(batch)
              }
            }
            const batch = createInstancedBatch(first, key, mesh, needed, onGeometryDispose)
            first.geometry.addEventListener('dispose', onGeometryDispose)
            for (const spec of promote) {
              this.promoteMergedSliceToInstanced(spec, batch)
            }
            for (const plan of planned) {
              this.insertInstancedSlot(batch, plan, false)
              this.members.add(plan.entry.nodeId)
              joined.push(plan.entry)
            }
            mesh.instanceMatrix.clearUpdateRanges()
            batch.emptySince = null
            batch.mesh.instanceCount += slotsCount
            this.instances += planned.length
            this.counters.joins += planned.length
            this.dirty.add(batch)
            this.batches.set(key, batch)
            root.add(batch.mesh)
          })
          continue
        }

        // Growing or reusing an existing InstancedBatch.
        const currentBytes = existing.capacity * INSTANCE_MATRIX_BYTES
        let nextCapacity = existing.capacity
        let replacementMesh: InstancedBatchMesh | null = null
        const grew = needed > existing.capacity
        if (grew) {
          const doubled = Math.max(needed, existing.capacity * 2)
          const doubledPeak = currentBytes + doubled * INSTANCE_MATRIX_BYTES
          const tightPeak = currentBytes + needed * INSTANCE_MATRIX_BYTES
          if (doubledPeak <= this.maxBatchBytes) {
            nextCapacity = doubled
          } else if (tightPeak <= this.maxBatchBytes) {
            nextCapacity = needed
          } else {
            const remainingBudget = this.maxBatchBytes - currentBytes
            const maxGrowCapacity = Math.floor(remainingBudget / INSTANCE_MATRIX_BYTES)
            const maxUsableCapacity = Math.max(existing.capacity, maxGrowCapacity)
            const fit = Math.max(0, maxUsableCapacity - currentJoined - promote.length)
            const overflowSlots = planned.slice(fit)
            const spillItems = overflowSlots.length ? overflowSlots.map((s) => s.entry) : entries
            warnInstancedSpill(
              key,
              first,
              existing,
              spillItems,
              tightPeak,
              'budget',
              this.maxBatchBytes,
            )
            rejectEntries(spillItems, true)
            continue
          }
          try {
            replacementMesh = createInstancedMesh(
              existing.geometry,
              existing.mesh.material as BatchEntry['material'],
              nextCapacity,
              first,
            )
          } catch (error) {
            if (!(error instanceof RangeError)) throw error
            warnInstancedSpill(
              key,
              first,
              existing,
              entries,
              currentBytes + nextCapacity * INSTANCE_MATRIX_BYTES,
              'allocation',
              this.maxBatchBytes,
            )
            rejectEntries(entries, true)
            continue
          }
          const created = replacementMesh
          abortCleanups.push(() => created.dispose())
        } else {
          let needsVelocityReset = promote.some((spec) => spec.slice.visible)
          if (!needsVelocityReset) {
            const arr = existing.mesh.instanceMatrix.array as Float32Array
            for (const plan of planned) {
              if (!(this.visibility?.(plan.entry.nodeId) ?? true)) continue
              if (!plan.previous) {
                needsVelocityReset = true
                break
              }
              const idx = plan.previous.slotIndex
              if (
                existing.gpuVisible[idx] === 0 ||
                !sameMatrixElements(arr, idx * 16, plan.entry.matrixInLevel.elements)
              ) {
                needsVelocityReset = true
                break
              }
            }
          }
          if (needsVelocityReset && currentBytes * 2 <= this.maxBatchBytes) {
            try {
              replacementMesh = createInstancedMesh(
                existing.geometry,
                existing.mesh.material as BatchEntry['material'],
                existing.capacity,
                first,
              )
              const created = replacementMesh
              abortCleanups.push(() => created.dispose())
            } catch (error) {
              if (!(error instanceof RangeError)) throw error
            }
          }
        }

        stagedInstanced.push(() => {
          const stamp = geometryStamp(first.geometry)
          const stampChanged = existing.geometryStamp !== stamp
          if (stampChanged) {
            existing.localBounds.copy(computeLocalBounds(first.geometry))
            existing.geometryStamp = stamp
            existing.posStamp = positionStamp(first.geometry.getAttribute('position'))
            for (const s of existing.slots) {
              if (!s.joined) continue
              s.stamp = stamp
              fitInstancedSlotBounds(s.bounds, existing.localBounds, s.matrix)
            }
            this.refreshGeometryBounds(first.geometry)
          }
          const replaced = replacementMesh !== null
          if (grew && replacementMesh) {
            const oldMesh = existing.mesh
            for (const s of [...existing.slots]) {
              if (!s.joined) this.removeSlot(s)
            }
            for (const plan of planned) {
              if (plan.previous && !plan.previous.joined) plan.previous = undefined
            }
            existing.table = new Array<InstancedSlot | null>(nextCapacity).fill(null)
            existing.gpuVisible = new Uint8Array(nextCapacity)
            existing.freeIndices = []
            existing.usedEnd = 0
            existing.visibleCount = 0
            const nextArr = replacementMesh.instanceMatrix.array as Float32Array
            let highestVisible = -1
            for (const s of existing.slots) {
              const idx = existing.usedEnd++
              s.slotIndex = idx
              existing.table[idx] = s
              if (s.visible) {
                replacementMesh.setMatrixAt(idx, s.matrix)
                existing.gpuVisible[idx] = 1
                existing.visibleCount++
                highestVisible = idx
              } else {
                writeZeroScaleMatrix(nextArr, idx, s.matrix)
              }
            }
            replacementMesh.count = existing.visibleCount > 0 ? highestVisible + 1 : 0
            replacementMesh.instanceCount = oldMesh.instanceCount
            replacementMesh.visible = existing.visibleCount > 0
            replacementMesh.userData.visibleSlices = existing.visibleCount
            replacementMesh.userData.batchVersion = oldMesh.userData.batchVersion + 1
            oldMesh.removeFromParent()
            root.add(replacementMesh)
            oldMesh.dispose()
            existing.mesh = replacementMesh
            existing.capacity = nextCapacity
            this.counters.overflowRebuilds++
            recordPerfBatchRebuild()
          } else if (replacementMesh) {
            this.replaceInstancedMeshInPlace(existing, replacementMesh, root)
          } else if (stampChanged) {
            existing.mesh.userData.batchVersion++
          }
          const protectedSlots = grew
            ? undefined
            : new Set(planned.map((p) => p.previous).filter((s): s is InstancedSlot => !!s))
          for (const spec of promote) {
            this.promoteMergedSliceToInstanced(spec, existing, replaced, protectedSlots)
          }
          for (const plan of planned) {
            if (plan.previous) this.insertInstancedSlot(existing, plan, !replaced, protectedSlots)
          }
          for (const plan of planned) {
            if (!plan.previous) this.insertInstancedSlot(existing, plan, !replaced, protectedSlots)
            this.members.add(plan.entry.nodeId)
            joined.push(plan.entry)
          }
          if (replaced) existing.mesh.instanceMatrix.clearUpdateRanges()
          existing.emptySince = null
          existing.mesh.instanceCount += slotsCount
          this.instances += planned.length
          this.counters.joins += planned.length
          this.dirty.add(existing)
        })
      }

      if (rejected.size > prevRejectedSize) {
        for (const cleanup of abortCleanups) cleanup()
        continue
      }

      // Stage merged waves (for unique/singletons, mirrored, tangent, partial-range, or addressed).
      for (const [key, entries] of mergedWaves) {
        const first = entries[0]!
        const existingContainer = this.batches.get(key)
        const existing = existingContainer?.kind === 'merged' ? existingContainer : undefined
        const root = this.getLevelRoot(first.levelId)
        if (!root || (!existing && entries.length < minEntriesForNewBatch)) {
          rejectEntries(entries, false)
          continue
        }
        const batch = existing ?? createMergedBatch(first, key)
        let slots = this.planSlots(batch, entries)
        if (!slots.length) continue
        let plan = this.admit(batch, slots, promotedSlices)
        // The old buffers can dominate the peak even when the final live
        // geometry fits. Compact separately, then match reservations again.
        if (plan.overflow.length && this.compact(batch)) {
          for (const spec of promoteSpecs) {
            if (spec.batch !== batch) continue
            const refreshed = findMatchingSlice(batch, spec.entry)
            if (refreshed) {
              promotedSlices.delete(spec.slice)
              promotedSlices.add(refreshed)
              spec.slice = refreshed
            }
          }
          slots = this.planSlots(batch, entries)
          plan = this.admit(batch, slots, promotedSlices)
        }
        if (plan.overflow.length) {
          warnSpill(batch, slots, plan.peak, 'budget', this.maxBatchBytes)
          rejectEntries(plan.overflow, true)
          continue
        }
        try {
          const commit = plan.rebuild
            ? this.stageRebuild(batch, slots, promotedSlices)
            : this.stageReuse(batch, slots)
          stagedMerged.push(() => {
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
          rejectEntries(
            slots.map((s) => s.entry),
            true,
          )
        }
      }

      if (rejected.size > prevRejectedSize) {
        for (const cleanup of abortCleanups) cleanup()
        continue
      }

      for (const commit of stagedInstanced) commit()
      for (const commit of stagedMerged) commit()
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

  private refreshGeometryBounds(geometry: BufferGeometry) {
    const pos = geometry.getAttribute('position')
    const posStamp = positionStamp(pos)
    for (const batch of this.batches.values()) {
      if (batch.kind !== 'instanced' || batch.geometry !== geometry) continue
      if (batch.posStamp === posStamp) {
        continue
      }
      updateInstancedBounds(batch)
      batch.mesh.userData.batchVersion++
    }
  }

  private replaceInstancedMeshInPlace(
    batch: InstancedBatch,
    replacementMesh: InstancedBatchMesh,
    parent: Object3D,
  ) {
    const oldMesh = batch.mesh
    batch.gpuVisible.fill(0)
    batch.visibleCount = 0
    let highestVisible = -1
    for (const s of batch.slots) {
      if (!s.visible) continue
      replacementMesh.setMatrixAt(s.slotIndex, s.matrix)
      batch.gpuVisible[s.slotIndex] = 1
      batch.visibleCount++
      if (s.slotIndex > highestVisible) highestVisible = s.slotIndex
    }
    replacementMesh.count = batch.visibleCount > 0 ? highestVisible + 1 : 0
    replacementMesh.instanceCount = oldMesh.instanceCount
    replacementMesh.visible = !batch.geometryDisposed && batch.visibleCount > 0
    replacementMesh.userData.visibleSlices = batch.visibleCount
    replacementMesh.userData.batchVersion = oldMesh.userData.batchVersion + 1
    replacementMesh.layers.mask = oldMesh.layers.mask
    oldMesh.removeFromParent()
    parent.add(replacementMesh)
    oldMesh.dispose()
    batch.mesh = replacementMesh
    replacementMesh.instanceMatrix.clearUpdateRanges()
    updateInstancedBounds(batch)
  }

  private allocateInstancedSlotIndex(
    batch: InstancedBatch,
    protectedSlots?: ReadonlySet<InstancedSlot>,
  ): number {
    if (batch.freeIndices.length > 0) return batch.freeIndices.pop()!
    if (batch.usedEnd < batch.capacity) return batch.usedEnd++
    for (const candidate of batch.slots) {
      if (candidate.joined || protectedSlots?.has(candidate)) continue
      const idx = candidate.slotIndex
      this.removeSlot(candidate)
      const freeAt = batch.freeIndices.lastIndexOf(idx)
      if (freeAt !== -1) batch.freeIndices.splice(freeAt, 1)
      return idx
    }
    throw new Error('[node-batch] instanced slot capacity exhausted')
  }

  private promoteMergedSliceToInstanced(
    spec: PromoteSpec,
    target: InstancedBatch,
    skipRange = false,
    protectedSlots?: ReadonlySet<InstancedSlot>,
  ) {
    const old = spec.slice
    const merged = spec.batch
    const wasVisible = old.visible
    if (old.visible) showMerged(old, false)
    else merged.mesh.userData.batchVersion++
    old.joined = false
    merged.mesh.instanceCount--
    merged.deadBytes +=
      old.vertexCapacity * vertexBytes(merged.mesh.geometry) + old.indexCapacity * 4
    this.dirty.add(merged)
    this.removeSlot(old)

    const stamp = geometryStamp(spec.entry.geometry)
    const slotIndex = this.allocateInstancedSlotIndex(target, protectedSlots)
    const matrix = copyFloat32Matrix(new Matrix4(), spec.entry.matrixInLevel)
    const slot: InstancedSlot = {
      kind: 'instanced',
      batch: target,
      entry: spec.entry,
      matrix,
      stamp,
      bounds: fitInstancedSlotBounds(new Box3(), target.localBounds, matrix),
      slotIndex,
      joined: true,
      visible: false,
    }
    target.table[slotIndex] = slot
    this.addSlot(slot)
    if (wasVisible) {
      showInstanced(slot, true, !skipRange)
    } else {
      const { mesh, gpuVisible } = target
      if (slotIndex < mesh.count) {
        writeZeroScaleMatrix(mesh.instanceMatrix.array as Float32Array, slotIndex, slot.matrix)
        if (gpuVisible[slotIndex] === 1) {
          gpuVisible[slotIndex] = 0
          if (!skipRange) {
            mesh.instanceMatrix.addUpdateRange(slotIndex * 16, 16)
            mesh.instanceMatrix.needsUpdate = true
          }
        }
      }
      mesh.userData.batchVersion++
    }
  }

  private insertInstancedSlot(
    batch: InstancedBatch,
    plan: InstancedSlotPlan,
    recordRange: boolean,
    protectedSlots?: ReadonlySet<InstancedSlot>,
  ) {
    const visible = this.visibility?.(plan.entry.nodeId) ?? true
    let slot = plan.previous
    if (!slot) {
      const slotIndex = this.allocateInstancedSlotIndex(batch, protectedSlots)
      slot = {
        kind: 'instanced',
        batch,
        entry: plan.entry,
        matrix: new Matrix4(),
        stamp: plan.stamp,
        bounds: new Box3(),
        slotIndex,
        joined: true,
        visible: false,
      }
      batch.table[slotIndex] = slot
      this.addSlot(slot)
    }
    slot.entry = plan.entry
    slot.stamp = plan.stamp
    copyFloat32Matrix(slot.matrix, plan.entry.matrixInLevel)
    fitInstancedSlotBounds(slot.bounds, batch.localBounds, slot.matrix)
    slot.joined = true
    if (visible) {
      showInstanced(slot, true, recordRange)
    } else {
      const idx = slot.slotIndex
      const { mesh, gpuVisible } = batch
      if (idx < mesh.count) {
        writeZeroScaleMatrix(mesh.instanceMatrix.array as Float32Array, idx, slot.matrix)
        if (gpuVisible[idx] === 1) {
          gpuVisible[idx] = 0
          if (recordRange) {
            mesh.instanceMatrix.addUpdateRange(idx * 16, 16)
            mesh.instanceMatrix.needsUpdate = true
          }
        }
      }
      mesh.userData.batchVersion++
    }
  }

  private planInstancedSlots(
    batch: InstancedBatch | undefined,
    entries: BatchEntry[],
  ): InstancedSlotPlan[] {
    const slots: InstancedSlotPlan[] = []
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
      const previous = batch
        ? [...(this.slicesByNode.get(entry.nodeId) ?? [])].find(
            (s): s is InstancedSlot =>
              s.kind === 'instanced' && s.batch === batch && matches(s.entry),
          )
        : undefined
      if (previous?.joined) continue
      slots.push({ entry, previous, stamp: geometryStamp(entry.geometry) })
    }
    if (batch) {
      const claimed = new Set(slots.map((slot) => slot.previous))
      for (const slot of slots) {
        if (slot.previous || slot.entry.allocationKey !== undefined) continue
        const reservations = this.slicesByNode.get(slot.entry.nodeId)
        if (!reservations) continue
        for (const candidate of reservations) {
          if (
            candidate.kind === 'instanced' &&
            candidate.batch === batch &&
            !candidate.joined &&
            !claimed.has(candidate) &&
            candidate.entry.allocationKey === undefined &&
            candidate.entry.partIndex === slot.entry.partIndex &&
            candidate.entry.subId === slot.entry.subId
          ) {
            slot.previous = candidate
            claimed.add(candidate)
            break
          }
        }
      }
    }
    return slots
  }

  syncUnchangedNode(
    nodeId: string,
    candidate: BatchCandidate,
  ): 'same' | 'mesh-refs-changed' | 'changed' {
    const slots = [...(this.slicesByNode.get(nodeId) ?? [])].filter((slot) => slot.joined)
    const skipped = this.skipped.get(nodeId)
    if (slots.length + (skipped?.size ?? 0) !== candidate.entries.length) return 'changed'
    const matched = new Map<BatchSlot, BatchEntry>()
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
      const slot = slots.find((s) => {
        if (
          matched.has(s) ||
          s.entry.levelId !== entry.levelId ||
          s.entry.subId !== entry.subId ||
          s.entry.partIndex !== entry.partIndex ||
          s.entry.material !== entry.material ||
          s.entry.castShadow !== entry.castShadow ||
          s.entry.receiveShadow !== entry.receiveShadow
        ) {
          return false
        }
        if (s.kind === 'instanced') {
          if (
            !s.batch.geometryDisposed &&
            s.batch.geometry === entry.geometry &&
            s.stamp === geometryStamp(entry.geometry) &&
            sameMatrixElements(s.matrix.elements, 0, entry.matrixInLevel.elements)
          ) {
            return true
          }
          if (!s.batch.geometryDisposed && s.batch.geometry === entry.geometry) {
            this.refreshGeometryBounds(entry.geometry)
          }
          return false
        }
        if (!sameMatrix(s.matrix, entry.matrixInLevel)) return false
        return (
          s.stamp === geometryStamp(entry.geometry) ||
          (s.entry.geometry !== entry.geometry &&
            s.stamp === geometryStamp(s.entry.geometry) &&
            geometryShapeHash(s.entry.geometry) === geometryShapeHash(entry.geometry))
        )
      })
      if (!slot) return 'changed'
      matched.set(slot, entry)
    }
    // A remount of a partial node needs a full rejoin to transfer only
    // admitted mesh holds. The fast remount path transfers the whole node.
    if (skipped && [...matched].some(([slot, entry]) => slot.entry.mesh !== entry.mesh))
      return 'changed'
    let replaced = false
    for (const [slot, entry] of matched) {
      replaced ||= slot.entry.mesh !== entry.mesh
      slot.stamp = geometryStamp(entry.geometry)
      slot.entry = entry
    }
    return replaced ? 'mesh-refs-changed' : 'same'
  }

  private removeSlot(slot: BatchSlot) {
    if (slot.kind === 'merged') {
      slot.batch.slices.delete(slot)
    } else {
      slot.batch.slots.delete(slot)
      if (slot.slotIndex >= 0) {
        if (slot.batch.table[slot.slotIndex] === slot) {
          slot.batch.table[slot.slotIndex] = null
          slot.batch.freeIndices.push(slot.slotIndex)
        }
        slot.slotIndex = -1
      }
    }
    const slots = this.slicesByNode.get(slot.entry.nodeId)
    if (!slots) return
    slots.delete(slot)
    if (!slots.size) this.slicesByNode.delete(slot.entry.nodeId)
  }

  forgetReleased(nodeId: string) {
    for (const slot of [...(this.slicesByNode.get(nodeId) ?? [])]) {
      if (slot.joined) continue
      if (slot.kind === 'merged') {
        slot.batch.deadBytes +=
          slot.vertexCapacity * vertexBytes(slot.batch.mesh.geometry) + slot.indexCapacity * 4
        this.dirty.add(slot.batch)
      }
      this.removeSlot(slot)
    }
  }

  private planSlots(batch: MergedBatch, entries: BatchEntry[]) {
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
        (s): s is Slice => s.kind === 'merged' && s.batch === batch && matches(s.entry),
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
          slice.kind === 'merged' &&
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

  private admit(batch: MergedBatch, slots: Slot[], excluded?: ReadonlySet<Slice>) {
    // An unchanged reservation already owns all of its buffers.
    if (slots.every((slot) => !slot.modified)) return { rebuild: false, peak: 0, overflow: [] }
    const { liveVertices, liveIndices, resident } = dimensions(batch, excluded)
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

  private addSlot(slot: BatchSlot) {
    const id = slot.entry.nodeId
    let slots = this.slicesByNode.get(id)
    if (!slots) {
      slots = new Set()
      this.slicesByNode.set(id, slots)
    }
    slots.add(slot)
    if (slot.kind === 'merged') slot.batch.slices.add(slot)
    else slot.batch.slots.add(slot)
  }

  private stageReuse(batch: MergedBatch, slots: Slot[]) {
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
          this.addSlot(slice)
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
        showMerged(slice, visible)
      }
    }
  }

  private stageRebuild(batch: MergedBatch, slots: Slot[], excluded?: ReadonlySet<Slice>) {
    const previous = batch.mesh.geometry
    const base = [...batch.slices].filter((s) => s.joined && !excluded?.has(s))
    const source = slots[0]?.entry.geometry ?? previous
    const { liveVertices, liveIndices, resident, idleSlices } = dimensions(batch, excluded)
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
      for (const slice of [...batch.slices]) this.removeSlot(slice)
      for (const slice of packed) this.addSlot(slice)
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
    const changed = new Set<BatchContainer>()
    const instancedChanges = new Map<
      InstancedBatch,
      Array<{ slot: InstancedSlot; shown: boolean }>
    >()
    for (const id of this.members) {
      const shown = visible?.(id) ?? true
      for (const slot of this.slicesByNode.get(id)!) {
        if (!slot.joined || shown === slot.visible) continue
        if (slot.kind === 'merged') {
          showMerged(slot, shown)
          changed.add(slot.batch)
        } else {
          if (slot.batch.geometryDisposed) continue
          const list = instancedChanges.get(slot.batch)
          if (list) list.push({ slot, shown })
          else instancedChanges.set(slot.batch, [{ slot, shown }])
        }
      }
    }
    for (const [batch, updates] of instancedChanges) {
      const arr = batch.mesh.instanceMatrix.array as Float32Array
      const needsReset = updates.some(
        ({ slot, shown }) =>
          shown &&
          (batch.gpuVisible[slot.slotIndex] === 0 ||
            !sameMatrixElements(arr, slot.slotIndex * 16, slot.matrix.elements)),
      )
      const parent = batch.mesh.parent
      let fresh: InstancedBatchMesh | null = null
      if (
        needsReset &&
        parent &&
        batch.capacity * INSTANCE_MATRIX_BYTES * 2 <= this.maxBatchBytes
      ) {
        try {
          fresh = createInstancedMesh(
            batch.geometry,
            batch.mesh.material as BatchEntry['material'],
            batch.capacity,
            {
              castShadow: batch.mesh.castShadow,
              receiveShadow: batch.mesh.receiveShadow,
              subId: batch.mesh.userData.subIds ? '' : undefined,
            },
          )
        } catch (error) {
          if (!(error instanceof RangeError)) throw error
        }
      }
      if (fresh && parent) {
        for (const { slot, shown } of updates) slot.visible = shown
        this.replaceInstancedMeshInPlace(batch, fresh, parent)
      } else {
        for (const { slot, shown } of updates) showInstanced(slot, shown)
        changed.add(batch)
      }
    }
    for (const batch of changed) updateBatchBounds(batch)
  }

  release(nodeId: string) {
    if (!this.members.delete(nodeId)) return false
    this.skipped.delete(nodeId)
    for (const slot of this.slicesByNode.get(nodeId)!) {
      if (!slot.joined) continue
      if (slot.kind === 'merged') {
        if (slot.visible) showMerged(slot, false)
        else slot.batch.mesh.userData.batchVersion++
        const { mesh } = slot.batch
        if (mesh.userData.nodeIds) {
          const index = mesh.geometry.getAttribute('pascalEntity').getX(slot.vertexStart)
          delete mesh.userData.nodeIds[index]
          delete mesh.userData.subIds[index]
        }
      } else {
        if (slot.visible) showInstanced(slot, false)
        else slot.batch.mesh.userData.batchVersion++
        this.refreshGeometryBounds(slot.batch.geometry)
      }
      slot.joined = false
      slot.batch.mesh.instanceCount--
      this.instances--
      this.dirty.add(slot.batch)
    }
    this.counters.releases++
    recordPerfBatchRelease()
    return true
  }

  private compact(batch: MergedBatch) {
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
      if (batch.kind === 'instanced' && batch.geometryDisposed && !batch.mesh.instanceCount) {
        this.disposeBatch(batch.key, batch)
        continue
      }
      if (!batch.mesh.instanceCount) batch.emptySince ??= now
      else if (
        batch.kind === 'merged' &&
        batch.deadBytes > 0 &&
        batch.deadBytes >
          0.4 *
            ((batch.mesh.geometry.getAttribute('position').count - 1) *
              vertexBytes(batch.mesh.geometry) +
              batch.mesh.geometry.index!.array.byteLength)
      ) {
        this.compact(batch)
      }
      updateBatchBounds(batch)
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
      if (awaitingRejoin?.size) {
        const slots: Iterable<BatchSlot> = batch.kind === 'merged' ? batch.slices : batch.slots
        let waiting = false
        for (const slot of slots) {
          if (awaitingRejoin.has(slot.entry.nodeId)) {
            waiting = true
            break
          }
        }
        if (waiting) {
          if (!retainedLevels.has(batch.levelId)) pending = true
          continue
        }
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
    for (const batch of [...this.disposedInstanced]) {
      for (const slot of batch.slots) if (slot.joined) orphaned.add(slot.entry.nodeId)
      this.disposeBatch(batch.key, batch)
    }
    for (const [key, batch] of this.batches) {
      const deadGeometry = batch.kind === 'instanced' && batch.geometryDisposed
      if (
        !deadGeometry &&
        batch.mesh.parent &&
        batch.mesh.parent === this.getLevelRoot(batch.levelId)
      )
        continue
      const slots = batch.kind === 'merged' ? batch.slices : batch.slots
      for (const slot of slots) if (slot.joined) orphaned.add(slot.entry.nodeId)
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
    for (const batch of [...this.disposedInstanced])
      if (batch.levelId === levelId) this.disposeBatch(batch.key, batch)
    for (const [key, batch] of this.batches)
      if (batch.levelId === levelId) this.disposeBatch(key, batch)
  }
  disposeAll() {
    for (const batch of [...this.disposedInstanced]) this.disposeBatch(batch.key, batch)
    for (const [key, batch] of this.batches) this.disposeBatch(key, batch)
  }
  stats() {
    let merged = 0
    let instanced = 0
    for (const batch of this.batches.values()) {
      if (!batch.mesh.visible) continue
      merged++
      if (batch.kind === 'instanced') instanced++
    }
    return {
      merged,
      instanced,
      batches: this.batches.size + this.disposedInstanced.size,
      instances: this.instances,
      nodes: this.members.size,
      ...this.counters,
    }
  }

  private disposeBatch(key: string, batch: BatchContainer) {
    const slots = batch.kind === 'merged' ? [...batch.slices] : [...batch.slots]
    for (const slot of slots) {
      if (slot.joined) this.release(slot.entry.nodeId)
      this.removeSlot(slot)
    }
    this.dirty.delete(batch)
    batch.mesh.removeFromParent()
    if (batch.kind === 'merged') {
      batch.mesh.geometry.dispose()
    } else {
      this.disposedInstanced.delete(batch)
      batch.geometry.removeEventListener('dispose', batch.onGeometryDispose)
      batch.mesh.dispose()
    }
    if (this.batches.get(key) === batch) this.batches.delete(key)
  }
}
