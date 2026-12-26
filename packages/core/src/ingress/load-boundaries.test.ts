import { expect, spyOn, test } from 'bun:test'
import { loadSceneProgressively } from '../document/progressive-load'
import { SceneDocument } from '../document/scene-document'
import { nodeRegistry } from '../registry'
import { BuildingNode, ElementNode, ItemNode, LevelNode, SiteNode, SlabNode } from '../schema'
import { cloneSceneGraph, forkSceneGraph } from '../utils/clone-scene-graph'
import { healSceneNodesSteps } from '../utils/heal-scene-graph'
import * as legacy from './legacy-scene'
import { familyVersionFields, normalizeScene, upgradeFamilies } from './normalize-scene'

const quarantine = {
  nodes: { old: { type: 'old', opaque: [1, 2] } },
  versions: { old: 9 },
  links: { old: { parentId: 'missing', index: 0 } },
  rootNodeIds: [],
}
function scene(count = 1) {
  const level = LevelNode.parse({ id: 'level_load' })
  const elements = Array.from({ length: count }, (_, i) =>
    ElementNode.parse({
      id: `element_load_${i}`,
      parentId: level.id,
      containedIn: level.id,
      bimClass: 'column',
    }),
  )
  level.children = elements.map((node) => node.id)
  return {
    nodes: Object.fromEntries([level, ...elements].map((node) => [node.id, node])),
    rootNodeIds: [level.id],
    quarantine,
  }
}

test('cloning and forking retain opaque quarantine', () => {
  const source = scene()
  for (const copy of [cloneSceneGraph(source), forkSceneGraph(source)]) {
    const held = copy.quarantine!
    const [key] = Object.keys(held.nodes)
    expect(key).not.toBe('old')
    expect(held).toEqual({
      nodes: { [key!]: quarantine.nodes.old },
      versions: { [key!]: 9 },
      links: { [key!]: quarantine.links.old },
      rootNodeIds: [],
    })
  }
  expect(source.quarantine).toEqual(quarantine)
})

test('fallback normalisation reports its work before loading the document and retains quarantine', async () => {
  const document = new SceneDocument()
  let loading = false
  let firstTask: boolean | undefined
  const load = document.loadChunked.bind(document)
  const spy = spyOn(document, 'loadChunked').mockImplementation((snapshot, options) => {
    loading = true
    return load(snapshot, options)
  })
  try {
    await loadSceneProgressively(document, JSON.stringify(scene()), {
      smallLoadChars: Infinity,
      onTask: () => {
        firstTask ??= loading
      },
    })
    expect(firstTask).toBe(false)
    expect(document.snapshot().quarantine).toEqual(quarantine)
    expect(document.snapshot().familyVersions).toEqual({
      site: 2,
      'duct-fitting': 5,
      'duct-segment': 4,
      'duct-terminal': 4,
      'hvac-equipment': 4,
      lineset: 3,
      'liquid-line': 3,
      'pipe-fitting': 4,
      'pipe-segment': 4,
      'pipe-trap': 4,
      element: 7,
      shelf: 3,
      'procedural-item': 2,
      spawn: 2,
      robot: 2,
      item: 3,
      block: 6,
      elevator: 3,
      stair: 3,
      'stair-segment': 3,
      'roof-vent': 1,
      cupola: 6,
      'solar-panel': 3,
      chimney: 3,
      dormer: 5,
      roof: 5,
      'roof-segment': 8,
      gutter: 6,
      downspout: 4,
      skylight: 3,
      'element-type': 4,
      wall: 13,
      door: 3,
      window: 5,
      column: 4,
      slab: 2,
      beam: 2,
      'structural-grid': 2,
    })
  } finally {
    spy.mockRestore()
  }
})

test('the real load worker yields during normalisation and keeps held data in its header', async () => {
  const worker = new Worker(new URL('../document/load.worker.ts', import.meta.url))
  const messages: any[] = []
  try {
    const next = () =>
      new Promise<any>((resolve, reject) => {
        const listener = (event: MessageEvent) => {
          worker.removeEventListener('message', listener)
          resolve(event.data)
        }
        worker.addEventListener('message', listener)
        worker.addEventListener('error', reject, { once: true })
      })
    let received = next()
    worker.postMessage({ kind: 'hello' })
    expect((await received).kind).toBe('hello')
    const done = new Promise<void>((resolve, reject) => {
      worker.addEventListener('message', (event) => {
        messages.push(event.data)
        if (event.data.kind === 'publish') resolve()
        if (event.data.kind === 'error') reject(new Error(event.data.error))
      })
      worker.addEventListener('error', reject, { once: true })
    })
    worker.postMessage({ kind: 'prepare', json: JSON.stringify(scene(6000)) })
    worker.postMessage({ kind: 'hello' })
    await done
    expect(messages[0].kind).toBe('hello')
    expect(messages.find((message) => message.kind === 'begin').header.quarantine).toEqual(
      quarantine,
    )
  } finally {
    worker.terminate()
  }
}, 120_000)

