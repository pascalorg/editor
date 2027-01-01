import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { sceneRegistry, useInteractive, useScene } from '@pascal-app/core'
import { useThree } from '@react-three/fiber'
import { create } from '@react-three/test-renderer'
import { useRef } from 'react'
import { Box3, Matrix4, Vector3 } from 'three'
import type { RestWork } from '../../engine/rest-loop'
import { RoomBakeBudget } from '../../lib/daylight/room-bake-budget'
import { RoomProbeCapture } from '../../lib/daylight/room-pmrem'
import { daylightRooms } from '../../lib/daylight/rooms'
import { subscribeViewerFrameRequests } from '../../lib/frame-demand'
import useViewer from '../../store/use-viewer'
import { type RoomProbeState, resetRoomProbeStatus, useRoomProbes } from './use-room-probes'
import { ViewerEngineContext } from './viewer-island'

const globals = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
const previousScene = useScene.getState()
const previousViewer = useViewer.getState()

let requests: string[] = []
let stop = () => {}
/** Rooms the light grid still has to solve, nearest first. */
let left: number[] = []
let spies: { mockRestore(): void }[] = []

beforeEach(() => {
  globals.IS_REACT_ACT_ENVIRONMENT = true
  sceneRegistry.clear()
  useScene.setState({ nodes: {}, dirtyNodes: new Set() } as never)
  useViewer.setState({ renderQuality: 'high', wallMode: 'up', walkthroughMode: false })
  daylightRooms.rooms = [0, 1, 2].map(
    (i) =>
      ({
        zone: { id: `zone_${i}` },
        bounds: new Box3(new Vector3(i * 5, 0, 0), new Vector3(i * 5 + 4, 3, 4)),
        centroid: new Vector3(i * 5 + 2, 1.5, 2),
        enclosed: true,
        portals: [],
      }) as never,
  )
  daylightRooms.gi.blend.value = 1
  left = [0, 1, 2]
  spies = [
    spyOn(daylightRooms.gi, 'tick').mockImplementation(((...args: unknown[]) => {
      const room = left.shift()
      if (room !== undefined) (args[6] as { onPublish(room: number): void }).onPublish(room)
      return room !== undefined
    }) as never),
    spyOn(daylightRooms.gi, 'hasPendingWork').mockImplementation(() => left.length > 0),
    spyOn(daylightRooms, 'markRoomGIPublished').mockImplementation(() => {}),
    spyOn(RoomProbeCapture.prototype, 'update').mockReturnValue(false),
    spyOn(RoomProbeCapture.prototype, 'hasPendingWork').mockReturnValue(false),
    // The clocks of the budget are none of this test's business.
    spyOn(RoomBakeBudget.prototype, 'canSubmit').mockReturnValue(true),
  ]
  requests = []
  stop = subscribeViewerFrameRequests((reason) => requests.push(reason))
})

afterEach(() => {
  stop()
  for (const spy of spies) spy.mockRestore()
  daylightRooms.rooms = []
  daylightRooms.resetGI()
  resetRoomProbeStatus()
  sceneRegistry.clear()
  useScene.setState(previousScene, true)
  useViewer.setState(previousViewer, true)
})

async function mountedProbes(cameraRoom: number, hosted = true) {
  spies.push(spyOn(daylightRooms, 'roomAt').mockReturnValue(cameraRoom))
  const works = new Set<RestWork>()
  const state: RoomProbeState = {
    orderCacheKey: '',
    order: [],
    budget: new RoomBakeBudget(),
    preferPMREM: false,
    unseen: false,
    skyRevision: 0,
    cameraWorld: new Matrix4(),
    projection: new Matrix4(),
    levelsMoved: false,
    rebuild: null,
    job: null,
    moving: false,
    wheelUntil: 0,
    pointers: new Set(),
    committed: { levelObjects: [] },
  }
  function Probes() {
    const gl = useThree((three) => three.gl) as unknown as Record<string, unknown>
    gl.initialized = true
    gl.hasInitialized = () => true
    gl.contextNode ??= { value: {} }
    gl.backend = {
      device: { limits: { maxTextureArrayLayers: 256, maxTextureDimension2D: 2048 } },
    }
    useRoomProbes(useRef(state), useRef(0))
    return null
  }
  const initialPresentation = { complete: true }
  const engine = {
    initialPresentation,
    onRest(work: RestWork) {
      works.add(work)
      return () => works.delete(work)
    },
  }
  const renderer = await create(
    <ViewerEngineContext.Provider value={hosted ? (engine as never) : null}>
      <Probes />
    </ViewerEngineContext.Provider>,
  )
  // The first frame sees the camera arrive, which holds the captures back.
  left = []
  await renderer.advanceFrames(2, 0.016)
  left = [0, 1, 2]
  requests.length = 0
  return {
    works,
    state,
    initialPresentation,
    renderer,
    /** One step at rest: whether it wants another. */
    step: () => [...works].map((work) => work(0.004)).includes(true),
  }
}

