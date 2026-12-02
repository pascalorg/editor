import { expect, test } from 'bun:test'
import type { AnyNode, AnyNodeId } from '../schema/types'
import { DocumentHistory } from './history'
import { SceneDocument } from './scene-document'
import type { DocumentCommit } from './types'

const id = (s: string) => s as AnyNodeId
const local = { origin: 'local', history: 'record' } as const
const ignored = { ...local, history: 'ignore' } as const
const node = (s: string, parentId: string | null = 'level_a', extra = {}) =>
  ({ id: id(s), type: 'item', object: 'node', parentId, ...extra }) as AnyNode
function fixture(size = 1) {
  const doc = new SceneDocument()
  doc.transact(ignored, (tx) =>
    tx.createNodes([
      { node: node('level_a', null, { type: 'level', children: [] }) },
      ...Array.from({ length: size }, (_, i) => ({
        node: node(`item_${i}`, 'level_a', { name: 'A' }),
      })),
    ]),
  )
  return doc
}
for (const paused of [false, true])
  test(`1: undo preserves unrecorded siblings (paused=${paused})`, () => {
    const doc = fixture()
    doc.transact(local, (tx) => tx.createNode(node('item_b')))
    if (paused) doc.history.pause()
    doc.transact(paused ? local : ignored, (tx) => tx.createNode(node('item_c')))
    if (paused) doc.history.resume()
    doc.history.undo()
    expect(doc.children(id('level_a'))).toEqual(['item_0', 'item_c'])
    doc.history.redo()
    expect(doc.children(id('level_a'))).toEqual(['item_0', 'item_b', 'item_c'])
  })
test('1: ignored deletion does not strand an edited history entry', () => {
  const doc = fixture()
  doc.transact(local, (tx) => tx.updateNode(id('item_0'), { name: 'B' }))
  doc.transact(ignored, (tx) => tx.deleteNode(id('item_0')))
  doc.history.undo()
  expect(doc.history.canUndo()).toBe(false)
  expect(doc.get(id('item_0'))).toBeUndefined()
})
for (const paused of [false, true])
  test(`2: unrecorded preview preserves redo (paused=${paused})`, () => {
    const doc = fixture()
    doc.transact(local, (tx) => tx.updateNode(id('item_0'), { name: 'B' }))
    doc.history.undo()
    if (paused) doc.history.pause()
    doc.transact(paused ? local : ignored, (tx) => tx.updateNode(id('item_0'), { name: 'preview' }))
    doc.transact(paused ? local : ignored, (tx) => tx.updateNode(id('item_0'), { name: 'A' }))
    if (paused) doc.history.resume()
    expect(doc.history.canRedo()).toBe(true)
    doc.history.redo()
    expect(doc.get(id('item_0'))?.name).toBe('B')
  })
