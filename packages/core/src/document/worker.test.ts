import { expect, test } from 'bun:test'
import { BuildingNode } from '../schema/nodes/building'
import { ElementNode } from '../schema/nodes/element'
import { LevelNode } from '../schema/nodes/level'
import { getLevelElevations } from '../services/storey'
import { loadSceneProgressively } from './progressive-load'
import { SceneDocument } from './scene-document'
import { SceneSerializer } from './serializer'
import {
  createDocumentWorkerHandler,
  type DocumentWorkerMessage,
  DocumentWorkerPool,
  type DocumentWorkerPort,
  documentWorkerCount,
  StaleWorkerResultError,
} from './worker'

function scene() {
  const building = BuildingNode.parse({
    id: 'building_worker',
    children: ['level_first', 'level_active'],
  })
  const first = LevelNode.parse({
    id: 'level_first',
    parentId: building.id,
    children: ['element_first'],
  })
  const active = LevelNode.parse({
    id: 'level_active',
    parentId: building.id,
    level: 1,
    children: ['element_active'],
  })
  const a = ElementNode.parse({
    bimClass: 'building-element-proxy',
    id: 'element_first',
    parentId: first.id,
    containedIn: first.id,
  })
  const b = ElementNode.parse({
    bimClass: 'building-element-proxy',
    id: 'element_active',
    parentId: active.id,
    containedIn: active.id,
  })
  return {
    nodes: {
      [building.id]: building,
      [first.id]: first,
      [active.id]: active,
      [a.id]: a,
      [b.id]: b,
    },
    rootNodeIds: [building.id],
    collections: {},
    materials: {},
    installedPlugins: [],
  }
}

test('serializer worker follows edits, undo, and replacement epochs without resending graphs', async () => {
  const document = new SceneDocument(scene())
  const serializer = new SceneSerializer(document)
  try {
    const original = await serializer.checkpoint()
    expect(original.nodeCount).toBe(5)
    expect(original.json).toBe(JSON.stringify(document.snapshot()))
    document.transact({ origin: 'local', history: 'record' }, (tx) =>
      tx.updateNode('element_active', { name: 'Changed' }),
    )
    const changed = await serializer.checkpoint()
    expect(JSON.parse(changed.json).nodes.element_active.name).toBe('Changed')
    expect(serializer.pool.stats.postedPatches).toBe(1)
    document.history.undo()
    expect((await serializer.checkpoint()).json).toBe(original.json)
    document.load({ ...scene(), nodes: {}, rootNodeIds: [] })
    expect((await serializer.checkpoint()).nodeCount).toBe(0)
  } finally {
    serializer.dispose()
  }
})

test('progressive worker publishes the requested active level before other geometry', async () => {
  const document = new SceneDocument()
  const publications: string[][] = []
  const epochs: string[] = []
  await loadSceneProgressively(document, JSON.stringify(scene()), {
    activeLevel: 'level_active',
    smallLoadChars: 0,
    onStage: () => {
      publications.push(document.query({}).map((node) => node.id))
      epochs.push(document.revision().epoch)
      expect(getLevelElevations(document.view().nodes).get('level_active')?.baseY).toBe(2.5)
    },
  })
  expect(publications).toHaveLength(2)
  expect(publications[0]).toContain('element_active')
  expect(publications[0]).not.toContain('element_first')
  expect(publications[1]).toContain('element_first')
  expect(epochs[0]).toBe(epochs[1])
  expect(document.children('building_worker')).toEqual(['level_first', 'level_active'])
  expect(document.history.canUndo()).toBe(false)
})

test('pool rejects a queued result after a revision changes and bounds concurrency', async () => {
  const document = new SceneDocument(scene())
  const pool = new DocumentWorkerPool(
    document,
    () => new Worker(new URL('./save.worker.ts', import.meta.url)),
    2,
  )
  try {
    const stale = pool.run({}).then(
      () => null,
      (error) => error,
    )
    document.transact({ origin: 'local', history: 'record' }, (tx) =>
      tx.updateNode('element_active', { name: 'New' }),
    )
    expect(await stale).toBeInstanceOf(StaleWorkerResultError)
    const current = (await pool.run({})) as { json: string }
    expect(JSON.parse(current.json).nodes.element_active.name).toBe('New')
    expect(documentWorkerCount(1)).toBe(2)
    expect(documentWorkerCount(64)).toBe(4)
  } finally {
    pool.dispose()
  }
})

