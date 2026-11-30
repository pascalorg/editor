import { useThree } from '@react-three/fiber'
import { useLayoutEffect, useRef } from 'react'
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
}

export type FrameClock = {
  sample: (wallTimeMs: number, intervalMs: number) => number | null
  step: (seconds: number) => number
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

const FrameLimiter: React.FC<FrameLimiterProps> = ({
  fps = 50,
  paused = false,
  onFrameError,
  telemetry,
}) => {
  const { advance: advanceFrame, set, get, frameloop: initFrameloop } = useThree()
  const onFrameErrorRef = useRef(onFrameError)
  onFrameErrorRef.current = onFrameError
  // A ref, so that telemetry ending (its last window) does not restart the loop below.
  const telemetryRef = useRef(telemetry)
  telemetryRef.current = telemetry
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
    function tick(t: DOMHighResTimeStamp) {
      raf = requestAnimationFrame(tick)
      syncSize()
      const frameTime = clock.sample(t, interval)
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
    function onVisibilityChange() {
      if (document.visibilityState === 'visible') kick()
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
      window.addEventListener('focus', kick)
      window.addEventListener('pageshow', kick)
    }
    // Restore initial setting
    return () => {
      if (raf) {
        cancelAnimationFrame(raf)
      }
      if (timer) {
        clearInterval(timer)
      }
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.removeEventListener('focus', kick)
      window.removeEventListener('pageshow', kick)
      set({ frameloop: initFrameloop })
    }
  }, [
    advanceFrame,
    dpr,
    fps,
    get,
    initFrameloop,
    paused,
    renderPaused,
    renderer,
    set,
    size.height,
    size.width,
  ])

  return null
}

export default FrameLimiter
