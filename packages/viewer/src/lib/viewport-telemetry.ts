// Field performance telemetry for a mounted viewer.
//
// A host that passes `<Viewer onTelemetry>` receives three kinds of aggregated
// event (see `../telemetry`): the device context once per renderer, a load time
// once per scene, and a window of frame pacing and input delay about once a
// minute. Without that callback no collector exists: the frame loop pays one
// null check, and the `notifyViewport*` helpers the editor calls return on an
// empty list.
//
// This is independent of `?perf` (perf-tracks, perf-actions): it emits no
// DevTools measures, walks no scene, and its per-frame work is a handful of
// comparisons and one typed-array increment.

import {
  histogramBin,
  percentileFromHistogram,
  VIEWPORT_FRAME_INTERVAL_EDGES_MS,
  VIEWPORT_INPUT_DELAY_EDGES_MS,
  VIEWPORT_TELEMETRY_SCHEMA_VERSION,
  type ViewportContextEvent,
  type ViewportCoresBucket,
  type ViewportDrawingBufferBucket,
  type ViewportFlushReason,
  type ViewportGpuFamily,
  type ViewportMemoryBucket,
  type ViewportQuality,
  type ViewportTelemetryEvent,
  type ViewportTelemetryHandler,
} from '../telemetry'
import { type DeviceSignals, isSoftwareRenderer } from './device-tier'

const WINDOW_MS = 60_000
const MAX_WINDOWS = 10
const MIN_MOVING_FRAMES = 10
const SLOW_FRAME_MS = 50
const INPUT_TIMEOUT_MS = 5000
const MAX_PENDING_INPUTS = 8
const MAX_INPUT_KINDS = 16
const MAX_INPUT_KIND_LENGTH = 24
const OTHER_KIND = 'other'

const FRAME_BINS = VIEWPORT_FRAME_INTERVAL_EDGES_MS.length + 1
const FRAME_OVERFLOW_MS = VIEWPORT_FRAME_INTERVAL_EDGES_MS[FRAME_BINS - 2]!
const FRAME_OVERFLOW_BIN = FRAME_BINS - 1
// The frame path looks its bin up by whole milliseconds instead of scanning the edges.
const FRAME_BIN_BY_MS = Uint8Array.from({ length: FRAME_OVERFLOW_MS + 1 }, (_, ms) =>
  histogramBin(ms, VIEWPORT_FRAME_INTERVAL_EDGES_MS),
)
const INPUT_BINS = VIEWPORT_INPUT_DELAY_EDGES_MS.length + 1

export function gpuFamilyOf(signals: DeviceSignals): ViewportGpuFamily {
  const gpu = signals.gpu
  if (isSoftwareRenderer(signals)) return 'software'
  if (!gpu) return 'unknown'
  if (/nvidia|geforce|quadro/.test(gpu)) return 'nvidia'
  if (/\bamd\b|radeon/.test(gpu)) return 'amd'
  if (/intel/.test(gpu)) return 'intel'
  if (/apple/.test(gpu)) return 'apple'
  if (/qualcomm|adreno/.test(gpu)) return 'qualcomm'
  if (/\barm\b|mali/.test(gpu)) return 'arm'
  return 'other'
}

export function coresBucket(cores: number | undefined): ViewportCoresBucket {
  if (!cores) return 'unknown'
  if (cores <= 2) return '1-2'
  if (cores <= 4) return '3-4'
  if (cores <= 8) return '5-8'
  if (cores <= 12) return '9-12'
  return '13+'
}

export function memoryBucket(memoryGb: number | undefined): ViewportMemoryBucket {
  if (memoryGb === undefined) return 'unknown'
  if (memoryGb <= 2) return '<=2'
  if (memoryGb <= 4) return '4'
  return '>=8'
}

export function drawingBufferBucket(width: number, height: number): ViewportDrawingBufferBucket {
  const megapixels = (width * height) / 1_000_000
  if (megapixels < 1) return '<1mp'
  if (megapixels < 2) return '1-2mp'
  if (megapixels < 4) return '2-4mp'
  if (megapixels < 8) return '4-8mp'
  return '>8mp'
}

