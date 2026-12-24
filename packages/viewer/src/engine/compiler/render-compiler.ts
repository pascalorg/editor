import type { Revision } from '@pascal-app/core/document'
import type { PlainMeshPart } from '@pascal-app/core/geometry'
import {
  BatchedMesh,
  Box3,
  BufferAttribute,
  BufferGeometry,
  type Camera,
  Color,
  Frustum,
  Group,
  InstancedMesh,
  type Intersection,
  type Light,
  type LightShadow,
  type Material,
  Matrix4,
  Mesh,
  Object3D,
  type Raycaster,
  Sphere,
  Vector3,
} from 'three'
import { acceleratedRaycast, MeshBVH } from 'three-mesh-bvh'
import { markHighlight, tintEmissive } from '../../lib/editor-highlight'
import { BATCHED_LAYER, SCENE_LAYER } from '../../lib/layers'
import { materialCastsShadow, opaqueShadowState } from '../../lib/material-shadow'
import { bindSurfaceDepth, surfaceHitOrder } from '../../lib/surface-depth'
import { yieldTask } from '../../lib/yield-task'
import { CompilerIdentityTable } from './identity'
import { type MergedRange, mergePage } from './merged-page'
import {
  mergedGeometry,
  type PageBuffers,
  type PageWorkerOutput,
  type PageWorkerRequest,
} from './page-worker'
import { trackCompiledGeometry } from './scene-geometry'
import { CompilerStandIn } from './stand-in'
import type { CompilerPatch, CompilerPrimitive, CompilerSceneRegistry, CompilerSlot } from './types'

/**
 * Cells bound float32 error (about 10 µm at 128 m) and give culling its granularity. Smaller cells
 * split spread-out rows into thousands of small pages: a draw and a pipeline build each, per pass.
 */
export const COMPILER_CELL_SIZE = 128
const CELL_SIZE = COMPILER_CELL_SIZE
const PAGE_SIZE = 512
const PAGE_VERTICES = 32768
/** CPU time one page-building task may take before yielding. */
const PAGE_TASK_MS = 6
const scratch = new Vector3()
const local = new Matrix4()

