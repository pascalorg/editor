import { expect, test } from 'bun:test'
import {
  type AnyNodeId,
  LevelNode,
  nodeRegistry,
  RockNode,
  sceneRegistry,
  useScene,
  WallNode,
} from '@pascal-app/core'
import { SceneDocument } from '@pascal-app/core/document'
import { create } from '@react-three/test-renderer'
import { createElement } from 'react'
import { BoxGeometry, Group, Matrix4, MeshStandardMaterial, Texture } from 'three'
import { createTestEngine } from '../components/viewer/__tests__/test-engine'
import { ViewerEngineContext } from '../components/viewer/viewer-island'
import { GeometrySystem } from '../systems/geometry/geometry-system'
import { DocumentCompiler } from './compiler/document-compiler'
import { RenderCompiler } from './compiler/render-compiler'
import { mergeTemplateGeometry } from './compiler/template-batch'
import type { TemplatePart } from './compiler/types'
import { FrameWorkBudget } from './frame-work-budget'
import type { ViewRequest } from './stream-contracts'

const view: ViewRequest = {
  epoch: { epoch: 'scene', sequence: 1, generation: 1 },
  deadline: 16,
  moving: false,
  capture: false,
  pass: 'beauty',
  viewport: { width: 720, height: 480, dpr: 1 },
  projection: 'perspective',
  clipping: [0.1, 1000],
  projectionMatrix: [],
  viewMatrix: [],
}

test('only an initial stationary beauty backlog can coalesce a presentation', () => {
  const budget = new FrameWorkBudget(() => 0)
  budget.beginFrame(view).allowColdBuild(true)
  expect(budget.hydrating).toBe(true)
  budget.beginFrame(view).allowColdBuild()
  expect(budget.hydrating).toBe(false)
  for (const delta of [{ moving: true }, { capture: true }, { pass: 'xr' as const }]) {
    budget.beginFrame({ ...view, ...delta }).allowColdBuild(true)
    expect(budget.hydrating).toBe(false)
  }
})

test('startup shows the first frame, drains 560 textures and interrupts coalescing for input', async () => {
  const raf = globalThis.requestAnimationFrame,
    cancel = globalThis.cancelAnimationFrame
  let callback: FrameRequestCallback
  globalThis.requestAnimationFrame = (next) => {
    callback = next
    return 1
  }
  globalThis.cancelAnimationFrame = () => {}
  let now = 0,
    uploaded = 0,
    posts = 0
  let capture = false,
    moving = false,
    pending = true
  const scene = { hydrationToken: {} }
  const { engine, renderer } = await createTestEngine({
    now: () => now,
    bridgeGlobalDemand: false,
    captureActive: () => capture,
  })
  const materials = Array.from({ length: 560 }, () => {
    const map = new Texture({ width: 8, height: 8 } as never)
    map.needsUpdate = true
    return new MeshStandardMaterial({ map })
  })
  const tick = () => {
    now += 21
    callback(now)
  }
  try {
    Object.assign(renderer, { initTexture: () => uploaded++ })
    engine.onFrame('build', () => {
      if (moving) engine.camera.position.x++
      const budget = engine.frameBudget!
      if (pending && budget.borrowColdSlice(() => scene)) {
        budget.allowColdBuild(true)
        budget.chargeBytes(2 * 1024 ** 2)
      }
    })
    engine.onFrame('post', () => posts++)
    tick() // Seed the engine clock.
    tick()
    expect(renderer.renders).toBe(1)
    const ready = engine.prewarmMaterialTextures(materials)
    for (let i = 0; i < 9; i++) tick()
    expect(uploaded).toBe(560)
    await ready
    expect(posts).toBe(10)
    expect(renderer.renders).toBe(1)
    for (const reason of ['pointer', 'key', 'interactive']) {
      engine.requestFrame(reason)
      tick()
      expect(engine.workBudget.coldFrame).toBe(false)
    }
    expect(renderer.renders).toBe(4)
    capture = true
    tick()
    capture = false
    const release = engine.paceWalkFrames()
    tick()
    release()
    moving = true
    tick()
    moving = false
    pending = false
    tick()
    expect(renderer.renders).toBe(8)

    // On the last structural turn, the shared byte ledger can be exhausted
    // before prewarm runs. The remaining textures still get cold turns.
    const off = engine.onFrame('build', () => {
      engine.frameBudget!.borrowColdSlice(() => scene)
      engine.frameBudget!.chargeBytes(32 * 1024 ** 2)
    })
    for (const material of materials.slice(0, 68)) material.map!.needsUpdate = true
    const tail = engine.prewarmMaterialTextures(materials.slice(0, 68))
    tick()
    expect(uploaded).toBe(560)
    off()
    tick()
    expect(uploaded).toBe(624)
    expect(renderer.renders).toBe(9)
    tick()
    await tail
    expect(uploaded).toBe(628)
    expect(renderer.renders).toBe(10)
  } finally {
    await engine.dispose()
    for (const material of materials) {
      material.map?.dispose()
      material.dispose()
    }
    globalThis.requestAnimationFrame = raf
    globalThis.cancelAnimationFrame = cancel
  }
})

