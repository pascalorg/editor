import { afterEach, beforeEach, expect, test } from 'bun:test'
import { BoxGeometry, Group, Mesh, PerspectiveCamera, UnsignedByteType } from 'three'
import { mrt, normalView, output, pass, vec3 } from 'three/tsl'
import { MeshStandardNodeMaterial, RenderPipeline } from 'three/webgpu'
import { registerCompiledFrameSync } from '../lib/compiled-frame-sync'
import { createRecordedRenderer } from './__tests__/gpu-recorder'
import { ViewerEngine } from './viewer-engine'

type Any = Record<string, any>

let building = 0
let now = 0
let queued: FrameRequestCallback[] = []
let stop: () => void
const raf = [globalThis.requestAnimationFrame, globalThis.cancelAnimationFrame] as const
beforeEach(() => {
  building = now = 0
  queued = []
  globalThis.requestAnimationFrame = (next) => {
    return queued.push(next)
  }
  globalThis.cancelAnimationFrame = () => {}
  stop = registerCompiledFrameSync({
    sync() {},
    settle: async () => {},
    pending: () => building,
  })
})
afterEach(() => {
  stop()
  ;[globalThis.requestAnimationFrame, globalThis.cancelAnimationFrame] = raf
})

/** The engine with three's own renderer drawing a beauty pass, on a device that only records. */
async function fixture() {
  const { gpu, renderer } = await createRecordedRenderer({ outputType: UnsignedByteType })
  const { device } = gpu
  /** The attachments of each pipeline that a frame waited for. A surface has two. */
  const waited: number[] = []
  const compiling: (() => void)[] = []
  /** The draws of each recording. */
  const recordings: number[] = []
  let replayed = 0
  const { createRenderPipeline, createCommandEncoder } = device
  device.createRenderPipeline = (descriptor: Any) => {
    waited.push(descriptor.fragment.targets.length)
    return createRenderPipeline(descriptor)
  }
  device.createRenderPipelineAsync = (descriptor: Any) => {
    const pipeline = createRenderPipeline(descriptor)
    return new Promise((resolve) => compiling.push(() => resolve(pipeline)))
  }
  device.createRenderBundleEncoder = () => {
    let draws = 0
    const encoder: Any = { finish: () => ({ draws: recordings[recordings.push(draws) - 1] }) }
    for (const name of [
      'setPipeline',
      'setBindGroup',
      'setVertexBuffer',
      'setIndexBuffer',
      'setViewport',
      'setScissorRect',
    ])
      encoder[name] = () => {}
    encoder.draw = encoder.drawIndexed = () => draws++
    return encoder
  }
  device.createCommandEncoder = () => {
    const encoder = createCommandEncoder()
    const { beginRenderPass } = encoder
    encoder.beginRenderPass = (descriptor: Any) =>
      Object.assign(beginRenderPass(descriptor), {
        executeBundles(bundles: Any[]) {
          for (const { draws } of bundles) replayed += draws
        },
      })
    return encoder
  }

  const canvas = {
    clientWidth: 16,
    clientHeight: 16,
    addEventListener() {},
    removeEventListener() {},
    getContext: () => ({}),
  }
  const engine = new ViewerEngine({
    canvas: canvas as unknown as HTMLCanvasElement,
    backend: 'webgpu',
    gpu: {
      requestAdapter: async () => ({ features: new Set(), requestDevice: async () => device }),
    } as never,
    createRenderer: () => renderer,
    inputTarget: null,
    now: () => now,
    bridgeGlobalDemand: false,
  })
  await engine.ready
  const camera = new PerspectiveCamera(50, 1, 0.1, 100)
  camera.position.z = 10
  engine.setCamera(camera)
  const floor = new Group()
  engine.scene.add(floor)
  const scenePass = pass(engine.scene, camera)
  scenePass.setMRT(mrt({ output, normal: normalView }))
  const pipeline = new RenderPipeline(renderer, scenePass.getTextureNode('output'))
  scenePass.getTextureNode('normal')
  engine.setRenderPass(() => {
    pipeline.render()
  })

  /** One browser frame, and the surfaces that its picture shows. */
  const drawn = () => {
    const { nodeFrame } = (renderer as Any)._nodes
    nodeFrame.update()
    gpu.take()
    replayed = 0
    now += 21
    for (const run of queued.splice(0)) run(now)
    return (gpu.take().commands.drawIndexed ?? 0) + replayed
  }
  let glass = false
  /** Surfaces of a program each, or panes. */
  const add = (...names: string[]) => {
    for (const name of names) {
      const material = new MeshStandardNodeMaterial({
        transparent: glass,
        opacity: glass ? 0.5 : 1,
      })
      material.userData.isGlass = glass
      material.colorNode = vec3(name.charCodeAt(0) / 256)
      floor.add(new Mesh(new BoxGeometry(), material))
    }
  }
  const compiled = async () => {
    for (const done of compiling.splice(0)) done()
    await Bun.sleep(0)
  }
  const panes = () => {
    glass = true
  }
  return { engine, drawn, add, panes, compiled, waited, compiling, recordings }
}

