'use client'

import {
  type AnyNodeId,
  isDevelopmentBuild,
  nodeRegistry,
  RoofElevationSystem,
  type SitePresentation,
  StairOpeningSystem,
  sceneRegistry,
  useInteractive,
  useScene,
} from '@pascal-app/core'
import { Canvas, extend, type ThreeElement, useFrame, useThree } from '@react-three/fiber'
import {
  type ComponentType,
  forwardRef,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import * as THREE from 'three/webgpu'
import {
  classifyDevice,
  isSoftwareRenderer,
  readDeviceSignals,
  SOFTWARE_MAX_FPS,
} from '../../lib/device-tier'
import { hasDrawableGeometry } from '../../lib/drawable-geometry'
import { installGpuWorkCounters } from '../../lib/gpu-pass-timing'
import { PERF_OVERLAY_ENABLED } from '../../lib/gpu-perf'
import { applyIsolation, clearIsolation } from '../../lib/isolation'
import { ensureKtx2Support } from '../../lib/ktx2-loader'
import type { ColorPreset, RenderShading } from '../../lib/materials'
import { choosePointerEvents, type ViewerBreadcrumbHandler } from '../../lib/pointer-events'
import { initializeGpuRenderer, type RendererPowerPreference } from '../../lib/renderer-capability'
import { getSceneTheme } from '../../lib/scene-themes'
import { installTextureNodeNullGuard } from '../../lib/texture-node-guard'
import { viewerPreferenceStorage } from '../../lib/viewer-preference-storage'
import { createViewportBuildProbe } from '../../lib/viewport-build-probe'
import type { ViewportTelemetryCollector } from '../../lib/viewport-telemetry'
import useViewer, { type RenderContext, type RenderQuality } from '../../store/use-viewer'
import { FloorElevationSystem } from '../../systems/floor-elevation/floor-elevation-system'
import { GeometrySystem } from '../../systems/geometry/geometry-system'
import { PerfActionSettleSystem } from '../../systems/perf-action-settle/perf-action-settle-system'
import { getPendingRoofMergeCount, hasPendingRoofMerges } from '../../systems/roof/roof-system'
import { subscribeWallBuildInteractions } from '../../systems/wall/wall-build-lifecycle'
import { getPendingWallRebuildCount } from '../../systems/wall/wall-system'
import type { ViewportTelemetryHandler } from '../../telemetry'
import { ImmersiveXRPresentationProvider } from '../../xr/presentation-context'
import { SceneRenderer } from '../renderers/scene-renderer'
import { BATCH_SPIKE_ENABLED, BatchedMeshSpike } from './batched-mesh-spike'
import { DaylightAtmosphere } from './daylight-atmosphere'
import FrameLimiter from './frame-limiter'
import { Lights } from './lights'
import { PerfMonitor } from './perf-monitor'
import { PerfPanel } from './perf-panel'
import { PointerRaycastLayers } from './pointer-raycast-layers'
import PostProcessing, { DEFAULT_HOVER_STYLES, type HoverStyles } from './post-processing'
import { RegisteredSystems } from './registered-systems'
import { composeRenderErrorHandlers, SceneErrorBoundary } from './render-error'
import { useSceneAtmosphere } from './scene-atmosphere'
import { SceneBvh } from './scene-bvh'
import { SelectionManager } from './selection-manager'
import { UnsupportedGpuViewerFallback } from './unsupported-gpu-fallback'
import { ViewerCamera } from './viewer-camera'
import {
  rememberRendererDevice,
  sceneNodeCount,
  useViewportTelemetry,
  type ViewportBuildProbe,
  type ViewportTelemetry,
  ViewportTelemetryRenderer,
} from './viewport-telemetry'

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

// R3F's <Canvas> useLayoutEffect has no deps, so any re-render (theme switch,
// parent re-render, StrictMode double-mount) re-invokes `configure()`. With a
// sync `gl` factory that's harmless — the renderer is created once and reused.
// With an async factory (WebGPURenderer needs `await init()`), two configure
// calls can race: both see `state.gl == null` and both create a renderer. The
// first to resolve gets `setSize`/`setDpr` called on it; the second overwrites
// `state.gl` but R3F's store already holds the new size/dpr, so the new
// renderer is never resized and stays at the canvas's 300×150 default.
//
// Caching by canvas guarantees both branches return the same instance, so
// "duplicate" configure calls become no-ops on an already-sized renderer.
// We cache the in-flight Promise (not just the resolved renderer) so two
// concurrent configure() calls await the same init instead of creating two
// renderers in parallel and only caching the second.
const WEBGPU_RENDERER_CACHE = new WeakMap<HTMLCanvasElement, Promise<THREE.WebGPURenderer>>()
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

const warnedEmptyDraw = isDevelopmentBuild() ? new WeakSet<object>() : null

/**
 * Renderer-level safety net against the empty-vertex-buffer crash.
 *
 * Wraps the per-object render function so any draw whose geometry has a count-0
 * `position` attribute is skipped instead of submitted. One such draw leaves
 * WebGPU vertex buffer slot 0 unbound, which the validator rejects and which
 * poisons the *whole* command encoder — so a single stray empty mesh (e.g. a
 * transient placeholder, or a derived edge/outline geometry) flickers the entire
 * canvas, not just itself. See `hasDrawableGeometry`.
 *
 * The custom render-object function is the documented three.js hook for this
 * (`Renderer.setRenderObjectFunction`); it must call `renderObject()` for
 * everything it keeps. `MergedOutlineNode` captures and restores this function
 * around its passes, so the guard survives outline rendering (its own passes
 * carry the same check inline).
 */
function installEmptyDrawGuard(renderer: THREE.WebGPURenderer) {
  // The render-object hook is one funnel; the post-processing passes and the
  // outline node reach the backend by other paths, and a geometry whose
  // draw range is empty still slips past a position count. The backend's
  // own `draw` is the last gate before the command encoder — a zero-vertex
  // draw leaves a vertex-buffer slot unbound ("Vertex buffer slot 1 required
  // by [RenderPipeline "…MeshLambertNodeMaterial…"] was not set … Draw(0, …)",
  // 2026-09-10) and poisons the whole encoder, so it is dropped here.
  const backend = (
    renderer as unknown as {
      backend?: { draw?: (...args: unknown[]) => unknown; __pascalDrawGuard?: boolean }
    }
  ).backend
  if (backend && typeof backend.draw === 'function' && !backend.__pascalDrawGuard) {
    const draw = backend.draw.bind(backend)
    backend.draw = (renderObject: unknown, ...rest: unknown[]) => {
      const geometry = (renderObject as { geometry?: THREE.BufferGeometry } | null)?.geometry
      const range = geometry?.drawRange
      if (!hasDrawableGeometry(geometry) || (range && range.count === 0)) {
        if (warnedEmptyDraw && geometry && !warnedEmptyDraw.has(geometry)) {
          warnedEmptyDraw.add(geometry)
          console.warn('[viewer] dropped a zero-vertex draw at the backend', {
            name: (renderObject as { object?: { name?: string; type?: string } } | null)?.object
              ?.name,
            type: (renderObject as { object?: { name?: string; type?: string } } | null)?.object
              ?.type,
          })
        }
        return
      }
      return draw(renderObject, ...rest)
    }
    backend.__pascalDrawGuard = true
  }
  renderer.setRenderObjectFunction(
    (
      object: any,
      scene: any,
      camera: any,
      geometry: any,
      material: any,
      group: any,
      lightsNode: any,
      clippingContext: any,
      passId: any,
    ) => {
      if (!hasDrawableGeometry(geometry)) {
        if (warnedEmptyDraw && !warnedEmptyDraw.has(geometry ?? object)) {
          warnedEmptyDraw.add(geometry ?? object)
          console.warn(
            '[viewer] skipped a draw with an empty position buffer (would poison the WebGPU command encoder)',
            { name: object?.name, type: object?.type, material: material?.name },
          )
        }
        return
      }
      ;(renderer as any).renderObject(
        object,
        scene,
        camera,
        geometry,
        material,
        group,
        lightsNode,
        clippingContext,
        passId,
      )
    },
  )
}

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

function GPUDeviceWatcher({ intentionalWebGL = false }: { intentionalWebGL?: boolean }) {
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

    device.lost.then((info: WebGPUDeviceLossInfo) => {
      console.error(
        `[viewer] WebGPU device lost: reason="${info.reason ?? 'unknown'}", message="${info.message ?? ''}". ` +
          'The page must be reloaded to recover the GPU context.',
      )
    })

    // Uncaptured errors are normally silent (only console-warned by Chrome at
    // best). Pipe them to console.error so silent mobile crashes show up.
    const onUncapturedError = (event: any) => {
      console.error('[viewer] WebGPU uncaptured error:', event?.error?.message, event?.error)
    }
    device.addEventListener?.('uncapturederror', onUncapturedError)

    return () => {
      device.removeEventListener?.('uncapturederror', onUncapturedError)
    }
  }, [gl, intentionalWebGL])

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

