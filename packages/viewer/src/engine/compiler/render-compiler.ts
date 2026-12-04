import type { Revision } from '@pascal-app/core/document'
import type { PlainMeshPart } from '@pascal-app/core/geometry'
import {
  BatchedMesh,
  Box3,
  BufferAttribute,
  BufferGeometry,
  Group,
  InstancedMesh,
  type Intersection,
  Matrix4,
  Mesh,
  type Raycaster,
  Vector3,
} from 'three'
import { acceleratedRaycast, MeshBVH } from 'three-mesh-bvh'
import { CompilerIdentityTable } from './identity'
import { type MergedRange, mergePage } from './merged-page'
import type { CompilerPatch, CompilerPrimitive, CompilerSlot } from './types'

const CELL_SIZE = 32
const PAGE_SIZE = 512
const PAGE_VERTICES = 131072
const scratch = new Vector3()
const local = new Matrix4()

type Shape = { geometry: BufferGeometry; users: number; bvh: boolean }
type Cell = { group: Group; bounds: Box3; pages: Set<number> }
type Page = {
  ranges?: Map<string, MergedRange>
  id: number
  bucket: string
  cell: Cell
  entries: Map<string, CompilerPrimitive>
  mesh: BatchedMesh | Mesh
  bounds: Box3
}

function bounds(part: PlainMeshPart, matrix: Matrix4): Box3 {
  return new Box3(
    new Vector3(...part.bounds.slice(0, 3)),
    new Vector3(...part.bounds.slice(3)),
  ).applyMatrix4(matrix)
}
function separate(entry: CompilerPrimitive): boolean {
  return !!(
    entry.animated ||
    entry.part.mutable ||
    entry.material.transparent ||
    (entry.material as { transmission?: number }).transmission
  )
}
function cellKey(entry: CompilerPrimitive): string {
  scratch.setFromMatrixPosition(entry.matrix)
  return `${entry.storeyId}:${Math.floor(scratch.x / CELL_SIZE)}:${Math.floor(scratch.z / CELL_SIZE)}`
}
function bucketKey(entry: CompilerPrimitive): string {
  const p = entry.part
  return `${cellKey(entry)}:${entry.material.uuid}:${!!p.uvs}:${!!p.uvs2}:${!!p.colors}:${!!p.indices}:${!!p.castShadow}:${!!p.receiveShadow}:${p.renderOrder ?? 0}:${separate(entry) ? entry.key : entry.repeated ? entry.geometryHash : 'unique'}`
}

/** Synchronous, bounded compilation. No source meshes are retained for opaque geometry. */
export class RenderCompiler {
  readonly islandNodes = new Set<string>()
  private ownershipVersion = 0
  private readonly ownershipListeners = new Set<() => void>()
  readonly subscribeOwnership = (listener: () => void) => {
    this.ownershipListeners.add(listener)
    return () => {
      this.ownershipListeners.delete(listener)
    }
  }
  readonly readOwnership = () => this.ownershipVersion
  setIslandNode(id: string): void {
    if (this.islandNodes.has(id)) return
    this.islandNodes.add(id)
    this.notifyOwnership()
  }
  notifyOwnership(): void {
    this.ownershipVersion++
    for (const listener of this.ownershipListeners) listener()
  }
  readonly identity = new CompilerIdentityTable()
  readonly storeys = new Map<string, Group>()
  readonly cells = new Map<string, Cell>()
  readonly pages = new Map<number, Page>()
  readonly stats = { rebuiltPages: 0, matrixWrites: 0, rejectedResults: 0 }
  private readonly unusedShapes = new Set<string>()
  private readonly shapes = new Map<string, Shape>()
  private readonly buckets = new Map<string, Set<number>>()
  private readonly previewMeshes = new Map<
    string,
    { mesh: InstancedMesh; pageId: number; indices: Uint16Array | Uint32Array; start: number }
  >()
  private readonly previews = new Map<string, Matrix4>()
  private readonly pickingSuppressions = new Map<string, number>()
  private revision: Revision = { epoch: '', sequence: 0 }
  private nextPage = 0

  constructor(readonly root: Group) {
    root.raycast = (raycaster, hits) => {
      hits.push(...this.pick(raycaster))
      return false
    }
  }

  expectRevision(revision: Revision): void {
    this.revision = revision
  }

