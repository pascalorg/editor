import type { Object3D, Scene } from 'three'
import { ClippingGroup } from 'three/webgpu'
import { pendingFramesBesideDrag } from '../lib/compiled-frame-sync'
import { scenePendingWork } from '../lib/perf-pending-work'
import { markCachedShadows, releaseShadowLight, type shadowSubmissions } from '../lib/shadow-cache'
import { geometryUploads } from './geometry-uploads'
import { BakeAhead } from './static-render-ahead'
import { selfDrawn } from './static-render-collect'
import { DynamicLinkedVisualPool } from './static-render-dynamic-consolidate'
import { diffNodesForChangedLevels } from './static-render-edits'
import { type RenderPassInput, renderPartitionedPass } from './static-render-pass'
import { SliceRebakeQueue } from './static-render-rebake-queue'
import {
  computeAttachedLevelsSignature,
  computeSectionShadowSignature,
} from './static-render-shadow-signatures'
import {
  bakePartitionedScene,
  disposePartitionedSnapshot,
  isAttachedAndVisible,
  isSliceStale,
  type PartitionedSnapshot,
  rebakeLevelSlice,
} from './static-render-slices'
import { SteadyFrame, type SteadyStats } from './static-render-steady'
import {
  type BakeCounts,
  type CrossStoreyStats,
  type CullableMesh,
  emptyBakeCounts,
  type ShadowLight,
} from './static-render-types'
import type { StaticSceneGuard } from './types'

export type StaticRenderMode = 'off' | 'on' | 'with-bundles'

export function resolveStaticRenderMode(option?: boolean, search?: string): StaticRenderMode {
  if (option === false) return 'off'
  try {
    const raw = search ?? (typeof window === 'undefined' ? '' : window.location.search)
    if (raw) {
      const params = new URLSearchParams(raw)
      const explicit = params.get('staticScene') ?? params.get('phase6')
      if (explicit === 'off' || explicit === '0' || explicit === 'false') return 'off'
      if (explicit === 'bundles' || explicit === 'baked-bundles') return 'with-bundles'
      if (explicit === 'on' || explicit === '1' || explicit === 'baked') return 'on'
    }
  } catch {
    // Ignore inaccessible location.
  }
  return 'on'
}

export type StaticRenderStats = BakeCounts &
  CrossStoreyStats &
  SteadyStats & {
    mode: StaticRenderMode
    ready: boolean
    bakes: number
    levelRebakes: number
    levelCount: number
    liveLevelsLastFrame: number
    bakedFrames: number
    fallbackFrames: number
    shadowFallbacks: number
    editInvalidations: number
    lastSyncMs: number
    liveLinkedVisualActive: number
    activeChildrenLastFrame: number
    culledOutLastPass: number
    lastFallbackReason: string | null
    lastInvalidationReason: string | null
  }

type HostWindow = Window & { __pascalStaticScene?: () => StaticRenderStats }

const EMPTY_LEVEL_SET: ReadonlySet<string> = new Set()
const RECENT_EDIT_TTL_FRAMES = 10
/** Quiet frames before the bake is made at rest, so the first motion does not wait for it. */
const PREBAKE_IDLE_FRAMES = 2
/** An edit at rest drops the bake. Waiting longer keeps a series of edits from paying for each. */
const REBAKE_IDLE_FRAMES = 30
/** Baked frames that may build live pools without the steady budget. */
const WARMUP_FRAMES = 4
/** Slices nobody is editing are re-checked in rotation, so a tall tower costs a fixed scan. */
const MAX_STALE_CHECKS_PER_FRAME = 4

type PrepareOptions = {
  presented: boolean
  hasDirtyHydration: boolean
  bypass: boolean
  moving: boolean
  walkActive: boolean
  shadowsEnabled: boolean
  compilerGeneration?: number
  guard?: StaticSceneGuard
}

