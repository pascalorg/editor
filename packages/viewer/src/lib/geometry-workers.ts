import {
  DocumentWorkerPool,
  type DocumentWorkerPort,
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
/** How long a kind's geometry waits for its new worker pool before building on the main thread. */
const KIND_POOL_START_WAIT_MS = 1500

const workerCount = () =>
  Math.max(
    1,
    Math.floor(
      documentWorkerCount(typeof navigator === 'undefined' ? 4 : navigator.hardwareConcurrency) / 2,
    ),
  )

type KindJob = { key: string; input: unknown; output?: unknown; done?: boolean; failed?: boolean }
/** A kind worker's answer, the input it answered, and whether that input is the one asked now. */
export type KindWorkerAnswer = { output: unknown; input: unknown; current: boolean }

let active: ReturnType<typeof connectGeometryWorkers> | undefined
export function connectGeometryWorkers(document: SceneDocument, wake: () => void) {
  const pool = new DocumentWorkerPool<LegacyWorkerRequest, LegacyWorkerOutput>(
    document,
    () =>
      new Worker(new URL('../systems/geometry/legacy.worker.js', import.meta.url), {
        type: 'module',
      }),
    workerCount(),
  )

  const requests = new Map<string, { key: string; output?: LegacyWorkerOutput; failed?: boolean }>()
  const kindPools = new Map<() => DocumentWorkerPort, DocumentWorkerPool<unknown, unknown>>()
  const kindJobs = new Map<string, KindJob>()
  const kindPoolStarts = new WeakMap<object, number>()
  let wakeQueued = false
  /** A pool still starting answers nothing yet: look again shortly, as no job will wake us. */
  const wakeSoon = () => {
    if (wakeQueued) return
    wakeQueued = true
    setTimeout(() => {
      wakeQueued = false
      wake()
    }, 50)
  }
  const service = {
    pool,
    kindPools: () => [...kindPools.values()],
    /**
     * One job a node at a time. A node whose inputs move on while its job is out (a drag) waits
     * for that job, is shown what it answered, and is asked again with its inputs as they are now.
     */
    kind(
      id: string,
      key: string,
      create: () => DocumentWorkerPort,
      input: unknown,
    ): KindWorkerAnswer | 'pending' | undefined {
      let kindPool = kindPools.get(create)
      if (!kindPool) {
        kindPool = new DocumentWorkerPool<unknown, unknown>(document, create, workerCount())
        kindPools.set(create, kindPool)
        kindPoolStarts.set(kindPool, performance.now())
      }
      if (!kindPool.available) return undefined
      if (!document.get(id as never)) {
        kindJobs.delete(id)
        return undefined
      }
      if (!kindPool.ready) {
        // Briefly, a load waits for its workers rather than building everything here first; a
        // pool slower to start than that leaves the main thread building until it answers.
        if (performance.now() - (kindPoolStarts.get(kindPool) ?? 0) > KIND_POOL_START_WAIT_MS)
          return undefined
        wakeSoon()
        return 'pending'
      }
      const revision = document.revision()
      key = `${revision.epoch}:${revision.sequence}:${key}`
      const job = kindJobs.get(id)
      if (job && !job.done) return 'pending'
      if (job?.key === key) {
        kindJobs.delete(id)
        return job.failed ? undefined : { output: job.output, input: job.input, current: true }
      }
      if (kindPool.pending >= WORKER_MAX_PENDING) return 'pending'
      const next: KindJob = { key, input }
      kindJobs.set(id, next)
      void kindPool.run(input).then(
        (output) => {
          // Deleted while its job was out: nothing will ask for it again, so nothing is kept.
          if (!document.get(id as never)) {
            if (kindJobs.get(id) === next) kindJobs.delete(id)
            return
          }
          next.output = output
          next.done = true
          wake()
        },
        (error) => {
          // A result built on a scene since edited is asked for again, not given up on.
          if (
            !document.get(id as never) ||
            (error instanceof Error && error.name === 'StaleWorkerResultError')
          ) {
            if (kindJobs.get(id) === next) kindJobs.delete(id)
          } else {
            next.failed = true
            next.done = true
          }
          wake()
        },
      )
      return job && !job.failed
        ? { output: job.output, input: job.input, current: false }
        : 'pending'
    },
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
      for (const kindPool of kindPools.values()) kindPool.dispose()
      kindPools.clear()
      kindJobs.clear()
      if (active === service) active = undefined
    },
  }
  active = service
  return service
}
/** def.geometryOffThread's worker, asked for a node under the key of its current inputs. */
export function readKindWorkerGeometry(
  id: string,
  key: string,
  create: () => DocumentWorkerPort,
  input: unknown,
) {
  return active?.kind(id, key, create, input)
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