  private shape(entry: CompilerPrimitive): Shape {
    let shape = this.shapes.get(entry.geometryHash)
    if (shape) return shape
    const p = entry.part
    const geometry = new BufferGeometry()
    geometry.setAttribute('position', new BufferAttribute(p.positions.slice(), 3))
    geometry.setAttribute('normal', new BufferAttribute(p.normals.slice(), 3))
    if (p.uvs) geometry.setAttribute('uv', new BufferAttribute(p.uvs.slice(), 2))
    if (p.uvs2) geometry.setAttribute('uv2', new BufferAttribute(p.uvs2.slice(), 2))
    if (p.colors) geometry.setAttribute('color', new BufferAttribute(p.colors.slice(), 3))
    if (p.indices) geometry.setIndex(new BufferAttribute(p.indices.slice(), 1))
    geometry.boundingBox = bounds(p, new Matrix4())
    geometry.computeBoundingSphere()
    geometry.userData = { ...p.geometryMetadata, pickRanges: p.pickRanges }
    shape = { geometry, users: 0, bvh: false }
    this.shapes.set(entry.geometryHash, shape)
    this.unusedShapes.add(entry.geometryHash)
    return shape
  }

  private cell(entry: CompilerPrimitive): Cell {
    const key = cellKey(entry)
    let cell = this.cells.get(key)
    if (cell) return cell
    let storey = this.storeys.get(entry.storeyId)
    if (!storey) {
      storey = new Group()
      storey.name = `compiled-storey:${entry.storeyId}`
      this.storeys.set(entry.storeyId, storey)
      this.root.add(storey)
    }
    const group = new Group()
    group.name = `compiled-cell:${key}`
    storey.add(group)
    cell = { group, pages: new Set(), bounds: new Box3() }
    this.cells.set(key, cell)
    return cell
  }

  private buildPage(id: number, entries: Map<string, CompilerPrimitive>): Page {
    const first = entries.values().next().value!
    const cell = this.cell(first)
    const shapes = new Map<string, BufferGeometry>()
    let vertices = 0,
      indices = 0
    for (const entry of entries.values()) {
      if (shapes.has(entry.geometryHash)) continue
      const geometry = this.shape(entry).geometry
      shapes.set(entry.geometryHash, geometry)
      vertices += geometry.getAttribute('position').count
      indices += geometry.index?.count ?? 0
    }
    const merged =
      !separate(first) && !first.repeated
        ? mergePage(entries, (entry) => this.shape(entry).geometry)
        : undefined
    const mesh =
      merged?.mesh ??
      (separate(first)
        ? new Mesh(this.shape(first).geometry, first.material)
        : new BatchedMesh(Math.max(1, entries.size), vertices, indices, first.material))
    mesh.name = 'compiled-page'
    mesh.castShadow = first.part.castShadow ?? false
    mesh.receiveShadow = first.part.receiveShadow ?? false
    mesh.renderOrder = first.part.renderOrder ?? 0
    mesh.frustumCulled = false
    mesh.userData = { pageId: id, nodeIds: [], subIds: [], compilerMerged: !!merged }
    const pageBounds = new Box3()
    const geometries = new Map<string, number>()
    let mergedInstance = 0
    for (const entry of entries.values()) {
      let instance = merged ? mergedInstance++ : 0
      const matrix = this.previews.get(entry.key) ?? entry.matrix
      if (mesh instanceof BatchedMesh) {
        let geometryId = geometries.get(entry.geometryHash)
        if (geometryId === undefined) {
          geometryId = mesh.addGeometry(shapes.get(entry.geometryHash)!)
          geometries.set(entry.geometryHash, geometryId)
        }
        instance = mesh.addInstance(geometryId)
        mesh.setMatrixAt(instance, matrix)
        mesh.setVisibleAt(instance, entry.part.visible !== false)
      } else if (!merged) {
        mesh.matrixAutoUpdate = false
        mesh.matrix.copy(matrix)
        mesh.visible = entry.part.visible !== false
      }
      mesh.userData.nodeIds[instance] = entry.nodeId
      mesh.userData.subIds[instance] = entry.address
      pageBounds.union(bounds(entry.part, matrix))
    }
    // Exact semantic rays run through cells and cached source BVHs, never the merged atlas.
    mesh.raycast = () => {}
    return {
      id,
      bucket: bucketKey(first),
      cell,
      entries,
      mesh,
      bounds: pageBounds,
      ranges: merged?.ranges,
    }
  }

