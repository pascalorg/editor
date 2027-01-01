import {
  Box3,
  BufferAttribute,
  BufferGeometry,
  InstancedMesh,
  Matrix4,
  Mesh,
  Sphere,
  StaticDrawUsage,
  Vector3,
} from 'three'
import { splitRanges } from './grouped'
import { bakeAttribute } from './static-meshes'
import type { BatchEntry } from './types'

/** The buffers of one merged draw: what a slice occupies in them and how it is written. */

export type Batch = {
  key: string
  mesh: Mesh & { instanceCount: number }
  levelId: string
  slices: Set<Slice>
  // Dense repeats borrow the immutable source shape and compact only visible matrices.
  active?: Slice[]
  vertexCapacity: number
  vertexTail: number
  indexCapacity: number
  indexTail: number
  cachedIndices: number
  deadBytes: number
  emptySince: number | null
  /** Set while the drawable is in the scene; a regrown drawable is watched afresh. */
  unwatchIsolation?: () => void
}
export type Slice = {
  batch: Batch
  entry: BatchEntry
  matrix: Matrix4
  stamp: string
  vertexStart: number
  vertices: number
  indexStart: number
  indices: Uint32Array
  bounds: Box3
  joined: boolean
  visible: boolean
  /** Its place in the `nodeIds` and `subIds` of an addressed batch, and in its vertices. */
  entity: number
}

/** Tells the vertices of an addressed batch apart: the ID pass reads it as a row of `nodeIds`. */
export const ENTITY_ATTRIBUTE = 'pascalEntity'

/** Answers for a member of an addressed batch only while the batch draws in its place. */
export function addressSlice({ batch, entry, entity, joined }: Slice) {
  const { nodeIds, subIds } = batch.mesh.userData
  if (!nodeIds) return
  if (joined) {
    nodeIds[entity] = entry.nodeId
    subIds[entity] = entry.subId
  } else {
    delete nodeIds[entity]
    delete subIds[entity]
  }
}

export function writeEntity(slice: Slice, { attributes }: BufferGeometry) {
  const target = attributes[ENTITY_ATTRIBUTE] as BufferAttribute | undefined
  target?.array.fill(slice.entity, slice.vertexStart, slice.vertexStart + slice.vertices)
}

export function indexCount(geometry: BufferGeometry) {
  const available = geometry.index?.count ?? geometry.getAttribute('position').count
  return (
    3 *
    Math.floor(
      Math.max(0, Math.min(available - geometry.drawRange.start, geometry.drawRange.count)) / 3,
    )
  )
}

function writeInstance(slice: Slice) {
  const { batch } = slice
  const mesh = batch.mesh as InstancedMesh & { instanceCount: number }
  const active = batch.active!
  const slot = slice.visible ? active.length : slice.indexStart
  if (slice.visible) active.push(slice)
  else {
    const last = active.pop()!
    if (last !== slice) active[slot] = last
  }
  mesh.count = active.length
  const moved = active[slot]
  if (!moved) return
  moved.indexStart = slot
  mesh.setMatrixAt(slot, moved.matrix)
  mesh.instanceMatrix.needsUpdate = true
}

export function writeIndices(slice: Slice) {
  if (slice.batch.active) return writeInstance(slice)
  const index = slice.batch.mesh.geometry.index!
  const { indices, indexStart } = slice
  if (slice.visible) index.array.set(indices, indexStart)
  else index.array.fill(0, indexStart, indexStart + indices.length)
  index.addUpdateRange(indexStart, indices.length)
  index.needsUpdate = true
}

export function show(slice: Slice, visible: boolean, bumpBatchVersion = true) {
  if (slice.visible === visible) return
  slice.visible = visible
  const { mesh } = slice.batch
  mesh.userData.visibleSlices += visible ? 1 : -1
  mesh.visible = mesh.userData.visibleSlices > 0
  // These containers are indexed Mesh or InstancedMesh. Eye masks need real
  // index/matrix uploads, but never change authored content or Three's private
  // BatchedMesh draw-list flags and textures.
  if (bumpBatchVersion) mesh.userData.batchVersion++
  writeIndices(slice)
}

export function bake(slice: Slice, destination: BufferGeometry) {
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
  return bytes
}