function isPendingSceneBuild(
  id: AnyNodeId,
  { nodes, rootNodeIds }: Pick<ReturnType<typeof useScene.getState>, 'nodes' | 'rootNodeIds'>,
): boolean {
  const node = nodes[id]
  if (!node) return false
  // Unreachable nodes (orphaned by a broken detach: the parent doesn't list
  // them in `children`, or no parent and not a root) never render — every
  // renderer enumerates the parent's `children` array — so no system will
  // ever build them or clear their mark. They must not hold scene-ready
  // hostage (observed in prod scene data: two dangling windows kept every
  // bake of that scene waiting out the full readiness cap).
  const parent = node.parentId ? nodes[node.parentId as AnyNodeId] : undefined
  const reachable = parent
    ? (parent as { children?: string[] }).children?.includes(id) === true
    : rootNodeIds.includes(id)
  if (!reachable) return false
  const def = nodeRegistry.get(node.type)
  return Boolean(
    def?.geometry || def?.capabilities?.floorPlaced || DIRTY_BUILD_KINDS.has(node.type),
  )
}

function hasPendingSceneBuildWork() {
  const state = useScene.getState()
  for (const id of state.dirtyNodes) {
    if (isPendingSceneBuild(id, state)) return true
  }
  return false
}

const hasQueuedSceneBuilds = () => getPendingWallRebuildCount() > 0 || hasPendingRoofMerges()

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
  if (!hasCommittedSceneRoot()) return 1
  const state = useScene.getState()
  // A roof's dirty mark clears when its merged shell is queued, frames before it is built.
  let count = getPendingRoofMergeCount()
  for (const id of state.dirtyNodes) {
    if (isPendingSceneBuild(id, state)) count++
  }
  return count
}