test('quarantined loads retry the legacy migration chain', () => {
  const source = normalizeScene(scene()).scene
  const legacyChain = spyOn(legacy, 'migrateLegacyNodes')
  try {
    expect(normalizeScene(source).scene).toEqual(source)
    expect(legacyChain).toHaveBeenCalledTimes(1)
  } finally {
    legacyChain.mockRestore()
  }
})

test('current loads validate and normalize plugins while skipping historical repair', () => {
  const { quarantine: _held, ...source } = normalizeScene(scene()).scene
  const history = spyOn(legacy, 'migrateLegacyNodes')
  let calls = 0
  try {
    const normalized = normalizeScene(source, {
      pluginNormalizers: [
        (nodes) => {
          calls++
          return nodes
        },
      ],
    })
    expect(calls).toBe(1)
    expect(normalized.scene.nodes).toEqual(source.nodes)
    expect(history).not.toHaveBeenCalled()
    const bad = {
      ...source,
      nodes: { ...source.nodes, level_load: { ...source.nodes.level_load, level: 'invalid' } },
    }
    expect(() => normalizeScene(bad, { strict: true })).toThrow('level_load')
  } finally {
    history.mockRestore()
  }
})

test('a building retains plugin children without admitting broken references or misplaced built-ins', () => {
  const building = BuildingNode.parse({ id: 'building_load' })
  const level = LevelNode.parse({ id: 'level_load', parentId: building.id })
  const child = { id: 'fixture_child', type: 'fixture:equipment', parentId: building.id }
  const source = {
    ...familyVersionFields(),
    rootNodeIds: [building.id],
    nodes: {
      [building.id]: { ...building, children: [child.id, level.id] },
      [level.id]: level,
      [child.id]: child,
    },
  }
  const loaded = normalizeScene(source, { strict: true }).scene
  expect(loaded.nodes).toEqual(source.nodes)
  expect(upgradeFamilies(loaded).nodes).toEqual(source.nodes)
  for (const invalid of [undefined, { ...child, parentId: null }, { ...child, type: 'wall' }]) {
    const nodes = { ...source.nodes, [child.id]: invalid }
    expect(() => upgradeFamilies({ ...source, nodes })).toThrow(building.id)
  }
  const mixed = { ...building, children: [child.id, 'missing_child', level.id] }
  expect(() =>
    upgradeFamilies({ ...source, nodes: { ...source.nodes, [building.id]: mixed } }),
  ).toThrow(
    expect.objectContaining({
      cause: expect.objectContaining({
        issues: [expect.objectContaining({ path: ['children', 1] })],
      }),
    }),
  )
})

test('fallback can stop inside a single large level before any publication', async () => {
  const source = scene(5000)
  const controller = new AbortController()
  const document = new SceneDocument()
  const hydrate = spyOn(document, 'loadChunked')
  let pauses = 0
  let publications = 0
  await expect(
    loadSceneProgressively(document, source, {
      signal: controller.signal,
      createWorker: () => {
        throw new Error('worker unavailable')
      },
      yieldTask: async () => {
        if (++pauses === 3) controller.abort(new Error('stop during ingress'))
      },
      onStage: () => {
        publications++
      },
    }),
  ).rejects.toThrow('stop during ingress')
  expect(hydrate).not.toHaveBeenCalled()
  hydrate.mockRestore()
  expect(pauses).toBe(3)
  expect(publications).toBe(0)
  expect(document.nodeCount).toBe(0)
})

test('healing and reachability pause inside a large child order', () => {
  const source = scene(1000)
  const level = source.nodes.level_load as LevelNode
  let reads = 0
  level.children = new Proxy(level.children, {
    get(target, key, receiver) {
      if (typeof key === 'string' && /^\d+$/.test(key)) reads++
      return Reflect.get(target, key, receiver)
    },
  })
  for (const steps of [
    healSceneNodesSteps(source.nodes),
    legacy.reachableNodeSteps(source.nodes, source.rootNodeIds),
  ]) {
    let maximum = 0,
      total = 0
    for (;;) {
      reads = 0
      const step = steps.next()
      maximum = Math.max(maximum, reads)
      total += reads
      if (step.done) break
    }
    expect(total).toBeGreaterThanOrEqual(1000)
    expect(maximum).toBeLessThan(16)
  }
})

test('holding a bad current node never connects coincident plugin ports', () => {
  const restore = nodeRegistry._snapshot()
  try {
    nodeRegistry._register({
      kind: 'coupler',
      schemaVersion: 1,
      ports: () => [{ id: 'out', position: [0, 0, 0] }],
    } as never)
    const { familyVersions } = normalizeScene(scene()).scene
    const nodes = {
      level_bad: { id: 'level_bad', type: 'level', level: 'bad', parentId: null },
      a: { id: 'a', type: 'coupler', parentId: null },
      b: { id: 'b', type: 'coupler', parentId: null },
    }
    const result = normalizeScene(
      { familyVersions, nodes, rootNodeIds: Object.keys(nodes) },
      { strict: false },
    )
    expect(result.report.quarantined).toContain('level_bad')
    expect(result.scene.nodes.a).toMatchObject({ links: [] })
    expect(normalizeScene(result.scene, { strict: false }).scene.nodes.a).toMatchObject({
      links: [],
    })
  } finally {
    restore()
  }
})

