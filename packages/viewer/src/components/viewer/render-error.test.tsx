import { afterEach, beforeEach, expect, test } from 'bun:test'
import { BuildingNode, useScene } from '@pascal-app/core'
import { useFrame } from '@react-three/fiber'
import { act, create } from '@react-three/test-renderer'
import { useLayoutEffect } from 'react'
import { createTestEngine } from './__tests__/test-engine'
import { composeRenderErrorHandlers, SceneErrorBoundary } from './render-error'
import { ViewerIsland } from './viewer-island'

function FailingRenderer(): null {
  throw new Error('Failed to fetch dynamically imported module: /plugin-renderer.js')
}

function FailingSystem() {
  useFrame(() => {
    throw new Error('plugin system failed in a frame')
  })
  return null
}

// React reports caught render errors to the page (console, reportError); keep
// them quiet so what the handlers see is what the tests observe.
const originalError = console.error
const originalListeners = {
  add: globalThis.addEventListener,
  remove: globalThis.removeEventListener,
}
const originalReport = globalThis.reportError
let previousScene = useScene.getState()
beforeEach(() => {
  previousScene = useScene.getState()
  console.error = () => {}
  globalThis.reportError = () => {}
})
afterEach(() => {
  useScene.setState(previousScene, true)
  console.error = originalError
  globalThis.reportError = originalReport
})

test('a render error in the viewer scene reaches both the immersive session and the host', async () => {
  const seen: string[] = []
  const renderer = await create(
    <SceneErrorBoundary
      handlers={[
        (cause) => seen.push(`immersive: ${String(cause)}`),
        (cause) => seen.push(`host: ${String(cause)}`),
      ]}
    >
      <FailingRenderer />
    </SceneErrorBoundary>,
  )
  await renderer.unmount()
  expect(seen).toEqual([
    'immersive: Error: Failed to fetch dynamically imported module: /plugin-renderer.js',
    'host: Error: Failed to fetch dynamically imported module: /plugin-renderer.js',
  ])
})

/** A scene child that throws while `broken()`, counting its mounts. */
function sceneChild(broken: () => boolean) {
  const seen = { attempts: 0, reports: 0 }
  function Child() {
    useLayoutEffect(() => {
      seen.attempts++
      if (broken()) throw new Error('Missing element: item_old_parent')
    }, [])
    return <group name="scene" />
  }
  const element = (
    <SceneErrorBoundary handlers={[() => seen.reports++]}>
      <Child />
    </SceneErrorBoundary>
  )
  return { seen, element }
}
const nextRevision = () =>
  act(async () => {
    const building = BuildingNode.parse({ children: [] })
    useScene.setState({ nodes: { [building.id]: building }, rootNodeIds: [building.id] })
  })

test('a scene that throws once over a healthy graph comes back without an edit', async () => {
  let throws = 1
  const { seen, element } = sceneChild(() => throws-- > 0)
  const renderer = await create(element)
  expect(renderer.scene.children).toHaveLength(1)
  expect(seen).toEqual({ attempts: 2, reports: 1 })
  await renderer.unmount()
})

test('a scene that keeps throwing stays down until the graph changes, then comes back', async () => {
  let broken = true
  const { seen, element } = sceneChild(() => broken)
  const renderer = await create(element)
  expect(renderer.scene.children).toHaveLength(0)
  expect(seen).toEqual({ attempts: 2, reports: 1 })
  // The same revision again: no further attempt.
  await renderer.update(element)
  await act(async () => useScene.setState({}))
  expect(seen).toEqual({ attempts: 2, reports: 1 })
  // Another revision, as broken: bounded the same way.
  await nextRevision()
  expect(renderer.scene.children).toHaveLength(0)
  expect(seen).toEqual({ attempts: 4, reports: 2 })

  broken = false
  await nextRevision()
  expect(renderer.scene.children).toHaveLength(1)
  expect(seen).toEqual({ attempts: 5, reports: 2 })
  await renderer.unmount()
})

test('a revision does not render a healthy scene again', async () => {
  let renders = 0
  const Child = () => {
    renders++
    return null
  }
  const renderer = await create(
    <SceneErrorBoundary handlers={[]}>
      <Child />
    </SceneErrorBoundary>,
  )
  await nextRevision()
  expect(renders).toBe(1)
  await renderer.unmount()
})

test('a handler that throws does not stop the others', () => {
  const seen: string[] = []
  const onError = composeRenderErrorHandlers(
    () => {
      throw new Error('session handler broke')
    },
    (cause) => seen.push(String(cause)),
  )
  onError?.(new Error('render failed'))
  expect(seen).toEqual(['Error: render failed'])
  expect(composeRenderErrorHandlers(undefined, undefined)).toBeUndefined()
})

test('a system that throws in a frame reaches onFrameError, once, and frames keep coming', async () => {
  // The engine advances the island from requestAnimationFrame; drive it by hand.
  const frames: FrameRequestCallback[] = []
  const saved = {
    window: (globalThis as { window?: unknown }).window,
    document: (globalThis as { document?: unknown }).document,
    raf: globalThis.requestAnimationFrame,
    caf: globalThis.cancelAnimationFrame,
    addEventListener: globalThis.addEventListener,
    removeEventListener: globalThis.removeEventListener,
  }
  const listeners = { addEventListener: () => {}, removeEventListener: () => {} }
  Object.assign(globalThis, {
    window: Object.assign(globalThis, listeners),
    document: { ...listeners, visibilityState: 'visible' },
    requestAnimationFrame: (callback: FrameRequestCallback) => frames.push(callback),
    cancelAnimationFrame: () => {},
  })
  const seen: unknown[] = []
  try {
    const { engine } = await createTestEngine({
      maxFps: 1000,
      bridgeGlobalDemand: false,
      onFrameError: (cause) => seen.push(cause),
    })
    const renderer = await create(
      <ViewerIsland engine={engine}>
        <FailingSystem />
      </ViewerIsland>,
    )
    let time = 0
    for (let i = 0; i < 4; i++) {
      time += 10
      frames.shift()?.(time)
    }
    expect(seen).toHaveLength(1)
    expect(String(seen[0])).toBe('Error: plugin system failed in a frame')
    // The loop keeps scheduling frames after the failure.
    expect(frames.length).toBeGreaterThan(0)
    await renderer.unmount()
    await engine.dispose()
  } finally {
    // Bun has no window or document: put back their absence, not an undefined value, which a later
    // file's `'window' in globalThis` would take for a window.
    for (const key of ['window', 'document'] as const) {
      if (saved[key] === undefined) Reflect.deleteProperty(globalThis, key)
      else Object.assign(globalThis, { [key]: saved[key] })
    }
    Object.assign(globalThis, {
      requestAnimationFrame: saved.raf,
      cancelAnimationFrame: saved.caf,
      addEventListener: saved.addEventListener,
      removeEventListener: saved.removeEventListener,
    })
  }
})

test('the global listeners the frame test stubs are restored afterwards', () => {
  expect(globalThis.addEventListener).toBe(originalListeners.add)
  expect(globalThis.removeEventListener).toBe(originalListeners.remove)
})
