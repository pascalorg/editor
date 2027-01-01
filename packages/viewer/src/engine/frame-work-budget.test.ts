import { expect, test } from 'bun:test'
import { BoxGeometry, Mesh } from 'three'
import { FrameWorkBudget } from './frame-work-budget'
import type { ViewRequest } from './stream-contracts'

test('a single destination slice respects the frame deadline and cannot reenter the same drain', () => {
  let now = 0
  const budget = new FrameWorkBudget(() => now)
  const epoch = { epoch: 'ride', sequence: 1, generation: 1 }
  const view: ViewRequest = {
    epoch,
    deadline: 2,
    moving: true,
    capture: false,
    viewport: { width: 640, height: 480, dpr: 1 },
    pass: 'beauty',
    projection: 'perspective',
    clipping: [0.1, 1000],
    viewMatrix: [],
    projectionMatrix: [],
  }
  const controller = new AbortController()
  let calls = 0
  const schedule = () =>
    budget.enqueue(epoch, 0, 0, 0, controller.signal, () => {
      calls++
      schedule()
    })
  schedule()
  budget.beginFrame(view)
  now = 2
  budget.drain()
  expect(calls).toBe(0)
  budget.beginFrame({ ...view, deadline: 4 }).drain()
  expect(calls).toBe(1)
  expect(budget.pending).toBe(1)
  controller.abort()
  expect(budget.pending).toBe(0)
  budget.dispose()
})

const epoch = { epoch: 'coast', sequence: 1, generation: 1 }
const view: ViewRequest = {
  epoch,
  moving: true,
  deadline: 100,
  viewport: { width: 640, height: 480, dpr: 1 },
  projection: 'perspective',
  viewMatrix: [],
  projectionMatrix: [],
  clipping: [0.1, 1000],
  pass: 'beauty',
  capture: false,
}

test('spatial work tracks the camera and promotes a waiting exterior ahead of fresh arrivals', () => {
  const budget = new FrameWorkBudget(() => 0)
  const far = { key: 'roof', distanceSq: 100 ** 2, priority: 2 as const }
  const drained: string[] = []
  for (let frame = 0; frame <= 16; frame++) {
    budget.beginFrame(view)
    const next = budget.orderBatches('walls', [
      far,
      { key: 'boundary', distanceSq: 45 ** 2, priority: 0 },
      { key: String(frame), distanceSq: 2 ** 2, priority: 0 },
    ])
    const first = next[0]!
    expect(budget.tryStartBatch('walls', first.key, 1024 ** 2)).toBe(true)
    drained.push(first.key)
  }
  expect(drained[0]).toBe('0')
  expect(drained.indexOf('roof')).toBe(16)
  budget.beginFrame({ ...view, epoch: { ...epoch, sequence: 2 } })
  expect(
    budget.orderBatches('walls', [far, { key: 'door', distanceSq: 0, priority: 0 }])[0]!.key,
  ).toBe('door')
})

test('Walk and cold joins share byte, CPU and slice limits across producers', () => {
  const mib = 1024 ** 2
  for (const moving of [true, false]) {
    let now = 0
    const budget = new FrameWorkBudget(() => now)
    const frame = { ...view, moving }
    const limit = moving ? mib : 1.5 * mib
    budget.beginFrame(frame)
    expect(budget.tryStartBatch('rocks', 'a', 0.8 * mib)).toBe(true)
    expect(budget.tryStartBatch('walls', 'b', 0.8 * mib)).toBe(false)
    expect(budget.remainingBytes).toBe(limit - 0.8 * mib)
    budget.beginFrame(frame)
    expect(budget.tryStartBatch('walls', 'b', 3 * mib)).toBe(true)
    expect(budget.debtBytes).toBe(3 * mib - limit)
    expect(budget.tryStart('terrain', 0, 1)).toBe(false)
    budget.beginFrame(frame)
    expect(budget.tryStart('terrain', 0, 1)).toBe(true)
    expect(budget.tryStartBatch('nodes', 'c', 3 * mib)).toBe(false)
    budget.beginFrame(frame)
    const count = moving ? 2 : 4
    for (let i = 0; i < count; i++) expect(budget.tryStartBatch('nodes', String(i), 4)).toBe(true)
    expect(budget.tryStartBatch('nodes', 'tail', 4)).toBe(false)
    budget.beginFrame(frame)
    expect(budget.tryStartBatch('nodes', 'tail', 4)).toBe(true)
    now = moving ? 2 : 4
    expect(budget.tryStartBatch('walls', 'late', 4)).toBe(false)
  }
})

