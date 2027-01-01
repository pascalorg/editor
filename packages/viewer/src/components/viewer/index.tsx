'use client'

import {
  type AnyNodeId,
  isNodeKindEnabled,
  nodeRegistry,
  type SitePresentation,
  StairOpeningSystem,
  sceneRegistry,
  useInteractive,
  useScene,
} from '@pascal-app/core'
import { extend, type ThreeElement, useFrame, useThree } from '@react-three/fiber'
import {
  type ComponentType,
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import * as THREE from 'three/webgpu'
import type { ViewerEngine } from '../../engine'
import { DEFAULT_MAX_FPS } from '../../engine/frame-scheduler'
import { createBuildQueueWake } from '../../lib/build-queue-wake'
import { pendingCompiledFrameCount } from '../../lib/compiled-frame-sync'
import { canCompileNode, rendersCompiled } from '../../lib/compiler-ownership'
import { supportsUltra } from '../../lib/daylight/sampler-budget'
import {
  classifyDevice,
  isSoftwareRenderer,
  readDeviceSignals,
  SOFTWARE_MAX_FPS,
} from '../../lib/device-tier'
import { afterNextViewerFrame } from '../../lib/frame-demand'
import { PERF_OVERLAY_ENABLED } from '../../lib/gpu-perf'
import { isPictureIncomplete } from '../../lib/initial-presentation'
import { applyIsolation, clearIsolation, isIsolationActive } from '../../lib/isolation'
import { ensureKtx2Support, ktx2Loader } from '../../lib/ktx2-loader'
import { holdLiveFrame, isLiveFrameHeld } from '../../lib/live-frame-hold'
import {
  type ColorPreset,
  clearMaterialTexturePendingWork,
  configureMaterialAnisotropy,
  type RenderShading,
} from '../../lib/materials'
import { readOptimizationView, subscribeOptimizationView } from '../../lib/perf-panel-store'
import { perfPendingWork, scenePendingWork } from '../../lib/perf-pending-work'
import { choosePointerEvents, type ViewerBreadcrumbHandler } from '../../lib/pointer-events'
import { getSceneTheme } from '../../lib/scene-themes'
import { installTextureNodeNullGuard } from '../../lib/texture-node-guard'
import { viewerPreferenceStorage } from '../../lib/viewer-preference-storage'
import { createViewportBuildProbe } from '../../lib/viewport-build-probe'
import type { ViewportTelemetryCollector } from '../../lib/viewport-telemetry'
import useViewer, { type RenderContext, type RenderQuality } from '../../store/use-viewer'
import { FloorElevationSystem } from '../../systems/floor-elevation/floor-elevation-system'
import { GeometrySystem } from '../../systems/geometry/geometry-system'
import { InteriorCullSystem } from '../../systems/level/interior-cull-system'
import { LinkedLevelSystem } from '../../systems/level/linked-level-system'
import { PerfActionSettleSystem } from '../../systems/perf-action-settle/perf-action-settle-system'
import { getPendingRoofMergeCount, hasPendingRoofMerges } from '../../systems/roof/roof-system'
import { getPendingStairMergeCount } from '../../systems/stair/stair-system'
import { subscribeWallBuildInteractions } from '../../systems/wall/wall-build-lifecycle'
import { RoomIsolationSystem } from '../../systems/zone/room-isolation-system'
import type { ViewportTelemetryHandler } from '../../telemetry'
import { ImmersiveXRPresentationProvider } from '../../xr/presentation-context'
import { SceneRenderer } from '../renderers/scene-renderer'
import { BATCH_SPIKE_ENABLED, BatchedMeshSpike } from './batched-mesh-spike'
import { DayNightCycle } from './day-night-cycle'
import { DaylightAtmosphere } from './daylight-atmosphere'
import { Lights } from './lights'
import { PerfMonitor } from './perf-monitor'
import { PerfPanel } from './perf-panel'
import { PointerRaycastLayers } from './pointer-raycast-layers'
import PostProcessing, { DEFAULT_HOVER_STYLES, type HoverStyles } from './post-processing'
import { RainWeather } from './rain-particles'
import { RegisteredSystems } from './registered-systems'
import { composeRenderErrorHandlers, SceneErrorBoundary } from './render-error'
import { useSceneAtmosphere } from './scene-atmosphere'
import { SceneBvh } from './scene-bvh'
import { SelectionManager } from './selection-manager'
import { UltraPlanarMirrors } from './ultra-planar-mirrors'
import { UnsupportedGpuViewerFallback } from './unsupported-gpu-fallback'
import { ViewerCamera } from './viewer-camera'
import { ViewerCanvas } from './viewer-canvas'
import { useViewerEngine } from './viewer-island'
import {
  rememberRendererDevice,
  sceneNodeCount,
  useViewportTelemetry,
  type ViewportBuildProbe,
  type ViewportTelemetry,
  ViewportTelemetryRenderer,
} from './viewport-telemetry'
import { ZoneOverlayProvider } from './zone-overlays'

// Must be in place before any node material builds — a null texture pulled by
// a shared override-material pass otherwise kills the render pass outright.
installTextureNodeNullGuard()

declare module '@react-three/fiber' {
  // The TS 7 native compiler (tsgo) rejects mapping the entire `three/webgpu`
  // namespace into JSX — `ThreeToJSXElements<typeof THREE>` triggers a TS2320
  // heritage conflict with R3F's core-three base plus a TS2590 "union too
  // complex". tsc 6 tolerates it; tsgo does not. R3F's base ThreeElements
  // already covers core three, so we extract only the webgpu/TSL node materials
  // we actually use as JSX (see r3f.docs.pmnd.rs/api/typescript).
  interface ThreeElements {
    lineBasicNodeMaterial: ThreeElement<typeof THREE.LineBasicNodeMaterial>
  }
}

extend(THREE as any)

const SCENE_READY_SETTLED_FRAMES = 2
const SCENE_READY_MAX_WAIT_FRAMES = 180
const DIRTY_BUILD_KINDS = new Set([
  'ceiling',
  'door',
  'item',
  'roof',
  'roof-segment',
  'stair',
  'stair-segment',
  'wall',
  'window',
])

/**
 * Monitors the WebGPU device for loss / uncaptured errors and logs them.
 * WebGPU device loss can happen when:
 *  - Tab is backgrounded and OS reclaims GPU
 *  - Driver crash or GPU reset
 *  - Browser security policy kills the context
 */
type WebGPUDeviceLossInfo = {
  reason?: string
  message?: string
}

type WebGPUDeviceLike = {
  lost: Promise<WebGPUDeviceLossInfo>
  label?: string
  features?: Set<string>
  addEventListener?: (type: string, listener: EventListener) => void
  removeEventListener?: (type: string, listener: EventListener) => void
}

function GPUDeviceWatcher({
  intentionalWebGL = false,
  onLost,
}: {
  intentionalWebGL?: boolean
  onLost: (info: WebGPUDeviceLossInfo) => void
}) {
  useEffect(
    () => () => {
      clearMaterialTexturePendingWork()
      ktx2Loader.clearPendingWork()
    },
    [],
  )
  const gl = useThree((s) => s.gl)

  useEffect(() => {
    // Detect KTX2 transcode support as soon as the renderer exists, so catalog
    // `.ktx2` finish textures load even in scenes with no GLB items (whose
    // loader would otherwise be the only thing to call this).
    ensureKtx2Support(gl)

    const backend = (gl as any).backend
    const device = backend?.device as WebGPUDeviceLike | undefined

    if (!device && !intentionalWebGL) {
      console.warn('[viewer] No WebGPU device on backend — running on a fallback renderer.', {
        backend: backend?.constructor?.name ?? 'unknown',
        rendererType: (gl as any).constructor?.name ?? 'unknown',
      })
      return
    }
    if (!device) return

    console.log('[viewer] WebGPU device ready', {
      label: device.label,
      features: Array.from(device.features ?? []),
    })

    let active = true
    device.lost.then((info: WebGPUDeviceLossInfo) => {
      if (!active || info.reason === 'destroyed') return
      console.error(
        `[viewer] WebGPU device lost: reason="${info.reason ?? 'unknown'}", message="${info.message ?? ''}". ` +
          'Recreating the viewer canvas.',
      )
      onLost(info)
    })

    // Uncaptured errors are normally silent (only console-warned by Chrome at
    // best). Pipe them to console.error so silent mobile crashes show up.
    const onUncapturedError = (event: any) => {
      console.error('[viewer] WebGPU uncaptured error:', event?.error?.message, event?.error)
    }
    device.addEventListener?.('uncapturederror', onUncapturedError)

    return () => {
      active = false
      device.removeEventListener?.('uncapturederror', onUncapturedError)
    }
  }, [gl, intentionalWebGL, onLost])

  return null
}

function ToneMappingExposure() {
  const appearance = useViewer((state) => state.sceneAppearance)
  const atmosphere = useSceneAtmosphere()
  const gl = useThree((state) => state.gl)
  const invalidate = useThree((state) => state.invalidate)

  useEffect(() => {
    if (atmosphere) return
    gl.toneMappingExposure = appearance.toneMappingExposure
    invalidate()
  }, [atmosphere, gl, invalidate, appearance])

  useFrame(() => {
    if (!atmosphere) return
    gl.toneMappingExposure = atmosphere.exposure
  }, -1)

  return null
}

function ImmersiveXRBackground() {
  const background = useViewer((state) => state.sceneAppearance.background)
  return <color args={[background]} attach="background" />
}

// Scene arrays are replaced, never mutated: one lookup set per array keeps the per-frame dirty
// scan linear. `includes` per dirty node was quadratic (5k dirty elements under one level).
const memberSets = new WeakMap<readonly string[], Set<string>>()
function hasMember(list: readonly string[] | undefined, id: string): boolean {
  if (!list) return false
  if (list.length < 16) return list.includes(id)
  let members = memberSets.get(list)
  if (!members) {
    members = new Set(list)
    memberSets.set(list, members)
  }
  return members.has(id)
}

function isPendingSceneBuild(
  id: AnyNodeId,
  {
    nodes,
    rootNodeIds,
    installedPlugins,
  }: Pick<ReturnType<typeof useScene.getState>, 'nodes' | 'rootNodeIds'> & {
    installedPlugins?: readonly string[]
  },
): boolean {
  const node = nodes[id]
  if (!node) return false
  if (!isNodeKindEnabled(node.type, installedPlugins)) return false
  // Unreachable nodes (orphaned by a broken detach: the parent doesn't list
  // them in `children`, or no parent and not a root) never render — every
  // renderer enumerates the parent's `children` array — so no system will
  // ever build them or clear their mark. They must not hold scene-ready
  // hostage (observed in prod scene data: two dangling windows kept every
  // bake of that scene waiting out the full readiness cap).
  const parent = node.parentId ? nodes[node.parentId as AnyNodeId] : undefined
  const reachable = parent
    ? hasMember((parent as { children?: string[] }).children, id)
    : hasMember(rootNodeIds, id)
  if (!reachable) return false
  const def = nodeRegistry.forNode(node)
  // FloorElevationSystem only clears dirty marks for settled `floorPlaced`
  // definitions that declare neither `geometry` nor `system` (e.g. `column`,
  // `procedural-item`, `robot`, `spawn`). A `floorPlaced` kind with its own
  // `system` (e.g. `pool:pool`) is not cleared by FloorElevationSystem, so it
  // must not block scene readiness unless it also declares `geometry` or is in
  // `DIRTY_BUILD_KINDS`.
  return Boolean(
    def?.geometry ||
      (def?.capabilities?.floorPlaced && !def?.system) ||
      DIRTY_BUILD_KINDS.has(node.type),
  )
}

function hasPendingSceneBuildWork() {
  const state = useScene.getState()
  for (const id of state.dirtyNodes) {
    if (isPendingSceneBuild(id, state)) return true
  }
  return false
}

/**
 * True once everything the scene holds now is built and two more frames were drawn. False after
 * `maxWaitMs`, or as soon as the tab is hidden: it draws no frame, and a load must not wait on one.
 */
export function whenSceneDrawn(maxWaitMs: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(false)
    let settled = 0
    let forget = () => {}
    const finish = (drawn: boolean) => {
      forget()
      clearTimeout(timer)
      signal?.removeEventListener('abort', giveUp)
      document.removeEventListener('visibilitychange', onVisibility)
      resolve(drawn)
    }
    const giveUp = () => finish(false)
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') giveUp()
    }
    const timer = setTimeout(giveUp, maxWaitMs)
    signal?.addEventListener('abort', giveUp, { once: true })
    document.addEventListener('visibilitychange', onVisibility)
    const afterFrame = () => {
      const pending =
        !hasCommittedSceneRoot() ||
        hasPendingSceneBuildWork() ||
        hasQueuedSceneBuilds() ||
        isPictureIncomplete()
      // A held frame leaves the picture as it was.
      if (pending) settled = 0
      else if (!isLiveFrameHeld()) settled++
      if (settled > SCENE_READY_SETTLED_FRAMES) finish(true)
      else forget = afterNextViewerFrame(afterFrame, 'scene-drawn')
    }
    forget = afterNextViewerFrame(afterFrame, 'scene-drawn')
    onVisibility()
  })
}

