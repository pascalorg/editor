import {
  extractRawBoxes,
  type KindReadings,
  type NodesRecord,
  type RawBoxBatch,
} from './ultra-sdf-extract'

export type SdfWorkerRequest = {
  kind: 'ultra-sdf-extract'
  revision: number
  nodes: NodesRecord
  /** What their kinds say of them: none is registered here. */
  kinds: KindReadings
}

export type SdfWorkerResponse = {
  kind: 'ultra-sdf-extract-result'
  revision: number
  batch: RawBoxBatch | null
  extractMs: number
}

// Guard against main-thread imports (unit tests & synchronous fallback).
if ('DedicatedWorkerGlobalScope' in globalThis) {
  globalThis.addEventListener('message', ({ data }: MessageEvent<SdfWorkerRequest>) => {
    if (data?.kind !== 'ultra-sdf-extract') return
    const t0 = performance.now()
    let batch: RawBoxBatch | null = null
    try {
      batch = extractRawBoxes(data.nodes, data.kinds)
    } catch {
      batch = null
    }
    const extractMs = performance.now() - t0
    const response: SdfWorkerResponse = {
      kind: 'ultra-sdf-extract-result',
      revision: data.revision,
      batch,
      extractMs,
    }
    globalThis.postMessage(response, {
      transfer: batch ? [batch.data.buffer] : [],
    })
  })
}
