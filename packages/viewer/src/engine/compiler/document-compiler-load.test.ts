import { afterEach, expect, jest, spyOn, test } from 'bun:test'
import {
  type AnyNode,
  BuildingNode,
  computeSceneBoundsXZ,
  ElementNode,
  isElementNode,
  LevelNode,
} from '@pascal-app/core'
import { loadSceneProgressively, SceneDocument } from '@pascal-app/core/document'
import { BoxGeometry, Group, Matrix4, MeshStandardMaterial } from 'three'
import { type CompilerBuild, DocumentCompiler, keepInputs } from './document-compiler'
import { RenderCompiler } from './render-compiler'

const box = new BoxGeometry(1, 1, 1)
const material = new MeshStandardMaterial()
const STOREYS = 4
const part = (level: number, index = 0) =>
  ElementNode.parse({
    id: index ? `element_${level}_${index}` : `element_${level}`,
    parentId: `level_${level}`,
    containedIn: `level_${level}`,
    bimClass: 'building-element-proxy',
  })

/** More parts than one packet carries make the load arrive in several. */
function scene(parts = 1) {
  const nodes: Record<string, AnyNode> = {}
  const levels = Array.from({ length: STOREYS }, (_, level) => `level_${level}`)
  nodes.building_a = BuildingNode.parse({ id: 'building_a', children: levels })
  for (let level = 0; level < STOREYS; level++) {
    nodes[`level_${level}`] = LevelNode.parse({
      id: `level_${level}`,
      level,
      parentId: 'building_a',
      children: Array.from({ length: parts }, (_, index) => part(level, index).id),
    })
    for (let index = 0; index < parts; index++) {
      const node = part(level, index)
      nodes[node.id] = node
    }
  }
  return { nodes, rootNodeIds: ['building_a'] }
}

let stop: (() => void) | undefined
afterEach(() => stop?.())

/** Builds finish when released; each publishes the scene it read as its x position. */
function fixture(reads: Record<string, string>) {
  /** What stands of what a build asks for: a storey by how much is on it. */
  const inputs = (id: string) => {
    result.onInputs?.(id)
    if (result.changed === id) return { read: 9 }
    if (result.ordered && id === 'element_1') return { read: 1, ordered: result.ordered }
    const read = reads[id] && document.get(reads[id] as AnyNode['id'])
    return read ? { read: read.type === 'level' ? read.children.length : 7 } : {}
  }
  const document = new SceneDocument()
  const compiler = new RenderCompiler(new Group())
  compiler.workers = { ready: false, run: async () => ({}) }
  const builds: string[] = []
  const running: (() => void)[] = []
  let woken = false
  const result = {} as {
    onBuild?: (id: string) => void
    onInputs?: (id: string) => void
    onReady?: (id: string) => void
    untold?: boolean
    /** One that may not be drawn by the compiler. */
    refused?: string
    /** One whose inputs no longer are what they were. */
    changed?: string
    ordered?: Record<string, number>
    onTasks?: boolean
  }
  const adapter = new DocumentCompiler(compiler, document, {
    owns: (node) =>
      isElementNode(node) && node.id !== result.refused && !compiler.islandNodes.has(node.id),
    preview: () => null,
    changed: () => {},
    ready: (id) => result.onReady?.(id),
    wake: () => {
      woken = true
    },
    inputs: (node) => inputs(node.id),
    // The test drives every flush itself.
    continueOnTasks: () => !!result.onTasks,
    build: (node) => {
      builds.push(node.id)
      result.onBuild?.(node.id)
      const read = reads[node.id]
      const built: CompilerBuild = {
        dependencies: read ? [read] : [],
        inputs: result.untold ? undefined : inputs(node.id),
        primitives: [
          {
            key: node.id,
            address: node.id,
            nodeId: node.id,
            storeyId: '',
            geometryHash: 'box',
            material,
            repeated: true,
            matrix: new Matrix4().makeTranslation(inputs(node.id).read ?? 0, 0, 0),
            part: {
              partId: 'body',
              materialSlot: 'body',
              positions: box.attributes.position!.array as Float32Array,
              normals: box.attributes.normal!.array as Float32Array,
              indices: box.index!.array as Uint16Array,
              bounds: [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5],
            },
          },
        ],
      }
      return new Promise<CompilerBuild>((resolve) => running.push(() => resolve(built)))
    },
  })
  stop = () => adapter.dispose()
  const release = async () => {
    for (const finish of running.splice(0)) finish()
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
  }
  const x = (id: string) => compiler.identity.slots.get(id)?.primitive.matrix.elements[12]
  const take = () => {
    const was = woken
    woken = false
    return was
  }
  return Object.assign(result, { woken: take, document, adapter, compiler, builds, release, x })
}

