import { afterEach, beforeEach, expect, test } from 'bun:test'
import { PerspectiveCamera } from 'three'
import useViewer from '../store/use-viewer'
import {
  installGpuWorkCounters,
  recordPerfBatchRelease,
  resetGpuWorkCounters,
} from './gpu-pass-timing'
import {
  installGpuPipelineDiagnostics,
  resetGpuPipelineDiagnostics,
  setGpuCaptureActive,
} from './gpu-pipeline-diagnostics'
import { type PerfLiveHost, type PerfLiveSink, startPerfLiveSink } from './perf-live-sink'
import type { PerfStats } from './perf-panel-store'

type LoggedEvent = Record<string, unknown> & { kind: string; seq: number }

const STATS: PerfStats = {
  fps: 60,
  frameMs: 5,
  frameMaxMs: 9,
  encodeMs: 2,
  encodeMaxMs: 4,
  gpuMs: 7,
  gpuMaxMs: 8,
  gpuTracked: true,
  queueMs: 10,
  queueMaxMs: 12,
  drawCalls: 300,
  triangles: 1_000_000.4,
  batch: { items: 0, instances: 0, containers: 0 },
  dirty: 0,
  dirtyDetail: '',
  geometries: 1,
  textures: 1,
  gpuBytes: 2 * 1024 * 1024,
  heapBytes: 1024 * 1024,
  meshes: 40,
  lines: 0,
  sprites: 0,
  lights: 3,
  tracks: [{ name: 'wall-csg', totalMs: 3, count: 2, maxMs: 2 }],
}

/** A page whose clock, frames, timers and network are driven by the test. */
function fakePage(search: string, hostname = 'localhost') {
  const listeners = new Map<string, () => void>()
  const calls: string[] = []
  const sent: LoggedEvent[][] = []
  const beacons: Blob[] = []
  const timers: Array<{ callback: () => void; ms: number }> = []
  const samples = new Set<(track: string, ms: number) => void>()
  let frame: ((time: number) => void) | null = null
  const state = {
    now: 0,
    visibility: 'visible',
    refuse: null as null | (() => Promise<unknown>),
  }
  const on = (type: string, listener: () => void) => {
    calls.push(type)
    listeners.set(type, listener)
  }
  const off = (type: string) => {
    listeners.delete(type)
  }
  const page = {
    calls,
    sent,
    beacons,
    timers,
    listeners,
    samples,
    state,
    tick(time: number) {
      state.now = time
      frame?.(time)
    },
    runTimers() {
      for (const timer of timers.splice(0)) timer.callback()
    },
    events: () => sent.flat(),
    subscribe(listener: (track: string, ms: number) => void) {
      calls.push('subscribe')
      samples.add(listener)
      return () => samples.delete(listener)
    },
    emit(track: string, ms: number) {
      for (const listener of samples) listener(track, ms)
    },
    host: {
      location: { search, hostname, pathname: '/editor/project_1' },
      performance: { now: () => state.now },
      document: {
        get visibilityState() {
          return state.visibility
        },
        addEventListener: on,
        removeEventListener: off,
      },
      navigator: {
        sendBeacon: (_url: string, body: Blob) => {
          beacons.push(body)
          return true
        },
      },
      devicePixelRatio: 2,
      innerWidth: 1280,
      innerHeight: 720,
      addEventListener: on,
      removeEventListener: off,
      requestAnimationFrame: (callback: (time: number) => void) => {
        calls.push('raf')
        frame = callback
        return 1
      },
      cancelAnimationFrame: () => {
        frame = null
      },
      setTimeout: (callback: () => void, ms: number) => timers.push({ callback, ms }),
      clearTimeout: () => {
        timers.length = 0
      },
      fetch: (_url: string, init: RequestInit) => {
        calls.push('fetch')
        if (state.refuse) return state.refuse()
        sent.push(JSON.parse(init.body as string).events)
        return Promise.resolve()
      },
    } as PerfLiveHost,
  }
  return page
}

const camera = new PerspectiveCamera()
let sink: PerfLiveSink | null = null
const start = (page: ReturnType<typeof fakePage>) => {
  sink = startPerfLiveSink(() => camera, page.host, page.subscribe)
  return sink
}

let priorViewer = useViewer.getState()
beforeEach(() => {
  priorViewer = useViewer.getState()
  resetGpuWorkCounters()
  resetGpuPipelineDiagnostics()
})
afterEach(() => {
  sink?.stop()
  sink = null
  useViewer.setState(priorViewer, true)
  resetGpuWorkCounters()
  resetGpuPipelineDiagnostics()
})

