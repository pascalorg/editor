import { afterEach, expect, test } from 'bun:test'
import path from 'node:path'
import { OrthographicCamera, PerspectiveCamera, RenderTarget } from 'three'
import {
  beginGpuTimingFrame,
  collectGpuFrameSamples,
  diffGpuWorkCounters,
  endGpuTimingFrame,
  enterGpuPass,
  type GpuWorkCounters,
  installGpuPassTiming,
  installGpuWorkCounters,
  leaveGpuPass,
  readGpuFrameSamples,
  readGpuPassTimes,
  readGpuWorkCounters,
  recordPerfBatchMerge,
  recordPerfBatchRebuild,
  recordPerfBatchRelease,
  resetGpuWorkCounters,
} from './gpu-pass-timing'
import type { GpuUploadBreakdown } from './gpu-upload-sources'
import { beginPerfAction, formatGpuWorkReceipt } from './perf-actions'

afterEach(() => {
  resetGpuWorkCounters()
})

function fakeRenderer(trackTimestamp: boolean) {
  const timestamps = new Map<string, number>()
  const renderer = {
    inspector: { beginRender: (_uid: string, _s: unknown, _c: unknown, _t: unknown) => {} },
    backend: { trackTimestamp, timestampQueryPool: { render: { timestamps } } },
  }
  return { renderer, timestamps }
}

const camera = new PerspectiveCamera()
const quad = new OrthographicCamera(-1, 1, 1, -1, 0, 1)
const shadowCamera = new OrthographicCamera(-20, 20, 20, -20, 0.5, 200)
const shadowMap = new RenderTarget(8, 8)
shadowMap.texture.name = 'ShadowMap'

test('splits a resolved frame into scene, shadow, outline and post passes', () => {
  const { renderer, timestamps } = fakeRenderer(true)
  expect(installGpuPassTiming(renderer)).toBe(true)
  const begin = renderer.inspector.beginRender
  const frame = (f: number, entries: Array<[string, unknown, unknown, number]>) => {
    entries.forEach(([pass, cam, target, ms], call) => {
      const uid = `r:${call}:${pass}:f${f}`
      if (pass === 'outline') {
        const previous = enterGpuPass('outline')
        begin(uid, null, cam, target)
        leaveGpuPass(previous)
      } else begin(uid, null, cam, target)
      timestamps.set(uid, ms)
    })
  }
  frame(1, [
    ['shadow', shadowCamera, shadowMap, 3],
    ['scene', camera, null, 20],
    ['outline', camera, null, 2],
    ['outline', quad, null, 1],
    ['post', quad, null, 5],
  ])
  expect(readGpuPassTimes(renderer)).toEqual({ scene: 20, shadow: 3, outline: 3, post: 5 })
  // The same resolve read again (a resolve still in flight) is not a new frame.
  expect(readGpuPassTimes(renderer)).toBeNull()
})

test('installs nothing and reads nothing without timestamp queries', () => {
  const { renderer } = fakeRenderer(false)
  const begin = renderer.inspector.beginRender
  expect(installGpuPassTiming(renderer)).toBe(false)
  expect(renderer.inspector.beginRender).toBe(begin)
  expect(readGpuPassTimes(renderer)).toBeNull()
})