export class StaticRenderScene {
  readonly mode: StaticRenderMode
  readonly ahead = new BakeAhead()
  private snapshot: PartitionedSnapshot | null = null
  private scene: Scene | null = null
  private staleCursor = 0
  private armed = false
  private moving = false
  private idleSettledFrames = 0
  private initialLoadSettled = false
  private bakedNodesRef: object | null = null
  private bakedGeometryRevision = -1
  private castingLights: ShadowLight[] = []
  private syncedCompilerGeneration = -1
  private compilerSyncNeeded = false
  private readonly rebakes = new SliceRebakeQueue()
  private readonly recentEditedSliceIds = new Set<string>()
  private recentEditTtl = 0
  /** Recently edited where the compiler draws. Native things that stand there can move with it. */
  private readonly compiledEdits = new Set<string>()
  private activeLiveLevels: ReadonlySet<string> = EMPTY_LEVEL_SET
  private activeShadowOnlyLevels: StaticSceneGuard['shadowOnlyLevels'] = undefined
  private activeInteractiveObjects: StaticSceneGuard['interactiveObjects'] = undefined
  private activeSectionCut = false
  private shadowsRenderingThisFrame = false
  private lastAttachedLevelsSig: string | null = null
  private lastSectionShadowSig: string | null = null
  private readonly sectionProxy = new ClippingGroup()
  /** Survives rebakes: it re-checks every source it draws, on every frame. */
  private readonly livePools = new DynamicLinkedVisualPool()
  private readonly intactSources = new Set<Object3D>()
  private readonly steady = new SteadyFrame()
  private readonly activeChildren: Object3D[] = []
  private readonly clippedActiveChildren: Object3D[] = []
  private readonly passCullables: { mesh: Object3D; worldBounds: CullableMesh['worldBounds'] }[] =
    []
  private readonly submissions: ReturnType<typeof shadowSubmissions> = []
  private readonly stats: StaticRenderStats

  static create(option?: boolean): StaticRenderScene | undefined {
    const mode = resolveStaticRenderMode(option)
    return mode === 'off' ? undefined : new StaticRenderScene(mode)
  }

  private constructor(mode: StaticRenderMode) {
    this.mode = mode
    this.stats = {
      ...emptyBakeCounts(),
      mode,
      ready: false,
      bakes: 0,
      levelRebakes: 0,
      levelCount: 0,
      liveLevelsLastFrame: 0,
      bakedFrames: 0,
      fallbackFrames: 0,
      shadowFallbacks: 0,
      editInvalidations: 0,
      lastSyncMs: 0,
      liveLinkedVisualActive: 0,
      activeChildrenLastFrame: 0,
      culledOutLastPass: 0,
      crossStoreyMeshes: 0,
      crossStoreySegments: 0,
      crossStoreyColorRuns: 0,
      crossStoreyShadowRuns: 0,
      dynamicSourcesClaimed: 0,
      dynamicSourcesMerged: 0,
      steadyFrames: 0,
      steadyRefusals: {},
      lastSteadyRefusal: null,
      livePools: 0,
      livePooledSources: 0,
      lastFallbackReason: null,
      lastInvalidationReason: null,
    }
    if (typeof window !== 'undefined') {
      ;(window as HostWindow).__pascalStaticScene = () => this.getStats()
    }
  }

  get keepBundles(): boolean {
    return this.mode === 'with-bundles'
  }

  get isReady(): boolean {
    return this.snapshot !== null
  }

  getStats(): StaticRenderStats {
    return { ...this.stats, steadyRefusals: { ...this.stats.steadyRefusals } }
  }

  private clearReady(): void {
    if (!this.scene) return
    this.scene.userData.__staticRenderReady = false
    this.scene.userData.__staticRenderCensus = undefined
  }

