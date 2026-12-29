import { expect, test } from 'bun:test'
import {
  beginGpuComputeFrame,
  classifyGpuComputePass,
  collectGpuComputeSamples,
  disposeGpuComputeTiming,
  endGpuComputeFrame,
  enterGpuComputePass,
  installGpuComputeTiming,
  leaveGpuComputePass,
  readGpuComputeFrameSamples,
  readGpuComputeTotals,
} from './gpu-compute-timing'

function fakeComputeRenderer(trackTimestamp: boolean) {
  const timestamps = new Map<string, number>()
  const intervals = new Map<string, readonly [bigint, bigint]>()
  const renderer = {
    info: { frame: 1 },
    inspector: { beginCompute: (_uid: string, _nodes: unknown) => {} },
    backend: {
      trackTimestamp,
      timestampQueryPool: { compute: { timestamps, intervals } },
    },
  }
  return { renderer, timestamps, intervals }
}

test('classifies compute dispatches by explicit label, userData, and node name', () => {
  expect(classifyGpuComputePass({ name: 'ultra-sdf-bake' })).toBe('bake')
  expect(classifyGpuComputePass({ name: 'sdfInjectRadiance' })).toBe('inject')
  expect(classifyGpuComputePass({ name: 'radiancePrefilterMip' })).toBe('prefilter')
  expect(classifyGpuComputePass({ name: 'coneTracePass' })).toBe('trace')
  expect(classifyGpuComputePass({ name: 'roomGiGridDispatch' })).toBe('gi')
  expect(classifyGpuComputePass({ userData: { gpuPassLabel: 'trace' }, name: 'x' })).toBe('trace')
  expect(classifyGpuComputePass({ name: 'miscCompute' })).toBe('other')

  const prev = enterGpuComputePass('inject')
  try {
    expect(classifyGpuComputePass({ name: 'miscCompute' })).toBe('inject')
  } finally {
    leaveGpuComputePass(prev)
  }
})

test('records per-frame and standalone compute timestamps with merged interval spans', () => {
  const { renderer, timestamps, intervals } = fakeComputeRenderer(true)
  expect(installGpuComputeTiming(renderer)).toBe(true)

  try {
    renderer.info.frame = 42
    beginGpuComputeFrame(renderer, 100)
    renderer.inspector.beginCompute('c:1:f42', { name: 'ultra-sdf-bake' })
    renderer.inspector.beginCompute('c:2:f42', { name: 'sdf-inject' })
    renderer.inspector.beginCompute('c:3:f42', { name: 'sdf-prefilter' })
    endGpuComputeFrame(renderer, 100)

    // Overlapping GPU intervals: [0, 1.0ms], [0.5ms, 2.0ms], [2.5ms, 3.0ms] -> union = 2.5ms, sum = 3.0ms
    timestamps.set('c:1:f42', 1.0).set('c:2:f42', 1.5).set('c:3:f42', 0.5)
    intervals
      .set('c:1:f42', [BigInt(0), BigInt(1_000_000)])
      .set('c:2:f42', [BigInt(500_000), BigInt(2_000_000)])
      .set('c:3:f42', [BigInt(2_500_000), BigInt(3_000_000)])

    collectGpuComputeSamples(renderer)
    const samples = readGpuComputeFrameSamples(90, 110)
    expect(samples).toHaveLength(1)
    expect(samples[0]!.renderFrameId).toBe(42)
    expect(samples[0]!.standalone).toBe(false)
    expect(samples[0]!.passes).toEqual({
      bake: 1.0,
      inject: 1.5,
      prefilter: 0.5,
      trace: 0,
      gi: 0,
      other: 0,
    })
    expect(samples[0]!.sumMs).toBeCloseTo(3.0, 5)
    expect(samples[0]!.spanMs).toBeCloseTo(2.5, 5)
    expect(samples[0]!.passCount).toBe(3)

    // Standalone async compute (outside beginGpuComputeFrame) still gets captured
    renderer.info.frame = 43
    renderer.inspector.beginCompute('c:4:f43', { name: 'roomGiProbeUpdate' })
    timestamps.set('c:4:f43', 0.8)
    intervals.set('c:4:f43', [BigInt(4_000_000), BigInt(4_800_000)])
    collectGpuComputeSamples(renderer)

    const all = readGpuComputeFrameSamples(0, Infinity)
    const standalone = all.find((s) => s.standalone && s.renderFrameId === 43)
    expect(standalone).toBeDefined()
    expect(standalone!.passes.gi).toBeCloseTo(0.8, 5)
    expect(standalone!.spanMs).toBeCloseTo(0.8, 5)
    expect(readGpuComputeTotals(renderer)?.dispatches).toBe(4)
  } finally {
    disposeGpuComputeTiming(renderer)
  }
  expect(readGpuComputeFrameSamples(90, 110)).toEqual([])
})
