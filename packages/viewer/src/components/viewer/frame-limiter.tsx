import { useInteractive, useScene } from '@pascal-app/core'
import { useStore, useThree } from '@react-three/fiber'
import { useLayoutEffect, useRef } from 'react'
import { DefaultLoadingManager } from 'three'
import {
  areViewerFramesHeld,
  createFrameDemand,
  noteFrameMode,
  noteFrameRest,
  noteFrameWake,
  subscribeViewerFrameRequests,
  watchCameraControls,
} from '../../lib/frame-demand'
import { timeSpan } from '../../lib/perf-tracks'
import {
  registerViewportTelemetryCollector,
  type ViewportTelemetryCollector,
} from '../../lib/viewport-telemetry'
import useViewer from '../../store/use-viewer'

type FrameLimiterProps = {
  fps?: number
  paused?: boolean
  onFrameError?: (cause: unknown) => void
  /** Field telemetry, when the host asked for it: told about each frame the loop delivers. */
  telemetry?: ViewportTelemetryCollector
  /**
   * Draw only when something asks for a frame (see `lib/frame-demand.ts`) and
   * rest otherwise. Off, the loop draws every frame.
   */
  onDemand?: boolean
  /** Scene builds still to run: an on-demand loop keeps drawing while the count moves. */
  pendingWork?: () => number
}

export type FrameClock = {
  sample: (wallTimeMs: number, intervalMs: number) => number | null
  step: (seconds: number) => number
  /** The loop wakes from rest at `wallTimeMs`: one interval passes, not the whole rest. */
  resume: (wallTimeMs: number, intervalMs: number) => number
}

/**
 * Keeps R3F's manual clock monotonic while each limiter effect owns a fresh
 * wall-time baseline. The first rAF sample establishes that baseline instead
 * of treating the browser's process uptime as elapsed frame time.
 */
export function createFrameClock(initialTime = 0): FrameClock {
  let frameTime = initialTime
  let previousWallTime: number | null = null

  return {
    sample(wallTimeMs, intervalMs) {
      if (previousWallTime === null) {
        previousWallTime = wallTimeMs
        return null
      }

      const elapsedMs = wallTimeMs - previousWallTime
      if (elapsedMs < intervalMs) return null

      const remainderMs = elapsedMs % intervalMs
      frameTime += (elapsedMs - remainderMs) / 1000
      previousWallTime = wallTimeMs - remainderMs
      return frameTime
    },
    step(seconds) {
      frameTime += seconds
      return frameTime
    },
    resume(wallTimeMs, intervalMs) {
      previousWallTime = wallTimeMs
      frameTime += intervalMs / 1000
      return frameTime
    },
  }
}

// `?disable=draw` (see post-processing.tsx): the page renders no real frames,
// and Chromium's no-damage scheduler then throttles requestAnimationFrame to
// 1Hz on Linux (measured in the headless bake worker — every useFrame system
// ticked once per second and a heavy scene took 300+ seconds to settle). A
// plain timer is never throttled on a visible page, so drive the loop with
// setInterval instead of rAF when nothing is drawn.
const DRAW_DISABLED =
  typeof window !== 'undefined' &&
  new Set(
    (new URLSearchParams(window.location.search).get('disable') ?? '')
      .split(',')
      .map((s) => s.trim()),
  ).has('draw')

// While resting, how often the pending scene builds are looked at: a dirty mark set
// outside a store write (an asset settling) wakes the loop within this.
const REST_POLL_MS = 250

/**
 * Wires every source of change to `wake`: explicit requests, R3F's `invalidate`
 * (camera controls, systems still easing), the scene, viewer and interaction
 * stores, input on the canvas, keys, finished asset loads, and pending builds.
 */
