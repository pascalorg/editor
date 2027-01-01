'use client'

import { useInteractive, useScene } from '@pascal-app/core'
import {
  addAfterEffect,
  flushGlobalEffects,
  type RootState,
  useFrame,
  useStore,
} from '@react-three/fiber'
import { createContext, type ReactNode, useContext, useLayoutEffect, useMemo } from 'react'
import type { EngineWakeSource, ViewerEngine } from '../../engine'
import { DocumentSupport } from '../../lib/document-support'
import { flushAfterViewerFrame } from '../../lib/frame-demand'
import useViewer from '../../store/use-viewer'
import { CompilerBridge } from './compiler-bridge'

export const DocumentSupportContext = createContext<DocumentSupport | undefined>(undefined)
export const ViewerEngineContext = createContext<ViewerEngine | null>(null)

/** The engine hosting this island, null outside a viewer canvas. */
export function useViewerEngine(): ViewerEngine | null {
  return useContext(ViewerEngineContext)
}

/** Store changes that wake a resting on-demand viewer. */
export const VIEWER_WAKE_SOURCES: readonly EngineWakeSource[] = [
  { reason: 'scene', subscribe: (listener) => useScene.subscribe(() => listener()) },
  { reason: 'viewer', subscribe: (listener) => useViewer.subscribe(() => listener()) },
  {
    reason: 'interactive',
    subscribe: (listener) =>
      useInteractive.subscribe(() => {
        if (!useScene.getState().hydrationToken) listener()
      }),
  },
  {
    reason: 'interactive-hydration',
    subscribe: (listener) =>
      useInteractive.subscribe(() => {
        if (useScene.getState().hydrationToken) listener()
      }),
  },
]

function noop() {}

/**
 * R3F skips its own render while any subscriber has a positive priority, so the
 * engine's render phase draws the frame's only image.
 */
function SuppressIslandRender() {
  useFrame(noop, 1)
  return null
}

/**
 * The react-three-fiber tree as a legacy island of the engine: the engine's
 * `update` phase advances every `useFrame` subscriber (all priorities), R3F's
 * global effects run around the whole frame as they did around its own loop,
 * `invalidate` wakes the engine, and the store's camera, controls and pixel
 * ratio are the engine's. Frames are delivered only while the island is
 * mounted and visible (a hidden `<Activity>` disconnects its effects) and not
 * `paused`. With `drivesFrames` off (an immersive session runs its own loop
 * through R3F) the engine handle is provided and after-frame work drains after
 * each of the session's frames.
 */
export function ViewerIsland({
  children,
  drivesFrames = true,
  engine,
  paused = false,
}: {
  children?: ReactNode
  drivesFrames?: boolean
  engine: ViewerEngine
  paused?: boolean
}) {
  const store = useStore()
  const support = useMemo(() => new DocumentSupport(), [])

  useLayoutEffect(() => {
    engine.setPaused(paused)
    return () => engine.setPaused(true)
  }, [engine, paused])

  const published = useViewer((state) => state.renderContext === 'viewer')
  useLayoutEffect(() => {
    engine.setImmutabilityMode(published ? 'full' : 'hybrid')
  }, [engine, published])

  useLayoutEffect(() => {
    if (drivesFrames) return
    // The session's `advance(…, true)` renders, then runs R3F's after-effects.
    return addAfterEffect(() => flushAfterViewerFrame())
  }, [drivesFrames])

  useLayoutEffect(() => {
    if (!drivesFrames) return
    const stops = [
      engine.onFrame('pre', (_, now) => flushGlobalEffects('before', now)),
      engine.onFrame('update', (_, now) => store.getState().advance(now, false)),
      engine.onFrame('post', (_, now) => flushGlobalEffects('after', now)),
    ]

    const previousInvalidate = store.getState().invalidate
    store.setState({ invalidate: () => engine.requestFrame('invalidate') })

    let watchedControls: unknown = null
    let detachControls = () => {}
    let dpr = store.getState().viewport.dpr
    const sync = (state: RootState) => {
      engine.setCamera(state.camera)
      // R3F follows the display's pixel ratio (and resizes the renderer) without waking anything.
      if (state.viewport.dpr !== dpr) {
        dpr = state.viewport.dpr
        engine.setPixelRatio(dpr)
      }
      if (state.controls === watchedControls) return
      detachControls()
      watchedControls = state.controls
      detachControls = engine.attachCameraControls(state.controls)
    }
    sync(store.getState())
    const unsubscribe = store.subscribe(sync)

    return () => {
      for (const stop of stops) stop()
      unsubscribe()
      detachControls()
      store.setState({ invalidate: previousInvalidate })
    }
  }, [drivesFrames, engine, store])

  return (
    <ViewerEngineContext.Provider value={engine}>
      {drivesFrames && <SuppressIslandRender />}
      <DocumentSupportContext.Provider value={support}>
        <CompilerBridge engine={engine} support={support} />
        <primitive object={engine.islandRoot}>{children}</primitive>
      </DocumentSupportContext.Provider>
    </ViewerEngineContext.Provider>
  )
}
