// @ts-expect-error — Bun types are not part of the viewer's production declaration build.
import { expect, spyOn, test } from 'bun:test'
import {
  Box3,
  BoxGeometry,
  Color,
  InstancedMesh,
  Matrix4,
  MeshStandardMaterial,
  PerspectiveCamera,
  Scene,
  Vector3,
} from 'three'
import {
  RoomBakeBudget,
  RoomBakeView,
  RoomCaptureInstances,
  RoomFaceBudget,
} from './room-bake-budget'

test('camera motion postpones both producers until 250 ms after the last moving frame', () => {
  const budget = new RoomBakeBudget()
  for (const now of [0, 16, 200, 470]) {
    budget.beginFrame(now)
    expect(budget.canSubmit(now, true)).toBe(false)
    expect(budget.canSubmit(now + 1)).toBe(false)
  }
  for (const now of [490, 700, 719, 720]) {
    budget.beginFrame(now)
    expect(budget.canSubmit(now)).toBe(now === 720)
  }
  budget.charge(1)
  expect(budget.canSubmit(721)).toBe(false)
})

test('late CPU frames defer work; a slow capture earns its budget back on clean frames', async () => {
  const budget = new RoomBakeBudget()
  budget.beginFrame(10)
  expect(budget.canSubmit(30)).toBe(false)
  budget.beginFrame(40)
  expect(budget.canSubmit(41)).toBe(true)
  let release!: () => void
  budget.charge(
    20,
    new Promise<void>((resolve) => {
      release = resolve
    }),
  )
  budget.beginFrame(100) // GPU/CPU overran the 33 ms frame interval
  for (let i = 1; i <= 8; i++) {
    budget.beginFrame(100 + i * 16)
    expect(budget.canSubmit(101 + i * 16)).toBe(false)
  }
  for (let i = 9; i <= 20; i++) budget.beginFrame(100 + i * 16)
  expect(budget.canSubmit(421)).toBe(false)
  release()
  await Promise.resolve()
  expect(budget.canSubmit(421)).toBe(true)
})

test('late stationary frames sustain one warm slice per frame at 25–45 FPS', () => {
  for (const interval of [1000 / 45, 1000 / 30, 40]) {
    const budget = new RoomBakeBudget()
    budget.beginFrame(0)
    for (let frame = 1; frame <= 50; frame++) {
      const now = interval * frame
      budget.beginFrame(now)
      expect(budget.canSubmit(now + 19)).toBe(true)
      budget.charge(2)
      expect(budget.canSubmit(now + 21)).toBe(false)
    }
  }
})

test('an overrun above a slow baseline is repaid before the next stationary slice', () => {
  const budget = new RoomBakeBudget()
  budget.beginFrame(0)
  budget.beginFrame(40)
  expect(budget.canSubmit(60)).toBe(true)
  budget.charge(10)
  budget.beginFrame(120) // 39 ms of excess frame time + 10 ms of CPU debt
  expect(budget.canSubmit(140)).toBe(false)
  budget.beginFrame(160)
  expect(budget.canSubmit(180)).toBe(false)
  budget.beginFrame(200)
  expect(budget.canSubmit(220)).toBe(true)
})

test('both measured cold compiles recover within five clean 30 FPS frames', () => {
  for (const stall of [1748, 18670]) {
    const budget = new RoomBakeBudget()
    budget.beginFrame(1)
    budget.charge(stall)
    const resumed = 1 + stall
    budget.beginFrame(resumed)
    expect(budget.canSubmit(resumed)).toBe(false)
    for (let frame = 1; frame <= 5; frame++) {
      const now = resumed + frame * (1000 / 30)
      budget.beginFrame(now)
      expect(budget.canSubmit(now)).toBe(frame === 5)
    }
  }
})

test('in-budget capture makes progress on consecutive 33.4 ms frames', () => {
  const budget = new RoomBakeBudget()
  for (let frame = 1; frame <= 8; frame++) {
    const now = frame * 33.4
    budget.beginFrame(now)
    expect(budget.canSubmit(now)).toBe(true)
    budget.charge(1)
    expect(budget.canSubmit(now)).toBe(false)
  }
})

