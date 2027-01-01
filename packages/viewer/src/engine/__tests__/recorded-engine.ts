import { BoxGeometry, Group, Mesh, PerspectiveCamera, UnsignedByteType } from 'three'
import { mrt, normalView, output, pass, vec3 } from 'three/tsl'
import { MeshStandardNodeMaterial, RenderPipeline } from 'three/webgpu'
import { registerCompiledFrameSync } from '../../lib/compiled-frame-sync'
import { ViewerEngine } from '../viewer-engine'
import { createRecordedRenderer } from './gpu-recorder'

type Any = Record<string, any>

let queued: FrameRequestCallback[] = []
let stop = () => {}
const raf = [globalThis.requestAnimationFrame, globalThis.cancelAnimationFrame] as const

/** The clock and the frames of a browser, which only `drawn()` moves. */
export const recordedBrowser = {
  now: 0,
  /** How many parts of the scene are still being built. */
  building: 0,
  install() {
    browser.building = browser.now = 0
    queued = []
    globalThis.requestAnimationFrame = (next) => queued.push(next)
    globalThis.cancelAnimationFrame = () => {}
    stop = registerCompiledFrameSync({
      sync() {},
      settle: async () => {},
      pending: () => browser.building,
    })
  },
  restore() {
    stop()
    ;[globalThis.requestAnimationFrame, globalThis.cancelAnimationFrame] = raf
  },
}
const browser = recordedBrowser

/** The engine with three's own renderer drawing a beauty pass, on a device that only records. */
export async function recordedEngine() {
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
    now: () => browser.now,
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
    browser.now += 21
    for (const run of queued.splice(0)) run(browser.now)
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
