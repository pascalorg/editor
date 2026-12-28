import type { WebGPURenderer } from 'three/webgpu'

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

const noop = () => {}
const createTestCanvas = () => ({
  clientWidth: 800,
  clientHeight: 600,
  addEventListener: noop,
  removeEventListener: noop,
  getContext: () => ({}),
})

export type TestRenderer = ReturnType<typeof createTestRenderer>

export function testEngineOptions(renderer: TestRenderer) {
  return {
    canvas: renderer.domElement as unknown as HTMLCanvasElement,
    backend: 'webgl',
    gpu: null,
    probeCanvas: { getContext: () => ({}) },
    createRenderer: () => renderer as unknown as WebGPURenderer,
    inputTarget: null,
  } as const
}
