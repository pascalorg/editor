import { describe, expect, spyOn, test } from 'bun:test'
import { SiteNode, sceneRegistry, useLiveTransforms, useScene } from '@pascal-app/core'
import { create } from '@react-three/test-renderer'
import { createElement, useLayoutEffect } from 'react'
import { Group } from 'three'
import { SceneReadyTracker } from '../components/viewer'
import { createTestEngine } from '../components/viewer/__tests__/test-engine'
import { useViewportTelemetry } from '../components/viewer/viewport-telemetry'
import useViewer from '../store/use-viewer'
import * as roofBuilds from '../systems/roof/roof-system'
import {
  histogramBin,
  isOverflowPercentile,
  percentileFromHistogram,
  VIEWPORT_FRAME_INTERVAL_EDGES_MS,
  VIEWPORT_INPUT_DELAY_EDGES_MS,
  type ViewportContextEvent,
  type ViewportLoadEvent,
  type ViewportTelemetryEvent,
  type ViewportWindowEvent,
} from '../telemetry'
import { createViewportBuildProbe } from './viewport-build-probe'
import {
  beginViewportInput,
  commitViewportInput,
  discardViewportInput,
  isViewportTelemetryActive,
  noteViewportInput,
  notifyViewportActivity,
  registerViewportTelemetryCollector,
  type ViewportCameraPose,
  type ViewportInputOptions,
  type ViewportRenderCounters,
  ViewportTelemetryCollector,
  viewportBuildBaseline,
} from './viewport-telemetry'

const FRAME_EDGES = VIEWPORT_FRAME_INTERVAL_EDGES_MS
const INPUT_EDGES = VIEWPORT_INPUT_DELAY_EDGES_MS

const stillCamera = (): ViewportCameraPose => ({
  position: { x: 0, y: 0, z: 0 },
  quaternion: { x: 0, y: 0, z: 0, w: 1 },
  zoom: 1,
})

const CONTEXT: Omit<ViewportContextEvent, 'type' | 'schema_version'> = {
  backend: 'webgpu',
  device_tier: 'high',
  software_renderer: false,
  gpu_family: 'apple',
  cores: '9-12',
  memory_gb: '>=8',
  quality: 'high',
  frame_cap: 50,
  drawing_buffer: '1-2mp',
}

/** A collector on a hand-driven clock, mounted, visible and rendering. */
function mount(renderCounters: () => ViewportRenderCounters = () => null) {
  const events: ViewportTelemetryEvent[] = []
  const clock = { now: 0 }
  /** `dirty` holds the ids of nodes the scene still has to build. */
  const dirty = new Set<string>()
  const scene = {
    dirty,
    dirtyNodes: dirty,
    nodes: {} as Record<string, object>,
    queued: false,
    queueReads: 0,
    done: 0,
  }
  const builds = createViewportBuildProbe(
    () => scene,
    () => {
      scene.queueReads++
      return scene.queued
    },
    () => true,
  )
  const camera = stillCamera()
  const collector = new ViewportTelemetryCollector({
    emit: (event) => events.push(event),
    now: () => clock.now,
    sample: () => ({ nodeCount: 42, quality: 'high', drawingBuffer: [1600, 1000] }),
    renderCounters,
    buildBaseline: builds.baseline,
    buildsPendingSince: builds.pendingSince,
    buildsFrameStart: builds.frameStart,
    onDone: () => {
      scene.done++
    },
  })
  collector.start(true)
  collector.setDelivering(true)

  /**
   * Delivers one frame that starts at `at` and takes `work` ms; a moving frame
   * is one where the camera changed. `during` runs between its start and end.
   */
  const frame = (at: number, moving = false, work = 0, during?: () => void) => {
    clock.now = at
    collector.frameStart()
    if (moving) camera.position.x += 0.1
    during?.()
    clock.now = at + work
    collector.frameEnd(at, camera)
  }
  /** Delivers `count` moving frames `step` ms apart, starting at `from`. Returns the last frame's time. */
  const move = (from: number, count: number, step = 20) => {
    for (let i = 0; i < count; i++) frame(from + i * step, true)
    return from + (count - 1) * step
  }
  let tokens = 0
  /** An input begins at `at`: its event's time, and the time its handler entered. */
  const begin = (kind: string, at: number, options?: ViewportInputOptions) => {
    clock.now = at
    const token = ++tokens
    collector.beginInput(token, kind, at, options)
    return token
  }
  /** An input whose change is applied at once: begun and committed at `at`. */
  const input = (kind: string, at: number, options?: ViewportInputOptions) => {
    const token = begin(kind, at, options)
    collector.commitInput(token, at)
    return token
  }
  const windows = () =>
    events.filter((event): event is ViewportWindowEvent => event.type === 'viewport_window')
  /** Unmounts and returns the one window the mount emitted. */
  const only = () => {
    collector.stop()
    expect(windows()).toHaveLength(1)
    return windows()[0]!
  }
  return { begin, clock, collector, events, frame, input, move, only, scene, windows }
}

describe('histograms', () => {
  test('a value lands in the first bin whose edge is at or above it, else in the overflow bin', () => {
    expect(histogramBin(0.4, FRAME_EDGES)).toBe(0)
    expect(histogramBin(17, FRAME_EDGES)).toBe(FRAME_EDGES.indexOf(17))
    expect(histogramBin(17.01, FRAME_EDGES)).toBe(FRAME_EDGES.indexOf(21))
    expect(histogramBin(1500, FRAME_EDGES)).toBe(FRAME_EDGES.length - 1)
    expect(histogramBin(1500.5, FRAME_EDGES)).toBe(FRAME_EDGES.length)
  })

  test('a percentile is the upper edge of the bin holding that rank', () => {
    const counts = new Array(FRAME_EDGES.length + 1).fill(0)
    counts[FRAME_EDGES.indexOf(17)] = 90
    counts[FRAME_EDGES.indexOf(50)] = 9
    counts[FRAME_EDGES.indexOf(200)] = 1
    expect(percentileFromHistogram(counts, FRAME_EDGES, 0.5)).toBe(17)
    expect(percentileFromHistogram(counts, FRAME_EDGES, 0.9)).toBe(17)
    expect(percentileFromHistogram(counts, FRAME_EDGES, 0.95)).toBe(50)
    expect(percentileFromHistogram(counts, FRAME_EDGES, 1)).toBe(200)
    expect(isOverflowPercentile(counts, FRAME_EDGES, 1)).toBe(false)
  })

  test('the last edge is "that or less" from the last bin and "more than that" from the overflow bin', () => {
    const counts = new Array(FRAME_EDGES.length + 1).fill(0)
    expect(percentileFromHistogram(counts, FRAME_EDGES, 0.95)).toBeNull()
    expect(isOverflowPercentile(counts, FRAME_EDGES, 0.95)).toBe(false)

    counts[FRAME_EDGES.length - 1] = 3
    expect(percentileFromHistogram(counts, FRAME_EDGES, 0.5)).toBe(1500)
    expect(isOverflowPercentile(counts, FRAME_EDGES, 0.5)).toBe(false)

    counts[FRAME_EDGES.length] = 30
    expect(percentileFromHistogram(counts, FRAME_EDGES, 0.5)).toBe(1500)
    expect(isOverflowPercentile(counts, FRAME_EDGES, 0.5)).toBe(true)
  })

  test('windows merge by summing bins before the percentile is taken', () => {
    const fast = mount()
    fast.move(0, 31, 16)
    const slow = mount()
    slow.move(0, 11, 100)

    const a = fast.only()
    const b = slow.only()
    expect(a.frame_interval_p95_ms).toBe(17)
    expect(b.frame_interval_p95_ms).toBe(100)
    const merged = a.frame_interval_histogram.map(
      (count, bin) => count + b.frame_interval_histogram[bin]!,
    )
    // 30 intervals of 16 ms and 10 of 100 ms.
    expect(percentileFromHistogram(merged, FRAME_EDGES, 0.5)).toBe(17)
    expect(percentileFromHistogram(merged, FRAME_EDGES, 0.95)).toBe(100)
  })
})