/** Load with every packet built before the next one lands. */
async function arrive(f: ReturnType<typeof fixture>, parts = 1) {
  await loadSceneProgressively(f.document, scene(parts), {
    activeLevel: 'level_0',
    createWorker: () => {
      throw new Error('No worker')
    },
    onStage: async () => {
      do {
        await f.adapter.flush()
        await f.release()
      } while (f.adapter.census().pending || f.adapter.census().inFlight)
      if (f.adapter.census().ready) await f.adapter.flush()
    },
  })
}

async function finish(f: ReturnType<typeof fixture>) {
  while (f.adapter.pendingCount) {
    await f.adapter.flush()
    await f.release()
  }
}

test('a build survives the packets of a load that do not touch what it read', async () => {
  const f = fixture({})
  const input = scene(600)
  const elements = Object.keys(input.nodes).filter((id) => id.startsWith('element_'))
  let visible = 0
  await loadSceneProgressively(f.document, input, {
    activeLevel: 'level_0',
    createWorker: () => {
      throw new Error('No worker')
    },
    onStage: async (final) => {
      // Started against this packet, finished after the next one, held until the one after.
      await f.release()
      await f.adapter.flush()
      if (!final) visible = f.compiler.identity.nodes.size
    },
  })
  expect(visible).toBeGreaterThan(0)
  await finish(f)
  expect(f.builds.sort()).toEqual(elements.sort())
  expect(f.compiler.identity.nodes.size).toBe(elements.length)
})

test('a build repeats when a later packet brings what it read, in flight or already held', async () => {
  const f = fixture({ element_0: 'element_1', element_2: 'element_3' })
  await loadSceneProgressively(f.document, scene(), {
    activeLevel: 'level_0',
    createWorker: () => {
      throw new Error('No worker')
    },
    onStage: async () => {
      void f.adapter.flush()
      if (f.document.get('element_2' as AnyNode['id'])) await f.release()
    },
  })
  await finish(f)
  expect(f.x('element_0')).toBe(7)
  expect(f.x('element_2')).toBe(7)
  expect(f.builds.filter((id) => id === 'element_1')).toHaveLength(1)
})

test('what was built from less than the whole scene is built again after the last packet, the rest stays', async () => {
  // Nobody says which part of the storey a build reads, nor that it reads another one.
  const reads: Record<string, string> = {}
  for (let index = 0; index < 600; index++) reads[part(0, index).id] = 'level_3'
  const f = fixture(reads)
  let started = 0
  await loadSceneProgressively(f.document, scene(600), {
    activeLevel: 'level_0',
    createWorker: () => {
      throw new Error('No worker')
    },
    onStage: async (final) => {
      do {
        await f.adapter.flush()
        await f.release()
        await f.adapter.flush()
      } while (f.adapter.census().pending)
      if (final) return
      started = f.builds.length
      expect(f.x('element_0')).toBe(0)
      // Nothing is made again while more is still to come.
      await f.adapter.flush()
      expect(f.builds).toHaveLength(started)
    },
  })
  await finish(f)
  expect(started).toBeGreaterThan(600)
  const drawn = Object.keys(reads).map((id) => f.x(id))
  expect(new Set(drawn)).toEqual(new Set([600]))
  expect(f.builds).toHaveLength(STOREYS * 600 + 600)
})

