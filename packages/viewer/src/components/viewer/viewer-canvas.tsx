'use client'

import {
  createRoot,
  type EventManager,
  type ReconcilerRoot,
  type RootState,
  type RootStore,
  unmountComponentAtNode,
} from '@react-three/fiber'
import { FiberProvider, useActivityBridge, useContextBridge } from 'its-fine'
import {
  Component,
  type CSSProperties,
  type ErrorInfo,
  type ReactNode,
  Suspense,
  useCallback,
  useInsertionEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import type { ShadowMapType } from 'three'
import type { WebGPURenderer } from 'three/webgpu'
import {
  type EngineBackend,
  type EngineBackendPreference,
  type EngineDeviceLossInfo,
  type EngineRenderMode,
  ViewerEngine,
} from '../../engine'
import type { ViewportTelemetryCollector } from '../../lib/viewport-telemetry'
import useViewer from '../../store/use-viewer'
import { inspectionDpr } from './inspection-resolution'
import {
  ViewerDomOverlayContext,
  ViewerDomOverlayStore,
  ViewerDomOverlays,
} from './viewer-dom-overlay'
import { VIEWER_WAKE_SOURCES, ViewerIsland } from './viewer-island'

// The camera every viewer starts from; a constant, so R3F never rebuilds it on reconfigure.
const DEFAULT_CAMERA = { position: [50, 50, 50] as [number, number, number], fov: 50 }
const RESIZE_DEBOUNCE_MS = 100
// How wide a canvas nobody has seen yet draws.
const HIDDEN_WIDTH = 320

type CanvasSize = { width: number; height: number; top: number; left: number }

export type ViewerCanvasProps = {
  children?: ReactNode
  style?: CSSProperties
  /** Called with the canvas element; may return a cleanup. */
  canvasRef?: (canvas: HTMLCanvasElement | null) => (() => void) | undefined
  events: (store: RootStore) => EventManager<HTMLElement>
  /** `webgl` for an immersive session, which needs WebXR. */
  backend: EngineBackendPreference
  maxDpr: number
  sharpen?: boolean
  shadows: { type: ShadowMapType; enabled: boolean }
  renderMode: EngineRenderMode
  maxFps: number
  paused: boolean
  /** Mount the scene even while the canvas is hidden from the start (`display: none`). */
  mountHidden?: boolean
  /** An immersive session drives frames itself: the engine owns the renderer, not the loop. */
  externalLoop: boolean
  pendingWork: () => number
  telemetry?: ViewportTelemetryCollector
  onFrameError?: (cause: unknown) => void
  /** The renderer is initialized; runs before the first frame. */
  onRendererReady?: (renderer: WebGPURenderer, backend: EngineBackend) => void
  onRendererFailed?: (cause: unknown) => void
  onRendererLost?: (backend: EngineBackend, info: EngineDeviceLossInfo) => void
}

class IslandErrorBoundary extends Component<{
  children: ReactNode
  set: (error: unknown) => void
}> {
  state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  componentDidCatch(error: unknown, _info: ErrorInfo) {
    this.props.set(error)
  }
  render() {
    return this.state.failed ? null : this.props.children
  }
}

/** Suspends the host while the island suspends at its root, as R3F's `<Canvas>` does. */
function SuspendHost({ set }: { set: (block: Promise<never> | false) => void }) {
  useLayoutEffect(() => {
    set(new Promise<never>(() => undefined))
    return () => set(false)
  }, [set])
  return null
}

function measure(element: HTMLElement): CanvasSize {
  const { width, height, top, left } = element.getBoundingClientRect()
  return { width, height, top, left }
}

function sameSize(a: CanvasSize, b: CanvasSize) {
  return a.width === b.width && a.height === b.height && a.top === b.top && a.left === b.left
}

/** A small size in the window's shape, for a canvas mounted before it is ever shown. */
function hiddenSize(): CanvasSize {
  const height = Math.round((HIDDEN_WIDTH * window.innerHeight) / window.innerWidth)
  return { width: HIDDEN_WIDTH, height: height || HIDDEN_WIDTH, top: 0, left: 0 }
}

/** The container's size and page offset, settled 100 ms after a resize or scroll. */
function useCanvasSize(container: HTMLElement | null): CanvasSize {
  const [size, setSize] = useState<CanvasSize>({ width: 0, height: 0, top: 0, left: 0 })
  useLayoutEffect(() => {
    if (!container) return
    const apply = () =>
      setSize((previous) => {
        const next = measure(container)
        return sameSize(previous, next) ? previous : next
      })
    apply()
    let timer: ReturnType<typeof setTimeout> | null = null
    const schedule = () => {
      if (timer !== null) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = null
        apply()
      }, RESIZE_DEBOUNCE_MS)
    }
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : null
    observer?.observe(container)
    window.addEventListener('resize', schedule)
    window.addEventListener('scroll', schedule, { capture: true, passive: true })
    return () => {
      if (timer !== null) clearTimeout(timer)
      observer?.disconnect()
      window.removeEventListener('resize', schedule)
      window.removeEventListener('scroll', schedule, { capture: true })
    }
  }, [container])
  return size
}

