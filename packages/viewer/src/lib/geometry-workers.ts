import {
  DocumentWorkerPool,
  documentWorkerCount,
  type SceneDocument,
} from '@pascal-app/core/document'
import { BufferAttribute, BufferGeometry } from 'three'
import type {
  GeometryBuffers,
  LegacyWorkerOutput,
  LegacyWorkerRequest,
} from '../systems/geometry/legacy-worker-protocol'

/**
 * Jobs a geometry pool may hold before readers report `pending` without queueing more. Workers
 * pipeline their jobs, and frame-polled systems queue a frame's worth at once: a cap of 8 made
 * legacy loads advance about 8 builds per frame.
 */
export const WORKER_MAX_PENDING = 128

let active: ReturnType<typeof connectGeometryWorkers> | undefined
export function connectGeometryWorkers(document: SceneDocument, wake: () => void) {
  const pool = new DocumentWorkerPool<LegacyWorkerRequest, LegacyWorkerOutput>(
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
  const requests = new Map<string, { key: string; output?: LegacyWorkerOutput; failed?: boolean }>()
  const service = {
    pool,
    pending(id: string): boolean {
      if (!pool.available || !document.get(id as never)) return false
      const request = requests.get(id)
      const revision = document.revision()
      if (request?.key.startsWith(`${revision.epoch}:${revision.sequence}:`))
        return !request.failed && !request.output
      // A pool still starting builds nothing yet: callers build on the main thread meanwhile.
      if (!pool.ready) return false
      // Do not prepare dependencies repeatedly while every worker slot is occupied.
      return pool.pending >= WORKER_MAX_PENDING
    },
    read(
      id: string,
      key: string,
      input: LegacyWorkerRequest,
    ): LegacyWorkerOutput | 'pending' | undefined {
      if (!pool.available || !document.get(id as never)) return undefined
      const revision = document.revision()
      key = `${revision.epoch}:${revision.sequence}:${key}`
      let request = requests.get(id)
      if (request?.key === key) {
        if (request.failed) return undefined
        if (!request.output) return 'pending'
        requests.delete(id)
        return request.output
      }
      // Until the pool has seeded and every worker answered, a job would only wait for start-up.
      if (!pool.ready) return undefined
      if (pool.pending >= WORKER_MAX_PENDING) return 'pending'
      request = { key }
      requests.set(id, request)
      const ticket = request
      void pool.run(input).then(
        (output) => {
          if (requests.get(id) !== ticket) return
          ticket.output = output
          wake()
        },
        (error) => {
          if (requests.get(id) !== ticket) return
          if (
            document.revision() !== revision ||
            (error instanceof Error && error.name === 'StaleWorkerResultError')
          )
            requests.delete(id)
          else ticket.failed = true
          wake()
        },
      )
      return 'pending'
    },
    dispose() {
      pool.dispose()
      requests.clear()
      if (active === service) active = undefined
    },
  }
  active = service
  return service
}
export function readWorkerGeometry(id: string, key: string, input: LegacyWorkerRequest) {
  return active?.read(id, key, input)
}
export function workerBufferGeometry(data: GeometryBuffers): BufferGeometry {
  const geometry = new BufferGeometry()
  for (const [name, attribute] of Object.entries(data.attributes))
    geometry.setAttribute(name, new BufferAttribute(attribute.array, attribute.itemSize))
  if (data.indices) geometry.setIndex(new BufferAttribute(data.indices, 1))
  for (const group of data.groups) geometry.addGroup(group.start, group.count, group.materialIndex)
  geometry.userData = data.userData
  return geometry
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

export function isWorkerGeometryPending(id: string): boolean {
  return active?.pending(id) ?? false
}
