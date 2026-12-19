// The wire contract of `<Viewer onTelemetry>`: event shapes, the histogram bin
// edges and the percentile rule. Pure data and arithmetic with no imports, so a
// server that only reads the events can import `@pascal-app/viewer/telemetry`
// without loading the viewer.

export const VIEWPORT_TELEMETRY_SCHEMA_VERSION = 1

/**
 * Upper edges (inclusive, ms) of the frame-interval bins. A histogram has one
 * more bin than edges: the last one holds gaps longer than the last edge.
 */
export const VIEWPORT_FRAME_INTERVAL_EDGES_MS: readonly number[] = [
  8, 12, 17, 21, 25, 30, 34, 42, 50, 67, 84, 100, 150, 200, 300, 500, 1000, 1500,
]

/** Upper edges (inclusive, ms) of the input-delay bins; the extra last bin runs to the 5 s cut-off. */
export const VIEWPORT_INPUT_DELAY_EDGES_MS: readonly number[] = [
  16, 33, 50, 75, 100, 150, 200, 300, 500, 750, 1000, 2000,
]

export type ViewportQuality = 'low' | 'medium' | 'high' | 'ultra'

/**
 * What an input was, named by whoever notes it: the viewer attaches no meaning
 * to the word. Kept to 24 characters and 16 distinct kinds per window; the
 * rest count as `other`.
 */
export type ViewportInputKind = string

export type ViewportGpuFamily =
  | 'apple'
  | 'nvidia'
  | 'amd'
  | 'intel'
  | 'qualcomm'
  | 'arm'
  | 'software'
  | 'other'
  | 'unknown'
export type ViewportCoresBucket = '1-2' | '3-4' | '5-8' | '9-12' | '13+' | 'unknown'
export type ViewportMemoryBucket = '<=2' | '4' | '>=8' | 'unknown'
export type ViewportDrawingBufferBucket = '<1mp' | '1-2mp' | '2-4mp' | '4-8mp' | '>8mp'
export type ViewportFlushReason = 'interval' | 'hidden' | 'pagehide' | 'unmount'

/** What the device is, once per renderer. Coarse on purpose: no GPU model, no exact core count. */
export type ViewportContextEvent = {
  type: 'viewport_context'
  schema_version: 1
  backend: 'webgpu' | 'webgl'
  /** The quality tier the device was classified into, whatever the user then picked. */
  device_tier: ViewportQuality
  software_renderer: boolean
  gpu_family: ViewportGpuFamily
  cores: ViewportCoresBucket
  memory_gb: ViewportMemoryBucket
  /** The quality in effect when the renderer came up. */
  quality: ViewportQuality
  /** Frames per second the render loop is capped at. */
  frame_cap: number
  drawing_buffer: ViewportDrawingBufferBucket
}

/**
 * One window of visible, rendering time: about a minute, or less when the page
 * was hidden or the viewer unmounted. Histograms are counts per bin of
 * `VIEWPORT_FRAME_INTERVAL_EDGES_MS` / `VIEWPORT_INPUT_DELAY_EDGES_MS` (one
 * more bin than edges); sum them across windows before taking a percentile.
 */