test('face admission closes at exactly three milliseconds of new draws', () => {
  const budget = new RoomFaceBudget()
  let now = 50
  const clock = spyOn(performance, 'now').mockImplementation(() => now)
  try {
    budget.begin()
    expect(budget.admit()).toBe(true)
    now = 52.99
    expect(budget.admit()).toBe(true)
    now = 53
    expect(budget.admit()).toBe(false)
    expect(budget.pending).toBe(true)
  } finally {
    clock.mockRestore()
  }
})

test('a late object yields the rest of the sorted face and resumes without duplicate draws', () => {
  const budget = new RoomFaceBudget()
  let now = 50
  const clock = spyOn(performance, 'now').mockImplementation(() => now)
  try {
    const slices: number[][] = []
    do {
      budget.begin()
      now += 20 // Scene projection can exceed the entire draw budget.
      const submitted: number[] = []
      for (let i = 0; i < 5; i++) {
        if (!budget.admit()) continue
        submitted.push(i)
        now += 1.5
      }
      budget.finish()
      slices.push(submitted)
    } while (budget.pending && slices.length < 6)
    expect(slices).toEqual([[0, 1], [2, 3], [4]])
    budget.begin()
    expect(budget.admit()).toBe(true)
  } finally {
    clock.mockRestore()
  }
})

test('a cold shader yields even when the CPU clock has barely advanced', () => {
  const budget = new RoomFaceBudget()
  budget.begin(40)
  expect(budget.admit(40)).toBe(true)
  expect(budget.admit(42)).toBe(false)
  budget.finish()
  expect(budget.pending).toBe(true)
  budget.begin(42)
  expect(budget.admit(42)).toBe(false)
  expect(budget.admit(42)).toBe(true)
  budget.finish()
  expect(budget.pending).toBe(false)
})

test('warm face slices within five milliseconds need no recovery frame', () => {
  const budget = new RoomBakeBudget()
  budget.beginFrame(1)
  budget.charge(4.5)
  budget.beginFrame(34.4)
  expect(budget.canSubmit(35)).toBe(true)
})

test('the live world eye gates each building independently, including presentation offsets', () => {
  const scene = new Scene()
  const camera = new PerspectiveCamera(55, 1, 0.1, 1000)
  Object.assign(scene, { __r3f: { root: { getState: () => ({ camera }) } } })
  const view = new RoomBakeView()
  const rooms = [0, 1, 2].map((levelIndex) => ({
    levelIndex,
    bounds: new Box3(new Vector3(-2, 0, -4), new Vector3(2, 4, 0)),
  }))
  const levels = [0, 0, 1].map((building) => ({ building, y: 0 }))
  const step = (z: number) => {
    camera.position.set(0, 2, z)
    view.update(scene, rooms, { levels }, [0, 156, 300])
    return rooms.map((room) => view.allows(room))
  }
  expect(step(450)).toEqual([false, false, false])
  expect(step(120.001)).toEqual([false, false, false])
  expect(step(120)).toEqual([false, false, false])
  expect(step(100)).toEqual([false, false, false])
  expect(step(40.001)).toEqual([false, false, false])
  expect(step(40)).toEqual([true, true, false])
  expect(step(39)).toEqual([true, true, false])
  camera.rotation.y = Math.PI
  expect(step(30)).toEqual([false, false, false])
  expect(step(-2)).toEqual([true, true, false])
})