const pendingFrameWork = () => pendingSceneBuildCount() + getPendingWallRebuildCount()

function hasCommittedSceneRoot() {
  const { nodes, rootNodeIds } = useScene.getState()
  if (rootNodeIds.length === 0) return Object.keys(nodes).length === 0
  return rootNodeIds.some((id) => sceneRegistry.nodes.has(id))
}

export function SceneReadyTracker({
  onSceneReadyChange,
  sceneReadyKey,
  sceneReadyMaxWaitMs,
  telemetry,
}: {
  onSceneReadyChange?: (ready: boolean) => void
  sceneReadyKey?: string | number | null
  sceneReadyMaxWaitMs?: number
  /** Times the load when a host asked for telemetry, with or without `onSceneReadyChange`. */
  telemetry?: ViewportTelemetryCollector
}) {
  const invalidate = useThree((state) => state.invalidate)
  const readyRef = useRef(false)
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

    waitedFramesRef.current += 1
    waitStartRef.current ??= performance.now()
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
        (telemetryRef.current !== undefined && hasPendingRoofMerges()))
    if (!capReached && pending) {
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

export interface ViewerImmersiveSession {
  Session: ComponentType<{ children: React.ReactNode }>
  Scene: ComponentType<{ children: React.ReactNode }>
  onError?: (cause: unknown) => void
}

const MAX_DPR: Record<RenderQuality, number> = { high: 1.5, medium: 1.25, low: 1 }
interface ViewerProps {
  children?: React.ReactNode
  hoverStyles?: HoverStyles
  selectionManager?: 'default' | 'custom'
  perf?: boolean
  useBvh?: boolean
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
  /**
   * Frame cap for the render loop, in frames per second. Defaults to 50, the
   * value the viewer has always used.
   *
   * The viewer runs `frameloop="never"` and advances frames itself through
   * `<FrameLimiter>`, so this cap is the only thing setting the cadence and a
   * host cannot raise it from the outside. Hosts that animate the scene on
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
   * `continuous` (the default) draws every frame, so ambient motion (wind,
   * fans, clouds) keeps playing. `on-demand` draws only while something
   * changes and rests otherwise; ambient motion pauses while nothing else moves.
   */
  renderMode?: 'continuous' | 'on-demand'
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
    renderContext = 'editor',
    transparent,
    defaultRender,
    presentation: suppliedPresentation,
    daylight = true,
    isolate,
    sceneReadyKey,
    onSceneReadyChange,
    onRenderError,
    onBreadcrumb,
    onTelemetry,
    sceneReadyMaxWaitMs,
    maxFps = 50,
    disablePostFx = false,
    renderPaused = false,
    renderMode = 'continuous',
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

  useImperativeHandle(
    ref,
    () => ({
      setIsolated: (ids) => applyIsolation(ids),
    }),
    [],
  )

  // Track the most recently-applied isolation so the cleanup path can
  // restore visibility even if the prop is removed while the component is
  // still mounted. `clearIsolation()` is a no-op when nothing was applied.
  const isolateRef = useRef<AnyNodeId[] | null | undefined>(undefined)
  useEffect(() => {
    isolateRef.current = isolate ?? null
    applyIsolation(isolate ?? null)
    return () => {
      // Only clear if this effect was the one that applied — protects
      // against a parent unmount racing with a setIsolated() consumer.
      if (isolateRef.current === isolate) clearIsolation()
    }
  }, [isolate])

  const onBreadcrumbRef = useRef(onBreadcrumb)
  onBreadcrumbRef.current = onBreadcrumb
  const [pointerEvents] = useState(() =>
    choosePointerEvents(undefined, (breadcrumb) => onBreadcrumbRef.current?.(breadcrumb)),
  )

  const [rendererInitFailed, setRendererInitFailed] = useState(false)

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
  // The shadows toggle drives `renderer.shadowMap.enabled` (via the Canvas
  // `shadows` prop) rather than the lights' `castShadow`: toggling castShadow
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
  const maxDpr = MAX_DPR[renderQuality]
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

  if (showGpuFallback) {
    return <UnsupportedGpuViewerFallback />
  }
  return (
    <>
      {/* DOM overlay, deliberately outside <Canvas> — drei Html wrappers carry
          a camera transform that defeats position:fixed (see perf-panel.tsx). */}
      {(perf || PERF_OVERLAY_ENABLED) && <PerfPanel />}
      <Canvas
        ref={subscribeWallBuildInteractions}
        key={immersiveActive ? 'webgl-xr' : 'webgpu'}
        camera={{ position: [50, 50, 50], fov: 50 }}
        style={{
          backgroundColor: transparentBackground ? 'transparent' : isDark ? '#1f2433' : '#fafafa',
          transition:
            'background-color 700ms cubic-bezier(0.4, 0, 0.2, 1), color 700ms cubic-bezier(0.4, 0, 0.2, 1)',
        }}
        dpr={[1, maxDpr]}
        events={pointerEvents}
        frameloop="never"
        gl={
          ((props: { canvas?: HTMLCanvasElement; powerPreference?: RendererPowerPreference }) => {
            const canvas = props.canvas
            const cached = canvas ? WEBGPU_RENDERER_CACHE.get(canvas) : undefined
            if (cached) return cached
            const promise = (async () => {
              const result = await initializeGpuRenderer({
                forceWebGL: immersiveActive,
                // Supplying `device` makes three skip its own `requestAdapter`,
                // so R3F's `powerPreference` only reaches the GPU if we forward it.
                powerPreference: props.powerPreference,
                createRenderer: (backendParameters) => {
                  const renderer = new THREE.WebGPURenderer({
                    ...(props as any),
                    ...backendParameters,
                    alpha: true,
                    // Allocates the backend's timestamp query pool so
                    // `resolveTimestampsAsync()` can report real GPU render-pass
                    // time (post-processing.tsx). The backend self-disables it
                    // when the device lacks 'timestamp-query'.
                    trackTimestamp: PERF_OVERLAY_ENABLED,
                  })
                  renderer.toneMapping = THREE.ACESFilmicToneMapping
                  renderer.toneMappingExposure =
                    useViewer.getState().sceneAppearance.toneMappingExposure
                  return renderer
                },
              })
              if (result.status === 'ready') {
                installEmptyDrawGuard(result.renderer)
                if (PERF_OVERLAY_ENABLED) {
                  installGpuWorkCounters(
                    result.renderer as unknown as Parameters<typeof installGpuWorkCounters>[0],
                  )
                }
                // Before the first frame, so the post-processing builds once at the device's tier.
                const signals = readDeviceSignals(
                  result.backend,
                  (result.renderer as any).backend?.device,
                )
                useViewer
                  .getState()
                  .setDetectedRenderQuality(classifyDevice(signals), isSoftwareRenderer(signals))
                rememberRendererDevice(result.renderer, signals)
                return result.renderer
              }

              if (canvas) WEBGPU_RENDERER_CACHE.delete(canvas)
              console.error('[viewer] WebGPURenderer init failed', result.error)
              setRendererInitFailed(true)
              // Never settles on purpose. Rejecting is what produced
              // MONOREPO-EDITOR-59: R3F awaits this inside its own configure()
              // with no catch, so a rejection surfaces as an unhandled rejection.
              // Resolving is worse still — R3F would call render() on a renderer
              // that has no context. The state update above unmounts this Canvas,
              // which is what releases the pending configure().
              return new Promise<never>(() => undefined)
            })()
            if (canvas) WEBGPU_RENDERER_CACHE.set(canvas, promise)
            return promise
          }) as any
        }
        resize={{
          debounce: 100,
        }}
        shadows={{
          type: THREE.PCFShadowMap,
          enabled: shadowsEnabled,
        }}
      >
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
            <>
              <FrameLimiter
                fps={softwareRenderer ? Math.min(maxFps, SOFTWARE_MAX_FPS) : maxFps}
                onFrameError={composeRenderErrorHandlers(onRenderError)}
                paused={renderPaused}
                telemetry={telemetry?.collector}
                onDemand={renderMode === 'on-demand'}
                pendingWork={pendingFrameWork}
              />
              <ViewerScene
                daylight={daylight}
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
            </>
          )}
        </ImmersiveXRPresentationProvider>
      </Canvas>
    </>
  )
})