export function updateBounds(batch: Batch) {
  const geometry = batch.mesh instanceof InstancedMesh ? batch.mesh : batch.mesh.geometry
  geometry.boundingBox ??= new Box3()
  geometry.boundingSphere ??= new Sphere()
  const box = geometry.boundingBox
  box.makeEmpty()
  for (const slice of batch.active ?? batch.slices) if (slice.visible) box.union(slice.bounds)
  box.getBoundingSphere(geometry.boundingSphere)
}

export function createBatch(entry: BatchEntry, key: string, capacity = 0): Batch {
  const drawable = capacity
    ? new InstancedMesh(entry.geometry, entry.material, capacity)
    : new Mesh(new BufferGeometry(), entry.material)
  if (drawable instanceof InstancedMesh) {
    drawable.instanceMatrix.setUsage(StaticDrawUsage)
    drawable.count = 0
    // The geometry is the borrowed shape. Only the draw owns the placement bounds.
    drawable.boundingBox = new Box3()
    drawable.boundingSphere = new Sphere()
  }
  const mesh = Object.assign(drawable, { instanceCount: 0 })
  const active: Slice[] | undefined = capacity ? [] : undefined
  mesh.name = 'item-batch'
  mesh.userData = {
    nodeBatch: true,
    glbBatch: true,
    pascalExport: 'strip',
    shadowBoundsSource: false,
    batchVersion: 0,
    visibleSlices: 0,
  }
  mesh.renderOrder = entry.renderOrder ?? 0
  mesh.userData.roomId = entry.roomId
  mesh.userData.linkedVisualBatch = entry.linkedVisual
  if (entry.subId !== undefined && !capacity)
    Object.assign(mesh.userData, { nodeIds: [], subIds: [] })
  mesh.castShadow = entry.castShadow
  mesh.receiveShadow = entry.receiveShadow
  mesh.matrixAutoUpdate = false
  mesh.visible = false
  mesh.raycast = () => {}
  const slices = new Set<Slice>()
  if (active) {
    Object.defineProperty(mesh.userData, 'subIds', {
      get: () => active.map(({ entry }) => entry.subId ?? entry.nodeId),
    })
    Object.defineProperty(mesh.userData, 'instanceOwners', {
      get: () =>
        active.map(({ entry }) => ({
          nodeId: entry.nodeId,
          address: entry.subId ?? entry.nodeId,
          partId: String(entry.mesh.userData.slotId ?? entry.partIndex ?? entry.nodeId),
        })),
    })
  }
  Object.defineProperty(mesh.userData, 'templateNodeIds', {
    get: () => [
      ...new Set(
        Array.from(active ?? slices)
          .filter((s) => s.visible && s.joined)
          .map((s) => s.entry.nodeId),
      ),
    ],
  })
  // Linked templates request the current face map once when a page changes.
  Object.defineProperty(mesh.userData, 'templateRanges', {
    get: () =>
      Array.from(slices)
        .filter((s) => s.visible && s.joined)
        .flatMap(({ entry, indexStart, indices }) => {
          let start = indexStart
          const ranges = splitRanges.get(entry.geometry) ?? [
            { start: entry.geometry.drawRange.start, count: indices.length },
          ]
          return ranges.map(({ start: sourceStart, count }) => {
            const range = {
              start,
              count,
              sourceStart,
              nodeId: entry.nodeId,
              address: entry.subId ?? entry.nodeId,
              partId: String(entry.mesh.userData.slotId ?? entry.partIndex ?? entry.nodeId),
            }
            start += count
            return range
          })
        }),
  })
  return {
    key,
    mesh,
    levelId: entry.levelId,
    slices,
    active,
    deadBytes: 0,
    emptySince: null,
    vertexCapacity: 0,
    vertexTail: 1,
    indexCapacity: 0,
    indexTail: 0,
    cachedIndices: 0,
  }
}

export type Slot = {
  entry: BatchEntry
  previous?: Slice
  stamp: string
  vertices: number
  count: number
  modified: boolean
}

export function fitsReservation(slot: Slot) {
  return slot.previous?.vertices === slot.vertices && slot.previous.indices.length === slot.count
}

const axisX = new Vector3()
const axisY = new Vector3()
const axisZ = new Vector3()

