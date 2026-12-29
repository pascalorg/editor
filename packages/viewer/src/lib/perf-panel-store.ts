// Bridge between the in-canvas collector (perf-monitor.tsx) and the DOM panel
// (perf-panel.tsx), which is mounted outside the canvas and subscribes here.
// Plain module: no React, so the engine side can publish without it.

export const OPT_VIEW_MODES = ['off', 'bundles', 'lod', 'culling', 'shading'] as const
export type OptimizationDebugMode = (typeof OPT_VIEW_MODES)[number]
export type OptimizationView = { mode: OptimizationDebugMode; freeze: boolean }
export type LodTier = 'lod0' | 'lod1' | 'lod2' | 'proxy' | 'linked' | 'noLod'
export type LodCounts = Record<LodTier, { meshes: number; triangles: number }>
export type OptimizationCounts = {
  lod?: LodCounts
  visibleMeshes: number
  hiddenMeshes: number
  visibleTriangles: number
  hiddenTriangles: number
  nearPom: number
  farPom: number
}
export type OptimizationStatus = {
  bundles: { draws: number; total: number; reason?: string }
  drs: { scale: number; gpuBound: boolean } | null
  shadowRate: number
  shadowFailures: number
  probes: { published: number; pending: boolean; paused: boolean } | null
  aoInvalidations: number
  counts: OptimizationCounts | null
}

export function parseOptimizationView(search: string): OptimizationView {
  const params = new URLSearchParams(search)
  const requested = params.get('optView') ?? (params.get('optFreeze') === '1' ? 'culling' : 'off')
  const mode = OPT_VIEW_MODES.find((name) => name === requested) ?? 'off'
  return { mode, freeze: mode === 'culling' && params.get('optFreeze') === '1' }
}

let view = parseOptimizationView(
  typeof window === 'undefined' ? '' : (window.location?.search ?? ''),
)
const viewListeners = new Set<() => void>()

export const readOptimizationView = () => view

export function subscribeOptimizationView(listener: () => void) {
  viewListeners.add(listener)
  return () => {
    viewListeners.delete(listener)
  }
}

export function setOptView(mode: OptimizationDebugMode, freeze = false) {
  if (!OPT_VIEW_MODES.includes(mode)) return
  const next = { mode, freeze: mode === 'culling' && freeze }
  if (next.mode === view.mode && next.freeze === view.freeze) return
  view = next
  for (const listener of viewListeners) listener()
}

export type PerfTrackLine = { name: string; totalMs: number; count: number; maxMs: number }

export type PerfStats = {
  optimization?: OptimizationStatus
  fps: number
  frameMs: number
  frameMaxMs: number
  encodeMs: number
  encodeMaxMs: number
  gpuMs: number
  gpuMaxMs: number
  gpuTracked: boolean
  queueMs: number
  queueMaxMs: number
  drawCalls: number
  triangles: number
  batch: PerfBatchStats
  dirty: number
  dirtyDetail: string
  geometries: number
  textures: number
  gpuBytes: number
  heapBytes: number
  meshes: number
  lines: number
  sprites: number
  lights: number
  tracks: PerfTrackLine[]
}

let current: PerfStats | null = null
const listeners = new Set<() => void>()

export function publishPerfStats(stats: PerfStats): void {
  current = stats
  for (const listener of listeners) listener()
}

// An on-demand view may return to rest before the next 500 ms perf sample.
export function publishOptimizationCounts(counts: OptimizationCounts | null) {
  if (!current?.optimization || current.optimization.counts === counts) return
  publishPerfStats({ ...current, optimization: { ...current.optimization, counts } })
}

export function subscribePerfStats(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function readPerfStats(): PerfStats | null {
  return current
}

/**
 * Batch membership, published by the batch systems themselves (the panel's
 * collector cannot read their stores across packages). Stable truth — items
 * and instances currently drawn through batch containers — unlike the
 * per-pass `_multiDrawCount`, which snapshots whichever camera (main, shadow,
 * outline) culled the batch last and flips between passes. On WebGPU each
 * batched instance still counts once in `drawCalls` (the backend loops
 * drawIndexed per visible instance), so without this row a batched scene
 * looks no cheaper than an unbatched one — the saving is encode cost per
 * call, not call count.
 */
export type PerfBatchStats = {
  items: number
  instances: number
  containers: number
  releases?: number
  joins?: number
  geometryReplacements?: number
  overflowRebuilds?: number
  wallDrain?: {
    initialBuildActive: boolean
    wallsConsumedThisFrame: number
    budgetExits: number
    heavyExits: number
    drainedExits: number
    capExits: number
    pendingNeighbours: number
    firstBuilds: number
    reinvalidationBuilds: number
    neighbourEnqueues: number
  }
  geometryBytesCopied?: number
}

let batchStats: PerfBatchStats = { items: 0, instances: 0, containers: 0 }

export function publishPerfBatchStats(stats: Partial<PerfBatchStats>): void {
  batchStats = { ...batchStats, ...stats }
}

export function readPerfBatchStats(): PerfBatchStats {
  return batchStats
}
