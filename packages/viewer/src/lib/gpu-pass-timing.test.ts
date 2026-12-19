import { afterEach, expect, test } from 'bun:test'
import { OrthographicCamera, PerspectiveCamera, RenderTarget } from 'three'
import {
  beginGpuTimingFrame,
  collectGpuFrameSamples,
  endGpuTimingFrame,
  enterGpuPass,
  installGpuPassTiming,
  installGpuWorkCounters,
  leaveGpuPass,
  mergeTimestampIntervalsMs,
  readGpuFrameSamples,
  readGpuFrameSpanMs,
  readGpuPassTimes,
  readGpuWorkCounters,
  resetGpuWorkCounters,
} from './gpu-pass-timing'

afterEach(resetGpuWorkCounters)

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
const shadowMap = new RenderTarget(8, 8)
shadowMap.texture.name = 'ShadowMap'

test('splits a resolved frame into scene, shadow, outline and post passes', () => {
  const { renderer, timestamps } = fakeRenderer(true)
  expect(installGpuPassTiming(renderer)).toBe(true)
  const entries: [string, unknown, unknown, number][] = [
    ['shadow', camera, shadowMap, 3],
    ['scene', camera, null, 20],
    ['outline', camera, null, 2],
    ['outline', quad, null, 1],
    ['post', quad, null, 5],
  ]
  entries.forEach(([pass, cam, target, ms], call) => {
    const uid = `r:${call}:${pass}:f1`
    const previous = pass === 'outline' ? enterGpuPass('outline') : undefined
    renderer.inspector.beginRender(uid, null, cam, target)
    if (previous !== undefined) leaveGpuPass(previous)
    timestamps.set(uid, ms)
  })
  expect(readGpuPassTimes(renderer)).toEqual({ scene: 20, shadow: 3, outline: 3, post: 5 })
  // The same resolve read again (a resolve still in flight) is not a new frame.
  expect(readGpuPassTimes(renderer)).toBeNull()
})

test('counts pipelines, buffers and exact upload bytes, once per device', async () => {
  const queue = {
    writeBuffer(..._args: unknown[]) {},
    writeTexture(..._args: unknown[]) {},
    copyExternalImageToTexture(..._args: unknown[]) {},
  }
  const device = {
    queue,
    createRenderPipeline: (_d: unknown) => ({}),
    createComputePipelineAsync: async (_d: unknown) => ({}),
    createBuffer: (_d: unknown) => ({ kind: 'buffer' }),
  }
  expect(installGpuWorkCounters({ backend: { device } })).toBe(true)
  expect(installGpuWorkCounters(device)).toBe(true)
  device.createRenderPipeline({})
  await device.createComputePipelineAsync({})
  // Unmapped buffers upload nothing; mappedAtCreation adds their size.
  device.createBuffer({ size: 256, mappedAtCreation: false })
  expect(device.createBuffer({ size: 1024, mappedAtCreation: true })).toEqual({ kind: 'buffer' })
  // writeBuffer: typed arrays count offset/size in elements; ArrayBuffer and DataView in bytes.
  const floats = new Float32Array(20)
  const bytes = new ArrayBuffer(64)
  const writes: [unknown[], number][] = [
    [[floats], 80],
    [[floats, 5], 60],
    [[floats, 2, 4], 16],
    [[new Float32Array(floats.buffer, 8, 6), 1, 3], 12],
    [[bytes, 16, 32], 32],
    [[new DataView(bytes, 8, 40), 4], 36],
  ]
  for (const [args] of writes) queue.writeBuffer('b', 0, ...args)
  // writeTexture counts rows actually written, including compressed 4x4 block rows.
  queue.writeTexture({}, new Uint8Array(1024), { offset: 256, bytesPerRow: 64 }, [16, 4, 1])
  const block = { offset: 0, bytesPerRow: 64, rowsPerImage: 4 }
  queue.writeTexture({}, new Uint8Array(512), block, [16, 16, 1])
  queue.writeTexture({}, new Uint8Array(32), { offset: 8 }, [8, 1, 1])
  queue.copyExternalImageToTexture({}, { texture: { format: 'rgba16float' } }, [4, 4, 2])
  const writeBytes = writes.reduce((sum, [, n]) => sum + n, 0)
  expect(readGpuWorkCounters()).toMatchObject({
    renderPipelines: 1,
    computePipelines: 1,
    buffersCreated: 2,
    bytesUploaded: 1024 + writeBytes + 256 + 256 + 24 + 256,
  })
})