function fakeGpuDevice() {
  const calls: Array<{ method: string; args: unknown[]; self: unknown }> = []
  const queue = {
    writeBuffer(...args: unknown[]) {
      calls.push({ method: 'writeBuffer', args, self: this })
    },
    writeTexture(...args: unknown[]) {
      calls.push({ method: 'writeTexture', args, self: this })
    },
    copyExternalImageToTexture(...args: unknown[]) {
      calls.push({ method: 'copyExternalImageToTexture', args, self: this })
    },
  }
  const device = {
    queue,
    createRenderPipeline(...args: unknown[]) {
      calls.push({ method: 'createRenderPipeline', args, self: this })
      return { kind: 'render-pipeline' }
    },
    async createRenderPipelineAsync(...args: unknown[]) {
      calls.push({ method: 'createRenderPipelineAsync', args, self: this })
      return { kind: 'render-pipeline-async' }
    },
    createComputePipeline(...args: unknown[]) {
      calls.push({ method: 'createComputePipeline', args, self: this })
      return { kind: 'compute-pipeline' }
    },
    async createComputePipelineAsync(...args: unknown[]) {
      calls.push({ method: 'createComputePipelineAsync', args, self: this })
      return { kind: 'compute-pipeline-async' }
    },
    createBuffer(...args: unknown[]) {
      calls.push({ method: 'createBuffer', args, self: this })
      return { kind: 'buffer' }
    },
  }
  return { device, queue, calls, renderer: { backend: { device } } }
}

test('counts WebGPU pipelines, buffers, buffer/texture uploads and preserves call semantics', async () => {
  const { device, queue, calls, renderer } = fakeGpuDevice()
  expect(installGpuWorkCounters(renderer)).toBe(true)
  // Installing a second time on the same renderer/device is idempotent and does not double-count.
  expect(installGpuWorkCounters(renderer)).toBe(true)
  expect(installGpuWorkCounters(device)).toBe(true)

  expect(device.createRenderPipeline({ label: 'sync' })).toEqual({ kind: 'render-pipeline' })
  expect(await device.createRenderPipelineAsync({ label: 'async' })).toEqual({
    kind: 'render-pipeline-async',
  })
  expect(device.createComputePipeline({ label: 'cs-sync' })).toEqual({ kind: 'compute-pipeline' })
  expect(await device.createComputePipelineAsync({ label: 'cs-async' })).toEqual({
    kind: 'compute-pipeline-async',
  })

  // Unmapped buffer creates a buffer without counting upload bytes; mappedAtCreation adds size.
  expect(device.createBuffer({ size: 256, mappedAtCreation: false })).toEqual({ kind: 'buffer' })
  expect(device.createBuffer({ size: 1024, mappedAtCreation: true })).toEqual({ kind: 'buffer' })

  // writeBuffer: TypedArray uses elements for dataOffset/size; ArrayBuffer & DataView use bytes.
  const floats = new Float32Array(20) // 80 bytes
  queue.writeBuffer('b', 0, floats) // 80
  queue.writeBuffer('b', 0, floats, 5) // (20 - 5) * 4 = 60
  queue.writeBuffer('b', 16, floats, 2, 4) // 4 * 4 = 16
  const sub = new Float32Array(floats.buffer, 8, 6) // 24 bytes
  queue.writeBuffer('b', 0, sub, 1, 3) // 3 * 4 = 12
  const ab = new ArrayBuffer(64)
  queue.writeBuffer('b', 0, ab, 16, 32) // 32
  queue.writeBuffer('b', 0, new DataView(ab, 8, 40), 4) // 36

  // writeTexture: uncompressed 2D, compressed block (rowsPerImage), and 1-row without bytesPerRow.
  queue.writeTexture(
    { texture: {} },
    new Uint8Array(1024),
    { offset: 256, bytesPerRow: 64 },
    { width: 16, height: 4, depthOrArrayLayers: 1 },
  ) // 64 * 4 = 256 (not remaining 768)
  queue.writeTexture(
    { texture: {} },
    new Uint8Array(512),
    { offset: 0, bytesPerRow: 64, rowsPerImage: 4 },
    { width: 16, height: 16, depthOrArrayLayers: 1 },
  ) // compressed 4x4 blocks: 64 * 4 = 256 (not 64 * 16)
  queue.writeTexture({ texture: {} }, new Uint8Array(32), { offset: 8 }, [8, 1, 1]) // 24

  // copyExternalImageToTexture: width * height * depth * bytesPerTexel(format).
  queue.copyExternalImageToTexture(
    { source: {} },
    { texture: { format: 'rgba8unorm' } },
    { width: 10, height: 5 },
  ) // 200
  queue.copyExternalImageToTexture(
    { source: {} },
    { texture: { format: 'rgba16float' } },
    [4, 4, 2],
  ) // 4 * 4 * 2 * 8 = 256
  queue.copyExternalImageToTexture({ source: {} }, { texture: { format: 'r8unorm' } }, [8, 4]) // 32

  expect(readGpuWorkCounters()).toEqual({
    renderPipelines: 2,
    computePipelines: 2,
    buffersCreated: 2,
    bytesUploaded: 1024 + 80 + 60 + 16 + 12 + 32 + 36 + 256 + 256 + 24 + 200 + 256 + 32,
    batchReleases: 0,
    batchMerges: 0,
    batchRebuilds: 0,
  })

  // Receiver `this` and exact argument arity are preserved.
  expect(calls[0]!.self).toBe(device)
  const firstWrite = calls.find((c) => c.method === 'writeBuffer')!
  expect(firstWrite.self).toBe(queue)
  expect(firstWrite.args).toHaveLength(3)
})

