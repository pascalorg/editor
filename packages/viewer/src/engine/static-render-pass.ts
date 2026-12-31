import { type Camera, Frustum, Matrix4, type Object3D, type Plane, type Scene } from 'three'
import type { ClippingGroup } from 'three/webgpu'
import { onlyCullingHooks, trackCullingHooks, trackLayoutScope } from '../lib/layer-pass'
import { advanceShadowFrame, shadowSubmissions } from '../lib/shadow-cache'
import { syncAndCollectCrossStorey } from './static-render-cross-storey'
import type { DynamicLinkedVisualPool } from './static-render-dynamic-consolidate'
import { isCut, poseCompiled } from './static-render-page-copies'
import { syncAndCollectDynamicPools } from './static-render-pools'
import { collectLiveOverlays, collectReleasedSources } from './static-render-released-batches'
import {
  collectShadowOnlySliceDrawables,
  collectSliceDrawables,
  isAttachedAndVisible,
  type PartitionedSnapshot,
} from './static-render-slices'
import {
  FrameView,
  type SteadyFrame,
  type SteadyRefusal,
  type SteadyScope,
  type SteadyStats,
  type SyncedLists,
} from './static-render-steady'
import { type DynamicSource, findIntactSources } from './static-render-transversal'
import {
  type BakedSlice,
  beginRangedPass,
  type CrossStoreyStats,
  type CullableMesh,
  endRangedPass,
  type RangedPass,
  type ShadowLight,
  type StaticRenderCensus,
} from './static-render-types'
import type { StaticSceneGuard } from './types'

const _projScreen = new Matrix4()
const _frustum = new Frustum()

export type RenderPassBuffers = {
  activeChildren: Object3D[]
  clippedActiveChildren: Object3D[]
  passCullables: { mesh: Object3D; worldBounds: CullableMesh['worldBounds'] }[]
  submissions: ReturnType<typeof shadowSubmissions>
  sectionProxy: ClippingGroup
  livePools: DynamicLinkedVisualPool
  /** Originals whose merged copy draws in their place this frame. */
  intactSources: Set<Object3D>
  steady: SteadyFrame
}

export type RenderPassInput = {
  scene: Scene
  snap: PartitionedSnapshot
  buffers: RenderPassBuffers
  activeLiveLevels: ReadonlySet<string>
  dirtySliceIds: ReadonlySet<string>
  activeShadowOnlyLevels: StaticSceneGuard['shadowOnlyLevels']
  activeInteractiveObjects: StaticSceneGuard['interactiveObjects']
  activeSectionCut: boolean
  compilerSyncNeeded: boolean
  shadowsRenderingThisFrame: boolean
  shadowsEnabled: boolean
  /** The view is at rest or has just started to move, so pools may be built without a tight budget. */
  fastRamp: boolean
  stats: {
    liveLinkedVisualActive: number
    liveLevelsLastFrame: number
    lastSyncMs: number
    activeChildrenLastFrame: number
    culledOutLastPass: number
    bakedFrames: number
  } & CrossStoreyStats &
    SteadyStats
}

/** Counts what the pass added to `list`. The authoring scene is never walked. */
function countSubmitted(census: StaticRenderCensus, list: readonly Object3D[], from: number): void {
  for (let i = from; i < list.length; i++) {
    const object = list[i]!
    if ('isMesh' in object) census.meshes++
    else if ('isLine' in object) census.lines++
    else if ('isSprite' in object) census.sprites++
    else if ('isLight' in object) census.lights++
  }
}

function collectDynamicChildren(
  children: readonly Object3D[],
  known: ReadonlySet<Object3D>,
  active: Object3D[],
): void {
  for (let i = 0; i < children.length; i++) {
    const child = children[i]!
    if (known.has(child)) continue
    if (
      !child.visible ||
      child.name === 'island-root' ||
      child.name === 'scene-renderer' ||
      child.name === 'compiled-model' ||
      child.name === 'compiled-root'
    ) {
      continue
    }
    if (
      child.children.length === 0 &&
      !(
        'isMesh' in child ||
        'isLine' in child ||
        'isPoints' in child ||
        'isSprite' in child ||
        'isLight' in child
      )
    ) {
      continue
    }
    child.updateWorldMatrix(true, true)
    active.push(child)
  }
}