test('rooms solved at rest wake the viewer once, when the last of them is done', async () => {
  const probes = await mountedProbes(-1)
  try {
    expect(probes.works.size).toBe(1)
    expect(probes.step()).toBe(true)
    expect(probes.step()).toBe(true)
    // An unchanged picture is not drawn again around every room.
    expect(requests).toEqual([])
    expect(probes.step()).toBe(false)
    expect(requests).toEqual(['daylight-probes'])

    // The frame it asked for shows them, and is the last.
    await probes.renderer.advanceFrames(1, 0.016)
    requests.length = 0
    await probes.renderer.advanceFrames(3, 0.016)
    expect(probes.step()).toBe(false)
    expect(requests).toEqual([])
  } finally {
    await probes.renderer.unmount()
  }
  expect(probes.works.size).toBe(0)
})

test('the room around the camera is shown as soon as it is solved', async () => {
  const probes = await mountedProbes(0)
  try {
    probes.step()
    expect(requests).toEqual(['daylight-probes'])
    probes.step()
    expect(requests).toHaveLength(1)
  } finally {
    await probes.renderer.unmount()
  }
})

test('a picture that still lacks surfaces has the compiler to itself', async () => {
  const probes = await mountedProbes(-1)
  try {
    const { calls } = (daylightRooms.gi.tick as unknown as ReturnType<typeof spyOn>).mock
    const submitted = () => (calls.at(-1)![6] as { canSubmit: boolean }).canSubmit
    probes.initialPresentation.complete = false
    probes.step()
    expect(submitted()).toBe(false)
    probes.initialPresentation.complete = true
    probes.step()
    expect(submitted()).toBe(true)
  } finally {
    await probes.renderer.unmount()
  }
})

test('an opening on its way has the frames to itself, and the rooms are solved once it has landed', async () => {
  const probes = await mountedProbes(-1)
  const update = RoomProbeCapture.prototype.update as unknown as ReturnType<typeof spyOn>
  try {
    for (const swing of [
      { doorAnimations: { door_front: { to: 1 } } },
      { windowAnimations: { window_front: { to: 1 } } },
    ]) {
      const before = [...left]
      useInteractive.setState(swing as never)
      await probes.renderer.advanceFrames(3, 0.016)
      expect(probes.step()).toBe(true)
      expect(left).toEqual(before)
      // Reflections yield as they do to the camera, and keep the faces they have.
      expect(update.mock.calls.at(-1)![5]).toBe(true)
      expect(update.mock.calls.at(-1)![10]).toMatchObject({ cameraMotionOnly: true })
      useInteractive.setState({ doorAnimations: {}, windowAnimations: {} })
      probes.step()
      expect(left).toEqual(before.slice(1))
    }
  } finally {
    useInteractive.setState({ doorAnimations: {}, windowAnimations: {} })
    await probes.renderer.unmount()
  }
})

test('an edit under way holds the rooms back until a frame has drawn it', async () => {
  const probes = await mountedProbes(-1)
  try {
    probes.state.rebuild = {}
    expect(probes.step()).toBe(false)
    expect(left).toEqual([0, 1, 2])
    expect(requests).toEqual([])
    probes.state.rebuild = null
    expect(probes.step()).toBe(true)
    expect(left).toEqual([1, 2])
  } finally {
    await probes.renderer.unmount()
  }
})

test('a canvas without an engine has no rest to work in, and keeps its frames coming', async () => {
  const probes = await mountedProbes(-1, false)
  try {
    await probes.renderer.advanceFrames(1, 0.016)
    expect(left).toEqual([1, 2])
    expect(requests).toEqual(['daylight-probes'])
  } finally {
    await probes.renderer.unmount()
  }
})
