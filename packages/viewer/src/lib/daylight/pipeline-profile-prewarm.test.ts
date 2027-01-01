import { afterEach, expect, spyOn, test } from 'bun:test'
import {
  BatchedMesh,
  BoxGeometry,
  type BufferAttribute,
  Color,
  Layers,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  type Object3D,
  RenderTarget,
  SpotLight,
} from 'three'
import { context, mrt, normalView, output, velocity } from 'three/tsl'
import {
  type Arm,
  type Arms,
  createSettledArms,
  drawBoth,
} from '../../engine/__tests__/retained-arms'
import {
  bake,
  type RetainedWorld,
  retainedWorld,
  STILL,
} from '../../engine/__tests__/retained-world'
import useViewer from '../../store/use-viewer'
import { shareBatchBuilds } from '../shared-batch-builds'
import { packNormalToRGB } from '../tsl-compat'
import {
  type PipelineProfilePrewarm,
  pipelinePrewarmRequested,
  startPipelineProfilePrewarm,
} from './pipeline-profile-prewarm'
import { proxyGeometry } from './prewarm-proxy'
import { bakedStorey, hiddenStorey, interleavedTriangle } from './prewarm-storey.fixture'
import { type BeautyScenePass, registerRoomShadowSpots } from './room-shadow-lighting'

type Any = Record<string, any>
type RoomWorld = RetainedWorld & { spots: SpotLight[] }
type RoomArm = Arm<RoomWorld>

let arms: Arms<RoomWorld>
let prewarm: PipelineProfilePrewarm | null = null

afterEach(async () => {
  await prewarm?.dispose()
  prewarm = null
  arms?.retained.controller.dispose()
})

/** The world of the retained draws with the three spots of a room, seen from outside. */
function roomWorld(change?: (world: RoomWorld) => void): RoomWorld {
  const world = retainedWorld()
  const spots = [0, 1, 2].map((slot) => {
    const spot = new SpotLight(0xffffff, 3)
    spot.position.set(slot, 3, 1)
    spot.castShadow = true
    spot.visible = false
    return spot
  })
  world.scene.add(...spots)
  registerRoomShadowSpots(world.scene, spots)
  const room = { ...world, spots }
  change?.(room)
  return room
}

function enterRoom(world: RoomWorld): void {
  world.lighting = 1
  for (const spot of world.spots) spot.visible = true
}

function leaveRoom(world: RoomWorld): void {
  world.lighting = 0
  for (const spot of world.spots) spot.visible = false
}

/** Every buffer of a live render object with its bytes, and what else a replay relies on. */
function liveState({ renderer }: RoomArm) {
  const { _objects, _pipelines, backend } = renderer as Any
  return [..._objects._renderObjects].map((draw: Any) => ({
    draw,
    pipeline: draw.pipeline,
    native: backend.get(draw.pipeline).pipeline,
    cached: _pipelines.caches.get(draw.pipeline.cacheKey),
    state: draw._nodeBuilderState,
    geometry: draw.geometry,
    version: draw.version,
    groups: draw._bindings.map((group: Any) => ({
      group,
      native: backend.get(group).group,
      buffers: group.bindings
        .filter((binding: Any) => binding.isUniformBuffer)
        .map((binding: Any) => ({
          binding,
          native: backend.get(binding).buffer,
          bytes: backend.get(binding).buffer?.bytes.slice(),
        })),
    })),
  }))
}

type Gate = { hold: boolean; requested: number; release(): void }

/** Pipelines asked for with a promise, which the recorder leaves out. Can hold them back. */
function acceptAsyncPipelines({ gpu }: RoomArm): Gate {
  const waiting: (() => void)[] = []
  const gate: Gate = {
    hold: false,
    requested: 0,
    release() {
      gate.hold = false
      for (const resolve of waiting.splice(0)) resolve()
    },
  }
  const { createRenderPipeline } = gpu.device
  gpu.device.createRenderPipelineAsync = (descriptor: Any) => {
    gate.requested++
    const { calls } = gpu
    const pipeline = createRenderPipeline(descriptor)
    calls.createRenderPipeline!--
    if (!gate.hold) return Promise.resolve(pipeline)
    return new Promise((resolve) => waiting.push(() => resolve(pipeline)))
  }
  return gate
}