  /** Prepare every affected page before publishing any GPU or identity replacement. */
  apply(patch: CompilerPatch): boolean {
    if (
      patch.revision.epoch !== this.revision.epoch ||
      patch.revision.sequence !== this.revision.sequence
    ) {
      this.stats.rejectedResults++
      return false
    }
    for (const { part, matrix } of patch.upsert) {
      if (
        part.positions.length % 3 ||
        part.normals.length !== part.positions.length ||
        (part.uvs && part.uvs.length !== (part.positions.length / 3) * 2) ||
        (part.uvs2 && part.uvs2.length !== (part.positions.length / 3) * 2) ||
        (part.colors && part.colors.length !== part.positions.length) ||
        matrix.elements.some((value) => !Number.isFinite(value))
      )
        throw new Error('Invalid compiler primitive buffers or transform')
    }
    this.stats.rebuiltPages = 0
    const multiplicity = new Map<string, number>()
    for (const entry of patch.upsert)
      if (!separate(entry))
        multiplicity.set(entry.geometryHash, (multiplicity.get(entry.geometryHash) ?? 0) + 1)
    const entries = patch.upsert.map((entry) => {
      const previous = this.identity.slots.get(entry.key)?.primitive
      const users =
        (this.shapes.get(entry.geometryHash)?.users ?? 0) -
        (previous?.geometryHash === entry.geometryHash ? 1 : 0)
      return { ...entry, repeated: (multiplicity.get(entry.geometryHash) ?? 0) + users > 1 }
    })
    const changed = new Map<number, Map<string, CompilerPrimitive>>()
    const stagedBuckets = new Map<string, Set<number>>()
    const editPage = (id: number) => {
      let entries = changed.get(id)
      if (!entries) {
        entries = new Map(this.pages.get(id)?.entries)
        changed.set(id, entries)
      }
      return entries
    }
    const remove = (key: string) => {
      const slot = this.identity.slots.get(key)
      if (slot) editPage(slot.pageId).delete(key)
    }
    for (const key of patch.remove ?? []) remove(key)
    for (const entry of entries) {
      const old = this.identity.slots.get(entry.key)
      const bucket = bucketKey(entry)
      if (old && this.pages.get(old.pageId)?.bucket === bucket) {
        editPage(old.pageId).set(entry.key, entry)
        continue
      }
      remove(entry.key)
      let candidates = stagedBuckets.get(bucket)
      if (!candidates) {
        candidates = new Set(this.buckets.get(bucket))
        stagedBuckets.set(bucket, candidates)
      }
      let target: number | undefined
      for (const id of candidates) {
        const entries = changed.get(id) ?? this.pages.get(id)!.entries
        if (entries.size >= PAGE_SIZE || separate(entry)) continue
        // Bound unique buffers as well as instance count. Repeats share one geometry allocation.
        const unique = new Map(
          [...entries.values()].map((e) => [e.geometryHash, e.part.positions.length / 3]),
        )
        unique.set(entry.geometryHash, entry.part.positions.length / 3)
        if ([...unique.values()].reduce((a, b) => a + b, 0) <= PAGE_VERTICES) {
          target = id
          break
        }
      }
      if (target === undefined) {
        target = this.nextPage++
        candidates.add(target)
        changed.set(target, new Map())
      }
      editPage(target).set(entry.key, entry)
    }
    const replacements = new Map<number, Page>()
    try {
      for (const [id, entries] of changed)
        if (entries.size) replacements.set(id, this.buildPage(id, entries))
    } catch (error) {
      for (const page of replacements.values()) {
        if (page.mesh instanceof BatchedMesh) page.mesh.dispose()
        else if (page.ranges) page.mesh.geometry.dispose()
      }
      this.collectShapes()
      throw error
    }
    const proxies = new Map<string, Mesh>()
    for (const id of changed.keys()) {
      const old = this.pages.get(id)
      if (!old) continue
      for (const key of old.entries.keys()) this.removePreviewMesh(key)
      old.mesh.removeFromParent()
      old.cell.pages.delete(id)
      this.buckets.get(old.bucket)?.delete(id)
      for (const [key, entry] of old.entries) {
        const proxy = this.identity.slots.get(key)?.proxy
        if (proxy) {
          proxy.visible = false
          proxies.set(key, proxy)
        }
        this.identity.delete(key)
        if (--this.shapes.get(entry.geometryHash)!.users === 0)
          this.unusedShapes.add(entry.geometryHash)
      }
      if (old.mesh instanceof BatchedMesh) old.mesh.dispose()
      else if (old.ranges) old.mesh.geometry.dispose()
      this.pages.delete(id)
    }
    for (const [id, page] of replacements) {
      this.pages.set(id, page)
      page.cell.pages.add(id)
      page.cell.group.add(page.mesh)
      page.cell.bounds.union(page.bounds)
      let bucket = this.buckets.get(page.bucket)
      if (!bucket) {
        bucket = new Set()
        this.buckets.set(page.bucket, bucket)
      }
      bucket.add(id)
      let instanceId = 0
      for (const [key, primitive] of page.entries) {
        this.shapes.get(primitive.geometryHash)!.users++
        this.unusedShapes.delete(primitive.geometryHash)
        const slot = { pageId: id, instanceId: instanceId++, primitive, proxy: proxies.get(key) }
        this.identity.set(key, slot)
        if (slot.proxy) {
          slot.proxy.visible = true
          this.proxy(slot)
        }
      }
    }
    this.stats.rebuiltPages = replacements.size
    for (const [key, cell] of this.cells)
      if (!cell.pages.size) {
        cell.group.removeFromParent()
        this.cells.delete(key)
      }
    for (const [key, storey] of this.storeys)
      if (!storey.children.length) {
        storey.removeFromParent()
        this.storeys.delete(key)
      }
    for (const key of this.previews.keys())
      if (!this.identity.slots.has(key)) this.previews.delete(key)
    for (const [key, matrix] of this.previews) this.preview(key, matrix)
    this.collectShapes()
    return true
  }

