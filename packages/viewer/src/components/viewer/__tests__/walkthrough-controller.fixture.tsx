import { afterEach, beforeEach, expect, mock, spyOn } from 'bun:test'
import { nodeRegistry, sceneRegistry, useInteractive, useScene } from '@pascal-app/core'
import { act, create } from '@react-three/test-renderer'
import type { ReactElement } from 'react'
import { PerspectiveCamera } from 'three'
import {
  flushAfterViewerFrame,
  LiveWalkthroughController,
  type LiveWalkthroughControllerProps,
  useFirstPersonHud,
  useViewer,
  walkerStatus,
} from '../../../index'

export let documentEvents: EventTarget & {
  activeElement: unknown
  pointerLockElement: unknown
  exitPointerLock: () => void
}
export let canvas: HTMLCanvasElement
export let pointerLockRequests = 0
export let renderer: Awaited<ReturnType<typeof create>> | undefined

const cleanups: (() => unknown)[] = []

/** Runs `cleanup` when the test ends, once the controller has unmounted. */
export function afterUnmount(cleanup: () => unknown) {
  cleanups.push(cleanup)
}

/** Runs the real controller with deterministic frames and pointer/key events, without a browser. */
export function installWalkthroughHarness() {
  const originalGlobals = new Map(
    ['document', 'window', 'HTMLElement', 'requestAnimationFrame', 'cancelAnimationFrame'].map(
      (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)],
    ),
  )
  let restoreRegistry = () => {}

  beforeEach(() => {
    // Colliders build for a share of real time each frame: a busy machine would need more frames.
    const now = performance.now()
    spyOn(performance, 'now').mockReturnValue(now)
    restoreRegistry = nodeRegistry._snapshot()
    documentEvents = Object.assign(new EventTarget(), {
      activeElement: null,
      body: { style: {} },
      querySelector: () => null,
      pointerLockElement: null,
      exitPointerLock: () => {
        documentEvents.pointerLockElement = null
        documentEvents.dispatchEvent(new Event('pointerlockchange'))
      },
    })
    const requestAnimationFrame = () => 0
    const cancelAnimationFrame = () => {}
    Object.assign(globalThis, {
      document: documentEvents,
      window: Object.assign(new EventTarget(), {
        requestAnimationFrame,
        cancelAnimationFrame,
        location: { search: '?merge=0&occlusion=0' },
      }),
      HTMLElement: class extends EventTarget {
        static [Symbol.hasInstance](element: unknown) {
          return element === canvas
        }
      },
      requestAnimationFrame,
      cancelAnimationFrame,
    })
    pointerLockRequests = 0
    useViewer.getState().setWalkthroughMode(false)
    useViewer.getState().setWalkthroughInputMode('desktop')
    useFirstPersonHud.getState().reset()
  })

  afterEach(async () => {
    await unmount()
    for (const cleanup of cleanups.splice(0)) await cleanup()
    mock.restore()
    sceneRegistry.clear()
    useScene.setState({ nodes: {}, rootNodeIds: [], dirtyNodes: new Set() })
    useInteractive.setState(useInteractive.getInitialState(), true)
    useViewer.getState().setWalkthroughMode(false)
    restoreRegistry()
    for (const [key, descriptor] of originalGlobals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  })
}

function configureCanvas(element: HTMLCanvasElement) {
  const events = new EventTarget()
  Object.assign(element, {
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
    dispatchEvent: events.dispatchEvent.bind(events),
    contains: (target: unknown) => target === element,
    hasAttribute: () => true,
    focus: () => {},
    requestPointerLock: () => {
      pointerLockRequests += 1
    },
  })
}

export async function render(content: ReactElement, camera = new PerspectiveCamera(47)) {
  renderer = await create(content, {
    camera,
    beforeReturn: (element) => {
      canvas = element as HTMLCanvasElement
      configureCanvas(canvas)
    },
  })
  return camera
}

export async function unmount() {
  await renderer?.unmount()
  renderer = undefined
}

export function mount(props: LiveWalkthroughControllerProps = {}) {
  return render(<LiveWalkthroughController {...props} />)
}

export async function enterDrone() {
  await act(async () => {
    useViewer.getState().setWalkthroughMovement('drone')
    useViewer.getState().setWalkthroughMode(true)
  })
}

export function key(code: string, type = 'keydown') {
  documentEvents.dispatchEvent(Object.assign(new Event(type, { cancelable: true }), { code }))
}

export function lock() {
  documentEvents.pointerLockElement = canvas
  documentEvents.dispatchEvent(new Event('pointerlockchange'))
}

// R3F's test renderer batches by subscriber; advance one frame at a time to preserve input → physics → camera order.
// Each one is drawn, as the host's loop does: an edit reaches the walk two drawn frames after its builds.
export async function frames(count: number, delta = 1 / 60) {
  for (let frame = 0; frame < count; frame += 1) {
    renderer!.scene.instance.updateMatrixWorld(true)
    await renderer!.advanceFrames(1, delta)
    flushAfterViewerFrame()
  }
}

/** Frames whose React updates are committed before it returns. */
export function settle(count: number) {
  return act(async () => {
    await frames(count)
  })
}

// The isolated renderer has no viewer frame loop. Finish its draws as the
// host does. The old world cannot target a door added after entering walk.
export async function settleDoorEdit() {
  await frames(1)
  expect(walkerStatus.paused).toBe(true)
  expect(useFirstPersonHud.getState().interact).toBeNull()
  await act(async () => {
    flushAfterViewerFrame()
    await frames(1)
    flushAfterViewerFrame()
  })
  await frames(1)
  expect(walkerStatus.paused).toBe(false)
}