type Shape = { geometry: BufferGeometry; users: number; bvh: boolean }
type Cell = { group: Group; bounds: Box3; pages: Set<number> }
type Page = {
  splitCount: number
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
function cellOrigin(entry: CompilerPrimitive): [number, number, number] {
  return [
    Math.floor(entry.matrix.elements[12]! / CELL_SIZE) * CELL_SIZE,
    0,
    Math.floor(entry.matrix.elements[14]! / CELL_SIZE) * CELL_SIZE,
  ]
}
/**
 * Repeated shapes of one material share BatchedMesh pages (each holds several geometries, within
 * the instance and vertex bounds). The renderer builds a pipeline per BatchedMesh and pass, so a
 * page per shape hash made thousands of builds for an element scene.
 */
function bucketKey(entry: CompilerPrimitive): string {
  const p = entry.part
  return `${cellKey(entry)}:${entry.material.uuid}:${!!p.uvs}:${!!p.uvs2}:${!!p.colors}:${!!p.indices}:${!!p.castShadow}:${!!p.receiveShadow}:${p.renderOrder ?? 0}:${separate(entry) ? entry.key : entry.repeated ? 'repeated' : 'unique'}`
}

/** Cell-local pages retain semantic identity without source meshes for opaque geometry. */
export class RenderCompiler {
  registry?: CompilerSceneRegistry

  connectRegistry(registry: CompilerSceneRegistry): () => void {
    this.registry = registry
    for (const standIn of this.standIns.values()) standIn.register()
    return () => {
      if (this.registry === registry) this.registry = undefined
    }
  }

  private readonly storeyNodes = new Map<string, Set<string>>()
  private readonly nodeStoreys = new Map<string, Set<string>>()
  readonly standIns = new Map<string, CompilerStandIn>()
  private readonly nodeVisibility = new Map<string, { visible?: boolean; mask?: number }>()
  private readonly storeyVisibility = new Map<string, { visible?: boolean; mask?: number }>()
  private readonly shadowMaterials = new Map<string, string | null>()
  private readonly inspectionMaterials = new Map<string, Material>()
  private readonly overrides = new Map<string, Material>()
  private readonly tints = new Map<string, { color: number; amount: number }>()
  private readonly tintMaterials = new WeakMap<Material, Map<string, Material>>()
  readonly islandNodes = new Set<string>()
  readonly emptyNodes = new Set<string>()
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
  /**
   * Called when compiled geometry changes what shadow maps hold outside a publication (poses,
   * materials, visibility and layers). Pages are shadow-neutral to the frame walk, so the compiler reports them.
   */
  onShadowsChanged?: () => void
  private shadowChange = true
  /** Whether a publication since the last call changed what shadow maps hold; resets. */
  takeShadowChange(): boolean {
    const changed = this.shadowChange
    this.shadowChange = false
    return changed
  }
  private readonly unusedShapes = new Set<string>()
  private readonly shapes = new Map<string, Shape>()
  private readonly buckets = new Map<string, Set<number>>()
  private readonly previewMeshes = new Map<
    string,
    { mesh?: InstancedMesh; indices?: Uint16Array | Uint32Array; start?: number }
  >()
  private readonly previews = new Map<string, Matrix4>()
  private readonly pickingSuppressions = new Map<string, number>()
  private revision: Revision = { epoch: '', sequence: 0 }
  private nextPage = 0
  workers?: {
    readonly available?: boolean
    readonly ready?: boolean
    run(input: PageWorkerRequest): Promise<PageWorkerOutput>
  }

  constructor(readonly root: Group) {
    // The shared pick target must remain reachable while individual slots
    // change layers. Compiled page meshes do not raycast independently.
    root.userData.compilerRoot = true
    root.raycast = (raycaster, hits) => {
      hits.push(...this.pick(raycaster))
      return false
    }
  }

  /** Visibility is temporary: picking, bounds and cached-shadow tracking see authored state. */
  renderCulled<T>(
    camera: Camera,
    lights: readonly (Light & { shadow?: LightShadow })[],
    render: () => T,
  ): T {
    camera.updateWorldMatrix(true, false)
    const frustum = new Frustum().setFromProjectionMatrix(
      new Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
      camera.coordinateSystem,
      camera.reversedDepth,
    )
    const shadows: Frustum[] = []
    for (const light of lights) {
      if (!light.castShadow || light.intensity <= 0 || !light.shadow) continue
      // Point lights use six views. Until all six are available, keep their cells conservatively.
      if ('isPointLight' in light) return render()
      light.shadow.updateMatrices(light)
      shadows.push(light.shadow.getFrustum().clone())
    }
    const hidden: Group[] = []
    const worldBounds = new Box3()
    for (const cell of this.cells.values()) {
      const storey = cell.group.parent!
      if (!storey.visible || !cell.group.visible) continue
      worldBounds.copy(cell.bounds).applyMatrix4(storey.matrixWorld)
      if (frustum.intersectsBox(worldBounds)) continue
      if (shadows.some((shadow) => shadow.intersectsBox(worldBounds))) continue
      cell.group.visible = false
      hidden.push(cell.group)
    }
    try {
      return render()
    } finally {
      for (const group of hidden) group.visible = true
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
      storey.visible = this.storeyVisibility.get(entry.storeyId)?.visible !== false
      this.storeys.set(entry.storeyId, storey)
      this.root.add(storey)
    }
    const group = new Group()
    group.name = `compiled-cell:${key}`
    group.position.fromArray(cellOrigin(entry))
    group.updateMatrix()
    storey.add(group)
    cell = { group, pages: new Set(), bounds: new Box3() }
    this.cells.set(key, cell)
    return cell
  }

  private cellMatrix(cell: Cell, matrix: Matrix4): Matrix4 {
    const result = matrix.clone()
    result.elements[12]! -= cell.group.position.x
    result.elements[14]! -= cell.group.position.z
    return result
  }

  private buildPage(
    id: number,
    entries: Map<string, CompilerPrimitive>,
    buffers?: PageBuffers,
  ): Page {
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
    const merged = buffers
      ? { mesh: new Mesh(mergedGeometry(buffers), first.material), ranges: new Map(buffers.ranges) }
      : !separate(first) && !first.repeated
        ? mergePage(entries, (entry) => this.shape(entry).geometry, cell.group.position)
        : undefined
    const mesh =
      merged?.mesh ??
      (separate(first)
        ? new Mesh(this.shape(first).geometry, first.material)
        : new BatchedMesh(Math.max(1, entries.size), vertices, indices, first.material))
    bindSurfaceDepth(mesh, first.material)
    mesh.name = 'compiled-page'
    mesh.castShadow = (first.part.castShadow ?? false) && materialCastsShadow(first.material)
    mesh.receiveShadow = first.part.receiveShadow ?? false
    mesh.renderOrder = first.part.renderOrder ?? 0
    mesh.frustumCulled = true
    mesh.userData = {
      pageId: id,
      nodeIds: [],
      subIds: [],
      compilerMerged: !!merged,
      compilerPage: true,
      pascalExport: 'strip',
      // The compiler reports its pages' shadow changes itself (`onShadowsChanged`, publication).
      shadowNeutral: true,
    }
    const pageBounds = new Box3()
    const geometries = new Map<string, number>()
    let mergedInstance = 0
    try {
      for (const entry of entries.values()) {
        let instance = merged ? mergedInstance++ : 0
        const matrix = this.displayPose(entry)
        if (mesh instanceof BatchedMesh) {
          let geometryId = geometries.get(entry.geometryHash)
          if (geometryId === undefined) {
            geometryId = mesh.addGeometry(shapes.get(entry.geometryHash)!)
            geometries.set(entry.geometryHash, geometryId)
          }
          instance = mesh.addInstance(geometryId)
          mesh.setMatrixAt(instance, this.cellMatrix(cell, matrix))
          mesh.setVisibleAt(instance, entry.part.visible !== false)
        } else if (!merged) {
          mesh.matrixAutoUpdate = false
          mesh.matrix.copy(this.cellMatrix(cell, matrix))
          mesh.visible = entry.part.visible !== false
        }
        mesh.userData.nodeIds[instance] = entry.nodeId
        mesh.userData.subIds[instance] = entry.address
        pageBounds.union(bounds(entry.part, matrix))
      }
    } catch (error) {
      if (mesh instanceof BatchedMesh) mesh.dispose()
      else if (merged) mesh.geometry.dispose()
      throw error
    }
    if (mesh instanceof BatchedMesh) {
      mesh.boundingSphere = pageBounds.getBoundingSphere(new Sphere())
      mesh.boundingSphere.center.sub(cell.group.position)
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
      splitCount: 0,
      ranges: merged?.ranges,
    }
  }

  /** Prepare every affected page before publishing any GPU or identity replacement. */
  private stagePatch(patch: CompilerPatch): Map<number, Map<string, CompilerPrimitive>> | null {
    if (
      patch.revision.epoch !== this.revision.epoch ||
      patch.revision.sequence !== this.revision.sequence
    ) {
      this.stats.rejectedResults++
      return null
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
    const occupancy = new Map<number, { hashes: Set<string>; vertices: number }>()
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
      if (slot) {
        editPage(slot.pageId).delete(key)
        occupancy.delete(slot.pageId)
      }
    }
    for (const key of patch.remove ?? []) remove(key)
    for (const entry of entries) {
      const old = this.identity.slots.get(entry.key)
      const bucket = bucketKey(entry)
      if (old && this.pages.get(old.pageId)?.bucket === bucket) {
        editPage(old.pageId).set(entry.key, entry)
        occupancy.delete(old.pageId)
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
        let space = occupancy.get(id)
        if (!space) {
          const unique = new Map(
            [...entries.values()].map((e) => [e.geometryHash, e.part.positions.length / 3]),
          )
          space = {
            hashes: new Set(unique.keys()),
            vertices: [...unique.values()].reduce((a, b) => a + b, 0),
          }
          occupancy.set(id, space)
        }
        const additional = space.hashes.has(entry.geometryHash)
          ? 0
          : entry.part.positions.length / 3
        if (space.vertices + additional <= PAGE_VERTICES) {
          space.hashes.add(entry.geometryHash)
          space.vertices += additional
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
    return changed
  }

  /** Prepare every affected page before publishing any GPU or identity replacement. */
  apply(patch: CompilerPatch): boolean {
    const changed = this.stagePatch(patch)
    if (!changed) return false
    const replacements = new Map<number, Page>()
    try {
      for (const [id, entries] of changed)
        if (entries.size) replacements.set(id, this.buildPage(id, entries))
    } catch (error) {
      for (const page of replacements.values()) {
        if (page.mesh instanceof BatchedMesh) page.mesh.dispose()
        else if (page.ranges) page.mesh.geometry.dispose()
      }
      this.pruneCells()
      this.collectShapes()
      throw error
    }
    return this.publishPages(changed, replacements)
  }

  /**
   * Picking BVHs build in workers after publication: waiting for them first held every load
   * behind a job per new shape. A pick before one lands builds it on demand, as before.
   */
  private prefetchBvhs(shapes: Map<string, CompilerPrimitive>, attempts = 3): void {
    const workers = this.workers
    if (!workers || workers.available === false) return
    for (const [hash, entry] of shapes) {
      const shape = this.shapes.get(hash)
      if (!shape || shape.bvh) continue
      workers.run({ kind: 'bvh', part: entry.part }).then(
        ({ bvh }) => {
          if (!bvh || this.shapes.get(hash) !== shape || shape.bvh) return
          shape.geometry.boundsTree = MeshBVH.deserialize(bvh, shape.geometry, {
            setIndex: bvh.index !== null,
          })
          shape.bvh = true
        },
        (error) => {
          // A document edit can stale a queued job; retry only while its shape is still live.
          if (attempts > 1 && error instanceof Error && error.name === 'StaleWorkerResultError') {
            if (this.shapes.get(hash) === shape && !shape.bvh)
              this.prefetchBvhs(new Map([[hash, entry]]), attempts - 1)
          }
        },
      )
    }
  }

  async applyAsync(
    patch: CompilerPatch,
    yieldUpload?: () => Promise<void>,
    canContinue: () => boolean = () => true,
  ): Promise<boolean> {
    const workers = this.workers
    if (!workers || workers.available === false) return this.apply(patch)
    const changed = this.stagePatch(patch)
    if (!changed) return false
    const shapes = new Map<string, CompilerPrimitive>()
    for (const entries of changed.values())
      for (const entry of entries.values())
        if (!this.shapes.get(entry.geometryHash)?.bvh) shapes.set(entry.geometryHash, entry)
    // A pool still starting would only delay publication: merge here instead.
    const offload = workers.ready !== false
    try {
      const merged = await Promise.all(
        [...changed].map(async ([id, entries]) => {
          const first = entries.values().next().value
          if (!offload || !first || separate(first) || first.repeated)
            return [id, undefined] as const
          const result = await workers.run({
            kind: 'merge',
            origin: cellOrigin(first),
            entries: [...entries.values()].map((entry) => ({
              key: entry.key,
              part: entry.part,
              matrix: entry.matrix.elements,
            })),
          })
          return [id, result.merged] as const
        }),
      )
      if (
        !canContinue() ||
        !(
          patch.revision.epoch === this.revision.epoch &&
          patch.revision.sequence === this.revision.sequence
        )
      ) {
        this.stats.rejectedResults++
        return false
      }
      const buffers = new Map(merged)
      const replacements = new Map<number, Page>()
      let started = performance.now()
      let bytes = 0
      let rebuiltPages = 0
      try {
        for (const [id, entries] of changed) {
          if (!entries.size) continue
          const page = this.buildPage(id, entries, buffers.get(id))
          replacements.set(id, page)
          rebuiltPages = replacements.size
          bytes +=
            Object.values(page.mesh.geometry.attributes).reduce(
              (size, attribute) => size + attribute.array.byteLength,
              0,
            ) + (page.mesh.geometry.index?.array.byteLength ?? 0)
          // Time and copied bytes bound a task. Yield to a task, not a frame: rendering still
          // interleaves, but idle time keeps building.
          if (performance.now() - started >= PAGE_TASK_MS || bytes >= 2 * 1024 * 1024) {
            await (yieldUpload?.() ?? yieldTask())
            if (
              !canContinue() ||
              patch.revision.epoch !== this.revision.epoch ||
              patch.revision.sequence !== this.revision.sequence
            ) {
              this.stats.rejectedResults++
              return false
            }
            started = performance.now()
            bytes = 0
          }
        }
        if (
          patch.revision.epoch !== this.revision.epoch ||
          patch.revision.sequence !== this.revision.sequence
        ) {
          this.stats.rejectedResults++
          return false
        }
        // Publication owns the pages from here: a throw inside it must not dispose live meshes.
        const published = new Map(replacements)
        replacements.clear()
        this.publishPages(changed, published)
        this.stats.rebuiltPages = rebuiltPages
        // Queued even while the pool starts: a pick before a BVH lands builds it on demand, and
        // every pick on a shape without one pays that build (a load on the main thread left all).
        this.prefetchBvhs(shapes)
        return true
      } finally {
        for (const page of replacements.values()) {
          if (page.mesh instanceof BatchedMesh) page.mesh.dispose()
          else if (page.ranges) page.mesh.geometry.dispose()
        }
        this.pruneCells()
        this.collectShapes()
      }
    } catch (error) {
      if (!canContinue() || (error instanceof Error && error.name === 'StaleWorkerResultError'))
        return false
      return this.apply(patch)
    }
  }

  private publishPages(
    changed: Map<number, Map<string, CompilerPrimitive>>,
    replacements: Map<number, Page>,
  ): boolean {
    const shadows = new Map<Material, string | null>()
    for (const page of replacements.values())
      for (const [key, entry] of page.entries) {
        const material = this.overrides.get(key) ?? entry.material
        if (!shadows.has(material)) shadows.set(material, opaqueShadowState(material))
      }
    if (!this.publicationShadowNeutral(changed, replacements, shadows)) this.shadowChange = true
    const affectedNodes = new Set<string>()
    const proxies = new Map<string, Mesh>()
    for (const id of changed.keys()) {
      const old = this.pages.get(id)
      if (!old) continue
      for (const key of old.entries.keys()) this.removePreviewMesh(key)
      old.mesh.removeFromParent()
      old.cell.pages.delete(id)
      this.buckets.get(old.bucket)?.delete(id)
      for (const [key, entry] of old.entries) {
        affectedNodes.add(entry.nodeId)
        const proxy = this.identity.slots.get(key)?.proxy
        if (proxy) {
          proxy.visible = false
          proxy.removeFromParent()
          proxies.set(key, proxy)
        }
        this.identity.delete(key)
        this.shadowMaterials.delete(key)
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
        affectedNodes.add(primitive.nodeId)
        this.shapes.get(primitive.geometryHash)!.users++
        this.unusedShapes.delete(primitive.geometryHash)
        const slot = { pageId: id, instanceId: instanceId++, primitive, proxy: proxies.get(key) }
        this.identity.set(key, slot)
        this.shadowMaterials.set(key, shadows.get(this.overrides.get(key) ?? primitive.material)!)
        if (slot.proxy) {
          slot.proxy.visible = true
          this.proxy(slot)
        }
      }
    }
    this.stats.rebuiltPages = replacements.size
    this.pruneCells()
    for (const id of affectedNodes) {
      this.syncNodeStoreys(id)
      this.syncStandIn(id)
    }
    for (const page of replacements.values()) {
      page.mesh.layers.mask =
        this.storeyVisibility.get(page.entries.values().next().value!.storeyId)?.mask ??
        1 << SCENE_LAYER
      for (const key of page.entries.keys()) this.refreshSlot(key)
    }
    for (const key of this.previews.keys())
      if (!this.identity.slots.has(key)) this.previews.delete(key)
    for (const key of this.overrides.keys())
      if (!this.identity.slots.has(key)) this.overrides.delete(key)
    for (const key of this.tints.keys()) if (!this.identity.slots.has(key)) this.tints.delete(key)
    this.collectShapes()
    trackCompiledGeometry(this, this.standIns.size > 0)
    return true
  }

  /**
   * Whether replacing these pages leaves every shadow as it was: the same parts at the same
   * poses, casting through materials that draw the same shadow depth (a paint that moves a node
   * to another material's page).
   */
  private publicationShadowNeutral(
    changed: Map<number, Map<string, CompilerPrimitive>>,
    replacements: Map<number, Page>,
    shadows: Map<Material, string | null>,
  ): boolean {
    // Per key, stopping at the first part added or removed: a loading scene's publications add
    // parts, and building a shadow state for every part of every page cost 20 ms each.
    const before = new Map<string, CompilerPrimitive>()
    for (const id of changed.keys()) {
      const old = this.pages.get(id)
      if (old) for (const [key, entry] of old.entries) before.set(key, entry)
    }
    let after = 0
    for (const page of replacements.values())
      for (const [key, entry] of page.entries) {
        const previous = before.get(key)
        if (!previous) return false
        const shadow = shadows.get(this.overrides.get(key) ?? entry.material)!
        if (
          previous.storeyId !== entry.storeyId ||
          previous.geometryHash !== entry.geometryHash ||
          previous.part.visible !== entry.part.visible ||
          previous.part.castShadow !== entry.part.castShadow ||
          !previous.matrix.equals(entry.matrix) ||
          shadow === null ||
          shadow !== this.shadowMaterials.get(key)
        )
          return false
        after++
      }
    return after === before.size
  }

  private lifts?: ReadonlyMap<string, number>
  private displayPose(entry: CompilerPrimitive): Matrix4 {
    const base = this.previews.get(entry.key) ?? entry.matrix
    const dy = this.lifts?.get(entry.nodeId)
    if (!dy) return base
    const pose = base.clone()
    pose.elements[13] += dy
    return pose
  }

  /** View-only separation composes with ongoing edits. Published parts, outlines
   * and the picking BVH must all see the same pose, including late arrivals. */
  setPresentationLifts(next?: ReadonlyMap<string, number>) {
    const before = this.lifts
    this.lifts = next
    const pages = new Set<Page>()
    for (const id of new Set([...(before?.keys() ?? []), ...(next?.keys() ?? [])])) {
      if (before?.get(id) === next?.get(id)) continue
      const keys = this.identity.nodes.get(id)
      if (!keys) continue
      this.syncStandIn(id, false)
      for (const key of keys) {
        this.refreshSlot(key, true)
        pages.add(this.pages.get(this.identity.slots.get(key)!.pageId)!)
      }
    }
    const cells = new Set<Cell>()
    for (const page of pages) {
      page.bounds.makeEmpty()
      for (const entry of page.entries.values())
        page.bounds.union(bounds(entry.part, this.displayPose(entry)))
      if (page.mesh instanceof BatchedMesh) {
        page.bounds.getBoundingSphere(page.mesh.boundingSphere!)
        page.mesh.boundingSphere!.center.sub(page.cell.group.position)
      }
      cells.add(page.cell)
    }
    for (const cell of cells) {
      cell.bounds.makeEmpty()
      for (const id of cell.pages) cell.bounds.union(this.pages.get(id)!.bounds)
    }
    if (pages.size) this.onShadowsChanged?.()
  }

  /** Transient poses change only matrix textures. Page membership stays fixed until commit. */
  preview(key: string, matrix: Matrix4 | null): void {
    const slot = this.identity.slots.get(key)
    if (!slot) return
    const previous = this.previews.get(key) ?? slot.primitive.matrix
    const next = matrix ?? slot.primitive.matrix
    const material = this.overrides.get(key) ?? slot.primitive.material
    if (!previous.equals(next) && slot.primitive.part.castShadow && materialCastsShadow(material))
      this.onShadowsChanged?.()
    if (matrix) this.previews.set(key, matrix.clone())
    else this.previews.delete(key)
    this.syncStandIn(slot.primitive.nodeId, false)
    this.refreshSlot(key)
    if (!matrix) {
      const page = this.pages.get(slot.pageId)!
      page.bounds.makeEmpty()
      for (const entry of page.entries.values())
        page.bounds.union(bounds(entry.part, this.displayPose(entry)))
      page.cell.bounds.makeEmpty()
      for (const id of page.cell.pages) page.cell.bounds.union(this.pages.get(id)!.bounds)
    }
    this.stats.matrixWrites++
  }

  // Presentation is independent of paint, tint and authoring previews. Keep the
  // override for late parts of this node, without constructing a mesh per pick.
  setInspectionMaterial(nodeId: string, material: Material | null) {
    if ((this.inspectionMaterials.get(nodeId) ?? null) === material) return
    if (material) this.inspectionMaterials.set(nodeId, material)
    else this.inspectionMaterials.delete(nodeId)
    for (const key of this.identity.nodes.get(nodeId) ?? []) this.refreshSlot(key)
    this.onShadowsChanged?.()
  }

  /** Material assignment on a proxy is the existing paint/tint seam. */
  setOverride(address: string, material: Material | null): void {
    for (const key of this.identity.addresses.get(address) ??
      this.identity.nodes.get(address) ??
      []) {
      this.setSlotOverride(key, material)
    }
  }

  /**
   * Tints compiled instances by semantic address or node id without materializing
   * any `CompilerStandIn` proxy or rebuilding pages. Layered independently over
   * `setOverride` so clearing a transient tint restores the underlying material.
   */
  setTint(address: string, tint: { color: number; amount?: number } | null): void {
    const keys = this.identity.addresses.get(address) ?? this.identity.nodes.get(address)
    if (!keys) return
    for (const key of keys) {
      if (tint) {
        const next = { color: tint.color, amount: tint.amount ?? 0.35 }
        const current = this.tints.get(key)
        if (current && current.color === next.color && current.amount === next.amount) continue
        this.tints.set(key, next)
      } else {
        if (!this.tints.has(key)) continue
        this.tints.delete(key)
      }
      this.refreshSlot(key)
    }
  }

  hasTint(address: string): boolean {
    const keys = this.identity.addresses.get(address) ?? this.identity.nodes.get(address)
    if (!keys) return false
    for (const key of keys) if (this.tints.has(key)) return true
    return false
  }

  private tintedMaterial(base: Material, tint: { color: number; amount: number }): Material {
    let byKey = this.tintMaterials.get(base)
    if (!byKey) {
      byKey = new Map()
      this.tintMaterials.set(base, byKey)
    }
    const cacheKey = `${tint.color}:${tint.amount}`
    let cached = byKey.get(cacheKey)
    if (!cached) {
      cached = markHighlight(base.clone(), base)
      tintEmissive(cached, new Color(tint.color), tint.amount)
      byKey.set(cacheKey, cached)
    }
    return cached
  }

  private resolveSlotMaterial(key: string, baseMaterial: Material): Material {
    const base = this.overrides.get(key) ?? baseMaterial
    const tint = this.tints.get(key)
    return tint ? this.tintedMaterial(base, tint) : base
  }

  private setSlotOverride(key: string, material: Material | null): void {
    const slot = this.identity.slots.get(key)
    if (!slot) return
    const next = opaqueShadowState(material ?? slot.primitive.material)
    if (next === null || next !== this.shadowMaterials.get(key)) this.onShadowsChanged?.()
    this.shadowMaterials.set(key, next)
    if (!material || material === slot.primitive.material) this.overrides.delete(key)
    else this.overrides.set(key, material)
    this.refreshSlot(key)
  }

  /** One presentation API for storeys and individual semantic nodes. */
  setVisibility(
    scope: 'storey' | 'node',
    id: string,
    state: { visible?: boolean; mask?: number },
  ): void {
    const states = scope === 'storey' ? this.storeyVisibility : this.nodeVisibility
    const previous = states.get(id)
    const next = { ...previous, ...state }
    if (next.visible === previous?.visible && next.mask === previous?.mask) return
    states.set(id, next)
    this.onShadowsChanged?.()
    if (scope === 'storey') {
      const group = this.storeys.get(id)
      if (group) group.visible = next.visible !== false
      if (previous?.visible !== next.visible) this.syncFrames([id])
      for (const page of this.pages.values()) {
        if (page.entries.values().next().value!.storeyId !== id) continue
        page.mesh.layers.mask = next.mask ?? 1 << SCENE_LAYER
        for (const key of page.entries.keys()) this.refreshSlot(key)
      }
    } else {
      const standIn = this.standIns.get(id)
      if (standIn) standIn.visible = next.visible !== false
      for (const key of this.identity.nodes.get(id) ?? []) this.refreshSlot(key)
    }
  }

  private mask(entry: CompilerPrimitive): number {
    const storey = this.storeyVisibility.get(entry.storeyId)?.mask ?? 1 << SCENE_LAYER
    const node = this.nodeVisibility.get(entry.nodeId)?.mask
    if (node === undefined || node & (1 << SCENE_LAYER)) return storey
    if (storey & (1 << SCENE_LAYER)) return node
    return node & storey
  }

  private refreshSlot(key: string, deferBounds = false): void {
    const slot = this.identity.slots.get(key)
    if (!slot) return
    const { primitive: entry } = slot
    const page = this.pages.get(slot.pageId)!
    const pose = this.displayPose(entry)
    const material =
      this.inspectionMaterials.get(entry.nodeId) ?? this.resolveSlotMaterial(key, entry.material)
    const mask = this.mask(entry)
    const visible =
      entry.part.visible !== false && this.nodeVisibility.get(entry.nodeId)?.visible !== false
    const split = !!(
      (page.ranges && (this.previews.has(key) || this.lifts?.has(entry.nodeId))) ||
      material !== entry.material ||
      mask !== page.mesh.layers.mask ||
      !visible
    )
    let preview = this.previewMeshes.get(key)
    if (!split && preview) {
      if (preview.indices && preview.start !== undefined) {
        const index = page.mesh.geometry.index!
        index.array.set(preview.indices, preview.start)
        index.addUpdateRange(preview.start, preview.indices.length)
        index.needsUpdate = true
      }
      this.removePreviewMesh(key)
      page.splitCount--
      preview = undefined
    }
    // A slot can leave its shared page without needing a replacement draw.
    // Keep just the index range for hidden geometry, including while painted.
    if (split && !preview) {
      preview = {}
      if (page.ranges) {
        const range = page.ranges.get(key)!
        const index = page.mesh.geometry.index!
        preview.indices = index.array.slice(range.start, range.start + range.count) as
          | Uint16Array
          | Uint32Array
        preview.start = range.start
        index.array.fill(0, range.start, range.start + range.count)
        index.addUpdateRange(range.start, range.count)
        index.needsUpdate = true
      }
      this.previewMeshes.set(key, preview)
      page.splitCount++
    }
    page.mesh.visible = page.splitCount < page.entries.size
    if (preview && visible && mask !== 0) {
      if (!preview.mesh) {
        const mesh = new InstancedMesh(this.shape(entry).geometry, material, 1)
        mesh.frustumCulled = true
        mesh.raycast = () => {}
        mesh.userData = {
          nodeIds: [entry.nodeId],
          subIds: [entry.address],
          compilerPage: true,
          pascalExport: 'strip',
        }
        page.cell.group.add(mesh)
        preview.mesh = mesh
      }
      preview.mesh.material = material
      preview.mesh.layers.mask = mask
      preview.mesh.castShadow = (entry.part.castShadow ?? false) && materialCastsShadow(material)
      // Slot edits report shadow changes explicitly, including changes between two overrides.
      preview.mesh.userData.shadowNeutral = true
      preview.mesh.receiveShadow = page.mesh.receiveShadow
      preview.mesh.setMatrixAt(0, this.cellMatrix(page.cell, pose))
      preview.mesh.instanceMatrix.needsUpdate = true
      preview.mesh.computeBoundingSphere()
    } else if (preview?.mesh) {
      preview.mesh.removeFromParent()
      preview.mesh.dispose()
      delete preview.mesh
    }
    if (page.mesh instanceof BatchedMesh) {
      page.mesh.setMatrixAt(slot.instanceId, this.cellMatrix(page.cell, pose))
      page.mesh.setVisibleAt(slot.instanceId, !split && visible)
    } else if (!page.ranges) {
      page.mesh.matrix.copy(this.cellMatrix(page.cell, pose))
      page.mesh.matrixWorldNeedsUpdate = true
    }
    // A bulk lift recomputes each affected page and cell once.
    if (!deferBounds) {
      page.bounds.union(bounds(entry.part, pose))
      page.cell.bounds.union(page.bounds)
      if (page.mesh instanceof BatchedMesh) {
        page.bounds.getBoundingSphere(page.mesh.boundingSphere!)
        page.mesh.boundingSphere!.center.sub(page.cell.group.position)
      }
    }
    if (slot.proxy) this.proxy(slot)
  }

  private syncNodeStoreys(id: string): void {
    const keys = this.identity.nodes.get(id)
    if (!keys?.size) return
    const first = this.identity.slots.get(keys.values().next().value!)!.primitive
    const baseStoreyId = first.baseStoreyId ?? first.storeyId
    const storeys = new Set([
      baseStoreyId,
      ...(first.baseStoreyId
        ? [...keys].map((key) => this.identity.slots.get(key)!.primitive.storeyId)
        : []),
    ])
    for (const storey of this.nodeStoreys.get(id) ?? [])
      if (!storeys.has(storey)) this.storeyNodes.get(storey)?.delete(id)
    for (const storey of storeys) {
      let members = this.storeyNodes.get(storey)
      if (!members) {
        members = new Set()
        this.storeyNodes.set(storey, members)
      }
      members.add(id)
    }
    this.nodeStoreys.set(id, storeys)
  }

  syncStandIn(id: string, refreshChildren = true): void {
    const keys = this.identity.nodes.get(id)
    let standIn = this.standIns.get(id)
    if (!keys?.size) {
      for (const storey of this.nodeStoreys.get(id) ?? []) this.storeyNodes.get(storey)?.delete(id)
      this.nodeStoreys.delete(id)
      standIn?.release()
      this.standIns.delete(id)
      this.nodeVisibility.delete(id)
      return
    }
    const slot = this.identity.slots.get(keys.values().next().value!)!
    const baseStoreyId = slot.primitive.baseStoreyId ?? slot.primitive.storeyId
    if (!standIn) {
      standIn = new CompilerStandIn(this, id, slot.primitive.nodeType ?? id.split('_')[0]!)
      this.standIns.set(id, standIn)
      this.root.add(standIn)
    }
    standIn.userData.storeyId = baseStoreyId
    const frame = slot.primitive.frame ?? slot.primitive.matrix
    const delta = this.displayPose(slot.primitive)
    standIn.matrix.copy(frame)
    if (delta !== slot.primitive.matrix)
      standIn.matrix.premultiply(delta.clone().multiply(slot.primitive.matrix.clone().invert()))
    const storey = this.storeys.get(baseStoreyId)
    if (storey) standIn.matrix.premultiply(storey.matrix)
    standIn.visible =
      slot.primitive.nodeVisible !== false && this.nodeVisibility.get(id)?.visible !== false
    standIn.matrixWorldNeedsUpdate = true
    Object3D.prototype.updateWorldMatrix.call(standIn, true, false)
    standIn.userData.parentId = slot.primitive.parentId
    const parent = slot.primitive.parentId
      ? this.registry?.nodes.get(slot.primitive.parentId)
      : undefined
    if (parent) {
      Object3D.prototype.updateWorldMatrix.call(parent, true, false)
      new Matrix4()
        .copy(parent.matrixWorld)
        .invert()
        .multiply(standIn.matrixWorld)
        .decompose(standIn.position, standIn.quaternion, standIn.scale)
    } else standIn.matrix.decompose(standIn.position, standIn.quaternion, standIn.scale)
    if (!refreshChildren) return
    for (const child of standIn.children) {
      const member = this.identity.slots.get(child.userData.compilerKey)
      if (member) this.proxy(member)
    }
  }

  syncFrames(storeys: Iterable<string>): void {
    for (const storey of storeys)
      for (const id of this.storeyNodes.get(storey) ?? []) this.syncStandIn(id)
  }

  /** Page bounds are in storey space, including live preview poses. */
  expandWorldBounds(target: Box3): void {
    const world = new Box3()
    for (const page of this.pages.values()) {
      const storey = page.cell.group.parent
      if (!storey) continue
      storey.updateWorldMatrix(true, false)
      target.union(world.copy(page.bounds).applyMatrix4(storey.matrixWorld))
    }
  }

  /**
   * A node's compiled parts without materializing proxies: scene-wide scans (glass flags,
   * shadow bounds) read these, since materializing every stand-in costs a mesh per part.
   */
  /**
   * Every compiled part's material slot and current material, in one pass over the slots: a
   * scene-wide material scan visits the compiler once instead of once per stand-in.
   */
  forEachSlotMaterial(callback: (slotId: unknown, material: Material) => void): void {
    for (const [key, { primitive }] of this.identity.slots)
      callback(
        Object.hasOwn(primitive.part.metadata ?? {}, 'slotId')
          ? primitive.part.metadata!.slotId
          : primitive.part.materialSlot,
        this.overrides.get(key) ?? primitive.material,
      )
  }

  forEachSource(
    nodeId: string,
    callback: (source: { slotId: unknown; material: Material; bounds: Box3 }) => void,
  ): void {
    this.root.updateWorldMatrix(true, false, true)
    for (const key of this.identity.nodes.get(nodeId) ?? []) {
      const primitive = this.identity.slots.get(key)?.primitive
      if (!primitive) continue
      const matrix = this.displayPose(primitive).clone()
      const storey = this.storeys.get(primitive.storeyId)
      if (storey) {
        storey.updateWorldMatrix(false, false, true)
        matrix.premultiply(storey.matrixWorld)
      }
      callback({
        slotId: Object.hasOwn(primitive.part.metadata ?? {}, 'slotId')
          ? primitive.part.metadata!.slotId
          : primitive.part.materialSlot,
        material: this.overrides.get(key) ?? primitive.material,
        bounds: bounds(primitive.part, matrix),
      })
    }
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
        storeyId: primitive.storeyId,
        partId: primitive.part.partId,
        slotId: Object.hasOwn(primitive.part.metadata ?? {}, 'slotId')
          ? primitive.part.metadata!.slotId
          : primitive.part.materialSlot,
        pickRanges: primitive.part.pickRanges,
        compilerProxy: true,
        compilerKey: primitive.key,
      }
      Object.defineProperty(proxy, 'material', {
        configurable: true,
        get: () =>
          this.overrides.get(primitive.key) ??
          this.identity.slots.get(primitive.key)?.primitive.material ??
          primitive.material,
        set: (material: Material) => this.setSlotOverride(primitive.key, material),
      })
      proxy.layers.set(BATCHED_LAYER)
      proxy.raycast = (raycaster, hits) => {
        const current = this.identity.slots.get(primitive.key)
        if (!current || this.pickingSuppressions.has(primitive.nodeId)) return
        const entry = current.primitive
        if (
          entry.part.visible === false ||
          this.nodeVisibility.get(entry.nodeId)?.visible === false ||
          this.storeyVisibility.get(entry.storeyId)?.visible === false ||
          !(this.mask(entry) & raycaster.layers.mask)
        )
          return
        const source = this.shape(entry)
        if (!source.bvh) {
          source.geometry.boundsTree = new MeshBVH(source.geometry, { indirect: true })
          source.bvh = true
        }
        this.proxy(current)
        acceleratedRaycast.call(proxy, raycaster, hits)
      }
      slot.proxy = proxy
    }
    const proxy = slot.proxy
    proxy.geometry = shape.geometry
    proxy.userData.slotId = Object.hasOwn(primitive.part.metadata ?? {}, 'slotId')
      ? primitive.part.metadata!.slotId
      : primitive.part.materialSlot
    proxy.userData.storeyId = primitive.storeyId
    proxy.userData.partId = primitive.part.partId
    proxy.userData.pickRanges = primitive.part.pickRanges
    const group = this.pages.get(slot.pageId)!.cell.group
    this.root.updateWorldMatrix(true, false, true)
    group.parent!.updateWorldMatrix(false, false, true)
    proxy.matrixWorld.multiplyMatrices(group.parent!.matrixWorld, this.displayPose(primitive))
    const standIn = this.standIns.get(primitive.nodeId)
    if (standIn) {
      // Force this frozen frame from the current root, without its materializing override.
      Object3D.prototype.updateWorldMatrix.call(standIn, false, false, true)
      if (proxy.parent !== standIn) standIn.add(proxy)
      proxy.matrix.copy(standIn.matrixWorld).invert().multiply(proxy.matrixWorld)
    } else proxy.matrix.copy(proxy.matrixWorld)
    proxy.visible =
      primitive.part.visible !== false &&
      this.nodeVisibility.get(primitive.nodeId)?.visible !== false &&
      this.storeyVisibility.get(primitive.storeyId)?.visible !== false
    return proxy
  }

  private pruneCells(): void {
    for (const [key, cell] of this.cells) {
      if (!cell.pages.size) {
        cell.group.removeFromParent()
        this.cells.delete(key)
      } else {
        cell.bounds.makeEmpty()
        for (const id of cell.pages) cell.bounds.union(this.pages.get(id)!.bounds)
      }
    }
    for (const [key, members] of this.storeyNodes) if (!members.size) this.storeyNodes.delete(key)
    for (const [key, storey] of this.storeys)
      if (!storey.children.length) {
        storey.removeFromParent()
        this.storeys.delete(key)
      }
    for (const [key, bucket] of this.buckets) if (!bucket.size) this.buckets.delete(key)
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
    // Only the storey frames: a descendant walk reaches every stand-in, whose matrix update
    // materializes a proxy per part (a 10k-row scene spent ~120 ms of each click there).
    // Force frozen frames too: updating a parent alone consumes its dirty flag.
    this.root.updateWorldMatrix(true, false, true)
    for (const storey of this.storeys.values()) storey.updateWorldMatrix(false, false, true)
    for (const cell of this.cells.values()) {
      if (
        !cell.group.visible ||
        !cell.group.parent?.visible ||
        !raycaster.ray.intersectsBox(
          cell.bounds.clone().applyMatrix4(cell.group.parent!.matrixWorld),
        )
      )
        continue
      for (const pageId of cell.pages) {
        const page = this.pages.get(pageId)!
        if (!page.mesh.layers.test(raycaster.layers)) continue
        for (const [key, entry] of page.entries) {
          if (
            entry.part.visible === false ||
            this.nodeVisibility.get(entry.nodeId)?.visible === false ||
            !(this.mask(entry) & raycaster.layers.mask) ||
            this.pickingSuppressions.has(entry.nodeId)
          )
            continue
          local.copy(this.displayPose(entry)).premultiply(cell.group.parent!.matrixWorld)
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
    return hits.sort(surfaceHitOrder)
  }

  private removePreviewMesh(key: string): void {
    const preview = this.previewMeshes.get(key)
    if (!preview) return
    preview.mesh?.removeFromParent()
    preview.mesh?.dispose()
    this.previewMeshes.delete(key)
  }

  private collectShapes(): void {
    for (const hash of this.unusedShapes) {
      const shape = this.shapes.get(hash)
      if (shape && !shape.users) {
        shape.geometry.boundsTree = undefined
        shape.geometry.dispose()
        this.shapes.delete(hash)
      }
    }
    this.unusedShapes.clear()
  }

  clear(): void {
    trackCompiledGeometry(this, false)
    for (const standIn of this.standIns.values()) standIn.release()
    this.standIns.clear()
    this.storeyNodes.clear()
    this.nodeStoreys.clear()
    this.nodeVisibility.clear()
    this.storeyVisibility.clear()
    this.inspectionMaterials.clear()
    this.overrides.clear()
    this.tints.clear()
    this.shadowMaterials.clear()
    this.islandNodes.clear()
    this.emptyNodes.clear()
    this.pickingSuppressions.clear()
    for (const key of this.previewMeshes.keys()) this.removePreviewMesh(key)
    for (const page of this.pages.values()) {
      if (page.mesh instanceof BatchedMesh) page.mesh.dispose()
      else if (page.ranges) page.mesh.geometry.dispose()
    }
    for (const shape of this.shapes.values()) {
      shape.geometry.boundsTree = undefined
      shape.geometry.dispose()
    }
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