test('nothing starts without perfLog=1 or off a loopback host', () => {
  for (const [search, hostname] of [
    ['?perf=1', 'localhost'],
    ['?perf=1&perfLog=0', 'localhost'],
    ['?perf=1&perfLog=1', 'editor.pascal.app'],
    ['?perf=1&perfLog=1', 'localhost.example.com'],
  ] as const) {
    const page = fakePage(search, hostname)
    expect(start(page)).toBeNull()
    expect(page.calls).toEqual([])
    expect(page.timers).toEqual([])
  }
  // Test runtimes alias `window` to a global without a location.
  expect(startPerfLiveSink(() => camera, {} as PerfLiveHost)).toBeNull()
  for (const hostname of ['localhost', '127.0.0.1', '[::1]']) {
    const page = fakePage('?perf=1&perfLog=1', hostname)
    expect(start(page)).not.toBeNull()
    sink?.stop()
  }
})

test('a one-second batch carries the HUD window and deltas since the previous event', () => {
  const page = fakePage('?perf=1&perfLog=1')
  const scene = {
    bakes: 1,
    levelRebakes: 4,
    steadyFrames: 100,
    lastBakeMs: 12,
    lastSyncMs: 1,
    lastSteadyRefusal: null as string | null,
  }
  page.host.__pascalStaticScene = () => ({ ...scene })
  useViewer.getState().setSelection({ levelId: 'level_2' })
  useViewer.setState({ walkthroughMode: true, walkthroughMovement: 'drone' })
  camera.position.set(1, 2, 3)
  camera.rotation.set(-Math.PI / 6, Math.PI / 2, 0, 'YXZ')
  camera.updateMatrixWorld(true)
  start(page)

  const device = {
    createRenderPipeline: () => ({}),
    queue: { writeBuffer: () => {} } as {
      writeBuffer: (buffer: unknown, offset: number, data: { byteLength: number }) => void
    },
  }
  installGpuWorkCounters(device)
  device.createRenderPipeline()
  device.queue.writeBuffer(null, 0, new Uint8Array(1024 * 1024))
  recordPerfBatchRelease(2)
  scene.levelRebakes = 6
  scene.lastSteadyRefusal = 'pose'
  sink!.sample(STATS)
  // The engine was recreated: its counters restart.
  Object.assign(scene, { bakes: 1, levelRebakes: 1, steadyFrames: 5 })
  sink!.sample(STATS)

  expect(page.sent).toEqual([])
  expect(page.timers.map((timer) => timer.ms)).toEqual([1000])
  page.runTimers()
  expect(page.sent).toHaveLength(1)
  const [opened, first, second] = page.events()
  expect([opened, first, second].map((e) => [e!.seq, e!.kind])).toEqual([
    [0, 'session-start'],
    [1, 'sample'],
    [2, 'sample'],
  ])
  expect(opened).toMatchObject({ fps: null, frameMs: null, tracks: [] })
  expect(first).toMatchObject({
    url: '/editor/project_1?perf=1&perfLog=1',
    mode: 'drone',
    levelId: 'level_2',
    camera: { pos: [1, 2, 3], pitchDeg: -30, yawDeg: 90 },
    dpr: 2,
    viewport: [1280, 720],
    fps: 60,
    gpuMaxMs: 8,
    queueMaxMs: 12,
    triangles: 1_000_000,
    heapMB: 1,
    gpuMB: 2,
    gpuWorkDelta: { renderPipelines: 1, batchReleases: 2, bytesUploaded: 1048576, uploadMB: 1 },
    staticSceneDelta: { bakes: 0, levelRebakes: 2, steadyFrames: 0, lastSteadyRefusal: 'pose' },
    tracks: [{ name: 'wall-csg', ms: 3, maxMs: 2, count: 2 }],
  })
  expect(second).toMatchObject({
    gpuWorkDelta: { renderPipelines: 0, batchReleases: 0, uploadMB: 0 },
    staticSceneDelta: { levelRebakes: 1, steadyFrames: 5 },
  })
})

test('a full buffer is sent without waiting for the timer', () => {
  const page = fakePage('?perfLog=1')
  start(page)
  for (let i = 0; i < 24; i++) sink!.sample(STATS)
  expect(page.sent.map((batch) => batch.length)).toEqual([25])
  expect(page.timers).toEqual([])
})

test('a frame gap over 60 ms is a spike timed by its own samples', () => {
  const page = fakePage('?perfLog=1')
  start(page)
  sink!.sample(STATS)
  page.tick(100)
  page.tick(160)
  page.emit('render-encode', 90)
  page.emit('level-rebake', 70)
  page.tick(300)
  page.runTimers()
  const spikes = page.events().filter((event) => event.kind === 'spike')
  expect(spikes).toHaveLength(1)
  expect(spikes[0]).toMatchObject({
    trigger: 'gap',
    gapMs: 140,
    encodeMaxMs: 90,
    gpuMs: null,
    fps: 60,
    tracks: [
      { name: 'render-encode', ms: 90 },
      { name: 'level-rebake', ms: 70 },
    ],
  })
})