test('cold uploads reserve one large publication and cannot pile queued jobs onto it', () => {
  const budget = new FrameWorkBudget(() => 0)
  const { signal } = new AbortController()
  const order: number[] = []
  for (let i = 0; i < 3; i++)
    budget.enqueue(epoch, 1, 0, 3 * 1024 ** 2, signal, () => order.push(i))
  for (let i = 0; i < 3; i++) {
    budget.beginFrame({ ...view, moving: false }).drain()
    expect(order).toHaveLength(i + 1)
    expect(budget.spentBytes).toBe(3 * 1024 ** 2)
  }
  expect(order).toEqual([0, 1, 2])
})

test('an admitted off-camera mesh restores its culling and draw callback once per geometry', () => {
  const budget = new FrameWorkBudget(() => 0)
  const mesh = new Mesh(new BoxGeometry())
  let calls = 0
  const after = () => {
    calls++
  }
  mesh.onAfterRender = after
  const draw = () => Reflect.apply(mesh.onAfterRender, mesh, [])
  budget.prepareBatchMesh(mesh)
  expect(mesh.frustumCulled).toBe(false)
  draw()
  expect(mesh.frustumCulled).toBe(true)
  expect(mesh.onAfterRender).toBe(after)
  budget.prepareBatchMesh(mesh)
  expect(mesh.frustumCulled).toBe(true)
  mesh.geometry.dispose()
  mesh.geometry = new BoxGeometry()
  budget.prepareBatchMesh(mesh)
  expect(mesh.frustumCulled).toBe(false)
  draw()
  expect(calls).toBe(2)
  mesh.geometry.dispose()
  mesh.material.dispose()
})

test('a later foreground producer wins the next turn until a distant head is promoted', () => {
  const budget = new FrameWorkBudget(() => 0)
  const mib = 1024 ** 2
  budget.beginFrame(view)
  budget.chargeBytes(mib)
  for (let frame = 0; frame <= 16; frame++) {
    if (frame) budget.beginFrame(view)
    budget.orderBatches('rock', [{ key: 'coast', priority: 2, distanceSq: 80 ** 2 }])
    const current = String(frame - 1)
    const next = String(frame)
    budget.orderBatches('node', [
      { key: current, priority: 0, distanceSq: 1 },
      { key: next, priority: 0, distanceSq: 2 },
    ])
    expect(budget.tryStartBatch('rock', 'coast', mib)).toBe(frame === 16)
    if (frame) expect(budget.tryStartBatch('node', current, mib)).toBe(frame < 16)
    if (frame < 16) expect(budget.tryStartBatch('node', next, mib)).toBe(false)
  }
  budget.beginFrame({ ...view, epoch: { ...epoch, sequence: 3 } })
  expect(budget.tryStart('new-document')).toBe(true)
})

test('preflight leaves the ledger intact and skips collection behind a nearer producer', () => {
  const budget = new FrameWorkBudget(() => 0)
  budget.beginFrame(view)
  budget.chargeBytes(1024 ** 2)
  for (const [owner, distanceSq] of [
    ['nodes', 40 ** 2],
    ['walls', 5 ** 2],
  ] as const) {
    budget.orderBatches(owner, [{ key: 'floor', priority: 0, distanceSq }])
    expect(budget.tryStartBatch(owner, 'floor', 1)).toBe(false)
  }
  budget.beginFrame(view)
  expect(budget.canPrepareBatch('nodes', 'floor')).toBe(false)
  expect(budget.canPrepareBatch('walls', 'floor')).toBe(true)
  expect(budget.spentBytes).toBe(0)
  expect(budget.tryStartBatch('walls', 'floor', 1)).toBe(true)
  expect(budget.tryStartBatch('nodes', 'floor', 1)).toBe(true)
  expect(budget.canPrepareBatch('other', 'floor')).toBe(false)
  expect(budget.spentBytes).toBe(2)
})

test('optional first draws stay out of moving, capture and exhausted frames', () => {
  let now = 0
  const budget = new FrameWorkBudget(() => now)
  expect(budget.canPrewarm).toBe(false)
  expect(budget.beginFrame(view).canPrewarm).toBe(false)
  expect(budget.beginFrame({ ...view, moving: false, capture: true }).canPrewarm).toBe(false)
  expect(budget.beginFrame({ ...view, moving: false }).canPrewarm).toBe(true)
  now = 4
  expect(budget.canPrewarm).toBe(false)
})

