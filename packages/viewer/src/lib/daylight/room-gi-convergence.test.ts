// @ts-expect-error — Bun types are not part of the viewer's production declaration build.
import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import { Box3, PerspectiveCamera, Scene, Vector3 } from 'three'
import { WebGPURenderer } from 'three/webgpu'
import { RoomBakeBudget } from './room-bake-budget'
import { QueueFaces } from './room-bake-queue'
import { RoomGIGrid } from './room-gi-grid'

type Room = Parameters<RoomGIGrid['tick']>[2][number]
const FRAME = 25
const ROOMS_PER_STOREY = 19

afterEach(() => mock.restore())

function tower(count: number) {
  return Array.from({ length: count }, (_, i) => {
    const y = Math.floor(i / ROOMS_PER_STOREY) * 3.5
    const x = (i % ROOMS_PER_STOREY) * 4
    return {
      zone: { polygon: [] },
      levelIndex: Math.floor(i / ROOMS_PER_STOREY),
      portals: [],
      enclosed: true,
      skyVisibility: 1,
      centroid: new Vector3(x + 2, y, 2),
      bounds: new Box3(new Vector3(x, y, 0), new Vector3(x + 4, y + 3, 4)),
    } as unknown as Room
  })
}

/** The live idle Orbit: 40 FPS, every fence late, and a face that costs `faceMs` to encode. */
function orbit(rooms: Room[], { queueMs = 137, faceMs = 2, fixedMs = 4 } = {}) {
  const renderer = new WebGPURenderer({
    canvas: { width: 8, height: 8, style: {} } as HTMLCanvasElement,
  })
  renderer.hasInitialized = () => true
  Object.assign(renderer, { initRenderTarget() {}, compute() {}, copyTextureToTexture() {} })
  Object.defineProperty(renderer, 'initialized', { value: true })
  let now = 0
  let fence: { at: number; resolve: () => void } | undefined
  Object.assign(renderer.backend, {
    device: {
      limits: { maxTextureDimension3D: 2048, maxUniformBufferBindingSize: 65536 },
      queue: {
        onSubmittedWorkDone: () =>
          new Promise<void>((resolve) => {
            fence = { at: now + queueMs, resolve }
          }),
      },
    },
  })
  spyOn(performance, 'now').mockImplementation(() => now)
  const scene = new Scene()
  const camera = new PerspectiveCamera(170, 1, 0.1, 1000)
  Object.assign(scene, { __r3f: { root: { getState: () => ({ camera }) } } })
  renderer.render = (object) => {
    if (object === scene) now += faceMs
  }
  const grid = new RoomGIGrid(8)
  const budget = new RoomBakeBudget()
  const published: number[] = []
  const slices: number[] = []
  let order: number[] = []
  const storeys = Math.ceil(rooms.length / ROOMS_PER_STOREY)
  const topology = {
    levels: Array.from({ length: storeys }, (_, i) => ({ y: i * 3.5, building: 0 })),
  }
  const look = (x: number, y: number) => {
    camera.position.set(x, y, 12)
    camera.updateMatrixWorld()
    order = rooms
      .map((_, i) => i)
      .sort(
        (a, b) =>
          rooms[a]!.centroid.distanceToSquared(camera.position) -
            rooms[b]!.centroid.distanceToSquared(camera.position) || a - b,
      )
  }
  look(10, 10)
  const frame = async () => {
    const start = now
    budget.beginFrame(start)
    const sent = grid.tick(renderer, scene, rooms, () => order[0]!, 0.025, renderer.contextNode, {
      order,
      topology,
      budget,
      canSubmit: budget.canSubmit(start),
      onPublish: (room) => published.push(room),
    })
    if (sent) {
      now += fixedMs
      slices.push(now - start)
      budget.charge(now - start, grid.completion!)
    }
    const next = Math.max(now, start + FRAME)
    if (fence && fence.at <= next) {
      now = Math.max(now, fence.at)
      fence.resolve()
      fence = undefined
      await grid.completion
      await Promise.resolve()
    }
    now = next
  }
  /** Seconds until nothing asks for a frame, or `limit`. */
  const settle = async (limit = 240) => {
    const start = now
    do await frame()
    while (grid.hasPendingWork(rooms.length) && now - start < limit * 1000)
    return (now - start) / 1000
  }
  return { grid, published, slices, look, settle, order: () => order }
}

test('an idle Orbit over a 521-room tower settles on its nearest rooms and asks for no more frames', async () => {
  const view = orbit(tower(521))
  const seconds = await view.settle()
  expect(view.grid.hasPendingWork(521)).toBe(false)
  expect(view.published).toHaveLength(8)
  expect([...view.published].sort((a, b) => a - b)).toEqual(
    view
      .order()
      .slice(0, 8)
      .sort((a, b) => a - b),
  )
  expect(seconds).toBeLessThan(30)
  expect(Math.max(...view.slices)).toBeLessThanOrEqual(20)
  console.log(`521 rooms: idle after ${seconds.toFixed(1)} s, ${view.slices.length} slices`)
  view.grid.reset()
})

test('moving the eye captures the new neighbourhood and keeps every finished tile', async () => {
  const view = orbit(tower(521))
  await view.settle()
  const before = [...view.published]
  view.look(60, 90)
  await view.settle()
  const added = view.published.slice(before.length)
  expect(added).toHaveLength(8)
  expect(added.some((room) => before.includes(room))).toBe(false)
  view.look(10, 10)
  await view.settle()
  expect(view.published).toHaveLength(16)
  // An edit still refreshes a published room the window has left. Unseen rooms stay out.
  view.grid.invalidateRooms([added[0]!, 500])
  await view.settle()
  expect(view.published.slice(16)).toEqual([added[0]!])
  view.grid.reset()
})

test('a house is captured whole', async () => {
  const view = orbit(tower(24), { queueMs: 10 })
  await view.settle()
  expect(view.published).toHaveLength(24)
  view.grid.reset()
})

test('a congested queue earns more faces only while its fences stay as fast', () => {
  const queue = new QueueFaces()
  const faces = (...fences: number[]) =>
    fences.map((ms) => {
      queue.retired(ms, 35)
      return queue.faces
    })
  expect(faces(140, 137, 141, 139, 140, 138, 142)).toEqual([1, 1, 2, 2, 4, 4, 6])
  // The extra faces show up in the fence: give them back at once.
  expect(faces(260)).toEqual([1])
  expect(faces(140, 140)).toEqual([1, 2])
  expect(faces(20)).toEqual([1])
})
