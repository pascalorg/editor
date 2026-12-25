import {
  DocumentWorkerPool,
  documentWorkerCount,
  type SceneDocument,
} from '@pascal-app/core/document'
import type { PageWorkerOutput, PageWorkerRequest } from '../engine/compiler/page-worker'
export const WORKER_MAX_PENDING = 128

export function connectGeometryWorkers(document: SceneDocument) {
  const pool = new DocumentWorkerPool<PageWorkerRequest, PageWorkerOutput>(
    document,
    () =>
      new Worker(new URL('../systems/geometry/legacy.worker.js', import.meta.url), {
        type: 'module',
      }),
    Math.max(
      1,
      Math.floor(
        documentWorkerCount(typeof navigator === 'undefined' ? 4 : navigator.hardwareConcurrency) /
          2,
      ),
    ),
  )
  return { pool, dispose: () => pool.dispose() }
}

type PlainWorkerReader = (
  nodeId: import('@pascal-app/core').AnyNodeId,
  createWorker: () => import('@pascal-app/core/document').DocumentWorkerPort,
) => import('@pascal-app/core/geometry').PlainGeometryResult | 'pending' | undefined
let plainReader: PlainWorkerReader | undefined
export function connectPlainWorkerReader(reader: PlainWorkerReader): () => void {
  plainReader = reader
  return () => {
    if (plainReader === reader) plainReader = undefined
  }
}
export function readPlainWorkerGeometry(
  nodeId: import('@pascal-app/core').AnyNodeId,
  createWorker: () => import('@pascal-app/core/document').DocumentWorkerPort,
) {
  return plainReader?.(nodeId, createWorker)
}