describe('moving frames', () => {
  test('intervals are counted between consecutive moving frames only', () => {
    const { frame, only } = mount()
    // 12 moving frames 20 ms apart: the first sets the baseline, 11 intervals follow.
    for (let i = 0; i < 12; i++) frame(i * 20, true)
    // Three idle frames, then motion again: the idle gap is not an interval.
    frame(240)
    frame(260)
    frame(5000)
    frame(5020, true)
    frame(5040, true)

    const window = only()
    expect(window.moving_frames).toBe(12)
    expect(window.moving_ms).toBe(240)
    expect(window.frame_interval_histogram[FRAME_EDGES.indexOf(21)]).toBe(12)
    expect(window.frame_interval_p50_ms).toBe(21)
    expect(window.slow_frame_ratio).toBe(0)
  })

  test('a gap under 1 ms is ignored and one over 1500 ms goes to the overflow bin', () => {
    const { frame, move, only } = mount()
    const last = move(0, 11)
    frame(last + 0.4, true)
    frame(last + 2000.4, true)

    const window = only()
    expect(window.moving_frames).toBe(11)
    expect(window.frame_interval_histogram[FRAME_EDGES.length]).toBe(1)
    expect(window.frame_interval_histogram.reduce((sum, count) => sum + count, 0)).toBe(11)
    expect(window.slow_frame_ratio).toBeCloseTo(1 / 11, 3)
  })

  test('inside a gesture only the frames after a preview update count: a held pointer is idle', () => {
    const { collector, frame, only } = mount()
    // A node is picked up and dragged for 12 frames, each after a live update.
    for (let i = 0; i < 12; i++) {
      collector.pulse()
      frame(i * 20)
    }
    // The pointer then rests for ten seconds with the gesture still open.
    for (let i = 12; i < 512; i++) frame(i * 20)
    // It moves again: the pause is not an interval.
    for (let i = 512; i < 515; i++) {
      collector.pulse()
      frame(i * 20)
    }

    const window = only()
    expect(window.moving_frames).toBe(11 + 2)
    expect(window.moving_ms).toBe(13 * 20)
  })

  test('hiding the page breaks the run: the gap across it is not an interval', () => {
    const { collector, frame, move, windows } = mount()
    const last = move(0, 12)
    collector.setVisible(false)
    collector.setVisible(true)
    frame(last + 900, true)
    frame(last + 920, true)
    collector.stop()

    const all = windows()
    expect(all[0]!.flush_reason).toBe('hidden')
    expect(all[0]!.moving_frames).toBe(11)
    // Too little after the page came back for a second window; nothing was counted across the gap.
    expect(all).toHaveLength(1)
  })

  test('a frame is slow against the frame cap: a software renderer at its 20 fps cap is not', () => {
    const capped = mount()
    capped.collector.setFrameCap(20)
    capped.move(0, 11, 50)
    capped.move(1000, 2, 80)
    const atCap = capped.only()
    expect(atCap.slow_frame_threshold_ms).toBe(75)
    // Ten intervals at the cap, one long one into the second run, one of 80 ms.
    expect(atCap.slow_frame_ratio).toBeCloseTo(2 / 12, 3)

    const usual = mount()
    usual.collector.setFrameCap(50)
    usual.move(0, 11, 60)
    const window = usual.only()
    expect(window.slow_frame_threshold_ms).toBe(50)
    expect(window.slow_frame_ratio).toBe(1)
  })
})

describe('renderer counters', () => {
  test('resets between frames do not lose draws; each window averages all delivered frames', () => {
    const counters = { drawCalls: 0, triangles: 0 }
    const { frame, input, windows } = mount(() => counters)
    for (let window = 0; window < 2; window++) {
      const from = window * 60_000
      input('select', from + 1)
      for (let i = 1; i <= 3000; i++) {
        // Three resets before some frames; otherwise the counters still hold prior draws.
        if (i % 2 === 0) {
          counters.drawCalls = 0
          counters.triangles = 0
        }
        frame(from + i * 20, false, 0, () => {
          counters.drawCalls += window === 0 ? 100 : 200
          counters.triangles += window === 0 ? 30_000 : 60_000
        })
      }
    }
    expect(windows().map(({ draw_calls, triangles }) => [draw_calls, triangles])).toEqual([
      [100, 30_000],
      [200, 60_000],
    ])
  })

  test('counter means weight idle and moving frames equally', () => {
    const counters = { drawCalls: 0, triangles: 0 }
    const { frame, input, only } = mount(() => counters)
    input('select', 1)
    frame(20, true, 0, () => {
      counters.drawCalls += 100
      counters.triangles += 30_000
    })
    frame(40, false, 0, () => {
      counters.drawCalls += 200
      counters.triangles += 60_000
    })
    expect(only()).toMatchObject({ draw_calls: 150, triangles: 45_000 })
  })

  test('an overlay owning counters keeps them null, even if it releases them before the flush', () => {
    const counters = { drawCalls: 100, triangles: 30_000 }
    let overlay = true
    const { frame, input, only } = mount(() => (overlay ? null : counters))
    input('select', 1)
    frame(20)
    overlay = false
    frame(40, false, 0, () => {
      counters.drawCalls += 100
      counters.triangles += 30_000
    })
    expect(only()).toMatchObject({ draw_calls: null, triangles: null })
  })

  test('a reset during a delivered frame invalidates its window', () => {
    const counters = { drawCalls: 1000, triangles: 30_000 }
    const { frame, input, only } = mount(() => counters)
    input('select', 1)
    frame(20, false, 0, () => {
      counters.drawCalls = 0
      counters.triangles = 0
    })
    expect(only()).toMatchObject({ draw_calls: null, triangles: null })
  })
})

