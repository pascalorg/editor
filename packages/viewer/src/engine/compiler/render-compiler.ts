import type { Revision } from '@pascal-app/core/document'
import type { PlainMeshPart } from '@pascal-app/core/geometry'
import { yieldTask } from '@pascal-app/core/yield-task'
import {
  BatchedMesh,
  Box3,
  type BufferGeometry,
  type Camera,
  type Frustum,
  Group,
  InstancedMesh,
  type Intersection,
  type Light,
  type LightShadow,
  type Material,
  Matrix4,
  Mesh,
  type Object3D,
  type Raycaster,
} from 'three'
import { acceleratedRaycast, MeshBVH } from 'three-mesh-bvh'
import {
  EMITTER_ATTRIBUTE,
  managedEmitter,
  manageEmitter,
  releaseEmitter,
} from '../../lib/daylight/emitter-table'
import { withSuppressedLayoutRevision } from '../../lib/layer-pass'
import { BATCHED_LAYER, SCENE_LAYER, SHADOW_ONLY_LAYER } from '../../lib/layers'
import { materialCastsShadow, opaqueShadowState } from '../../lib/material-shadow'
import { surfaceHitOrder } from '../../lib/surface-depth'
import { geometryUploads } from '../geometry-uploads'
import { CellCulling } from './cell-culling'
import { CellGrid } from './cell-grid'
import { CompiledBounds, copyBounds } from './compiled-bounds'
import type { CompiledParts } from './compiled-parts'
import { CompilerIdentityTable } from './identity'
import { touchDraw, trackPage } from './page-contents'
import { bucketKey, mergesPage, sortedAlone } from './page-limits'
import { buildPage, type Cell, disposePage, drawBounds, type Page, partBox } from './page-mesh'
import { type PagePlan, planPages, samePart } from './page-plan'
import type { PageBuffers } from './page-worker'
import { trackCompiledGeometry } from './scene-geometry'
import { type PageWorkers, ShapeCache } from './shape-cache'
import { type DrawPreview, ShownParts } from './shown-parts'
import { SlotDraws } from './slot-draws'
import { CompilerStandIn, compiledSource } from './stand-in'
import { admitStaticMesh, copyPartRanges, geometryUploadBytes } from './template-batch'
import { assertValidPatch, type PublishOptions, TierHold } from './tier-hold'
import type { CompilerPatch, CompilerPrimitive, CompilerSceneRegistry, CompilerSlot } from './types'

/** CPU time one page-building task may take before yielding. */
const PAGE_TASK_MS = 6
const PAGE_BYTES = 2 * 1024 ** 2
const local = new Matrix4()
const rayBounds = new Box3()

/** Cell-local pages retain semantic identity without source meshes for opaque geometry. */
export class RenderCompiler implements CompiledParts {
  // Also available to mounted part providers via the public viewer/engine entry.
  static readonly admitStaticMesh = admitStaticMesh
  static readonly copyPartRanges = copyPartRanges
  static readonly emitterAttribute = EMITTER_ATTRIBUTE
  static readonly managedEmitter = managedEmitter
  /** A mounted lamp keeps its source handle while the draw owner changes. */
  static retainLamp(source: Mesh) {
    const handle = manageEmitter(source, (managedEmitter(source)?.generation ?? 0) + 1)
    return () => releaseEmitter(handle)
  }
  registry?: CompilerSceneRegistry

  connectRegistry(registry: CompilerSceneRegistry): () => void {
    this.registry = registry
    for (const standIn of this.standIns.values()) standIn.register()
    return () => {
      if (this.registry === registry) this.registry = undefined
    }
  }

