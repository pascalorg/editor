import { afterEach, expect, test } from 'bun:test'
import { CubeRenderTarget } from 'three/webgpu'
import {
  installGpuWorkCounters,
  readGpuPipelineDiagnostics,
  readGpuWorkCounters,
  resetGpuWorkCounters,
  setGpuCaptureActive,
} from './gpu-pass-timing'
import {
  fastHash,
  gpuBufferBucket,
  isGpuCaptureActive,
  renderPipelineHash,
} from './gpu-pipeline-diagnostics'

afterEach(resetGpuWorkCounters)

const COPY_SRC = 4
const COPY_DST = 8
const INDEX = 16
const VERTEX = 32
const UNIFORM = 64
const STORAGE = 128
const INDIRECT = 256
const QUERY_RESOLVE = 512

function fakeDevice() {
  return {
    createShaderModule: (_descriptor: { code: string }) => ({}),
    createRenderPipeline: (_descriptor: unknown): unknown => ({ kind: 'sync' }),
    createRenderPipelineAsync: async (_descriptor: unknown) => ({ kind: 'async' }),
    createBuffer: (_descriptor: unknown) => ({ kind: 'buffer' }),
  }
}
type Device = ReturnType<typeof fakeDevice>

/** A new object for everything, as Three makes them, and equal state unless changed. */
function descriptor(device: Device, change: Record<string, unknown> = {}, wgsl = 'fn main() {}') {
  const code = (stage: string) => ({ code: `// ${stage}\n${wgsl}` })
  return {
    label: `renderPipeline_wall_${Math.random()}`,
    layout: {},
    vertex: {
      module: device.createShaderModule(code('vertex')),
      entryPoint: 'main',
      buffers: [{ arrayStride: 12, stepMode: 'vertex', attributes: [{ format: 'float32x3' }] }],
    },
    fragment: {
      module: device.createShaderModule(code('fragment')),
      entryPoint: 'main',
      targets: [{ format: 'rgba16float', writeMask: 15 }],
    },
    primitive: { topology: 'triangle-list', cullMode: 'back' },
    depthStencil: { format: 'depth24plus', depthCompare: 'less-equal' },
    multisample: { count: 1 },
    ...change,
  }
}

test('puts each buffer in one bucket, by its rarest usage', () => {
  const copies = COPY_SRC | COPY_DST
  const cases: [number | undefined, string][] = [
    [VERTEX | copies, 'vertex'],
    [INDEX | copies, 'index'],
    [UNIFORM | COPY_DST, 'uniform'],
    [STORAGE | VERTEX | copies, 'storage'],
    [STORAGE | INDEX | copies, 'storage'],
    [STORAGE | INDIRECT | copies, 'storage'],
    [COPY_DST | 1, 'copy'],
    [COPY_SRC | 2, 'copy'],
    [QUERY_RESOLVE | COPY_SRC, 'other'],
    [INDIRECT, 'other'],
    [0, 'other'],
    [undefined, 'other'],
  ]
  for (const [usage, bucket] of cases) expect(gpuBufferBucket(usage)).toBe(bucket as never)
})

test('breaks buffers down by usage without changing what the device returns', () => {
  const device = fakeDevice()
  installGpuWorkCounters(device)
  installGpuWorkCounters(device)
  expect(device.createBuffer({ size: 48, usage: VERTEX })).toEqual({ kind: 'buffer' })
  device.createBuffer({ size: 16, usage: VERTEX | COPY_DST })
  device.createBuffer({ size: 256, usage: UNIFORM | COPY_DST })
  device.createBuffer({ size: Number.NaN, usage: INDEX })
  const { buffersByUsage } = readGpuPipelineDiagnostics()
  expect(buffersByUsage.vertex).toEqual({ count: 2, bytes: 64, captureCount: 0, captureBytes: 0 })
  expect(buffersByUsage.uniform).toMatchObject({ count: 1, bytes: 256 })
  expect(buffersByUsage.index).toMatchObject({ count: 1, bytes: 0 })
  expect(readGpuWorkCounters().buffersCreated).toBe(4)
  // A snapshot does not follow the counters.
  device.createBuffer({ size: 4, usage: VERTEX })
  expect(buffersByUsage.vertex.count).toBe(2)
})

