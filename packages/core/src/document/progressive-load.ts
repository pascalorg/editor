import type { SceneVersionFields } from '../ingress/normalize-scene'
import { NewerSceneVersionError } from '../ingress/upgrade-error'
import { randomId } from '../lib/random-id'
import type { AnyNode } from '../schema/types'
import type { SceneSnapshot } from '../store/history-control'
import { prepareSceneSnapshotChunked } from '../store/use-scene'
import { sceneLoadStages } from './load-stages'
import type { SceneDocument } from './scene-document'
import { DOCUMENT_WORKER_HANDSHAKE_MS, type DocumentWorkerPort, yieldToTask } from './worker'

/**
 * Inputs below these sizes load on the main thread in one stage (JSON characters, or graph
 * nodes), as before workers: booting the load worker and compiling the active storey first,
 * then the rest, cost more than parsing and publishing a house of this size at once.
 */
const SMALL_LOAD_CHARS = 2 * 1024 * 1024
const SMALL_LOAD_NODES = 2000

export async function loadSceneProgressively(
  document: SceneDocument,
  input:
    | string
    | (SceneVersionFields & {
        nodes: Record<string, unknown>
        rootNodeIds: string[]
        collections?: Record<string, unknown>
        materials?: Record<string, unknown>
        installedPlugins?: string[]
      }),
  options: {
    defaultInstalledPlugins?: string[]
    activeLevel?: string
    signal?: AbortSignal
    onStage?: (final: boolean) => void | Promise<void>
    onTask?: (milliseconds: number) => void
    createWorker?: () => DocumentWorkerPort
    handshakeMs?: number
    /** JSON size below which a load runs on the main thread in one stage (tests set 0). */
    smallLoadChars?: number
    prepareNodes?: (nodes: Record<string, unknown>) => Record<string, unknown>
  } = {},
): Promise<void> {
  options.signal?.throwIfAborted()
  const previous = document.snapshot()
  let expected = document.revision()
  const epoch = randomId()
  let complete = false
  const check = () => {
    options.signal?.throwIfAborted()
    if (document.revision() !== expected) throw new Error('Scene load superseded')
  }
  const publish = async (snapshot: SceneSnapshot, final: boolean) => {
    check()
    if (options.prepareNodes) {
      const nodes: SceneSnapshot['nodes'] = {}
      const entries = Object.entries(snapshot.nodes)
      let started = performance.now()
      for (let offset = 0; offset < entries.length; offset += 64) {
        check()
        Object.assign(
          nodes,
          options.prepareNodes(Object.fromEntries(entries.slice(offset, offset + 64))),
        )
        if (performance.now() - started >= 4) {
          options.onTask?.(performance.now() - started)
          await yieldToTask()
          started = performance.now()
        }
      }
      snapshot = { ...snapshot, nodes }
    }
    check()
    await document.loadChunked(snapshot, {
      budgetMs: 4,
      yieldTask: yieldToTask,
      epoch,
      expectedEpoch: expected.epoch,
      signal: options.signal,
      onChunk: (ms) => {
        // Capture the published revision (including replay settlers) before a
        // host callback or queued task can replace it between stages.
        const current = document.revision()
        if (current.epoch === epoch && current !== expected) {
          expected = current
          complete = final
        }
        options.onTask?.(ms)
      },
    })
    check()
    await options.onStage?.(final)
    check()
  }
  let worker: DocumentWorkerPort | undefined
  let workerFailed = false
  let handshake: ReturnType<typeof setTimeout> | undefined
  // A house parses and migrates on the main thread faster than a worker chunk boots; the worker
  // and the active-storey stage earn their start-up only on large inputs.
  const small =
    !options.createWorker &&
    (typeof input === 'string'
      ? input.length < (options.smallLoadChars ?? SMALL_LOAD_CHARS)
      : (options.smallLoadChars ?? 1) > 0 && Object.keys(input.nodes).length < SMALL_LOAD_NODES)
  try {
    try {
      if (!small)
        worker =
          options.createWorker?.() ??
          new Worker(new URL('./load.worker.js', import.meta.url), { type: 'module' })
    } catch {
      workerFailed = true
    }
    if (worker) {
      const port = worker
      let snapshot: SceneSnapshot
      let waiting:
        | {
            resolve: (value: { snapshot: SceneSnapshot; final: boolean } | null) => void
            reject: (error: Error) => void
          }
        | undefined
      let failure: Error | undefined
      const fail = (error: Error) => {
        failure = error
        waiting?.reject(error)
        waiting = undefined
      }
      const abort = () => fail(new Error('Scene load aborted'))
      options.signal?.addEventListener('abort', abort, { once: true })
      port.addEventListener('error', () => {
        workerFailed = true
        fail(new Error('Scene load worker failed'))
      })
      port.addEventListener('messageerror', () => {
        workerFailed = true
        fail(new Error('Unreadable scene load reply'))
      })
      port.addEventListener('message', (event) => {
        if (failure) return
        const message = event.data
        if (message.kind === 'hello') clearTimeout(handshake)
        else if (message.kind === 'error')
          fail(
            message.code === 'newer_scene_version'
              ? new NewerSceneVersionError()
              : new Error(message.error),
          )
        else if (message.kind === 'begin') snapshot = { ...message.header, nodes: {} }
        else if (message.kind === 'nodes') {
          for (const node of message.nodes as AnyNode[]) snapshot.nodes[node.id] = node
        } else if (message.kind === 'publish') {
          waiting?.resolve({ snapshot, final: message.final })
          waiting = undefined
        } else if (message.kind === 'done') {
          waiting?.resolve(null)
          waiting = undefined
        }
      })
      const send = (message: unknown) => {
        try {
          port.postMessage(message)
        } catch (error) {
          workerFailed = true
          fail(error instanceof Error ? error : new Error(String(error)))
        }
      }
      // A worker that never evaluates may not raise `error`; its silence means the main thread.
      handshake = setTimeout(() => {
        workerFailed = true
        fail(new Error('Scene load worker did not answer'))
      }, options.handshakeMs ?? DOCUMENT_WORKER_HANDSHAKE_MS)
      send({ kind: 'hello' })
      const receive = (start: () => void | Promise<void>) =>
        new Promise<{ snapshot: SceneSnapshot; final: boolean } | null>((resolve, reject) => {
          if (failure) {
            reject(failure)
            return
          }
          waiting = { resolve, reject }
          Promise.resolve().then(start).catch(reject)
        })
      // A worker may fail to start. Once publication begins, replaying the
      // input would repeat host side effects and could overwrite host edits.
      let publishing = false
      try {
        let stage = await receive(async () => {
          if (typeof input === 'string')
            send({
              kind: 'prepare',
              json: input,
              activeLevel: options.activeLevel,
              defaultInstalledPlugins: options.defaultInstalledPlugins,
            })
          else {
            const { nodes, ...header } = input
            send({ kind: 'begin', header })
            const values = Object.values(nodes)
            // Keep messages small, but share the task budget between cheap
            // messages. A timer per message stalls large imports on busy tabs.
            let started = performance.now()
            for (let offset = 0; offset < values.length; offset += 64) {
              check()
              if (failure) throw failure
              send({ kind: 'nodes', nodes: values.slice(offset, offset + 64) })
              if (performance.now() - started >= 4) {
                await yieldToTask()
                started = performance.now()
              }
            }
            check()
            if (failure) throw failure
            send({
              kind: 'prepare',
              activeLevel: options.activeLevel,
              defaultInstalledPlugins: options.defaultInstalledPlugins,
            })
          }
        })
        while (stage) {
          publishing = true
          await publish(stage.snapshot, stage.final)
          if (stage.final) return
          stage = await receive(() => send({ kind: 'next' }))
        }
        return
      } catch (error) {
        if (publishing || !workerFailed) throw error
      } finally {
        options.signal?.removeEventListener('abort', abort)
      }
    }
    check()
    const raw = typeof input === 'string' ? JSON.parse(input) : input
    if (!raw.nodes || !Array.isArray(raw.rootNodeIds)) throw new Error('Invalid scene graph')
    const snapshot = await prepareSceneSnapshotChunked(
      raw.rootNodeIds.length ? raw.nodes : {},
      raw.rootNodeIds,
      {
        ...raw,
        installedPlugins: raw.installedPlugins ?? options.defaultInstalledPlugins ?? [],
        hasExplicitPluginInstallState: raw.installedPlugins !== undefined,
      },
      { onTask: options.onTask, signal: options.signal },
    )
    const stages = small ? [snapshot] : sceneLoadStages(snapshot, options.activeLevel)
    for (const [index, stage] of stages.entries()) await publish(stage, index === stages.length - 1)
  } catch (error) {
    // An interrupted preview is incomplete even after a host write. Preserve
    // edits to a complete scene and never roll back another load's epoch.
    const current = document.revision()
    if (current.epoch === epoch && (!complete || current === expected)) document.load(previous)
    throw error
  } finally {
    clearTimeout(handshake)
    worker?.terminate()
  }
}