/** The part of a camera the collector compares between frames. */
export type ViewportCameraPose = {
  position: { x: number; y: number; z: number }
  quaternion: { x: number; y: number; z: number; w: number }
  zoom: number
}

/** Read when a window is emitted. */
export type ViewportWindowSample = {
  nodeCount: number
  quality: ViewportQuality
  /** Drawing-buffer size in device pixels, or null before a renderer is attached. */
  drawingBuffer: readonly [number, number] | null
}

/** The renderer's current counters (borrowed, not copied), or null when another probe owns them. */
export type ViewportRenderCounters = { drawCalls: number; triangles: number } | null

export type ViewportTelemetryOptions = {
  emit: ViewportTelemetryHandler
  /** A clock on the `performance.now()` time origin, which event timestamps share. */
  now: () => number
  sample: () => ViewportWindowSample
  renderCounters: () => ViewportRenderCounters
  /** What the scene still had to build at this instant, so that later work can be told from it. */
  buildBaseline: () => ViewportBuildBaseline
  /**
   * Whether the scene has builds pending that `baseline` did not have. Read at
   * the start of a frame, and only while a committed input waits for its frame.
   */
  buildsPendingSince: (baseline: ViewportBuildBaseline) => boolean
  /** Prepares shared build state once per frame with committed inputs awaiting geometry. */
  buildsFrameStart?: () => void
  /** The mount emitted its last window; whoever feeds this collector can let go of it. */
  onDone?: () => void
}

/** Opaque to the collector: whatever `buildBaseline` returns. */
export type ViewportBuildBaseline = object

export type ViewportInputOptions = {
  /**
   * False for an input whose change builds no geometry (a selection, a level
   * switch): it is on screen at the next frame, whatever else is being built.
   */
  awaitBuilds?: boolean
  /**
   * Builds that were already pending before the edit, from
   * `viewportBuildBaseline()`, for an input noted after its edit was applied.
   * Left out, the baseline is taken when the input begins.
   */
  baseline?: ViewportBuildBaseline | null
}

type PendingInput = {
  token: number
  kind: string
  /** The input event's timestamp: where its delay is measured from. */
  at: number
  /** When its change was applied, or -1 until its token is committed. */
  committedAt: number
  /** What was already waiting to be built before its change; null when it waits for no build. */
  baseline: ViewportBuildBaseline | null
  /** Set at the start of a frame that will draw its change. */
  drawn: boolean
}

const UNSET_SCENE = Symbol('unset-scene')

export class ViewportTelemetryCollector {
  private readonly emitEvent: ViewportTelemetryHandler
  private readonly now: () => number
  private readonly sample: () => ViewportWindowSample
  private readonly renderCounters: () => ViewportRenderCounters
  private readonly buildBaseline: () => ViewportBuildBaseline
  private readonly buildsPendingSince: (baseline: ViewportBuildBaseline) => boolean
  private readonly buildsFrameStart: (() => void) | undefined
  private readonly onDone: (() => void) | undefined

  private running = false
  private visible = false
  private delivering = false
  private windowsEmitted = 0

  // Window accounting. `activeSince` is -1 while hidden, stopped or not rendering.
  private activeSince = -1
  private visibleMs = 0
  private dueAt = Number.POSITIVE_INFINITY
  private frames = 0
  private frameDrawCalls = -1
  private frameTriangles = -1
  private drawCalls = 0
  private triangles = 0
  private countersValid = true

  // Moving frames. `lastFrameAt` is -1 until a moving frame sets the baseline.
  private activity = false
  private lastFrameAt = -1
  private movingFrames = 0
  private movingMs = 0
  private slowFrames = 0
  private slowThresholdMs = SLOW_FRAME_MS
  private cpuMs = 0
  private cpuStart = 0
  private readonly frameBins = new Uint32Array(FRAME_BINS)
  private poseX = Number.NaN
  private poseY = Number.NaN
  private poseZ = Number.NaN
  private poseQx = Number.NaN
  private poseQy = Number.NaN
  private poseQz = Number.NaN
  private poseQw = Number.NaN
  private poseZoom = Number.NaN

  // Inputs.
  private readonly pending: PendingInput[] = []
  private inputSamples = 0
  private inputMaxMs = 0
  private lateInputs = 0
  private noopInputs = 0
  private interruptedInputs = 0
  private readonly inputBins = new Uint32Array(INPUT_BINS)
  private inputKinds: Record<string, number> = {}
  private inputKindCount = 0