/** Frames that say to be `ms` apart, whatever they are. */
function frames(ms = 16.7) {
  let time = 0
  return (callback: (time: number) => void) =>
    setTimeout(() => {
      time += ms
      callback(time)
    }, 0)
}

function start(
  arm: RoomArm,
  options: {
    search?: string
    isIdle?: () => boolean
    pass?: Partial<BeautyScenePass>
    frameMs?: number
  } = {},
) {
  const { world, renderer } = arm
  const lightings = (arm as unknown as { lightings: unknown[] }).lightings
  const scenePass = {
    renderTarget: world.target,
    getMRT: () => null,
    lighting: null,
    hasDualRoomLighting: () => true,
    getLightingProfile: (profile) => lightings[profile === 'indoor' ? 1 : 0],
    getPassContextNode: () => renderer.contextNode,
    getLiveRenderState: () => ({
      rendered: true,
      callDepth: 0,
      toneMapping: renderer.toneMapping,
      outputColorSpace: renderer.outputColorSpace,
    }),
    ...options.pass,
  } as BeautyScenePass
  prewarm = startPipelineProfilePrewarm({
    renderer,
    scene: world.scene,
    camera: world.camera,
    scenePass,
    layers: new Layers(),
    search: options.search ?? '?prewarm=1',
    isIdle: options.isIdle ?? (() => true),
    requestFrame: frames(options.frameMs),
  })
  return prewarm
}

const setup = async (change?: (world: RoomWorld) => void, prepare?: (renderer: Any) => void) => {
  arms = await createSettledArms(() => roomWorld(change), prepare)
  return acceptAsyncPipelines(arms.retained)
}

test('only `?prewarm=1` starts it, on a WebGPU pass with two lightings', async () => {
  expect(pipelinePrewarmRequested('?perf=1&prewarm=1')).toBe(true)
  for (const search of ['', '?prewarm', '?prewarm=0', '?perf=1'])
    expect(pipelinePrewarmRequested(search)).toBe(false)
  await setup()
  const { retained } = arms
  expect(start(retained, { search: '?perf=1' })).toBeNull()
  expect(start(retained, { pass: { hasDualRoomLighting: () => false } })).toBeNull()
  const { backend } = retained.renderer as Any
  backend.isWebGPUBackend = false
  expect(start(retained)).toBeNull()
  backend.isWebGPUBackend = true
  expect(start(retained)).not.toBeNull()
})

