// @ts-expect-error — Bun types are not part of the viewer's production declaration build.
import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import { Box3, DirectionalLight, Group, PerspectiveCamera, Scene, Vector3 } from 'three'
import { type ArrayCamera, WebGPURenderer } from 'three/webgpu'
import { LayerPassIndex } from '../layer-pass'
import { setExpAbFlagsForTests } from './exp-ab-flags'
import { RoomBakeBudget, RoomBakeView } from './room-bake-budget'
import type { CaptureTopology } from './room-capture-bounds'
import { withFrozenShadows } from './room-capture-shadows'
import { daylightRoomContext } from './room-context'
import { RoomGIGrid } from './room-gi-grid'
import { RoomProbeCapture, roomProbeBindings, type roomProbeBox } from './room-pmrem'

type Room = Parameters<typeof roomProbeBox>[0]
const STOREY = 3.3
const polygon = [
  [0, 0],
  [4, 0],
  [4, 4],
  [0, 4],
]

function storeyRoom(levelIndex: number, height = 3) {
  const y = levelIndex * STOREY
  return {
    bounds: new Box3(new Vector3(0, y, 0), new Vector3(4, y + height, 4)),
    portals: [],
    centroid: new Vector3(2, y, 2),
    ceilingY: y + height,
    enclosed: true,
    skyVisibility: 1,
    levelIndex,
    zone: { polygon },
  } as unknown as Room
}

function tower(storeys: number) {
  return {
    rooms: Array.from({ length: storeys }, (_, i) => storeyRoom(i)),
    levels: Array.from({ length: storeys }, (_, i) => ({ y: i * STOREY, building: 0 })),
  }
}

function fixture() {
  const renderer = new WebGPURenderer({
    canvas: { width: 8, height: 8, style: {} } as HTMLCanvasElement,
  })
  renderer.hasInitialized = () => true
  return { renderer, scene: new Scene() }
}

function pmrem(rooms: Room[], levels: CaptureTopology['levels'], cap: number | null = 8) {
  const { renderer, scene } = fixture()
  setExpAbFlagsForTests({ perf: true, pmremCap: cap })
  const captured: number[] = []
  renderer.render = (object, camera) => {
    if (object === scene && renderer.getActiveCubeFace() === 0)
      captured.push(Math.floor(camera.parent!.position.y / STOREY))
  }
  const probes = new RoomProbeCapture(renderer, daylightRoomContext())
  const bindings = roomProbeBindings(renderer)
  const shown = levels!.map(() => true)
  const offsets = levels!.map(() => 0)
  const order = rooms.map((_, i) => i)
  const tick = (frames = 1) => {
    for (let i = 0; i < frames; i++)
      probes.update(scene, rooms, [...offsets], [...shown], 'r', false, 0.1, order, true, {
        levels,
      })
  }
  const settle = () => {
    for (let i = 0; i < 400 && (i < 5 || probes.hasPendingWork(rooms, shown)); i++) tick()
  }
  return { probes, bindings, captured, shown, offsets, tick, settle, scene }
}

const sorted = (rooms: number[]) => [...rooms].sort((a, b) => a - b)

afterEach(() => {
  mock.restore()
  setExpAbFlagsForTests(null)
})

test('hiding a storey keeps every published reflection and recaptures only its neighbours', () => {
  const { rooms, levels } = tower(6)
  const { probes, bindings, captured, shown, tick, settle } = pmrem(rooms, levels)
  settle()
  expect(sorted(probes.getStats().publishedRooms)).toEqual([0, 1, 2, 3, 4, 5])
  let releases = 0
  bindings.atlas.addEventListener('dispose', () => releases++)

  captured.length = 0
  shown[5] = false
  tick()
  expect(bindings.roomCount.value).toBe(6)
  expect(sorted(probes.getStats().publishedRooms)).toEqual([0, 1, 2, 3, 4, 5])
  expect(probes.getStats().pendingRooms).toEqual([4])
  settle()
  expect(captured).toEqual([4])

  captured.length = 0
  shown[5] = true
  settle()
  expect(captured).toEqual([4])
  expect(sorted(probes.getStats().publishedRooms)).toEqual([0, 1, 2, 3, 4, 5])
  expect(releases).toBe(0)
  probes.dispose()
})