test('coalescing has independent frame, time and cumulative geometry bounds', () => {
  const budget = new FrameWorkBudget(() => 0)
  const skip = (time: number, bytes = 0) => {
    budget.beginFrame(view).borrowColdSlice()
    budget.allowColdBuild(true)
    budget.chargeBytes(bytes)
    return budget.deferHydrationDraw(time, 0, false)
  }
  for (let i = 0; i < 30; i++) expect(skip(i)).toBe(true)
  expect(skip(30)).toBe(false)
  expect(skip(40)).toBe(true)
  expect(skip(740)).toBe(false)
  expect(skip(750, 16 * 1024 ** 2)).toBe(true)
  expect(skip(760, 16 * 1024 ** 2)).toBe(false)
})

test('a cold structural queue consumes all 163 rock builders while the compiler builds 267 walls', async () => {
  const previous = useScene.getState()
  const restore = nodeRegistry._snapshot()
  const cancel = globalThis.cancelAnimationFrame
  const token = {}
  const level = LevelNode.parse({ height: 3 })
  const rocks = Array.from({ length: 163 }, () =>
    RockNode.parse({
      parentId: level.id,
      polygon: [
        [0, 0],
        [2, 0],
        [2, 2],
        [0, 2],
      ],
    }),
  )
  const walls = Array.from({ length: 267 }, (_, i) =>
    WallNode.parse({ parentId: level.id, start: [i * 3, 0], end: [i * 3 + 2, 0], height: 3 }),
  )
  level.children = [...walls, ...rocks].map((node) => node.id)
  const nodes = Object.fromEntries([level, ...walls, ...rocks].map((node) => [node.id, node]))
  const dirtyNodes = new Set<AnyNodeId>(rocks.map((rock) => rock.id))
  let renderer: Awaited<ReturnType<typeof create>> | undefined
  let now = 0
  const budget = new FrameWorkBudget(() => now)
  const document = new SceneDocument()
  document.load({ ...document.snapshot(), nodes, rootNodeIds: [level.id] })
  const renderCompiler = new RenderCompiler(new Group())
  const compiler = new DocumentCompiler(renderCompiler, document, {
    owns: (node) => node.type === 'wall',
    preview: () => null,
    changed: () => {},
    frameBudget: () => budget,
    hydrating: () => true,
    build: () => {
      now++
      return { primitives: [], dependencies: [] }
    },
  })
  try {
    globalThis.cancelAnimationFrame ??= () => {}
    nodeRegistry._register({
      kind: 'rock',
      schemaVersion: 1,
      geometry: () => new Group().add(new Group()),
    } as never)
    useScene.setState({ nodes, dirtyNodes, hydrationId: token, hydrationToken: token })
    for (const rock of rocks) sceneRegistry.nodes.set(rock.id, new Group())
    renderer = await create(
      createElement(
        ViewerEngineContext.Provider,
        { value: { frameBudget: budget, compiler: renderCompiler } as never },
        createElement(GeometrySystem),
      ),
    )
    budget.beginFrame(view)
    now = 5
    await renderer.advanceFrames(1, 0.016)
    expect(dirtyNodes.size).toBe(rocks.length)
    expect(budget.requestedColdFrameMs).toBe(100)
    for (let i = 0; i < 8 && (dirtyNodes.size || compiler.pendingCount); i++) {
      budget.beginFrame({ ...view, deadline: now + 100 })
      await compiler.flush()
      await renderer.advanceFrames(1, 0.016)
    }
    expect(rocks.every((rock) => sceneRegistry.nodes.get(rock.id)?.children.length)).toBe(true)
    expect(dirtyNodes.size).toBe(0)
    expect(compiler.pendingCount).toBe(0)
    expect(now).toBe(5 + walls.length)
    budget.beginFrame({ ...view, deadline: now + 100 })
    expect(budget.requestedColdFrameMs).toBe(0)
  } finally {
    await renderer?.unmount()
    compiler.dispose()
    document.dispose()
    for (const rock of rocks) sceneRegistry.nodes.delete(rock.id)
    useScene.setState(previous, true)
    restore()
    globalThis.cancelAnimationFrame = cancel
  }
})