test('a packet that lands while a publication waits is seen by what is being published', async () => {
  const f = fixture({ element_0: 'level_3' })
  let open = () => {}
  let waiting = Promise.resolve()
  await loadSceneProgressively(f.document, scene(), {
    activeLevel: 'level_0',
    createWorker: () => {
      throw new Error('No worker')
    },
    onStage: async (final) => {
      if (final) return open()
      if (f.builds.length) return
      const gate = new Promise<void>((resolve) => {
        open = resolve
      })
      const apply = f.compiler.applyAsync.bind(f.compiler)
      f.compiler.applyAsync = async (...args) => {
        await gate
        return apply(...args)
      }
      void f.adapter.flush()
      await f.release()
      waiting = f.adapter.flush()
    },
  })
  await waiting
  expect(f.x('element_0')).toBe(0)
  await finish(f)
  expect(f.x('element_0')).toBe(1)
})

test('what is found outdated is built again, also when an edit takes the rest of the check away', async () => {
  const f = fixture({ element_0: 'level_3' })
  await arrive(f, 3)
  // One part per flush: the clock runs out on each.
  f.onInputs = () => {
    const until = performance.now() + 3
    while (performance.now() < until);
  }
  await f.adapter.flush(2)
  f.onInputs = undefined
  expect(f.adapter.census().provisional).toBe(3)
  f.document.transact({ origin: 'local', label: 'Rename', author: 'test' } as never, (tx) => {
    for (const id of ['element_0_1', 'element_0_2']) tx.updateNode(id as never, { name: 'edited' })
  })
  // Only when the compiler asks for it, as the frame loop does.
  for (let frame = 0; frame < 20; frame++) {
    if (f.woken()) await f.adapter.flush()
    await f.release()
  }
  expect(f.x('element_0')).toBe(3)
})

for (const onTasks of [false, true])
  test(`what is provisional is looked at though nothing asked for had to be built (tasks: ${onTasks})`, async () => {
    const f = fixture({ element_0: 'level_3', element_3: 'level_2' })
    await arrive(f)
    f.woken()
    f.onTasks = onTasks
    // What reads this stands as it is drawn.
    f.document.transact({ origin: 'local', history: 'record' }, (tx) =>
      tx.updateNode('level_2' as AnyNode['id'], { height: 4 }),
    )
    expect(f.adapter.census()).toMatchObject({ pending: 1, provisional: 1 })
    if (!onTasks) await f.adapter.flush()
    for (let frame = 0; frame < 20; frame++) {
      if (f.woken() && !onTasks) await f.adapter.flush()
      await f.release()
    }
    expect(f.adapter.pendingCount).toBe(0)
    expect(f.x('element_0')).toBe(1)
  })

test('what depends on a part that changed is built again with it', async () => {
  const f = fixture({ element_0: 'level_3', element_0_1: 'element_0' })
  await arrive(f, 2)
  const before = f.builds.length
  await finish(f)
  // The hosted part reads the same as before; the part under it does not.
  expect(f.builds.slice(before).sort()).toEqual(['element_0', 'element_0_1'])
})

test('what stands is not built again because something else is being published', async () => {
  const f = fixture({ element_3: 'level_2' })
  await arrive(f)
  await finish(f)
  const { applyAsync } = f.compiler
  let publish = () => {}
  const held = new Promise<void>((resolve) => {
    publish = resolve
  })
  f.compiler.applyAsync = async (...patch) => {
    await held
    return applyAsync.apply(f.compiler, patch)
  }
  const edit = (id: string, patch: object) =>
    f.document.transact({ origin: 'local', history: 'record' }, (tx) =>
      tx.updateNode(id as AnyNode['id'], patch),
    )
  edit('element_0', { name: 'edited' })
  await f.adapter.flush()
  await f.release()
  const flushed = f.adapter.flush()
  expect(f.adapter.census().applying).toBe(true)
  f.builds.length = 0
  edit('level_2', { height: 4 })
  publish()
  await flushed
  await finish(f)
  expect(f.builds).not.toContain('element_3')
})

test('a build that comes out as it is drawn leaves the pages alone', async () => {
  const f = fixture({})
  f.untold = true
  await arrive(f, 3)
  const before = f.builds.length
  const pages = [...f.compiler.pages.values()]
  await finish(f)
  expect(f.builds.length).toBe(before + 3)
  expect([...f.compiler.pages.values()].every((page, index) => page === pages[index])).toBe(true)
})

