'use client'

import { isCaptureSessionOn } from '@pascal-app/core'
import { addAfterEffect, useThree } from '@react-three/fiber'
import { type RefObject, useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import type { WebGPURenderer } from 'three/webgpu'
import { OptimizationDebugView } from '../../lib/optimization-debug-view'
import {
  type OptimizationCounts,
  publishOptimizationCounts,
  readOptimizationView,
  subscribeOptimizationView,
} from '../../lib/perf-panel-store'
import { useViewerEngine } from './viewer-island'

export function OptimizationDebugOverlay({
  counts,
}: {
  counts: RefObject<OptimizationCounts | null>
}) {
  const { mode, freeze } = useSyncExternalStore(
    subscribeOptimizationView,
    readOptimizationView,
    readOptimizationView,
  )
  const engine = useViewerEngine()
  const get = useThree((s) => s.get)

  const frozen = useRef(freeze)
  useLayoutEffect(() => {
    if (frozen.current !== freeze) get().invalidate()
    frozen.current = freeze
  }, [freeze, get])

  useLayoutEffect(() => {
    if (mode === 'off') return
    const { gl, scene } = get()
    // Both viewer backends use WebGPURenderer (forceWebGL on WebGL2).
    const renderer = gl as unknown as WebGPURenderer
    if (!renderer.drawingPipeline) return
    const camera = () => get().camera
    const view = new OptimizationDebugView(renderer, scene, camera, engine?.compiler)
    const draw = () => {
      if (isCaptureSessionOn() || renderer.xr.isPresenting || renderer.getRenderTarget()) return
      const sample = view.render(camera(), mode, frozen.current)
      if (!sample) return
      if (!counts.current) publishOptimizationCounts(sample)
      counts.current = sample
    }
    // The engine advances every R3F useFrame *before* submitting beauty.
    const stop = engine ? engine.onFrame('post', draw) : addAfterEffect(draw)
    get().invalidate()
    return () => {
      stop()
      view.dispose()
      counts.current = null
      publishOptimizationCounts(null)
      get().invalidate()
    }
  }, [counts, engine, get, mode])

  return null
}