  invalidate(reason?: 'edit', detail?: string): void {
    this.clearReady()
    this.idleSettledFrames = 0
    const snap = this.snapshot
    if (!snap) return
    this.snapshot = this.ahead.bake = null
    this.bakedNodesRef = null
    this.bakedGeometryRevision = -1
    this.syncedCompilerGeneration = -1
    this.compilerSyncNeeded = false
    this.lastAttachedLevelsSig = null
    this.lastSectionShadowSig = null
    this.rebakes.clear()
    this.recentEditedSliceIds.clear()
    this.compiledEdits.clear()
    this.recentEditTtl = 0
    this.stats.ready = false
    this.stats.levelCount = 0
    if (reason === 'edit') this.stats.editInvalidations++
    if (detail) this.stats.lastInvalidationReason = detail
    disposePartitionedSnapshot(snap)
    this.steady.clear()
    this.activeChildren.length = 0
    this.clippedActiveChildren.length = 0
    this.passCullables.length = 0
  }

  dispose(): void {
    this.invalidate()
    this.castingLights = []
    this.livePools.dispose()
    this.scene = null
    this.armed = false
    this.initialLoadSettled = false
    if (typeof window !== 'undefined') {
      delete (window as HostWindow).__pascalStaticScene
    }
  }

  /** Returns whether this frame can draw the bake. Readers of the ready flag never see a fallback. */
  prepare(scene: Scene, opts: PrepareOptions): boolean {
    if (this.scene !== scene) this.clearReady()
    this.scene = scene
    this.moving = opts.moving
    const useBaked = this.prepareBake(scene, opts)
    if (!useBaked) this.clearReady()
    if (!opts.bypass && !opts.hasDirtyHydration) geometryUploads(scene)?.drain(opts.moving)
    return useBaked
  }

