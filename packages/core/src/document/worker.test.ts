import { expect, test } from 'bun:test'
import { BuildingNode } from '../schema/nodes/building'
import { ElementNode } from '../schema/nodes/element'
import { LevelNode } from '../schema/nodes/level'
import { loadSceneProgressively } from './progressive-load'
import { SceneDocument } from './scene-document'
import { SceneSerializer } from './serializer'
import { DocumentWorkerPool, documentWorkerCount, StaleWorkerResultError } from './worker'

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
    onStage: () => {
      publications.push(document.query({}).map((node) => node.id))
      epochs.push(document.revision().epoch)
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