test('tells a rebuilt pipeline from a new one', async () => {
  const device = fakeDevice()
  installGpuWorkCounters(device)
  expect(device.createRenderPipeline(descriptor(device))).toEqual({ kind: 'sync' })
  // The same source in other modules, under another label.
  await device.createRenderPipelineAsync(descriptor(device))
  device.createRenderPipeline(descriptor(device))
  const base = descriptor(device)
  const others = [
    descriptor(device, {}, 'fn main() { }'),
    descriptor(device, { primitive: { topology: 'triangle-list', cullMode: 'none' } }),
    descriptor(device, { multisample: { count: 4 } }),
    descriptor(device, { depthStencil: { format: 'depth32float', depthCompare: 'less-equal' } }),
    descriptor(device, { fragment: { ...base.fragment, targets: [{ format: 'bgra8unorm' }] } }),
    descriptor(device, { vertex: { ...base.vertex, buffers: [] } }),
    descriptor(device, { fragment: undefined }),
  ]
  for (const other of others) device.createRenderPipeline(other)
  const { renderPipelines, duplicatePipelineHashes } = readGpuPipelineDiagnostics()
  expect(renderPipelines).toEqual({
    created: 10,
    unique: 8,
    duplicates: 2,
    sync: 9,
    async: 1,
    capture: 0,
    live: 10,
  })
  expect(duplicatePipelineHashes).toEqual([
    { hash: renderPipelineHash(base), label: expect.stringContaining('wall'), count: 3 },
  ])
  expect(readGpuWorkCounters().renderPipelines).toBe(10)
})

test('reads a descriptor before Three empties it, and forgives an empty one', () => {
  const device = fakeDevice()
  installGpuWorkCounters(device)
  for (const cullMode of ['back', 'none']) {
    const reused = descriptor(device, { primitive: { cullMode } })
    device.createRenderPipeline(reused)
    for (const key of Object.keys(reused)) delete (reused as Record<string, unknown>)[key]
  }
  device.createRenderPipeline(undefined)
  expect(readGpuPipelineDiagnostics().renderPipelines).toMatchObject({ created: 3, unique: 3 })
})

test('tags what a capture creates, by the nested switch or by its cube target', () => {
  let target: unknown = null
  const device = fakeDevice()
  installGpuWorkCounters({ backend: { device }, getRenderTarget: () => target as never })
  const create = () => {
    device.createRenderPipeline(descriptor(device))
    device.createBuffer({ size: 8, usage: UNIFORM })
  }
  create()
  setGpuCaptureActive(true)
  setGpuCaptureActive(true)
  create()
  setGpuCaptureActive(false)
  expect(isGpuCaptureActive()).toBe(true)
  create()
  setGpuCaptureActive(false)
  // One `false` too many does not swallow the next capture.
  setGpuCaptureActive(false)
  create()
  target = new CubeRenderTarget(4)
  create()
  target = null
  create()
  const { renderPipelines, buffersByUsage } = readGpuPipelineDiagnostics()
  expect(renderPipelines).toMatchObject({ created: 6, capture: 3, live: 3 })
  expect(buffersByUsage.uniform).toEqual({
    count: 6,
    bytes: 48,
    captureCount: 3,
    captureBytes: 24,
  })
  resetGpuWorkCounters()
  expect(readGpuPipelineDiagnostics().renderPipelines).toMatchObject({ created: 0, unique: 0 })
})

test('hashes close sources apart', () => {
  const hashes = new Set(Array.from({ length: 20_000 }, (_, i) => fastHash(`let a = ${i};`)))
  expect(hashes.size).toBe(20_000)
  expect(fastHash('')).toBe(fastHash(''))
})