export type ViewportWindowEvent = {
  type: 'viewport_window'
  schema_version: 1
  flush_reason: ViewportFlushReason
  /** Position of this window among those this mount emitted, from 0; a mount emits at most 10. */
  window_index: number
  /** Time the page was visible and the render loop was running. */
  visible_ms: number
  /** Sum of the intervals counted in `frame_interval_histogram`. */
  moving_ms: number
  /**
   * Intervals between two consecutive delivered frames that each showed motion:
   * the camera pose changed, or a live preview was updated since the frame before.
   */
  moving_frames: number
  frame_interval_histogram: number[]
  /** Upper edge of the bin holding the percentile; see `percentileFromHistogram`. */
  frame_interval_p50_ms: number | null
  frame_interval_p95_ms: number | null
  /** Share of moving intervals longer than `slow_frame_threshold_ms`. */
  slow_frame_ratio: number | null
  /** 50 ms, or one and a half intervals of the frame cap where that is longer. */
  slow_frame_threshold_ms: number
  /** Mean main-thread time of a frame while moving. */
  frame_cpu_mean_ms: number | null
  /** Inputs whose change was on screen within 5 s: the samples in `input_delay_histogram`. */
  input_delay_samples: number
  input_delay_histogram: number[]
  input_delay_p50_ms: number | null
  input_delay_p95_ms: number | null
  input_delay_max_ms: number | null
  /** Inputs whose change was applied and not on screen within 5 s. Same count as `late_inputs`. */
  unresolved_inputs: number
  late_inputs: number
  /** Inputs that changed nothing: a paint with the same finish, a move back to where it was. */
  noop_inputs: number
  /** Inputs cut short before their frame: the page hid, the render loop paused, the viewer unmounted. */
  interrupted_inputs: number
  /**
   * Inputs by kind, counted in the window that reports their outcome: the sum
   * is `input_delay_samples + unresolved_inputs + noop_inputs + interrupted_inputs`.
   */
  input_kinds: Record<ViewportInputKind, number>
  node_count: number
  /** The quality in effect at the end of the window. */
  quality: ViewportQuality
  drawing_buffer: ViewportDrawingBufferBucket | null
  /** Mean per delivered frame over the window; null when the renderer's counters are unavailable. */
  draw_calls: number | null
  triangles: number | null
  /** Null where the browser does not report long tasks. */
  long_task_count: number | null
  long_task_ms: number | null
}

/**
 * How long a scene took to be ready, once per scene identity (`sceneReadyKey`).
 * An empty scene is not a load: a host that mounts the viewer before its scene
 * arrives gets one event, for the scene.
 */
export type ViewportLoadEvent = {
  type: 'viewport_load'
  schema_version: 1
  /**
   * To scene ready, from the viewer mounting for the first scene it shows, and
   * from the scene key changing for the ones after.
   */
  ready_ms: number
  node_count: number
  /** Readiness was declared by the give-up cap, not by the scene settling. */
  timed_out: boolean
  /** The page was hidden at some point while loading, which stalls frames. */
  hidden_during_load: boolean
  /** As in `viewport_context`; null when the scene was ready before a renderer reported. */
  backend: 'webgpu' | 'webgl' | null
  device_tier: ViewportQuality | null
}

export type ViewportTelemetryEvent = ViewportContextEvent | ViewportWindowEvent | ViewportLoadEvent
export type ViewportTelemetryHandler = (event: ViewportTelemetryEvent) => void

/** Bin of `value` in a histogram over `edges`: the first edge at or above it, else the overflow bin. */
export function histogramBin(value: number, edges: readonly number[]): number {
  for (let i = 0; i < edges.length; i++) {
    if (value <= edges[i]!) return i
  }
  return edges.length
}

/** The bin holding the sample at `quantile`'s rank, or -1 without samples. */
function percentileBin(counts: ArrayLike<number>, quantile: number): number {
  let total = 0
  for (let i = 0; i < counts.length; i++) total += counts[i]!
  if (total === 0) return -1
  const rank = Math.max(1, Math.ceil(total * quantile))
  let seen = 0
  for (let i = 0; i < counts.length; i++) {
    seen += counts[i]!
    if (seen >= rank) return i
  }
  return counts.length - 1
}

/**
 * A percentile from bin counts: the upper edge of the bin holding the sample
 * at that rank, so the true value is at or below it. Null without samples.
 *
 * The overflow bin has no upper edge and reports the last edge too, where it
 * is a lower bound: a result equal to the last edge means "that or less" from
 * the last regular bin and "more than that" from the overflow bin.
 * `isOverflowPercentile` tells the two apart.
 */
export function percentileFromHistogram(
  counts: ArrayLike<number>,
  edges: readonly number[],
  quantile: number,
): number | null {
  const bin = percentileBin(counts, quantile)
  return bin < 0 ? null : edges[Math.min(bin, edges.length - 1)]!
}

/** Whether that percentile falls in the overflow bin: the true value is above the last edge. */
export function isOverflowPercentile(
  counts: ArrayLike<number>,
  edges: readonly number[],
  quantile: number,
): boolean {
  return percentileBin(counts, quantile) >= edges.length
}