describe('windows', () => {
  test('a window goes out after 60 s of visible time, with what the host needs to merge it', () => {
    const { frame, move, windows } = mount()
    move(0, 20)
    frame(59_999)
    expect(windows()).toHaveLength(0)
    frame(60_000)

    const [window] = windows()
    expect(window).toMatchObject({
      type: 'viewport_window',
      schema_version: 1,
      flush_reason: 'interval',
      window_index: 0,
      visible_ms: 60_000,
      moving_frames: 19,
      slow_frame_threshold_ms: 50,
      input_delay_samples: 0,
      unresolved_inputs: 0,
      late_inputs: 0,
      noop_inputs: 0,
      interrupted_inputs: 0,
      input_kinds: {},
      node_count: 42,
      quality: 'high',
      drawing_buffer: '1-2mp',
      draw_calls: null,
      long_task_count: null,
    })
    expect(window!.frame_interval_histogram).toHaveLength(FRAME_EDGES.length + 1)
    expect(window!.input_delay_histogram).toHaveLength(INPUT_EDGES.length + 1)
  })

  test('a minute with fewer than 10 moving frames and no input is skipped', () => {
    const { frame, move, windows } = mount()
    move(0, 5)
    frame(60_000)
    expect(windows()).toHaveLength(0)

    // The next minute starts clean and is long enough on its own.
    move(60_020, 20)
    frame(120_000)
    const all = windows()
    expect(all).toHaveLength(1)
    expect(all[0]!.window_index).toBe(0)
    expect(all[0]!.moving_frames).toBe(19)
  })

  test('hidden time does not count towards the minute', () => {
    const { clock, collector, frame, move, windows } = mount()
    move(0, 5)
    clock.now = 30_000
    collector.setVisible(false)
    clock.now = 500_000
    collector.setVisible(true)
    move(500_000, 20)
    frame(529_999)
    expect(windows()).toHaveLength(0)
    frame(530_000)

    const [window] = windows()
    expect(window!.visible_ms).toBe(60_000)
    // The 4 intervals from before the page hid are still in the window.
    expect(window!.moving_frames).toBe(23)
  })

  test('hiding the page or leaving it sends the window early when it holds data', () => {
    const { clock, collector, move, windows } = mount()
    clock.now = move(0, 30) + 5
    collector.setVisible(false)
    // The browser fires both on a tab close: the second finds nothing left to send.
    collector.pageHide()

    const all = windows()
    expect(all).toHaveLength(1)
    expect(all[0]!.flush_reason).toBe('hidden')
    expect(all[0]!.visible_ms).toBe(585)
  })

  test('a mount emits at most 10 windows, then says it is done and collects nothing more', () => {
    const { collector, frame, move, scene, windows } = mount()
    for (let minute = 0; minute < 12; minute++) {
      move(minute * 60_000 + 20, 20)
      frame((minute + 1) * 60_000)
    }
    collector.stop()

    const all = windows()
    expect(all).toHaveLength(10)
    expect(all.map((window) => window.window_index)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
    expect(scene.done).toBe(1)
  })

  test('a render loop restart on resize neither pauses the window nor ends a waiting input', () => {
    const { collector, frame, input, only } = mount()
    frame(0)
    input('select', 100)
    collector.breakFrameRun()
    frame(120)

    const window = only()
    expect(window.input_delay_samples).toBe(1)
    expect(window.interrupted_inputs).toBe(0)
  })

  test('a window with an interrupted input is sent; one with only no-ops is not', () => {
    const interrupted = mount()
    interrupted.frame(0)
    interrupted.input('undo', 100)
    interrupted.clock.now = 105
    interrupted.collector.setVisible(false)
    expect(interrupted.windows()).toHaveLength(1)
    expect(interrupted.windows()[0]).toMatchObject({ interrupted_inputs: 1, moving_frames: 0 })

    const idle = mount()
    idle.frame(0)
    idle.begin('paint', 100)
    idle.frame(120)
    idle.collector.stop()
    expect(idle.windows()).toHaveLength(0)
  })
})

describe('input to change', () => {
  test('an input resolves at the first frame that started after its commit', () => {
    const { collector, frame, begin, only } = mount()
    frame(0)
    const token = begin('undo', 100)
    // The handler works for 30 ms before the jump lands.
    collector.commitInput(token, 130)
    frame(140, false, 6)
    frame(160)

    const window = only()
    expect(window.input_delay_samples).toBe(1)
    // To the end of the frame that drew it: 146 - 100.
    expect(window.input_delay_max_ms).toBe(46)
    expect(window.input_delay_histogram[histogramBin(46, INPUT_EDGES)]).toBe(1)
    expect(window.input_delay_p50_ms).toBe(50)
    expect(window.unresolved_inputs).toBe(0)
    expect(window.input_kinds).toEqual({ undo: 1 })
  })

  test('a frame already under way when the commit lands did not draw it', () => {
    const { clock, collector, frame, begin, only } = mount()
    frame(0)
    // The handler runs between the start and the end of the frame that started at 110.
    frame(110, false, 8, () => {
      const token = begin('level-switch', 112)
      clock.now = 114
      collector.commitInput(token, 114)
    })
    frame(130, false, 5)

    const window = only()
    expect(window.input_delay_samples).toBe(1)
    expect(window.input_delay_max_ms).toBe(23)
  })

  test("the commit of one input never resolves another's", () => {
    const { collector, frame, begin, only } = mount()
    frame(0)
    const reselect = begin('select', 100)
    const undo = begin('undo', 104)
    collector.commitInput(undo, 110)
    frame(120)
    // Too late: its frame has passed.
    collector.commitInput(reselect, 125)
    frame(140)

    const window = only()
    expect(window.input_delay_samples).toBe(1)
    expect(window.input_delay_max_ms).toBe(16)
    expect(window.noop_inputs).toBe(1)
    expect(window.input_kinds).toEqual({ select: 1, undo: 1 })
  })

  test('a no-op followed by an unrelated committed edit before the next frame is one sample', () => {
    const { frame, begin, input, only } = mount()
    frame(0)
    // The same finish painted again commits nothing; then a delete, in the same frame gap.
    begin('paint', 100)
    input('delete', 108)
    frame(120)

    const window = only()
    expect(window.input_delay_samples).toBe(1)
    expect(window.input_delay_max_ms).toBe(12)
    expect(window.noop_inputs).toBe(1)
    expect(window.input_kinds).toEqual({ paint: 1, delete: 1 })
  })

  test('a discarded input is not an input', () => {
    const { collector, frame, begin, input, only } = mount()
    frame(0)
    collector.discardInput(begin('select', 100))
    input('undo', 104)
    frame(120)

    const window = only()
    expect(window.noop_inputs).toBe(0)
    expect(window.input_kinds).toEqual({ undo: 1 })
  })

  test('a node the edit dirtied delays its sample until it is built before a frame starts', () => {
    const { collector, frame, begin, only, scene } = mount()
    frame(0)
    const token = begin('paint', 100)
    scene.dirty.add('wall_1')
    collector.commitInput(token, 105)
    // This frame renders first and rebuilds after: it still shows the old surface.
    frame(120, false, 9, () => scene.dirty.delete('wall_1'))
    // This one starts with nothing left to build: it draws the paint.
    frame(140, false, 4)

    const window = only()
    expect(window.input_delay_samples).toBe(1)
    expect(window.input_delay_max_ms).toBe(44)
  })

  test('a node that was already dirty before the input does not delay it', () => {
    const { frame, input, only, scene } = mount()
    // An orphan no system will ever build.
    scene.dirty.add('orphan_window')
    frame(0)
    input('delete', 100)
    frame(120, false, 5)

    const window = only()
    expect(window.input_delay_samples).toBe(1)
    expect(window.input_delay_max_ms).toBe(25)
    expect(window.late_inputs).toBe(0)
  })

  test('editing an already-dirty node waits for its new reference to finish building', () => {
    const { collector, frame, begin, only, scene } = mount()
    scene.dirty.add('slab_1')
    scene.nodes.slab_1 = { height: 1 }
    const token = begin('resize', 100)
    scene.nodes.slab_1 = { height: 2 }
    collector.commitInput(token, 105)
    frame(120, false, 9, () => scene.dirty.delete('slab_1'))
    frame(140, false, 4)
    expect(only()).toMatchObject({ input_delay_samples: 1, input_delay_max_ms: 44 })
  })

  test('eight waiting inputs read shared queues once per frame, and idle frames do not probe them', () => {
    const { collector, frame, input, only, scene } = mount()
    frame(0)
    expect(scene.queueReads).toBe(0)
    for (let i = 0; i < 8; i++) input('move', 100)
    scene.queued = true
    scene.queueReads = 0
    frame(120)
    expect(scene.queueReads).toBe(1)
    scene.queued = false
    frame(140)
    expect(scene.queueReads).toBe(2)
    frame(160)
    expect(scene.queueReads).toBe(2)
    expect(only()).toMatchObject({ input_delay_samples: 8, input_delay_max_ms: 40 })
  })

  test('an input that builds nothing does not wait for builds', () => {
    const { frame, input, only, scene } = mount()
    frame(0)
    input('select', 100, { awaitBuilds: false })
    // Something else starts building right after.
    scene.dirty.add('wall_2')
    frame(120)

    expect(only().input_delay_samples).toBe(1)
  })

  test('an input noted after its edit waits for what the edit added to the baseline taken before it', () => {
    const { collector, frame, input, only, scene } = mount()
    scene.dirty.add('orphan_window')
    frame(0)
    // A gesture begins: the baseline is what the scene owed then.
    const baseline = collector.baseline()
    // It ends at 100: the tool commits (dirtying the wall), and only then is the input noted.
    scene.dirty.add('wall_1')
    input('move', 100, { baseline })
    frame(120, false, 9, () => scene.dirty.delete('wall_1'))
    frame(140, false, 4)

    const window = only()
    expect(window.input_delay_samples).toBe(1)
    expect(window.input_delay_max_ms).toBe(44)
  })

  test('a rebuild spread over many frames is waited for, up to the 5 s cap', () => {
    const { collector, frame, begin, only, scene } = mount()
    frame(0)
    const token = begin('move', 100)
    scene.dirty.add('wall_1')
    collector.commitInput(token, 100)
    for (let at = 120; at <= 5200; at += 20) frame(at)
    scene.dirty.delete('wall_1')
    frame(5220)

    const window = only()
    expect(window.input_delay_samples).toBe(0)
    expect(window.late_inputs).toBe(1)
    expect(window.unresolved_inputs).toBe(1)
    expect(window.input_delay_max_ms).toBeNull()
  })

  test('an input whose event is six seconds old when its change is drawn is late, not fast', () => {
    const { clock, collector, frame, only } = mount()
    frame(0)
    frame(6000)
    // The main thread was blocked: the handler of a click stamped 100 only runs now.
    clock.now = 6100
    collector.beginInput(1, 'delete', 100)
    collector.commitInput(1, 6100)
    frame(6120)

    const window = only()
    expect(window.late_inputs).toBe(1)
    expect(window.input_delay_samples).toBe(0)
  })

  test('an input cut short by the page hiding is interrupted, and no hidden frame resolves it', () => {
    const { clock, collector, frame, input, move, windows } = mount()
    move(0, 12)
    input('delete', 300)
    clock.now = 305
    collector.setVisible(false)
    // The tab comes back three seconds later.
    clock.now = 3300
    collector.setVisible(true)
    frame(3320)
    collector.stop()

    const all = windows()
    expect(all).toHaveLength(1)
    expect(all[0]).toMatchObject({
      flush_reason: 'hidden',
      interrupted_inputs: 1,
      input_delay_samples: 0,
      late_inputs: 0,
      input_kinds: { delete: 1 },
    })
  })

  test('an input is not noted on a hidden page', () => {
    const { clock, collector, frame, input, move, only } = mount()
    move(0, 12)
    clock.now = 300
    collector.setVisible(false)
    input('undo', 400)
    clock.now = 900
    collector.setVisible(true)
    frame(920)
    collector.stop()

    const window = only()
    expect(window.input_delay_samples).toBe(0)
    expect(window.interrupted_inputs).toBe(0)
    expect(window.input_kinds).toEqual({})
  })

  test('the render loop pausing interrupts a waiting input', () => {
    const { collector, input, only } = mount()
    input('select', 300)
    collector.setDelivering(false)

    const window = only()
    expect(window.interrupted_inputs).toBe(1)
    expect(window.input_delay_samples).toBe(0)
  })

  test('unmounting with an input still waiting reports it as interrupted', () => {
    const { input, only } = mount()
    input('place', 300)

    const window = only()
    expect(window.flush_reason).toBe('unmount')
    expect(window.interrupted_inputs).toBe(1)
    expect(window.input_kinds).toEqual({ place: 1 })
  })

  for (const interrupt of ['hidden', 'paused', 'pagehide', 'unmount'] as const) {
    test(`an uncommitted paint stays a no-op on ${interrupt} before its next frame`, () => {
      for (const withSample of [false, true]) {
        const { collector, begin, input, frame, windows } = mount()
        if (withSample) {
          input('select', 10)
          frame(20)
        }
        begin('paint', 30)
        if (interrupt === 'hidden') collector.setVisible(false)
        if (interrupt === 'paused') collector.setDelivering(false)
        if (interrupt === 'pagehide') collector.pageHide()
        collector.stop()
        expect(windows()).toHaveLength(withSample ? 1 : 0)
        if (withSample) {
          expect(windows()[0]).toMatchObject({
            noop_inputs: 1,
            interrupted_inputs: 0,
            input_delay_samples: 1,
            input_kinds: { select: 1, paint: 1 },
          })
        }
      }
    })
  }

  test('an input is counted, kind included, in the window that reports its outcome', () => {
    const { collector, frame, begin, move, scene, windows } = mount()
    move(0, 12)
    const token = begin('move', 59_990)
    scene.dirty.add('wall_1')
    collector.commitInput(token, 59_990)
    // The minute ends while the edit is still being built.
    frame(60_000)
    scene.dirty.delete('wall_1')
    frame(60_020)
    collector.stop()

    const [first, second] = windows()
    expect(first!.input_kinds).toEqual({})
    expect(first!.input_delay_samples).toBe(0)
    expect(second!.input_kinds).toEqual({ move: 1 })
    expect(second!.input_delay_samples).toBe(1)
  })

  test('an input alone is enough data for a window', () => {
    const { frame, input, windows } = mount()
    frame(0)
    input('level-switch', 100)
    frame(116)
    frame(60_000)
    expect(windows()).toHaveLength(1)
    expect(windows()[0]!.moving_frames).toBe(0)
    expect(windows()[0]!.frame_interval_p95_ms).toBeNull()
  })

  test('kinds are capped at 16 keys of at most 24 characters, the rest counted as other', () => {
    const { frame, input, only } = mount()
    frame(0)
    const kinds = Array.from({ length: 20 }, (_, i) => `kind-${i}`)
    kinds.push('a-kind-with-a-name-far-too-long-to-keep')
    kinds.forEach((kind, i) => {
      input(kind, 100 + i * 20)
      frame(110 + i * 20)
    })

    const window = only()
    expect(Object.keys(window.input_kinds)).toHaveLength(16)
    expect(window.input_kinds['kind-14']).toBe(1)
    expect(window.input_kinds['kind-15']).toBeUndefined()
    // Five kinds past the fifteenth, and the one with the long name.
    expect(window.input_kinds.other).toBe(6)
    expect(window.input_delay_samples).toBe(21)
  })
})

describe('the editor-facing helpers', () => {
  /** The helpers read `performance.now()`: these tests put it on a hand-driven clock. */
  function withClock(run: (clock: { now: number }) => void) {
    const real = performance.now
    const clock = { now: 10_000 }
    performance.now = () => clock.now
    try {
      run(clock)
    } finally {
      performance.now = real
      delete (globalThis as { event?: unknown }).event
    }
  }

  /** A mounted viewer's collector, registered so the helpers reach it. */
  function mountRegistered() {
    const events: ViewportTelemetryEvent[] = []
    const camera = stillCamera()
    const collector = new ViewportTelemetryCollector({
      emit: (event) => events.push(event),
      now: () => performance.now(),
      sample: () => ({ nodeCount: 1, quality: 'medium', drawingBuffer: null }),
      renderCounters: () => null,
      buildBaseline: () => ({}),
      buildsPendingSince: () => false,
    })
    collector.start(true)
    collector.setDelivering(true)
    const unregister = registerViewportTelemetryCollector(collector)
    const frame = () => {
      collector.frameStart()
      collector.frameEnd(performance.now(), camera)
    }
    /** Unmounts; the window it sent, if it held any input. */
    const unmount = () => {
      unregister()
      collector.stop()
      return events.find((event): event is ViewportWindowEvent => event.type === 'viewport_window')
    }
    return { collector, frame, unmount }
  }

  test('an input is timed from the event passed at its begin, through its handler, to its frame', () => {
    withClock((clock) => {
      const { frame, unmount } = mountRegistered()
      expect(isViewportTelemetryActive()).toBe(true)
      // A key pressed at 9960 reaches its handler at 10000; the undo takes 300 ms.
      const token = beginViewportInput('undo', 9960)
      clock.now = 10_300
      commitViewportInput(token)
      clock.now = 10_320
      frame()

      const sent = unmount()!
      expect(sent.input_kinds).toEqual({ undo: 1 })
      expect(sent.input_delay_max_ms).toBe(360)
    })
  })

  test('a note after the fact is an input and its commit in one', () => {
    withClock((clock) => {
      const { frame, unmount } = mountRegistered()
      noteViewportInput('move', 9990)
      clock.now = 10_020
      frame()

      const sent = unmount()!
      expect(sent.input_delay_samples).toBe(1)
      expect(sent.input_delay_max_ms).toBe(30)
    })
  })

  test('a discarded token leaves nothing behind', () => {
    withClock(() => {
      const { frame, unmount } = mountRegistered()
      discardViewportInput(beginViewportInput('select'))
      frame()
      expect(unmount()).toBeUndefined()
    })
  })

  test('without a passed timestamp the event being dispatched lends its own, else the call is the start', () => {
    withClock((clock) => {
      const { frame, unmount } = mountRegistered()
      ;(globalThis as { event?: unknown }).event = { timeStamp: 9900 }
      noteViewportInput('delete')
      delete (globalThis as { event?: unknown }).event
      clock.now = 10_050
      noteViewportInput('place')
      clock.now = 10_060
      frame()

      const sent = unmount()!
      expect(sent.input_delay_samples).toBe(2)
      // 10060 - 9900 for the delete; 10 ms for the place.
      expect(sent.input_delay_max_ms).toBe(160)
      expect(sent.input_delay_histogram[histogramBin(10, INPUT_EDGES)]).toBe(1)
    })
  })

  test('a timestamp from another clock or ahead of now is not used; an old one is kept', () => {
    withClock((clock) => {
      const { frame, unmount } = mountRegistered()
      // Epoch milliseconds, as some runtimes stamp events.
      noteViewportInput('select', 1_700_000_000_000)
      noteViewportInput('paint', 10_500)
      // A click from six seconds ago whose handler only runs now.
      noteViewportInput('delete', 4000)
      clock.now = 10_020
      frame()

      const sent = unmount()!
      expect(sent.input_delay_samples).toBe(2)
      expect(sent.input_delay_max_ms).toBe(20)
      expect(sent.late_inputs).toBe(1)
    })
  })

  test('with two viewers collecting, notes and pulses go to the most recently mounted only', () => {
    withClock((clock) => {
      const first = mountRegistered()
      const second = mountRegistered()
      noteViewportInput('undo', 9990)
      clock.now = 10_020
      first.frame()
      second.frame()
      expect(second.unmount()!.input_kinds).toEqual({ undo: 1 })

      // The earlier viewer is the one left: it receives what follows.
      clock.now = 10_100
      noteViewportInput('redo')
      clock.now = 10_120
      first.frame()
      const sent = first.unmount()!
      expect(sent.input_kinds).toEqual({ redo: 1 })
    })
  })

  test('commit and discard follow their token when another viewer mounts during the handler', () => {
    withClock((clock) => {
      const first = mountRegistered()
      const committed = beginViewportInput('undo', 9990)
      const discarded = beginViewportInput('select', 9990)
      const second = mountRegistered()
      commitViewportInput(committed)
      discardViewportInput(discarded)
      noteViewportInput('redo', 9990)
      clock.now = 10_020
      first.frame()
      second.frame()
      expect(first.unmount()).toMatchObject({
        input_kinds: { undo: 1 },
        input_delay_samples: 1,
        noop_inputs: 0,
        input_delay_max_ms: 30,
      })
      expect(second.unmount()).toMatchObject({ input_kinds: { redo: 1 }, input_delay_samples: 1 })
    })
  })

  test('a preview update makes the next frame a moving one', () => {
    withClock((clock) => {
      const { frame, unmount } = mountRegistered()
      for (let i = 0; i < 12; i++) {
        notifyViewportActivity()
        clock.now += 20
        frame()
      }
      expect(unmount()!.moving_frames).toBe(11)
    })
  })

  test('with no viewer collecting the helpers do nothing', () => {
    expect(isViewportTelemetryActive()).toBe(false)
    expect(beginViewportInput('delete')).toBe(0)
    commitViewportInput(0)
    discardViewportInput(0)
    noteViewportInput('move')
    notifyViewportActivity()
    expect(viewportBuildBaseline()).toBeNull()
  })
})

describe('context and scene load', () => {
  const loads = (events: ViewportTelemetryEvent[]) =>
    events.filter((event): event is ViewportLoadEvent => event.type === 'viewport_load')

  test('a renderer reports its context once', () => {
    const { collector, events } = mount()
    const renderer = {}
    collector.rendererReady(renderer, CONTEXT)
    collector.rendererReady(renderer, CONTEXT)
    collector.rendererReady({}, { ...CONTEXT, backend: 'webgl' })
    expect(events.filter((event) => event.type === 'viewport_context')).toEqual([
      { type: 'viewport_context', schema_version: 1, ...CONTEXT },
      { type: 'viewport_context', schema_version: 1, ...CONTEXT, backend: 'webgl' },
    ])
  })

  test('a viewer mounted before its scene arrives reports one load, for the scene, timed from the mount', () => {
    const { clock, collector, events } = mount()
    // The host mounts the viewer on an empty store, which settles at once.
    collector.sceneLoading(0, 0)
    clock.now = 40
    collector.sceneReady(false, 0)
    expect(loads(events)).toHaveLength(0)

    // The scene arrives and the host bumps its key: the clock is not restarted.
    clock.now = 900
    collector.sceneLoading(1)
    collector.rendererReady({}, CONTEXT)
    clock.now = 1800
    collector.sceneReady(false, 1200)
    expect(loads(events)).toEqual([
      {
        type: 'viewport_load',
        schema_version: 1,
        ready_ms: 1800,
        node_count: 1200,
        timed_out: false,
        hidden_during_load: false,
        backend: 'webgpu',
        device_tier: 'high',
      },
    ])
  })

  test('an empty scene opened after a key change is a load, and the next scene is timed from its own key change', () => {
    const { clock, collector, events } = mount()
    collector.sceneLoading('a')
    clock.now = 1800
    collector.sceneReady(false, 1200)

    clock.now = 10_000
    collector.sceneLoading('b')
    clock.now = 10_040
    collector.sceneReady(false, 0)

    // Ten minutes on the empty scene, then a third one.
    clock.now = 610_000
    collector.sceneLoading('c')
    clock.now = 612_500
    collector.sceneReady(false, 30_000)

    expect(loads(events).map((load) => [load.node_count, load.ready_ms])).toEqual([
      [1200, 1800],
      [0, 40],
      [30_000, 2500],
    ])
  })

  test('a scene replaced before it was ready does not lend its waiting time to the next', () => {
    const { clock, collector, events } = mount()
    collector.sceneLoading('a')
    clock.now = 1000
    collector.sceneReady(false, 500)
    // B never settles; the person opens C a minute later.
    clock.now = 5000
    collector.sceneLoading('b')
    clock.now = 65_000
    collector.sceneLoading('c')
    clock.now = 66_200
    collector.sceneReady(false, 800)

    expect(loads(events).map((load) => load.ready_ms)).toEqual([1000, 1200])
  })

  test('abandoning the first nonempty scene restarts the load clock for its replacement', () => {
    const { clock, collector, events } = mount()
    collector.sceneLoading('a', 500)
    clock.now = 4000
    collector.sceneLoading('b', 800)
    clock.now = 4500
    collector.sceneReady(false, 800)
    expect(loads(events)).toMatchObject([{ ready_ms: 500, node_count: 800 }])
  })

  test('an unfinished empty placeholder still times the first scene from mount', () => {
    const { clock, collector, events } = mount()
    collector.sceneLoading('placeholder', 0)
    clock.now = 4000
    collector.sceneLoading('a', 800)
    clock.now = 4500
    collector.sceneReady(false, 800)
    expect(loads(events)).toMatchObject([{ ready_ms: 4500, node_count: 800 }])
  })

  test('one load per scene identity, with the page hidden noted', () => {
    const { clock, collector, events } = mount()
    collector.sceneLoading('a')
    clock.now = 1800
    collector.sceneReady(false, 1200)
    // The tracker remounting on the same scene reports nothing new.
    collector.sceneLoading('a')
    collector.sceneReady(false, 1200)
    expect(loads(events)).toHaveLength(1)
    // No renderer had reported when the first scene was ready.
    expect(loads(events)[0]).toMatchObject({ ready_ms: 1800, backend: null, device_tier: null })

    clock.now = 10_000
    collector.sceneLoading('b')
    collector.setVisible(false)
    collector.setVisible(true)
    clock.now = 13_500
    collector.sceneReady(true, 30_000)
    expect(loads(events)[1]).toMatchObject({
      ready_ms: 3500,
      node_count: 30_000,
      timed_out: true,
      hidden_during_load: true,
    })
  })
})

describe('telemetry lifecycle', () => {
  async function withPage(run: () => Promise<void>) {
    const names = [
      'window',
      'document',
      'requestAnimationFrame',
      'cancelAnimationFrame',
      'IS_REACT_ACT_ENVIRONMENT',
    ] as const
    const saved = names.map(
      (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
    )
    const previousPaused = useViewer.getState().renderPaused
    Object.defineProperties(globalThis, {
      window: { configurable: true, value: new EventTarget() },
      document: {
        configurable: true,
        value: Object.assign(new EventTarget(), { visibilityState: 'visible' }),
      },
      requestAnimationFrame: { configurable: true, value: () => 1 },
      cancelAnimationFrame: { configurable: true, value: () => {} },
      IS_REACT_ACT_ENVIRONMENT: { configurable: true, value: true },
    })
    useViewer.setState({ renderPaused: false })
    try {
      await run()
    } finally {
      useViewer.setState({ renderPaused: previousPaused })
      for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor)
        else Reflect.deleteProperty(globalThis, name)
      }
    }
  }

  test('a paused secondary viewer leaves inputs and live-preview motion with the delivering viewer', async () => {
    await withPage(async () => {
      const first = mount()
      const second = mount()
      const now = spyOn(performance, 'now').mockReturnValue(0)
      const { engine: firstEngine } = await createTestEngine({
        telemetry: first.collector,
        bridgeGlobalDemand: false,
      })
      const { engine: secondEngine } = await createTestEngine({
        telemetry: second.collector,
        paused: true,
        bridgeGlobalDemand: false,
      })
      try {
        noteViewportInput('select', undefined, { awaitBuilds: false })
        for (let i = 0; i < 12; i++) {
          notifyViewportActivity()
          first.frame(i * 20)
        }
        secondEngine.setPaused(false)
        noteViewportInput('undo', undefined, { awaitBuilds: false })
        second.frame(0)
        secondEngine.setPaused(true)
        noteViewportInput('redo', undefined, { awaitBuilds: false })
        first.frame(260)
      } finally {
        await firstEngine.dispose()
        await secondEngine.dispose()
        first.collector.stop()
        second.collector.stop()
        now.mockRestore()
      }
      expect(first.windows()).toEqual([
        expect.objectContaining({
          input_kinds: { select: 1, redo: 1 },
          input_delay_samples: 2,
          moving_frames: 11,
        }),
      ])
      expect(second.windows()).toEqual([
        expect.objectContaining({
          input_kinds: { undo: 1 },
          input_delay_samples: 1,
        }),
      ])
      expect(isViewportTelemetryActive()).toBe(false)
    })
  })

  test('disabling telemetry releases page listeners, long tasks and live-preview subscriptions', async () => {
    await withPage(async () => {
      const events: ViewportTelemetryEvent[] = []
      const handler = (event: ViewportTelemetryEvent) => events.push(event)
      const builds = { baseline: () => ({}), pendingSince: () => false, frameStart: () => {} }
      const pageRemove = spyOn(document, 'removeEventListener')
      const windowRemove = spyOn(window, 'removeEventListener')
      const originalSubscribe = useLiveTransforms.subscribe
      let unsubscribes = 0
      const subscribe = spyOn(useLiveTransforms, 'subscribe').mockImplementation((listener) => {
        const stop = originalSubscribe(listener)
        return () => {
          unsubscribes++
          stop()
        }
      })
      const observerDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'PerformanceObserver')
      let disconnects = 0
      Object.defineProperty(globalThis, 'PerformanceObserver', {
        configurable: true,
        value: class {
          static supportedEntryTypes = ['longtask']
          observe() {}
          disconnect() {
            disconnects++
          }
        },
      })
      const { engine } = await createTestEngine({ bridgeGlobalDemand: false })
      // What the viewer's canvas does with the collector it is handed.
      function Owner({ enabled }: { enabled: boolean }) {
        const telemetry = useViewportTelemetry(enabled ? handler : undefined, builds)
        useLayoutEffect(() => engine.setTelemetry(telemetry?.collector), [telemetry])
        return null
      }
      let renderer: Awaited<ReturnType<typeof create>> | undefined
      try {
        renderer = await create(createElement(Owner, { enabled: true }))
        expect(isViewportTelemetryActive()).toBe(true)
        noteViewportInput('select')
        await renderer.update(createElement(Owner, { enabled: false }))
        expect(isViewportTelemetryActive()).toBe(false)
        expect(disconnects).toBe(1)
        expect(unsubscribes).toBe(1)
        expect(pageRemove.mock.calls.some(([type]) => type === 'visibilitychange')).toBe(true)
        expect(windowRemove.mock.calls.some(([type]) => type === 'pagehide')).toBe(true)
        const emitted = events.length
        document.dispatchEvent(new Event('visibilitychange'))
        window.dispatchEvent(new Event('pagehide'))
        useLiveTransforms.getState().clearAll()
        expect(events).toHaveLength(emitted)
        await renderer.update(createElement(Owner, { enabled: true }))
        expect(subscribe).toHaveBeenCalledTimes(2)
      } finally {
        await renderer?.unmount()
        await engine.dispose()
        pageRemove.mockRestore()
        windowRemove.mockRestore()
        subscribe.mockRestore()
        if (observerDescriptor)
          Object.defineProperty(globalThis, 'PerformanceObserver', observerDescriptor)
        else Reflect.deleteProperty(globalThis, 'PerformanceObserver')
      }
      expect(disconnects).toBe(2)
      expect(unsubscribes).toBe(2)
    })
  })
})

