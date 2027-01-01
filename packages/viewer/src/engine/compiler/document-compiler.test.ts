import { expect, test } from 'bun:test'
import { type AnyNode, type AnyNodeId, ElementNode, isElementNode } from '@pascal-app/core'
import { SceneDocument } from '@pascal-app/core/document'
import { BoxGeometry, Group, Matrix4, MeshStandardMaterial } from 'three'
import { type CompilerBuild, DocumentCompiler, HAND_STEP_MS } from './document-compiler'
import { RenderCompiler } from './render-compiler'

const box = new BoxGeometry(1, 1, 1)
const material = new MeshStandardMaterial()
const meta = { origin: 'local', history: 'record' } as const
function fixture() {
  const node = ElementNode.parse({
    id: 'element_rows',
    containedIn: null,
    bimClass: 'building-element-proxy',
    shapeSource: { kind: 'recipe', recipeId: 'pascal:box', version: 1 },
    placements: {
      generator: { kind: 'explicit' },
      rows: [
        { placementId: 'a', pose: [0, 0, 0, 0, 0, 0] },
        { placementId: 'b', pose: [4, 0, 0, 0, 0, 0] },
      ],
    },
  })
  const doc = new SceneDocument()
  doc.transact(meta, (tx) => tx.createNodes([{ node }]))
  const compiler = new RenderCompiler(new Group())
  let builds = 0,
    fail = false,
    resets = 0
  let slow: number | (() => void) = 0
  const hands: (boolean | undefined)[] = []
  const built: string[] = []
  let cost: (node: AnyNode) => number | undefined = () => 1
  let preview: (node: AnyNode) => Matrix4 | null = () => null
  let order: (ids: Iterable<AnyNodeId>) => AnyNodeId[] | undefined = () => undefined
  const adapter = new DocumentCompiler(compiler, doc, {
    owns: (node) => isElementNode(node) && !compiler.islandNodes.has(node.id),
    preview: (node) => preview(node),
    reset: () => {
      resets++
    },
    changed: () => {},
    cost: (node) => cost(node),
    order: (ids) => order(ids),
    build: (node, rows, _inputs, atOnce) => {
      builds++
      hands.push(atOnce)
      built.push(node.id)
      if (typeof slow === 'function') slow()
      else if (slow) Bun.sleepSync(slow)
      if (fail) throw new Error('bad builder')
      if (!isElementNode(node)) throw new Error('unexpected node')
      const selected = rows ?? [...node.placements!.rows.keys()]
      return {
        dependencies: selected.map((i) => `material:mat_${i}`),
        primitives: selected.map((i) => {
          const row = node.placements!.rows[i]!
          return {
            key: `${node.id}#${row.placementId}`,
            address: `${node.id}#${row.placementId}`,
            nodeId: node.id,
            storeyId: '',
            geometryHash: 'box',
            material,
            matrix: new Matrix4().makeTranslation(row.pose[0], 0, 0),
            part: {
              partId: 'body',
              materialSlot: 'body',
              positions: box.attributes.position!.array as Float32Array,
              normals: box.attributes.normal!.array as Float32Array,
              indices: box.index!.array as Uint16Array,
              bounds: [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5] as [
                number,
                number,
                number,
                number,
                number,
                number,
              ],
            },
          }
        }),
      }
    },
  })
  adapter.flush()
  return {
    doc,
    node,
    compiler,
    adapter,
    builds: () => builds,
    hands,
    built,
    slow: (ms: typeof slow) => {
      slow = ms
    },
    previews: (of: typeof preview) => {
      preview = of
    },
    costs: (of: typeof cost) => {
      cost = of
    },
    order: (of: typeof order) => {
      order = of
    },
    resets: () => resets,
    fail: () => {
      fail = true
    },
  }
}

test('row replacement removes the previous placement address and preserves sibling material dependencies', () => {
  const f = fixture()
  try {
    f.doc.transact(meta, (tx) =>
      tx.updateNode(f.node.id, {
        'placements.rows.0': { placementId: 'renamed', pose: [2, 0, 0, 0, 0, 0] },
      }),
    )
    f.adapter.flush()
    expect(f.compiler.identity.placements.has(`${f.node.id}#a`)).toBe(false)
    expect(f.compiler.identity.placements.has(`${f.node.id}#renamed`)).toBe(true)
    expect(f.compiler.identity.placements.has(`${f.node.id}#b`)).toBe(true)
    const before = f.builds()
    f.doc.transact(meta, (tx) =>
      tx.addSceneMaterial({ id: 'mat_1', name: 'Sibling paint', material: { color: '#ff0000' } }),
    )
    f.adapter.flush()
    expect(f.builds()).toBe(before + 1)
    f.doc.history.undo()
    f.adapter.flush()
    f.doc.history.undo()
    f.adapter.flush()
    expect(f.compiler.identity.placements.has(`${f.node.id}#a`)).toBe(true)
    expect(f.compiler.identity.placements.has(`${f.node.id}#renamed`)).toBe(false)
  } finally {
    f.adapter.dispose()
    f.doc.dispose()
  }
})