function controlledWorker() {
  const listeners = new Map<string, ((event: MessageEvent & Event) => void)[]>()
  let dead = false
  let dropPatch = false
  let throwPost = false
  const emit = (type: string, data?: unknown) => {
    for (const listener of listeners.get(type) ?? []) listener({ data } as MessageEvent)
  }
  const handle = createDocumentWorkerHandler<{}, { json: string; nodeCount: number }>(
    (document) => ({ json: JSON.stringify(document.snapshot()), nodeCount: document.nodeCount }),
    (result) =>
      queueMicrotask(() => {
        if (!dead) emit('message', result)
      }),
  )
  const port: DocumentWorkerPort = {
    postMessage(message) {
      if (throwPost) throw new Error('post denied')
      const msg = message as DocumentWorkerMessage<{}>
      if (dropPatch && msg.kind === 'patch') {
        dropPatch = false
        return
      }
      queueMicrotask(() => {
        if (!dead) handle(structuredClone(msg))
      })
    },
    addEventListener(type, listener) {
      listeners.set(type, [...(listeners.get(type) ?? []), listener])
    },
    terminate() {
      dead = true
    },
  }
  return {
    port,
    crash: () => emit('error'),
    missPatch: () => {
      dropPatch = true
    },
    denyPost: () => {
      throwPost = true
    },
  }
}

test('serializer falls back on construction, crashes and post failures; restart is bounded', async () => {
  const document = new SceneDocument(scene())
  const denied = new SceneSerializer(document, () => {
    throw new Error('CSP')
  })
  expect((await denied.checkpoint()).json).toBe(JSON.stringify(document.snapshot()))
  denied.dispose()
  const ports: ReturnType<typeof controlledWorker>[] = []
  const serializer = new SceneSerializer(document, () => {
    const worker = controlledWorker()
    ports.push(worker)
    return worker.port
  })
  try {
    await serializer.checkpoint()
    const pending = serializer.checkpoint()
    ports[0]!.crash()
    expect((await pending).json).toBe(JSON.stringify(document.snapshot()))
    document.transact({ origin: 'local', history: 'record' }, (tx) =>
      tx.updateNode('element_active', { name: 'after crash' }),
    )
    expect((await serializer.checkpoint()).json).toBe(JSON.stringify(document.snapshot()))
    ports[1]!.denyPost()
    document.transact({ origin: 'local', history: 'record' }, (tx) =>
      tx.updateNode('element_active', { name: 'after post failure' }),
    )
    expect((await serializer.checkpoint()).json).toBe(JSON.stringify(document.snapshot()))
    expect(ports).toHaveLength(2)
    expect(serializer.pool.available).toBe(false)
  } finally {
    serializer.dispose()
  }
})

test('missed worker patches reseed from the current snapshot', async () => {
  const document = new SceneDocument(scene())
  const worker = controlledWorker()
  const serializer = new SceneSerializer(document, () => worker.port)
  try {
    await serializer.checkpoint()
    worker.missPatch()
    for (const name of ['missed'])
      document.transact({ origin: 'local', history: 'record' }, (tx) =>
        tx.updateNode('element_active', { name }),
      )
    expect((await serializer.checkpoint()).json).toBe(JSON.stringify(document.snapshot()))
    const completed = serializer.pool.stats.completedJobs
    expect((await serializer.checkpoint()).json).toBe(JSON.stringify(document.snapshot()))
    expect(serializer.pool.stats.completedJobs).toBe(completed + 1)
  } finally {
    serializer.dispose()
  }
})

for (const workerless of [false, true]) {
  test(`a superseding load cannot be overwritten by a later stage (workerless=${workerless})`, async () => {
    const document = new SceneDocument()
    const replacement = { ...scene(), nodes: {}, rootNodeIds: [] }
    await expect(
      loadSceneProgressively(document, scene(), {
        smallLoadChars: 0,
        ...(workerless
          ? {
              createWorker: () => {
                throw new Error('CSP')
              },
            }
          : {}),
        onStage: (final) => {
          if (!final) document.load(replacement)
        },
      }),
    ).rejects.toThrow('superseded')
    expect(document.nodeCount).toBe(0)
  })
}