test('a cold structural queue gets a turn despite earlier upload producers and yields to movement', () => {
  let now = 0
  const budget = new FrameWorkBudget(() => now)
  const cold = { ...view, moving: false, deadline: 16 }
  budget.beginFrame(cold)
  now = 5
  expect(budget.tryStart('textures')).toBe(false)
  expect(budget.tryStart('geometry')).toBe(false)
  budget.allowColdBuild()
  expect(budget.remainingMs).toBe(0)
  budget.beginFrame({ ...cold, deadline: 21 })
  expect(budget.tryStart('textures')).toBe(false)
  expect(budget.tryStart('geometry')).toBe(true)
  expect(budget.deadline).toBe(17)
  budget.allowColdBuild()
  budget.beginFrame(cold)
  expect(budget.tryStart('textures')).toBe(true)
  expect(budget.deadline).toBe(12)
  budget.allowColdBuild()
  budget.beginFrame(view)
  expect(budget.remainingMs).toBe(2)
  expect(budget.tryStartBatch('rock', 'near', 1024 ** 2)).toBe(true)
  expect(budget.tryStartBatch('rock', 'extra', 1)).toBe(false)
})

test('hydration shares 64 slices, 32 MiB and a draw reserve without carrying them into input', () => {
  const budget = new FrameWorkBudget(() => 0)
  const frame = { ...view, moving: false }
  const state = { hydrationToken: {} as object | null }
  const scene = () => state
  const mib = 1024 ** 2
  budget.beginFrame(frame)
  expect(budget.tryStartBatch('walls', 'first', mib)).toBe(true)
  expect(budget.borrowColdSlice(scene)).toBe(true)
  expect(budget.remainingMs).toBe(96)
  expect(budget.remainingBytes).toBe(31 * mib)
  for (let i = 1; i < 64; i++) expect(budget.tryStartBatch('node-batches', String(i), 1)).toBe(true)
  expect(budget.tryStartBatch('node-batches', 'tail', 1)).toBe(false)
  budget.allowColdBuild(false)
  expect(budget.requestedColdFrameMs).toBe(100)
  budget.beginFrame(frame)
  expect(budget.tryStartBatch('node-batches', 'tail', 20 * mib)).toBe(true)
  expect(budget.tryStartBatch('walls', 'second', 12 * mib)).toBe(true)
  expect(budget.tryStartBatch('walls', 'last', 1)).toBe(false)
  budget.allowColdBuild(true)
  budget.beginFrame(frame, true)
  expect(budget.borrowColdSlice(scene)).toBe(false)
  expect(budget.remainingMs).toBe(4)
  expect(budget.tryStartBatch('walls', 'last', mib)).toBe(true)
  expect(budget.remainingBytes).toBe(mib / 2)
  budget.beginFrame(frame).borrowColdSlice(scene)
  budget.allowColdBuild(true)
  state.hydrationToken = null
  expect(budget.requestedColdFrameMs).toBe(0)
  expect(budget.beginFrame(frame).coldFrame).toBe(false)
  expect(budget.borrowColdSlice(scene)).toBe(false)
})

test('tier bursts end with the cold turn and cannot revive an expired slice', () => {
  let now = 0
  const budget = new FrameWorkBudget(() => now)
  const frame = { ...view, moving: false }
  budget.beginFrame(frame).borrowColdSlice()
  for (let i = 0; i < 32; i++) expect(budget.tryAdmitInitialTier()).toBe(true)
  expect(budget.tryAdmitInitialTier()).toBe(false)
  budget.allowColdBuild(false)
  budget.beginFrame(frame)
  expect(budget.tryAdmitInitialTier()).toBe(true)
  budget.beginFrame(frame)
  expect(budget.tryAdmitInitialTier()).toBe(false)
  now = 5
  budget.borrowColdSlice()
  expect(budget.remainingMs).toBe(0)
  expect(budget.tryAdmitInitialTier()).toBe(false)
  expect(budget.tryStart('walls')).toBe(false)
})

test('stationary Walk still admits late level joins after 3 ms and reserves a missed turn', () => {
  let now = 0
  const budget = new FrameWorkBudget(() => now)
  const frame = { ...view, moving: false, deadline: 16 }
  const join = () => budget.tryStartBatch('node-batches', 'late', 1024)
  budget.beginFrame(frame, true)
  now = 3
  expect(join()).toBe(true)
  now = 5
  expect(join()).toBe(false)
  budget.beginFrame(frame, true)
  now = 10
  expect(join()).toBe(true)
  expect(budget.deadline).toBe(14)
  budget.beginFrame({ ...frame, moving: true }, true)
  expect(budget.remainingMs).toBe(2)
})