test('does nothing when ?perf is off and no WebGPU device is present', () => {
  expect(installGpuWorkCounters({ backend: {} })).toBe(false)
  expect(installGpuWorkCounters(null)).toBe(false)
  expect(beginPerfAction('drag:move', 'wall_1')).toBeNull()
  // Batch counter hooks are immediate no-ops when ?perf is off.
  recordPerfBatchRelease(3)
  recordPerfBatchMerge(5)
  recordPerfBatchRebuild(2)
  expect(readGpuWorkCounters()).toEqual({
    renderPipelines: 0,
    computePipelines: 0,
    buffersCreated: 0,
    bytesUploaded: 0,
    batchReleases: 0,
    batchMerges: 0,
    batchRebuilds: 0,
  })
})

test('tracks batch counts once active, diffs per-gesture deltas, and formats receipt suffix', () => {
  const { renderer } = fakeGpuDevice()
  expect(installGpuWorkCounters(renderer)).toBe(true)

  recordPerfBatchRelease(1)
  recordPerfBatchMerge(4)
  recordPerfBatchRebuild(1)
  const before = readGpuWorkCounters()

  recordPerfBatchRelease(2)
  recordPerfBatchMerge(6)
  recordPerfBatchRebuild(1)
  const delta = diffGpuWorkCounters(before, readGpuWorkCounters())
  expect(delta).toEqual({
    renderPipelines: 0,
    computePipelines: 0,
    buffersCreated: 0,
    bytesUploaded: 0,
    batchReleases: 2,
    batchMerges: 6,
    batchRebuilds: 1,
  })
  expect(
    formatGpuWorkReceipt({
      renderPipelines: 2,
      computePipelines: 1,
      buffersCreated: 3,
      bytesUploaded: 4096,
      batchReleases: 1,
      batchMerges: 2,
      batchRebuilds: 1,
    }),
  ).toBe('gpu: pipelines=2 compute=1 buffers=3 upload=4096B batchRel=1 batchMerge=2 batchRebuild=1')
})