const hasQueuedSceneBuilds = () =>
  hasPendingRoofMerges() ||
  getPendingStairMergeCount() > 0 ||
  scenePendingWork.size > 0 ||
  pendingCompiledFrameCount() > 0

/** Inputs wait for changed node references, excluding unchanged, already-pending builds. */
const sceneBuildProbe: ViewportBuildProbe = createViewportBuildProbe(
  useScene.getState,
  hasQueuedSceneBuilds,
  isPendingSceneBuild,
)

/**
 * The scene-ready gate's own test as a count — nodes still to build or load
 * (an item holds its mark until its model settles), 1 while the graph has
 * not mounted. A capture waits on it, and reads a count that stops moving
 * as a node no system will ever settle.
 */
export function pendingSceneBuildCount(): number {
  return countSceneBuilds(false)
}

export function pendingBuildsAfterEdit(existing: ReadonlySet<AnyNodeId>) {
  return countSceneBuilds(false, existing)
}

function countSceneBuilds(forFrameDemand: boolean, existing?: ReadonlySet<AnyNodeId>): number {
  const compiled = pendingCompiledFrameCount()
  if (!hasCommittedSceneRoot()) return 1 + compiled
  const state = useScene.getState()
  // A roof's or a stair's dirty mark clears when its merged body is queued, frames before it
  // is built.
  let count =
    getPendingRoofMergeCount() + getPendingStairMergeCount() + scenePendingWork.size + compiled
  for (const id of state.dirtyNodes) {
    if (existing?.has(id) || !isPendingSceneBuild(id, state)) continue
    // Demand tracks progress and zero, while captures need the exact reachable count.
    if (forFrameDemand) return count + state.dirtyNodes.size
    count++
  }
  return count
}

