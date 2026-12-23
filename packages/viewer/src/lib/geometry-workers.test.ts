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

test("a kind's worker keeps one job a node out, showing a drag's last answer until it catches up", async () => {
  /** Answers each job with its own input, when the test releases it. */
  const held: (() => void)[] = []
  class EchoWorker {
    listeners: ((event: MessageEvent) => void)[] = []
    postMessage(message: { kind: string; id?: number; revision?: unknown; input?: unknown }) {
      const send = (data: unknown) => {
        for (const listener of this.listeners) listener({ data } as MessageEvent)
      }
      if (message.kind === 'hello') queueMicrotask(() => send({ id: 0, hello: true }))
      if (message.kind === 'job')
        held.push(() => send({ id: message.id, revision: message.revision, output: message.input }))
    }
    addEventListener(type: string, listener: (event: MessageEvent) => void) {
      if (type === 'message') this.listeners.push(listener)
    }
    terminate() {}
  }
  const create = () => new EchoWorker() as unknown as Worker
  const document = new SceneDocument()
  const element = ElementNode.parse({
    id: 'element_dragged',
    containedIn: null,
    bimClass: 'building-element-proxy',
  })
  document.transact({ origin: 'local', history: 'record' }, (tx) =>
    tx.createNodes([{ node: element }]),
  )
  const service = connectGeometryWorkers(document, () => {})
  const ask = (key: string) => service.kind(element.id, key, create, { at: key })
  const release = async () => {
    for (const answer of held.splice(0)) answer()
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  try {
    for (let i = 0; i < 200 && ask('') === 'pending' && held.length === 0; i++)
      await new Promise((resolve) => setTimeout(resolve, 5))
    // The committed shape: asked once, answered, shown as current.
    await release()
    expect(ask('')).toEqual({ output: { at: '' }, input: { at: '' }, current: true })
    // A drag: its first step goes out; later steps wait for it rather than queue behind it.
    expect(ask('step 1')).toBe('pending')
    expect(ask('step 2')).toBe('pending')
    expect(held.length).toBe(1)
    await release()
    // Step 1's answer is shown meanwhile, and step 3, the shape now, goes out.
    expect(ask('step 3')).toEqual({
      output: { at: 'step 1' },
      input: { at: 'step 1' },
      current: false,
    })
    expect(ask('step 3')).toBe('pending')
    await release()
    expect(ask('step 3')).toEqual({
      output: { at: 'step 3' },
      input: { at: 'step 3' },
      current: true,
    })
  } finally {
    service.dispose()
    document.dispose()
  }
})
