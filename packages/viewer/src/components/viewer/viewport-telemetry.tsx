import { useLiveNodeOverrides, useLiveTransforms, useScene } from '@pascal-app/core'
import { useThree } from '@react-three/fiber'
import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { type DeviceSignals, SOFTWARE_MAX_FPS } from '../../lib/device-tier'
import {
  coresBucket,
  drawingBufferBucket,
  gpuFamilyOf,
  memoryBucket,
  notifyViewportActivity,
  type ViewportBuildBaseline,
  ViewportTelemetryCollector,
} from '../../lib/viewport-telemetry'
import useViewer from '../../store/use-viewer'
import type { ViewportTelemetryHandler } from '../../telemetry'

type RendererLike = {
  domElement: { width: number; height: number }
  info: { autoReset: boolean; render: { drawCalls: number; triangles: number } }
}

/** A collector and the renderer it reads its draw counters from, once the canvas has one. */
export type ViewportTelemetry = {
  collector: ViewportTelemetryCollector
  renderer: RendererLike | null
  /** Detaches every listener that feeds the collector; set while they are attached. */
  release: (() => void) | null
}

// Device signals are read once, where the renderer is created; the canvas side
// picks them up by renderer when a host asks for telemetry.
const rendererDevices = new WeakMap<object, DeviceSignals>()

export function rememberRendererDevice(renderer: object, signals: DeviceSignals): void {
  rendererDevices.set(renderer, signals)
}

export const sceneNodeCount = () => Object.keys(useScene.getState().nodes).length

/** How the scene's pending builds are read; see `ViewportTelemetryOptions`. */
export type ViewportBuildProbe = {
  baseline: () => ViewportBuildBaseline
  pendingSince: (baseline: ViewportBuildBaseline) => boolean
  frameStart: () => void
}

// A drag writes its preview to these stores on each tick (never to the scene): that is
// motion. One subscription however many viewers collect; the pulse goes to the one that
// receives the editor's notes.
let livePreviewUsers = 0
let stopLivePreviews: (() => void) | null = null

function retainLivePreviewPulse(): () => void {
  if (livePreviewUsers++ === 0) {
    const stops = [
      useLiveTransforms.subscribe(notifyViewportActivity),
      useLiveNodeOverrides.subscribe(notifyViewportActivity),
    ]
    stopLivePreviews = () => {
      for (const stop of stops) stop()
    }
  }
  return () => {
    if (--livePreviewUsers > 0) return
    stopLivePreviews?.()
    stopLivePreviews = null
  }
}

/**
 * The viewer's telemetry for a host that passed `onTelemetry`, null otherwise
 * and once the mount has emitted its last window. Owns everything outside the
 * canvas: page visibility, live previews and long tasks.
 */
export function useViewportTelemetry(
  onTelemetry: ViewportTelemetryHandler | undefined,
  builds: ViewportBuildProbe,
): ViewportTelemetry | null {
  const enabled = onTelemetry !== undefined
  const handlerRef = useRef(onTelemetry)
  handlerRef.current = onTelemetry
  const [done, setDone] = useState<ViewportTelemetry | null>(null)

  const telemetry = useMemo<ViewportTelemetry | null>(() => {
    if (!enabled) return null
    const state: ViewportTelemetry = {
      renderer: null,
      release: null,
      collector: new ViewportTelemetryCollector({
        emit: (event) => handlerRef.current?.(event),
        now: () => performance.now(),
        sample: () => {
          const canvas = state.renderer?.domElement
          return {
            nodeCount: sceneNodeCount(),
            quality: useViewer.getState().renderQuality,
            drawingBuffer: canvas ? [canvas.width, canvas.height] : null,
          }
        },
        // The overlay disables autoReset and owns these counters while it is mounted.
        renderCounters: () => {
          const info = state.renderer?.info
          if (!info || info.autoReset === false) return null
          return info.render
        },
        buildBaseline: builds.baseline,
        buildsPendingSince: builds.pendingSince,
        buildsFrameStart: builds.frameStart,
        // Nothing more will be emitted: stop feeding it, and let the frame loop drop it.
        onDone: () => {
          state.release?.()
          setDone(state)
        },
      }),
    }
    return state
  }, [enabled, builds])

  // A layout effect, so the unmount flush runs before the canvas below lets go of its renderer.
  useLayoutEffect(() => {
    if (!telemetry) return
    const collector = telemetry.collector
    collector.start(document.visibilityState === 'visible')
    const onVisibilityChange = () => collector.setVisible(document.visibilityState === 'visible')
    const onPageHide = () => collector.pageHide()
    document.addEventListener('visibilitychange', onVisibilityChange)
    window.addEventListener('pagehide', onPageHide)
    const stopLivePreviews = retainLivePreviewPulse()
    let longTasks: PerformanceObserver | null = null
    try {
      if (PerformanceObserver.supportedEntryTypes?.includes('longtask')) {
        longTasks = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) collector.longTask(entry.duration)
        })
        longTasks.observe({ type: 'longtask' })
        collector.longTasksAvailable()
      }
    } catch {}
    const release = () => {
      if (telemetry.release !== release) return
      telemetry.release = null
      longTasks?.disconnect()
      stopLivePreviews()
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.removeEventListener('pagehide', onPageHide)
    }
    telemetry.release = release
    return () => {
      collector.stop()
      release()
    }
  }, [telemetry])

  return telemetry === done ? null : telemetry
}

/** Inside the canvas: hands the renderer to the telemetry and reports its context once. */
export function ViewportTelemetryRenderer({
  telemetry,
  maxFps,
}: {
  telemetry: ViewportTelemetry
  maxFps: number
}) {
  const gl = useThree((state) => state.gl)
  const getThree = useThree((state) => state.get)
  const maxFpsRef = useRef(maxFps)
  maxFpsRef.current = maxFps

  // Attach before the frame loop's first frame.
  useLayoutEffect(() => {
    telemetry.renderer = gl as unknown as RendererLike
    const signals = rendererDevices.get(gl)
    if (signals) {
      const { size, viewport } = getThree()
      const viewer = useViewer.getState()
      telemetry.collector.rendererReady(gl, {
        backend: signals.backend,
        device_tier: viewer.detectedRenderQuality ?? viewer.renderQuality,
        software_renderer: viewer.softwareRenderer,
        gpu_family: gpuFamilyOf(signals),
        cores: coresBucket(signals.cores),
        memory_gb: memoryBucket(signals.memoryGb),
        quality: viewer.renderQuality,
        frame_cap: viewer.softwareRenderer
          ? Math.min(maxFpsRef.current, SOFTWARE_MAX_FPS)
          : maxFpsRef.current,
        // The size the frame loop gives the canvas on its first tick.
        drawing_buffer: drawingBufferBucket(size.width * viewport.dpr, size.height * viewport.dpr),
      })
    }
    return () => {
      if (telemetry.renderer === (gl as unknown as RendererLike)) telemetry.renderer = null
    }
  }, [getThree, gl, telemetry])

  return null
}