export const pendingFrameWork = () =>
  countSceneBuilds(true) + (PERF_OVERLAY_ENABLED && perfPendingWork.needsFrames ? 1 : 0)

/**
 * Dirty geometry a mounted system will rebuild: the node has its object, and is built here rather
 * than by the engine's compiler, which wakes its own frames. A mark on anything else is pending for
 * readiness but drained by no frame, so it must not hold the loop.
 */
export function drainableBuildCount(engine: ViewerEngine | null = null): number {
  const { dirtyNodes, nodes } = useScene.getState()
  let count = 0
  for (const id of dirtyNodes) {
    const node = nodes[id]
    if (!node || !sceneRegistry.nodes.has(id) || !nodeRegistry.forNode(node)?.geometry) continue
    if (!engine || !(rendersCompiled(node, engine) || canCompileNode(node, engine))) count++
  }
  return count
}

/**
 * Holds an on-demand loop awake while geometry queues drain, and lets it rest once they are empty.
 * See `build-queue-wake.ts` for why the loop's own pending-work rule is not enough.
 */
export function BuildQueueWake() {
  const engine = useViewerEngine()
  const invalidate = useThree((state) => state.invalidate)
  const wake = useRef(
    createBuildQueueWake(undefined, undefined, 'viewer-builds', (stall) => {
      const { dirtyNodes, nodes } = useScene.getState()
      const owners: Record<string, number> = {}
      for (const id of dirtyNodes) {
        const kind = nodes[id]?.type
        if (!kind || !sceneRegistry.nodes.has(id)) continue
        owners[kind] = (owners[kind] ?? 0) + 1
      }
      console.warn('[viewer] build queue stalled', { ...stall, owners })
    }),
  )
  const release = useRef<(() => void) | null>(null)
  const ranPostFrame = useRef(true)
  // biome-ignore lint/correctness/useExhaustiveDependencies: a hold belongs to the engine it was taken on; a replaced engine must drop it.
  useEffect(
    () => () => {
      release.current?.()
      release.current = null
    },
    [engine],
  )
  // A subscriber that throws ends its frame there: the pass below never runs, and a hold taken
  // on an earlier frame would keep the loop awake for good. The next frame judges the missed
  // one here, so the stall rule still lets go. A frame that ran to its end costs nothing.
  useFrame(() => {
    const missed = !ranPostFrame.current
    ranPostFrame.current = false
    if (!missed || release.current === null) return
    if (wake.current.wanted(drainableBuildCount(engine), performance.now())) return
    release.current()
    release.current = null
  }, -1)
  useFrame(() => {
    ranPostFrame.current = true
    if (wake.current.wanted(drainableBuildCount(engine), performance.now())) {
      // A hold cannot lapse during a long frame the way a request's settle period does.
      if (engine) release.current ??= engine.holdFrames('builds')
      else invalidate()
      return
    }
    release.current?.()
    release.current = null
  }, 11)
  return null
}