// Three's instanced normal transform assumes orthogonal axes. A rotated
// descendant under a non-uniformly scaled host can introduce shear.
export function canInstance(matrix: Matrix4) {
  if (!(matrix.determinant() > 0)) return false
  matrix.extractBasis(axisX, axisY, axisZ)
  axisX.normalize()
  axisY.normalize()
  axisZ.normalize()
  return (
    Math.abs(axisX.dot(axisY)) < 1e-6 &&
    Math.abs(axisX.dot(axisZ)) < 1e-6 &&
    Math.abs(axisY.dot(axisZ)) < 1e-6
  )
}

export function instanceCapacity(count: number) {
  return Math.max(32, 2 ** Math.ceil(Math.log2(count)))
}

export function grownCapacity(needed: number, floor: number, expanding: boolean) {
  // Large immutable waves must not upload another 50–100% of empty storage.
  // Keep the append floor for streamed small meshes and a bounded tail above it.
  // Once a wave proves it is streaming, grow geometrically instead of
  // rebuilding the full atlas for every fixed-size chunk.
  const extra = Math.ceil(needed / 4)
  return Math.max(floor, needed + (expanding ? extra : Math.min(floor, extra)))
}

export function dimensions(batch: Batch) {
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

export function vertexBytes(source: BufferGeometry) {
  return Object.values(source.attributes).reduce((n, a) => n + 4 * a.itemSize, 0)
}

/** What a vertex of this entry takes in its batch, with the attributes that the batch adds. */
export function packedVertexBytes({ geometry, emitter, subId }: BatchEntry) {
  return vertexBytes(geometry) + (emitter ? 16 : 0) + (subId === undefined ? 0 : 4)
}

export function allocateAttributes(source: BufferGeometry, vertices: number) {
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

export function stageSlice(
  batch: Batch,
  slot: Slot,
  vertexStart: number,
  indexStart: number,
  visible: boolean,
  entity = 0,
): Slice {
  return {
    batch,
    entry: slot.entry,
    stamp: slot.stamp,
    vertices: slot.vertices,
    indices: new Uint32Array(slot.count),
    vertexStart,
    indexStart,
    visible,
    joined: true,
    bounds: new Box3(),
    matrix: new Matrix4(),
    entity,
  }
}

export function warnSpill(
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

const STAGED_BASE_VERSION = Symbol.for('pascal.stagedAttributeBaseVersion')
const STAGED_LAST_VERSION = Symbol.for('pascal.stagedAttributeLastVersion')

type StagedAttribute = BufferAttribute & Record<symbol, unknown>

/** Writes into live buffers that three has not been told about: it copies only what is marked. */
export class RangeQueue {
  private readonly ranges: { target: BufferAttribute; start: number; count: number }[] = []
  private readonly staged = new Set<StagedAttribute>()

  add(target: BufferAttribute, start: number, count: number) {
    if (count) this.ranges.push({ target, start, count })
  }

  addVertices({ attributes }: BufferGeometry, start: number, count: number) {
    for (const target of Object.values(attributes) as BufferAttribute[])
      this.add(target, start * target.itemSize, count * target.itemSize)
  }

  /**
   * Marks at most `room` bytes for the next copy. Returns whether more ranges still remain for a
   * later frame. When `staged` is true, records the pre-upload version on each touched attribute
   * so shadow/linked watchers ignore unpublished tail writes until {@link publish} runs at commit.
   */
  mark(room: number, staged = false): boolean {
    let left = Math.floor(room / 4)
    while (left > 0 && this.ranges.length) {
      const range = this.ranges.at(-1)!
      const count = Math.min(left, range.count)
      const target = range.target as StagedAttribute
      if (staged) {
        if (target[STAGED_LAST_VERSION] !== target.version) {
          target[STAGED_BASE_VERSION] = target.version
        }
        this.staged.add(target)
      }
      target.addUpdateRange(range.start, count)
      target.needsUpdate = true
      if (staged) target[STAGED_LAST_VERSION] = target.version
      range.start += count
      range.count -= count
      left -= count
      if (!range.count) this.ranges.pop()
    }
    return this.ranges.length > 0
  }

  /** Clears staged-upload markers and flushes any remaining ranges at commit. */
  publish(): void {
    for (const target of this.staged) {
      delete target[STAGED_BASE_VERSION]
      delete target[STAGED_LAST_VERSION]
    }
    this.staged.clear()
    this.mark(Number.POSITIVE_INFINITY, false)
  }
}