  private readonly grid = new CellGrid()
  private readonly storeyPages = new Map<string, Set<Page>>()
  private readonly glassKeys = new Set<string>()
  private readonly storeyNodes = new Map<string, Set<string>>()
  private readonly nodeStoreys = new Map<string, Set<string>>()
  readonly standIns = new Map<string, CompilerStandIn>()
  private readonly shadowMaterials = new Map<string, string | null>()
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
    this.stats.ownershipChanges++
    for (const listener of this.ownershipListeners) listener()
  }
  readonly identity = new CompilerIdentityTable()
  readonly storeys = new Map<string, Group>()
  readonly cells = new Map<string, Cell>()
  readonly pages = new Map<number, Page>()
  readonly stats = {
    rebuiltPages: 0,
    matrixWrites: 0,
    rejectedResults: 0,
    sortedParts: 0,
    visibilityPages: 0,
    boundsPages: 0,
    boundsParts: 0,
    ownershipChanges: 0,
  }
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
  private readonly dirtyCells = new Set<string>()
  private readonly buckets = new Map<string, Set<number>>()
  private readonly pickingSuppressions = new Map<string, number>()
  /** Rises with each page that is drawn from another mesh, or no longer drawn. */
  pageGeneration = 0
  private revision: Revision = { epoch: '', sequence: 0 }
  private oldestSequence = 0
  private nextPage = 0
  workers?: PageWorkers
  readonly shown = new ShownParts()
  private readonly nodeVisibility = this.shown.nodeVisibility
  private readonly storeyVisibility = this.shown.storeyVisibility
  private readonly overrides = this.shown.overrides
  private readonly tints = this.shown.tints
  private readonly previews = this.shown.previews
  private readonly shapeCache = new ShapeCache(this)
  private readonly shapes = this.shapeCache.shapes
  private readonly culling = new CellCulling(this.cells)
  private readonly bounds = new CompiledBounds(this, this.storeyPages, this.shown)
  private readonly draws = new SlotDraws(this, this.shown, this.shapeCache, this.bounds)
  private readonly previewMeshes = this.draws.previewMeshes

  constructor(
    readonly root: Group,
    /** The whole scene went: another document took its place, or none does. */
    private readonly cleared?: () => void,
  ) {
    // The shared pick target must remain reachable while individual slots
    // change layers. Compiled page meshes do not raycast independently.
    root.userData.compilerRoot = true
    root.raycast = (raycaster, hits) => {
      hits.push(...this.pick(raycaster))
      return false
    }
  }

  cullCellsForCamera(camera: Camera, shadows?: readonly Frustum[]): Group[] {
    return this.culling.cullCellsForCamera(camera, shadows)
  }

  restoreCells(hidden: readonly Group[]): void {
    this.culling.restoreCells(hidden)
  }

  renderCulled<T>(
    camera: Camera,
    lights: readonly (Light & { shadow?: LightShadow })[],
    render: () => T,
  ): T {
    return this.culling.renderCulled(camera, lights, render)
  }

  /** `appended`: records only joined the scene, so patches prepared since the last edit still hold. */
  expectRevision(revision: Revision, appended = false): void {
    this.revision = revision
    if (!appended) this.oldestSequence = revision.sequence
  }

  accepts(revision: Revision): boolean {
    return (
      revision.epoch === this.revision.epoch &&
      revision.sequence >= this.oldestSequence &&
      revision.sequence <= this.revision.sequence
    )
  }

  private cell(entry: CompilerPrimitive): Cell {
    const key = this.grid.key(entry)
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
    group.position.fromArray(this.grid.origin(entry))
    group.updateMatrix()
    storey.add(group)
    cell = { key, group, pages: new Set(), bounds: new Box3() }
    this.dirtyCells.add(key)
    this.cells.set(key, cell)
    return cell
  }

  private buildPage(
    id: number,
    entries: Map<string, CompilerPrimitive>,
    buffers?: PageBuffers,
  ): Page {
    const first = entries.values().next().value!
    const cell = this.cell(first)
    const page = buildPage(
      entries,
      {
        id,
        cell,
        bucket: bucketKey(first, cell.key),
        shape: (entry) => this.shapeCache.shape(entry).geometry,
        posedShape: (entry) => this.shapeCache.posedShape(entry, entry.matrix),
        pose: (entry) => this.shown.pose(entry),
        sorted: (parts) => {
          this.stats.sortedParts += parts
        },
      },
      buffers,
    )
    trackPage(page, (entry) => this.shapeCache.posedShape(entry, entry.matrix).geometry)
    return page
  }

  /**
   * One part that only moved, inside its bucket, keeps its draw, its slot and its pick identity.
   * A page is rebuilt for anything else.
   */
  private applyPlacement(patch: CompilerPatch, changed: PagePlan): boolean {
    if (patch.upsert.length !== 1 || changed.size !== 1) return false
    const key = patch.upsert[0]!.key
    const slot = this.identity.slots.get(key)
    if (!slot) return false
    const page = this.pages.get(slot.pageId)!
    const entries = changed.get(page.id)
    const next = entries?.get(key)
    const previous = slot.primitive
    if (
      !next ||
      !(page.mesh instanceof BatchedMesh || page.mesh instanceof InstancedMesh) ||
      entries!.size !== page.entries.size ||
      !samePart(previous, next) ||
      page.bucket !== bucketKey(next, this.grid.key(next))
    )
      return false
    const material = this.overrides.get(key) ?? next.material
    const state = opaqueShadowState(material)
    if (state === null || state !== this.shadowMaterials.get(key)) return false

    const moved = !this.previews.has(key) && !previous.matrix.equals(next.matrix)
    const { min, max } = drawBounds(previous, this.shown.pose(previous))
    slot.primitive = next
    page.entries.set(key, next)
    this.draws.refreshSlot(key)
    this.syncStandIn(next.nodeId)
    this.bounds.staleBounds(next.storeyId)
    if (moved) {
      if (next.part.castShadow && materialCastsShadow(material)) this.shadowChange = true
      // The page only shrinks when the part that left held one of its sides.
      const box = drawBounds(next, this.shown.pose(next))
      if (
        (['x', 'y', 'z'] as const).some(
          (axis) =>
            (min[axis] <= page.bounds.min[axis] && box.min[axis] > min[axis]) ||
            (max[axis] >= page.bounds.max[axis] && box.max[axis] < max[axis]),
        )
      )
        this.bounds.refitPage(page)
    }
    this.stats.matrixWrites++
    return true
  }

  // The GPU address of an instance is independent of the order of an edit patch.
  // Hold writes until every replacement page is ready, including asynchronous wall cuts.
  private retainBatches(changed: Map<number, Map<string, CompilerPrimitive>>) {
    const retained = new Map<Page, CompilerPrimitive[]>()
    for (const [id, entries] of changed) {
      const page = this.pages.get(id)
      if (
        !page ||
        !(page.mesh instanceof BatchedMesh || page.mesh instanceof InstancedMesh) ||
        page.entries.size !== entries.size
      )
        continue
      const updates: CompilerPrimitive[] = []
      let ok = true
      for (const [key, next] of entries) {
        const old = page.entries.get(key)
        if (old === next) continue
        if (
          !old ||
          old.geometryHash !== next.geometryHash ||
          old.matrix.determinant() < 0 !== next.matrix.determinant() < 0 ||
          next.part.mutable ||
          old.part.mutable ||
          old.nodeId !== next.nodeId ||
          old.address !== next.address ||
          old.material !== next.material ||
          old.alternateMaterial !== next.alternateMaterial ||
          page.mesh.castShadow !==
            ((next.part.castShadow ?? false) && materialCastsShadow(next.material)) ||
          old.part.materialSlot !== next.part.materialSlot ||
          old.part.metadata?.slotId !== next.part.metadata?.slotId ||
          old.part.metadata?.paintRole !== next.part.metadata?.paintRole
        ) {
          ok = false
          break
        }
        updates.push(next)
      }
      if (!ok) continue
      retained.set(page, updates)
      changed.delete(id)
    }
    return retained
  }

  /** Prepare every affected page before publishing any GPU or identity replacement. */
  private stagePatch(patch: CompilerPatch, split = patch.tierOnly): PagePlan | null {
    if (!this.accepts(patch.revision)) {
      this.stats.rejectedResults++
      return null
    }
    assertValidPatch(patch)
    this.stats.rebuiltPages = 0
    this.grid.settle(patch.upsert, this.storeys)
    return planPages(
      patch,
      {
        slots: this.identity.slots,
        pages: this.pages,
        buckets: this.buckets,
        users: (hash) => this.shapes.get(hash)?.users ?? 0,
        cellKey: (entry) => this.grid.key(entry),
        nextPage: () => this.nextPage++,
      },
      split,
    )
  }

  /** Swaps of visual tiers that wait for the camera to rest. */
  readonly heldTiers = new TierHold(
    this.identity,
    async (batch, canContinue) => {
      const { revision, shadowChange } = this
      const applied = await this.publishAsync({ ...batch, revision }, undefined, canContinue)
      // A tier swap never asks for new shadow maps, and no publication report will drop the flag.
      if (applied) this.shadowChange = shadowChange
      return applied
    },
    (batch) => this.stagePatch({ ...batch, revision: this.revision }, false)!,
  )

  apply(patch: CompilerPatch): boolean {
    const publish = (folded: CompilerPatch) => this.publish(folded)
    return this.heldTiers.apply(patch, this.accepts(patch.revision), publish)
  }

  applyAsync(patch: CompilerPatch, ...options: PublishOptions): Promise<boolean> {
    const publish = (folded: CompilerPatch) => this.publishAsync(folded, ...options)
    return this.heldTiers.applyAsync(patch, this.accepts(patch.revision), publish)
  }

  /** Prepare every affected page before publishing any GPU or identity replacement. */
  private publish(patch: CompilerPatch): boolean {
    const changed = this.stagePatch(patch)
    if (!changed) return false
    if (this.applyPlacement(patch, changed)) return true
    const retainedBatches = this.retainBatches(changed)
    const replacements = new Map<number, Page>()
    try {
      for (const [id, entries] of changed)
        if (entries.size) replacements.set(id, this.buildPage(id, entries))
    } catch (error) {
      for (const page of replacements.values()) disposePage(page)
      this.pruneCells()
      this.shapeCache.collectShapes()
      throw error
    }
    return this.publishPages(changed, replacements, patch.tierOnly === true, retainedBatches)
  }

  private async publishAsync(
    patch: CompilerPatch,
    ...[yieldUpload, canContinue = () => true, initialBudget]: PublishOptions
  ): Promise<boolean> {
    const workers = this.workers
    if (!workers || workers.available === false) return this.publish(patch)
    const changed = this.stagePatch(patch)
    if (!changed) return false
    if (canContinue() && this.applyPlacement(patch, changed)) return true
    const retainedBatches = this.retainBatches(changed)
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
          // Panes that share a sort point are few: merging them is less work than sending them.
          if (!offload || !first || sortedAlone(first) || !mergesPage(entries))
            return [id, undefined] as const
          const result = await workers.run(
            {
              kind: 'merge',
              origin: this.grid.origin(first),
              entries: [...entries.values()].map((entry) => ({
                key: entry.key,
                part: entry.part,
                matrix: entry.matrix.elements,
              })),
            },
            { acrossAppends: true },
          )
          return [id, result.merged] as const
        }),
      )
      if (!canContinue() || !this.accepts(patch.revision)) {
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
          bytes += geometryUploadBytes(page.mesh.geometry)
          // The pages of a loading scene are replaced many times before they are drawn.
          if (!initialBudget) geometryUploads(this.root)?.upload(page.mesh)
          // Worker results may arrive after input or a frame change. Recheck the live budget.
          const burst = initialBudget?.coldFrame && initialBudget.remainingMs > 0 ? 4 : 1
          // Time and copied bytes bound a task. Yield to a task, not a frame: rendering still
          // interleaves, but idle time keeps building.
          if (performance.now() - started >= PAGE_TASK_MS * burst || bytes >= PAGE_BYTES * burst) {
            await (yieldUpload?.() ?? yieldTask())
            if (!canContinue() || !this.accepts(patch.revision)) {
              this.stats.rejectedResults++
              return false
            }
            started = performance.now()
            bytes = 0
          }
        }
        if (
          !canContinue() ||
          !this.accepts(patch.revision) ||
          [...retainedBatches.keys()].some((page) => this.pages.get(page.id) !== page)
        ) {
          this.stats.rejectedResults++
          return false
        }
        // Publication owns the pages from here: a throw inside it must not dispose live meshes.
        const published = new Map(replacements)
        replacements.clear()
        this.publishPages(changed, published, patch.tierOnly === true, retainedBatches)
        this.stats.rebuiltPages = rebuiltPages
        // Queued even while the pool starts: a pick before a BVH lands builds it on demand, and
        // every pick on a shape without one pays that build (a load on the main thread left all).
        this.shapeCache.prefetchBvhs(shapes)
        return true
      } finally {
        for (const page of replacements.values()) disposePage(page)
        this.pruneCells()
        this.shapeCache.collectShapes()
      }
    } catch (error) {
      if (!canContinue() || (error instanceof Error && error.name === 'StaleWorkerResultError'))
        return false
      return this.publish(patch)
    }
  }

  private publishPages(
    changed: PagePlan,
    replacements: Map<number, Page>,
    tierOnly = false,
    retainedBatches: Map<Page, CompilerPrimitive[]> = new Map(),
  ): boolean {
    const shadows = new Map<Material, string | null>()
    for (const page of replacements.values())
      for (const [key, entry] of page.entries) {
        const material = this.overrides.get(key) ?? entry.material
        if (!shadows.has(material)) shadows.set(material, opaqueShadowState(material))
      }
    for (const updates of retainedBatches.values())
      for (const entry of updates) {
        const material = this.overrides.get(entry.key) ?? entry.material
        if (!shadows.has(material)) shadows.set(material, opaqueShadowState(material))
      }
    const neutral = this.publicationShadowNeutral(
      changed,
      replacements,
      retainedBatches,
      shadows,
      tierOnly,
    )
    if (!neutral) this.shadowChange = true
    const commit = () => this.commitPages(changed, replacements, shadows, retainedBatches)
    if (tierOnly && neutral) withSuppressedLayoutRevision(commit)
    else commit()
    trackCompiledGeometry(this, this.standIns.size > 0)
    return true
  }

  private commitPages(
    changed: PagePlan,
    replacements: Map<number, Page>,
    shadows: Map<Material, string | null>,
    retainedBatches: Map<Page, CompilerPrimitive[]> = new Map(),
  ) {
    const uploads = geometryUploads(this.root)
    // stagePatch preserves the primitive object for peers of an edited slot. Their
    // GPU indices may move, but their semantic frames and proxy transforms did not.
    const repacked = new Set<string>()
    /** Repacked where they already were: not even their identity changes. */
    const retained = new Set<string>()
    for (const [id, page] of replacements) {
      let index = 0
      for (const [key, primitive] of page.entries) {
        const slot = this.identity.slots.get(key)
        if (slot?.pageId === id && slot.primitive === primitive) {
          repacked.add(key)
          if (slot.instanceId === index) retained.add(key)
        }
        index++
      }
    }
    const affectedNodes = new Set<string>()
    const retired = new Map<string, CompilerPrimitive>()
    const proxies = new Map<string, Mesh>()
    for (const id of changed.keys()) {
      const old = this.pages.get(id)
      if (!old) continue
      for (const key of old.entries.keys()) this.draws.removePreviewMesh(key)
      const storeyId = old.entries.values().next().value!.storeyId
      const pages = this.storeyPages.get(storeyId)!
      pages.delete(old)
      if (!pages.size) this.storeyPages.delete(storeyId)
      this.bounds.staleBounds(storeyId)
      old.alternate?.removeFromParent()
      old.mesh.removeFromParent()
      this.dirtyCells.add(old.cell.key)
      old.cell.pages.delete(id)
      const bucket = this.buckets.get(old.bucket)!
      bucket.delete(id)
      if (!bucket.size) this.buckets.delete(old.bucket)
      for (const [key, entry] of old.entries) {
        if (!repacked.has(key)) affectedNodes.add(entry.nodeId)
        if (entry.pickVolume || this.overrides.has(key) || this.shown.drawPreviews.has(key))
          retired.set(key, entry)
        if (retained.has(key)) continue
        const proxy = this.identity.slots.get(key)?.proxy
        if (proxy) {
          if (!repacked.has(key)) {
            this.standIns.get(entry.nodeId)?.sources?.delete(proxy)
            proxy.visible = false
            proxy.removeFromParent()
          }
          proxies.set(key, proxy)
        }
        this.glassKeys.delete(key)
        this.identity.delete(key)
        this.shadowMaterials.delete(key)
        if (--this.shapes.get(entry.geometryHash)!.users === 0)
          this.shapeCache.unusedShapes.add(entry.geometryHash)
      }
      disposePage(old)
      this.pages.delete(id)
      this.pageGeneration++
    }
    for (const [id, page] of replacements) {
      const storeyId = page.entries.values().next().value!.storeyId
      let pages = this.storeyPages.get(storeyId)
      if (!pages) {
        pages = new Set()
        this.storeyPages.set(storeyId, pages)
      }
      pages.add(page)
      this.bounds.staleBounds(storeyId)
      this.pages.set(id, page)
      this.pageGeneration++
      page.cell.pages.add(id)
      page.cell.group.add(page.mesh)
      uploads?.offer(page.mesh)
      page.cell.bounds.union(page.bounds)
      let bucket = this.buckets.get(page.bucket)
      if (!bucket) {
        bucket = new Set()
        this.buckets.set(page.bucket, bucket)
      }
      bucket.add(id)
      let index = 0
      for (const [key, primitive] of page.entries) {
        const instanceId = index++
        this.shadowMaterials.set(key, shadows.get(this.overrides.get(key) ?? primitive.material)!)
        if (retained.has(key)) continue
        if (!repacked.has(key)) affectedNodes.add(primitive.nodeId)
        this.shapes.get(primitive.geometryHash)!.users++
        this.shapeCache.unusedShapes.delete(primitive.geometryHash)
        const slot = { pageId: id, instanceId, primitive, proxy: proxies.get(key) }
        this.identity.set(key, slot)
        if ((primitive.part.metadata?.slotId ?? primitive.part.materialSlot) === 'glass')
          this.glassKeys.add(key)
        if (slot.proxy && !repacked.has(key)) {
          slot.proxy.visible = true
          this.proxy(slot)
        }
      }
    }
    for (const [key, old] of retired) {
      const next = this.identity.slots.get(key)?.primitive
      if (old.pickVolume !== next?.pickVolume) old.pickVolume?.dispose()
      if (
        old.part.metadata?.paintRole !== next?.part.metadata?.paintRole ||
        old.geometryHash !== next?.geometryHash
      ) {
        if (old.nodeType === 'wall') this.overrides.delete(key)
        this.shown.drawPreviews.delete(key)
      }
    }
    for (const [page, updates] of retainedBatches) {
      for (const entry of updates) {
        const key = entry.key
        const slot = this.identity.slots.get(key)!
        const old = slot.primitive
        if (old.pickVolume !== entry.pickVolume) old.pickVolume?.dispose()
        const material = this.overrides.get(key) ?? entry.material
        this.shadowMaterials.set(key, shadows.get(material)!)
        slot.primitive = entry
        page.entries.set(key, entry)
        affectedNodes.add(entry.nodeId)
        this.draws.refreshSlot(key, false, true)
        this.stats.matrixWrites++
      }
      if (updates.length) touchDraw(page.mesh)
      this.bounds.refitPage(page)
      const first = page.entries.values().next().value!
      this.dirtyCells.add(page.cell.key)
      this.bounds.staleBounds(first.storeyId)
    }
    this.stats.rebuiltPages = replacements.size
    this.pruneCells()
    for (const id of affectedNodes) {
      this.syncNodeStoreys(id)
      this.syncStandIn(id)
    }
    for (const page of replacements.values()) {
      const first = page.entries.values().next().value!
      page.mesh.layers.mask = first.part.metadata?.shadowOnly
        ? 1 << SHADOW_ONLY_LAYER
        : (this.storeyVisibility.get(first.storeyId)?.mask ?? 1 << SCENE_LAYER)
      // The page was built with its poses and bounds. Only what is presented otherwise is left.
      for (const [key, entry] of page.entries)
        if (this.shown.presented(key, entry, page)) this.draws.refreshSlot(key, !repacked.has(key))
    }
    for (const map of [
      this.shown.partMotions,
      this.previews,
      this.shown.displayMaterials,
      this.overrides,
      this.tints,
    ])
      for (const key of map.keys()) if (!this.identity.slots.has(key)) map.delete(key)
    this.shapeCache.collectShapes()
  }

  /**
   * Whether replacing these pages leaves every shadow as it was: the same parts at the same
   * poses, casting through materials that draw the same shadow depth (a paint that moves a node
   * to another material's page).
   */
  private publicationShadowNeutral(
    changed: PagePlan,
    replacements: Map<number, Page>,
    retainedBatches: Map<Page, CompilerPrimitive[]>,
    shadows: Map<Material, string | null>,
    tierOnly: boolean,
  ): boolean {
    for (const updates of retainedBatches.values())
      for (const entry of updates) {
        const previous = this.identity.slots.get(entry.key)?.primitive
        if (tierOnly && !previous?.part.castShadow && !entry.part.castShadow) continue
        if (!previous) return false
        const shadow = shadows.get(this.overrides.get(entry.key) ?? entry.material)!
        if (
          previous.storeyId !== entry.storeyId ||
          previous.geometryHash !== entry.geometryHash ||
          previous.part.visible !== entry.part.visible ||
          previous.part.castShadow !== entry.part.castShadow ||
          !previous.matrix.equals(entry.matrix) ||
          shadow === null ||
          shadow !== this.shadowMaterials.get(entry.key)
        )
          return false
      }
    // Per key, stopping at the first part added or removed: a loading scene's publications add
    // parts, and building a shadow state for every part of every page cost 20 ms each.
    const before = new Map<string, CompilerPrimitive>()
    for (const id of changed.keys()) {
      const old = this.pages.get(id)
      if (old)
        for (const [key, entry] of old.entries)
          if (!tierOnly || entry.part.castShadow) before.set(key, entry)
    }
    let after = 0
    for (const page of replacements.values())
      for (const [key, entry] of page.entries) {
        if (tierOnly && !entry.part.castShadow) continue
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

  /** Presentation is independent of live edits and moving subgroups. */
  present(nodeId: string, local: Matrix4 | null) {
    const keys = this.identity.nodes.get(nodeId)
    if (!keys) return
    const first = keys.values().next().value
    const frame = first ? this.identity.slots.get(first)?.primitive.frame : undefined
    if (local && frame)
      this.shown.presentation.set(
        nodeId,
        frame.clone().multiply(local).multiply(frame.clone().invert()),
      )
    else this.shown.presentation.delete(nodeId)
    for (const key of [...keys]) {
      const slot = this.identity.slots.get(key)!
      this.bounds.staleBounds(slot.primitive.storeyId)
      this.refreshPose(slot, !local)
    }
    this.onShadowsChanged?.()
  }

  localBounds(nodeId: string, out: Box3) {
    out.makeEmpty()
    for (const key of this.identity.nodes.get(nodeId) ?? []) {
      const { part, matrix, frame } = this.identity.slots.get(key)!.primitive
      if (!frame || part.visible === false || part.metadata?.shadowOnly) continue
      out.union(partBox(part, frame.clone().invert().multiply(matrix)))
    }
    return out
  }

  /** Move the parts of one preserved hinge or sash in result coordinates. Keep its host fixed. */
  previewGroup(nodeId: string, groupId: string, delta: Matrix4 | null, open?: boolean): void {
    for (const key of this.nodeKeys(nodeId)) {
      const slot = this.identity.slots.get(key)!
      const { part, storeyId } = slot.primitive
      if (part.parentId !== groupId) continue
      if (open !== undefined) slot.primitive.swingOpen = open
      if (delta) {
        const local = part.localMatrix ? new Matrix4().fromArray(part.localMatrix) : new Matrix4()
        this.shown.partMotions.set(key, local.clone().invert().multiply(delta).multiply(local))
      } else this.shown.partMotions.delete(key)
      this.bounds.staleBounds(storeyId)
      if (part.castShadow) this.onShadowsChanged?.()
      this.refreshPose(slot, !delta)
    }
  }

  /** View-only separation composes with ongoing edits. Published parts, outlines
   * and the picking BVH must all see the same pose, including late arrivals. */
  setPresentationLifts(next?: ReadonlyMap<string, number>) {
    const before = this.shown.lifts
    this.shown.lifts = next
    const pages = new Set<Page>()
    for (const id of new Set([...(before?.keys() ?? []), ...(next?.keys() ?? [])])) {
      if (before?.get(id) === next?.get(id)) continue
      if (!this.identity.nodes.has(id)) continue
      this.syncStandIn(id, false)
      for (const key of this.nodeKeys(id)) {
        this.draws.refreshSlot(key, true, true)
        const slot = this.identity.slots.get(key)!
        this.bounds.staleBounds(slot.primitive.storeyId)
        pages.add(this.pages.get(slot.pageId)!)
      }
    }
    const cells = new Set<Cell>()
    for (const page of pages) {
      this.bounds.refitPage(page, false)
      cells.add(page.cell)
    }
    for (const cell of cells) this.bounds.refitCell(cell)
    if (pages.size) this.onShadowsChanged?.()
  }

  /** Transient poses change only matrix textures. Page membership stays fixed until commit. */
  preview(key: string, matrix: Matrix4 | null): void {
    const slot = this.identity.slots.get(key)
    if (!slot) return
    this.bounds.staleBounds(slot.primitive.storeyId)
    const previous = this.previews.get(key) ?? slot.primitive.matrix
    const next = matrix ?? slot.primitive.matrix
    const material = this.overrides.get(key) ?? slot.primitive.material
    if (!previous.equals(next) && slot.primitive.part.castShadow && materialCastsShadow(material))
      this.onShadowsChanged?.()
    if (matrix) this.previews.set(key, matrix.clone())
    else this.previews.delete(key)
    this.syncStandIn(slot.primitive.nodeId, false)
    this.refreshPose(slot, !matrix)
  }

  private refreshPose(slot: CompilerSlot, reset: boolean) {
    this.draws.refreshSlot(slot.primitive.key)
    if (reset) this.bounds.refitPage(this.pages.get(slot.pageId)!)
    this.stats.matrixWrites++
  }

  // Copies: refreshing a slot of an instanced page can trade its place with another's.
  private keysOf(address: string): string[] {
    const { addresses, nodes } = this.identity
    return [...(addresses.get(address) ?? nodes.get(address) ?? [])]
  }

  private nodeKeys(nodeId: string): string[] {
    return [...(this.identity.nodes.get(nodeId) ?? [])]
  }

  /** Promote only the affected draws. Geometry and materials belong to the caller,
   * never to the immutable shape cache or an interaction proxy. */
  previewDraws(
    id: string,
    create: (geometry: BufferGeometry, entry: CompilerPrimitive) => DrawPreview | undefined,
  ) {
    const active = new Map<string, DrawPreview>()
    const release = () => {
      for (const [key, preview] of active) {
        if (this.shown.drawPreviews.get(key) === preview) {
          this.shown.drawPreviews.delete(key)
          this.draws.refreshSlot(key)
        }
        preview.dispose?.()
      }
      active.clear()
    }
    try {
      for (const key of this.nodeKeys(id)) {
        const entry = this.identity.slots.get(key)!.primitive
        if (entry.part.metadata?.shadowOnly || entry.pickOnly) continue
        const draw = create(
          this.shapeCache.posedShape(entry, this.shown.pose(entry)).geometry,
          entry,
        )
        if (!draw) continue
        active.set(key, draw)
        this.shown.drawPreviews.set(key, draw)
        this.draws.refreshSlot(key)
      }
    } catch (error) {
      release()
      throw error
    }
    return release
  }

  /** A scoped material change on matching parts, independent of the lifetime of a page. */
  previewMaterials(
    target: string,
    select: (part: PlainMeshPart, address: string) => Material | null | undefined,
  ) {
    const changes: { key: string; before?: Material; shown: Material }[] = []
    const restore = () => {
      for (const { key, before, shown } of changes.splice(0).reverse()) {
        const current = this.overrides.get(key) ?? this.identity.slots.get(key)?.primitive.material
        if (current === shown) this.setSlotOverride(key, before ?? null)
      }
    }
    try {
      for (const key of this.keysOf(target)) {
        const { part, address } = this.identity.slots.get(key)!.primitive
        const shown = select(part, address)
        if (!shown) continue
        changes.push({ key, before: this.overrides.get(key), shown })
        this.setSlotOverride(key, shown)
      }
    } catch (error) {
      restore()
      throw error
    }
    return changes.length ? Object.assign(restore, { commit: restore }) : null
  }

  // Presentation is independent of paint, tint and authoring previews. Keep the
  // override for late parts of this node, without constructing a mesh per pick.
  setInspectionMaterial(nodeId: string, material: Material | null) {
    if ((this.shown.inspectionMaterials.get(nodeId) ?? null) === material) return
    if (material) this.shown.inspectionMaterials.set(nodeId, material)
    else this.shown.inspectionMaterials.delete(nodeId)
    for (const key of this.nodeKeys(nodeId)) this.draws.refreshSlot(key)
    this.onShadowsChanged?.()
  }

  /** Material assignment on a proxy is the existing paint/tint seam. */
  setOverride(address: string, material: Material | null): void {
    for (const key of this.keysOf(address)) this.setSlotOverride(key, material)
  }

  /**
   * Tints compiled instances by semantic address or node id without materializing
   * any `CompilerStandIn` proxy or rebuilding pages. Layered independently over
   * `setOverride` so clearing a transient tint restores the underlying material.
   */
  setTint(address: string, tint: { color: number; amount?: number } | null): void {
    for (const key of this.keysOf(address)) {
      if (tint) {
        const next = { color: tint.color, amount: tint.amount ?? 0.35 }
        const current = this.tints.get(key)
        if (current && current.color === next.color && current.amount === next.amount) continue
        this.tints.set(key, next)
      } else {
        if (!this.tints.has(key)) continue
        this.tints.delete(key)
      }
      this.draws.refreshSlot(key)
    }
  }

  hasTint(address: string): boolean {
    const keys = this.identity.addresses.get(address) ?? this.identity.nodes.get(address)
    if (!keys) return false
    for (const key of keys) if (this.tints.has(key)) return true
    return false
  }

  setDisplayMaterial(key: string, material: Material | null) {
    const slot = this.identity.slots.get(key)
    if (!slot) return
    const next = material === slot.primitive.material ? null : material
    if ((this.shown.displayMaterials.get(key) ?? null) === next) return
    const previous = this.shown.resolveSlotMaterial(key, slot.primitive.material)
    if (next) this.shown.displayMaterials.set(key, next)
    else this.shown.displayMaterials.delete(key)
    const shown = this.shown.resolveSlotMaterial(key, slot.primitive.material)
    if (
      slot.primitive.part.castShadow &&
      previous !== shown &&
      (opaqueShadowState(previous) === null ||
        opaqueShadowState(previous) !== opaqueShadowState(shown))
    )
      this.onShadowsChanged?.()
    this.draws.refreshSlot(key)
  }

  private setSlotOverride(key: string, material: Material | null): void {
    const slot = this.identity.slots.get(key)
    if (!slot) return
    const next = opaqueShadowState(material ?? slot.primitive.material)
    if (next === null || next !== this.shadowMaterials.get(key)) this.onShadowsChanged?.()
    this.shadowMaterials.set(key, next)
    if (!material || material === slot.primitive.material) this.overrides.delete(key)
    else this.overrides.set(key, material)
    this.draws.refreshSlot(key)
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
      if (previous?.mask === next.mask) return
      for (const page of this.storeyPages.get(id) ?? []) {
        this.stats.visibilityPages++
        page.mesh.layers.mask =
          next.mask && page.entries.values().next().value!.part.metadata?.shadowOnly
            ? 1 << SHADOW_ONLY_LAYER
            : (next.mask ?? 1 << SCENE_LAYER)
        if (page.alternate) page.alternate.layers.mask = page.mesh.layers.mask
      }
      // Only independent masks or promoted draws need per-part work.
      for (const nodeId of this.nodeVisibility.keys()) {
        if (!this.nodeStoreys.get(nodeId)?.has(id)) continue
        for (const key of this.nodeKeys(nodeId)) this.draws.refreshSlot(key)
      }
      for (const key of this.previewMeshes.keys())
        if (this.identity.slots.get(key)?.primitive.storeyId === id) this.draws.refreshSlot(key)
    } else {
      const standIn = this.standIns.get(id)
      if (standIn) {
        const key = this.identity.nodes.get(id)?.values().next().value
        standIn.syncVisibility(
          next.visible !== false &&
            (!key || this.identity.slots.get(key)?.primitive.nodeVisible !== false),
        )
      }
      for (const key of this.nodeKeys(id)) this.draws.refreshSlot(key)
    }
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

  private readonly frameListeners = new Map<string, Set<() => void>>()

  /** Mixed children only need work when their compiled host changes. */
  onFrameChange(id: string, listener: () => void) {
    let listeners = this.frameListeners.get(id)
    if (!listeners) {
      listeners = new Set()
      this.frameListeners.set(id, listeners)
    }
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
      if (!listeners.size) this.frameListeners.delete(id)
    }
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
    }
    standIn.userData.storeyId = baseStoreyId
    const frame = slot.primitive.frame ?? slot.primitive.matrix
    const delta = this.shown.lifted(
      id,
      this.previews.get(slot.primitive.key) ?? slot.primitive.matrix,
    )
    standIn.matrix.copy(frame)
    if (delta !== slot.primitive.matrix)
      standIn.matrix.premultiply(delta.clone().multiply(slot.primitive.matrix.clone().invert()))
    const storey = this.storeys.get(baseStoreyId)
    if (storey) standIn.matrix.premultiply(storey.matrix)
    standIn.syncVisibility(
      slot.primitive.nodeVisible !== false && this.nodeVisibility.get(id)?.visible !== false,
    )
    standIn.matrixWorldNeedsUpdate = true
    standIn.updateWorldMatrix(true, false)
    standIn.userData.parentId = slot.primitive.parentId
    const parent = slot.primitive.parentId
      ? this.registry?.nodes.get(slot.primitive.parentId)
      : undefined
    if (parent) {
      parent.updateWorldMatrix(true, false)
      new Matrix4()
        .copy(parent.matrixWorld)
        .invert()
        .multiply(standIn.matrixWorld)
        .decompose(standIn.position, standIn.quaternion, standIn.scale)
    } else standIn.matrix.decompose(standIn.position, standIn.quaternion, standIn.scale)
    for (const listener of this.frameListeners.get(id) ?? []) listener()
    if (!refreshChildren || !standIn.sources) return
    for (const child of standIn.sources) {
      const member = this.identity.slots.get(child.userData.compilerKey)
      if (member) this.proxy(member)
    }
  }

  syncFrames(storeys: Iterable<string>): void {
    for (const storey of storeys)
      for (const id of this.storeyNodes.get(storey) ?? []) this.syncStandIn(id)
  }

  expandWorldBounds(target: Box3): void {
    this.bounds.expandWorldBounds(target)
  }

  expandStoreyBounds(id: string, target: Box3, shownOnly?: boolean): void {
    this.bounds.expandStoreyBounds(id, target, shownOnly)
  }

  expandNodeBounds(nodeId: string, target: Box3, shownOnly?: boolean): void {
    this.bounds.expandNodeBounds(nodeId, target, shownOnly)
  }

  forEachGlassMaterial(callback: (material: Material) => void) {
    for (const key of this.glassKeys)
      callback(this.overrides.get(key) ?? this.identity.slots.get(key)!.primitive.material)
  }

  forEachSlotMaterial(callback: (slotId: unknown, material: Material) => void): void {
    for (const [key, { primitive }] of this.identity.slots)
      callback(
        Object.hasOwn(primitive.part.metadata ?? {}, 'slotId')
          ? primitive.part.metadata!.slotId
          : primitive.part.materialSlot,
        this.overrides.get(key) ?? primitive.material,
      )
  }

  /** Read immutable shape buffers in world space without creating interaction or export proxies. */
  forEachGeometry(
    nodeId: string,
    visit: (
      geometry: BufferGeometry,
      matrix: Matrix4,
      part: PlainMeshPart,
      material: Material,
    ) => void,
    atRest = false,
  ) {
    this.root.updateWorldMatrix(true, false, true)
    for (const key of this.identity.nodes.get(nodeId) ?? []) {
      const entry = this.identity.slots.get(key)!.primitive
      if (entry.part.visible === false || entry.pickOnly || entry.part.metadata?.shadowOnly)
        continue
      const storey = this.storeys.get(entry.storeyId)
      if (!storey?.visible) continue
      storey.updateWorldMatrix(false, false, true)
      visit(
        this.shapeCache.shape(entry).geometry,
        (atRest ? entry.matrix : this.shown.pose(entry)).clone().premultiply(storey.matrixWorld),
        entry.part,
        entry.material,
      )
    }
  }

  forEachSource(
    nodeId: string,
    callback: (source: { slotId: unknown; material: Material; bounds: Box3 }) => void,
  ): void {
    this.root.updateWorldMatrix(true, false, true)
    for (const key of this.identity.nodes.get(nodeId) ?? []) {
      const primitive = this.identity.slots.get(key)?.primitive
      if (!primitive) continue
      const matrix = this.shown.pose(primitive).clone()
      const storey = this.storeys.get(primitive.storeyId)
      if (storey) {
        storey.updateWorldMatrix(false, false, true)
        matrix.premultiply(storey.matrixWorld)
      }
      const preview = this.shown.drawPreviews.get(key)
      const material = preview?.material ?? this.overrides.get(key) ?? primitive.material
      const slotId = Object.hasOwn(primitive.part.metadata ?? {}, 'slotId')
        ? primitive.part.metadata!.slotId
        : primitive.part.materialSlot
      const box = partBox(primitive.part, matrix)
      if (Array.isArray(material)) {
        for (const group of preview!.geometry!.groups) {
          const drawn = material[group.materialIndex ?? 0]
          if (drawn) callback({ slotId, material: drawn, bounds: box })
        }
      } else callback({ slotId, material, bounds: box })
    }
  }

  proxy(slot: CompilerSlot): Mesh {
    const { primitive } = slot
    const shape = this.shapeCache.shape(primitive)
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
      proxy.raycast = (raycaster, hits) => {
        const current = this.identity.slots.get(primitive.key)
        if (current?.proxy !== proxy) return
        const storey = this.storeys.get(current.primitive.storeyId)!
        storey.updateWorldMatrix(true, false, true)
        this.raycastPart(current.primitive, storey, raycaster, hits)
      }
      slot.proxy = proxy
    }
    const proxy = slot.proxy
    proxy.geometry = shape.geometry
    // Outline masks promote batched sources to the scene layer. Hidden and shadow-only
    // parts must stay out of the mask even when their semantic frame is selected.
    proxy.layers.mask = this.shown.mask(primitive) & (1 << SCENE_LAYER) ? 1 << BATCHED_LAYER : 0
    proxy.name = primitive.part.name ?? primitive.part.partId
    proxy.userData.slotId = Object.hasOwn(primitive.part.metadata ?? {}, 'slotId')
      ? primitive.part.metadata!.slotId
      : primitive.part.materialSlot
    Object.assign(proxy.userData, primitive.part.metadata)
    proxy.userData.parentId = primitive.parentId
    proxy.userData.storeyId = primitive.storeyId
    proxy.userData.partId = primitive.part.partId
    proxy.userData.pickRanges = primitive.part.pickRanges
    const group = this.pages.get(slot.pageId)!.cell.group
    this.root.updateWorldMatrix(true, false, true)
    group.parent!.updateWorldMatrix(false, false, true)
    proxy.matrixWorld.multiplyMatrices(group.parent!.matrixWorld, this.shown.pose(primitive))
    const standIn = this.standIns.get(primitive.nodeId)
    if (standIn) {
      // Force this frozen frame from the current root, without its materializing override.
      standIn.updateWorldMatrix(false, false, true)
      standIn.sources ??= new Set()
      standIn.sources.add(proxy)
      compiledSource.set(proxy, standIn)
      proxy.matrix.copy(standIn.matrixWorld).invert().multiply(proxy.matrixWorld)
    } else proxy.matrix.copy(proxy.matrixWorld)
    proxy.visible =
      primitive.part.visible !== false &&
      this.nodeVisibility.get(primitive.nodeId)?.visible !== false &&
      this.storeyVisibility.get(primitive.storeyId)?.visible !== false
    return proxy
  }

  private pruneCells(): void {
    for (const key of this.dirtyCells) {
      const cell = this.cells.get(key)!
      if (!cell.pages.size) {
        cell.group.removeFromParent()
        this.cells.delete(key)
      } else this.bounds.refitCell(cell)
    }
    for (const [key, members] of this.storeyNodes) if (!members.size) this.storeyNodes.delete(key)
    for (const [key, storey] of this.storeys)
      if (!storey.children.length) {
        storey.removeFromParent()
        this.storeys.delete(key)
        this.bounds.storeyDrawn.delete(key)
        this.grid.forget(key)
      }
    this.dirtyCells.clear()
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

  private raycastPart(
    entry: CompilerPrimitive,
    storey: Object3D,
    raycaster: Raycaster,
    hits: Intersection[],
  ) {
    if (
      !storey.visible ||
      entry.part.pickable === false ||
      entry.part.visible === false ||
      this.nodeVisibility.get(entry.nodeId)?.visible === false ||
      !(this.shown.mask(entry) & raycaster.layers.mask) ||
      this.pickingSuppressions.has(entry.nodeId)
    )
      return
    if (entry.pickVolume) {
      const frame = this.standIns.get(entry.nodeId)
      if (frame) {
        frame.updateWorldMatrix(true, false)
        entry.pickVolume.raycast(frame.matrixWorld, raycaster, hits)
      }
    }
    if (entry.pickOnly || entry.swingOpen) return
    local.copy(this.shown.pose(entry)).premultiply(storey.matrixWorld)
    if (!raycaster.ray.intersectsBox(copyBounds(rayBounds, entry.part, local))) return
    const shape = this.shapeCache.shape(entry)
    if (!shape.bvh) {
      shape.geometry.boundsTree = new MeshBVH(shape.geometry, { indirect: true })
      shape.bvh = true
    }
    const proxy = this.proxy(this.identity.slots.get(entry.key)!)
    acceleratedRaycast.call(proxy, raycaster, hits)
  }

  raycastNode(nodeId: string, raycaster: Raycaster, hits: Intersection[]) {
    this.root.updateWorldMatrix(true, false, true)
    for (const id of this.nodeStoreys.get(nodeId) ?? [])
      this.storeys.get(id)?.updateWorldMatrix(false, false, true)
    for (const key of this.identity.nodes.get(nodeId) ?? []) {
      const { primitive } = this.identity.slots.get(key)!
      this.raycastPart(primitive, this.storeys.get(primitive.storeyId)!, raycaster, hits)
    }
  }

  pick(raycaster: Raycaster, kinds?: ReadonlySet<string>, nodes?: ReadonlySet<string>) {
    const hits: Intersection[] = []
    // Update only the storey frames needed for the cell tests.
    // Force frozen frames too: updating a parent alone consumes its dirty flag.
    this.root.updateWorldMatrix(true, false, true)
    for (const storey of this.storeys.values()) storey.updateWorldMatrix(false, false, true)
    for (const cell of this.cells.values()) {
      if (
        !cell.group.visible ||
        !cell.group.parent?.visible ||
        !raycaster.ray.intersectsBox(
          rayBounds.copy(cell.bounds).applyMatrix4(cell.group.parent!.matrixWorld),
        )
      )
        continue
      for (const pageId of cell.pages) {
        const page = this.pages.get(pageId)!
        // Only a storey on the scene layer can admit node masks outside its own mask.
        if (!page.mesh.layers.isEnabled(SCENE_LAYER) && !page.mesh.layers.test(raycaster.layers))
          continue
        if (
          !raycaster.ray.intersectsBox(
            rayBounds.copy(page.bounds).applyMatrix4(cell.group.parent!.matrixWorld),
          )
        )
          continue
        for (const entry of page.entries.values()) {
          if (kinds?.has(entry.nodeType ?? '') === false || nodes?.has(entry.nodeId) === false)
            continue
          this.raycastPart(entry, cell.group.parent!, raycaster, hits)
        }
      }
    }
    return hits.sort(surfaceHitOrder)
  }

  clear(): void {
    this.heldTiers.clear()
    trackCompiledGeometry(this, false)
    for (const standIn of this.standIns.values()) standIn.release()
    this.standIns.clear()
    this.storeyPages.clear()
    this.bounds.storeyBounds.clear()
    this.bounds.storeyDrawn.clear()
    this.glassKeys.clear()
    this.storeyNodes.clear()
    this.nodeStoreys.clear()
    this.nodeVisibility.clear()
    this.storeyVisibility.clear()
    this.shown.displayMaterials.clear()
    this.shown.inspectionMaterials.clear()
    this.overrides.clear()
    this.shown.drawPreviews.clear()
    this.tints.clear()
    this.shadowMaterials.clear()
    this.islandNodes.clear()
    this.emptyNodes.clear()
    for (const { primitive } of this.identity.slots.values()) primitive.pickVolume?.dispose()
    this.pickingSuppressions.clear()
    for (const key of this.previewMeshes.keys()) this.draws.removePreviewMesh(key)
    for (const page of this.pages.values()) disposePage(page)
    for (const shape of this.shapes.values()) this.shapeCache.disposeShape(shape)
    this.root.clear()
    if (this.pages.size) this.pageGeneration++
    this.pages.clear()
    this.dirtyCells.clear()
    this.cells.clear()
    this.storeys.clear()
    this.grid.clear()
    this.buckets.clear()
    this.shapes.clear()
    this.shapeCache.unusedShapes.clear()
    this.shown.partMotions.clear()
    this.shown.presentation.clear()
    this.previews.clear()
    this.identity.clear()
    this.cleared?.()
  }
}