export function hasCommittedSceneRoot() {
  const { nodes, rootNodeIds } = useScene.getState()
  if (rootNodeIds.length === 0) return Object.keys(nodes).length === 0
  return rootNodeIds.some((id) => sceneRegistry.nodes.has(id))
}

export function SceneReadyTracker({
  deferInitialDraw = false,
  onSceneReadyChange,
  sceneReadyKey,
  sceneReadyMaxWaitMs,
  telemetry,
}: {
  onSceneReadyChange?: (ready: boolean) => void
  sceneReadyKey?: string | number | null
  sceneReadyMaxWaitMs?: number
  /** An opaque loading screen covers the canvas while the initial document compiles. */
  deferInitialDraw?: boolean
  /** Times the load when a host asked for telemetry, with or without `onSceneReadyChange`. */
  telemetry?: ViewportTelemetryCollector
}) {
  const engine = useViewerEngine()
  const invalidate = useThree((state) => state.invalidate)
  const readyRef = useRef(false)
  const releaseDraw = useRef<(() => void) | null>(null)
  useEffect(() => {
    const release = () => {
      releaseDraw.current?.()
      releaseDraw.current = null
    }
    if (!deferInitialDraw) release()
    return release
  }, [deferInitialDraw])
  const settledFramesRef = useRef(0)
  const waitedFramesRef = useRef(0)
  const waitStartRef = useRef<number | null>(null)
  const onSceneReadyChangeRef = useRef(onSceneReadyChange)
  const telemetryRef = useRef(telemetry)
  const mountedRef = useRef(false)
  const previousKeyRef = useRef(sceneReadyKey)

  useEffect(() => {
    onSceneReadyChangeRef.current = onSceneReadyChange
  }, [onSceneReadyChange])
  useEffect(() => {
    const attachedLate =
      mountedRef.current &&
      previousKeyRef.current === sceneReadyKey &&
      telemetryRef.current !== telemetry
    mountedRef.current = true
    previousKeyRef.current = sceneReadyKey
    telemetryRef.current = telemetry
    if (attachedLate) {
      telemetry?.sceneAlreadySettled(sceneReadyKey)
      return
    }
    readyRef.current = false
    settledFramesRef.current = 0
    waitedFramesRef.current = 0
    waitStartRef.current = null
    onSceneReadyChangeRef.current?.(false)
    telemetry?.sceneLoading(sceneReadyKey, sceneNodeCount())
    invalidate()
  }, [invalidate, sceneReadyKey, telemetry])

  useFrame(() => {
    if (!(onSceneReadyChangeRef.current || telemetryRef.current) || readyRef.current) return

    waitStartRef.current ??= performance.now()
    const withinWait = performance.now() - waitStartRef.current < (sceneReadyMaxWaitMs ?? 20_000)
    // Large compilations can outlast the dirty-mark cap. Keep builds advancing
    // without rendering partial pages behind an opaque loader. Reserve normal
    // settling frames after publication and bound the hold for stalled workers.
    if (deferInitialDraw && pendingCompiledFrameCount() > 0 && withinWait) {
      if (!releaseDraw.current) {
        const releases = [holdLiveFrame(60_000, { firstDraw: true }), engine?.holdFirstDraw()]
        releaseDraw.current = () => {
          for (const release of releases) release?.()
        }
      }
      settledFramesRef.current = 0
      invalidate()
      return
    }
    releaseDraw.current?.()
    releaseDraw.current = null
    waitedFramesRef.current += 1
    // Give-up cap so a permanently-dirty node can't block readiness forever.
    // The frame-count default assumes display-rate frames; a host whose frame
    // cadence is decoupled from wall time (the headless bake page's timer-driven
    // loop runs 180 frames in 3.6s — faster than a cold item download) passes
    // `sceneReadyMaxWaitMs` to make the cap wall-clock instead.
    const capReached = sceneReadyMaxWaitMs
      ? performance.now() - waitStartRef.current >= sceneReadyMaxWaitMs
      : waitedFramesRef.current >= SCENE_READY_MAX_WAIT_FRAMES
    const pending =
      (!capReached || telemetryRef.current !== undefined) &&
      (!hasCommittedSceneRoot() ||
        hasPendingSceneBuildWork() ||
        scenePendingWork.size > 0 ||
        (telemetryRef.current !== undefined && hasPendingRoofMerges()))
    // Queued treatment is finite work, unlike a dirty mark with no mounted consumer.
    // Large levels can legitimately outlast the dirty-node readiness timeout.
    // So are the programs that the last picture still lacked surfaces for.
    const lacking = withinWait && engine?.initialPresentation.complete === false
    if (scenePendingWork.size > 0 || lacking || (!capReached && pending)) {
      settledFramesRef.current = 0
      invalidate()
      return
    }

    settledFramesRef.current += 1
    if (settledFramesRef.current < SCENE_READY_SETTLED_FRAMES) {
      invalidate()
      return
    }

    readyRef.current = true
    onSceneReadyChangeRef.current?.(true)
    // The cap can also fall on a frame where the scene had settled anyway.
    telemetryRef.current?.sceneReady(capReached && pending, sceneNodeCount())
  }, 10)

  return null
}