  private prepareBake(scene: Scene, opts: PrepareOptions): boolean {
    const guard = opts.guard
    const compilerGen = opts.compilerGeneration ?? -1
    const liveLevels = guard?.liveLevelIds ?? EMPTY_LEVEL_SET
    const hasScopedLiveEdit = liveLevels.size > 0 && !guard?.hasGlobalLiveEdit
    const hasGlobalDirty =
      Boolean(guard?.hasGlobalLiveEdit) || (Boolean(guard?.hasDirtyNodes) && !hasScopedLiveEdit)

    if (
      !this.initialLoadSettled &&
      opts.presented &&
      !opts.hasDirtyHydration &&
      !guard?.hasDirtyNodes &&
      pendingFramesBesideDrag() === 0 &&
      guard?.hasNodes !== false
    ) {
      this.initialLoadSettled = true
    }

    let shadowCastersChanged = hasScopedLiveEdit
    let shadowAuthoringChanged = hasScopedLiveEdit

    // 1) Track edits: scope per-level changes to individual slices; only full-invalidate
    //    when non-level structure (site/building/levels added or removed) changes.
    if (this.snapshot && guard) {
      if (hasScopedLiveEdit) {
        for (const id of liveLevels) {
          this.rebakes.dirty.add(id)
          this.recentEditedSliceIds.add(id)
        }
        this.recentEditTtl = RECENT_EDIT_TTL_FRAMES
      }

      if (guard.nodesRef !== this.bakedNodesRef) {
        const diff = diffNodesForChangedLevels(
          this.bakedNodesRef,
          guard.nodesRef,
          guard.linkedDependentsByProto,
          guard.compilerDraws,
        )
        const edited = [...diff.changedLevels, ...diff.compiledLevels]
        const { levels } = this.snapshot
        if (diff.rootChanged) {
          this.invalidate('edit', 'nodes-root-changed')
        } else if (edited.length > 0) {
          if (edited.some((id) => !levels.has(id))) {
            this.invalidate('edit', 'nodes-unknown-level')
          } else {
            for (const id of diff.changedLevels) {
              const wasAlreadyDirty = this.rebakes.dirty.has(id)
              this.rebakes.dirty.add(id)
              this.recentEditedSliceIds.add(id)
              // When a node is added/deleted/undone without a preceding drag, wait 1 frame so
              // React commits the new/removed renderer meshes before rebaking the level slice.
              if (!wasAlreadyDirty && !hasScopedLiveEdit) {
                this.rebakes.deferred.add(id)
              }
            }
            for (const id of diff.compiledLevels) {
              this.compiledEdits.add(id)
              this.recentEditedSliceIds.add(id)
            }
            this.recentEditTtl = RECENT_EDIT_TTL_FRAMES
            this.bakedNodesRef = guard.nodesRef
            shadowCastersChanged = true
            shadowAuthoringChanged = true
          }
        } else {
          this.invalidate('edit', 'nodes-ref-changed')
        }
      } else if (guard.geometryRevision !== this.bakedGeometryRevision) {
        // Unlike the viewer's own revision, this one never counts derived work. A window that swings
        // open in a walk may have no other announcement.
        shadowCastersChanged = true
        shadowAuthoringChanged = true
        if (this.rebakes.dirty.size > 0) {
          // Dirty slices already queued for incremental rebake once settled.
        } else if (this.recentEditedSliceIds.size > 0) {
          for (const id of this.recentEditedSliceIds) this.rebakes.dirty.add(id)
          this.recentEditTtl = RECENT_EDIT_TTL_FRAMES
        } else {
          this.invalidate('edit', 'geometry-revision')
        }
      } else if (hasGlobalDirty) {
        this.invalidate('edit', 'global-dirty')
      }

      for (const id of this.compiledEdits) {
        if (!this.snapshot?.levels.get(id)?.sources.hasMoved()) continue
        this.compiledEdits.delete(id)
        this.rebakes.dirty.add(id)
      }

      if (this.snapshot && compilerGen >= 0 && compilerGen !== this.syncedCompilerGeneration) {
        this.syncedCompilerGeneration = compilerGen
        this.compilerSyncNeeded = true
      }
    }

    // 2) Bypass for captures, XR, isolation, xray, exploded, wallMode, debug views, or global edits.
    if (opts.bypass || !opts.presented || guard?.interactiveBypass || hasGlobalDirty) {
      if (
        guard?.interactiveBypass &&
        this.snapshot &&
        guard.sectionActive &&
        !this.snapshot.sectionRoot
      ) {
        this.invalidate(undefined, 'section-bypass')
      }
      this.stats.lastFallbackReason = opts.bypass
        ? 'bypass'
        : !opts.presented
          ? 'not-presented'
          : guard?.interactiveBypass
            ? 'interactive-bypass'
            : 'global-dirty'
      this.stats.fallbackFrames++
      this.idleSettledFrames = 0
      return false
    }

    // 3) Stay dormant during initial load so quiescence & RenderBundles warmup complete unmodified.
    //    Once settled and armed, `hasDirtyHydration` never locks the viewer out of the fast path.
    let checkEverySlice = false
    if (!this.armed) {
      if (!this.initialLoadSettled || opts.hasDirtyHydration || pendingFramesBesideDrag() > 0) {
        this.idleSettledFrames = 0
        this.stats.lastFallbackReason = 'initial-hydration'
        this.stats.fallbackFrames++
        return false
      }
      if (opts.walkActive || opts.moving || guard?.walkthroughMode) {
        this.armed = true
        // A bake made at rest has not been checked since.
        checkEverySlice = true
      } else {
        const editing =
          hasScopedLiveEdit || Boolean(guard?.hasDirtyNodes) || scenePendingWork.size > 0
        this.idleSettledFrames = editing ? 0 : this.idleSettledFrames + 1
        const wait = this.stats.bakes > 0 ? REBAKE_IDLE_FRAMES : PREBAKE_IDLE_FRAMES
        if (this.idleSettledFrames >= wait && !this.snapshot) {
          this.snapshot = this.ahead.bake = this.bake(scene, guard, compilerGen)
        }
        this.stats.lastFallbackReason = 'not-armed-idle'
        this.stats.fallbackFrames++
        return false
      }
    }

    const single = opts.moving && !checkEverySlice
    // 4) Validate structural invariants on the existing partitioned bake.
    if (this.snapshot) {
      const snap = this.snapshot
      if (isSliceStale(snap.root, scene)) {
        this.invalidate('edit', 'root-stale')
      } else {
        const levelCount = snap.levels.size
        let index = 0
        for (const [levelId, slice] of snap.levels) {
          const turn = (index++ - this.staleCursor + levelCount) % levelCount
          if (liveLevels.has(levelId)) {
            if (isSliceStale(slice, scene)) this.rebakes.dirty.add(levelId)
            continue
          }
          const obj = slice.levelObj
          if (!obj) continue
          const attached = isAttachedAndVisible(obj, scene)
          const shadowOnly = Boolean(guard?.shadowOnlyLevels?.has(obj))
          if (slice.pendingBake) {
            if (attached && !shadowOnly) this.rebakes.dirty.add(levelId)
            continue
          }
          if (
            (attached && Math.abs(obj.position.y - slice.bakedY) > 1e-4) ||
            ((checkEverySlice || turn < MAX_STALE_CHECKS_PER_FRAME) &&
              isSliceStale(slice, scene, single && this.rebakes.holdsSwaps(levelId)))
          ) {
            // One that waits for its turn stays stale, and has renewed the shadows already.
            shadowCastersChanged ||= guard?.hasDirtyNodes || !this.rebakes.dirty.has(levelId)
            this.rebakes.dirty.add(levelId)
          }
        }
        if (levelCount > 0) {
          this.staleCursor = (this.staleCursor + MAX_STALE_CHECKS_PER_FRAME) % levelCount
        }
      }
    }

    // 5) Initial full bake (once settled) or incremental per-level rebake.
    if (!this.snapshot) {
      if (
        !this.initialLoadSettled ||
        (!this.armed && (opts.hasDirtyHydration || pendingFramesBesideDrag() > 0))
      ) {
        this.stats.lastFallbackReason = 'pre-bake-wait'
        this.stats.fallbackFrames++
        return false
      }
      if (this.stats.bakes > 0) shadowCastersChanged = true
      this.snapshot = this.bake(scene, guard, compilerGen)
    } else if (this.rebakes.dirty.size > 0 && !guard?.hasDirtyNodes) {
      const snap = this.snapshot
      const { due, waiting } = this.rebakes.take(snap.levels, liveLevels, single)
      for (const levelId of due) {
        if (rebakeLevelSlice(snap, scene, levelId, guard)) {
          this.rebakes.done(levelId)
          this.stats.levelRebakes++
        } else {
          this.invalidate('edit', 'rebake-level-missing')
          this.stats.lastFallbackReason = 'rebake-level-missing'
          this.stats.fallbackFrames++
          return false
        }
      }
      if (due.length > 0) {
        // Finding the change has already renewed the shadows, and live storeys cast the same ones.
        if (waiting === 0) {
          shadowCastersChanged = true
          if (this.recentEditedSliceIds.size > 0) shadowAuthoringChanged = true
        }
        this.bakedNodesRef = guard?.nodesRef ?? this.bakedNodesRef
        this.bakedGeometryRevision = guard?.geometryRevision ?? this.bakedGeometryRevision
        Object.assign(this.stats, snap.counts, {
          ready: true,
          levelCount: snap.levels.size,
        })
      }
    }

    if (this.rebakes.dirty.size === 0 && liveLevels.size === 0 && this.recentEditTtl > 0) {
      this.recentEditTtl--
      if (this.recentEditTtl === 0) {
        this.recentEditedSliceIds.clear()
        this.compiledEdits.clear()
      }
    }

    if (guard?.sectionActive && !this.snapshot.sectionRoot) {
      this.stats.lastFallbackReason = 'section-no-root'
      this.stats.fallbackFrames++
      return false
    }

    // 6) Mark cached shadow maps: invalidate on live edits, rebakes, `level.visible` changes,
    //    or section-cut shadow plane changes — never on pure `hideLevelsAboveSelection` cutaway
    //    where upper levels remain attached as shadow-only casters.
    const attachedLevelsSig = computeAttachedLevelsSignature(this.snapshot, scene)
    if (this.lastAttachedLevelsSig !== null && attachedLevelsSig !== this.lastAttachedLevelsSig) {
      shadowCastersChanged = true
    }
    this.lastAttachedLevelsSig = attachedLevelsSig

    const sectionShadowSig = computeSectionShadowSignature(
      this.snapshot.sectionRoot,
      Boolean(guard?.sectionActive),
    )
    if (this.lastSectionShadowSig !== null && sectionShadowSig !== this.lastSectionShadowSig) {
      shadowCastersChanged = true
      shadowAuthoringChanged = true
    }
    this.lastSectionShadowSig = sectionShadowSig

    this.shadowsRenderingThisFrame = Boolean(
      opts.shadowsEnabled &&
        this.snapshot.allLights.length > 0 &&
        markCachedShadows(
          this.findCastingLights(this.snapshot, scene),
          shadowCastersChanged,
          null,
          shadowCastersChanged,
          shadowAuthoringChanged ? 'edit' : 'visibility',
        ),
    )

    this.stats.lastFallbackReason = null
    this.activeLiveLevels = liveLevels
    this.activeShadowOnlyLevels = guard?.shadowOnlyLevels
    this.activeInteractiveObjects = guard?.interactiveObjects
    this.activeSectionCut = Boolean(
      guard?.sectionActive &&
        this.snapshot.sectionRoot &&
        this.snapshot.sectionRoot.enabled &&
        this.snapshot.sectionRoot.clippingPlanes?.length,
    )
    return true
  }