test('3: structural patch size is independent of sibling count', () => {
  const sizes = [1000, 10000].map((size) => {
    const doc = fixture(size)
    const commit = doc.transact(local, (tx) => tx.createNode(node('item_new'))).commit!
    return JSON.stringify(commit.patch).length + JSON.stringify(commit.inverse).length
  })
  expect(sizes[1]!).toBeLessThan(sizes[0]! * 2)
})
test('4: source replacement and image path compose; removing absent images is a no-op', () => {
  const doc = fixture()
  doc.transact(local, (tx) =>
    tx.updateNode(id('item_0'), { source: { kind: 'script', artifact: 'v1' } } as never),
  )
  doc.transact(local, (tx) =>
    tx.updateNode(id('item_0'), {
      source: { kind: 'script', artifact: 'v2' },
      'source.images': ['image'],
    } as never),
  )
  expect((doc.get(id('item_0')) as any).source).toEqual({
    kind: 'script',
    artifact: 'v2',
    images: ['image'],
  })
  const fresh = fixture()
  expect(
    fresh.transact(local, (tx) => tx.updateNode(id('item_0'), {}, ['source.images'])).commit,
  ).toBeNull()
})
test('5: net-zero gesture has no undo step', () => {
  const doc = fixture(),
    end = doc.history.beginGesture('g')
  doc.transact(local, (tx) => tx.updateNode(id('item_0'), { name: 'B' }))
  doc.transact(local, (tx) => tx.updateNode(id('item_0'), { name: 'A' }))
  end()
  expect(doc.history.canUndo()).toBe(false)
})
test('5: failed replay preserves gesture grouping', () => {
  let fail = true
  const doc = fixture(),
    commits: DocumentCommit[] = []
  doc.subscribe((c) => commits.push(c))
  doc.transact(local, (tx) => tx.updateNode(id('item_0'), { name: 'B' }))
  doc.transact(local, (tx) => tx.updateNode(id('item_0'), { name: 'C' }))
  const history = new DocumentHistory(
    () => {
      if (fail) throw new Error('replay failed')
    },
    () => {},
  )
  const end = history.beginGesture('g')
  history.record(commits[0]!)
  expect(() => history.undo()).toThrow('replay failed')
  history.record(commits[1]!)
  end()
  fail = false
  history.undo()
  expect(history.canUndo()).toBe(false)
})
test('6: a caught settler failure stops later settlers', () => {
  const doc = fixture(),
    before = doc.snapshot()
  let observed = false
  doc.registerSettler((_c, tx) => {
    tx.updateNode(id('item_0'), { name: 'poisoned' })
    try {
      tx.updateNode(id('missing'), { name: 'fail' })
    } catch {}
  })
  doc.registerSettler(() => {
    observed = true
  })
  expect(() => doc.transact(local, (tx) => tx.updateNode(id('item_0'), { name: 'B' }))).toThrow()
  expect(observed).toBe(false)
  expect(doc.snapshot()).toBe(before)
})
test('7: omitted parent means root', () => {
  const doc = new SceneDocument()
  doc.transact(local, (tx) =>
    tx.createNode({ id: id('site_1'), type: 'site', object: 'node' } as AnyNode),
  )
  expect(doc.roots()).toEqual(['site_1'])
})
test('7: batch respects declared child order', () => {
  const doc = new SceneDocument()
  doc.transact(local, (tx) =>
    tx.createNodes([
      { node: node('level_a', null, { children: ['item_1', 'item_2'] }) },
      { node: node('item_2') },
      { node: node('item_1') },
    ]),
  )
  expect(doc.children(id('level_a'))).toEqual(['item_1', 'item_2'])
})
test('7: previews own typed arrays and cyclic data without throwing', () => {
  const doc = fixture(),
    buffer = new Float32Array([1, 2]),
    cycle: any = {}
  cycle.self = cycle
  doc.transient.publish('a', { overrides: { item_0: { buffer, cycle } } })
  buffer[0] = 9
  expect((doc.transient.read('a')!.overrides!.item_0!.buffer as Float32Array)[0]).toBe(1)
  const copied = doc.transient.read('a')!.overrides!.item_0!.cycle as any
  expect(copied.self).toBe(copied)
})