test('a linked prototype only submits complete triangles within its source draw range', () => {
  const box = new BoxGeometry()
  const part: TemplatePart = {
    key: 'pot',
    shapeKey: 'box',
    materialKey: 'clay',
    bounds: [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5],
    localMatrix: new Matrix4().elements,
    ranges: [],
    passMask: 3,
    layerMask: 1,
    receiveShadow: true,
    renderOrder: 0,
    tier: 0,
  }
  const merge = () => mergeTemplateGeometry([part], () => box)
  try {
    box.setDrawRange(6, 6)
    const { geometry } = merge()
    expect(geometry.index?.count).toBe(6)
    expect(geometry.boundingBox?.max.x).toBe(-0.5)
    geometry.dispose()
    for (const count of [0, 2, 4]) {
      box.setDrawRange(0, count)
      expect(merge).toThrow(RangeError)
    }
    box.setDrawRange(box.index!.count, Infinity)
    expect(merge).toThrow(RangeError)
    expect(() => mergeTemplateGeometry([], () => box)).toThrow(RangeError)
  } finally {
    box.dispose()
  }
})

test('the first room snapshot may coalesce after batching without extending the build budget', () => {
  const budget = new FrameWorkBudget(() => 0)
  const scene = { hydrationToken: {} as object | null }
  budget.beginFrame(view).borrowColdSlice(() => scene)
  for (let i = 0; i < 20; i++) {
    budget.beginFrame(view).deferInitialPresentation()
    expect(budget.remainingMs).toBe(4)
    expect(budget.coldFrame).toBe(false)
    expect(budget.deferHydrationDraw(i * 25, 0, false)).toBe(true)
  }
  scene.hydrationToken = null
  expect(budget.deferHydrationDraw(500, 0, false)).toBe(false)
})

test('COLD_HYDRATING transitions irrevocably to STEADY_RUNTIME on token revocation and allows fresh documents', () => {
  const budget = new FrameWorkBudget(() => 0)
  const firstToken = {}
  const doc = { hydrationToken: firstToken as object | null, dirtyNodes: { size: 512 } }
  const read = () => doc
  expect(budget.beginFrame(view).borrowColdSlice(read)).toBe(true)
  budget.allowColdBuild(true)
  expect(budget.hydrating).toBe(true)
  expect(budget.deferHydrationDraw(10, 0, false)).toBe(true)

  // Revoke token -> irrevocable transition to STEADY_RUNTIME for this token.
  doc.hydrationToken = null
  budget.beginFrame(view)
  expect(budget.coldFrame).toBe(false)
  expect(budget.hydrating).toBe(false)
  expect(budget.requestedColdFrameMs).toBe(0)
  expect(budget.deferHydrationDraw(20, 0, false)).toBe(false)

  // Late calls (including no-doc deferInitialPresentation / allowColdBuild) cannot skip draws.
  budget.deferInitialPresentation()
  budget.allowColdBuild(true)
  expect(budget.hydrating).toBe(false)
  expect(budget.deferHydrationDraw(30, 0, false)).toBe(false)
  expect(budget.borrowColdSlice()).toBe(false)

  // Previously exited token can never re-enter even if re-supplied.
  doc.hydrationToken = firstToken
  expect(budget.borrowColdSlice(read)).toBe(false)

  // A brand-new document token re-enters COLD_HYDRATING cleanly.
  const nextToken = {}
  doc.hydrationToken = nextToken
  expect(budget.borrowColdSlice(read)).toBe(true)
  budget.allowColdBuild(true)
  expect(budget.hydrating).toBe(true)
  expect(budget.deferHydrationDraw(40, 0, false)).toBe(true)
})

test('same-document sequence bump during dirty COLD_HYDRATING preserves burst while epoch or generation change exits', () => {
  const budget = new FrameWorkBudget(() => 0)
  const doc = { hydrationToken: {} as object | null, dirtyNodes: { size: 512 } }
  expect(budget.beginFrame(view).borrowColdSlice(() => doc)).toBe(true)
  budget.allowColdBuild(true)
  expect(budget.hydrating).toBe(true)

  // Plugin/registry normalization bumps sequence without changing epoch or generation.
  const normalizedEpoch = { ...view, epoch: { ...view.epoch, sequence: 2 } }
  budget.beginFrame(normalizedEpoch)
  budget.allowColdBuild(true)
  expect(budget.coldFrame).toBe(true)
  expect(budget.hydrating).toBe(true)
  expect(budget.requestedColdFrameMs).toBe(100)
  expect(budget.deferHydrationDraw(50, 0, false)).toBe(true)

  // A genuine new document epoch or renderer generation still exits irrevocably to STEADY_RUNTIME.
  const nextDocEpoch = { ...view, epoch: { ...normalizedEpoch.epoch, epoch: 'scene-2' } }
  budget.beginFrame(nextDocEpoch)
  budget.deferInitialPresentation()
  budget.allowColdBuild(true)
  expect(budget.coldFrame).toBe(false)
  expect(budget.hydrating).toBe(false)
  expect(budget.requestedColdFrameMs).toBe(0)
  expect(budget.deferHydrationDraw(60, 0, false)).toBe(false)
})