test('leaves every live draw, uniform byte and kept command as it was', async () => {
  const gate = await setup()
  const { retained } = arms
  const { renderer, gpu, world } = retained
  expect(drawBoth(arms)).toEqual(STILL)
  const before = liveState(retained)
  const clock = { ...renderer._nodes.nodeFrame }
  const { era } = retained.controller
  gpu.take()
  const created: string[] = []
  for (const key of ['createBuffer', 'createTexture', 'createBindGroup', 'createCommandEncoder']) {
    const original = gpu.device[key]
    gpu.device[key] = (...args: unknown[]) => {
      created.push(key)
      return original(...args)
    }
  }

  const compiled = await start(retained)!.run()

  expect(compiled).toBeGreaterThan(5)
  expect(gate.requested).toBe(compiled)
  // Nothing was written, bound or submitted.
  expect(created).toEqual([])
  expect(gpu.take()).toEqual({ submissions: [], commands: {}, calls: { createRenderPipeline: 0 } })
  for (const { draw, pipeline, native, cached, state, geometry, version, groups } of before) {
    expect(renderer._objects._renderObjects.has(draw)).toBe(true)
    expect(draw.pipeline).toBe(pipeline)
    expect(draw.geometry).toBe(geometry)
    expect(draw.version).toBe(version)
    expect(draw._nodeBuilderState).toBe(state)
    expect(renderer.backend.get(pipeline).pipeline).toBe(native)
    expect(renderer._pipelines.caches.get(pipeline.cacheKey)).toBe(cached)
    expect(draw._bindings.length).toBe(groups.length)
    groups.forEach(({ group, native, buffers }: Any, g: number) => {
      expect(draw._bindings[g]).toBe(group)
      expect(renderer.backend.get(group).group).toBe(native)
      for (const { binding, native: buffer, bytes } of buffers) {
        expect(renderer.backend.get(binding).buffer).toBe(buffer)
        expect(buffer?.bytes).toEqual(bytes)
      }
    })
  }
  expect({ ...renderer._nodes.nodeFrame }).toEqual(clock)
  expect(retained.controller.era).toBe(era)
  // No live mesh or scene is in a render object of the prewarm.
  for (const twin of renderer._objects._renderObjects as Set<Any>) {
    if (before.some(({ draw }) => draw === twin)) continue
    expect(twin.scene).not.toBe(world.scene)
    world.scene.traverse((object) => expect(twin.object).not.toBe(object))
  }
  // The kept draws are all submitted again, with the bytes that plain Three draws with.
  expect(drawBoth(arms)).toEqual(STILL)
  expect(
    drawBoth(arms, (w) => {
      w.camera.position.x += 0.2
      w.camera.updateMatrixWorld()
      w.sun.intensity = 1.2
    }).replayed,
  ).toBe(STILL.replayed)
})

/** The pipelines that the beauty pass of `arm` makes from now on, by mesh and side. */
function beautyPipelines(arm: RoomArm): string[] {
  const { backend } = arm.renderer as Any
  const labels: string[] = []
  const original = backend.createRenderPipeline.bind(backend)
  backend.createRenderPipeline = (draw: Any, promises: unknown) => {
    if (draw.context.renderTarget === arm.world.target && draw.scene === arm.world.scene)
      labels.push(`${draw.object.isBatchedMesh ? 'Batch' : 'Mesh'} side ${draw.material.side}`)
    return original(draw, promises)
  }
  return labels
}

test('the draws of the other lighting find their pipelines and builds, both ways', async () => {
  await setup()
  const { stock, retained } = arms
  expect(await start(retained)!.run()).toBeGreaterThan(5)
  expect(prewarm!.stats).toMatchObject({ mismatched: 0, failed: 0, superseded: 0 })
  const { _nodes: nodes } = retained.renderer as Any
  const builds: string[] = []
  const createBuilder = nodes._createNodeBuilder.bind(nodes)
  nodes._createNodeBuilder = (draw: Any, material: unknown) => {
    if (draw.scene === retained.world.scene && !draw.material.isShadowPassMaterial)
      builds.push(draw.object.type)
    return createBuilder(draw, material)
  }
  const expected = beautyPipelines(stock)
  const compiled = beautyPipelines(retained)
  drawBoth(arms, enterRoom)
  expect(expected.length).toBeGreaterThan(8)
  // The back of the pane too, which Three draws in two passes. The unlit lines need nothing.
  expect(compiled).toEqual([])
  expect(builds.sort()).toEqual(['LineSegments', 'Mesh'])
  // The pictures stay those of plain Three from then on, whatever the lighting.
  drawBoth(arms)
  drawBoth(arms, leaveRoom)
  drawBoth(arms)
  expect(drawBoth(arms)).toEqual(STILL)
})

test('indoors, it is the outside that is compiled', async () => {
  arms = await createSettledArms(() => roomWorld(enterRoom))
  acceptAsyncPipelines(arms.retained)
  await start(arms.retained)!.run()
  expect(prewarm!.stats.compiled.exterior).toBeGreaterThan(5)
  expect(prewarm!.stats.compiled.indoor).toBe(0)
  const compiled = beautyPipelines(arms.retained)
  drawBoth(arms, leaveRoom)
  expect(compiled.length).toBeLessThan(3)
})