test('the worker and fallback both repair versioned stored graphs before publication', async () => {
  const level = LevelNode.parse({ id: 'level_repair' })
  const sheet = { id: 'drawing-sheet_old', type: 'drawing-sheet', parentId: level.id }
  const source = {
    ...familyVersionFields(),
    nodes: { [level.id]: { ...level, children: [sheet.id] }, [sheet.id]: sheet },
    rootNodeIds: [level.id],
  }
  for (const worker of [true, false]) {
    const document = new SceneDocument()
    let publications = 0
    let replies = 0
    await loadSceneProgressively(document, source, {
      storedGraph: 'repair',
      createWorker: () => {
        if (!worker) throw new Error('worker unavailable')
        const port = new Worker(new URL('../document/load.worker.ts', import.meta.url))
        port.addEventListener('message', ({ data }) => {
          if (data.kind === 'publish') replies++
        })
        return port
      },
      onStage() {
        publications++
        expect(document.get(level.id)).toMatchObject({ children: [] })
        expect(document.get(sheet.id as never)).toBeUndefined()
      },
    })
    expect(publications).toBe(1)
    expect(replies).toBe(Number(worker))
  }
})

test('a stored scene whose nodes contain each other opens as a tree', () => {
  const site = { ...SiteNode.parse({ id: 'site_loop' }), children: ['building_loop'] }
  const building = {
    ...BuildingNode.parse({ id: 'building_loop', parentId: site.id }),
    children: ['level_loop'],
  }
  const level = {
    ...LevelNode.parse({ id: 'level_loop', parentId: building.id }),
    children: ['item_a'],
  }
  const asset = {
    id: 'chair',
    name: 'Chair',
    category: 'furniture',
    thumbnail: '',
    src: '/items/chair.glb',
    dimensions: [1, 1, 1],
  }
  const a = { ...ItemNode.parse({ id: 'item_a', parentId: level.id, asset }), children: ['item_b'] }
  const b = { ...ItemNode.parse({ id: 'item_b', parentId: a.id, asset }), children: [] }
  const tree = Object.fromEntries([site, building, level, a, b].map((node) => [node.id, node]))
  const loops = [
    { [a.id]: { ...a, parentId: b.id }, [b.id]: { ...b, children: [a.id] } },
    { [a.id]: { ...a, children: [a.id, b.id] } },
    { [b.id]: { ...b, children: [a.id] } },
    { [building.id]: { ...building, parentId: level.id } },
    { [site.id]: { ...site, parentId: site.id } },
  ]
  for (const loop of loops) {
    const source = {
      ...familyVersionFields(),
      nodes: { ...tree, ...loop },
      rootNodeIds: [site.id],
    }
    const stored = structuredClone(source)
    for (const storedGraph of ['repair', 'inspect', 'projection'] as const) {
      const { nodes, rootNodeIds } = normalizeScene(source, { storedGraph }).scene
      expect(rootNodeIds).toEqual([site.id])
      for (const id in tree)
        expect(nodes[id]).toMatchObject({
          parentId: tree[id]!.parentId,
          children: tree[id]!.children,
        })
    }
    expect(source).toEqual(stored)
  }
})

test('stored repair preserves an authored gap and an unspecified storey height', () => {
  const ground = LevelNode.parse({ id: 'level_ground', level: 0, height: 3 })
  const loft = LevelNode.parse({ id: 'level_loft', level: 99 })
  const source = {
    ...familyVersionFields(),
    nodes: { [ground.id]: ground, [loft.id]: loft },
    rootNodeIds: [ground.id, loft.id],
  }
  const recovered = normalizeScene(source, { storedGraph: 'repair' }).scene
  expect(recovered.nodes[loft.id]).toEqual(loft)
  const legacy = normalizeScene({ nodes: source.nodes, rootNodeIds: source.rootNodeIds }).scene
  expect(legacy.nodes[loft.id]).toMatchObject({ level: 1, height: expect.any(Number) })
})

test('inspecting a storey added after floor migration leaves its metadata alone', () => {
  const slab = SlabNode.parse({
    id: 'slab_manual',
    parentId: 'level_base',
    polygon: [
      [0, 0],
      [4, 0],
      [4, 4],
      [0, 4],
    ],
  })
  const base = LevelNode.parse({
    id: 'level_base',
    children: [slab.id],
    metadata: { floorOwnershipMigrated: true },
  })
  const upper = LevelNode.parse({ id: 'level_upper', level: 1 })
  const source = {
    ...familyVersionFields(),
    nodes: { [base.id]: base, [upper.id]: upper, [slab.id]: slab },
    rootNodeIds: [base.id, upper.id],
  }
  expect(normalizeScene(source, { storedGraph: 'inspect' }).scene.nodes).toEqual(source.nodes)
})