  /** Transient poses change only matrix textures. Page membership stays fixed until commit. */
  preview(key: string, matrix: Matrix4 | null): void {
    const slot = this.identity.slots.get(key)
    if (!slot) return
    if (matrix) this.previews.set(key, matrix.clone())
    else this.previews.delete(key)
    const pose = matrix ?? slot.primitive.matrix
    const page = this.pages.get(slot.pageId)!
    if (page.ranges) {
      let preview = this.previewMeshes.get(key)
      const index = page.mesh.geometry.index!
      if (!matrix) {
        if (preview) {
          index.array.set(preview.indices, preview.start)
          index.addUpdateRange(preview.start, preview.indices.length)
          index.needsUpdate = true
          this.removePreviewMesh(key)
        }
      } else {
        if (!preview) {
          const range = page.ranges.get(key)!
          const mesh = new InstancedMesh(
            this.shape(slot.primitive).geometry,
            slot.primitive.material,
            1,
          )
          mesh.frustumCulled = false
          mesh.castShadow = page.mesh.castShadow
          mesh.receiveShadow = page.mesh.receiveShadow
          mesh.raycast = () => {}
          mesh.userData = { nodeIds: [slot.primitive.nodeId], subIds: [slot.primitive.address] }
          page.cell.group.add(mesh)
          preview = {
            mesh,
            pageId: page.id,
            indices: index.array.slice(range.start, range.start + range.count) as
              | Uint16Array
              | Uint32Array,
            start: range.start,
          }
          this.previewMeshes.set(key, preview)
          index.array.fill(0, range.start, range.start + range.count)
          index.addUpdateRange(range.start, range.count)
          index.needsUpdate = true
        }
        preview.mesh.setMatrixAt(0, pose)
        preview.mesh.instanceMatrix.addUpdateRange(0, 16)
        preview.mesh.instanceMatrix.needsUpdate = true
      }
    } else if (page.mesh instanceof BatchedMesh) page.mesh.setMatrixAt(slot.instanceId, pose)
    else {
      page.mesh.matrix.copy(pose)
      page.mesh.matrixWorldNeedsUpdate = true
    }
    // Conservative expansion keeps a preview crossing a cell boundary pickable immediately.
    page.cell.bounds.union(bounds(slot.primitive.part, pose))
    if (slot.proxy) this.proxy(slot)
    this.stats.matrixWrites++
  }