/**
 * Events that name their element from the first render. R3F names it once the island mounted: a
 * label that mounts with the island hangs on the canvas first, then builds its DOM root again on
 * the host element, inside the host's own commit, which React reports as an error.
 */
export function connectedTo(
  element: HTMLElement | null,
  manager: EventManager<HTMLElement>,
): EventManager<HTMLElement> {
  return element ? { ...manager, connected: element } : manager
}

/**
 * The viewer's canvas. A `ViewerEngine` owns the renderer, scene, camera,
 * frame loop and frame demand; the react-three-fiber tree mounts into it as an
 * island (`createRoot(canvas).configure({ gl, scene, frameloop: 'never' })`,
 * with the renderer caller-owned), with the host's React contexts bridged in.
 */
export function ViewerCanvas(props: ViewerCanvasProps) {
  // The document and viewer stores live above this boundary. A new key releases
  // the dead engine and island and gives Three a fresh canvas and GPU resources.
  const [attempt, setAttempt] = useState({ backend: props.backend, retries: 0 })
  const onLost = (backend: EngineBackend, info: EngineDeviceLossInfo) => {
    const next = recoveryBackend(attempt.backend, backend, attempt.retries)
    if (!next) {
      props.onRendererFailed?.(new Error(`Lost ${backend} after recovery`, { cause: info }))
      return
    }
    console.warn('[viewer] Recreating canvas after renderer loss', { backend, next, info })
    setAttempt({ backend: next, retries: attempt.retries + 1 })
    props.onRendererLost?.(backend, info)
  }
  return (
    <FiberProvider>
      <ViewerCanvasHost
        {...props}
        key={attempt.retries}
        backend={attempt.backend}
        onLost={onLost}
      />
    </FiberProvider>
  )
}

// Retry once. Only an automatic viewer that loses WebGPU twice gets a final
// WebGL2 attempt. Never promote a fallback context or change a forced backend.
export function recoveryBackend(
  preference: EngineBackendPreference,
  lost: EngineBackend,
  retries: number,
) {
  if (retries === 0) return lost === 'webgl' ? 'webgl' : preference
  return retries === 1 && preference === 'auto' && lost === 'webgpu' ? 'webgl' : null
}