test('what could not be built while the scene arrived is tried again when it is there', async () => {
  const f = fixture({})
  f.onBuild = (id) => {
    if (id === 'element_0' && !f.document.get('element_3' as AnyNode['id']))
      throw new Error('missing')
  }
  await loadSceneProgressively(f.document, scene(), {
    activeLevel: 'level_0',
    createWorker: () => {
      throw new Error('No worker')
    },
    onStage: async (final) => {
      await f.adapter.flush()
      await f.release()
      await f.adapter.flush()
      if (!final) expect(f.compiler.islandNodes.has('element_0')).toBe(true)
    },
  })
  await finish(f)
  expect(f.compiler.islandNodes.size).toBe(0)
  expect(f.x('element_0')).toBe(0)
})

test('publishing a build does not forget what a newer build of the same node read', async () => {
  const reads: Record<string, string> = {}
  const f = fixture(reads)
  let first = true
  await loadSceneProgressively(f.document, scene(), {
    activeLevel: 'level_0',
    createWorker: () => {
      throw new Error('No worker')
    },
    onStage: async () => {
      if (!first) return
      first = false
      let open = () => {}
      const gate = new Promise<void>((resolve) => {
        open = resolve
      })
      const apply = f.compiler.applyAsync.bind(f.compiler)
      f.compiler.applyAsync = async (...args) => {
        await gate
        return apply(...args)
      }
      void f.adapter.flush()
      await f.release()
      const publication = f.adapter.flush()
      // While the first build publishes, the node is built again and reads what is still to come.
      reads.element_0 = 'element_2'
      f.adapter.invalidateNode('element_0' as AnyNode['id'])
      void f.adapter.flush()
      await f.release()
      open()
      await publication
    },
  })
  await finish(f)
  expect(f.x('element_0')).toBe(7)
})

test('an edit still refuses every build that started before it', async () => {
  const f = fixture({})
  f.document.load({ ...f.document.snapshot(), ...scene() })
  await f.adapter.flush()
  f.document.transact({ origin: 'local', history: 'record' }, (tx) =>
    tx.updateNode('level_3' as AnyNode['id'], { name: 'Roof' }),
  )
  await f.release()
  await finish(f)
  expect(f.builds).toHaveLength(STOREYS * 2)
  expect(f.compiler.identity.nodes.size).toBe(STOREYS)
})

test('the first of several packets says where the whole scene lies', async () => {
  const input = scene(600)
  // Only the last storey reaches this far.
  const far = Object.values(input.nodes).filter((node) => node.parentId === 'level_3')[0]!
  input.nodes[far.id] = { ...far, position: [90, 0, 40] } as AnyNode
  const document = new SceneDocument()
  const seen: unknown[] = []
  await loadSceneProgressively(document, input, {
    activeLevel: 'level_0',
    createWorker: () => {
      throw new Error('No worker')
    },
    onStage: (final, _ids, _check, bounds) => {
      seen.push(bounds)
      if (seen.length === 1) expect(document.get(far.id)).toBeUndefined()
      if (final) expect(seen[0]).toEqual(computeSceneBoundsXZ(document.view().nodes)!)
    },
  })
  expect(seen.length).toBeGreaterThan(2)
  expect(seen.slice(1).every((bounds) => bounds === undefined)).toBe(true)
})

test('what failed while the scene arrived is handed over like any other once it is drawn', async () => {
  const f = fixture({})
  f.onBuild = (id) => {
    if (id === 'element_0' && !f.document.get('element_3' as AnyNode['id']))
      throw new Error('missing')
  }
  await arrive(f)
  await finish(f)
  expect(f.x('element_0')).toBe(0)
  // A preview the compiler does not draw belongs to the other renderer, until it is over.
  f.refused = 'element_0'
  f.document.transient.publish('hand', { overrides: { element_0: { name: 'Held' } } })
  await finish(f)
  expect(f.x('element_0')).toBeUndefined()
  f.refused = undefined
  f.document.transient.clear('hand')
  await finish(f)
  expect(f.x('element_0')).toBe(0)
})