test('only an indoor eye retains the extended search across buildings', () => {
  const scene = new Scene()
  const camera = new PerspectiveCamera(55, 1, 0.1, 1000)
  Object.assign(scene, { __r3f: { root: { getState: () => ({ camera }) } } })
  const view = new RoomBakeView()
  const rooms = [0, -104, -126].map((z, levelIndex) => ({
    levelIndex,
    bounds: new Box3(new Vector3(-2, 0, z - 2), new Vector3(2, 4, z + 2)),
  }))
  const check = (room: number) => {
    view.update(scene, rooms, { roomAt: () => room })
    return rooms.map((value) => view.allows(value))
  }
  camera.position.y = 2
  expect(check(0)).toEqual([true, true, false])
  expect(check(-1)).toEqual([true, false, false])
  camera.position.y = 60
  expect(check(0)).toEqual([false, false, false])
  view.update(new Scene(), rooms)
  expect(rooms.every((room) => view.allows(room))).toBe(true)
})

test('a linked capture uses only intersecting physical slots and never rewrites the beauty prefix', () => {
  const source = new InstancedMesh(new BoxGeometry(), new MeshStandardMaterial(), 29)
  source.userData.linkedTemplate = true
  for (let i = 0; i < 29; i++) source.setMatrixAt(i, new Matrix4().makeTranslation(0, i * 7, 0))
  source.count = 2
  const matrices = source.instanceMatrix.array.slice()
  const capture = new RoomCaptureInstances()
  const box = new Box3(new Vector3(-2, 69, -2), new Vector3(2, 72, 2))
  const copy = capture.select(source, box) as InstancedMesh
  expect(copy.count).toBe(1)
  const matrix = new Matrix4()
  copy.getMatrixAt(0, matrix)
  expect(matrix.elements[13]).toBe(70)
  expect(source.instanceMatrix.array).toEqual(matrices)
  expect(source.count).toBe(2)
  const version = copy.instanceMatrix.version
  expect(capture.select(source, box)).toBe(copy)
  expect(copy.instanceMatrix.version).toBe(version)
  source.setMatrixAt(9, new Matrix4().makeTranslation(0, 71, 0))
  source.instanceMatrix.needsUpdate = true
  expect((capture.select(source, box) as InstancedMesh).count).toBe(2)
  expect(capture.select(source, box.translate(new Vector3(20, 0, 0)))).toBeNull()
  capture.dispose()
  source.dispose()
})

test('a batch of items is captured with the copies that reach the room, never those past its count', () => {
  const source = new InstancedMesh(new BoxGeometry(), new MeshStandardMaterial(), 4)
  for (let i = 0; i < 4; i++) source.setMatrixAt(i, new Matrix4().makeTranslation(i * 10, 0, 0))
  source.count = 3
  const capture = new RoomCaptureInstances()
  const box = new Box3(new Vector3(8, -2, -2), new Vector3(32, 2, 2))
  const positions = (copy: InstancedMesh) =>
    Array.from({ length: copy.count }, (_, i) => {
      const matrix = new Matrix4()
      copy.getMatrixAt(i, matrix)
      return matrix.elements[12]
    })
  const copy = capture.select(source, box) as InstancedMesh
  expect(copy).not.toBe(source)
  expect(positions(copy)).toEqual([10, 20])
  // A copy added within the capacity changes the count, and may leave the matrices' version alone.
  source.count = 4
  expect(positions(capture.select(source, box) as InstancedMesh)).toEqual([10, 20, 30])
  expect(source.count).toBe(4)
  capture.dispose()
  // Compacted copies would no longer match a per-copy colour or morph.
  source.setColorAt(0, new Color('red'))
  expect(capture.select(source, box)).toBe(source)
  source.dispose()
})

test('a slice between frames takes the background limit whatever the queue costs', () => {
  const budget = new RoomBakeBudget()
  budget.beginFrame(0)
  expect(budget.prioritizeBackground()).toBe(0)
  budget.beginFrame(16, true)
  expect(budget.prioritizeBackground()).toBe(12)
  budget.beginFrame(32)
  expect(budget.prioritizeBackground()).toBe(0)
})