test('with ?perf enabled, gesture receipts record exact per-gesture GPU work deltas and print them', () => {
  const gpuPassPath = JSON.stringify(path.resolve(import.meta.dir, 'gpu-pass-timing.ts'))
  const perfActionsPath = JSON.stringify(path.resolve(import.meta.dir, 'perf-actions.ts'))
  const perfTracksPath = JSON.stringify(path.resolve(import.meta.dir, 'perf-tracks.ts'))
  const script = `
    globalThis.window = { location: { search: '?perf' } };
    const logs = [];
    const origLog = console.log;
    console.log = (...args) => logs.push(args.join(' '));
    const timing = await import(${gpuPassPath});
    const actions = await import(${perfActionsPath});
    const tracks = await import(${perfTracksPath});
    const { observePerfFrameSubmission } = await import(${JSON.stringify(path.resolve(import.meta.dir, 'perf-pending-work.ts'))});
    globalThis.requestAnimationFrame = (callback) => { callback(performance.now()); return 1; };

    const device = {
      createRenderPipeline: () => ({}),
      createComputePipelineAsync: async () => ({}),
      createBuffer: () => ({}),
      queue: { writeBuffer: () => {} },
    };
    timing.installGpuWorkCounters({ backend: { device } });

    // Pre-gesture work (load) must not leak into the gesture receipt delta.
    device.createRenderPipeline({});
    device.createBuffer({ size: 2048, mappedAtCreation: true });
    timing.recordPerfBatchMerge(10);

    const id = actions.beginPerfAction('drag:move', 'wall_42');
    device.createRenderPipeline({});
    device.createRenderPipeline({});
    await device.createComputePipelineAsync({});
    device.createBuffer({ size: 1024, mappedAtCreation: true });
    device.queue.writeBuffer({}, 0, new Float32Array(64));
    timing.recordPerfBatchRelease(1);
    timing.recordPerfBatchMerge(2);
    timing.recordPerfBatchRebuild(1);

    actions.commitPerfAction();
    actions.notifyPerfActionFrame(0, 0);
    tracks.recordPerfSample('gpu-render', 14.5);
    observePerfFrameSubmission(performance.now(), Promise.resolve());
    await Promise.resolve();

    const [latest] = actions.readPerfActionReceipts();
    origLog(JSON.stringify({ id, latest, totals: timing.readGpuWorkCounters(), logLine: logs.at(-1) }));
  `
  const proc = Bun.spawnSync([process.execPath, '-e', script], {
    stdout: 'pipe',
    stderr: 'pipe',
  })
  expect(proc.exitCode).toBe(0)
  const payload = JSON.parse(proc.stdout.toString().trim()) as {
    id: number | null
    latest: {
      name: string
      detail: string
      outcome: string
      gpuWork: GpuWorkCounters
      gpuUploads: GpuUploadBreakdown
    }
    totals: GpuWorkCounters
    logLine: string
  }
  expect(payload.id).toBe(1)
  expect(payload.latest.name).toBe('drag:move')
  expect(payload.latest.detail).toBe('wall_42')
  expect(payload.latest.outcome).toBe('settled')
  expect(payload.latest.gpuWork).toEqual({
    renderPipelines: 2,
    computePipelines: 1,
    buffersCreated: 1,
    bytesUploaded: 1024 + 256,
    batchReleases: 1,
    batchMerges: 2,
    batchRebuilds: 1,
  })
  expect(payload.totals.renderPipelines).toBe(3)
  expect(payload.latest.gpuUploads).toEqual({
    sources: [
      { source: 'mapped buffer / unnamed', bytes: 1024, calls: 1 },
      { source: 'buffer / unnamed', bytes: 256, calls: 1 },
    ],
    otherBytes: 0,
    otherCalls: 0,
  })
  expect(JSON.parse(payload.logLine.split(' — uploads: ')[1]!.split(' — visual: ')[0]!)).toEqual(
    payload.latest.gpuUploads,
  )
  expect(payload.totals.bytesUploaded).toBe(2048 + 1024 + 256)
  expect(payload.totals.batchMerges).toBe(12)
  expect(payload.logLine).toContain(
    '— gpu: pipelines=2 compute=1 buffers=1 upload=1280B batchRel=1 batchMerge=2 batchRebuild=1',
  )
})