test('a later stage failure restores the preceding document', async () => {
  const document = new SceneDocument(scene())
  const before = document.snapshot()
  await expect(
    loadSceneProgressively(document, scene(), {
      onStage: (final) => {
        if (final) throw new Error('stage failed')
      },
    }),
  ).rejects.toThrow('stage failed')
  expect(document.snapshot()).toEqual(before)
})

for (const mode of ['construction', 'post', 'crash']) {
  test(`progressive load continues on the main thread after worker ${mode} failure`, async () => {
    const document = new SceneDocument()
    await loadSceneProgressively(document, scene(), {
      createWorker: () => {
        if (mode === 'construction') throw new Error('CSP')
        const worker = controlledWorker()
        if (mode === 'post') worker.denyPost()
        else queueMicrotask(worker.crash)
        return worker.port
      },
    })
    expect(document.nodeCount).toBe(5)
    expect(document.get('element_active')).toBeDefined()
  })
}

/** A worker whose script never evaluated: it accepts messages but never answers or errors. */
function silentWorker() {
  const posted: unknown[] = []
  let terminated = false
  const port: DocumentWorkerPort = {
    postMessage: (message) => void posted.push(message),
    addEventListener() {},
    terminate() {
      terminated = true
    },
  }
  return { port, posted, terminated: () => terminated }
}

test('a worker that starts but never answers hands its work to the main thread', async () => {
  const document = new SceneDocument(scene())
  const workers: ReturnType<typeof silentWorker>[] = []
  const pool = new DocumentWorkerPool<{}, unknown>(
    document,
    () => {
      const worker = silentWorker()
      workers.push(worker)
      return worker.port
    },
    1,
    undefined,
    20,
  )
  try {
    await expect(pool.run({})).rejects.toThrow('did not answer')
    expect(pool.available).toBe(false)
    // Silence is not retried, and no job was ever posted to the unanswered worker.
    expect(workers).toHaveLength(1)
    expect(workers[0]!.terminated()).toBe(true)
    expect(workers[0]!.posted.some((message) => (message as { kind: string }).kind === 'job')).toBe(
      false,
    )
  } finally {
    pool.dispose()
  }

  const loaded = new SceneDocument()
  await loadSceneProgressively(loaded, scene(), {
    createWorker: () => silentWorker().port,
    handshakeMs: 20,
  })
  expect(loaded.nodeCount).toBe(5)
})

test('a worker receives later jobs before its earlier results are read', async () => {
  const document = new SceneDocument(scene())
  const listeners: ((event: MessageEvent) => void)[] = []
  const held: unknown[] = []
  let jobs = 0
  const handle = createDocumentWorkerHandler<{ n: number }, number>(
    (_, input) => input.n * 2,
    (result) => {
      // Job results wait, as they do while the main thread is busy; handshakes pass.
      if (result.id === 0)
        queueMicrotask(() => {
          for (const listener of listeners) listener({ data: result } as MessageEvent)
        })
      else held.push(result)
    },
  )
  const port: DocumentWorkerPort = {
    postMessage(message) {
      if ((message as { kind: string }).kind === 'job') jobs++
      queueMicrotask(() => handle(structuredClone(message) as DocumentWorkerMessage<{ n: number }>))
    },
    addEventListener(type, listener) {
      if (type === 'message') listeners.push(listener as (event: MessageEvent) => void)
    },
    terminate() {},
  }
  const pool = new DocumentWorkerPool<{ n: number }, number>(document, () => port, 1)
  try {
    const results = [1, 2, 3].map((n) => pool.run({ n }))
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(jobs).toBe(3)
    for (const result of held.splice(0))
      for (const listener of listeners) listener({ data: result } as MessageEvent)
    expect(await Promise.all(results)).toEqual([2, 4, 6])
  } finally {
    pool.dispose()
  }
})