test('history tokens materialize exact boundaries lazily and survive ignored edits', () => {
  const doc = fixture(),
    original = doc.snapshot(),
    snapshots = doc.diagnostics.snapshots
  let events = 0
  doc.history.subscribe(() => events++)
  doc.transact(local, (tx) => tx.updateNode(id('item_0'), { name: 'B' }))
  const token = doc.history.entries().past[0]!
  doc.transact(ignored, (tx) => tx.createNode(node('item_remote')))
  expect(doc.history.entries().past[0]).toBe(token)
  expect(doc.diagnostics.snapshots).toBe(snapshots)
  expect(doc.history.materialize(token)).toEqual(original)
  expect(doc.history.materialize(token)).toBe(doc.history.materialize(token))
  expect(events).toBe(1)
  doc.history.undo()
  expect(doc.history.entries().future[0]).toBe(token)
  expect(doc.history.materialize(token).nodes.item_0?.name).toBe('B')
  expect(doc.history.materialize(token).nodes.item_remote).toBeUndefined()
  expect(events).toBe(2)
  doc.history.clear()
  expect(() => doc.history.materialize(token)).toThrow('expired')
})
test('history steps are atomic and commits declare edit/undo/redo/load', () => {
  const doc = fixture(),
    kinds: string[] = []
  doc.subscribe((c) => kinds.push(c.kind))
  for (const name of ['B', 'C', 'D'])
    doc.transact(local, (tx) => tx.updateNode(id('item_0'), { name }))
  doc.history.undo(2)
  expect(doc.get(id('item_0'))?.name).toBe('B')
  expect(doc.history.entries().past).toHaveLength(1)
  doc.history.redo(2)
  expect(doc.get(id('item_0'))?.name).toBe('D')
  doc.history.pause()
  doc.history.pause()
  expect(doc.history.isPaused()).toBe(true)
  doc.history.resetPauses()
  expect(doc.history.isPaused()).toBe(false)
  doc.history.pause()
  doc.load(doc.snapshot())
  expect(doc.history.isPaused()).toBe(false)
  expect(kinds).toEqual(['edit', 'edit', 'edit', 'undo', 'redo', 'load'])
})
test('overlapping gesture keys share a step and tokens expose group boundaries', () => {
  const doc = fixture(),
    endA = doc.history.beginGesture('a')
  doc.transact(local, (tx) => tx.updateNode(id('item_0'), { name: 'B' }))
  const token = doc.history.entries().past[0]!,
    endB = doc.history.beginGesture('b')
  endA()
  doc.transact(local, (tx) => tx.updateNode(id('item_0'), { name: 'C' }))
  endB()
  doc.history.undo()
  expect(doc.history.canUndo()).toBe(false)
  expect(doc.get(id('item_0'))?.name).toBe('A')
  expect(doc.history.materialize(token).nodes.item_0?.name).toBe('C')
})
test('settlers receive only previous-round deltas, once per round', () => {
  const doc = fixture(3),
    rounds: string[][] = [],
    second: string[][] = []
  doc.registerSettler((commit, tx) => {
    rounds.push([...commit.changedIds])
    if (commit.changedIds.has(id('item_0'))) tx.updateNode(id('item_1'), { name: 'derived' })
    if (commit.changedIds.has(id('item_1'))) tx.updateNode(id('item_2'), { name: 'settled' })
  })
  doc.registerSettler((commit) => {
    second.push([...commit.changedIds])
  })
  const commit = doc.transact(local, (tx) => tx.updateNode(id('item_0'), { name: 'B' })).commit!
  expect(rounds).toEqual([['item_0'], ['item_1'], ['item_2']])
  expect(second).toEqual(rounds)
  expect([...commit.changedIds]).toEqual(['item_0', 'item_1', 'item_2'])
})
test('transient entries merge by owner, reuse owned subtrees and clear only on successful load', () => {
  const doc = fixture(),
    before = doc.snapshot()
  let events = 0
  doc.transient.subscribe(() => events++)
  doc.transient.publish('a', { overrides: { item_0: { name: 'preview' } } })
  const overrides = doc.transient.read('a')!.overrides
  doc.transient.publish('a', { overrides, transforms: {} })
  expect(doc.transient.read('a')!.overrides).toBe(overrides)
  doc.transient.publish('b', {})
  expect([...doc.transient.entries()].map(([owner]) => owner)).toEqual(['a', 'b'])
  expect(() => doc.load({ ...before, collections: null } as never)).toThrow()
  expect([...doc.transient.entries()]).toHaveLength(2)
  doc.load(before)
  expect([...doc.transient.entries()]).toEqual([])
  expect(events).toBe(4)
  doc.transient.clearAll()
  expect(events).toBe(4)
})
test('root deltas preserve ignored roots through undo and redo', () => {
  const doc = fixture()
  doc.transact(local, (tx) => tx.createNode(node('item_root', null)))
  doc.transact(ignored, (tx) => tx.createNode(node('item_remote', null)))
  doc.history.undo()
  expect(doc.roots()).toEqual(['level_a', 'item_remote'])
  doc.history.redo()
  expect(doc.roots()).toEqual(['level_a', 'item_root', 'item_remote'])
})
test('middle insert/delete/reparent and saved parent views preserve exact order', () => {
  const doc = fixture(20),
    before = doc.snapshot(),
    oldParent = doc.get(id('level_a'))!
  doc.transact(local, (tx) => tx.createNode(node('item_middle'), id('level_a'), 10))
  expect(doc.children(id('level_a'))[10]).toBe('item_middle')
  expect((oldParent as any).children).toHaveLength(20)
  doc.history.undo()
  expect(doc.snapshot()).toEqual(before)
  doc.transact(local, (tx) => tx.reparentNode(id('item_10'), null))
  doc.history.undo()
  expect(doc.snapshot()).toEqual(before)
  doc.transact(local, (tx) => tx.deleteNode(id('item_10')))
  doc.history.undo()
  expect(doc.snapshot()).toEqual(before)
})
test('batch creates and their undo validate only touched nodes', () => {
  for (const siblings of [1000, 10000]) {
    const doc = fixture(siblings),
      before = doc.diagnostics.validations
    doc.transact(local, (tx) =>
      tx.createNodes(Array.from({ length: 2000 }, (_, i) => ({ node: node(`item_batch${i}`) }))),
    )
    expect(doc.diagnostics.validations - before).toBeLessThanOrEqual(2001)
    doc.history.undo()
    expect(doc.children(id('level_a'))).toHaveLength(siblings)
  }
})
test('undo preserves unrecorded children when the parent originally omitted children', () => {
  const doc = new SceneDocument()
  doc.transact(ignored, (tx) => tx.createNode(node('level_a', null)))
  doc.transact(local, (tx) => tx.createNode(node('item_b')))
  doc.transact(ignored, (tx) => tx.createNode(node('item_c')))
  doc.history.undo()
  expect((doc.get(id('level_a')) as any).children).toEqual(['item_c'])
  expect(new SceneDocument(doc.snapshot()).snapshot()).toEqual(doc.snapshot())
})
test('patch application owns caller data without freezing it', () => {
  const doc = fixture(),
    extra = { nested: { value: 'owned' } }
  doc.apply(
    {
      nodeCreates: [],
      nodeDeletes: [],
      nodeUpdates: [{ id: id('item_0'), data: { extra } as never, removeFields: [] }],
      materialChanges: [],
    },
    doc.revision(),
    local,
  )
  expect(Object.isFrozen(extra)).toBe(false)
  extra.nested.value = 'caller changed'
  expect((doc.get(id('item_0')) as any).extra.nested.value).toBe('owned')
})
test('arbitrary child/root permutations replay exactly and preserve immutable views', () => {
  const doc = fixture(12)
  doc.transact(ignored, (tx) =>
    tx.createNodes(Array.from({ length: 5 }, (_, i) => ({ node: node(`item_root${i}`, null) }))),
  )
  let seed = 17
  const shuffle = (values: readonly AnyNodeId[]) => {
    const result = [...values]
    for (let i = result.length - 1; i > 0; i--) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      const j = seed % (i + 1)
      const current = result[i]!
      result[i] = result[j]!
      result[j] = current
    }
    return result
  }
  for (let i = 0; i < 60; i++) {
    const before = doc.snapshot()
    const children = shuffle(doc.children(id('level_a'))),
      roots = shuffle(doc.roots())
    const commit = doc.transact(local, (tx) => {
      tx.reorderChildren(id('level_a'), children)
      tx.reorderRoots(roots)
    }).commit!
    expect(doc.children(id('level_a'))).toEqual(children)
    expect(doc.roots()).toEqual(roots)
    const after = doc.snapshot(),
      copy = new SceneDocument(before)
    copy.apply(commit.patch, copy.revision(), local)
    expect(copy.snapshot()).toEqual(after)
    doc.history.undo()
    expect(doc.snapshot()).toEqual(before)
    doc.history.redo()
    expect(doc.snapshot()).toEqual(after)
  }
})
