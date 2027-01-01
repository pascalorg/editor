import {
  type AnyNode,
  type AnyNodeId,
  nodeRegistry,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import type { DocumentCommit } from '@pascal-app/core/document'
import type { AssetTiers } from '@pascal-app/core/registry'
import { Box3, Matrix4, Vector3 } from 'three'
import type { ViewerEngine } from '../../engine'
import type { CompilerPrimitive } from '../../engine/compiler/types'
import { isCameraMoving, isViewObserved } from '../../engine/view-motion'
import { CameraLoadOrder } from '../../lib/camera-load-priority'
import type { AssetTier } from '../../lib/compiled-asset'
import { shadowDepthVersion, withCompilerShadowSource } from '../../lib/shadow-cache'
import { markDerivedGeometryRevision } from '../../lib/shadow-urgency'
import { storeyUrgency } from '../../lib/storey-urgency'
import {
  bootstrapLevel,
  boundsInView,
  FOREGROUND_UPGRADES,
  getLodCaptureView,
  getViewerVisualBudget,
  projectedLevel,
  registerVisualOwner,
  tierJump,
  tierPoseChanged,
  type VisualAdmissionPriority,
  type VisualLevel,
  visualBudgetForCamera,
  visualLod0Required,
} from '../../lib/visual-lod'
import { lodShadow } from '../../lib/visual-lod-shadow'
import useViewer from '../../store/use-viewer'

/** Missing visuals that may load together. They publish as one batch, so its size is bounded. */
const MISSING_BATCH = 24
/** First meshes one frame may start: they are small, and nothing is drawn without them. */
const BOOTSTRAP_STARTS = 32
/** A drain can stall on the residency budget. Publish what it has after two quiet seconds. */
const HYDRATION_STALL_FRAMES = 120
/** Places one frame looks at while something else is under way. */
const SCAN_STEPS = 128

type Host = {
  /** Where the node stands, without what is being dragged. */
  world(node: AnyNode): Matrix4
  storeyOf(id: string): string
  /** The level of the mesh made for a node, or nothing when there is none. */
  madeLevel(id: string): VisualLevel | undefined
}

type Selection = {
  node: AnyNode
  tiers: AssetTiers<AnyNode>
  bounds: Box3
  world: Matrix4
  storeyId: string
  level: VisualLevel
  mesh: string | null
  /** The level its last build was asked for, while `level` follows the camera. */
  builtLevel: VisualLevel
  /** The depth maps that still hold the caster this place lost. */
  culledAt?: number
}

const assetOf = (node: AnyNode) => nodeRegistry.forNode(node)?.compiledAsset
const parentMatrix = (node: AnyNode) => sceneRegistry.nodes.get(node.parentId ?? '')?.matrixWorld

/** Chooses the level of detail of each model for the camera, and loads what it lacks in turn. */
export class VisualTiers {
  private readonly selections = new Map<AnyNodeId, Selection>()
  private scan?: MapIterator<[AnyNodeId, Selection]>
  private rescan = false
  private admissionDeferred = false
  private captureLoadError?: Error
  private readonly display = new Matrix4()
  /** What was asked for only to change a level, by what the depth maps hold of it meanwhile. */
  private readonly asked = new Map<string, 'resident' | 'missing' | number>()
  private deferredShadow = false
  private deferredGeometry = false
  private quietFrames = 0
  private hydrationDepth = -1
  private readonly lastPose = new Matrix4()
  private readonly lastProjection = new Matrix4()
  private readonly previousPose = new Matrix4()
  private lastShadow?: ReturnType<typeof lodShadow>
  private lastHeight = -1
  private lastLocked = false
  private lastCount = -1
  private lastJump = false
  private landing = false
  private frameId = 0
  private bootstraps = 0
  private captures = 0
  /** Ends each wait for a turn or for textures: a picture does not wait. */
  private readonly waits = new Set<() => void>()
  private readonly projection = { foreground: false, distanceSq: 0, pixels: 0 }
  private readonly queues: Record<VisualAdmissionPriority, Map<AnyNodeId, Choice>> = {
    missing: new Map(),
    upgrade: new Map(),
    downgrade: new Map(),
  }
  /** Until every place in view shows something, distant ones do not compete for a finer mesh. */
  private filling = true
  private deferredUpdates = false
  private readonly loadOrder = new CameraLoadOrder<AnyNodeId>()
  private readonly stops: (() => void)[]
  private disposed = false

  constructor(
    private readonly engine: ViewerEngine,
    private readonly host: Host,
  ) {
    this.stops = [
      registerVisualOwner(
        this.settleCapture,
        () => {
          this.refresh()
          engine.requestFrame('compiler-asset')
        },
        this.settleCapture,
      ),
      engine.onFrame('pre', (_, now) => {
        this.frameId = now
        this.bootstraps = 0
      }),
    ]
  }

  private get capturing() {
    return this.captures > 0 || visualLod0Required()
  }

  get stats() {
    return {
      prewarming: this.waits.size,
      scanning: !!this.scan || this.rescan,
      queued: Object.values(this.queues).reduce((total, queue) => total + queue.size, 0),
    }
  }

  /** What to build first: what is in hand or in place, then what the camera looks at. */
  readonly order = (ids: Iterable<AnyNodeId>, revision: number) =>
    this.loadOrder.next(ids, revision, this.engine.camera, (id) => {
      const node = useScene.document.transient.standing(id)
      const loadSphere = node && assetOf(node)?.loadSphere
      if (!loadSphere || useViewer.getState().selection.selectedIds.includes(id))
        return { first: true }
      return { sphere: loadSphere(node, parentMatrix(node)) }
    })

  /** Whether a publication of these leaves what the shadow maps hold as it is. */
  readonly isTierOnly = (ids: readonly AnyNodeId[]) =>
    !visualLod0Required() &&
    ids.length > 0 &&
    ids.every((id) => {
      const prior = this.asked.get(id)
      return prior === 'resident' || prior === shadowDepthVersion()
    })

  /** The mesh a node was built with last. Nothing when its model has only one. */
  selected(node: AnyNode): Pick<AssetTier, 'level' | 'mesh'> | undefined {
    if (!assetOf(node)?.tiers?.(node)) return
    const entry = this.selections.get(node.id)
    return { level: entry?.builtLevel ?? 2, mesh: entry?.mesh ?? null }
  }

  /** Chooses the mesh the build of a node starts from. Nothing when its model has only one. */
  select(node: AnyNode): AssetTier | undefined {
    const tiers = assetOf(node)?.tiers?.(node)
    if (!tiers) return
    const previous = this.selections.get(node.id)
    const world = this.host.world(node)
    const { min, max } = tiers.bounds()
    const entry: Selection = {
      node,
      tiers,
      bounds: new Box3(new Vector3(...min), new Vector3(...max)),
      storeyId: this.host.storeyOf(node.id),
      world,
      level: previous?.level ?? 2,
      builtLevel: 2,
      mesh: previous?.mesh ?? null,
    }
    const same = previous?.node === node && previous.world.equals(world)
    if (!same || this.capturing) {
      const next = this.choose(entry)
      if (!next.mesh || next.mesh === entry.mesh || this.capturing || this.admit(next)) {
        entry.mesh = next.mesh
        entry.level = next.level
      }
      this.refresh()
    }
    entry.builtLevel = entry.level
    if (!entry.mesh)
      entry.culledAt =
        this.asked.get(node.id) === 'resident'
          ? shadowDepthVersion()
          : same && !previous.mesh
            ? previous.culledAt
            : undefined
    this.selections.set(node.id, entry)
    return this.tier(entry)
  }

  private tier({ node, tiers, mesh, level }: Selection): AssetTier {
    const source = tiers.mesh(level)
    const drawn = this.host.madeLevel(node.id)
    const failed = (cause?: unknown) => {
      if (visualLod0Required() && !level)
        this.captureLoadError = new Error(`Cannot load LOD0 for ${node.id}`, { cause })
    }
    return {
      level,
      mesh: source && mesh,
      load: async (asset, placed, ctx) => {
        try {
          const loaded = await asset.load(source!.load(placed), ctx)
          if (loaded) getViewerVisualBudget(this.engine.renderer).loaded(mesh!, loaded.root)
          else failed()
          return loaded
        } catch (error) {
          failed(error)
          throw error
        }
      },
      // What replaces a mesh starts at once: it was admitted already. What fills an empty place
      // waits until the camera wants it next, unless a picture does.
      turn: drawn === undefined ? (start) => this.waitTurn(node, source!.file, start) : undefined,
      resident:
        drawn !== undefined && level < drawn
          ? (primitives) => this.waitTextures(primitives)
          : undefined,
    }
  }

  private waitTurn(node: AnyNode, file: string, start: () => void): (() => void) | undefined {
    if (this.capturing) {
      start()
      return
    }
    const run = () => {
      this.waits.delete(run)
      start()
    }
    this.waits.add(run)
    const sphere = assetOf(node)?.loadSphere?.(node, parentMatrix(node))
    const leave = this.tierBudget().outlines.request(
      { first: !sphere, sphere, file, id: node.id },
      run,
    )
    return () => {
      this.waits.delete(run)
      leave()
    }
  }

  private waitTextures(primitives: readonly CompilerPrimitive[]): Promise<void> | undefined {
    if (this.capturing) return
    const ready = this.engine.prewarmMaterialTextures(primitives.map(({ material }) => material))
    if (!ready) return
    let resume!: () => void
    const gate = new Promise<void>((done) => {
      resume = done
    })
    this.waits.add(resume)
    return Promise.race([ready, gate]).finally(() => this.waits.delete(resume))
  }

  private tierBudget() {
    return visualBudgetForCamera(this.engine.renderer, this.frameId, this.engine.camera)
  }

  private admit(next: Choice) {
    return (
      (next.interim && next.priority === 'missing' && this.bootstraps++ < BOOTSTRAP_STARTS) ||
      this.tierBudget().tryTier(next.priority, next.foreground, next.mesh, this.landing)
    )
  }

  private choose({ node, tiers, storeyId, world, bounds, level: current }: Selection) {
    const { engine, projection } = this
    const storey = engine.compiler.storeys.get(storeyId)
    const posed = storey ? this.display.multiplyMatrices(storey.matrix, world) : world
    const { height } = engine.viewportSize
    const project = (previous: VisualLevel) =>
      projectedLevel(bounds, posed, engine.camera, height, previous, tiers.lods, projection)
    const needed = visualLod0Required() ? 0 : project(current)
    let level = needed
    if (!this.capturing && !getLodCaptureView()) {
      // An empty place, or a far mesh that the camera has come close to.
      if (!engine.compiler.identity.nodes.has(node.id)) {
        // Off view it loads what looking back would need, unless it had nothing to load.
        if (level === 2 && !projection.pixels && tiers.mesh(2)) level = project(1)
        level = bootstrapLevel(level, projection.pixels || Infinity, tiers.standIns())
      } else if (!level && current === 2) level = bootstrapLevel(level, Infinity, tiers.standIns())
    }
    const mesh = tiers.mesh(level)?.key ?? null
    const priority: VisualAdmissionPriority =
      mesh &&
      this.host.madeLevel(node.id) === undefined &&
      (needed < 2 || boundsInView(bounds, posed, engine.camera))
        ? 'missing'
        : needed < current
          ? 'upgrade'
          : 'downgrade'
    return {
      level,
      mesh,
      priority,
      /** Shown on the way to the level it needs. */
      interim: level > needed,
      ...projection,
    }
  }

  /** Looks at every place again on the next frame. */
  refresh(): void {
    this.lastHeight = -1
  }

  private get loadsLeft() {
    return (
      Boolean(this.scan) ||
      this.queues.missing.size > 0 ||
      this.queues.upgrade.size > 0 ||
      this.busy
    )
  }

  /** What a drag rebuilds under the hand holds no level of detail back. */
  private get busy() {
    return (this.engine.documentCompiler?.pendingBesideDrag ?? 0) > 0
  }

  private invalidateDepth = () => this.engine.invalidateShadows(storeyUrgency())

  private bumpGeometry(derived: boolean): void {
    const { geometryRevision, bumpGeometryRevision } = useViewer.getState()
    if (derived) markDerivedGeometryRevision(geometryRevision + 1)
    bumpGeometryRevision()
  }

  private flushDeferred(force = false): void {
    if (this.disposed || (!this.deferredShadow && !this.deferredGeometry)) return
    if (!force && this.loadsLeft && ++this.quietFrames < HYDRATION_STALL_FRAMES) {
      this.engine.requestFrame('compiler-asset')
      // A resting eye watches the scene fill in: one map at a time, each after the last landed.
      const depth = shadowDepthVersion()
      if (!this.deferredShadow || !isViewObserved() || isCameraMoving()) return
      if (depth === this.hydrationDepth) return
      this.hydrationDepth = depth
      this.deferredShadow = false
      withCompilerShadowSource('hydration', this.invalidateDepth)
      return
    }
    const { deferredShadow, deferredGeometry } = this
    this.deferredShadow = false
    this.deferredGeometry = false
    this.quietFrames = 0
    if (deferredShadow) withCompilerShadowSource('hydration', this.invalidateDepth)
    if (deferredGeometry) this.bumpGeometry(true)
  }

  /**
   * Tells who reads shadows and geometry about a publication. A change of level leaves both alone;
   * assets that stream in are told together. `posedOnly`: nothing changed its shape.
   */
  published(ids: readonly AnyNodeId[], posedOnly: boolean): void {
    const { engine } = this
    const tierOnly = this.isTierOnly(ids)
    const hydration = !tierOnly && ids.length > 0 && ids.every((id) => this.asked.has(id))
    // Consume every publication, including visual-only depth differences. Never carry a
    // navigation swap's dirty bit into a later edit or an initial asset publication.
    const casterChanged = engine.compiler.takeShadowChange()
    const draining = hydration && !this.capturing && this.loadsLeft
    for (const id of ids) this.asked.delete(id)
    if (tierOnly) this.flushDeferred()
    else if (draining) {
      this.quietFrames = 0
      if (casterChanged) this.deferredShadow = true
      this.deferredGeometry = true
      engine.requestFrame('compiler-asset')
    } else {
      if (casterChanged) {
        this.deferredShadow = false
        withCompilerShadowSource(hydration ? 'hydration' : 'document', this.invalidateDepth)
      }
      if (!posedOnly) {
        this.deferredGeometry = false
        this.bumpGeometry(hydration)
      }
      this.flushDeferred(true)
    }
    if (this.deferredUpdates) engine.requestFrame('compiler-asset')
  }

  /** The node is built again for another reason than its level. */
  forget(id: string): void {
    this.asked.delete(id)
  }

  /** The compiler does not draw the node any more. */
  remove(id: AnyNodeId): void {
    this.selections.delete(id)
    this.asked.delete(id)
  }

  commit({ kind, base, revision, changedIds, patch }: DocumentCommit): void {
    if (kind === 'load' && base.epoch === revision.epoch) {
      // More of the scene arrived. What already streams in is not an edit.
      for (const id of changedIds) this.asked.delete(id)
      this.refresh()
    } else if (changedIds.size || patch.materialChanges.length || patch.pluginInstallState) {
      this.asked.clear()
      this.flushDeferred(true)
      this.refresh()
    }
    for (const id of changedIds) if (!useScene.document.get(id)) this.remove(id)
  }

  update(force = false): void {
    const { selections, engine } = this
    if (!selections.size) {
      this.flushDeferred()
      return
    }
    const { camera } = engine
    const locked = visualLod0Required()
    const immediate = force || locked
    const busy = !immediate && this.busy
    const pose = camera.matrixWorld
    const lensChanged = !camera.projectionMatrix.equals(this.lastProjection)
    const refresh =
      force ||
      this.lastShadow !== lodShadow(camera) ||
      selections.size !== this.lastCount ||
      locked !== this.lastLocked ||
      engine.viewportSize.height !== this.lastHeight ||
      lensChanged
    const moved = !this.previousPose.equals(pose) || lensChanged
    const scanPose = tierPoseChanged(this.lastPose, pose)
    const jump = tierJump(this.previousPose, pose)
    this.landing = jump || (this.lastJump && moved && !scanPose)
    this.lastJump = jump
    this.previousPose.copy(pose)
    this.tierBudget()
    const drain = !immediate && !moved && !busy
    // Finish the final pose together, including the already visited prefix of a moving scan.
    if (refresh || scanPose || (drain && (this.scan || !this.lastPose.equals(pose)))) {
      if (drain || immediate || locked !== this.lastLocked) {
        this.scan = undefined
        this.rescan = false
        this.clearQueues()
      }
      // Keep the cursor across poses. Restarting at the first key starves the tail.
      if (this.scan) this.rescan = true
      else this.scan = selections.entries()
      this.lastPose.copy(pose)
      this.lastProjection.copy(camera.projectionMatrix)
      this.lastHeight = engine.viewportSize.height
      this.lastLocked = locked
      this.lastShadow = lodShadow(camera)
      this.lastCount = selections.size
    }
    if (!this.scan && !this.deferredUpdates) {
      this.flushDeferred()
      return
    }
    const budget = engine.frameBudget
    // Budget settled projection separately from builds, uploads and cold tiers.
    if (drain && budget && !budget.tryStart('visual-tiers')) {
      this.flushDeferred()
      engine.requestFrame('compiler-asset')
      return
    }
    let remaining = SCAN_STEPS
    const admitWork = () =>
      immediate || drain || (remaining-- > 0 && (!budget || budget.tryStart('visual-tiers')))
    // A time-limited scan can exhaust the CPU budget before the count limit.
    // Give waiting admissions first turn on the next frame, then resume the cursor.
    const scanFirst = immediate || drain || !this.admissionDeferred
    this.admissionDeferred = false
    while (
      scanFirst &&
      this.scan &&
      (immediate || drain || remaining > MISSING_BATCH) &&
      admitWork()
    ) {
      const cursor = this.scan.next()
      if (cursor.done) {
        this.scan = this.rescan ? selections.entries() : undefined
        this.rescan = false
        break
      }
      this.look(...cursor.value)
    }
    if (this.filling && !this.scan)
      this.filling = [...this.queues.missing.values()].some((next) => next.pixels > 0)
    this.admitQueues({ immediate, busy, drain, moved, scanFirst, admitWork })
    this.deferredUpdates = !!this.scan || Object.values(this.queues).some((queue) => queue.size > 0)
    if (this.scan || (this.deferredUpdates && !busy)) engine.requestFrame('compiler-asset')
    this.flushDeferred()
  }

  /** Queues a place whose mesh is not the one the camera needs. */
  private look(id: AnyNodeId, entry: Selection): void {
    for (const queue of Object.values(this.queues)) queue.delete(id)
    const next = this.choose(entry)
    if (next.mesh === entry.mesh) entry.level = next.level
    else this.queues[next.priority].set(id, next)
  }

  private admitQueues({
    immediate,
    busy,
    drain,
    moved,
    scanFirst,
    admitWork,
  }: Record<'immediate' | 'busy' | 'drain' | 'moved' | 'scanFirst', boolean> & {
    admitWork(): boolean
  }): void {
    const { dirtyNodes } = useScene.getState()
    for (const priority of ['upgrade', 'missing', 'downgrade'] as const) {
      const queue = this.queues[priority]
      if (!queue.size || (busy && priority === 'downgrade')) continue
      const batch = priority === 'missing' ? MISSING_BATCH : FOREGROUND_UPGRADES
      // Interactive batches publish atomically. Bound additions so a slow build
      // can finish even during continuous navigation.
      if (busy && this.asked.size >= batch) continue
      const candidates =
        immediate || priority === 'downgrade'
          ? queue
          : [...queue].sort(
              ([, a], [, b]) =>
                Number(b.foreground) - Number(a.foreground) ||
                b.pixels - a.pixels ||
                a.distanceSq - b.distanceSq,
            )
      for (const [id, queued] of candidates) {
        // A hole in view does not wait for the loads in flight, nor does a visible landmark.
        const urgent = queued.foreground || (priority === 'missing' && queued.pixels > 0)
        if (busy && (this.asked.size >= batch || !urgent)) break
        if (this.filling && !immediate && priority === 'upgrade' && !queued.foreground) break
        if (busy && (this.asked.has(id) || dirtyNodes.has(id))) continue
        if (moved && !immediate && !this.landing && priority !== 'missing' && !queued.foreground)
          continue
        if (!admitWork()) {
          this.admissionDeferred = scanFirst
          break
        }
        const entry = this.selections.get(id)
        if (!entry) {
          queue.delete(id)
          continue
        }
        // An old pose may no longer need this mesh. Revalidate only a candidate.
        const next = immediate ? queued : this.choose(entry)
        if (next.mesh === entry.mesh || next.priority !== priority) {
          this.look(id, entry)
          continue
        }
        if (busy && !next.foreground && !(priority === 'missing' && next.pixels > 0)) continue
        if (!immediate && !this.admit(next)) {
          if (drain) continue
          break
        }
        // Nothing else asks for the rest of the way to a camera at rest.
        if (!next.interim || priority === 'missing') queue.delete(id)
        entry.level = next.level
        entry.mesh = next.mesh
        const prior =
          this.host.madeLevel(id) === undefined ? (entry.culledAt ?? 'missing') : 'resident'
        if (!immediate && !dirtyNodes.has(id)) this.asked.set(id, prior)
        else this.asked.delete(id)
        this.engine.documentCompiler?.invalidateNode(id)
      }
    }
  }

  private clearQueues(): void {
    for (const queue of Object.values(this.queues)) queue.clear()
  }

  /** Everything built, and every held change of level drawn. */
  async settle(signal?: AbortSignal): Promise<void> {
    await this.engine.documentCompiler?.settle(undefined, signal)
    await this.engine.compiler.heldTiers.flush()
    this.flushDeferred(true)
  }

  private settleCapture = async (): Promise<void> => {
    this.captures++
    try {
      this.endWaits()
      this.captureLoadError = undefined
      this.asked.clear()
      await this.engine.documentCompiler?.settle()
      this.update(true)
      await this.settle()
      if (this.captureLoadError) throw this.captureLoadError
    } finally {
      this.captures--
      this.refresh()
    }
  }

  private endWaits(): void {
    for (const resume of [...this.waits]) resume()
  }

  /** All is chosen anew: another scene, or another look. */
  reset(): void {
    this.endWaits()
    this.clearQueues()
    this.filling = true
    this.selections.clear()
    this.scan = undefined
    this.rescan = false
    this.admissionDeferred = false
    this.asked.clear()
    this.flushDeferred(true)
    this.deferredUpdates = false
    this.refresh()
  }

  dispose(): void {
    this.disposed = true
    for (const stop of this.stops) stop()
    this.reset()
  }
}

type Choice = {
  level: VisualLevel
  mesh: string | null
  priority: VisualAdmissionPriority
  interim: boolean
  foreground: boolean
  distanceSq: number
  pixels: number
}