test('dirty hydration survives auto-frame motion and >1.2s stalls up to MAX_BUILD_DEFER_MS and grants node-batches turn fairness', () => {
  let now = 0
  const budget = new FrameWorkBudget(() => now)
  const doc = { hydrationToken: {} as object | null, dirtyNodes: { size: 120 } }
  expect(budget.beginFrame(view).borrowColdSlice(() => doc)).toBe(true)
  budget.allowColdBuild(true)
  expect(budget.deferHydrationDraw(now, 0, false)).toBe(true)

  // Non-interactive auto-frame motion during dirty hydration stays in COLD_HYDRATING.
  now = 200
  expect(budget.beginFrame({ ...view, moving: true }, false).borrowColdSlice(() => doc)).toBe(true)
  budget.allowColdBuild(true)
  expect(budget.deferHydrationDraw(now, 0, false)).toBe(true)

  // Burst keeps coalescing past 400ms (no 400ms paint throttle) and survives >1.2s stalls while progressing.
  now = 450
  expect(budget.beginFrame(view).borrowColdSlice(() => doc)).toBe(true)
  budget.allowColdBuild(true)
  expect(budget.deferHydrationDraw(now, 0, false)).toBe(true)

  now = 2950
  doc.dirtyNodes.size = 110
  expect(budget.beginFrame(view).borrowColdSlice(() => doc)).toBe(true)
  budget.allowColdBuild(true)
  expect(budget.deferHydrationDraw(now, 0, false)).toBe(true)

  // Once MAX_BUILD_DEFER_MS (8000ms) elapses, presentation is allowed even while building continues.
  now = 8050
  expect(budget.beginFrame(view).borrowColdSlice(() => doc)).toBe(true)
  budget.allowColdBuild(true)
  expect(budget.deferHydrationDraw(now, 0, false)).toBe(false)

  // node-batches preflight returns false cleanly while another producer started & exhausted the frame,
  // then wins a turn after aging even if queued work sits ahead in the waiting map.
  const steadyBudget = new FrameWorkBudget(() => 0)
  steadyBudget.beginFrame(view)
  expect(steadyBudget.tryStart('queued', 0, 1)).toBe(true)
  expect(steadyBudget.isBatchTurnBlocked('node-batches')).toBe(false)
  steadyBudget.beginFrame({ ...view, deadline: 4 })
  expect(steadyBudget.tryStart('queued', 4, 0)).toBe(true)
  steadyBudget.deferBatchOwner('node-batches')
  for (let f = 0; f < 10; f++) {
    steadyBudget.beginFrame(view)
    if (!steadyBudget.isBatchTurnBlocked('node-batches')) break
    steadyBudget.deferBatchOwner('node-batches')
  }
  expect(steadyBudget.isBatchTurnBlocked('node-batches')).toBe(false)
})

test('post-dirty camera move or immediate presentation exits COLD_HYDRATING to STEADY_RUNTIME while token remains non-null', () => {
  const token = {}
  const scene = { hydrationToken: token as object | null, dirtyNodes: { size: 0 } }
  const read = () => scene

  const b1 = new FrameWorkBudget(() => 0)
  expect(b1.beginFrame(view).borrowColdSlice(read)).toBe(true)
  b1.allowColdBuild(true)
  expect(b1.hydrating).toBe(true)
  expect(b1.deferHydrationDraw(10, 0, true)).toBe(false)
  b1.beginFrame(view)
  b1.allowColdBuild(true)
  b1.deferInitialPresentation()
  expect(b1.coldFrame).toBe(false)
  expect(b1.hydrating).toBe(false)
  expect(b1.deferHydrationDraw(20, 0, false)).toBe(false)

  const b2 = new FrameWorkBudget(() => 0)
  expect(b2.beginFrame(view).borrowColdSlice(read)).toBe(true)
  b2.allowColdBuild(true)
  b2.beginFrame({ ...view, moving: true })
  b2.beginFrame(view)
  b2.allowColdBuild(true)
  b2.deferInitialPresentation()
  expect(b2.coldFrame).toBe(false)
  expect(b2.hydrating).toBe(false)
  expect(b2.deferHydrationDraw(30, 0, false)).toBe(false)
})