test('covers the targets, context and meshes of the daylight pass', async () => {
  const outputs = mrt({ output, normal: packNormalToRGB(normalView), velocity })
  const pass = context({ getAO: (ao: unknown) => ao })
  const batched = (world: RoomWorld) => {
    const target = new RenderTarget(16, 16, { count: 3 })
    for (const [i, name] of ['output', 'normal', 'velocity'].entries())
      target.textures[i]!.name = name
    world.target = target
    const material = new MeshStandardMaterial({ name: 'page' })
    for (const color of [false, true]) {
      const page = new BatchedMesh(2, 100, 200, material)
      const box = page.addGeometry(new BoxGeometry())
      for (let i = 0; i < 2; i++) {
        const id = page.addInstance(box)
        page.setMatrixAt(id, new Matrix4().makeTranslation(i, 2, -2))
        if (color) page.setColorAt(id, new Color(i, 1, 0))
      }
      world.scene.add(bake(page))
    }
    const mirrored = new Mesh(new BoxGeometry(), material)
    mirrored.scale.x = -1
    world.scene.add(bake(mirrored))
    world.scene.add(bake(new Mesh(interleavedTriangle(), new MeshStandardMaterial())))
  }
  await setup(batched, (renderer) => {
    shareBatchBuilds(renderer)
    renderer.setMRT(outputs)
    renderer.contextNode = pass
  })
  await start(arms.retained, { pass: { getMRT: () => outputs } })!.run()
  expect(prewarm!.stats).toMatchObject({ mismatched: 0, failed: 0 })
  const expected = beautyPipelines(arms.stock)
  const compiled = beautyPipelines(arms.retained)
  drawBoth(arms, enterRoom)
  expect(expected.filter((label) => label.startsWith('Batch')).length).toBe(2)
  expect(compiled).toEqual([])
})

test('warms what is hidden for both lightings, and leaves it hidden', async () => {
  const storeys: ReturnType<typeof hiddenStorey>[] = []
  await setup((world) => storeys.push(hiddenStorey(world)), shareBatchBuilds)
  const { stock, retained } = arms
  const { objects, standIn } = storeys[1]!
  retained.world.scene.add(standIn)
  const look = () =>
    objects.map((object) => [object.visible, object.layers.mask, (object as Any).count])
  const before = look()
  const live = liveState(retained)
  await start(retained)!.run()
  retained.world.scene.remove(standIn)
  // The mesh, the two sides of the pane, the instances, the page and the culled mesh.
  expect(prewarm!.stats).toMatchObject({ undrawn: 12, mismatched: 0, failed: 0 })
  expect(prewarm!.stats.compiled.exterior).toBe(6)
  expect(look()).toEqual(before)
  expect(standIn.children.length).toBe(1)
  live.forEach(({ draw, state, groups }) => {
    expect(draw._nodeBuilderState).toBe(state)
    for (const { group, buffers } of groups) {
      expect(draw._bindings).toContain(group)
      for (const { binding, bytes } of buffers)
        expect((retained.renderer as Any).backend.get(binding).buffer?.bytes).toEqual(bytes)
    }
  })
  expect(drawBoth(arms)).toEqual(STILL)
  const expected = beautyPipelines(stock)
  const compiled = beautyPipelines(retained)
  for (const { show } of storeys) show()
  drawBoth(arms)
  expect(expected.length).toBe(6)
  drawBoth(arms, enterRoom)
  expect(expected.length).toBeGreaterThan(20)
  expect(compiled).toEqual([])
})