test('builder exceptions release compiled geometry to the island and do not retry every frame', () => {
  const f = fixture()
  try {
    f.fail()
    f.adapter.invalidateNode(f.node.id)
    expect(() => f.adapter.flush()).not.toThrow()
    const builds = f.builds()
    f.adapter.flush()
    expect(f.builds()).toBe(builds)
    expect(f.compiler.islandNodes.has(f.node.id)).toBe(true)
    expect(f.compiler.identity.nodes.has(f.node.id)).toBe(false)
    expect(f.compiler.standIns.has(f.node.id)).toBe(false)
  } finally {
    f.adapter.dispose()
    f.doc.dispose()
  }
})

test('load resets island decisions, preview matrices, dependencies and registry ownership', () => {
  const f = fixture()
  try {
    const old = f.compiler.outline(f.node.id)[0]!
    f.compiler.preview(`${f.node.id}#a`, new Matrix4().makeTranslation(80, 0, 0))
    f.compiler.setIslandNode(f.node.id)
    const version = f.compiler.readOwnership()
    f.doc.load(f.doc.snapshot())
    f.adapter.flush()
    expect(f.resets()).toBe(1)
    expect(f.compiler.readOwnership()).toBeGreaterThan(version)
    expect(f.compiler.islandNodes.size).toBe(0)
    expect(old.parent).toBeNull()
    expect(old.visible).toBe(false)
    expect(f.compiler.outline(f.node.id)[0]!.matrixWorld.elements[12]).toBe(0)
    f.doc.transact(meta, (tx) => tx.deleteNodes([f.node.id]))
    f.adapter.flush()
    const before = f.builds()
    f.doc.transact(meta, (tx) =>
      tx.addSceneMaterial({ id: 'mat_1', name: 'Unused paint', material: {} }),
    )
    f.adapter.flush()
    expect(f.builds()).toBe(before)
  } finally {
    f.adapter.dispose()
    f.doc.dispose()
  }
})

for (const removed of [39, 7]) {
  test(`a full row rebuild removes row ${removed} without ghosts or missing shifted rows`, async () => {
    const f = fixture()
    try {
      const rows = Array.from({ length: 40 }, (_, i) => ({
        placementId: `row${i}`,
        pose: [i, 0, 0, 0, 0, 0],
      }))
      f.doc.transact(meta, (tx) =>
        tx.updateNode(f.node.id, { placements: { generator: { kind: 'explicit' }, rows } }),
      )
      await f.adapter.settle()
      expect(f.compiler.identity.placements.size).toBe(40)
      rows.splice(removed, 1)
      f.doc.transact(meta, (tx) =>
        tx.updateNode(f.node.id, { placements: { generator: { kind: 'explicit' }, rows } }),
      )
      await f.adapter.settle()
      expect([...f.compiler.identity.placements.keys()].sort()).toEqual(
        rows.map((row) => `${f.node.id}#${row.placementId}`).sort(),
      )
    } finally {
      f.adapter.dispose()
    }
  })
}