/** The surfaces of a scene that loads. */
const SCENE = ['a', 'b', 'c', 'd', 'e', 'f']

test('no picture of a loading scene waits for the program of a surface', async () => {
  const { engine, drawn, add, compiled, waited, compiling } = await fixture()
  try {
    building = 1
    add(...SCENE)
    for (let i = 0; i < 4; i++) expect(drawn()).toBe(0)
    expect(waited).not.toContain(2)
    expect(compiling.length).toBe(SCENE.length)
    expect(engine.initialPresentation.complete).toBe(false)

    await compiled()
    expect(drawn()).toBe(SCENE.length)
    expect(engine.initialPresentation.complete).toBe(true)
    expect(waited).not.toContain(2)
  } finally {
    await engine.dispose()
  }
})

test('a loaded scene shows an edit in the frame after it', async () => {
  const { engine, drawn, add, compiled, waited } = await fixture()
  try {
    add(...SCENE)
    for (let i = 0; i < 3; i++) drawn()
    await compiled()
    expect(drawn()).toBe(SCENE.length)
    expect(waited).not.toContain(2)

    add('g')
    expect(drawn()).toBe(SCENE.length + 1)
    expect(waited).toContain(2)
  } finally {
    await engine.dispose()
  }
})

test.each(['surface', 'pane'])(
  'a recording made during the load never keeps out a %s that comes later',
  async (kind) => {
    const { engine, drawn, add, panes, compiled, waited, recordings } = await fixture()
    try {
      if (kind === 'pane') panes()
      building = 1
      add(...SCENE)
      for (let i = 0; i < 3; i++) drawn()
      await compiled()
      drawn()
      // These share the cell of the first ones, which are recorded while they compile.
      add('g', 'h')
      for (let i = 0; i < 12; i++) expect(drawn()).toBe(SCENE.length)
      expect(recordings.length).toBeGreaterThan(0)
      expect(Math.max(...recordings)).toBeLessThanOrEqual(SCENE.length)
      expect(waited).not.toContain(2)

      await compiled()
      for (let i = 0; i < 12; i++) expect(drawn()).toBe(SCENE.length + 2)
      expect(Math.max(...recordings)).toBeGreaterThan(SCENE.length)
    } finally {
      await engine.dispose()
    }
  },
)

test('a step by hand compiles what it draws, and is whole once nothing is on its way', async () => {
  const { engine, drawn, add, compiled, waited } = await fixture()
  const { initialPresentation: presentation } = engine
  try {
    building = 1
    add(...SCENE)
    for (let i = 0; i < 3; i++) drawn()
    add('g')
    engine.step(now + 21)
    expect(waited.filter((outputs) => outputs === 2).length).toBe(1)
    expect(presentation.complete).toBe(false)

    await compiled()
    engine.step(now + 42)
    expect(presentation.complete).toBe(true)
    // The load goes on as before.
    expect(presentation.loading).toBe(true)
    add('h')
    drawn()
    expect(waited.filter((outputs) => outputs === 2).length).toBe(1)
  } finally {
    await engine.dispose()
  }
})