function drawsLive(
  { activeLiveLevels, dirtySliceIds }: RenderPassInput,
  levelId: string,
  slice: BakedSlice,
): boolean {
  return activeLiveLevels.has(levelId) || dirtySliceIds.has(levelId) || slice.pendingBake
}

/** Storeys that show their color content and are not drawn live. */
function findBakedLevels(input: RenderPassInput): Set<string> {
  const { scene, snap, activeShadowOnlyLevels } = input
  const levels = new Set<string>()
  for (const [levelId, slice] of snap.levels) {
    const { levelObj } = slice
    if (!levelObj || activeShadowOnlyLevels?.has(levelObj)) continue
    if (drawsLive(input, levelId, slice)) continue
    if (isAttachedAndVisible(levelObj, scene)) levels.add(levelId)
  }
  return levels
}

/**
 * Submits what a linked storey that only casts still draws itself, with its repeated visuals
 * pooled. Its shell is not here: the building's `linkedShadowCasters` draw that for every storey.
 */
function collectLinkedCasters(
  node: Object3D,
  inProxy: boolean,
  clipped: boolean,
  pools: DynamicLinkedVisualPool,
  target: Object3D[],
): void {
  for (const child of node.children) {
    const inside = inProxy || child.userData.linkedLevelProxy === true
    const visual = child.userData.linkedVisual === true
    if (visual && child.visible && pools.draw(child, clipped)) continue
    // A hidden branch is submitted whole, because the shadow pass opens the gates of the eye.
    if (inside && !visual && child.visible && 'isGroup' in child) {
      collectLinkedCasters(child, true, clipped, pools, target)
    } else target.push(child)
  }
}

/** The shared casters are listed with the building, but have nothing to draw between shadow passes. */
function dropLinkedCasters(list: Object3D[]): void {
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i]!.userData.linkedShadowCasters === true) list.splice(i, 1)
  }
}

/** Names what a sync decides from besides the scene, or why its result must not be reused. */
function steadyScope(
  input: RenderPassInput,
  clipActive: boolean,
  clipShadows: boolean,
): SteadyScope | SteadyRefusal {
  const { scene, snap, activeShadowOnlyLevels } = input
  if (input.shadowsRenderingThisFrame) return 'shadows'
  if (input.compilerSyncNeeded) return 'compiler-sync'
  let key = `${clipActive}|${clipShadows}|`
  const storeys: Object3D[] = []
  for (const [levelId, slice] of snap.levels) {
    const { levelObj } = slice
    if (levelObj) trackLayoutScope(levelObj)
    // Without shadows to draw, nothing under a storey that is hidden or only casts is listed.
    if (!levelObj || !isAttachedAndVisible(levelObj, scene)) key += 'h'
    else if (activeShadowOnlyLevels?.has(levelObj)) key += 's'
    else if (drawsLive(input, levelId, slice)) return 'live-level'
    else {
      key += snap.excludedFromPools.has(levelId) ? 'x' : 'b'
      storeys.push(levelObj)
    }
  }
  return { key, storeys }
}

function countCopies({ root, levels, dynamicSources }: PartitionedSnapshot): number {
  let count = dynamicSources.length
  for (const { liveObjects } of [root, ...levels.values()]) {
    for (const { merged } of liveObjects) count += merged?.size ?? 0
  }
  return count
}

/** Poses the compiled content, and leaves its copies out while a section cuts it. */
function findCopiedSources(
  { root, levels, dynamicSources }: PartitionedSnapshot,
  view: FrameView,
  published: boolean,
): readonly DynamicSource[] {
  const roots = [root, ...levels.values()].flatMap(({ compilerRoots }) => compilerRoots)
  for (const compiled of roots) if (view.shows(compiled)) poseCompiled(compiled, published)
  const cut = view.read(() => roots.some(isCut))
  return cut ? dynamicSources.filter(({ compiled }) => !compiled) : dynamicSources
}

