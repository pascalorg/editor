import { expect, spyOn, test } from 'bun:test'
import { familyVersionFields } from '../ingress/family-versions'
import { SlabNode, WallNode, WindowNode, ZoneNode } from '../schema'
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
    ...familyVersionFields(),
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

function controlledWorker(holdHello = false) {
  const listeners = new Map<string, ((event: MessageEvent & Event) => void)[]>()
  let dead = false
  const posted: DocumentWorkerMessage<{}>[] = []
  let firstHello: unknown
  let holdResults = false
  const held: unknown[] = []
  let dropPatch = false
  let throwPost = false
  const emit = (type: string, data?: unknown) => {
    for (const listener of listeners.get(type) ?? []) listener({ data } as MessageEvent)
  }
  const handle = createDocumentWorkerHandler<{}, { json: string; nodeCount: number }>(
    (document) => ({ json: JSON.stringify(document.snapshot()), nodeCount: document.nodeCount }),
    (result) =>
      queueMicrotask(() => {
        if (dead) return
        if (holdHello && result.hello) firstHello ??= result
        else if (holdResults && result.id !== 0) held.push(result)
        else emit('message', result)
      }),
  )
  const port: DocumentWorkerPort = {
    postMessage(message) {
      if (throwPost) throw new Error('post denied')
      const msg = message as DocumentWorkerMessage<{}>
      posted.push(msg)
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
    posted,
    terminated: () => dead,
    releaseHello: () => {
      holdHello = false
      if (firstHello) emit('message', firstHello)
    },
    holdResults: () => {
      holdResults = true
    },
    releaseResults: () => {
      holdResults = false
      for (const result of held.splice(0)) emit('message', result)
    },
    reply: (message: unknown) => emit('message', message),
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

test('worker hydration failures identify the generation that failed', () => {
  const results: unknown[] = []
  const handle = createDocumentWorkerHandler(
    () => 0,
    (result) => results.push(result),
  )
  const { nodes: _, ...snapshot } = scene()
  handle({ kind: 'begin', snapshot, generation: 7 })
  handle({ kind: 'rows', id: 'element_active', rows: [] })
  expect(results).toEqual([
    expect.objectContaining({
      id: 0,
      generation: 7,
      error: 'Missing placement table during worker hydration',
    }),
  ])
})

test('patches missed again and again, with nothing built in between, are caught up with', async () => {
  const document = new SceneDocument(scene())
  const worker = controlledWorker()
  const serializer = new SceneSerializer(document, () => worker.port)
  const edit = (name: string) =>
    document.transact({ origin: 'local', history: 'record' }, (tx) =>
      tx.updateNode('element_active', { name }),
    )
  try {
    await serializer.checkpoint()
    for (let round = 0; round < 3; round++) {
      worker.missPatch()
      edit(`missed ${round}`)
      edit(`seen ${round}`)
      await Bun.sleep(5)
    }
    expect(serializer.pool.available).toBe(true)
    expect((await serializer.checkpoint()).json).toBe(JSON.stringify(document.snapshot()))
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
    await expect(serializer.checkpoint()).rejects.toBeInstanceOf(StaleWorkerResultError)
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

test('a replacement in the publication callback cannot become the next stage base', async () => {
  const document = new SceneDocument()
  const replacement = { ...scene(), nodes: {}, rootNodeIds: [] }
  let replaced = false
  await expect(
    loadSceneProgressively(document, scene(), {
      smallLoadChars: 0,
      onTask: () => {
        if (!replaced && document.nodeCount > 0) {
          replaced = true
          document.load(replacement)
        }
      },
    }),
  ).rejects.toThrow('superseded')
  expect(document.nodeCount).toBe(0)
})

test('a host write during the active-level preview cannot strand a partial document', async () => {
  const document = new SceneDocument(scene())
  const before = document.snapshot()
  await expect(
    loadSceneProgressively(document, scene(), {
      smallLoadChars: 0,
      activeLevel: 'level_active',
      onStage: (final) => {
        if (final) return
        expect(document.get('element_first')).toBeUndefined()
        document.transact({ origin: 'host', history: 'ignore' }, (tx) =>
          tx.updateNode('element_active', { name: 'Preview' }),
        )
      },
    }),
  ).rejects.toThrow('Scene is still loading')
  expect(document.get('element_first')).toBeDefined()
  expect(document.snapshot()).toEqual(before)
})

test('a write to a fully published document survives a superseded loader', async () => {
  const document = new SceneDocument()
  await expect(
    loadSceneProgressively(document, scene(), {
      onStage: (final) => {
        if (final)
          document.transact({ origin: 'local', history: 'record' }, (tx) =>
            tx.updateNode('element_active', { name: 'Edited' }),
          )
      },
    }),
  ).rejects.toThrow('superseded')
  expect(document.get('element_active')?.name).toBe('Edited')
  expect(document.history.canUndo()).toBe(true)
})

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

test('a hello delivered after the first deadline recovers the original pool and current revision', async () => {
  const document = new SceneDocument(scene())
  const worker = controlledWorker(true)
  const post = worker.port.postMessage.bind(worker.port)
  let hellos = 0
  const probedAgain = new Promise<void>((resolve) => {
    worker.port.postMessage = (message) => {
      if ((message as DocumentWorkerMessage<{}>).kind === 'hello' && ++hellos === 2) {
        resolve()
        return
      }
      post(message)
    }
  })
  const pool = new DocumentWorkerPool<{}, { json: string }>(
    document,
    () => worker.port,
    1,
    undefined,
    20,
  )
  try {
    await probedAgain
    expect(pool.available).toBe(true)
    expect(pool.ready).toBe(false)
    document.transact({ origin: 'local', history: 'record' }, (tx) =>
      tx.updateNode('element_active', { name: 'after stall' }),
    )
    const job = pool.run({})
    worker.releaseHello()
    expect(JSON.parse((await job).json).nodes.element_active.name).toBe('after stall')
    expect(pool.ready).toBe(true)
    expect(worker.posted.filter((m) => m.kind === 'begin')).toHaveLength(1)
  } finally {
    pool.dispose()
  }
})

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

test('a result asked to hold across a load outlives its packets but not an edit', async () => {
  const document = new SceneDocument()
  const handler: { deliver?: (message: DocumentWorkerMessage<string>) => void } = {}
  const replies: (() => void)[] = []
  const pool = new DocumentWorkerPool<string, string>(
    document,
    () => {
      const port = {
        listener: undefined as ((event: MessageEvent) => void) | undefined,
        postMessage: (message: unknown) => handler.deliver!(message as never),
        addEventListener: (type: string, listener: never) => {
          if (type === 'message') port.listener = listener
        },
        terminate: () => {},
      }
      handler.deliver = createDocumentWorkerHandler<string, string>(
        (_, input) => input,
        (result) => {
          const send = () => port.listener?.({ data: result } as MessageEvent)
          if (result.id === 0) queueMicrotask(send)
          else replies.push(send)
        },
      )
      return port
    },
    1,
  )
  const outcomes: Record<string, Promise<string>> = {}
  const ask = (name: string, acrossAppends: boolean) => {
    outcomes[name] = pool.run(name, { acrossAppends }).catch((error) => error.name)
  }
  const idle = () => new Promise<void>((resolve) => setTimeout(resolve, 5))
  try {
    await loadSceneProgressively(document, scene(), {
      activeLevel: 'level_active',
      createWorker: () => {
        throw new Error('disabled')
      },
      onStage: async (final) => {
        await idle()
        if (!final) {
          ask('held', true)
          ask('strict', false)
        }
      },
    })
    for (const reply of replies.splice(0)) reply()
    expect(await outcomes.held).toBe('held')
    expect(await outcomes.strict).toBe('StaleWorkerResultError')
    ask('edited', true)
    document.transact({ origin: 'local', history: 'record' }, (tx) =>
      tx.updateNode('element_active', { name: 'Changed' }),
    )
    for (const reply of replies.splice(0)) reply()
    expect(await outcomes.edited).toBe('StaleWorkerResultError')
  } finally {
    pool.dispose()
  }
})

/** A worker that answers each job with what `reply` makes of it. */
const answering = (reply: (job: { id: number; revision: unknown }) => object) => () => {
  let listener: ((event: MessageEvent) => void) | undefined
  return {
    postMessage: (message: unknown) => {
      const job = message as { kind: string; id: number; revision: unknown }
      if (job.kind !== 'hello' && job.kind !== 'job') return
      const data = job.kind === 'hello' ? { id: 0, hello: true } : reply(job)
      queueMicrotask(() => listener?.({ data } as MessageEvent))
    },
    addEventListener: (type: string, added: never) => {
      if (type === 'message') listener = added
    },
    terminate: () => {},
  }
}

for (const [name, revision] of [
  ['for another scene', { epoch: 'closed', sequence: 0 }],
  ['without saying for which scene', undefined],
] as const)
  test(`a worker that answers twice ${name} leaves the job to the caller`, async () => {
    let asked = 0
    const pool = new DocumentWorkerPool<string, string>(
      new SceneDocument(),
      answering(({ id }) => {
        asked++
        return { id, output: 'built', revision }
      }),
      1,
    )
    try {
      for (const acrossAppends of [false, true]) {
        asked = 0
        // Not stale: whoever asked would ask again, without end.
        expect(await pool.run('a', { acrossAppends }).catch((error) => error.name)).toBe('Error')
        expect(asked).toBe(2)
        expect(pool.pending).toBe(0)
      }
    } finally {
      pool.dispose()
    }
  })

test('one wrong answer is asked for again', async () => {
  let asked = 0
  const pool = new DocumentWorkerPool<string, string>(
    new SceneDocument(),
    answering(({ id, revision }) => ({
      id,
      output: 'built',
      revision: asked++ ? revision : undefined,
    })),
    1,
  )
  try {
    expect(await pool.run('a')).toBe('built')
  } finally {
    pool.dispose()
  }
})

test('a caller that fails at the time it is told still gets what was built', async () => {
  const pool = new DocumentWorkerPool<string, string>(
    new SceneDocument(),
    answering(({ id, revision }) => ({ id, output: 'built', revision, ms: 1 })),
    1,
  )
  try {
    const spent = () => {
      throw new Error('spent')
    }
    expect(await Promise.all([pool.run('a', { spent }), pool.run('b')])).toEqual(['built', 'built'])
  } finally {
    pool.dispose()
  }
})

test('a missed patch releases the whole pipeline and coalesces recovery across workers', async () => {
  const document = new SceneDocument(scene())
  const workers = [controlledWorker(), controlledWorker()]
  let index = 0
  const pool = new DocumentWorkerPool<{}, { json: string }>(
    document,
    () => workers[index++]!.port,
    2,
  )
  try {
    await pool.run({})
    for (const worker of workers) {
      worker.holdResults()
      worker.missPatch()
    }
    document.transact({ origin: 'local', history: 'record' }, (tx) =>
      tx.updateNode('element_active', { name: 'missed' }),
    )
    const outcomes = await Promise.all(
      Array.from({ length: 32 }, () => pool.run({}).catch((error) => error)),
    )
    expect(outcomes.every((error) => error instanceof StaleWorkerResultError)).toBe(true)
    expect(pool.pending).toBe(0)
    for (const worker of workers) worker.releaseResults()
    expect(JSON.parse((await pool.run({})).json).nodes.element_active.name).toBe('missed')
    for (const worker of workers)
      expect(worker.posted.filter((message) => message.kind === 'begin')).toHaveLength(2)
  } finally {
    pool.dispose()
  }
})

test('a worker that calls the current scene stale twice leaves the job to the caller', async () => {
  const document = new SceneDocument(scene())
  const listeners: ((event: MessageEvent) => void)[] = []
  const handler = createDocumentWorkerHandler(
    () => {
      throw new StaleWorkerResultError()
    },
    (result) => {
      queueMicrotask(() =>
        listeners.forEach((listener) => {
          listener({ data: result } as MessageEvent)
        }),
      )
    },
  )
  const pool = new DocumentWorkerPool(
    document,
    () => ({
      postMessage: (message) =>
        queueMicrotask(() => handler(message as DocumentWorkerMessage<unknown>)),
      addEventListener: (type, listener) => {
        if (type === 'message') listeners.push(listener as (event: MessageEvent) => void)
      },
      terminate() {},
    }),
    1,
  )
  try {
    expect(await pool.run({}).catch((error) => error.name)).toBe('Error')
    expect(pool.pending).toBe(0)
  } finally {
    pool.dispose()
  }
})

test('snapshot streaming yields on elapsed work before sending the remaining nodes', async () => {
  const sample = scene()
  const nodes = Object.fromEntries(
    Array.from({ length: 256 }, (_, i) => {
      const node = ElementNode.parse({
        id: `element_seed${i}`,
        containedIn: null,
        bimClass: 'building-element-proxy',
      })
      return [node.id, node]
    }),
  )
  const document = new SceneDocument({ ...sample, nodes, rootNodeIds: [] })
  const worker = controlledWorker(true)
  let now = 0
  const time = spyOn(performance, 'now').mockImplementation(() => now)
  const post = worker.port.postMessage.bind(worker.port)
  worker.port.postMessage = (message) => {
    post(message)
    now += 2
  }
  const resumes: (() => void)[] = []
  const pool = new DocumentWorkerPool(
    document,
    () => worker.port,
    1,
    () => new Promise((resolve) => resumes.push(resolve)),
    10,
  )
  try {
    expect(resumes).toHaveLength(1)
    expect(worker.posted.some((message) => message.kind === 'ready')).toBe(false)
    // Leave hydration suspended across both probe intervals while its first hello is queued.
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(pool.available).toBe(true)
    expect(worker.posted.filter((message) => message.kind === 'hello')).toHaveLength(1)
    worker.releaseHello()
    while (!pool.ready) {
      resumes.shift()?.()
      for (let i = 0; i < 10; i++) await Promise.resolve()
    }
    expect(worker.posted.filter((message) => message.kind === 'nodes')).toHaveLength(4)
    await pool.run({})
  } finally {
    pool.dispose()
    time.mockRestore()
  }
})

test('staged loads keep the save replica current without reseeding or saving partial graphs', async () => {
  const document = new SceneDocument()
  const worker = controlledWorker()
  const serializer = new SceneSerializer(document, () => worker.port)
  try {
    await serializer.checkpoint()
    const seeds = worker.posted.filter((message) => message.kind === 'begin').length
    let partial = 0
    const input = scene()
    // The record is reachable but lacks its required type, a stored relation defect.
    Object.assign(input.nodes.element_first!, { typeId: 'element-type_absent' })
    await loadSceneProgressively(document, input, {
      activeLevel: 'level_active',
      createWorker: () => new Worker(new URL('./load.worker.ts', import.meta.url)),
      onStage: async (final) => {
        if (final) return
        partial++
        await expect(serializer.checkpoint()).rejects.toThrow('still loading')
        expect(() =>
          document.transact({ origin: 'local', history: 'record' }, (tx) =>
            tx.updateNode('element_active', { name: 'edited' }),
          ),
        ).toThrow()
      },
    })
    const result = await serializer.checkpoint()
    expect(partial).toBe(1)
    expect(JSON.parse(result.json)).toEqual(JSON.parse(JSON.stringify(document.snapshot())))
    expect(worker.posted.filter((message) => message.kind === 'begin')).toHaveLength(seeds + 1)
    expect(document.history.canUndo()).toBe(false)
  } finally {
    serializer.dispose()
  }
})

test('superseding a load after first publication cannot resume or roll back its replacement', async () => {
  const document = new SceneDocument()
  let publications = 0
  await expect(
    loadSceneProgressively(document, scene(), {
      createWorker: () => {
        throw new Error('disabled')
      },
      yieldTask: async () => {},
      onStage: async (final) => {
        publications++
        if (!final)
          await loadSceneProgressively(document, { ...scene(), nodes: {}, rootNodeIds: [] })
      },
    }),
  ).rejects.toThrow('superseded')
  expect(publications).toBe(1)
  expect(document.nodeCount).toBe(0)
  expect(document.isPartialLoad).toBe(false)
})

test('failed late preparation discards the partial graph and restores the prior document', async () => {
  const document = new SceneDocument(scene())
  const original = document.snapshot()
  await expect(
    loadSceneProgressively(document, scene(), {
      activeLevel: 'level_active',
      createWorker: () => {
        throw new Error('disabled')
      },
      yieldTask: async () => {},
      prepareNodes(nodes) {
        if (nodes.element_first) throw new Error('late failure')
        return nodes
      },
    }),
  ).rejects.toThrow('late failure')
  expect(document.snapshot()).toEqual(original)
  expect(document.isPartialLoad).toBe(false)
})

test('the visible level brings remote supports and hosted openings before unrelated groups', async () => {
  const source = scene()
  const active = source.nodes.level_active as LevelNode
  const other = source.nodes.level_first as LevelNode
  const support = SlabNode.parse({
    id: 'slab_remote',
    parentId: other.id,
    plateRole: 'platform',
    polygon: [
      [0, 0],
      [2, 0],
      [2, 2],
      [0, 2],
    ],
  })
  const wall = WallNode.parse({
    id: 'wall_remote',
    parentId: other.id,
    start: [0, 0],
    end: [4, 0],
    children: ['window_remote'],
  })
  const window = WindowNode.parse({
    id: 'window_remote',
    parentId: wall.id,
    wallId: wall.id,
    containedIn: other.id,
    position: [2, 1, 0],
  })
  const visible = WallNode.parse({
    id: 'wall_active',
    parentId: active.id,
    start: [0, 0],
    end: [1, 0],
    supportSlabId: support.id,
  })
  const room = ZoneNode.parse({
    id: 'zone_active',
    name: 'Room',
    parentId: active.id,
    polygon: support.polygon,
    boundaryWallIds: [wall.id],
  })
  other.children.push(support.id, wall.id)
  active.children.push(visible.id, room.id)
  Object.assign(source.nodes, {
    [support.id]: support,
    [wall.id]: wall,
    [window.id]: window,
    [visible.id]: visible,
    [room.id]: room,
  })
  const document = new SceneDocument()
  let initial: ReturnType<typeof document.retainedView> | undefined
  await loadSceneProgressively(document, source, {
    activeLevel: active.id,
    createWorker: () => {
      throw new Error('disabled')
    },
    yieldTask: async () => {},
    onStage: (final) => {
      if (!final) initial = document.retainedView()
    },
  })
  expect(initial?.nodes[support.id]).toBeDefined()
  expect(initial?.nodes[wall.id]).toBeDefined()
  expect(initial?.nodes[window.id]).toBeDefined()
  expect(initial?.nodes.element_first).toBeUndefined()
  expect((initial!.nodes[other.id] as LevelNode).children).toEqual([support.id, wall.id])
  expect(document.children(other.id)).toEqual(other.children)
  expect(Object.keys(document.retainedView().nodes)).toEqual(Object.keys(source.nodes))
})

test('first publication includes crossing walls and explicit plan references on an intermediate level', async () => {
  const source = scene()
  const active = source.nodes.level_active as LevelNode
  const other = source.nodes.level_first as LevelNode
  const building = source.nodes.building_worker as BuildingNode
  const upper = LevelNode.parse({ id: 'level_above', level: 2, parentId: building.id })
  const wall = WallNode.parse({
    id: 'wall_crossing',
    parentId: other.id,
    start: [0, 0],
    end: [4, 0],
    top: { target: upper.id, feature: 'top', offset: 0 },
    children: ['window_crossing'],
  })
  const opening = WindowNode.parse({
    id: 'window_crossing',
    parentId: wall.id,
    wallId: wall.id,
    containedIn: other.id,
    position: [2, 4, 0],
  })
  const shown = WallNode.parse({
    id: 'wall_shown',
    parentId: other.id,
    start: [0, 1],
    end: [4, 1],
    showOnLevels: [active.id],
  })
  building.children.push(upper.id)
  other.children.push(wall.id, shown.id)
  Object.assign(source.nodes, {
    [upper.id]: upper,
    [wall.id]: wall,
    [opening.id]: opening,
    [shown.id]: shown,
  })
  const document = new SceneDocument()
  let checked = false
  await loadSceneProgressively(document, source, {
    activeLevel: active.id,
    smallLoadChars: 0,
    createWorker: () => {
      throw new Error('disabled')
    },
    onStage: (final) => {
      if (final) return
      expect(document.get(wall.id)).toBeDefined()
      expect(document.get(opening.id)).toBeDefined()
      expect(document.get(shown.id)).toBeDefined()
      expect(document.get('element_first')).toBeUndefined()
      checked = true
    },
  })
  expect(checked).toBe(true)
})

test('legacy replay enables each packet before dirty consumers run and keeps earlier installs', async () => {
  const document = new SceneDocument()
  document.registerSettler(
    (commit, tx) => {
      if (commit.changedIds.has('element_active'))
        tx.setInstalledPlugins(['opt-in'], { explicit: false })
    },
    { replay: true },
  )
  const observed: string[][] = []
  const installs: string[][] = []
  document.subscribe(({ patch }) => {
    if (patch.pluginInstallState) installs.push([...patch.pluginInstallState.installedPlugins])
  })
  await loadSceneProgressively(document, scene(), {
    activeLevel: 'level_active',
    createWorker: () => {
      throw new Error('disabled')
    },
    onStage: () => {
      observed.push([...document.installedPlugins()])
    },
  })
  expect(observed).toEqual([['opt-in'], ['opt-in']])
  expect(installs).toEqual([[], ['opt-in']])
})

test('a worker crash after a packet puts back the document that was open', async () => {
  const document = new SceneDocument(scene())
  const before = document.snapshot()
  const worker = new Worker(new URL('./load.worker.ts', import.meta.url))
  const stages: boolean[] = []
  await expect(
    loadSceneProgressively(document, scene(), {
      createWorker: () => worker,
      onStage: (final) => {
        stages.push(final)
        worker.dispatchEvent(new Event('error'))
      },
    }),
  ).rejects.toThrow('worker failed')
  expect(stages).toEqual([false])
  expect(document.snapshot()).toEqual(before)
  expect(document.isPartialLoad).toBe(false)
})

test('a final stage the host refuses after a worker crash is not shown twice', async () => {
  const document = new SceneDocument()
  const worker = new Worker(new URL('./load.worker.ts', import.meta.url))
  const stages: boolean[] = []
  await expect(
    loadSceneProgressively(document, scene(), {
      createWorker: () => worker,
      onStage: (final) => {
        stages.push(final)
        if (!final) return
        worker.dispatchEvent(new Event('error'))
        throw new Error('host refused')
      },
    }),
  ).rejects.toThrow('host refused')
  expect(stages.filter(Boolean)).toHaveLength(1)
})

test('aborting a real worker between packets prevents further publication', async () => {
  const document = new SceneDocument()
  const abort = new AbortController()
  let packets = 0
  await expect(
    loadSceneProgressively(document, scene(), {
      createWorker: () => new Worker(new URL('./load.worker.ts', import.meta.url)),
      signal: abort.signal,
      onStage: () => {
        packets++
        abort.abort(new Error('cancel worker'))
      },
    }),
  ).rejects.toThrow('cancel worker')
  expect(packets).toBe(1)
  expect(document.nodeCount).toBe(0)
  expect(document.isPartialLoad).toBe(false)
})

test('a failing save worker cannot fall back to a partial graph', async () => {
  const document = new SceneDocument()
  const serializer = new SceneSerializer(document, () => controlledWorker().port)
  let reject!: (error: Error) => void
  const run = spyOn(serializer.pool, 'run').mockImplementation(
    () =>
      new Promise((_, fail) => {
        reject = fail
      }),
  )
  try {
    const saving = serializer.checkpoint()
    await loadSceneProgressively(document, scene(), {
      createWorker: () => {
        throw new Error('disabled')
      },
      onStage: async (final) => {
        if (final) return
        reject(new Error('save failed'))
        await expect(saving).rejects.toThrow('still loading')
      },
    })
  } finally {
    run.mockRestore()
    serializer.dispose()
  }
})
test('load streams several small batches per task and stops at cancellation', async () => {
  const controller = new AbortController()
  const worker = controlledWorker()
  const nodes = Object.fromEntries(
    Array.from({ length: 256 }, (_, i) => [`item_${i}`, { id: `item_${i}` }]),
  )
  let now = 0
  const time = spyOn(performance, 'now').mockImplementation(() => now)
  const batches: number[] = []
  worker.port.postMessage = (value) => {
    const message = value as { kind: string; nodes: unknown[] }
    if (message.kind !== 'nodes') return
    batches.push(message.nodes.length)
    now += 2
    if (batches.length === 1) queueMicrotask(() => controller.abort())
  }
  try {
    await expect(
      loadSceneProgressively(
        new SceneDocument(),
        { ...scene(), nodes },
        {
          createWorker: () => worker.port,
          signal: controller.signal,
        },
      ),
    ).rejects.toThrow('aborted')
    expect(batches).toEqual([64, 64])
    expect(worker.terminated()).toBe(true)
  } finally {
    time.mockRestore()
  }
})

for (const final of [false, true]) {
  test(`worker loss after publication never replays a stage (final=${final})`, async () => {
    const worker = controlledWorker()
    worker.port.postMessage = (message) => {
      const { kind } = message as { kind: string }
      if (kind === 'hello') worker.reply({ kind })
      if (kind !== 'prepare') return
      const { nodes, ...header } = scene()
      worker.reply({ kind: 'begin', header })
      worker.reply({ kind: 'nodes', nodes: Object.values(nodes) })
      worker.reply({ kind: 'publish', final })
    }
    const document = new SceneDocument()
    const stages: boolean[] = []
    const load = loadSceneProgressively(document, scene(), {
      createWorker: () => worker.port,
      onStage: (done) => {
        stages.push(done)
        worker.crash()
      },
    })
    if (final) await load
    else await expect(load).rejects.toThrow('worker failed')
    expect(stages).toEqual([final])
    expect(document.nodeCount).toBe(final ? 5 : 0)
    expect(worker.terminated()).toBe(true)
  })
}
