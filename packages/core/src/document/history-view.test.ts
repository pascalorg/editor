import { expect, spyOn, test } from 'bun:test'
import { familyVersionFields } from '../ingress/family-versions'
import { validateElementGraphChanges } from '../registry/validate-relations'
import * as queries from '../runtime/node-queries'
import { nodeQueryOrder, queryNodes } from '../runtime/node-queries'
import { changedNodeKeys } from '../runtime/record-edits'
import { WallNode } from '../schema'
import { ElementNode, ElementTypeNode } from '../schema/nodes/element'
import type { AnyNode, AnyNodeId } from '../schema/types'
import type { SceneSnapshot } from '../store/history-control'
import { wallAdjacencyCandidates } from '../systems/wall/wall-adjacency-index'
import { HistoryView, materializeNodes } from './history-view'

const node = (id: string, parentId: string | null = null) =>
  ({ id, parentId, type: 'item', object: 'node' }) as AnyNode
const snapshot = (nodes: Record<string, AnyNode>): SceneSnapshot => ({
  ...familyVersionFields(),
  nodes,
  rootNodeIds: [],
  collections: {},
  materials: {},
  installedPlugins: [],
})

test('history diffs resolve tombstones against the base in both directions', () => {
  const a = node('item_a'),
    b = node('item_b')
  const base = HistoryView.fromSnapshot(snapshot({ [a.id]: a, [b.id]: b }))
  const deleted = base.set(`nodes:${a.id}`, undefined).view().nodes
  const edited = base.set(`nodes:${b.id}`, { ...b, name: 'B' }).view().nodes
  expect(new Set(changedNodeKeys(deleted, edited))).toEqual(new Set([a.id, b.id]))
  expect(new Set(changedNodeKeys(edited, deleted))).toEqual(new Set([a.id, b.id]))
  const transient = base.set('nodes:item_new', node('item_new')).set('nodes:item_new', undefined)
  expect([...changedNodeKeys(base.view().nodes, transient.view().nodes)]).toEqual([])
  expect([...changedNodeKeys(transient.view().nodes, base.view().nodes)]).toEqual([])
})

test('history order excludes deleted nodes and appends recreated ids; inherited keys stay absent', () => {
  const a = node('item_a'),
    b = node('item_b')
  const nodes = Object.assign(Object.create({ item_inherited: node('item_inherited') }), {
    [a.id]: a,
    [b.id]: b,
  })
  const base = HistoryView.fromSnapshot(snapshot(nodes))
  const deleted = base.set(`nodes:${a.id}`, undefined)
  expect(nodeQueryOrder(deleted.view().nodes, a.id)).toBeUndefined()
  const recreated = deleted.set(`nodes:${a.id}`, a).view().nodes
  expect(queryNodes(recreated, { parentId: null }).map((n) => n.id)).toEqual([b.id, a.id])
  for (const key of ['toString', 'constructor', '__proto__', 'item_inherited']) {
    expect(base.view().nodes[key as AnyNodeId]).toBeUndefined()
    expect(key in base.view().nodes).toBe(false)
  }
  expect(Object.keys(base.view().nodes)).toEqual([a.id, b.id])
})

test('a broad selection can read the flat rows without a tree lookup per match', () => {
  const wall = WallNode.parse({ start: [0, 0], end: [3, 0] })
  let version = HistoryView.fromSnapshot(snapshot({ [wall.id]: wall }))
  const items = Array.from({ length: 100 }, (_, i) => node(`item_${i}`, i % 2 ? 'parent' : null))
  for (const item of items) version = version.set(`nodes:${item.id}`, item)
  const retained = version.view().nodes
  const plain = materializeNodes(retained)
  const reads = spyOn(version, 'get')
  try {
    expect(queryNodes(plain, { type: 'item' })).toEqual(items)
    expect(queryNodes(retained, { type: ['item', 'wall'] })).toEqual([wall, ...items])
    expect(queryNodes(plain, { type: 'item', parentId: 'parent' })).toEqual(
      items.filter((item) => item.parentId),
    )
    expect(reads.mock.calls.length).toBeLessThan(items.length)
  } finally {
    reads.mockRestore()
  }
  const changed = version.set('nodes:item_0', undefined).set('nodes:item_0', items[0])
  const next = materializeNodes(changed.view().nodes)
  expect(queryNodes(next, { type: 'item' })).toEqual([...items.slice(1), items[0]!])
  expect(queryNodes(retained, { type: 'item' })[0]).toBe(items[0]!)
})