test('an edit builds again what it touched, and of its readers only those it changes', async () => {
  const f = fixture({ element_1: 'element_0', element_2: 'element_1', element_3: 'level_3' })
  await arrive(f)
  await finish(f)
  const edit = async (nodeUpdates: { id: string; data: object }[]) => {
    f.builds.length = 0
    f.document.transact({ origin: 'local', history: 'record' }, (tx) => {
      for (const { id, data } of nodeUpdates) tx.updateNode(id as AnyNode['id'], data)
    })
    await finish(f)
    return f.builds.splice(0).sort()
  }
  expect(await edit([{ id: 'element_0', data: { name: 'Edited' } }])).toEqual(['element_0'])
  // Asked for by name, it is built whether or not anything it reads has changed.
  f.adapter.invalidateNode('element_1' as AnyNode['id'])
  await finish(f)
  expect(f.builds.splice(0)).toEqual(['element_1'])
  f.adapter.recheckNodes(['element_0', 'element_3'] as AnyNode['id'][])
  await finish(f)
  expect(f.builds.splice(0)).toEqual([])
  f.changed = 'element_2'
  expect(await edit([{ id: 'element_0', data: { name: 'Again' } }])).toEqual([
    'element_0',
    'element_2',
  ])
  expect(f.adapter.pendingCount).toBe(0)
})

test('a reader whose inputs are not told is built again with every edit of what it read', async () => {
  const f = fixture({ element_1: 'element_0' })
  f.untold = true
  await arrive(f)
  await finish(f)
  f.builds.length = 0
  f.document.transact({ origin: 'local', history: 'record' }, (tx) =>
    tx.updateNode('element_0' as AnyNode['id'], { name: 'Edited' }),
  )
  await finish(f)
  expect(f.builds.sort()).toEqual(['element_0', 'element_1'])
})

/** Everything a build may call back into, each asking for another part or for itself. */
const askers = ['invalidateNode', 'recheckNodes', 'invalidateAll'] as const
const ask = (f: ReturnType<typeof fixture>, how: (typeof askers)[number], id: string) => {
  if (how === 'invalidateNode') f.adapter.invalidateNode(id as AnyNode['id'])
  else if (how === 'recheckNodes') f.adapter.recheckNodes([id] as AnyNode['id'][])
  else f.adapter.invalidateAll()
}

test('a build, what it reads and the word that it is ready cannot ask for a build', async () => {
  const error = spyOn(console, 'error').mockImplementation(() => {})
  try {
    for (const from of ['onBuild', 'onInputs', 'onReady'] as const)
      for (const how of askers)
        for (const other of ['element_0', 'element_1']) {
          error.mockClear()
          const f = fixture({ element_0: 'element_1' })
          await arrive(f)
          await finish(f)
          f[from] = (id) => {
            if (id !== 'element_0') return
            f[from] = undefined
            ask(f, how, other)
          }
          f.changed = 'element_0'
          f.adapter.recheckNodes(['element_0'] as AnyNode['id'][])
          await expect(finish(f)).rejects.toThrow('A build cannot ask for a build')
          expect(error).toHaveBeenCalledTimes(1)
          f.adapter.dispose()
        }
  } finally {
    error.mockRestore()
  }
})

test('in production what a build asks for waits for the next frame, and is not lost', async () => {
  const mode = process.env.NODE_ENV
  process.env.NODE_ENV = 'production'
  try {
    for (const from of ['onBuild', 'onInputs', 'onReady'] as const) {
      const f = fixture({})
      await arrive(f)
      await finish(f)
      // Two that ask for each other each time.
      let asked = 0
      const other: Record<string, string> = { element_0: 'element_1', element_1: 'element_0' }
      f[from] = (id) => {
        if (!other[id]) return
        // Without an end in sight, the test ends here and not with the process.
        if (++asked > 1000) throw new Error('never at rest')
        ask(f, 'invalidateNode', other[id])
      }
      f.adapter.invalidateNode('element_0' as AnyNode['id'])
      for (let pass = 0; pass < 5; pass++) {
        await f.adapter.flush(Number.POSITIVE_INFINITY)
        await f.release()
      }
      expect(asked).toBeLessThan(10)
      expect(f.adapter.pendingCount).toBeGreaterThan(0)
      f[from] = undefined
      f.changed = 'element_1'
      await Bun.sleep(20)
      await finish(f)
      expect(f.x('element_1')).toBe(9)
      f.adapter.dispose()
    }
  } finally {
    process.env.NODE_ENV = mode
  }
})