/** Fills `lists` with what the bake, its pools and its merged copies submit this frame. */
function syncBaked(
  input: RenderPassInput,
  view: FrameView,
  sectionClipActive: boolean,
  sectionClipShadows: boolean,
  lists: SyncedLists,
  restoreMasks: { object: Object3D; mask: number }[],
  liveLevelObjs: Set<Object3D>,
): void {
  const { scene, snap, buffers, stats } = input
  const { livePools, intactSources } = buffers
  const { active, clippedActive, cullables, ranged } = lists
  const bakedLevels = findBakedLevels(input)
  // A storey baked again on its own has left what the others share, but not the copies.
  const visiblePoolLevels = new Set(
    [...bakedLevels].filter((levelId) => !snap.excludedFromPools.has(levelId)),
  )
  const poolSig = [...visiblePoolLevels].join()
  const sources = findCopiedSources(snap, view, input.compilerSyncNeeded)
  findIntactSources(sources, view, bakedLevels, input.compilerSyncNeeded, intactSources)
  livePools.begin(
    {
      active,
      clippedActive,
      cullables,
      sectionClipActive,
      shadowsRendering: input.shadowsRenderingThisFrame,
    },
    input.fastRamp,
  )
  ranged.push(...snap.crossStorey)

  // 1) Collect root (non-level) drawables: lights, sky, site, building shell, transversals, compilerRoots, linkedTemplates.
  let lvActive = collectSliceDrawables(
    snap.root,
    view,
    sectionClipActive,
    sectionClipShadows,
    input.shadowsRenderingThisFrame,
    active,
    clippedActive,
    cullables,
    restoreMasks,
    livePools,
    intactSources,
    ranged,
  )

  if (!input.shadowsRenderingThisFrame) {
    dropLinkedCasters(active)
    dropLinkedCasters(clippedActive)
  }

  // 2) Collect each level slice: O(1) visibility/shadowOnly toggle, or live native render for edited level(s).
  const shadowOnlyPoolLevels = new Set<string>()
  let shadowOnlyPoolSig = ''

  for (const [levelId, slice] of snap.levels) {
    const obj = slice.levelObj
    if (!obj || !isAttachedAndVisible(obj, scene)) continue
    const isShadowOnly = Boolean(input.activeShadowOnlyLevels?.has(obj))
    if (isShadowOnly) {
      if (input.shadowsRenderingThisFrame) {
        const target = sectionClipShadows && slice.clipped ? clippedActive : active
        const linked =
          slice.hasLinkedProxy || obj.children.some((c) => c.userData.linkedLevelProxy === true)
        if (drawsLive(input, levelId, slice)) {
          obj.updateWorldMatrix(true, true)
          target.push(obj)
        } else if (linked) {
          obj.updateWorldMatrix(true, true)
          collectLinkedCasters(obj, false, slice.clipped, livePools, target)
        } else {
          if (!snap.excludedFromPools.has(levelId)) {
            shadowOnlyPoolLevels.add(levelId)
            shadowOnlyPoolSig += `${levelId},`
          }
          collectShadowOnlySliceDrawables(
            slice,
            view,
            sectionClipShadows,
            active,
            clippedActive,
            restoreMasks,
            ranged,
          )
        }
      }
      continue
    }
    if (drawsLive(input, levelId, slice)) {
      obj.updateWorldMatrix(true, true)
      if (sectionClipActive && slice.clipped) clippedActive.push(obj)
      else active.push(obj)
      liveLevelObjs.add(obj)
      continue
    }
    lvActive += collectSliceDrawables(
      slice,
      view,
      sectionClipActive,
      sectionClipShadows,
      input.shadowsRenderingThisFrame,
      active,
      clippedActive,
      cullables,
      restoreMasks,
      livePools,
      intactSources,
      ranged,
    )
  }
  livePools.flush()

  // 2b) Sync & collect cross-level DynamicInstancedPools (dedicated SHADOW_ONLY_LAYER sibling).
  if (snap.sharedPools.length > 0) {
    syncAndCollectDynamicPools(
      snap.sharedPools,
      view,
      visiblePoolLevels,
      poolSig,
      input.shadowsRenderingThisFrame && shadowOnlyPoolLevels.size > 0
        ? shadowOnlyPoolLevels
        : null,
      shadowOnlyPoolSig,
      input.shadowsRenderingThisFrame,
      sectionClipActive,
      sectionClipShadows,
      active,
      clippedActive,
      cullables,
    )
  }
  syncAndCollectCrossStorey(
    snap.crossStorey,
    view,
    visiblePoolLevels,
    shadowOnlyPoolLevels,
    input.shadowsRenderingThisFrame,
    sectionClipActive,
    active,
    clippedActive,
    stats,
    intactSources,
  )
  Object.assign(stats, livePools.stats, {
    dynamicSourcesClaimed: countCopies(snap),
    dynamicSourcesMerged: intactSources.size,
    liveLinkedVisualActive: lvActive,
    liveLevelsLastFrame: liveLevelObjs.size,
  })
  countSubmitted(lists.census, active, 0)
  countSubmitted(lists.census, clippedActive, 0)
}