test('retains every complete engine frame in a resolve and attributes delayed results by submission time', () => {
  const { renderer, timestamps } = fakeRenderer(true)
  beginGpuTimingFrame(renderer, 10)
  renderer.inspector.beginRender('r:1:scene:f1', null, camera, null)
  renderer.inspector.beginRender('r:2:post:f2', null, quad, null)
  endGpuTimingFrame(renderer)
  beginGpuTimingFrame(renderer, 20)
  renderer.inspector.beginRender('r:3:scene:f3', null, camera, null)
  endGpuTimingFrame(renderer)
  timestamps.set('r:1:scene:f1', 7)
  timestamps.set('r:2:post:f2', 3)
  timestamps.set('r:3:scene:f3', 4)
  collectGpuFrameSamples(renderer)
  const samples = readGpuFrameSamples(10, 20)
  expect(samples.map((s) => [s.submittedAt, s.sumMs, s.passCount])).toEqual([
    [10, 10, 2],
    [20, 4, 1],
  ])
  collectGpuFrameSamples(renderer)
  expect(readGpuFrameSamples(10, 20)).toHaveLength(2)
  beginGpuTimingFrame(renderer, 30)
  renderer.inspector.beginRender('r:4:scene:f4', null, camera, null)
  renderer.inspector.beginRender('r:5:post:f4', null, quad, null)
  endGpuTimingFrame(renderer)
  timestamps.clear()
  timestamps.set('r:4:scene:f4', 6)
  collectGpuFrameSamples(renderer)
  expect(readGpuFrameSamples(30, 30)).toEqual([])
  timestamps.clear()
  timestamps.set('r:5:post:f4', 2)
  collectGpuFrameSamples(renderer)
  expect(readGpuFrameSamples(30, 30)[0]?.sumMs).toBe(8)
})

test('query identifiers survive Three counter resets; incomplete frames are counted and disposed', () => {
  const script = `
    globalThis.window = { location: { search: '?perf' } };
    const assert = (ok, why) => { if (!ok) throw Error(why); };
    const timing = await import('./gpu-pass-timing.ts');
    const data = new WeakMap();
    const timestamps = new Map(); const queryOffsets = new Map();
    const backend = { trackTimestamp: true, timestampQueryPool: { render: { timestamps, queryOffsets } },
      get(ctx) { let value = data.get(ctx); if (!value) data.set(ctx, value = {}); return value; },
      updateTimeStampUID(ctx) { this.get(ctx).timestampUID = 'r:1:context:f1'; } };
    const renderer = { backend, inspector: { beginRender() {} } };
    const context = {};
    const draw = time => {
      timing.beginGpuTimingFrame(renderer, time);
      backend.updateTimeStampUID(context);
      const uid = backend.get(context).timestampUID;
      renderer.inspector.beginRender(uid, {}, {}, null);
      queryOffsets.set(uid, 0);
      timing.endGpuTimingFrame(renderer);
      return uid;
    };
    const first = draw(1); const second = draw(2);
    assert(first !== second, 'Three reset collided');
    timestamps.set(first, 2); timestamps.set(second, 3); queryOffsets.clear();
    timing.collectGpuFrameSamples(renderer);
    assert(timing.readGpuFrameSamples().length === 2, 'reset lost a frame');
    draw(3); queryOffsets.clear(); timestamps.clear(); timing.collectGpuFrameSamples(renderer);
    assert(timing.gpuFrameDiagnostics().droppedFrames === 1, 'pool drop not counted');
    draw(4); assert(timing.gpuFrameDiagnostics().incompleteFrames === 1, 'incomplete not counted');
    timing.disposeGpuFrameTiming(renderer);
    assert(timing.gpuFrameDiagnostics().incompleteFrames === 0, 'dispose leaked frames');
    assert(timing.readGpuFrameSamples().length === 0, 'dispose retained frame history');
    assert(timing.classifyGpuPass({}, { texture: { name: 'PascalLayer' } }) === 'post', 'overlay charged to scene');
    assert(timing.classifyGpuPass({}, null, { material: { name: 'VSMVertical' } }) === 'shadow', 'unnamed VSM target missed');
  `
  const result = Bun.spawnSync([process.execPath, '-e', script], {
    cwd: import.meta.dir,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  if (result.exitCode !== 0) throw Error(result.stderr.toString())
})