  /** Three draws no map for any other light, so a request to one would stay pending forever. */
  private findCastingLights(snap: PartitionedSnapshot, scene: Scene): readonly ShadowLight[] {
    const casting = snap.allLights.filter((l) => l.castShadow && isAttachedAndVisible(l, scene))
    for (const light of this.castingLights) if (!casting.includes(light)) releaseShadowLight(light)
    this.castingLights = casting
    return casting
  }

  private bake(
    scene: Scene,
    guard: StaticSceneGuard | undefined,
    compilerGen: number,
  ): PartitionedSnapshot {
    const snap = bakePartitionedScene(scene, guard)
    this.bakedNodesRef = guard?.nodesRef ?? null
    this.bakedGeometryRevision = guard?.geometryRevision ?? -1
    this.syncedCompilerGeneration = compilerGen
    this.compilerSyncNeeded = false
    this.rebakes.clear()
    this.recentEditedSliceIds.clear()
    this.compiledEdits.clear()
    this.recentEditTtl = 0
    this.lastAttachedLevelsSig = computeAttachedLevelsSignature(snap, scene)
    this.lastSectionShadowSig = computeSectionShadowSignature(
      snap.sectionRoot,
      Boolean(guard?.sectionActive),
    )
    Object.assign(this.stats, snap.counts, {
      ready: true,
      bakes: this.stats.bakes + 1,
      levelCount: snap.levels.size,
    })
    return snap
  }