test('a wait for everything to be built ends with the scene it waited for', async () => {
  for (const how of ['replaced', 'closed'] as const) {
    const f = fixture({})
    await arrive(f)
    await finish(f)
    f.adapter.invalidateNode('element_0' as AnyNode['id'])
    let yielded = 0
    const waits = [f.adapter.settle(), f.adapter.settle(async () => void yielded++)]
    const ended = Promise.allSettled(waits)
    await Bun.sleep(5)
    // Its build is still held, and nothing will ever release it.
    if (how === 'replaced')
      f.document.load({ ...f.document.snapshot(), nodes: {}, rootNodeIds: [] })
    else f.adapter.dispose()
    const results = await Promise.race([ended, Bun.sleep(200)])
    expect(results?.map(({ status }) => status)).toEqual(['rejected', 'rejected'])
    const before = yielded
    await f.release()
    await Bun.sleep(5)
    expect(yielded).toBe(before)
    if (how === 'replaced') await f.adapter.settle()
  }
})

test('who gives up waiting for everything to be built leaves nothing waiting', async () => {
  const f = fixture({})
  await arrive(f)
  await finish(f)
  f.adapter.invalidateNode('element_0' as AnyNode['id'])
  let yielded = 0
  const waits = Array.from({ length: 3 }, () => {
    const caller = new AbortController()
    const wait = f.adapter.settle(async () => void yielded++, caller.signal)
    caller.abort(new Error('Too late'))
    return wait
  })
  const results = await Promise.race([Promise.allSettled(waits), Bun.sleep(200)])
  expect(results?.map((result) => 'reason' in result && result.reason.message)).toEqual(
    Array(3).fill('Too late'),
  )
  await f.release()
  await finish(f)
  await Bun.sleep(5)
  expect(yielded).toBe(0)
  const gone = AbortSignal.abort(new Error('Too late'))
  await expect(f.adapter.settle(undefined, gone)).rejects.toThrow('Too late')
})

test('a wait for everything to be built has no deadline of its own', async () => {
  const f = fixture({})
  await arrive(f)
  await finish(f)
  f.changed = 'element_0'
  f.adapter.invalidateNode('element_0' as AnyNode['id'])
  jest.useFakeTimers()
  try {
    let over = false
    const wait = f.adapter
      .settle(() => Promise.resolve())
      .finally(() => {
        over = true
      })
    wait.catch(() => {})
    jest.advanceTimersByTime(3_600_000)
    for (let turn = 0; turn < 20; turn++) await Promise.resolve()
    expect(over).toBe(false)
    jest.useRealTimers()
    await f.release()
    await wait
    expect(f.x('element_0')).toBe(9)
  } finally {
    jest.useRealTimers()
  }
})

test('a record that lists the same in another order counts as changed', async () => {
  const f = fixture({ element_1: 'element_0' })
  await arrive(f)
  await finish(f)
  for (const ordered of [
    { a: 1, b: 2 },
    { b: 2, a: 1 },
  ]) {
    f.ordered = ordered
    f.builds.length = 0
    f.adapter.recheckNodes(['element_1'] as AnyNode['id'][])
    await finish(f)
    expect(f.builds).toEqual(['element_1'])
  }
})