  private longTasksObserved = false
  private longTaskCount = 0
  private longTaskMs = 0

  private contextRenderer: object | null = null
  private backend: ViewportContextEvent['backend'] | null = null
  private deviceTier: ViewportQuality | null = null

  private loadKey: unknown = UNSET_SCENE
  private loadStartedAt: number
  private loadPending = true
  private keyChanged = false
  private mountedEmpty = false
  private loadHidden = false

  constructor(options: ViewportTelemetryOptions) {
    this.emitEvent = options.emit
    this.now = options.now
    this.sample = options.sample
    this.renderCounters = options.renderCounters
    this.buildBaseline = options.buildBaseline
    this.buildsPendingSince = options.buildsPendingSince
    this.buildsFrameStart = options.buildsFrameStart
    this.onDone = options.onDone
    this.loadStartedAt = options.now()
  }

  /** The viewer mounted. Windows count from here. */
  start(visible: boolean): void {
    if (this.windowsEmitted >= MAX_WINDOWS) return
    this.running = true
    this.visible = visible
    if (!visible && this.loadPending) this.loadHidden = true
    this.resetWindow()
    this.refreshActive(this.now())
  }

  /** The viewer unmounted: what the window holds goes out, and collection ends. */
  stop(): void {
    if (!this.running) return
    this.interruptInputs()
    this.flush('unmount', this.now())
    this.end()
  }

  setVisible(visible: boolean): void {
    if (!this.running || visible === this.visible) return
    const now = this.now()
    if (!visible) {
      if (this.loadPending) this.loadHidden = true
      // A hidden page delivers no frame: what was waiting for one is cut short, in this window.
      this.interruptInputs()
      this.flush('hidden', now)
    }
    this.visible = visible
    if (this.running) this.refreshActive(now)
  }

  pageHide(): void {
    if (!this.running) return
    this.interruptInputs()
    this.flush('pagehide', this.now())
  }

  /** Whether the render loop is advancing frames. Inputs are only timed while it is. */
  setDelivering(delivering: boolean): void {
    if (delivering === this.delivering) return
    this.delivering = delivering
    if (!delivering) this.interruptInputs()
    if (this.running) this.refreshActive(this.now())
  }

  /** The loop's cap, in frames per second: a frame is slow against it, not against 50 ms alone. */
  setFrameCap(fps: number): void {
    this.slowThresholdMs = Math.max(SLOW_FRAME_MS, Math.round(1500 / fps))
  }

  /** The loop restarted (a resize): the next frame does not follow the previous one. */
  breakFrameRun(): void {
    this.lastFrameAt = -1
  }

  /** A live preview was updated: the next delivered frame shows motion. */
  pulse(): void {
    this.activity = true
  }

  /** Before a frame's work. */
  frameStart(): void {
    this.cpuStart = this.now()
    const counters = this.renderCounters()
    this.frameDrawCalls = counters?.drawCalls ?? -1
    this.frameTriangles = counters?.triangles ?? -1
    const pending = this.pending
    let buildsPrepared = false
    // What this frame draws is what was committed, and built, before it began.
    for (let i = 0; i < pending.length; i++) {
      const entry = pending[i]!
      if (!buildsPrepared && entry.committedAt >= 0 && entry.baseline !== null) {
        this.buildsFrameStart?.()
        buildsPrepared = true
      }
      entry.drawn =
        entry.committedAt >= 0 &&
        (entry.baseline === null || !this.buildsPendingSince(entry.baseline))
    }
  }