const SHADOWS = {
  on: { type: THREE.PCFShadowMap, enabled: true },
  off: { type: THREE.PCFShadowMap, enabled: false },
} as const

/** Before the first frame, so the post-processing builds once at the device's tier. */
function onRendererReady(renderer: THREE.WebGPURenderer, backend: 'webgpu' | 'webgl') {
  configureMaterialAnisotropy(renderer.getMaxAnisotropy())
  const signals = readDeviceSignals(backend, (renderer as any).backend?.device)
  const viewer = useViewer.getState()
  viewer.setDetectedRenderQuality(
    classifyDevice(signals),
    isSoftwareRenderer(signals),
    supportsUltra(renderer),
  )
  viewer.setRendererHealth({ status: 'ready', backend })
  rememberRendererDevice(renderer, signals)
}

export interface ViewerImmersiveSession {
  Session: ComponentType<{ children: React.ReactNode }>
  Scene: ComponentType<{ children: React.ReactNode }>
  onError?: (cause: unknown) => void
}

const MAX_DPR: Record<RenderQuality, number> = { ultra: 1.5, high: 1.5, medium: 1.25, low: 1 }

interface ViewerProps {
  children?: React.ReactNode
  hoverStyles?: HoverStyles
  selectionManager?: 'default' | 'custom'
  perf?: boolean
  useBvh?: boolean
  zoneOverlays?: boolean
  renderContext?: RenderContext
  transparent?: boolean
  defaultRender?: {
    shading?: RenderShading
    textures?: boolean
    colorPreset?: ColorPreset
  }
  /** Saved site appearance when rendering a baked asset without its graph. Null ignores it. */
  presentation?: SitePresentation | null
  /**
   * The colored appearance's built-in daylight (sun, sky, ground, time and weather presets).
   * Default on; canonical renders (bake) turn it off and keep the neutral studio look.
   */
  daylight?: boolean
  /**
   * Visibility filter on the live canvas. When non-null, every registered
   * node group whose id is not in `isolate` (or in the isolated set's
   * ancestor / descendant closure) is hidden. Pass `null` (or omit) to
   * clear. Powers the unified preset-capture flow (community modal sets
   * this to the subtree it wants to thumbnail) and is the building block
   * for a future focus-mode UX.
   */
  isolate?: AnyNodeId[] | null
  /** Match layer members independently of registered descendants. */
  exactIsolation?: boolean
  /** Skip uncaptured hover picking while the right button orbits a dense preview. */
  deferOrbitHover?: boolean
  isolationContext?: AnyNodeId[]
  /**
   * Host-controlled key for scene readiness. Change it whenever a new scene
   * graph is being loaded; the viewer will report not-ready until the graph is
   * mounted, build systems have had a frame to settle, and one rendered frame
   * has presented the new content.
   */
  sceneReadyKey?: string | number | null
  onSceneReadyChange?: (ready: boolean) => void
  /**
   * Called when something in the scene throws while rendering (a node
   * renderer or system, such as a plugin's lazy chunk that failed to load).
   * The scene boundary still renders nothing in its place; this lets a host
   * that must not carry on silently (a bake) fail with its own error.
   */
  onRenderError?: (cause: unknown) => void
  /**
   * Called with diagnostics worth keeping on a host's error-reporter trail,
   * such as `raycast_invalid_material` when a pointer raycast skips a mesh
   * whose geometry groups point past its material array.
   */
  onBreadcrumb?: ViewerBreadcrumbHandler
  /**
   * Field performance telemetry: the device context once per renderer, a load
   * time once per scene, and about once a minute an aggregate of frame pacing
   * while the view moves and of input-to-change delay. Events carry no scene
   * content and no identifiers; the host adds its own dimensions and decides
   * where they go. Without this callback nothing is collected.
   *
   * A load is timed per `sceneReadyKey`. A host that mounts the viewer on an
   * empty store must change the key when its scene is in: one that fills the
   * store without changing it gets no load event.
   */
  onTelemetry?: ViewportTelemetryHandler
  /**
   * Wall-clock give-up cap for scene readiness, replacing the default
   * frame-count cap. Set it on hosts whose frame cadence is decoupled from
   * real time (the headless bake page's timer-driven loop runs the default
   * 180-frame cap in ~3.6s — shorter than a cold item-model download).
   */
  sceneReadyMaxWaitMs?: number
  /** An opaque loading screen covers the canvas while the initial document compiles. */
  deferInitialDraw?: boolean
  /**
   * Frame cap for the render loop, in frames per second. Defaults to 50.
   *
   * The viewer's engine runs the frame loop itself, so this cap is the only
   * thing setting the cadence and a host cannot raise it from the outside. Hosts that animate the scene on
   * their own clock — a timeline scrubbing node transforms, a walkthrough
   * camera — are pinned to it and cannot reach display refresh, which reads as
   * judder against a 60Hz+ monitor. Raise it for those; lower it to spare the
   * GPU on a passive or background canvas.
   */
  maxFps?: number
  /**
   * Skip the TSL post-processing pipeline (SSGI/denoise/ink/outline) and render
   * the scene directly. For headless/capture surfaces (the bake page) where
   * frame quality is irrelevant: on a software-rasterised worker the pipeline
   * consumes the whole CPU budget and bakes time out. Equivalent to the
   * `?disable=postFx` diagnostic URL flag, but host-controlled.
   */
  disablePostFx?: boolean
  /** Keep the mounted renderer/context warm without advancing scene frames. */
  renderPaused?: boolean
  /**
   * Mount the scene even if the viewer is hidden (`display: none`) from the start, for a host
   * whose tools live in the scene but also serve another view.
   */
  mountHidden?: boolean
  /**
   * `continuous` (the default) draws every frame, so ambient motion (wind,
   * fans, clouds) keeps playing. `on-demand` draws only while something
   * changes and rests otherwise; ambient motion pauses while nothing else moves.
   */
  renderMode?: 'continuous' | 'on-demand'
  /** Sharpen small inspection panes and soften directional shadows over exposed interiors. */
  inspectionQuality?: boolean
  /** Opt in to inspection resolution independently of the lighting preset. */
  inspectionResolution?: boolean
  /** Host-provided immersive XR session wrappers for the main scene. */
  immersive?: ViewerImmersiveSession
}