test('one answer wakes the steps of a drag that wait for it, however many they are', async () => {
  const f = fixture({})
  await arrive(f)
  await finish(f)
  f.adapter.invalidateNode('element_0' as AnyNode['id'])
  void f.adapter.flush()
  const all = spyOn(Promise, 'all')
  const flushes = spyOn(f.adapter, 'flush')
  try {
    f.onTasks = true
    for (let step = 0; step < 100; step++) {
      f.document.transient.publish('hand', { overrides: { element_1: { name: `${step}` } } })
      await Promise.resolve()
      await Promise.resolve()
    }
    f.onTasks = false
    expect(all).toHaveBeenCalledTimes(0)
    flushes.mockClear()
    await f.release()
    expect(flushes.mock.calls.length).toBeLessThan(3)
  } finally {
    all.mockRestore()
    flushes.mockRestore()
  }
  await finish(f)
})

test('a build that failed gives way to the one that follows it', async () => {
  const f = fixture({})
  let missing = true
  f.onBuild = (id) => {
    if (id === 'element_0' && missing) throw new Error('missing')
  }
  let first = true
  await loadSceneProgressively(f.document, scene(), {
    activeLevel: 'level_0',
    createWorker: () => {
      throw new Error('No worker')
    },
    onStage: async () => {
      if (!first) return
      first = false
      let open = () => {}
      const gate = new Promise<void>((resolve) => {
        open = resolve
      })
      const apply = f.compiler.applyAsync.bind(f.compiler)
      f.compiler.applyAsync = async (...args) => {
        await gate
        return apply(...args)
      }
      void f.adapter.flush()
      await f.release()
      const publication = f.adapter.flush()
      missing = false
      f.adapter.invalidateNode('element_0' as AnyNode['id'])
      void f.adapter.flush()
      open()
      await publication
      expect(f.compiler.islandNodes.has('element_0')).toBe(false)
    },
  })
  await finish(f)
  expect(f.compiler.islandNodes.size + f.compiler.emptyNodes.size).toBe(0)
  expect(f.x('element_0')).toBe(0)
})

test('a part that may no longer be drawn after an edit of what it reads is taken away', async () => {
  const f = fixture({ element_1: 'element_0' })
  await arrive(f)
  await finish(f)
  const edit = async (id: string) => {
    f.document.transact({ origin: 'local', history: 'record' }, (tx) =>
      tx.updateNode(id as AnyNode['id'], { name: 'Edited' }),
    )
    await finish(f)
  }
  f.refused = 'element_1'
  await edit('element_0')
  expect(f.compiler.identity.nodes.has('element_1')).toBe(false)
  f.refused = undefined
  await edit('element_1')
  expect(f.compiler.identity.nodes.has('element_1')).toBe(true)
})

test('a deleted part leaves nothing behind, also while something is held', async () => {
  const f = fixture({})
  await arrive(f)
  await finish(f)
  f.document.transient.publish('hand', { overrides: { element_0: { name: 'Held' } } })
  await finish(f)
  const { known, posed } = f.adapter.census()
  expect(known).toBeGreaterThan(0)
  expect(posed).toBe(1)
  for (let i = 1; i <= 5; i++) {
    const node = part(0, i)
    f.document.transact({ origin: 'local', history: 'record' }, (tx) =>
      tx.createNodes([{ node, parentId: 'level_0' as AnyNode['id'] }]),
    )
    await finish(f)
    f.document.transact({ origin: 'local', history: 'record' }, (tx) => tx.deleteNodes([node.id]))
    await finish(f)
  }
  expect(f.adapter.census()).toMatchObject({ known, posed })
})

test('what a build was made from is kept as it was: only frozen data is held, not copied', () => {
  const node = Object.freeze({ id: 'a', at: Object.freeze([1, 2]) })
  const scratch = { height: 3, rows: new Float32Array([1]), node }
  const kept = keepInputs(scratch) as typeof scratch
  scratch.height = 4
  scratch.rows[0] = 2
  expect(kept).toEqual({ height: 3, rows: new Float32Array([1]), node })
  expect(kept.node).toBe(node)
  // Frozen outside, written inside.
  const half = Object.freeze({ inner: { height: 3 } })
  const copy = keepInputs(half) as typeof half
  half.inner.height = 4
  expect(copy.inner.height).toBe(3)
  // Of what is no plain data nobody can tell.
  expect(keepInputs(material)).not.toBe(keepInputs(material))
})
