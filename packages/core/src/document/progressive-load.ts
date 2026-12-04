import { randomId } from '../lib/random-id'
import type { AnyNode, AnyNodeId } from '../schema/types'
import type { SceneSnapshot } from '../store/history-control'
import type { SceneDocument } from './scene-document'
import type { DocumentWorkerPort } from './worker'

export async function loadSceneProgressively(
  document: SceneDocument,
  input:
    | string
    | {
        nodes: Record<string, unknown>
        rootNodeIds: string[]
        collections?: Record<string, unknown>
        materials?: Record<string, unknown>
        installedPlugins?: string[]
      },
  options: {
    defaultInstalledPlugins?: string[]
    activeLevel?: string
    signal?: AbortSignal
    onStage?: (final: boolean) => void | Promise<void>
    onTask?: (milliseconds: number) => void
    createWorker?: () => DocumentWorkerPort
    prepareNodes?: (nodes: Record<string, unknown>) => Record<string, unknown>
  } = {},
): Promise<void> {
  options.signal?.throwIfAborted()
  const worker: DocumentWorkerPort =
    options.createWorker?.() ??
    new Worker(new URL('./load.worker.js', import.meta.url), { type: 'module' })
  const epoch = randomId()
  const yieldTask = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
  let snapshot: SceneSnapshot
  try {
    await new Promise<void>((resolve, reject) => {
      const abort = () => reject(options.signal?.reason ?? new Error('Scene load aborted'))
      options.signal?.addEventListener('abort', abort, { once: true })
      const finish = (error?: unknown) => {
        options.signal?.removeEventListener('abort', abort)
        if (error) reject(error)
        else resolve()
      }
      worker.addEventListener('error', () => finish(new Error('Scene load worker failed')))
      worker.addEventListener('messageerror', () =>
        finish(new Error('Unreadable scene load reply')),
      )
      worker.addEventListener('message', (event) => {
        const message = event.data
        if (message.kind === 'error') {
          finish(new Error(message.error))
          return
        }
        if (message.kind === 'done') {
          finish()
          return
        }
        if (message.kind === 'begin') snapshot = { ...message.header, nodes: {} }
        else if (message.kind === 'nodes') {
          const started = performance.now()
          const nodes = Object.fromEntries(
            (message.nodes as AnyNode[]).map((node) => [node.id, node]),
          )
          Object.assign(snapshot.nodes, options.prepareNodes?.(nodes) ?? nodes)
          options.onTask?.(performance.now() - started)
        } else if (message.kind === 'publish') {
          void document
            .loadChunked(snapshot, {
              budgetMs: 4,
              epoch,
              signal: options.signal,
              onChunk: options.onTask,
            })
            .then(async () => {
              options.signal?.throwIfAborted()
              await options.onStage?.(message.final)
              await yieldTask()
              options.signal?.throwIfAborted()
              worker.postMessage({ kind: 'next' })
            })
            .catch(finish)
        }
      })
      void (async () => {
        if (typeof input === 'string')
          worker.postMessage({
            kind: 'prepare',
            json: input,
            activeLevel: options.activeLevel,
            defaultInstalledPlugins: options.defaultInstalledPlugins,
          })
        else {
          const { nodes, ...header } = input
          worker.postMessage({
            kind: 'begin',
            header: {
              ...header,
              hasExplicitPluginInstallState: header.installedPlugins !== undefined,
            },
          })
          let chunk: unknown[] = []
          for (const id in nodes) {
            chunk.push(nodes[id as AnyNodeId])
            if (chunk.length < 64) continue
            options.signal?.throwIfAborted()
            worker.postMessage({ kind: 'nodes', nodes: chunk })
            chunk = []
            await yieldTask()
          }
          if (chunk.length) worker.postMessage({ kind: 'nodes', nodes: chunk })
          worker.postMessage({
            kind: 'prepare',
            activeLevel: options.activeLevel,
            defaultInstalledPlugins: options.defaultInstalledPlugins,
          })
        }
      })().catch(finish)
    })
  } finally {
    worker.terminate()
  }
}