test('a tall hall is recaptured for each storey it reaches, a separate building for none', () => {
  const { rooms, levels } = tower(5)
  rooms[0] = storeyRoom(0, STOREY * 3)
  rooms[1]!.bounds.translate(new Vector3(20, 0, 0))
  levels.push({ y: 0, building: 1 })
  const far = storeyRoom(0)
  far.levelIndex = 5
  far.bounds.translate(new Vector3(60, 0, 0))
  rooms.push(far)
  const { probes, shown, tick, settle } = pmrem(rooms, levels)
  settle()
  shown[2] = false
  tick()
  expect(sorted(probes.getStats().pendingRooms)).toEqual([0, 1, 3])
  settle()
  shown[5] = false
  tick()
  expect(probes.getStats().pendingRooms).toEqual([])
  probes.dispose()
})

test('a storey hidden before the first capture gets its layers without reallocating the atlas', () => {
  for (const cap of [8, null]) {
    const { rooms, levels } = tower(4)
    const { probes, bindings, captured, shown, settle } = pmrem(rooms, levels, cap)
    shown[3] = false
    settle()
    expect(captured).toEqual([0, 1, 2])
    expect(probes.hasPendingWork(rooms, shown)).toBe(false)
    let releases = 0
    bindings.atlas.addEventListener('dispose', () => releases++)
    shown[3] = true
    settle()
    expect(sorted(probes.getStats().publishedRooms)).toEqual([0, 1, 2, 3])
    expect(captured.slice(3).sort()).toEqual([2, 3])
    expect(releases).toBe(0)
    probes.dispose()
  }
})

test('a storey toggled during the quiet interval refreshes the undiscovered candidates', () => {
  const { rooms, levels } = tower(4)
  const { probes, captured, shown, tick, settle } = pmrem(rooms, levels)
  tick()
  expect(probes.getStats().totalCandidates).toBe(4)
  shown[0] = false
  settle()
  expect(probes.getStats().totalCandidates).toBe(3)
  expect(captured).toEqual([1, 2, 3])
  probes.dispose()
})

test('a displaced level drops its own projection box at once; transform noise changes nothing', () => {
  const { rooms, levels } = tower(5)
  const { probes, bindings, offsets, tick, settle } = pmrem(rooms, levels)
  settle()
  offsets[4] = 1e-8
  tick()
  expect(probes.getStats().pendingRooms).toEqual([])
  offsets[4] = 2
  tick()
  expect(sorted(probes.getStats().publishedRooms)).toEqual([0, 1, 2, 3])
  expect(sorted(probes.getStats().pendingRooms)).toEqual([3, 4])
  settle()
  const { data } = bindings.metadata.value.image
  expect(data[4 * 12 + 1]).toBeCloseTo(4 * STOREY + 2)
  probes.dispose()
})

test('hiding the room being captured abandons its cube and lets the next room start', () => {
  const { rooms, levels } = tower(4)
  const { probes, captured, shown, tick, settle } = pmrem(rooms, levels)
  tick(6)
  expect(captured).toEqual([0])
  expect(probes.getStats().publishedRooms).toEqual([])
  shown[0] = false
  settle()
  expect(captured).toEqual([0, 1, 2, 3])
  expect(sorted(probes.getStats().publishedRooms)).toEqual([1, 2, 3])
  probes.dispose()
})

test('a background slice grows with the fixed cost of a capture and returns to three milliseconds', () => {
  const budget = new RoomBakeBudget()
  expect(budget.prioritizeBackground()).toBe(0)
  budget.charge(4)
  budget.beginFrame(1)
  expect(budget.prioritizeBackground()).toBe(0)
  budget.charge(85)
  budget.beginFrame(400)
  expect(budget.prioritizeBackground()).toBe(12)
  // The grant is spent draw time, never debt.
  budget.charge(14)
  budget.beginFrame(430)
  expect(budget.canSubmit(430)).toBe(true)
  expect(budget.prioritizeBackground()).toBe(0)
})