export function renderPartitionedPass<T>(
  input: RenderPassInput,
  run: (lights: readonly ShadowLight[]) => T,
): T {
  const { scene, snap, buffers, stats } = input
  const syncStart = performance.now()
  const active = buffers.activeChildren
  const clippedActive = buffers.clippedActiveChildren
  const cullables = buffers.passCullables

  const sectionClipActive =
    input.activeSectionCut ||
    Boolean(snap.sectionRoot && snap.sectionRoot.enabled && snap.sectionRoot.clippingPlanes?.length)
  const sectionClipShadows = Boolean(sectionClipActive && snap.sectionRoot?.clipShadows)
  const restoreMasks: { object: Object3D; mask: number }[] = []

  const liveLevelObjs = new Set<Object3D>()
  const census: StaticRenderCensus = { meshes: 0, lines: 0, sprites: 0, lights: 0 }
  const ranged: SyncedLists['ranged'] = []
  const lists: SyncedLists = { active, clippedActive, cullables, ranged, census }

  // 1-2) The baked content, listed again only when something it depends on has changed.
  const { livePools, steady } = buffers
  const named = steadyScope(input, sectionClipActive, sectionClipShadows)
  const scope = typeof named === 'string' ? null : named
  const refusal =
    typeof named === 'string'
      ? named
      : steady.replay(scene, snap, named, livePools, input.fastRamp, lists)
  if (refusal === null) {
    stats.steadyFrames++
  } else {
    stats.steadyRefusals[refusal] = (stats.steadyRefusals[refusal] ?? 0) + 1
    stats.lastSteadyRefusal = refusal
    active.length = 0
    clippedActive.length = 0
    cullables.length = 0
    const view = new FrameView(scene, snap.copyCandidates)
    syncBaked(
      input,
      view,
      sectionClipActive,
      sectionClipShadows,
      lists,
      restoreMasks,
      liveLevelObjs,
    )
    steady.record(scene, snap, scope, view, livePools, lists)
  }
  const listed = [active.length, clippedActive.length] as const

  // 3) Include dynamic / non-baked top-level children under `scene` AND `island-root`
  //    (e.g. ToolManager, DoorPreview, gizmos, handles, placement cursors).
  const origChildren = scene.children
  collectDynamicChildren(origChildren, snap.knownSceneRoots, active)
  if (snap.islandRoot && snap.islandRoot.visible && snap.islandRoot.parent === scene) {
    collectDynamicChildren(snap.islandRoot.children, snap.knownIslandChildren, active)
  }

  // 3b) Submit the sources that NodeBatchSystem handed back after the bake had left them out, and
  //     hovered/selected furniture. Runs last, to leave out what the lists draw already.
  collectReleasedSources(input, liveLevelObjs, sectionClipActive, sectionClipShadows)

  // 3c) Submit portaled interactive 3D editor controls (`staticRenderLive`) mounted inside baked
  //     containers (levels, buildings, sites, or nodes), skipping any already drawn via an ancestor.
  collectLiveOverlays(input, liveLevelObjs)

  // 4) Wrap clipped drawables under a dedicated proxy ClippingGroup — NEVER mutate
  //    `snap.sectionRoot.children`, so LayerPassNode's ZONE_LAYER/OVERLAY_LAYER roots stay intact!
  const sectionRoot = sectionClipActive ? snap.sectionRoot : null
  const sectionProxy = buffers.sectionProxy
  if (sectionRoot) {
    sectionProxy.enabled = Boolean(sectionRoot.enabled)
    sectionProxy.clippingPlanes = (sectionRoot.clippingPlanes as Plane[] | undefined) ?? []
    sectionProxy.clipShadows = Boolean(sectionRoot.clipShadows)
    sectionProxy.clipIntersection = Boolean(sectionRoot.clipIntersection)
    sectionProxy.layers.mask = sectionRoot.layers.mask
    sectionProxy.matrixAutoUpdate = false
    sectionProxy.matrixWorldAutoUpdate = false
    sectionProxy.matrixWorld.copy(sectionRoot.matrixWorld)
    sectionProxy.children = clippedActive
    active.push(sectionProxy)
  }

  countSubmitted(census, active, listed[0])
  countSubmitted(census, clippedActive, listed[1])
  scene.userData.__staticRenderCensus = census
  stats.lastSyncMs = Math.round((performance.now() - syncStart) * 100) / 100
  stats.activeChildrenLastFrame = active.length + (sectionRoot ? clippedActive.length : 0)
  stats.bakedFrames++

  const filtersOnly = onlyCullingHooks(scene)
  const prevBefore = scene.onBeforeRender
  const prevAfter = scene.onAfterRender
  const cullStack: Object3D[][] = []
  const rangedStack: (RangedPass | null)[] = []

  scene.onBeforeRender = function (...args) {
    if (cullStack.length > 0) {
      const outer = cullStack[cullStack.length - 1]!
      for (let i = 0; i < outer.length; i++) outer[i]!.visible = true
    }
    const passCamera = args[2] as Camera | undefined
    const hidden: Object3D[] = []
    let rangedPass: RangedPass | null = null
    if (passCamera) {
      _projScreen.multiplyMatrices(passCamera.projectionMatrix, passCamera.matrixWorldInverse)
      _frustum.setFromProjectionMatrix(
        _projScreen,
        passCamera.coordinateSystem,
        passCamera.reversedDepth,
      )
      for (let i = 0; i < cullables.length; i++) {
        const item = cullables[i]!
        if (!item.mesh.visible) continue
        if (!_frustum.intersectsBox(item.worldBounds)) {
          item.mesh.visible = false
          hidden.push(item.mesh)
        }
      }
      rangedPass = beginRangedPass(ranged, passCamera.layers.mask, _frustum, hidden)
      stats.culledOutLastPass = hidden.length
    }
    cullStack.push(hidden)
    rangedStack.push(rangedPass)
    prevBefore.apply(this, args)
  }

  scene.onAfterRender = function (...args) {
    try {
      prevAfter.apply(this, args)
    } finally {
      const popped = cullStack.pop()
      if (popped) {
        for (let i = 0; i < popped.length; i++) popped[i]!.visible = true
      }
      const rangedPass = rangedStack.pop()
      if (rangedPass) endRangedPass(ranged, rangedPass)
      if (cullStack.length > 0) {
        const outer = cullStack[cullStack.length - 1]!
        for (let i = 0; i < outer.length; i++) outer[i]!.visible = false
      }
    }
  }

  const forgetHooks = filtersOnly ? trackCullingHooks(scene) : undefined
  const submissions = shadowSubmissions(snap.allLights, buffers.submissions)
  const origAuto = scene.matrixWorldAutoUpdate
  const prevFlag = scene.userData.__staticRenderActive
  scene.userData.__staticRenderActive = true
  scene.children = active
  scene.matrixWorldAutoUpdate = false
  let success = false
  try {
    const result = run(input.shadowsEnabled ? snap.allLights : [])
    success = true
    return result
  } finally {
    for (let i = 0; i < restoreMasks.length; i++) {
      const entry = restoreMasks[i]!
      entry.object.layers.mask = entry.mask
    }
    scene.userData.__staticRenderActive = prevFlag
    forgetHooks?.()
    scene.onBeforeRender = prevBefore
    scene.onAfterRender = prevAfter
    while (cullStack.length > 0) {
      const leftover = cullStack.pop()!
      for (let i = 0; i < leftover.length; i++) leftover[i]!.visible = true
      const rangedPass = rangedStack.pop()
      if (rangedPass) endRangedPass(ranged, rangedPass)
    }
    scene.userData.__staticRenderReady = success
    sectionProxy.children = []
    scene.children = origChildren
    scene.matrixWorldAutoUpdate = origAuto
    advanceShadowFrame(snap.allLights, input.shadowsEnabled, success, submissions)
  }
}