function ViewerScene({
  children,
  daylight,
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
  disablePostFx: boolean
  hoverStyles: HoverStyles
  immersiveXR?: boolean
  renderErrorHandlers: (((cause: unknown) => void) | undefined)[]
  maxFps: number
  onSceneReadyChange?: (ready: boolean) => void
  perf: boolean
  sceneReadyKey?: string | number | null
  sceneReadyMaxWaitMs?: number
  selectionManager: 'default' | 'custom'
  telemetry?: ViewportTelemetry | null
  useBvh: boolean
  SceneWrapper?: ViewerImmersiveSession['Scene']
}) {
  // Colored appearance = the built-in daylight look; monochrome keeps the scene themes.
  const colored = useViewer((state) => state.textures)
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
      <RoofElevationSystem />
      <RegisteredSystems />
      {BATCH_SPIKE_ENABLED && <BatchedMeshSpike />}
      {children}
    </>
  )

  return (
    <>
      <ViewerCamera immersiveXR={immersiveXR} />
      {immersiveXR && <ImmersiveXRBackground />}
      <PointerRaycastLayers />
      <GPUDeviceWatcher intentionalWebGL={immersiveXR} />
      <ToneMappingExposure />
      {telemetry && <ViewportTelemetryRenderer maxFps={maxFps} telemetry={telemetry} />}
      <SceneReadyTracker
        onSceneReadyChange={onSceneReadyChange}
        sceneReadyKey={sceneReadyKey}
        sceneReadyMaxWaitMs={sceneReadyMaxWaitMs}
        telemetry={telemetry?.collector}
      />
      <SceneErrorBoundary handlers={renderErrorHandlers}>
        {daylight && colored && <DaylightAtmosphere />}
        <Lights />
        {SceneWrapper ? <SceneWrapper>{spatialScene}</SceneWrapper> : spatialScene}
        {!immersiveXR && <PostProcessing disablePostFx={disablePostFx} hoverStyles={hoverStyles} />}
        {selectionManager === 'default' && <SelectionManager />}
        {(perf || PERF_OVERLAY_ENABLED) && <PerfMonitor />}
        {(perf || PERF_OVERLAY_ENABLED) && <PerfActionSettleSystem />}
      </SceneErrorBoundary>
    </>
  )
}

export default Viewer