function watchFrameDemand(
  wake: (reason: string) => void,
  store: ReturnType<typeof useStore>,
  container: HTMLElement | undefined,
  pendingWork: () => number,
): () => void {
  const stops: Array<() => void> = []
  stops.push(subscribeViewerFrameRequests(wake))

  const previousInvalidate = store.getState().invalidate
  store.setState({ invalidate: () => wake('invalidate') })
  stops.push(() => store.setState({ invalidate: previousInvalidate }))

  // The default controls (camera-controls via drei) also move when code drives them.
  let watchedControls: unknown = null
  let stopControls: (() => void) | null = null
  const watchControls = (controls: unknown) => {
    if (controls === watchedControls) return
    stopControls?.()
    watchedControls = controls
    stopControls = watchCameraControls(controls, wake)
  }
  watchControls(store.getState().controls)
  stops.push(store.subscribe((state) => watchControls(state.controls)))
  stops.push(() => stopControls?.())

  stops.push(useScene.subscribe(() => wake('scene')))
  stops.push(useViewer.subscribe(() => wake('viewer')))
  stops.push(useInteractive.subscribe(() => wake('interactive')))

  const onPointer = () => wake('pointer')
  const onKey = () => wake('key')
  const pointerTypes = ['pointerdown', 'pointermove', 'pointerup', 'wheel'] as const
  if (container) {
    for (const type of pointerTypes) container.addEventListener(type, onPointer, { passive: true })
  }
  window.addEventListener('keydown', onKey)
  window.addEventListener('keyup', onKey)
  stops.push(() => {
    if (container) for (const type of pointerTypes) container.removeEventListener(type, onPointer)
    window.removeEventListener('keydown', onKey)
    window.removeEventListener('keyup', onKey)
  })

  // Textures and models load through the default manager unless a loader is given its own.
  const manager = DefaultLoadingManager
  const previousOnLoad = manager.onLoad
  const previousOnProgress = manager.onProgress
  manager.onLoad = () => {
    previousOnLoad?.()
    wake('asset')
  }
  manager.onProgress = (url, loaded, total) => {
    previousOnProgress?.(url, loaded, total)
    wake('asset')
  }
  stops.push(() => {
    manager.onLoad = previousOnLoad
    manager.onProgress = previousOnProgress
  })

  let lastWork = pendingWork()
  const poll = setInterval(() => {
    const work = pendingWork()
    if (work === lastWork) return
    lastWork = work
    wake('builds')
  }, REST_POLL_MS)
  stops.push(() => clearInterval(poll))

  return () => {
    for (const stop of stops) stop()
  }
}

