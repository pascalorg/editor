import { afterEach, beforeEach, expect, test } from 'bun:test'
import { type AnyNode, type AnyNodeId, sceneRegistry, useScene, WallNode } from '@pascal-app/core'
import { getRootState, useThree } from '@react-three/fiber'
import { act, create } from '@react-three/test-renderer'
import { Box3, Vector3 } from 'three'
import { daylightRooms } from '../../lib/daylight/rooms'
import useViewer from '../../store/use-viewer'
import { PerfMonitor } from './perf-monitor'
import { useDaylightRooms } from './use-daylight-rooms'
import { areDaylightProbesPaused, areDaylightProbesPending } from './use-room-probes'

const globals = globalThis as {
  document?: EventTarget & { visibilityState?: string }
  window?: EventTarget
  cancelAnimationFrame?: (id: number) => void
  IS_REACT_ACT_ENVIRONMENT?: boolean
}
const prevAct = globals.IS_REACT_ACT_ENVIRONMENT
const prevCancel = globals.cancelAnimationFrame
const hadWindow = 'window' in globals
const hadDocument = 'document' in globals
const prevWindow = globals.window
const prevDocument = globals.document

let previousScene = useScene.getState()
let previousViewer = useViewer.getState()

function configureFakeWebGpuGl(gl: Record<string, unknown>, domElement: EventTarget) {
  const props: Record<string, unknown> = {
    domElement,
    initialized: true,
    hasInitialized: () => true,
    coordinateSystem: 2000,
    toneMappingExposure: 1,
    contextNode: { value: {} },
    backend: {
      isWebGPUBackend: true,
      device: {
        limits: { maxTextureArrayLayers: 256, maxTextureDimension2D: 2048 },
        queue: { onSubmittedWorkDone: () => Promise.resolve() },
      },
    },
    render: () => {},
  }
  for (const [key, value] of Object.entries(props)) {
    Object.defineProperty(gl, key, { value, configurable: true, writable: true })
  }
}

function Harness({ domElement }: { domElement: EventTarget }) {
  const gl = useThree((s) => s.gl) as unknown as Record<string, unknown>
  if (!(gl.hasInitialized as (() => boolean) | undefined)?.()) {
    configureFakeWebGpuGl(gl, domElement)
  }
  return <InnerHarness />
}

function InnerHarness() {
  useDaylightRooms()
  return <PerfMonitor />
}

beforeEach(() => {
  previousScene = useScene.getState()
  previousViewer = useViewer.getState()
  globals.IS_REACT_ACT_ENVIRONMENT = true
  globals.cancelAnimationFrame ??= () => {}
  if (!hadWindow) globals.window = new EventTarget()
  if (!hadDocument) {
    globals.document = Object.assign(new EventTarget(), { visibilityState: 'visible' })
  }
})

afterEach(() => {
  daylightRooms.rooms = []
  daylightRooms.resetGI()
  sceneRegistry.clear()
  useScene.setState(previousScene, true)
  useViewer.setState(previousViewer, true)
  if (prevAct === undefined) delete globals.IS_REACT_ACT_ENVIRONMENT
  else globals.IS_REACT_ACT_ENVIRONMENT = prevAct
  if (prevCancel === undefined) delete globals.cancelAnimationFrame
  else globals.cancelAnimationFrame = prevCancel
  if (!hadWindow) delete globals.window
  else globals.window = prevWindow
  if (!hadDocument) delete globals.document
  else globals.document = prevDocument
})

test('daylight probe paused state ignores orphan/tree dirt, respects indoor dirt/pointerlockchange, and resets on unmount', async () => {
  const domEvents = new EventTarget()
  const renderer = await create(<Harness domElement={domEvents} />)
  try {
    const state = getRootState(renderer.scene.instance)!

    // Drive producer frame + allow the microtask/timer room build to commit cleanly.
    await renderer.advanceFrames(2, 1 / 60)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40))
    })
    await renderer.advanceFrames(2, 1 / 60)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40))
    })

    // Seed an orphan dirty ID + exterior tree dirty ID while simulating active GI room pending work.
    const orphanId = 'missing_orphan_node' as AnyNodeId
    const treeId = 'tree_exterior_1' as AnyNodeId
    useScene.setState({
      nodes: {
        [treeId]: { id: treeId, type: 'tree', parentId: null },
      } as unknown as Record<AnyNodeId, AnyNode>,
      dirtyNodes: new Set([orphanId, treeId]),
    })

    const origHasPending = daylightRooms.gi.hasPendingWork.bind(daylightRooms.gi)
    const origTick = daylightRooms.gi.tick.bind(daylightRooms.gi)
    daylightRooms.gi.hasPendingWork = () => true
    daylightRooms.gi.tick = () => false
    daylightRooms.rooms = [
      {
        zone: { id: 'zone_test' },
        bounds: new Box3(new Vector3(-5, 0, -5), new Vector3(5, 3, 5)),
        centroid: new Vector3(0, 1, 0),
        enclosed: true,
        portals: [],
      } as never,
    ]
    try {
      state.clock.elapsedTime += 0.6
      await renderer.advanceFrames(2, 0.6)
      expect(areDaylightProbesPending()).toBe(true)
      expect(areDaylightProbesPaused()).toBe(false)

      // Held pointer pauses pending probes; pointerlockchange clears the stale pointer and resumes.
      domEvents.dispatchEvent(Object.assign(new Event('pointerdown'), { pointerId: 7 }))
      state.clock.elapsedTime += 0.6
      await renderer.advanceFrames(1, 0.6)
      expect(areDaylightProbesPaused()).toBe(true)

      globals.document!.dispatchEvent(new Event('pointerlockchange'))
      state.clock.elapsedTime += 0.6
      await renderer.advanceFrames(1, 0.6)
      expect(areDaylightProbesPaused()).toBe(false)

      // Actual indoor node dirt genuinely pauses probes.
      const wallId = 'wall_indoor_1' as AnyNodeId
      useScene.setState({
        nodes: {
          [treeId]: { id: treeId, type: 'tree', parentId: null },
          [wallId]: WallNode.parse({ id: wallId, start: [0, 0], end: [4, 0] }),
        } as unknown as Record<AnyNodeId, AnyNode>,
        dirtyNodes: new Set([orphanId, treeId, wallId]),
      })
      state.clock.elapsedTime += 0.6
      await renderer.advanceFrames(1, 0.6)
      expect(areDaylightProbesPaused()).toBe(true)
    } finally {
      daylightRooms.gi.hasPendingWork = origHasPending
      daylightRooms.gi.tick = origTick
    }
  } finally {
    await renderer.unmount()
  }

  expect(areDaylightProbesPending()).toBe(false)
  expect(areDaylightProbesPaused()).toBe(false)
})