test('an expensive scene publishes its background rooms in far fewer slices', () => {
  const slices = (fixedMs: number) => {
    const { rooms, levels } = tower(4)
    const { renderer, scene } = fixture()
    setExpAbFlagsForTests({ perf: true, pmremCap: 8 })
    let now = 0
    const clock = spyOn(performance, 'now').mockImplementation(() => now)
    renderer.render = (object) => {
      if (object === scene) now += 1.5
    }
    const probes = new RoomProbeCapture(renderer, daylightRoomContext())
    const budget = new RoomBakeBudget()
    let submitted = 0
    for (let i = 0; i < 2000 && probes.getStats().publishedRooms.length < 4; i++) {
      const start = now
      budget.beginFrame(start)
      const sent = probes.update(
        scene,
        rooms,
        [0, 0, 0, 0],
        [true, true, true, true],
        'r',
        false,
        0.1,
        [0, 1, 2, 3],
        budget.canSubmit(start),
        { levels },
        { budget },
      )
      if (sent) {
        submitted++
        now += fixedMs
        budget.charge(now - start)
      }
      now = Math.max(now, start + 33)
    }
    expect(probes.getStats().publishedRooms).toHaveLength(4)
    probes.dispose()
    clock.mockRestore()
    return submitted
  }
  const cheap = slices(0)
  const costly = slices(80)
  expect(cheap).toBeGreaterThanOrEqual(3 * 7)
  expect(costly).toBeLessThanOrEqual(cheap / 2)
})

test('consecutive slices reuse the light list until the observed scene changes', () => {
  const scene = new Scene()
  const branch = new Group()
  const sun = new DirectionalLight()
  sun.castShadow = true
  branch.add(sun)
  scene.add(branch)
  let walks = 0
  const { children } = branch
  Object.defineProperty(branch, 'children', {
    get: () => {
      walks++
      return children
    },
  })
  const frozen = (light: DirectionalLight) => {
    let auto = true
    withFrozenShadows(scene, () => {
      auto = light.shadow.autoUpdate
    })
    expect(light.shadow.autoUpdate).toBe(true)
    return !auto
  }
  // Nothing reports changes to an unobserved scene.
  expect([frozen(sun), frozen(sun)]).toEqual([true, true])
  expect(walks).toBe(2)

  const index = new LayerPassIndex(scene, [0])
  walks = 0
  for (let i = 0; i < 5; i++) expect(frozen(sun)).toBe(true)
  expect(walks).toBe(1)
  sun.castShadow = false
  expect(frozen(sun)).toBe(false)
  sun.castShadow = true
  expect(frozen(sun)).toBe(true)
  expect(walks).toBe(1)

  const late = new DirectionalLight()
  late.castShadow = true
  scene.add(late)
  expect(frozen(late)).toBe(true)
  expect(walks).toBe(2)
  withFrozenShadows(scene, () => {
    const bounce = new DirectionalLight()
    bounce.castShadow = true
    scene.add(bounce)
    expect(bounce.shadow.autoUpdate).toBe(false)
    scene.remove(bounce)
  })
  index.dispose()
})

test('an enclosed eye bakes only the storeys its room reaches; a landing and the outdoors bake all', () => {
  const { rooms, levels } = tower(28)
  const scene = new Scene()
  const camera = new PerspectiveCamera(170, 1, 0.1, 1000)
  Object.assign(scene, { __r3f: { root: { getState: () => ({ camera }) } } })
  const view = new RoomBakeView()
  const allowed = (y: number, room: number, list = rooms, z = 2) => {
    camera.position.set(2, y, z)
    camera.updateMatrixWorld()
    view.update(scene, list, { levels, roomAt: () => room })
    return list.flatMap((entry, i) => (view.allows(entry) ? [i] : []))
  }
  const all = rooms.map((_, i) => i)
  expect(allowed(10 * STOREY + 1.6, 10)).toEqual([9, 10, 11])
  expect(allowed(10 * STOREY + 1.6, -1)).toEqual(all)
  expect(allowed(10 * STOREY + 1.6, 10, rooms, 20)).toEqual(all)
  const atrium = rooms.map((room, i) => (i === 4 ? storeyRoom(4, STOREY * 5) : room))
  expect(allowed(4 * STOREY + 1.6, 4, atrium)).toEqual([3, 4, 5, 6, 7, 8, 9])
  const terrace = rooms.map((room, i) => (i === 10 ? { ...room, enclosed: false } : room))
  expect(allowed(10 * STOREY + 1.6, 10, terrace)).toEqual(all)
})