test('slow stationary camera slices advance every frame, but an overrun or a fence still blocks', async () => {
  for (const ms of [60, 80, 120]) {
    const budget = new RoomBakeBudget()
    budget.beginFrame(0)
    for (let frame = 1; frame <= 7; frame++) {
      budget.beginFrame(frame * ms)
      expect(budget.canSubmit(frame * ms + 20)).toBe(true)
      const slice = budget.prioritizeCamera()
      expect(slice).toBeLessThanOrEqual(Math.min(10, ms / 5))
      budget.charge(slice + 1)
      expect(budget.canSubmit(frame * ms + 32)).toBe(false)
    }
    let release!: () => void
    budget.beginFrame(8 * ms)
    budget.prioritizeCamera()
    budget.charge(
      42,
      new Promise<void>((resolve) => {
        release = resolve
      }),
    )
    budget.beginFrame(9 * ms + 42)
    expect(budget.canSubmit(9 * ms + 42)).toBe(false)
    budget.beginFrame(10 * ms + 42)
    expect(budget.canSubmit(10 * ms + 42)).toBe(false)
    release()
    await Promise.resolve()
    expect(budget.canSubmit(10 * ms + 42)).toBe(true)
    budget.charge(3)
    budget.beginFrame(11 * ms + 42)
    expect(budget.canSubmit(11 * ms + 42)).toBe(false) // normal background cadence
  }
})

test('camera face admits 432 mixed draws, yields on a compile burst or the deadline, then resumes once', () => {
  const face = new RoomFaceBudget()
  const budget = new RoomBakeBudget()
  let now = 0
  const clock = spyOn(performance, 'now').mockImplementation(() => now)
  try {
    face.begin(0, budget.prioritizeCamera())
    for (let i = 0; i < 432; i++) {
      expect(face.admit(2 * Math.floor(i / 120))).toBe(true)
      now += 0.015
    }
    expect(face.admit(8)).toBe(false)
    face.finish()
    face.begin(8, budget.prioritizeCamera())
    for (let i = 0; i < 432; i++) expect(face.admit(8)).toBe(false)
    expect(face.admit(8)).toBe(true)
    now += 8.01
    expect(face.admit(8)).toBe(false)
    expect(face.pending).toBe(true)
  } finally {
    clock.mockRestore()
  }
})

test('retired GPU work charges proportional cooldown even after clean frames drained CPU debt', async () => {
  let now = 0
  const clock = spyOn(performance, 'now').mockImplementation(() => now)
  try {
    for (const latency of [35, 55, 75, 120, 1597]) {
      const budget = new RoomBakeBudget()
      now = 0
      budget.beginFrame(now)
      now = 125
      budget.beginFrame(now)
      expect(budget.prioritizeCamera()).toBe(10)
      budget.charge(1, Promise.resolve())
      budget.beginFrame(141)
      budget.beginFrame(157)
      expect(budget.canSubmit(now)).toBe(false)
      now = 125 + latency
      await Promise.resolve()
      expect(budget.lastGpuQueueMs).toBe(latency)
      expect(budget.canSubmit(now)).toBe(latency <= 55)
      const cooldown = Math.min(150, Math.max(0, latency - 55))
      if (cooldown) {
        budget.beginFrame(now + cooldown - 1)
        expect(budget.canSubmit(now + cooldown - 1)).toBe(false)
        budget.beginFrame(now + cooldown)
        expect(budget.canSubmit(now + cooldown)).toBe(true)
        expect(budget.prioritizeCamera()).toBe(6)
      }
    }
  } finally {
    clock.mockRestore()
  }
})

test('one fast filter cannot turn a congested queue straight back into a full atlas', async () => {
  const budget = new RoomBakeBudget()
  let now = 0
  const clock = spyOn(performance, 'now').mockImplementation(() => now)
  const fence = async (ms: number) => {
    budget.charge(0, Promise.resolve())
    now += ms
    await Promise.resolve()
    return budget.atlasReady
  }
  try {
    expect(budget.atlasReady).toBe(false)
    expect(await fence(35)).toBe(true)
    expect(await fence(36)).toBe(false)
    expect(await fence(10)).toBe(false)
    expect(await fence(31)).toBe(false)
    expect(await fence(20)).toBe(false)
    expect(await fence(20)).toBe(true)
  } finally {
    clock.mockRestore()
  }
})