  render<T>(scene: Scene, run: (lights: readonly ShadowLight[]) => T, shadowsEnabled: boolean): T {
    const syncNeeded = this.compilerSyncNeeded
    this.compilerSyncNeeded = false
    const input: RenderPassInput = {
      scene,
      snap: this.snapshot!,
      buffers: {
        activeChildren: this.activeChildren,
        clippedActiveChildren: this.clippedActiveChildren,
        passCullables: this.passCullables,
        submissions: this.submissions,
        sectionProxy: this.sectionProxy,
        livePools: this.livePools,
        intactSources: this.intactSources,
        steady: this.steady,
      },
      activeLiveLevels: this.activeLiveLevels,
      dirtySliceIds: this.rebakes.dirty,
      activeShadowOnlyLevels: this.activeShadowOnlyLevels,
      activeInteractiveObjects: selfDrawn(scene, this.snapshot!, this.activeInteractiveObjects),
      activeSectionCut: this.activeSectionCut,
      compilerSyncNeeded: syncNeeded,
      shadowsRenderingThisFrame: this.shadowsRenderingThisFrame,
      shadowsEnabled,
      fastRamp: !this.moving || this.stats.bakedFrames <= WARMUP_FRAMES,
      stats: this.stats,
    }
    return this.rebakes.watchEye(scene, () => renderPartitionedPass(input, run))
  }
}