/** Imperative handle exposed via `ref` on `<Viewer>`. */
export type ViewerHandle = {
  /**
   * Apply / clear the same visibility filter as the `isolate` prop. Useful
   * for transient cases (a temporary hover-to-isolate UX) where holding
   * the value in React state would be over-engineering. Passing `null`
   * clears.
   */
  setIsolated(ids: AnyNodeId[] | null): void
}

const Viewer = forwardRef<ViewerHandle, ViewerProps>(function Viewer(
  {
    children,
    hoverStyles = DEFAULT_HOVER_STYLES,
    selectionManager = 'default',
    perf = false,
    useBvh = true,
    zoneOverlays,
    renderContext = 'editor',
    deferInitialDraw,
    transparent,
    defaultRender,
    presentation: suppliedPresentation,
    daylight = true,
    isolate,
    exactIsolation,
    deferOrbitHover,
    isolationContext,
    sceneReadyKey,
    onSceneReadyChange,
    onRenderError,
    onBreadcrumb,
    onTelemetry,
    sceneReadyMaxWaitMs,
    maxFps = DEFAULT_MAX_FPS,
    disablePostFx = false,
    renderPaused = false,
    mountHidden = false,
    renderMode = 'continuous',
    inspectionQuality = false,
    inspectionResolution = inspectionQuality,
    immersive,
  },
  ref,
) {
  useEffect(() => {
    if (nodeRegistry.size === 0) {
      console.warn(
        '[viewer] Node registry is empty. Install @pascal-app/nodes and call await loadPlugin(builtinPlugin) before mounting <Viewer>.',
      )
    }
  }, [])

  const propIsolation = useRef(false)
  useImperativeHandle(
    ref,
    () => ({
      setIsolated: (ids) => {
        propIsolation.current = false
        applyIsolation(ids)
      },
    }),
    [],
  )

  // Reconcile directly from one layer to the next. Clearing in the dependency
  // cleanup would briefly restore every hidden part, even those still hidden.
  useEffect(() => {
    applyIsolation(isolate ?? null, exactIsolation, isolationContext)
    propIsolation.current = isIsolationActive()
  }, [isolate, exactIsolation, isolationContext])
  useEffect(
    () => () => {
      if (propIsolation.current) clearIsolation()
    },
    [],
  )

  const onBreadcrumbRef = useRef(onBreadcrumb)
  onBreadcrumbRef.current = onBreadcrumb
  const deferOrbitRef = useRef(deferOrbitHover)
  deferOrbitRef.current = deferOrbitHover
  const [pointerEvents] = useState(() =>
    choosePointerEvents(
      undefined,
      (breadcrumb) => onBreadcrumbRef.current?.(breadcrumb),
      () => deferOrbitRef.current === true,
    ),
  )

  const [rendererInitFailed, setRendererInitFailed] = useState(false)

  const [deviceLosses, setDeviceLosses] = useState(0)
  const recoverDevice = useCallback((info: WebGPUDeviceLossInfo) => {
    setDeviceLosses((count) => count + 1)
    useViewer.getState().setRendererHealth({
      status: 'context_lost',
      reason: info.message || info.reason || 'WebGPU device lost',
    })
    onBreadcrumbRef.current?.({
      category: 'gpu',
      message: 'webgpu_device_lost',
      level: 'warning',
      data: { reason: info.reason, message: info.message },
    })
  }, [])
  // An immersive session drives its own frame loop, which this does not measure: it reports nothing.
  const telemetry = useViewportTelemetry(
    immersive || rendererInitFailed ? undefined : onTelemetry,
    sceneBuildProbe,
  )

  const isDark = useViewer((state) => state.sceneAppearance.appearance === 'dark')
  const sceneTheme = useViewer((state) => state.sceneTheme)
  const previousLampTheme = useRef(sceneTheme)
  // Scene themes drive the lamps only in monochrome; the colored appearance's daylight follows
  // its time of day instead.
  const colored = useViewer((state) => state.textures)
  const themeDrivesLamps = !(daylight && colored)
  useEffect(() => {
    if (!themeDrivesLamps) return
    useInteractive
      .getState()
      .setLampDefault(
        getSceneTheme(sceneTheme).appearance === 'dark',
        previousLampTheme.current !== sceneTheme,
      )
    previousLampTheme.current = sceneTheme
  }, [sceneTheme, themeDrivesLamps])
  const transparentBackground = useViewer((state) => state.transparentBackground)
  // The shadows toggle drives `renderer.shadowMap.enabled` (via the island's
  // `shadows` configuration) rather than the lights' `castShadow`: toggling castShadow
  // off disposes the shadow map's GPU texture but three r184's WebGPU node
  // cache keeps the shadows-on builder state that references it, so toggling
  // back on reuses destroyed resources and every frame submit fails with a
  // GPUValidationError. Disabling at the renderer level rebuilds materials
  // without disposing anything, so the round-trip is safe.
  const shadowsEnabled = useViewer((state) => state.shadows)
  useLayoutEffect(() => {
    if (transparent === undefined) return

    useViewer.getState().setTransparentBackground(transparent)
    return () => {
      useViewer.getState().setTransparentBackground(false)
    }
  }, [transparent])

  const scenePresentation = useScene((state) => {
    for (const id of state.rootNodeIds) {
      const node = state.nodes[id]
      if (node?.type === 'site') return node.presentation
    }
    return undefined
  })
  const presentation =
    suppliedPresentation === undefined ? scenePresentation : (suppliedPresentation ?? undefined)
  const projectId = useViewer((state) => state.projectId)
  useLayoutEffect(() => {
    // Project selection clears the previous look even when both graphs share a preset.
    if (useViewer.getState().projectId === projectId)
      useViewer.getState().setProjectPresentation(presentation)
  }, [presentation, projectId])

  const defaultShading = defaultRender?.shading
  const defaultTextures = defaultRender?.textures
  const defaultColorPreset = defaultRender?.colorPreset
  const hasDefaultRender = defaultRender != null
  useEffect(() => {
    const ctx = renderContext
    useViewer.getState().setRenderContext(ctx, defaultShading)

    if (!hasDefaultRender || typeof window === 'undefined') return

    let persistedState: Record<string, unknown> = {}
    const rawPreferences = viewerPreferenceStorage.getItem('viewer-preferences')
    if (rawPreferences) {
      try {
        const parsed = JSON.parse(rawPreferences)
        if (
          parsed &&
          typeof parsed === 'object' &&
          parsed.state &&
          typeof parsed.state === 'object'
        ) {
          persistedState = parsed.state as Record<string, unknown>
        }
      } catch {}
    }

    if (defaultTextures !== undefined && !('textures' in persistedState)) {
      useViewer.getState().setTextures(defaultTextures)
    }
    if (defaultColorPreset && !('colorPreset' in persistedState)) {
      useViewer.getState().setColorPreset(defaultColorPreset)
    }
  }, [defaultColorPreset, defaultShading, defaultTextures, hasDefaultRender, renderContext])

  // Coarse-pointer devices (phones/tablets) get a tighter DPR ceiling to keep
  // fragment-shader cost down — saves another ~30% over 1.5x on high-DPI mobile.
  // Desktops (fine pointer) keep the original 1.5 cap.
  // Pixel-ratio cap per quality tier (touch devices default to Medium).
  const renderQuality = useViewer((state) => state.renderQuality)
  const softwareRenderer = useViewer((state) => state.softwareRenderer)
  const qualityChoice = useViewer((state) => state.renderQualityChoice)
  const sharpen =
    inspectionResolution &&
    !softwareRenderer &&
    renderQuality !== 'low' &&
    (qualityChoice === 'auto' || qualityChoice === 'high') &&
    typeof window !== 'undefined' &&
    window.matchMedia?.('(pointer: fine)').matches
  const maxDpr = MAX_DPR[renderQuality]
  const optViewActive = useSyncExternalStore(
    subscribeOptimizationView,
    () => readOptimizationView().mode !== 'off',
    () => false,
  )
  const showGpuFallback = rendererInitFailed
  // When we can't mount the GPU canvas, the SceneReadyTracker never mounts and
  // the host editor would otherwise wait on its scene-readiness timeout. Signal
  // readiness explicitly so the host can drop its loader immediately.
  useEffect(() => {
    if (showGpuFallback) onSceneReadyChange?.(true)
  }, [showGpuFallback, onSceneReadyChange])

  useEffect(() => {
    if (!immersive) return
    const timeout = window.setTimeout(() => window.dispatchEvent(new Event('resize')), 0)
    return () => window.clearTimeout(timeout)
  }, [immersive])

  const ImmersiveSession = immersive?.Session
  const immersiveActive = immersive != null
  const forceWebGL = immersiveActive || deviceLosses >= 2
  const frameErrorHandler = composeRenderErrorHandlers(onRenderError)

  if (showGpuFallback) {
    return <UnsupportedGpuViewerFallback />
  }
  return (
    <>
      {/* DOM overlay, deliberately outside the canvas — drei Html wrappers carry
          a camera transform that defeats position:fixed (see perf-panel.tsx). */}
      {(perf || PERF_OVERLAY_ENABLED || optViewActive) && <PerfPanel />}
      <ViewerCanvas
        backend={forceWebGL ? 'webgl' : 'auto'}
        canvasRef={subscribeWallBuildInteractions}
        events={pointerEvents}
        externalLoop={immersiveActive}
        key={`${forceWebGL ? 'webgl' : 'webgpu'}-${deviceLosses}`}
        sharpen={sharpen}
        maxDpr={maxDpr}
        maxFps={softwareRenderer ? Math.min(maxFps, SOFTWARE_MAX_FPS) : maxFps}
        mountHidden={mountHidden}
        onFrameError={frameErrorHandler}
        onRendererFailed={(cause) => {
          console.error('[viewer] WebGPURenderer init failed', cause)
          useViewer.getState().setRendererHealth({
            status: 'failed',
            reason:
              cause instanceof Error ? cause.message : String(cause ?? 'Renderer init failed'),
          })
          setRendererInitFailed(true)
        }}
        onRendererReady={onRendererReady}
        paused={renderPaused}
        pendingWork={pendingFrameWork}
        renderMode={renderMode}
        shadows={SHADOWS[shadowsEnabled ? 'on' : 'off']}
        style={{
          backgroundColor: transparentBackground ? 'transparent' : isDark ? '#1f2433' : '#fafafa',
          transition:
            'background-color 700ms cubic-bezier(0.4, 0, 0.2, 1), color 700ms cubic-bezier(0.4, 0, 0.2, 1)',
        }}
        telemetry={immersiveActive ? undefined : telemetry?.collector}
      >
        <GPUDeviceWatcher intentionalWebGL={forceWebGL} onLost={recoverDevice} />
        <ZoneOverlayProvider enabled={zoneOverlays}>
          <ImmersiveXRPresentationProvider enabled={immersiveActive}>
            {ImmersiveSession ? (
              <ImmersiveSession>
                <ViewerScene
                  daylight={daylight}
                  disablePostFx
                  hoverStyles={hoverStyles}
                  immersiveXR
                  renderErrorHandlers={[immersive.onError, onRenderError]}
                  maxFps={maxFps}
                  onSceneReadyChange={onSceneReadyChange}
                  perf={perf}
                  sceneReadyKey={sceneReadyKey}
                  sceneReadyMaxWaitMs={sceneReadyMaxWaitMs}
                  selectionManager={selectionManager}
                  useBvh={useBvh}
                  SceneWrapper={immersive.Scene}
                >
                  {children}
                </ViewerScene>
              </ImmersiveSession>
            ) : (
              <ViewerScene
                daylight={daylight}
                deferInitialDraw={deferInitialDraw}
                inspectionQuality={inspectionQuality}
                disablePostFx={disablePostFx}
                hoverStyles={hoverStyles}
                renderErrorHandlers={[onRenderError]}
                maxFps={maxFps}
                onSceneReadyChange={onSceneReadyChange}
                perf={perf}
                sceneReadyKey={sceneReadyKey}
                sceneReadyMaxWaitMs={sceneReadyMaxWaitMs}
                selectionManager={selectionManager}
                telemetry={telemetry}
                useBvh={useBvh}
              >
                {children}
              </ViewerScene>
            )}
          </ImmersiveXRPresentationProvider>
        </ZoneOverlayProvider>
      </ViewerCanvas>
    </>
  )
})