test('a stalled GPU queue logs one spike per half second, on fresh samples only', () => {
  const page = fakePage('?perfLog=1')
  start(page)
  page.emit('gpu-queue', 80)
  for (const [now, ms] of [
    [1000, 95],
    [1016, 120],
    [1600, 90],
  ] as const) {
    page.state.now = now
    page.emit('gpu-queue', ms)
  }
  // The HUD repeats its last queue reading when a window has none.
  sink!.sample({ ...STATS, queueMaxMs: 120 })
  page.runTimers()
  const spikes = page.events().filter((event) => event.kind === 'spike')
  expect(spikes.map((spike) => [spike.trigger, spike.queueMaxMs])).toEqual([
    ['queue', 95],
    ['queue', 120],
  ])
})

test('a spike says what the device created since the previous event', () => {
  const page = fakePage('?perfLog=1')
  start(page)
  const device = {
    createRenderPipeline: (_state: object) => ({}),
    createBuffer: (_descriptor: { size: number; usage: number }) => ({}),
  }
  installGpuPipelineDiagnostics(device)
  const [VERTEX, INDEX, UNIFORM] = [0x20, 0x10, 0x40]
  // Counted by the sample below, which does not print it.
  device.createBuffer({ size: 5 * 1024 * 1024, usage: VERTEX })
  sink!.sample(STATS)
  page.tick(16)
  device.createBuffer({ size: 1024 * 1024, usage: VERTEX })
  device.createBuffer({ size: 1024 * 1024, usage: VERTEX })
  device.createBuffer({ size: 512 * 1024, usage: INDEX })
  device.createBuffer({ size: 256, usage: UNIFORM })
  device.createRenderPipeline({ primitive: 'a' })
  setGpuCaptureActive(true)
  device.createRenderPipeline({ primitive: 'a' })
  setGpuCaptureActive(false)
  page.tick(216)
  // Nothing was created in the second stall.
  page.tick(416)
  page.runTimers()

  const rows = page.events()
  expect(rows.map((row) => row.kind)).toEqual(['session-start', 'sample', 'spike', 'spike'])
  expect(rows[2]!.gpuDiagnosticsDelta).toEqual({
    buffersByUsage: {
      vertex: { count: 2, mb: 2 },
      index: { count: 1, mb: 0.5 },
      uniform: { count: 1, mb: 0 },
    },
    capturePipelines: 1,
    livePipelines: 1,
    duplicatePipelines: 1,
  })
  for (const row of [rows[0]!, rows[1]!, rows[3]!])
    expect(row).not.toHaveProperty('gpuDiagnosticsDelta')
})

test('a hidden tab is flushed by beacon and its pause is not a spike', async () => {
  const page = fakePage('?perfLog=1')
  start(page)
  page.tick(16)
  page.state.visibility = 'hidden'
  page.listeners.get('visibilitychange')!()
  expect(page.beacons).toHaveLength(1)
  expect(JSON.parse(await page.beacons[0]!.text()).events[0].kind).toBe('session-start')
  page.state.visibility = 'visible'
  page.listeners.get('visibilitychange')!()
  page.tick(60_000)
  page.runTimers()
  expect(page.sent).toEqual([])
})

test('a beacon over the browser limit is split', async () => {
  const page = fakePage('?perfLog=1')
  start(page)
  const tracks = Array.from({ length: 8 }, () => ({ ...STATS.tracks[0]!, name: 'x'.repeat(400) }))
  page.host.location!.pathname = `/${'p'.repeat(3000)}`
  for (let i = 0; i < 23; i++) sink!.sample({ ...STATS, tracks })
  page.listeners.get('pagehide')!()
  expect(page.beacons.length).toBeGreaterThan(1)
  for (const beacon of page.beacons) expect(beacon.size).toBeLessThanOrEqual(60_000)
  const texts = await Promise.all(page.beacons.map((beacon) => beacon.text()))
  expect(texts.flatMap((text) => JSON.parse(text).events)).toHaveLength(24)
})

test('a failing network or camera never reaches the page, and stop detaches everything', async () => {
  const page = fakePage('?perfLog=1')
  start(page)
  page.state.refuse = () => Promise.reject(new Error('offline'))
  page.runTimers()
  page.state.refuse = () => {
    throw new Error('blocked')
  }
  sink!.sample(STATS)
  page.runTimers()
  await Promise.resolve()

  const broken = startPerfLiveSink(
    () => {
      throw new Error('no camera')
    },
    page.host,
    page.subscribe,
  )!
  expect(() => broken.sample(STATS)).not.toThrow()
  broken.stop()
  sink!.stop()
  sink = null
  expect(page.listeners.size).toBe(0)
  expect(page.samples.size).toBe(0)
  page.calls.length = 0
  page.tick(10_000)
  expect(page.calls).toEqual([])
})