function ViewerCanvasHost({
  backend,
  canvasRef,
  children,
  events,
  externalLoop,
  maxDpr: tierDpr,
  sharpen,
  maxFps,
  mountHidden = false,
  onFrameError,
  onLost,
  onRendererFailed,
  onRendererReady,
  paused,
  pendingWork,
  renderMode,
  shadows,
  style,
  telemetry,
}: ViewerCanvasProps & { onLost: (backend: EngineBackend, info: EngineDeviceLossInfo) => void }) {
  const ContextBridge = useContextBridge()
  // A hidden <Activity> above the canvas hides the island too, which stops its frames.
  const ActivityBridge = useActivityBridge()
  const divRef = useRef<HTMLDivElement>(null)
  const canvasElement = useRef<HTMLCanvasElement | null>(null)
  const [container, setContainer] = useState<HTMLDivElement | null>(null)
  const measured = useCanvasSize(container)
  const maxDpr = sharpen ? inspectionDpr(tierDpr, measured.width, measured.height) : tierDpr

  const engineRef = useRef<ViewerEngine | null>(null)
  const rootRef = useRef<ReconcilerRoot<HTMLCanvasElement> | null>(null)
  const [domOverlays] = useState(() => new ViewerDomOverlayStore())
  const [readyEngine, setReadyEngine] = useState<ViewerEngine | null>(null)
  const [block, setBlock] = useState<Promise<never> | false>(false)
  const [error, setError] = useState<unknown>(null)

  const latest = useRef({ onFrameError, onLost, onRendererFailed, onRendererReady, pendingWork })
  latest.current = { onFrameError, onLost, onRendererFailed, onRendererReady, pendingWork }

  // Fully covered canvas (e.g. the studio gallery) stops advancing frames too.
  const storePaused = useViewer((state) => state.renderPaused)
  const enginePaused = paused || storePaused

  const setCanvas = useCallback(
    (canvas: HTMLCanvasElement | null) => {
      canvasElement.current = canvas
      const cleanup = canvasRef?.(canvas)
      return () => {
        canvasElement.current = null
        cleanup?.()
      }
    },
    [canvasRef],
  )

  // One engine per canvas for the component's whole life: StrictMode replays
  // layout effects but not insertion effects, so only final removal releases it.
  useInsertionEffect(
    () => () => {
      const engine = engineRef.current
      engineRef.current = null
      if (!engine) return
      engine.setPaused(true)
      if (rootRef.current) {
        rootRef.current = null
        // The island's cleanups still reach the renderer: release it after them.
        unmountComponentAtNode(engine.canvas, () => void engine.dispose())
      } else {
        void engine.dispose()
      }
    },
    [],
  )

  // biome-ignore lint/correctness/useExhaustiveDependencies: construction options only; the effects below follow later changes.
  useLayoutEffect(() => {
    const canvas = canvasElement.current
    if (engineRef.current || !canvas) return
    const engine = new ViewerEngine({
      canvas,
      backend,
      renderMode,
      maxFps,
      maxDpr,
      // The island unpauses it once mounted, so no frame draws before its render pass.
      paused: true,
      externalLoop,
      pendingWork: () => latest.current.pendingWork(),
      wakeSources: VIEWER_WAKE_SOURCES,
      inputTarget: divRef.current,
      publishGlobalDiagnostics: true,
      powerPreference: 'high-performance',
      shadows: shadows.enabled,
      toneMappingExposure: useViewer.getState().sceneAppearance.toneMappingExposure,
      onDeviceLost: (info) => {
        const active = engineRef.current
        if (active) latest.current.onLost(active.backend ?? 'webgpu', info)
      },
      onFrameError: (cause) => {
        const handler = latest.current.onFrameError
        if (handler) handler(cause)
        else console.error('[viewer] a frame callback threw', cause)
      },
    })
    engineRef.current = engine
    engine.ready.then(
      () => {
        if (engineRef.current !== engine || engine.isDeviceLost) return
        latest.current.onRendererReady?.(engine.renderer, engine.backend ?? 'webgpu')
        setReadyEngine(engine)
      },
      (cause) => {
        if (engineRef.current !== engine) return
        latest.current.onRendererFailed?.(cause)
      },
    )
  }, [])

  const lastSize = useRef<CanvasSize | null>(null)
  // Like R3F's `<Canvas>`: every host render reconfigures (only what changed applies) and
  // re-renders the island, so the island's children follow the host's.
  useLayoutEffect(() => {
    const canvas = canvasElement.current
    const engine = readyEngine
    if (!(engine && canvas)) return
    const shown = measured.width > 0 && measured.height > 0
    if (!shown && !mountHidden) return
    // Hidden, the scene keeps the size it was last seen at and still follows the host.
    const size = shown ? measured : (lastSize.current ?? hiddenSize())
    if (!lastSize.current || !sameSize(lastSize.current, size)) {
      lastSize.current = size
      engine.resize(size.width, size.height, window.devicePixelRatio)
    }
    let root = rootRef.current
    if (!root) root = rootRef.current = createRoot(canvas)
    void root
      .configure({
        gl: engine.renderer,
        scene: engine.scene,
        camera: DEFAULT_CAMERA,
        events: (store) => connectedTo(divRef.current, events(store)),
        frameloop: 'never',
        dpr: [1, maxDpr],
        size,
        shadows,
        onCreated: (state: RootState) => {
          if (divRef.current) state.events.connect?.(divRef.current)
        },
      })
      .catch(setError)
    root.render(
      <ActivityBridge>
        <ContextBridge>
          <ViewerDomOverlayContext.Provider value={domOverlays}>
            <IslandErrorBoundary set={setError}>
              <Suspense fallback={<SuspendHost set={setBlock} />}>
                <ViewerIsland drivesFrames={!externalLoop} engine={engine} paused={enginePaused}>
                  {children}
                </ViewerIsland>
              </Suspense>
            </IslandErrorBoundary>
          </ViewerDomOverlayContext.Provider>
        </ContextBridge>
      </ActivityBridge>,
    )
  })
  useLayoutEffect(() => {
    engineRef.current?.setRenderMode(renderMode)
  }, [renderMode])
  useLayoutEffect(() => {
    engineRef.current?.setMaxFps(maxFps)
  }, [maxFps])
  useLayoutEffect(() => {
    engineRef.current?.setMaxDpr(maxDpr)
  }, [maxDpr])
  useLayoutEffect(() => {
    engineRef.current?.setTelemetry(telemetry)
  }, [telemetry])

  // Errors and root-level suspension inside the island surface in the host's tree.
  if (block) throw block
  if (error) throw error

  return (
    <div
      ref={divRef}
      style={{
        position: 'relative',
        width: '100%',
        height: '100%',
        overflow: 'hidden',
        ...style,
      }}
    >
      <div ref={setContainer} style={{ width: '100%', height: '100%' }}>
        <canvas ref={setCanvas} style={{ display: 'block' }} />
      </div>
      <ViewerDomOverlays store={domOverlays} />
    </div>
  )
}