function ViewerScene({
  inspectionQuality,
  children,
  daylight,
  deferInitialDraw,
  disablePostFx,
  hoverStyles,
  immersiveXR = false,
  renderErrorHandlers,
  maxFps,
  onSceneReadyChange,
  perf,
  sceneReadyKey,
  sceneReadyMaxWaitMs,
  selectionManager,
  telemetry,
  useBvh,
  SceneWrapper,
}: {
  children?: React.ReactNode
  /** Built-in daylight for the colored appearance (off for canonical renders). */
  daylight: boolean
  inspectionQuality?: boolean
  disablePostFx: boolean
  hoverStyles: HoverStyles
  immersiveXR?: boolean
  renderErrorHandlers: (((cause: unknown) => void) | undefined)[]
  maxFps: number
  onSceneReadyChange?: (ready: boolean) => void
  perf: boolean
  sceneReadyKey?: string | number | null
  sceneReadyMaxWaitMs?: number
  /** An opaque loading screen covers the canvas while the initial document compiles. */
  deferInitialDraw?: boolean
  selectionManager: 'default' | 'custom'
  telemetry?: ViewportTelemetry | null
  useBvh: boolean
  SceneWrapper?: ViewerImmersiveSession['Scene']
}) {
  // Colored appearance = the built-in daylight look; monochrome keeps the scene themes.
  const colored = useViewer((state) => state.textures)
  const optViewActive = useSyncExternalStore(
    subscribeOptimizationView,
    () => readOptimizationView().mode !== 'off',
    () => false,
  )
  const renderedScene = useBvh ? (
    <SceneBvh>
      <SceneRenderer />
    </SceneBvh>
  ) : (
    <SceneRenderer />
  )
  const spatialScene = (
    <>
      {renderedScene}
      <FloorElevationSystem />
      <GeometrySystem />
      <StairOpeningSystem />
      <RegisteredSystems />
      <InteriorCullSystem />
      <LinkedLevelSystem />
      <RoomIsolationSystem />
      {BATCH_SPIKE_ENABLED && <BatchedMeshSpike />}
      {children}
    </>
  )

  return (
    <>
      <ViewerCamera immersiveXR={immersiveXR} />
      {immersiveXR && <ImmersiveXRBackground />}
      <PointerRaycastLayers />
      <ToneMappingExposure />
      {telemetry && <ViewportTelemetryRenderer maxFps={maxFps} telemetry={telemetry} />}
      <SceneReadyTracker
        deferInitialDraw={deferInitialDraw}
        onSceneReadyChange={onSceneReadyChange}
        sceneReadyKey={sceneReadyKey}
        sceneReadyMaxWaitMs={sceneReadyMaxWaitMs}
        telemetry={telemetry?.collector}
      />
      <BuildQueueWake />
      <SceneErrorBoundary handlers={renderErrorHandlers}>
        {daylight && colored && <DaylightAtmosphere />}
        {daylight && colored && <RainWeather />}
        {daylight && colored && <DayNightCycle />}
        <Lights inspectionQuality={inspectionQuality} />
        <UltraPlanarMirrors />
        {SceneWrapper ? <SceneWrapper>{spatialScene}</SceneWrapper> : spatialScene}
        {!immersiveXR && <PostProcessing disablePostFx={disablePostFx} hoverStyles={hoverStyles} />}
        {selectionManager === 'default' && <SelectionManager />}
        {(perf || PERF_OVERLAY_ENABLED || optViewActive) && <PerfMonitor />}
        {(perf || PERF_OVERLAY_ENABLED) && <PerfActionSettleSystem />}
      </SceneErrorBoundary>
    </>
  )
}

export default Viewer