test('warms the merged and the pooled draws that a baked storey is made of', async () => {
  // What `StaticRenderScene` draws has no parent.
  const draw = (scene: Object3D, mesh: Object3D) => void scene.children.push(bake(mesh))
  const storeys: ReturnType<typeof bakedStorey>[] = []
  await setup(({ scene, opaque }) => {
    draw(scene, new Mesh(new BoxGeometry(), opaque[0]))
    storeys.push(bakedStorey(scene))
  })
  const { stock, retained } = arms
  await start(retained)!.run()
  expect(prewarm!.stats).toMatchObject({ mismatched: 0, failed: 0 })
  const expected = beautyPipelines(stock)
  const compiled = beautyPipelines(retained)
  ;[stock, retained].forEach(({ world }, i) => {
    for (const mesh of storeys[i]!.bake()) draw(world.scene, mesh)
  })
  drawBoth(arms)
  expect(expected.length).toBe(2)
  drawBoth(arms, enterRoom)
  expect(compiled).toEqual([])
})

test('keeps what it has compiled when the lights change under its work', async () => {
  const gate = await setup((world) => void hiddenStorey(world), shareBatchBuilds)
  const { retained } = arms
  const running = start(retained)!
  let count = 0
  for (const [enough, change] of [
    [3, enterRoom],
    [6, leaveRoom],
    [9, enterRoom],
  ] as const) {
    const run = running.run()
    while (gate.requested < enough) await Bun.sleep(1)
    drawBoth(arms, change)
    count += await run
    // It was stopped before the end, and nothing was lost.
    expect(count).toBeGreaterThanOrEqual(enough - 2)
  }
  count += await running.run()
  const { compiled, superseded } = running.stats
  expect(compiled.exterior + compiled.indoor).toBe(count)
  // None was asked for twice.
  expect(gate.requested).toBe(count + superseded)
  for (const change of [leaveRoom, enterRoom]) {
    drawBoth(arms, change)
    expect(await running.run()).toBe(0)
  }
  expect(gate.requested).toBe(count + superseded)
})

test('a drag holds the work back, even with short frames', async () => {
  const gate = await setup()
  useViewer.setState({ cameraDragging: true })
  let still = false
  const run = start(arms.retained, { isIdle: () => still, frameMs: 8 })!.run()
  await Bun.sleep(100)
  expect(gate.requested).toBe(0)
  useViewer.setState({ cameraDragging: false })
  still = true
  expect(await run).toBeGreaterThan(5)
})

test('compiles each variant once, however many meshes draw it', async () => {
  const gate = await setup()
  const running = start(arms.retained)!
  const compiled = await running.run()
  expect(gate.requested).toBe(compiled)
  expect(await running.run()).toBe(0)
  // Another mesh with a known material and layout asks for nothing, a new material does.
  drawBoth(arms, ({ scene, opaque }) => scene.add(bake(new Mesh(new BoxGeometry(), opaque[0]))))
  expect(await running.run()).toBe(0)
  drawBoth(arms, ({ scene }) => {
    const material = new MeshStandardMaterial({ alphaTest: 0.5 })
    scene.add(...[0, 1].map(() => bake(new Mesh(new BoxGeometry(), material))))
  })
  expect(await running.run()).toBe(1)
  expect(gate.requested).toBe(compiled + 1)
})

test('waits for the camera to rest, and stops when the lighting changes', async () => {
  const gate = await setup()
  let still = false
  // Frames this long leave a moving view no time to spare.
  const running = start(arms.retained, { isIdle: () => still, frameMs: 33 })!
  const run = running.run()
  await Bun.sleep(150)
  expect(gate.requested).toBe(0)
  still = true
  while (gate.requested < 2) await Bun.sleep(5)
  still = false
  await Bun.sleep(60)
  const paused = gate.requested
  await Bun.sleep(200)
  expect(gate.requested).toBe(paused)
  enterRoom(arms.retained.world)
  still = true
  await run
  expect(gate.requested).toBe(paused)
  leaveRoom(arms.retained.world)
})

/** What the renderer holds for `arm` besides its live draws. */
const holdings = ({ renderer }: RoomArm) => {
  const { _objects, _nodes, _pipelines } = renderer as Any
  return {
    draws: _objects._renderObjects.size,
    builds: _nodes.nodeBuilderCache.size,
    pipelines: _pipelines.caches.size,
    vertex: _pipelines.programs.vertex.size,
    fragment: _pipelines.programs.fragment.size,
  }
}