test('retained parent, kind-parent and wall-cell queries build baseline indexes once', () => {
  const walls = Array.from({ length: 100 }, (_, i) =>
    WallNode.parse({
      id: `wall_${i}`,
      parentId: `level_${i}`,
      start: [i * 100, 0],
      end: [i * 100 + 2, 0],
    }),
  )
  let scans = 0,
    enumerations = 0
  const nodes = new Proxy(Object.fromEntries(walls.map((wall) => [wall.id, wall])), {
    ownKeys(target) {
      scans++
      return Reflect.ownKeys(target)
    },
  })
  const base = HistoryView.fromSnapshot(snapshot(nodes), () => enumerations++)
  const seededScans = scans
  const retained = base.view().nodes
  for (const wall of walls) {
    expect(queryNodes(retained, { parentId: wall.parentId })).toEqual([wall])
    expect(queryNodes(retained, { type: 'wall', parentId: wall.parentId })).toEqual([wall])
    expect(wallAdjacencyCandidates(retained, wall)).toEqual([wall])
    expect(queryNodes(retained, { parentId: `${wall.parentId}_missing` })).toEqual([])
  }
  const removed = base.set(`nodes:${walls[0]!.id}`, undefined).view().nodes
  expect(queryNodes(removed, { parentId: walls[0]!.parentId })).toEqual([])
  expect(queryNodes(removed, { type: 'wall', parentId: walls[0]!.parentId })).toEqual([])
  expect(wallAdjacencyCandidates(removed, walls[0]!)).toEqual([])
  expect(queryNodes(retained, { parentId: walls[0]!.parentId })).toEqual([walls[0]!])
  expect([...changedNodeKeys(retained, removed)]).toEqual([walls[0]!.id])
  expect(enumerations).toBe(0)
  expect(scans).toBe(seededScans)
})

test('deleting an in-use type checks retained dependents without listing all elements', () => {
  const type = ElementTypeNode.parse({
    id: 'element-type_used',
    bimClass: 'column',
    shapeSource: { kind: 'none' },
  })
  const element = ElementNode.parse({
    id: 'element_user',
    bimClass: 'building-element-proxy',
    typeId: type.id,
    containedIn: null,
  })
  const base = HistoryView.fromSnapshot(snapshot({ [type.id]: type, [element.id]: element }))
  const before = base.view().nodes
  const next = base.set(`nodes:${type.id}`, undefined).view().nodes
  const queriesSpy = spyOn(queries, 'queryNodes')
  try {
    expect(() => validateElementGraphChanges(before, next, [type.id])).toThrow(
      'Missing element type',
    )
    expect(queriesSpy).not.toHaveBeenCalled()
    const removed = base
      .set(`nodes:${element.id}`, undefined)
      .set(`nodes:${type.id}`, undefined)
      .view().nodes
    expect(() => validateElementGraphChanges(before, removed, [type.id, element.id])).not.toThrow()
  } finally {
    queriesSpy.mockRestore()
  }
})

test('a dictionary read after any edit, undo or load packet lists the scene in order', () => {
  const named = (id: string, name: string) => ({ ...node(id), name }) as AnyNode
  const nodes = Object.fromEntries(
    Array.from({ length: 40 }, (_, i) => [`item_${i}`, named(`item_${i}`, 'saved')]),
  )
  const base = HistoryView.fromSnapshot(snapshot(nodes))
  let seed = 7
  const pick = (limit: number) => {
    seed = (seed * 16807) % 2147483647
    return seed % limit
  }
  const versions = [{ view: base, expected: Object.entries(nodes) }]
  for (let step = 0; step < 300; step++) {
    // Every version stays readable: an undo starts from an earlier one.
    const from = versions[pick(4) ? versions.length - 1 : pick(versions.length)]!
    const id = `item_${pick(60)}`
    const at = from.expected.findIndex(([key]) => key === id)
    const removes = at >= 0 && pick(3) === 0
    // Half of the writes put back the saved object itself, as an undo does.
    const saved = pick(2) ? nodes[id] : undefined
    const value = removes ? undefined : (saved ?? named(id, `step ${step}`))
    const expected = [...from.expected]
    if (removes) expected.splice(at, 1)
    else if (at >= 0) expected[at] = [id, value!]
    else expected.push([id, value!])
    const view = from.view.set(`nodes:${id}`, value)
    versions.push({ view, expected })
    if (pick(2)) continue
    expect(Object.entries(materializeNodes(view.view().nodes))).toEqual(expected)
    expect(Object.keys(view.view().nodes)).toEqual(expected.map(([key]) => key))
  }
  const packet = base.set('nodes:item_early', node('item_early', 'packet'), -100)
  expect(Object.keys(materializeNodes(packet.view().nodes))[0]).toBe('item_early')
})

test('versions kept for undo do not keep the dictionaries made to read them', async () => {
  const nodes = Object.fromEntries(
    Array.from({ length: 50 }, (_, i) => [`item_${i}`, node(`item_${i}`)]),
  )
  let version = HistoryView.fromSnapshot(snapshot(nodes))
  const retained: SceneSnapshot[] = []
  const dictionaries: WeakRef<object>[] = []
  for (let step = 0; step < 30; step++) {
    version = version.set('nodes:item_3', { ...node('item_3'), name: `${step}` } as AnyNode)
    const view = version.view()
    retained.push(view)
    expect(Object.keys(view.nodes)).toHaveLength(50)
    // The same version is the same dictionary while somebody holds it.
    expect(materializeNodes(view.nodes)).toBe(materializeNodes(view.nodes))
    dictionaries.push(new WeakRef(materializeNodes(view.nodes)))
  }
  await new Promise((resolve) => setTimeout(resolve))
  Bun.gc(true)
  expect(dictionaries.filter((each) => each.deref()).length).toBeLessThan(10)
  expect(materializeNodes(retained[0]!.nodes).item_3).toMatchObject({ name: '0' })
})