test('a multi-storey capture settles inside its window and resumes when the eye changes floor', () => {
  const { rooms, levels } = tower(20)
  const { renderer, scene } = fixture()
  setExpAbFlagsForTests({ perf: true, pmremCap: 8 })
  renderer.render = () => {}
  const camera = new PerspectiveCamera(170, 1, 0.1, 1000)
  Object.assign(scene, { __r3f: { root: { getState: () => ({ camera }) } } })
  const probes = new RoomProbeCapture(renderer, daylightRoomContext())
  const shown = levels.map(() => true)
  const visit = (floor: number) => {
    camera.position.set(2, floor * STOREY + 1.6, 2)
    camera.updateMatrixWorld()
    const topology = { levels, roomAt: () => floor }
    const order = rooms
      .map((_, i) => i)
      .sort((a, b) => Math.abs(a - floor) - Math.abs(b - floor) || a - b)
    let frames = 0
    do
      probes.update(
        scene,
        rooms,
        levels.map(() => 0),
        shown,
        'r',
        false,
        0.1,
        order,
        true,
        topology,
      )
    while (++frames < 300 && (frames < 5 || probes.hasPendingWork(rooms, shown)))
    expect(frames).toBeLessThan(300)
  }
  visit(5)
  expect(sorted(probes.getStats().publishedRooms)).toEqual([4, 5, 6])
  visit(15)
  expect(probes.getStats().publishedRooms).toEqual(expect.arrayContaining([14, 15, 16]))
  probes.dispose()
})

test('pausing the grid keeps its tiles, and each camera layout keeps its own lights node', async () => {
  const { renderer, scene } = fixture()
  Object.assign(renderer, { initRenderTarget() {}, compute() {}, copyTextureToTexture() {} })
  Object.defineProperty(renderer, 'initialized', { value: true })
  Object.assign(renderer.backend, {
    device: {
      limits: { maxTextureDimension3D: 256, maxUniformBufferBindingSize: 65536 },
      queue: { onSubmittedWorkDone: () => Promise.resolve() },
    },
  })
  const beauty = renderer.lighting
  const layouts = new Map<number, Set<unknown>>()
  renderer.render = (object, camera) => {
    if (object !== scene) return
    const views = (camera as ArrayCamera).cameras.length
    layouts.set(views, (layouts.get(views) ?? new Set()).add(renderer.lighting))
  }
  let now = 0
  spyOn(performance, 'now').mockImplementation(() => now)
  const rooms = [storeyRoom(0), storeyRoom(1), storeyRoom(2)]
  const grid = new RoomGIGrid(8)
  const budget = new RoomBakeBudget()
  budget.charge(0, Promise.resolve())
  await Promise.resolve()
  const run = async (order: number[], published: number) => {
    for (let i = 0; i < 300 && grid.publishedRoomCount < published; i++) {
      now += 33
      budget.beginFrame(now)
      const options = { order, budget, canSubmit: budget.canSubmit(now) }
      const at = () => order[0]!
      if (grid.tick(renderer, scene, rooms, at, 0.1, renderer.contextNode, options))
        budget.charge(0, grid.completion!)
      await grid.completion
    }
    expect(grid.publishedRoomCount).toBe(published)
  }
  // Camera room, a background room, then a new camera room.
  await run([0, 1, 2], 2)
  grid.pause()
  expect(grid.publishedRoomCount).toBe(2)
  await run([2, 0, 1], 3)
  expect([...layouts.keys()].sort((a, b) => a - b)).toEqual([8, 48])
  expect(layouts.get(8)!.size).toBe(1)
  expect(layouts.get(48)!.size).toBe(1)
  expect([...layouts.get(8)!][0]).not.toBe([...layouts.get(48)!][0])
  expect(renderer.lighting).toBe(beauty)
  grid.reset()
})