  /** After a delivered frame's work. `rafTime` is the frame's animation timestamp. */
  frameEnd(rafTime: number, camera: ViewportCameraPose): void {
    if (!this.running) return
    const cpuEnd = this.now()
    this.frames++
    // Read synchronously after rendering: three resets info in its own rAF loop.
    const counters = this.renderCounters()
    const draws = counters ? counters.drawCalls - this.frameDrawCalls : -1
    const triangles = counters ? counters.triangles - this.frameTriangles : -1
    if (this.frameDrawCalls < 0 || this.frameTriangles < 0 || draws < 0 || triangles < 0) {
      this.countersValid = false
    } else {
      this.drawCalls += draws
      this.triangles += triangles
    }
    if (this.pending.length !== 0) this.settleInputs(cpuEnd)

    const position = camera.position
    const quaternion = camera.quaternion
    let moving = this.activity
    if (moving) this.activity = false
    if (
      position.x !== this.poseX ||
      position.y !== this.poseY ||
      position.z !== this.poseZ ||
      quaternion.x !== this.poseQx ||
      quaternion.y !== this.poseQy ||
      quaternion.z !== this.poseQz ||
      quaternion.w !== this.poseQw ||
      camera.zoom !== this.poseZoom
    ) {
      this.poseX = position.x
      this.poseY = position.y
      this.poseZ = position.z
      this.poseQx = quaternion.x
      this.poseQy = quaternion.y
      this.poseQz = quaternion.z
      this.poseQw = quaternion.w
      this.poseZoom = camera.zoom
      moving = true
    }

    if (moving && this.visible) {
      const last = this.lastFrameAt
      this.lastFrameAt = rafTime
      const interval = rafTime - last
      // The first moving frame only sets the baseline; sub-millisecond gaps are timer noise.
      if (last >= 0 && interval >= 1) {
        this.movingFrames++
        this.movingMs += interval
        this.cpuMs += cpuEnd - this.cpuStart
        if (interval > this.slowThresholdMs) this.slowFrames++
        this.frameBins[
          interval > FRAME_OVERFLOW_MS ? FRAME_OVERFLOW_BIN : FRAME_BIN_BY_MS[Math.ceil(interval)]!
        ]!++
      }
    } else {
      this.lastFrameAt = -1
    }

    if (cpuEnd >= this.dueAt) this.flush('interval', cpuEnd)
  }

  /** The scene's pending builds as they stand, for an input that will be noted after its edit. */
  baseline(): ViewportBuildBaseline {
    return this.buildBaseline()
  }

  /** An input begins: `token` names it and `at` is its event timestamp. Its change is yet to come. */
  beginInput(token: number, kind: string, at: number, options?: ViewportInputOptions): void {
    if (!(this.running && this.visible && this.delivering)) return
    if (this.pending.length >= MAX_PENDING_INPUTS) return
    this.pending.push({
      token,
      kind,
      at,
      committedAt: -1,
      baseline: options?.awaitBuilds === false ? null : (options?.baseline ?? this.buildBaseline()),
      drawn: false,
    })
  }

  /** The change `token`'s input caused has been applied. Nothing else resolves an input. */
  commitInput(token: number, now: number): boolean {
    const pending = this.pending
    for (let i = 0; i < pending.length; i++) {
      const entry = pending[i]!
      if (entry.token !== token) continue
      if (entry.committedAt < 0) entry.committedAt = now
      return true
    }
    return false
  }

  /** `token`'s input turned out to be none: a cancel, a click on what was already selected. */
  discardInput(token: number): boolean {
    const pending = this.pending
    for (let i = 0; i < pending.length; i++) {
      if (pending[i]!.token !== token) continue
      pending.splice(i, 1)
      return true
    }
    return false
  }

  longTasksAvailable(): void {
    this.longTasksObserved = true
  }

  longTask(durationMs: number): void {
    if (this.activeSince < 0) return
    this.longTaskCount++
    this.longTaskMs += durationMs
  }

  /** A renderer came up. Emits its context once per renderer. */
  rendererReady(
    renderer: object,
    context: Omit<ViewportContextEvent, 'type' | 'schema_version'>,
  ): void {
    if (this.contextRenderer === renderer) return
    this.contextRenderer = renderer
    this.backend = context.backend
    this.deviceTier = context.device_tier
    this.emit({
      type: 'viewport_context',
      schema_version: VIEWPORT_TELEMETRY_SCHEMA_VERSION,
      ...context,
    })
  }