const FrameLimiter: React.FC<FrameLimiterProps> = ({
  fps = 50,
  paused = false,
  onFrameError,
  telemetry,
  onDemand = false,
  pendingWork,
}) => {
  const { advance: advanceFrame, set, get, frameloop: initFrameloop } = useThree()
  const store = useStore()
  const onFrameErrorRef = useRef(onFrameError)
  onFrameErrorRef.current = onFrameError
  // A ref, so that telemetry ending (its last window) does not restart the loop below.
  const telemetryRef = useRef(telemetry)
  telemetryRef.current = telemetry
  const pendingWorkRef = useRef(pendingWork)
  pendingWorkRef.current = pendingWork
  const container = useThree((state) => state.events.connected as HTMLElement | undefined)
  const nextFrameTimeRef = useRef(0)
  const renderer = useThree((state) => state.gl)
  const size = useThree((state) => state.size)
  const dpr = useThree((state) => state.viewport.dpr)
  // Fully covered canvas (e.g. studio gallery) → stop advancing frames
  const renderPaused = useViewer((s) => s.renderPaused)

  // Apart from the loop below, which restarts on a resize: the loop pausing ends the inputs
  // telemetry is timing, a restart must not.
  useLayoutEffect(() => {
    if (!telemetry || renderPaused || paused || DRAW_DISABLED) return
    telemetry.setDelivering(true)
    const unregister = registerViewportTelemetryCollector(telemetry)
    return () => {
      telemetry.setDelivering(false)
      unregister()
    }
  }, [paused, renderPaused, telemetry])

  useLayoutEffect(() => {
    telemetry?.setFrameCap(Number.isFinite(fps) && fps > 0 ? fps : 50)
  }, [fps, telemetry])

  useLayoutEffect(() => {
    if (renderPaused || paused) return
    const clock = createFrameClock(nextFrameTimeRef.current)
    let raf: number | null = null
    let timer: ReturnType<typeof setInterval> | null = null
    let sizeSynced = false
    // A system that throws inside useFrame runs outside React's error
    // boundaries: report the first failure to the host and keep the loop alive.
    let frameErrorReported = false
    function advance(frameTime: number) {
      try {
        advanceFrame(frameTime)
      } catch (error) {
        if (frameErrorReported) return
        frameErrorReported = true
        if (onFrameErrorRef.current) onFrameErrorRef.current(error)
        else console.error('[viewer] a frame callback threw', error)
      }
    }
    const effectiveFps = Number.isFinite(fps) && fps > 0 ? fps : 50
    const interval = 1000 / effectiveFps
    telemetryRef.current?.breakFrameRun()
    function syncSize() {
      if (sizeSynced) return
      renderer.setPixelRatio(dpr)
      renderer.setSize(size.width, size.height, false)
      sizeSynced = true
    }
    const demand = onDemand && !DRAW_DISABLED ? createFrameDemand() : null
    // Resting: no rAF is scheduled and nothing is drawn until a request wakes the loop.
    let resting = false
    function tick(t: DOMHighResTimeStamp) {
      raf = null
      if (
        demand &&
        !demand.wanted(performance.now(), pendingWorkRef.current?.() ?? 0, areViewerFramesHeld())
      ) {
        resting = true
        noteFrameRest(true)
        return
      }
      raf = requestAnimationFrame(tick)
      syncSize()
      const frameTime = resting ? clock.resume(t, interval) : clock.sample(t, interval)
      resting = false
      if (frameTime === null) return
      nextFrameTimeRef.current = frameTime
      const telemetry = telemetryRef.current
      if (!telemetry) {
        timeSpan('frame-cpu', () => advance(frameTime))
        return
      }
      telemetry.frameStart()
      timeSpan('frame-cpu', () => advance(frameTime))
      telemetry.frameEnd(t, get().camera)
    }
    function kick() {
      syncSize()
      const frameTime = clock.step(1 / 1000)
      nextFrameTimeRef.current = frameTime
      timeSpan('frame-cpu', () => advance(frameTime))
    }
    function wake(reason: string) {
      if (!demand) return
      demand.request(performance.now())
      if (raf !== null) return
      noteFrameWake(reason)
      noteFrameRest(false)
      // The rest is not a frame interval: the next frame starts a new run for telemetry.
      telemetryRef.current?.breakFrameRun()
      raf = requestAnimationFrame(tick)
    }
    function onVisibilityChange() {
      if (document.visibilityState !== 'visible') return
      if (demand) wake('visible')
      else kick()
    }
    // Set frameloop to never, it will shut down the default render loop
    set({ frameloop: 'never' })
    if (DRAW_DISABLED) {
      timer = setInterval(() => {
        const frameTime = clock.step(interval / 1000)
        nextFrameTimeRef.current = frameTime
        timeSpan('frame-cpu', () => advance(frameTime))
      }, interval)
    } else {
      // Kick off custom render loop
      raf = requestAnimationFrame(tick)
      // rAF can stall while a tab is hidden, unfocused, or occluded. With the
      // default loop disabled, force one current frame as soon as it resumes.
      document.addEventListener('visibilitychange', onVisibilityChange)
      window.addEventListener('focus', onResume)
      window.addEventListener('pageshow', onResume)
    }
    function onResume() {
      if (demand) wake('visible')
      else kick()
    }
    const stopDemand = demand
      ? watchFrameDemand(wake, store, container, () => pendingWorkRef.current?.() ?? 0)
      : null
    noteFrameMode(demand ? 'on-demand' : 'continuous')
    if (demand) wake('start')
    // Restore initial setting
    return () => {
      if (raf) {
        cancelAnimationFrame(raf)
      }
      if (timer) {
        clearInterval(timer)
      }
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.removeEventListener('focus', onResume)
      window.removeEventListener('pageshow', onResume)
      stopDemand?.()
      noteFrameRest(false)
      noteFrameMode(null)
      set({ frameloop: initFrameloop })
    }
  }, [
    advanceFrame,
    container,
    dpr,
    fps,
    get,
    initFrameloop,
    onDemand,
    paused,
    renderPaused,
    renderer,
    set,
    size.height,
    store,
    size.width,
  ])

  return null
}

export default FrameLimiter