test('worker builds publish as one batch, and builds keep starting while an apply runs', async () => {
  const doc = new SceneDocument()
  const element = (id: string, x: number) =>
    ElementNode.parse({
      id,
      containedIn: null,
      bimClass: 'building-element-proxy',
      shapeSource: { kind: 'recipe', recipeId: 'pascal:box', version: 1 },
      placements: {
        generator: { kind: 'explicit' },
        rows: [{ placementId: 'a', pose: [x, 0, 0, 0, 0, 0] }],
      },
    })
  doc.transact(meta, (tx) =>
    tx.createNodes(
      ['element_a', 'element_b', 'element_c'].map((id, i) => ({ node: element(id, i) })),
    ),
  )
  const compiler = new RenderCompiler(new Group())
  // Page work is held open to observe dispatch during an apply.
  let releasePages = () => {}
  const pagesHeld = new Promise<void>((resolve) => {
    releasePages = resolve
  })
  compiler.workers = {
    run: async () => {
      await pagesHeld
      return {}
    },
  }
  let applies = 0
  const applyAsync = compiler.applyAsync.bind(compiler)
  compiler.applyAsync = (...args) => {
    applies++
    return applyAsync(...args)
  }
  const pending = new Map<string, (built: CompilerBuild) => void>()
  let immediate = false
  const adapter = new DocumentCompiler(compiler, doc, {
    owns: (node) => isElementNode(node),
    preview: () => null,
    changed: () => {},
    build: (node) =>
      immediate
        ? Promise.resolve(built(node.id, 0))
        : new Promise<CompilerBuild>((resolve) => {
            pending.set(node.id, resolve)
          }),
  })
  const built = (id: string, x: number): CompilerBuild => ({
    dependencies: [],
    primitives: [
      {
        key: `${id}#a`,
        address: `${id}#a`,
        nodeId: id,
        storeyId: '',
        geometryHash: 'box',
        material,
        matrix: new Matrix4().makeTranslation(x, 0, 0),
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
  })
  try {
    await adapter.flush()
    expect([...pending.keys()].sort()).toEqual(['element_a', 'element_b', 'element_c'])
    // A result that finishes while others are in flight waits for its batch.
    pending.get('element_a')!(built('element_a', 0))
    await Promise.resolve()
    await adapter.flush()
    expect(applies).toBe(0)
    pending.get('element_b')!(built('element_b', 1))
    pending.get('element_c')!(built('element_c', 2))
    await Promise.resolve()
    const publication = adapter.flush()
    expect(applies).toBe(1)
    // The apply waits on page work; a new node still starts building meanwhile.
    doc.transact(meta, (tx) => tx.createNodes([{ node: element('element_d', 3) }]))
    void adapter.flush()
    expect(pending.has('element_d')).toBe(true)
    releasePages()
    // The new node changed the revision, so that apply is rejected and its nodes rebuild.
    await publication
    immediate = true
    pending.get('element_d')!(built('element_d', 3))
    await adapter.settle()
    expect(compiler.identity.nodes.size).toBe(4)
  } finally {
    adapter.dispose()
  }
})

function heldFixture(count = 2) {
  const doc = new SceneDocument()
  doc.transact(meta, (tx) =>
    tx.createNodes(
      Array.from({ length: count }, (_, i) => ({
        node: ElementNode.parse({
          id: `element_hold${i}`,
          containedIn: null,
          bimClass: 'building-element-proxy',
        }),
      })),
    ),
  )
  const compiler = new RenderCompiler(new Group())
  compiler.workers = { ready: false, run: async () => ({}) }
  const releases: (() => void)[] = []
  let held = true,
    running = true,
    builds = 0
  const adapter = new DocumentCompiler(compiler, doc, {
    owns: (node) => isElementNode(node),
    preview: () => null,
    changed: () => {},
    continueOnTasks: () => running,
    build: (node, rows) => {
      builds++
      const built: CompilerBuild = {
        dependencies: ['material:mat_hold', 'level_hold', 'element_host'],
        primitives: (
          rows ?? (isElementNode(node) && node.placements ? [...node.placements.rows.keys()] : [0])
        ).map((i) => ({
          key: `${node.id}#${i}`,
          address: `${node.id}#${i}`,
          nodeId: node.id,
          storeyId: '',
          geometryHash: 'box',
          material,
          repeated: true,
          matrix: new Matrix4().makeTranslation(doc.revision().sequence, 0, 0),
          part: {
            partId: 'body',
            materialSlot: 'body',
            positions: box.attributes.position!.array as Float32Array,
            normals: box.attributes.normal!.array as Float32Array,
            indices: box.index!.array as Uint16Array,
            bounds: [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5],
          },
        })),
      }
      return held
        ? new Promise<CompilerBuild>((resolve) => releases.push(() => resolve(built)))
        : built
    },
  })
  return {
    doc,
    compiler,
    adapter,
    releases,
    builds: () => builds,
    immediate: () => {
      held = false
    },
    pause: () => {
      running = false
    },
    dispose: () => {
      adapter.dispose()
      doc.dispose()
    },
  }
}

for (const edit of ['material', 'ancestor', 'host', 'undo'] as const) {
  test(`held geometry rebuilds after a ${edit} change before its first publication`, async () => {
    const f = heldFixture()
    try {
      await f.adapter.flush(Infinity)
      f.releases.shift()!()
      await Promise.resolve()
      await f.adapter.flush()
      expect(f.compiler.identity.nodes.size).toBe(0)
      if (edit === 'material' || edit === 'undo') {
        f.doc.transact(meta, (tx) =>
          tx.addSceneMaterial({ id: 'mat_hold', name: 'held', material: { color: '#ff0000' } }),
        )
        if (edit === 'undo') f.doc.history.undo()
      } else {
        const { LevelNode } = await import('@pascal-app/core')
        f.doc.transact(meta, (tx) =>
          tx.createNodes([
            {
              node:
                edit === 'ancestor'
                  ? LevelNode.parse({ id: 'level_hold', height: 10 })
                  : ElementNode.parse({
                      id: 'element_host',
                      containedIn: null,
                      bimClass: 'building-element-proxy',
                    }),
            },
          ]),
        )
      }
      f.immediate()
      for (const release of f.releases.splice(0)) release()
      await f.adapter.settle()
      expect(f.builds()).toBeGreaterThan(2)
      for (const slot of f.compiler.identity.slots.values())
        expect(slot.primitive.matrix.elements[12]).toBe(f.doc.revision().sequence)
    } finally {
      f.dispose()
    }
  })
}

test('finished geometry publishes by the hold deadline even when a sibling never finishes', async () => {
  const f = heldFixture()
  try {
    await f.adapter.flush(Infinity)
    f.releases.shift()!()
    await Promise.resolve()
    await f.adapter.flush()
    expect(f.compiler.identity.nodes.size).toBe(0)
    await new Promise((resolve) => setTimeout(resolve, 700))
    expect(f.compiler.identity.nodes.has('element_hold0')).toBe(true)
  } finally {
    f.dispose()
  }
})

test('paused explicit flush publishes ready work without waiting for a background task', async () => {
  const f = heldFixture()
  try {
    await f.adapter.flush(Infinity)
    f.releases.shift()!()
    await Promise.resolve()
    f.pause()
    await f.adapter.flush()
    expect(f.compiler.identity.nodes.has('element_hold0')).toBe(true)
  } finally {
    f.dispose()
  }
})

test('a queued continuation rechecks suspension before dispatching', async () => {
  const f = heldFixture(1)
  try {
    f.adapter.invalidateAll()
    f.pause()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(f.builds()).toBe(0)
    f.immediate()
    await f.adapter.flush(Infinity)
    expect(f.builds()).toBe(1)
  } finally {
    f.dispose()
  }
})

test('worker row slices merge into one publication without lost placements', async () => {
  const f = heldFixture(1)
  try {
    f.doc.transact(meta, (tx) =>
      tx.updateNode('element_hold0', {
        placements: {
          generator: { kind: 'explicit' },
          rows: Array.from({ length: 1100 }, (_, i) => ({
            placementId: `${i}`,
            pose: [0, 0, 0, 0, 0, 0],
          })),
        },
      }),
    )
    f.doc.load(f.doc.snapshot())
    await f.adapter.flush(Infinity)
    expect(f.releases).toHaveLength(3)
    for (const release of f.releases.splice(0)) release()
    await Promise.resolve()
    await f.adapter.flush(Infinity)
    expect(f.compiler.identity.slots.size).toBe(1100)
    expect(f.adapter.pendingCount).toBe(0)
  } finally {
    f.dispose()
  }
})

test('a large load publishes in parts, each a bounded synchronous step', async () => {
  const f = heldFixture(4)
  try {
    f.immediate()
    f.pause()
    const rows = Array.from({ length: 2000 }, (_, i) => ({
      placementId: `${i}`,
      pose: [0, 0, 0, 0, 0, 0] as [number, number, number, number, number, number],
    }))
    f.doc.transact(meta, (tx) => {
      for (let i = 0; i < 4; i++)
        tx.updateNode(`element_hold${i}` as never, {
          placements: { generator: { kind: 'explicit' }, rows },
        })
    })
    f.doc.load(f.doc.snapshot())
    const published: number[] = []
    const applyAsync = f.compiler.applyAsync.bind(f.compiler)
    f.compiler.applyAsync = (patch, ...rest) => {
      published.push(patch.upsert.length)
      return applyAsync(patch, ...rest)
    }
    await f.adapter.settle()
    expect(f.compiler.identity.slots.size).toBe(8000)
    expect(published.length).toBeGreaterThan(1)
    expect(Math.max(...published)).toBeLessThanOrEqual(4096)
  } finally {
    f.dispose()
  }
})

test('legacy synchronous dispatch is bounded to 128 nodes per flush', async () => {
  const f = heldFixture(300)
  try {
    f.compiler.workers = undefined
    f.immediate()
    f.pause()
    await f.adapter.flush(Infinity)
    expect(f.builds()).toBe(128)
    expect(f.compiler.identity.nodes.size).toBe(128)
    await f.adapter.settle()
    expect(f.compiler.identity.nodes.size).toBe(300)
  } finally {
    f.dispose()
  }
})

test('load during publication never requeues the previous epoch and apply errors release the flag', async () => {
  const f = heldFixture(1)
  try {
    f.immediate()
    let release!: (applied: boolean) => void
    const original = f.compiler.applyAsync.bind(f.compiler)
    f.compiler.applyAsync = () =>
      new Promise((resolve) => {
        release = resolve
      })
    const publication = f.adapter.flush(Infinity)
    f.doc.load({ ...f.doc.snapshot(), nodes: {}, rootNodeIds: [] })
    release(false)
    await publication
    expect(f.adapter.pendingCount).toBe(0)
    expect(f.compiler.cells.size).toBe(0)
    f.compiler.applyAsync = original
    f.doc.load({
      ...f.doc.snapshot(),
      nodes: {
        element_new: ElementNode.parse({
          id: 'element_new',
          containedIn: null,
          bimClass: 'building-element-proxy',
        }),
      },
      rootNodeIds: [],
    })
    f.compiler.applyAsync = async () => {
      throw new Error('upload')
    }
    await f.adapter.flush(Infinity)
    expect(f.adapter.census().applying).toBe(false)
    f.compiler.applyAsync = original
    f.adapter.invalidateAll()
    await f.adapter.settle()
    expect(f.compiler.identity.nodes.has('element_new')).toBe(true)
  } finally {
    f.dispose()
  }
})

for (const workers of [true, false]) {
  test(`large edits and undo publish atomically (workers: ${workers})`, async () => {
    const f = heldFixture(4)
    try {
      if (!workers) f.compiler.workers = undefined
      f.immediate()
      f.pause()
      await f.adapter.settle()
      const published: number[] = []
      const apply = f.compiler.apply.bind(f.compiler)
      const applyAsync = f.compiler.applyAsync.bind(f.compiler)
      if (workers)
        f.compiler.applyAsync = (patch, ...rest) => {
          published.push(patch.upsert.length)
          return applyAsync(patch, ...rest)
        }
      else
        f.compiler.apply = (patch) => {
          published.push(patch.upsert.length)
          return apply(patch)
        }
      const rows = Array.from({ length: 2000 }, (_, i) => ({
        placementId: `${i}`,
        pose: [0, 0, 0, 0, 0, 0],
      }))
      f.doc.transact(meta, (tx) => {
        for (let i = 0; i < 4; i++)
          tx.updateNode(`element_hold${i}` as never, {
            placements: { generator: { kind: 'explicit' }, rows },
          })
      })
      await f.adapter.flush(Infinity)
      expect(published).toEqual([8000])
      expect(f.compiler.identity.slots.size).toBe(8000)
      f.doc.transact(meta, (tx) => {
        for (let i = 0; i < 4; i++)
          tx.updateNode(`element_hold${i}` as never, {
            placements: { generator: { kind: 'explicit' }, rows: rows.slice(0, 1000) },
          })
      })
      await f.adapter.settle()
      expect(f.compiler.identity.slots.size).toBe(4000)
      published.length = 0
      f.doc.history.undo()
      await f.adapter.flush(Infinity)
      expect(published).toEqual([8000])
    } finally {
      f.dispose()
    }
  })
}

test('an edit holds old geometry until every async build finishes', async () => {
  const f = heldFixture()
  const now = performance.now
  let time = now.call(performance)
  performance.now = () => time
  try {
    await f.adapter.flush(Infinity)
    for (const release of f.releases.splice(0)) release()
    await f.adapter.settle()
    const original = [...f.compiler.identity.slots.values()].map((s) => s.primitive)
    f.doc.transact(meta, (tx) => {
      tx.updateNode('element_hold0', { position: [5, 0, 0] })
      tx.updateNode('element_hold1', { position: [5, 0, 0] })
    })
    await f.adapter.flush(Infinity)
    f.releases.shift()!()
    await Promise.resolve()
    time += 650
    await f.adapter.flush(Infinity)
    expect([...f.compiler.identity.slots.values()].map((s) => s.primitive)).toEqual(original)
    f.releases.shift()!()
    await f.adapter.settle()
    expect([...f.compiler.identity.slots.values()].map((s) => s.primitive)).not.toEqual(original)
  } finally {
    performance.now = now
    f.dispose()
  }
})

test('remaining load chunks retain the elapsed batch deadline while another build is pending', async () => {
  const f = heldFixture(4)
  const now = performance.now
  let time = now.call(performance)
  performance.now = () => time
  try {
    const rows = Array.from({ length: 2000 }, (_, i) => ({
      placementId: `${i}`,
      pose: [0, 0, 0, 0, 0, 0],
    }))
    f.doc.transact(meta, (tx) => {
      for (let i = 0; i < 4; i++)
        tx.updateNode(`element_hold${i}` as never, {
          placements: { generator: { kind: 'explicit' }, rows },
        })
    })
    f.doc.load(f.doc.snapshot())
    await f.adapter.flush(Infinity)
    // Every node finishes three slices; the final slices still hold the batching window open.
    for (const release of f.releases.splice(0, 12)) release()
    await Promise.resolve()
    await f.adapter.flush(Infinity)
    expect(f.compiler.identity.slots.size).toBe(0)
    time += 601
    await f.adapter.flush(Infinity)
    expect(f.compiler.identity.slots.size).toBe(3072)
    await f.adapter.flush(Infinity)
    expect(f.compiler.identity.slots.size).toBe(6144)
  } finally {
    performance.now = now
    f.dispose()
  }
})

test('zero-part publication retains a React owner and changes ownership again when parts return', async () => {
  const f = fixture()
  try {
    const version = f.compiler.readOwnership()
    f.doc.transact(meta, (tx) =>
      tx.updateNode(f.node.id, {
        placements: { generator: { kind: 'explicit' }, rows: [] },
      }),
    )
    await f.adapter.settle()
    expect(f.compiler.emptyNodes.has(f.node.id)).toBe(true)
    expect(f.compiler.standIns.has(f.node.id)).toBe(false)
    expect(f.compiler.readOwnership()).toBeGreaterThan(version)
    f.doc.transact(meta, (tx) => tx.updateNode(f.node.id, { placements: f.node.placements }))
    await f.adapter.settle()
    expect(f.compiler.emptyNodes.has(f.node.id)).toBe(false)
    expect(f.compiler.standIns.has(f.node.id)).toBe(true)
    f.doc.load(f.doc.snapshot())
    expect(f.compiler.emptyNodes.size).toBe(0)
  } finally {
    f.adapter.dispose()
    f.doc.dispose()
  }
})

test('a step of a drag is drawn by the frame after it, without waiting for that frame to ask', async () => {
  const f = fixture()
  await f.adapter.flush()
  const before = f.builds()
  f.doc.transient.publish('hand', { overrides: { [f.node.id]: { name: 'Held' } } })
  // Not inside the event: what else it changes is still to come.
  expect(f.builds()).toBe(before)
  for (let i = 0; i < 20; i++) await Promise.resolve()
  expect(f.builds()).toBe(before + 1)
  expect(f.adapter.pendingCount).toBe(0)
})

test('a step of a drag builds in place, also back where it began, and a commit never does', async () => {
  const f = fixture()
  await f.adapter.flush()
  const settle = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve()
    return f.hands.at(-1)
  }
  const drag = (name: string) =>
    f.doc.transient.publish('hand', { overrides: { [f.node.id]: { name } } })
  drag('one')
  expect(await settle()).toBe(true)
  const before = f.builds()
  f.doc.transient.clear('hand')
  expect(await settle()).toBe(true)
  expect(f.builds()).toBe(before + 1)
  f.doc.transact(meta, (tx) => tx.updateNode(f.node.id, { name: 'four' }))
  await f.adapter.flush()
  expect(f.hands.at(-1)).toBe(false)
  drag('five')
  expect(await settle()).toBe(true)
})

for (const first of ['clears', 'writes'])
  test(`letting go is no step of the drag: its build is the edit's (${first} first)`, async () => {
    const f = fixture()
    await f.adapter.flush()
    const write = () => f.doc.transact(meta, (tx) => tx.updateNode(f.node.id, { name: 'Let go' }))
    const drain = async () => {
      for (let i = 0; i < 20; i++) await Promise.resolve()
    }
    f.doc.transient.publish('hand', { overrides: { [f.node.id]: { name: 'Held' } } })
    await drain()
    expect(f.hands.at(-1)).toBe(true)
    f.hands.length = 0
    if (first === 'writes') write()
    f.doc.transient.clear('hand')
    if (first === 'clears') write()
    await drain()
    await f.adapter.settle()
    expect(f.hands.length).toBeGreaterThan(0)
    expect(f.hands).not.toContain(true)
  })

test('a step asks for what takes longest first, and past its time leaves the rest for after the frame', async () => {
  const f = fixture()
  const second = { ...f.node, id: 'element_second' } as typeof f.node
  f.doc.transact(meta, (tx) => tx.createNodes([{ node: second }]))
  await f.adapter.flush()
  f.costs((node) => (node.id === second.id ? 5 : 1))
  f.slow(HAND_STEP_MS + 2)
  f.built.length = 0
  f.doc.transient.publish('hand', {
    overrides: { [f.node.id]: { name: 'Held' }, [second.id]: { name: 'Held' } },
  })
  await Promise.resolve()
  expect(f.built).toEqual([second.id])
  expect(f.adapter.pendingCount).toBeGreaterThan(0)
  f.slow(0)
  await f.adapter.settle()
  expect(f.built).toEqual([second.id, f.node.id])
  expect(f.hands.at(-1)).toBe(true)
})

test('a step has one time for its builds and for showing them, however often it is asked', async () => {
  const f = fixture()
  const more = [1, 2, 3].map((i) => ({ ...f.node, id: `element_${i}` }) as typeof f.node)
  const held = [f.node, ...more]
  f.doc.transact(meta, (tx) => tx.createNodes(more.map((node) => ({ node }))))
  await f.adapter.settle()
  const { now } = performance
  let at = 0
  try {
    performance.now = () => at
    f.slow(() => (at += 4))
    f.built.length = 0
    f.doc.transient.publish('hand', {
      overrides: Object.fromEntries(held.map(({ id }) => [id, { name: 'Held' }])),
    })
    for (let i = 0; i < 50; i++) await Promise.resolve()
    expect(f.built).toHaveLength(3)
    expect(f.adapter.pendingCount).toBeGreaterThan(0)
  } finally {
    performance.now = now
  }
  await f.adapter.settle()
  expect(f.built).toHaveLength(4)
})

test('what hangs on a part built anew is shown with it, not ahead of it', async () => {
  const f = fixture()
  const hung = {
    ...f.node,
    ...{ id: 'element_hung', parentId: f.node.id },
    partOf: { assemblyId: f.node.id, partId: 'hung' },
  } as typeof f.node
  f.doc.transact(meta, (tx) => tx.createNodes([{ node: hung }]))
  await f.adapter.flush()
  let by = 1
  const moved = () => new Matrix4().makeTranslation(by, 0, 0)
  const at = () => f.compiler.previews.get(`${hung.id}#a`)?.elements[12]
  const step = () =>
    f.doc.transient.publish('hand', {
      overrides: { [hung.id]: { name: 'Held' }, [f.node.id]: { name: `Held ${by}` } },
    })
  // With the part it hangs on standing as it is, it follows the hand by itself.
  f.previews(moved)
  step()
  expect(at()).toBe(1)
  await f.adapter.settle()
  f.previews((node) => (node.id === hung.id ? moved() : null))
  f.built.length = 0
  by = 2
  step()
  expect(at()).toBe(1)
  await f.adapter.settle()
  expect(f.built.toSorted()).toEqual([f.node.id, hung.id].toSorted())
  expect(at()).toBeUndefined()
})

test('queued worker expansion belongs to its revision and an explicit settle drains without a frame', async () => {
  const doc = new SceneDocument()
  const queued: (() => void)[] = []
  const compiler = new DocumentCompiler(new RenderCompiler(new Group()), doc, {
    owns: () => false,
    preview: () => null,
    build: () => ({ primitives: [], dependencies: [] }),
    changed: () => {},
    enqueueResult: (_, run) => queued.push(run),
  })
  let expansions = 0
  const expand = () => ++expansions
  try {
    const stale = compiler.admitResult(expand)
    expect(compiler.census().scheduled).toBe(true)
    doc.transact(meta, (tx) =>
      tx.createNodes([
        {
          node: ElementNode.parse({
            id: 'element_result',
            containedIn: null,
            bimClass: 'building-element-proxy',
            shapeSource: { kind: 'recipe', recipeId: 'pascal:box', version: 1 },
          }),
        },
      ]),
    )
    await expect(stale).rejects.toMatchObject({ name: 'StaleWorkerResultError' })
    const current = compiler.admitResult(expand)
    await compiler.settle()
    expect(await current).toBe(1)
    for (const late of queued) late()
    expect(expansions).toBe(1)
    expect(compiler.census().scheduled).toBe(false)
  } finally {
    compiler.dispose()
  }
  await expect(compiler.admitResult(expand)).rejects.toMatchObject({ name: 'AbortError' })
  expect(expansions).toBe(1)
})

test('plugin installation skips full invalidation for zero-node-kind plugins and only dirties changed ownership', async () => {
  const f = fixture()
  try {
    await f.adapter.settle()
    const buildsAfterSettle = f.builds()
    const dirtyCalls: string[] = []
    const origDirty = (f.adapter as unknown as { dirty: (id: string, rows?: Set<number>) => void })
      .dirty
    ;(f.adapter as unknown as { dirty: (id: string, rows?: Set<number>) => void }).dirty =
      function (id: string, rows?: Set<number>) {
        dirtyCalls.push(id)
        return origDirty.call(this, id as never, rows)
      }

    f.doc.transact(meta, (tx) => tx.setInstalledPlugins(['pascal:fpv'], { explicit: true }))
    expect(dirtyCalls).toEqual([])
    expect(f.adapter.census().pending).toBe(0)
    await f.adapter.settle()
    expect(f.builds()).toBe(buildsAfterSettle)
    expect(f.resets()).toBe(0)

    const pluginOwnedNode = ElementNode.parse({
      id: 'element_plugin_toggle',
      containedIn: null,
      bimClass: 'building-element-proxy',
      shapeSource: { kind: 'recipe', recipeId: 'pascal:box', version: 1 },
    })
    f.doc.transact(meta, (tx) => tx.createNodes([{ node: pluginOwnedNode }]))
    await f.adapter.settle()
    dirtyCalls.length = 0

    // Simulate ownership depending on installed plugin without clearing unrelated compiled nodes.
    const adapterAny = f.adapter as unknown as {
      adapter: { owns: (node: { id: string }) => boolean }
    }
    const prevOwns = adapterAny.adapter.owns
    let customEnabled = false
    adapterAny.adapter.owns = (node) =>
      node.id === 'element_plugin_toggle' ? customEnabled : prevOwns(node as never)

    customEnabled = true
    f.doc.transact(meta, (tx) =>
      tx.setInstalledPlugins(['pascal:fpv', 'pascal:custom-toggle'], { explicit: true }),
    )
    expect(dirtyCalls).toEqual(['element_plugin_toggle'])

    // Enabling ownership via plugin state while updating row 0 in the same commit must rebuild all rows.
    const twoRow = ElementNode.parse({
      id: 'element_mixed_plugin_row',
      containedIn: null,
      bimClass: 'building-element-proxy',
      shapeSource: { kind: 'recipe', recipeId: 'pascal:box', version: 1 },
      placements: {
        generator: { kind: 'explicit' },
        rows: [
          { placementId: 'p0', pose: [0, 0, 0, 0, 0, 0] },
          { placementId: 'p1', pose: [6, 0, 0, 0, 0, 0] },
        ],
      },
    })
    let mixedEnabled = false
    adapterAny.adapter.owns = (node) =>
      node.id === 'element_mixed_plugin_row' ? mixedEnabled : prevOwns(node as never)
    f.doc.transact(meta, (tx) => tx.createNodes([{ node: twoRow }]))
    await f.adapter.settle()
    expect(f.compiler.identity.nodes.has('element_mixed_plugin_row')).toBe(false)

    mixedEnabled = true
    f.doc.transact(meta, (tx) => {
      tx.updateNode('element_mixed_plugin_row', {
        'placements.rows.0': { placementId: 'p0', pose: [1, 0, 0, 0, 0, 0] },
      })
      tx.setInstalledPlugins(['pascal:fpv', 'pascal:custom-toggle', 'pascal:mixed'], {
        explicit: true,
      })
    })
    await f.adapter.settle()
    expect(f.compiler.identity.placements.has('element_mixed_plugin_row#p0')).toBe(true)
    expect(f.compiler.identity.placements.has('element_mixed_plugin_row#p1')).toBe(true)
  } finally {
    f.adapter.dispose()
    f.doc.dispose()
  }
})

test('builds start in the order the host gives, and a node added later still builds', () => {
  const doc = new SceneDocument()
  const nodes = ['a', 'b', 'c', 'd'].map((name) =>
    ElementNode.parse({
      id: `element_${name}`,
      containedIn: null,
      bimClass: 'building-element-proxy',
      shapeSource: { kind: 'recipe', recipeId: 'pascal:box', version: 1 },
    }),
  )
  doc.transact(meta, (tx) => tx.createNodes(nodes.slice(0, 3).map((node) => ({ node }))))
  const compiler = new RenderCompiler(new Group())
  const built: string[] = []
  const revisions: number[] = []
  let order: string[] | undefined = ['element_c', 'element_gone', 'element_a']
  const documentCompiler = new DocumentCompiler(compiler, doc, {
    owns: isElementNode,
    preview: () => null,
    changed: () => {},
    order: (ids, revision) => {
      revisions.push(revision)
      expect([...ids].length).toBeGreaterThan(1)
      return order as never
    },
    build: (node) => {
      built.push(node.id)
      return { primitives: [], dependencies: [] }
    },
  })
  try {
    documentCompiler.flush()
    // What the order leaves out keeps its place ahead of nothing: it still builds.
    expect(built).toEqual(['element_b', 'element_c', 'element_a'])
    built.length = 0
    order = undefined
    doc.transact(meta, (tx) => tx.createNodes([{ node: nodes[3]! }]))
    documentCompiler.invalidateNode('element_a' as never)
    documentCompiler.flush()
    expect(built).toEqual(['element_d', 'element_a'])
    expect(revisions.at(-1)).toBeGreaterThan(revisions[0]!)
  } finally {
    documentCompiler.dispose()
    doc.dispose()
  }
})

test('a step of a drag builds what takes longest first, whatever the camera looks at', async () => {
  const f = fixture()
  const more = ['element_b', 'element_c'].map((id) => ({ ...f.node, id }) as typeof f.node)
  f.doc.transact(meta, (tx) => tx.createNodes(more.map((node) => ({ node }))))
  await f.adapter.settle()
  let asked = 0
  f.order((ids) => {
    asked++
    return [...ids].sort()
  })
  const cost: Record<string, number> = { [f.node.id]: 1, element_b: 2, element_c: 3 }
  f.costs(({ id }) => cost[id])
  f.built.length = 0
  f.doc.transient.publish('hand', {
    overrides: Object.fromEntries(Object.keys(cost).map((id) => [id, { name: 'Held' }])),
  })
  for (let i = 0; i < 20; i++) await Promise.resolve()
  expect(f.built).toEqual(['element_c', 'element_b', f.node.id])
  expect(asked).toBe(0)
  // Let go: the edit it leaves is built in the order the camera gives.
  f.built.length = 0
  f.doc.transact(meta, (tx) => {
    for (const id of Object.keys(cost)) tx.updateNode(id as never, { name: 'Let go' })
  })
  f.doc.transient.clear('hand')
  await f.adapter.settle()
  expect(asked).toBeGreaterThan(0)
  expect(f.built.slice(0, 3)).toEqual(['element_b', 'element_c', f.node.id])
})

test('what a drag rebuilds is pending, and told apart from the rest of the work', async () => {
  const f = fixture()
  const other = { ...f.node, id: 'element_b' } as typeof f.node
  f.doc.transact(meta, (tx) => tx.createNodes([{ node: other }]))
  await f.adapter.settle()
  const counts = () => [f.adapter.pendingCount, f.adapter.pendingBesideDrag]
  f.doc.transient.publish('hand', { overrides: { [f.node.id]: { name: 'Held' } } })
  expect(counts()).toEqual([1, 0])
  f.doc.transact(meta, (tx) => tx.updateNode(other.id, { name: 'Someone else' }))
  expect(counts()).toEqual([2, 1])
  f.doc.transient.clear('hand')
  await f.adapter.settle()
  expect(counts()).toEqual([0, 0])
  // Let go, the same node is work like any other.
  f.doc.transact(meta, (tx) => tx.updateNode(f.node.id, { name: 'Edited' }))
  expect(counts()).toEqual([1, 1])
})