  /**
   * A scene identity is loading. Each key change restarts the clock, with one
   * exception: a viewer mounted on an empty store, ahead of its scene, times
   * that scene from the mount, so the first key change leaves the clock alone
   * while nothing has been reported yet.
   */
  sceneLoading(key: unknown, nodeCount = this.sample().nodeCount): void {
    if (this.loadKey === UNSET_SCENE) {
      this.loadKey = key
      this.mountedEmpty = nodeCount === 0
      return
    }
    if (key === this.loadKey) return
    this.loadKey = key
    const awaitingFirstScene = this.loadPending && !this.keyChanged && this.mountedEmpty
    this.keyChanged = true
    if (awaitingFirstScene) return
    this.loadStartedAt = this.now()
    this.loadPending = true
    this.loadHidden = !this.visible
  }

  /** Telemetry attached after mount: only future scene identities have a measurable load. */
  sceneAlreadySettled(key: unknown): void {
    this.loadKey = key
    this.loadPending = false
    this.keyChanged = true
  }

  /**
   * The scene settled. An empty one under the key the viewer mounted with is
   * the store before its scene arrived; under a later key it is an empty scene.
   */
  sceneReady(timedOut: boolean, nodeCount: number): void {
    if (!this.loadPending || (nodeCount === 0 && !this.keyChanged)) return
    this.loadPending = false
    this.emit({
      type: 'viewport_load',
      schema_version: VIEWPORT_TELEMETRY_SCHEMA_VERSION,
      ready_ms: Math.round(this.now() - this.loadStartedAt),
      node_count: nodeCount,
      timed_out: timedOut,
      hidden_during_load: this.loadHidden,
      backend: this.backend,
      device_tier: this.deviceTier,
    })
  }

  private emit(event: ViewportTelemetryEvent): void {
    try {
      this.emitEvent(event)
    } catch (error) {
      console.error('[viewer] onTelemetry threw', error)
    }
  }

  private end(): void {
    this.running = false
    this.pending.length = 0
    this.refreshActive(this.now())
  }

  /** Banks visible time up to `now` and re-derives whether the window clock is running. */
  private refreshActive(now: number): void {
    if (this.activeSince >= 0) this.visibleMs += now - this.activeSince
    if (this.running && this.visible && this.delivering) {
      this.activeSince = now
      this.dueAt = now + WINDOW_MS - this.visibleMs
    } else {
      this.activeSince = -1
      this.dueAt = Number.POSITIVE_INFINITY
    }
    this.lastFrameAt = -1
  }

  private resetWindow(): void {
    this.visibleMs = 0
    this.frames = 0
    this.movingFrames = 0
    this.movingMs = 0
    this.slowFrames = 0
    this.cpuMs = 0
    this.frameBins.fill(0)
    this.inputSamples = 0
    this.inputMaxMs = 0
    this.lateInputs = 0
    this.noopInputs = 0
    this.interruptedInputs = 0
    this.inputBins.fill(0)
    this.inputKinds = {}
    this.inputKindCount = 0
    this.longTaskCount = 0
    this.longTaskMs = 0
    this.drawCalls = 0
    this.triangles = 0
    this.countersValid = true
  }

  /** Counts an input in the window that reports its outcome, within the size the event allows. */
  private countKind(kind: string): void {
    const kinds = this.inputKinds
    let key = kind.length > MAX_INPUT_KIND_LENGTH ? OTHER_KIND : kind
    if (kinds[key] === undefined) {
      // The last slot is kept for `other`.
      if (key !== OTHER_KIND && this.inputKindCount >= MAX_INPUT_KINDS - 1) key = OTHER_KIND
      if (kinds[key] === undefined) {
        kinds[key] = 0
        if (key !== OTHER_KIND) this.inputKindCount++
      }
    }
    kinds[key]!++
  }

  private interruptInputs(): void {
    const pending = this.pending
    for (let i = 0; i < pending.length; i++) {
      if (pending[i]!.committedAt < 0) this.noopInputs++
      else this.interruptedInputs++
      this.countKind(pending[i]!.kind)
    }
    pending.length = 0
  }

