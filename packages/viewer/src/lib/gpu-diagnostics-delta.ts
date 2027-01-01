import {
  GPU_BUFFER_BUCKETS,
  type GpuBufferBucket,
  type GpuPipelineDiagnostics,
} from './gpu-pipeline-diagnostics'

export type GpuDiagnosticsDelta = {
  /** Only the usages that created something. */
  buffersByUsage: Partial<Record<GpuBufferBucket, { count: number; mb: number }>>
  capturePipelines: number
  livePipelines: number
  /** Pipelines rebuilt from a state that already had one. */
  duplicatePipelines: number
}

/** A lower reading means the counter was reset in between. */
const since = (before: number, after: number) => (after < before ? after : after - before)

/** What the device created between two snapshots, or null when that is nothing. */
export function diffGpuDiagnostics(
  before: GpuPipelineDiagnostics,
  after: GpuPipelineDiagnostics,
): GpuDiagnosticsDelta | null {
  const buffersByUsage: GpuDiagnosticsDelta['buffersByUsage'] = {}
  for (const bucket of GPU_BUFFER_BUCKETS) {
    const count = since(before.buffersByUsage[bucket].count, after.buffersByUsage[bucket].count)
    if (!count) continue
    const bytes = since(before.buffersByUsage[bucket].bytes, after.buffersByUsage[bucket].bytes)
    buffersByUsage[bucket] = { count, mb: Number((bytes / 1024 ** 2).toFixed(3)) }
  }
  const pipelines = (key: 'capture' | 'live' | 'duplicates') =>
    since(before.renderPipelines[key], after.renderPipelines[key])
  const capturePipelines = pipelines('capture')
  const livePipelines = pipelines('live')
  if (!capturePipelines && !livePipelines && !Object.keys(buffersByUsage).length) return null
  return {
    buffersByUsage,
    capturePipelines,
    livePipelines,
    duplicatePipelines: pipelines('duplicates'),
  }
}