test('retains every complete engine frame in a resolve and attributes them by submission time', () => {
  const { renderer, timestamps } = fakeRenderer(true)
  const frame = (at: number, passes: [string, unknown][]) => {
    beginGpuTimingFrame(renderer, at)
    for (const [uid, cam] of passes) renderer.inspector.beginRender(uid, null, cam, null)
    endGpuTimingFrame(renderer)
  }
  frame(10, [
    ['r:1:scene:f1', camera],
    ['r:2:post:f2', quad],
  ])
  frame(20, [['r:3:scene:f3', camera]])
  timestamps.set('r:1:scene:f1', 7).set('r:2:post:f2', 3).set('r:3:scene:f3', 4)
  collectGpuFrameSamples(renderer)
  collectGpuFrameSamples(renderer)
  expect(readGpuFrameSamples(10, 20).map((s) => [s.submittedAt, s.sumMs, s.passCount])).toEqual([
    [10, 10, 2],
    [20, 4, 1],
  ])
  // A frame whose passes resolve in different batches is only sampled once complete.
  frame(30, [
    ['r:4:scene:f4', camera],
    ['r:5:post:f4', quad],
  ])
  timestamps.clear()
  timestamps.set('r:4:scene:f4', 6)
  collectGpuFrameSamples(renderer)
  expect(readGpuFrameSamples(30, 30)).toEqual([])
  timestamps.clear()
  timestamps.set('r:5:post:f4', 2)
  collectGpuFrameSamples(renderer)
  expect(readGpuFrameSamples(30, 30)[0]?.sumMs).toBe(8)
})