  /** Gives each waiting input its outcome at the end of a delivered frame, or leaves it waiting. */
  private settleInputs(frameEnd: number): void {
    if (!this.visible) return
    const pending = this.pending
    for (let i = pending.length - 1; i >= 0; i--) {
      const entry = pending[i]!
      const delay = frameEnd - entry.at
      if (entry.committedAt < 0) {
        // Its handler has returned without committing it: it changed nothing.
        this.noopInputs++
      } else if (delay > INPUT_TIMEOUT_MS) {
        // Whether or not this frame drew it: over the cap is late, not a sample.
        this.lateInputs++
      } else if (entry.drawn) {
        this.inputSamples++
        if (delay > this.inputMaxMs) this.inputMaxMs = delay
        this.inputBins[histogramBin(delay, VIEWPORT_INPUT_DELAY_EDGES_MS)]!++
      } else {
        continue
      }
      // Unlike splice, removing a completed input this way allocates no array in the frame loop.
      for (let j = i + 1; j < pending.length; j++) pending[j - 1] = pending[j]!
      pending.pop()
      this.countKind(entry.kind)
    }
  }

  private flush(reason: ViewportFlushReason, now: number): void {
    if (this.activeSince >= 0) {
      this.visibleMs += now - this.activeSince
      this.activeSince = now
    }
    // No-ops alone are not worth a window.
    const hasData =
      this.movingFrames >= MIN_MOVING_FRAMES ||
      this.inputSamples + this.lateInputs + this.interruptedInputs > 0
    if (!hasData) {
      // A quiet minute is dropped; a short quiet stretch before the page hid keeps accumulating.
      if (reason === 'interval') this.startNextWindow(now)
      return
    }

    const sample = this.sample()
    const countersValid = this.countersValid && this.renderCounters() !== null
    const frames = this.frames
    const moving = this.movingFrames

    this.emit({
      type: 'viewport_window',
      schema_version: VIEWPORT_TELEMETRY_SCHEMA_VERSION,
      flush_reason: reason,
      window_index: this.windowsEmitted,
      visible_ms: Math.round(this.visibleMs),
      moving_ms: Math.round(this.movingMs),
      moving_frames: moving,
      frame_interval_histogram: Array.from(this.frameBins),
      frame_interval_p50_ms: percentileFromHistogram(
        this.frameBins,
        VIEWPORT_FRAME_INTERVAL_EDGES_MS,
        0.5,
      ),
      frame_interval_p95_ms: percentileFromHistogram(
        this.frameBins,
        VIEWPORT_FRAME_INTERVAL_EDGES_MS,
        0.95,
      ),
      slow_frame_ratio: moving > 0 ? round3(this.slowFrames / moving) : null,
      slow_frame_threshold_ms: this.slowThresholdMs,
      frame_cpu_mean_ms: moving > 0 ? round1(this.cpuMs / moving) : null,
      input_delay_samples: this.inputSamples,
      input_delay_histogram: Array.from(this.inputBins),
      input_delay_p50_ms: percentileFromHistogram(
        this.inputBins,
        VIEWPORT_INPUT_DELAY_EDGES_MS,
        0.5,
      ),
      input_delay_p95_ms: percentileFromHistogram(
        this.inputBins,
        VIEWPORT_INPUT_DELAY_EDGES_MS,
        0.95,
      ),
      input_delay_max_ms: this.inputSamples > 0 ? Math.round(this.inputMaxMs) : null,
      unresolved_inputs: this.lateInputs,
      late_inputs: this.lateInputs,
      noop_inputs: this.noopInputs,
      interrupted_inputs: this.interruptedInputs,
      input_kinds: this.inputKinds,
      node_count: sample.nodeCount,
      quality: sample.quality,
      drawing_buffer: sample.drawingBuffer
        ? drawingBufferBucket(sample.drawingBuffer[0], sample.drawingBuffer[1])
        : null,
      draw_calls: frames > 0 && countersValid ? Math.round(this.drawCalls / frames) : null,
      triangles: frames > 0 && countersValid ? Math.round(this.triangles / frames) : null,
      long_task_count: this.longTasksObserved ? this.longTaskCount : null,
      long_task_ms: this.longTasksObserved ? Math.round(this.longTaskMs) : null,
    })
    this.windowsEmitted++
    if (this.windowsEmitted >= MAX_WINDOWS) {
      this.end()
      this.onDone?.()
      return
    }
    this.startNextWindow(now)
  }

  private startNextWindow(now: number): void {
    this.resetWindow()
    if (this.activeSince >= 0) {
      this.activeSince = now
      this.dueAt = now + WINDOW_MS
    }
  }
}

