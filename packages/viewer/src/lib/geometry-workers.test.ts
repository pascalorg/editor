import { expect, test } from 'bun:test'
import { ElementNode } from '@pascal-app/core'
import { SceneDocument } from '@pascal-app/core/document'
import { connectGeometryWorkers } from './geometry-workers'

test('legacy readers queue 128 builds per wave before applying backpressure', async () => {
  const OriginalWorker = globalThis.Worker
  class HeldWorker {
    listeners: ((event: MessageEvent) => void)[] = []
    postMessage(message: { kind: string }) {
      if (message.kind === 'hello')
        queueMicrotask(() => {
          for (const listener of this.listeners)
            listener({ data: { id: 0, hello: true } } as MessageEvent)
        })
    }
    addEventListener(type: string, listener: (event: MessageEvent) => void) {
      if (type === 'message') this.listeners.push(listener)
    }
    terminate() {}
  }
  globalThis.Worker = HeldWorker as unknown as typeof Worker
  const document = new SceneDocument()
  document.transact({ origin: 'local', history: 'record' }, (tx) =>
    tx.createNodes(
      Array.from({ length: 129 }, (_, i) => ({
        node: ElementNode.parse({
          id: `element_wave${i}`,
          containedIn: null,
          bimClass: 'building-element-proxy',
        }),
      })),
    ),
  )
  const service = connectGeometryWorkers(document, () => {})
  try {
    // The handshake spans task continuations, so wait on readiness rather than a tick count.
    for (let i = 0; i < 200 && !service.pool.ready; i++)
      await new Promise((resolve) => setTimeout(resolve, 5))
    expect(service.pool.ready).toBe(true)
    for (let i = 0; i < 129; i++)
      service.read(`element_wave${i}`, 'shape', { kind: 'miters', nodeId: `element_wave${i}` })
    expect(service.pool.pending).toBe(128)
    expect(service.pending('element_wave128')).toBe(true)
  } finally {
    service.dispose()
    document.dispose()
    globalThis.Worker = OriginalWorker
  }
})