test('gesture receipts record exact per-gesture GPU work deltas, excluding load work', () => {
  const script = `
    globalThis.window = { location: { search: '?perf' } };
    console.log = () => {};
    const assert = (ok, why) => { if (!ok) throw Error(why); };
    const timing = await import('./gpu-pass-timing.ts');
    const actions = await import('./perf-actions.ts');
    const { observePerfFrameSubmission } = await import('./perf-pending-work.ts');
    globalThis.requestAnimationFrame = (callback) => { callback(performance.now()); return 1; };
    const device = { createRenderPipeline: () => ({}), createBuffer: () => ({}), queue: { writeBuffer: () => {} } };
    timing.installGpuWorkCounters({ backend: { device } });
    device.createRenderPipeline({});
    device.createBuffer({ size: 2048, mappedAtCreation: true });
    timing.recordPerfBatchMerge(10);
    actions.beginPerfAction('drag:move', 'wall_42');
    device.createRenderPipeline({});
    device.createBuffer({ size: 1024, mappedAtCreation: true });
    device.queue.writeBuffer({}, 0, new Float32Array(64));
    timing.recordPerfBatchMerge(2);
    actions.commitPerfAction();
    actions.notifyPerfActionFrame(0, 0);
    observePerfFrameSubmission(performance.now(), Promise.resolve());
    await Promise.resolve();
    const [receipt] = actions.readPerfActionReceipts();
    assert(receipt.outcome === 'settled', 'gesture did not settle');
    const w = receipt.gpuWork;
    assert(w.renderPipelines === 1 && w.bytesUploaded === 1280 && w.batchMerges === 2, JSON.stringify(w));
    const sources = receipt.gpuUploads.sources.map((s) => s.source + '=' + s.bytes).join();
    assert(sources === 'mapped buffer / unnamed=1024,buffer / unnamed=256', sources);
  `
  const result = Bun.spawnSync([process.execPath, '-e', script], {
    cwd: import.meta.dir,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  if (result.exitCode !== 0) throw Error(result.stderr.toString())
})

test('merges overlapping GPU timestamp intervals via lazy WebGPU query pool capture', async () => {
  expect(
    mergeTimestampIntervalsMs([
      [BigInt(0), BigInt(5_000_000)],
      [BigInt(2_000_000), BigInt(7_000_000)],
      [BigInt(10_000_000), BigInt(12_000_000)],
      [BigInt(5_000_000), BigInt(5_000_000)],
    ]),
  ).toBeCloseTo(9, 4)

  const timestamps = new Map<string, number>()
  const renderer = {
    inspector: { beginRender: (_uid: string, _s: unknown, _c: unknown, _t: unknown) => {} },
    backend: {
      trackTimestamp: true,
      timestampQueryPool: {} as { render?: any },
    },
  }
  expect(installGpuPassTiming(renderer)).toBe(true)

  // Pool created lazily after installGpuPassTiming (like WebGPURenderer on first render).
  const queryOffsets = new Map<string, number>()
  const rawBuffer = new BigUint64Array(64)
  const pool = {
    timestamps,
    queryOffsets,
    resultBuffer: {
      getMappedRange: () => rawBuffer.buffer,
    },
    async _resolveQueries() {
      const currentOffsets = new Map(this.queryOffsets)
      this.queryOffsets.clear()
      const times = new BigUint64Array(this.resultBuffer.getMappedRange())
      this.timestamps.clear()
      let total = 0
      for (const [uid, baseOffset] of currentOffsets) {
        const ms = Number(times[baseOffset + 1]! - times[baseOffset]!) / 1e6
        this.timestamps.set(uid, ms)
        total += ms
      }
      return total
    },
  }
  renderer.backend.timestampQueryPool.render = pool

  beginGpuTimingFrame(renderer, 100)
  // Scene pass: [0ms, 6.71ms]
  renderer.inspector.beginRender('r:0:scene:f1', null, camera, null)
  rawBuffer[0] = BigInt(1_000_000_000)
  rawBuffer[1] = BigInt(1_006_710_000)
  queryOffsets.set('r:0:scene:f1', 0)

  // 12 overlapping bloom passes spanning [10ms, 17.63ms] whose raw sum is ~71.75ms
  const bloomUids = Array.from({ length: 12 }, (_, i) => `r:${i + 1}:post:f1`)
  const startsNs = [
    1_010_000_000, 1_010_050_000, 1_010_100_000, 1_010_150_000, 1_010_200_000, 1_010_250_000,
    1_010_300_000, 1_010_350_000, 1_010_400_000, 1_010_450_000, 1_011_000_000, 1_012_000_000,
  ]
  const endsNs = [
    1_016_000_000, 1_016_100_000, 1_016_200_000, 1_016_300_000, 1_016_400_000, 1_016_500_000,
    1_016_600_000, 1_016_700_000, 1_016_800_000, 1_017_000_000, 1_017_300_000, 1_017_630_000,
  ]
  bloomUids.forEach((uid, idx) => {
    renderer.inspector.beginRender(uid, null, quad, null)
    const offset = (idx + 1) * 2
    rawBuffer[offset] = BigInt(startsNs[idx]!)
    rawBuffer[offset + 1] = BigInt(endsNs[idx]!)
    queryOffsets.set(uid, offset)
  })
  endGpuTimingFrame(renderer)

  const rawResolvedSum = await pool._resolveQueries()
  expect(rawResolvedSum).toBeGreaterThan(75)

  const passSpans = readGpuPassTimes(renderer)
  expect(passSpans?.scene).toBeCloseTo(6.71, 3)
  expect(passSpans?.post).toBeCloseTo(7.63, 3)
  expect(readGpuFrameSpanMs(renderer)).toBeCloseTo(14.34, 3)

  collectGpuFrameSamples(renderer)
  const samples = readGpuFrameSamples(100, 100)
  expect(samples).toHaveLength(1)
  expect(samples[0]!.sumMs).toBeGreaterThan(75)
  expect(samples[0]!.spanMs).toBeCloseTo(14.34, 3)
  expect(samples[0]!.spans?.post).toBeCloseTo(7.63, 3)
})