const round1 = (value: number) => Math.round(value * 10) / 10
const round3 = (value: number) => Math.round(value * 1000) / 1000

// ── The editing side: inputs and live previews ──────────────────────────────
//
// Module-level so call sites deep in an editor need no handle on a viewer.
// With several collecting viewers on a page, notes go to one: the most
// recently activated render loop. The editor has one 3D viewport; counting its edits in
// every viewer would count them twice.

const mounted: ViewportTelemetryCollector[] = []
let current: ViewportTelemetryCollector | null = null
let inputTokens = 0

export function registerViewportTelemetryCollector(
  collector: ViewportTelemetryCollector,
): () => void {
  mounted.push(collector)
  current = collector
  return () => {
    const index = mounted.indexOf(collector)
    if (index >= 0) mounted.splice(index, 1)
    current = mounted[mounted.length - 1] ?? null
  }
}

/** Whether a mounted viewer is collecting: lets a caller skip the work of preparing a note. */
export function isViewportTelemetryActive(): boolean {
  return current !== null
}

// The passed event timestamp, else the one of the event being dispatched if the
// runtime exposes it, else now. Only a stamp on the `performance.now()` clock
// and not ahead of it is usable; an old one is kept, since an input whose
// change shows up six seconds on is a late input, not a fast one.
function inputTime(eventTimeStamp: number | undefined, now: number): number {
  if (eventTimeStamp !== undefined && eventTimeStamp > 0 && eventTimeStamp <= now)
    return eventTimeStamp
  const ambient = (globalThis as { event?: { timeStamp?: unknown } }).event?.timeStamp
  return typeof ambient === 'number' && ambient > 0 && ambient <= now ? ambient : now
}

/**
 * A user input begins, at the entry of its handler: a click that selects, the
 * key that undoes. Returns a token, 0 when no viewer is collecting.
 *
 * Follow it with `commitViewportInput(token)` right after the change it caused
 * is applied, or `discardViewportInput(token)` when it turns out to cause
 * none. Its delay runs from its event to the end of the first frame that
 * started after the commit with that change built. A token neither committed
 * nor discarded by the next frame counts as a no-op.
 *
 * Pass the input event's `timeStamp` as `eventTimeStamp` wherever the event is
 * at hand.
 */
export function beginViewportInput(
  kind: string,
  eventTimeStamp?: number,
  options?: ViewportInputOptions,
): number {
  const collector = current
  if (collector === null) return 0
  const token = ++inputTokens
  collector.beginInput(token, kind, inputTime(eventTimeStamp, performance.now()), options)
  return token
}

/** The change the input behind `token` caused has been applied. */
export function commitViewportInput(token: number): void {
  if (token === 0) return
  const now = performance.now()
  for (let i = mounted.length - 1; i >= 0; i--) {
    if (mounted[i]!.commitInput(token, now)) return
  }
}

/** The input behind `token` caused no change and is not to be counted. */
export function discardViewportInput(token: number): void {
  if (token === 0) return
  for (let i = mounted.length - 1; i >= 0; i--) {
    if (mounted[i]!.discardInput(token)) return
  }
}

/**
 * An input and its change in one call, for a site that only learns of the
 * input once its change is applied (the end of a gesture). Such a site passes
 * `options.baseline`, taken with `viewportBuildBaseline()` before the edit.
 */
export function noteViewportInput(
  kind: string,
  eventTimeStamp?: number,
  options?: ViewportInputOptions,
): void {
  const collector = current
  if (collector === null) return
  const token = ++inputTokens
  const now = performance.now()
  collector.beginInput(token, kind, inputTime(eventTimeStamp, now), options)
  collector.commitInput(token, now)
}

/**
 * What the scene still has to build right now, or null when no viewer is
 * collecting. Taken where a gesture begins and passed to `noteViewportInput`
 * where it ends, so the input waits for what the gesture's edit added and not
 * for what was pending before it.
 */
export function viewportBuildBaseline(): ViewportBuildBaseline | null {
  return current === null ? null : current.baseline()
}

/**
 * A live preview moved (a dragged node, a placement ghost following the
 * pointer): the next frame counts as moving. Camera motion needs no note.
 */
export function notifyViewportActivity(): void {
  current?.pulse()
}
