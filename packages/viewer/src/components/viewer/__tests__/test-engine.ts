import type { WebGPURenderer } from 'three/webgpu'
import { ViewerEngine, type ViewerEngineOptions } from '../../../engine'

/** A renderer stand-in that counts draws; enough for the engine's WebGL path. */
export function createTestRenderer() {
  const canvas = createTestCanvas()
  return {
    renders: 0,
    init: async () => {},
    render() {
      this.renders++
    },
    setSize() {},
    setPixelRatio() {},
    dispose: async () => {},
    toneMapping: 0,
    toneMappingExposure: 1,
    shadowMap: { enabled: false, type: 0 },
    info: {
      autoReset: true,
      render: { drawCalls: 0, triangles: 0 },
      memory: { geometries: 0, textures: 0, total: 0 },
      reset() {},
    },
    domElement: canvas,
  }
}

function createTestCanvas() {
  return {
    clientWidth: 800,
    clientHeight: 600,
    width: 800,
    height: 600,
    addEventListener() {},
    removeEventListener() {},
    getContext: () => ({}),
  }
}

export type TestRenderer = ReturnType<typeof createTestRenderer>

/** A `ViewerEngine` on the WebGL path with a counting renderer and no GPU; ready once `engine.ready` settles. */
export function constructTestEngine(options: Partial<ViewerEngineOptions> = {}) {
  const renderer = createTestRenderer()
  const engine = new ViewerEngine({
    canvas: renderer.domElement as unknown as HTMLCanvasElement,
    backend: 'webgl',
    gpu: null,
    probeCanvas: { getContext: () => ({}) },
    createRenderer: () => renderer as unknown as WebGPURenderer,
    inputTarget: null,
    ...options,
  })
  return { engine, renderer }
}

/** A ready test engine (see `constructTestEngine`). */
export async function createTestEngine(options: Partial<ViewerEngineOptions> = {}) {
  const created = constructTestEngine(options)
  await created.engine.ready
  return created
}