test('disposed during a yield, it leaves nothing behind', async () => {
  const gate = await setup()
  const { retained } = arms
  const before = holdings(retained)
  // While it waits for the driver.
  let running = start(retained)!
  gate.hold = true
  let run = running.run()
  while (!gate.requested) await Bun.sleep(5)
  const pending = running.dispose()
  expect(pending).not.toBeNull()
  gate.release()
  await pending
  expect(await run).toBe(0)
  expect(holdings(retained)).toEqual(before)
  // While it waits for the camera.
  running = start(retained, { isIdle: () => false, frameMs: 33 })!
  run = running.run()
  await Bun.sleep(20)
  await running.dispose()
  expect(await run).toBe(0)
  // After it has published.
  running = start(retained)!
  await running.run()
  expect(holdings(retained).draws).toBeGreaterThan(before.draws)
  expect(running.dispose()).toBeNull()
  expect(holdings(retained)).toEqual(before)
  expect(await running.run()).toBe(0)
  expect(drawBoth(arms)).toEqual(STILL)
})

test('a live draw never waits for a pipeline in flight, nor loses its own to it', async () => {
  const gate = await setup()
  const { retained } = arms
  const running = start(retained)!
  gate.hold = true
  const run = running.run()
  while (!gate.requested) await Bun.sleep(5)
  // Three would leave out the draws of a pipeline that is not ready: the pictures would differ.
  drawBoth(arms, enterRoom)
  gate.release()
  await run
  expect(running.stats.superseded).toBe(1)
  await running.dispose()
  const { _objects, _pipelines } = retained.renderer as Any
  for (const { pipeline } of _objects._renderObjects)
    expect(_pipelines.caches.get(pipeline.cacheKey)).toBe(pipeline)
  drawBoth(arms)
})

test('a failed build or a disposed material publishes nothing', async () => {
  const gate = await setup()
  const { retained } = arms
  const { _nodes: nodes } = retained.renderer as Any
  const before = holdings(retained)
  const createBuilder = nodes._createNodeBuilder.bind(nodes)
  nodes._createNodeBuilder = (draw: Any, material: unknown) => {
    const builder = createBuilder(draw, material)
    builder.buildAsync = async () => {
      throw new Error('no build')
    }
    return builder
  }
  const warn = spyOn(console, 'warn').mockImplementation(() => {})
  let running = start(retained)!
  expect(await running.run()).toBe(0)
  expect(running.stats.failed).toBeGreaterThan(5)
  expect(warn).toHaveBeenCalledTimes(running.stats.failed)
  warn.mockRestore()
  await running.dispose()
  expect(holdings(retained)).toEqual(before)
  nodes._createNodeBuilder = createBuilder

  running = start(retained)!
  gate.hold = true
  const run = running.run()
  while (!gate.requested) await Bun.sleep(5)
  for (const material of retained.world.opaque) material.dispose()
  gate.release()
  await run
  await running.dispose()
  for (const material of arms.stock.world.opaque) material.dispose()
  drawBoth(arms)
})

test('a proxy keeps the layout of its geometry and none of its data', () => {
  const box = new BoxGeometry(2, 2, 2, 8, 8, 8)
  const proxy = proxyGeometry(box)
  for (const [name, attribute] of Object.entries(box.attributes)) {
    const copy = proxy.attributes[name] as BufferAttribute
    expect(copy).not.toBe(attribute)
    expect(copy.array.constructor).toBe(attribute.array.constructor)
    expect([copy.itemSize, copy.normalized, copy.count]).toEqual([
      attribute.itemSize,
      attribute.normalized,
      3,
    ])
  }
  const { position, normal } = proxyGeometry(interleavedTriangle()).attributes as Any
  expect(position.data).toBe(normal.data)
  expect([position.data.stride, position.offset, normal.offset]).toEqual([6, 0, 3])
})