describe('scene readiness telemetry', () => {
  async function withScene(
    initiallyCollecting: boolean,
    run: (context: {
      clock: { now: number }
      events: ViewportTelemetryEvent[]
      roof: { pending: boolean }
      ready: boolean[]
      roofProbe: ReturnType<typeof spyOn>
      renderer: Awaited<ReturnType<typeof create>>
      collector: ViewportTelemetryCollector
      hydrate: () => void
      update: (key: string | number, maxWaitMs?: number) => Promise<void>
    }) => Promise<void>,
    options: { empty?: boolean; reportsReady?: boolean } = {},
  ) {
    const previous = useScene.getState()
    const realNow = performance.now
    const realCancel = globalThis.cancelAnimationFrame
    const actEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    const previousAct = actEnvironment.IS_REACT_ACT_ENVIRONMENT
    actEnvironment.IS_REACT_ACT_ENVIRONMENT = true
    globalThis.cancelAnimationFrame ??= () => {}
    const site = SiteNode.parse({})
    const { collector, clock, events } = mount()
    const roof = { pending: false }
    const roofProbe = spyOn(roofBuilds, 'hasPendingRoofMerges').mockImplementation(
      () => roof.pending,
    )
    const ready: boolean[] = []
    const onSceneReadyChange =
      options.reportsReady === false ? undefined : (value: boolean) => ready.push(value)
    performance.now = () => clock.now
    const hydrate = () => {
      useScene.setState({
        nodes: { [site.id]: site },
        rootNodeIds: [site.id],
        dirtyNodes: new Set(),
      })
      sceneRegistry.nodes.set(site.id, new Group())
    }
    if (options.empty) useScene.setState({ nodes: {}, rootNodeIds: [], dirtyNodes: new Set() })
    else hydrate()
    let renderer: Awaited<ReturnType<typeof create>> | undefined
    try {
      renderer = await create(
        createElement(SceneReadyTracker, {
          sceneReadyKey: options.empty ? 0 : 'a',
          onSceneReadyChange,
          telemetry: initiallyCollecting ? collector : undefined,
        }),
      )
      const update = async (key: string | number, maxWaitMs?: number) => {
        await renderer!.update(
          createElement(SceneReadyTracker, {
            sceneReadyKey: key,
            sceneReadyMaxWaitMs: maxWaitMs,
            onSceneReadyChange,
            telemetry: collector,
          }),
        )
      }
      await run({ clock, events, roof, ready, roofProbe, renderer, update, collector, hydrate })
    } finally {
      await renderer?.unmount()
      collector.stop()
      roofProbe.mockRestore()
      sceneRegistry.nodes.delete(site.id)
      useScene.setState(previous, true)
      performance.now = realNow
      globalThis.cancelAnimationFrame = realCancel
      actEnvironment.IS_REACT_ACT_ENVIRONMENT = previousAct
    }
  }

  test('queued roof shells delay readiness even after dirty marks clear', async () => {
    await withScene(true, async ({ clock, events, roof, ready, renderer }) => {
      roof.pending = true
      await renderer.advanceFrames(3, 0.02)
      expect(ready).toEqual([false])
      expect(events.filter((event) => event.type === 'viewport_load')).toHaveLength(0)
      clock.now = 200
      roof.pending = false
      await renderer.advanceFrames(2, 0.02)
      expect(ready).toEqual([false, true])
      expect(events.find((event) => event.type === 'viewport_load')).toMatchObject({
        ready_ms: 200,
        timed_out: false,
      })
    })
  })

  test('readiness capped with roof shells still queued reports a timeout', async () => {
    await withScene(true, async ({ clock, events, roof, renderer, update }) => {
      roof.pending = true
      await update('a', 10)
      await renderer.advanceFrames(1, 0.02)
      clock.now = 20
      await renderer.advanceFrames(2, 0.02)
      expect(events.find((event) => event.type === 'viewport_load')).toMatchObject({
        ready_ms: 20,
        timed_out: true,
      })
    })
  })

  for (const reportsReady of [true, false]) {
    test(`late telemetry skips the current scene and times the next, readiness callback: ${reportsReady}`, async () => {
      await withScene(
        false,
        async ({ clock, events, roofProbe, renderer, update }) => {
          await renderer.advanceFrames(2, 0.02)
          expect(roofProbe).not.toHaveBeenCalled()
          await update('a')
          await renderer.advanceFrames(2, 0.02)
          expect(events.filter((event) => event.type === 'viewport_load')).toHaveLength(0)
          clock.now = 300_000
          useScene.setState({ nodes: {}, rootNodeIds: [], dirtyNodes: new Set() })
          await update('b')
          clock.now = 300_500
          await renderer.advanceFrames(2, 0.02)
          expect(events.filter((event) => event.type === 'viewport_load')).toEqual([
            expect.objectContaining({ ready_ms: 500, node_count: 0, timed_out: false }),
          ])
        },
        { reportsReady },
      )
    })
  }

  for (const hidden of [false, true]) {
    for (const pendingAtCap of [false, true]) {
      test(`an empty key 0 followed by hydrated key 1 emits at 1 fps, hidden: ${hidden}, pending at cap: ${pendingAtCap}`, async () => {
        await withScene(
          true,
          async ({ clock, collector, events, hydrate, roof, renderer, update }) => {
            const camera = stillCamera()
            const deliverFrame = async () => {
              collector.frameStart()
              await renderer.advanceFrames(1, 1)
              camera.position.x++
              collector.frameEnd(clock.now, camera)
            }
            if (hidden) collector.setVisible(false)
            for (let second = 1; second <= 2; second++) {
              clock.now = second * 1000
              await deliverFrame()
            }
            expect(events.filter((event) => event.type === 'viewport_load')).toHaveLength(0)
            clock.now = 5000
            hydrate()
            roof.pending = true
            await update(1)
            const frames = pendingAtCap ? 181 : 4
            for (let frame = 1; frame <= frames; frame++) {
              clock.now = 5000 + frame * 1000
              if (!pendingAtCap && frame === 3) roof.pending = false
              await deliverFrame()
              if (pendingAtCap && frame === 120) {
                expect(events.filter((event) => event.type === 'viewport_window')).toHaveLength(
                  hidden ? 0 : 2,
                )
                expect(events.filter((event) => event.type === 'viewport_load')).toHaveLength(0)
              }
            }
            expect(events.filter((event) => event.type === 'viewport_load')).toEqual([
              expect.objectContaining({
                ready_ms: pendingAtCap ? 186_000 : 9000,
                node_count: 1,
                timed_out: pendingAtCap,
                hidden_during_load: hidden,
              }),
            ])
          },
          { empty: true },
        )
      })
    }
  }
})