  proxy(slot: CompilerSlot): Mesh {
    const { primitive } = slot
    const shape = this.shape(primitive)
    if (!slot.proxy) {
      const proxy = new Mesh(shape.geometry, primitive.material)
      proxy.matrixAutoUpdate = false
      proxy.matrixWorldAutoUpdate = false
      proxy.userData = {
        ...primitive.part.metadata,
        nodeId: primitive.nodeId,
        subId: primitive.address,
        partId: primitive.part.partId,
        slotId: primitive.part.metadata?.slotId ?? primitive.part.materialSlot,
        pickRanges: primitive.part.pickRanges,
      }
      proxy.parent = this.root
      slot.proxy = proxy
    }
    slot.proxy.geometry = shape.geometry
    slot.proxy.material = primitive.material
    slot.proxy.userData.slotId = primitive.part.metadata?.slotId ?? primitive.part.materialSlot
    slot.proxy.matrix.copy(this.previews.get(primitive.key) ?? primitive.matrix)
    const group = this.pages.get(slot.pageId)!.cell.group
    group.updateWorldMatrix(true, false)
    slot.proxy.matrixWorld.multiplyMatrices(group.matrixWorld, slot.proxy.matrix)
    return slot.proxy
  }

  outline(id: string): Mesh[] {
    const keys = this.identity.addresses.get(id) ?? this.identity.nodes.get(id)
    return keys ? [...keys].map((key) => this.proxy(this.identity.slots.get(key)!)) : []
  }

  suppressPicking(nodeId: string): () => void {
    this.pickingSuppressions.set(nodeId, (this.pickingSuppressions.get(nodeId) ?? 0) + 1)
    let restored = false
    return () => {
      if (restored) return
      restored = true
      const remaining = (this.pickingSuppressions.get(nodeId) ?? 1) - 1
      if (remaining > 0) this.pickingSuppressions.set(nodeId, remaining)
      else this.pickingSuppressions.delete(nodeId)
    }
  }

  pick(raycaster: Raycaster): Intersection[] {
    const hits: Intersection[] = []
    this.root.updateWorldMatrix(true, true)
    for (const cell of this.cells.values()) {
      if (
        !cell.group.visible ||
        !cell.group.parent?.visible ||
        !raycaster.ray.intersectsBox(cell.bounds.clone().applyMatrix4(cell.group.matrixWorld))
      )
        continue
      for (const pageId of cell.pages) {
        const page = this.pages.get(pageId)!
        if (!page.mesh.visible || !page.mesh.layers.test(raycaster.layers)) continue
        for (const [key, entry] of page.entries) {
          if (entry.part.visible === false || this.pickingSuppressions.has(entry.nodeId)) continue
          local.copy(this.previews.get(key) ?? entry.matrix).premultiply(cell.group.matrixWorld)
          if (!raycaster.ray.intersectsBox(bounds(entry.part, local))) continue
          const shape = this.shape(entry)
          if (!shape.bvh) {
            shape.geometry.boundsTree = new MeshBVH(shape.geometry, { indirect: true })
            shape.bvh = true
          }
          const proxy = this.proxy(this.identity.slots.get(key)!)
          acceleratedRaycast.call(proxy, raycaster, hits)
        }
      }
    }
    return hits.sort((a, b) => a.distance - b.distance)
  }

  private removePreviewMesh(key: string): void {
    const preview = this.previewMeshes.get(key)
    if (!preview) return
    preview.mesh.removeFromParent()
    preview.mesh.dispose()
    this.previewMeshes.delete(key)
  }

  private collectShapes(): void {
    for (const hash of this.unusedShapes) {
      const shape = this.shapes.get(hash)
      if (shape && !shape.users) {
        shape.geometry.dispose()
        this.shapes.delete(hash)
      }
    }
    this.unusedShapes.clear()
  }

  clear(): void {
    for (const key of this.previewMeshes.keys()) this.removePreviewMesh(key)
    for (const page of this.pages.values()) {
      if (page.mesh instanceof BatchedMesh) page.mesh.dispose()
      else if (page.ranges) page.mesh.geometry.dispose()
    }
    for (const shape of this.shapes.values()) shape.geometry.dispose()
    this.root.clear()
    this.pages.clear()
    this.cells.clear()
    this.storeys.clear()
    this.buckets.clear()
    this.shapes.clear()
    this.unusedShapes.clear()
    this.previews.clear()
    this.identity.clear()
  }
}
