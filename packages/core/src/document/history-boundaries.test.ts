import { expect, test } from 'bun:test'
import type { AnyNode, AnyNodeId } from '../schema/types'
import { DocumentHistory } from './history'
import { type DocumentCommit, type DocumentTx, SceneDocument } from './index'

const id = (s: string) => s as AnyNodeId
const local = { origin: 'local', history: 'record' } as const
const ignored = { ...local, history: 'ignore' } as const
const node = (s: string, parentId: string | null = 'level_a', extra = {}) =>
  ({ id: id(s), type: 'item', object: 'node', parentId, ...extra }) as AnyNode
const rename = (name: string) => (tx: DocumentTx) => tx.updateNode(id('item_0'), { name })
const create = (s: string, parentId?: string | null) => (tx: DocumentTx) =>
  tx.createNode(node(s, parentId))
const nameOf = (doc: SceneDocument) => doc.get(id('item_0'))?.name
const items = (count: number, prefix = 'item_') =>
  Array.from({ length: count }, (_, i) => ({ node: node(prefix + i, 'level_a', { name: 'A' }) }))
function fixture(size = 1) {
  const doc = new SceneDocument()
  const level = node('level_a', null, { type: 'level', children: [] })
  doc.transact(ignored, (tx) => tx.createNodes([{ node: level }, ...items(size)]))
  return doc
}
/** Runs `edit` either as an ignored commit or as a recorded commit under a history pause. */
const unrecorded = (doc: SceneDocument, paused: boolean, edit: (tx: DocumentTx) => void) => {
  if (paused) doc.history.pause()
  doc.transact(paused ? local : ignored, edit)
  if (paused) doc.history.resume()
}

test.each([false, true])('undo/redo keep unrecorded siblings and redo (paused=%p)', (paused) => {
  const doc = fixture()
  doc.transact(local, create('item_b'))
  unrecorded(doc, paused, create('item_c'))
  doc.history.undo()
  expect(doc.children(id('level_a'))).toEqual(['item_0', 'item_c'])
  doc.history.redo()
  expect(doc.children(id('level_a'))).toEqual(['item_0', 'item_b', 'item_c'])
  doc.transact(local, rename('B'))
  doc.history.undo()
  unrecorded(doc, paused, rename('preview'))
  unrecorded(doc, paused, rename('A'))
  expect(doc.history.canRedo()).toBe(true)
  doc.history.redo()
  expect(nameOf(doc)).toBe('B')
})
test('unrecorded edits do not strand history: deleted targets, roots and omitted children', () => {
  const doc = fixture()
  doc.transact(local, rename('B'))
  doc.transact(ignored, (tx) => tx.deleteNode(id('item_0')))
  doc.history.undo()
  expect(doc.history.canUndo()).toBe(false)
  expect(doc.get(id('item_0'))).toBeUndefined()
  doc.transact(local, create('item_root', null))
  doc.transact(ignored, create('item_remote', null))
  doc.history.undo()
  expect(doc.roots()).toEqual(['level_a', 'item_remote'])
  doc.history.redo()
  expect(doc.roots()).toEqual(['level_a', 'item_root', 'item_remote'])
  const bare = new SceneDocument()
  bare.transact(ignored, create('level_a', null))
  bare.transact(local, create('item_b'))
  bare.transact(ignored, create('item_c'))
  bare.history.undo()
  expect((bare.get(id('level_a')) as { children?: string[] }).children).toEqual(['item_c'])
  expect(new SceneDocument(bare.snapshot()).snapshot()).toEqual(bare.snapshot())
})
test('structural patch size and batch validation scale with touched nodes, not siblings', () => {
  const sizes = [1000, 10000].map((size) => {
    const doc = fixture(size)
    const commit = doc.transact(local, create('item_new')).commit!
    const before = doc.diagnostics.validations
    doc.transact(local, (tx) => tx.createNodes(items(2000, 'item_batch')))
    expect(doc.diagnostics.validations - before).toBeLessThanOrEqual(2001)
    doc.history.undo()
    expect(doc.children(id('level_a'))).toHaveLength(size + 1)
    return JSON.stringify(commit.patch).length + JSON.stringify(commit.inverse).length
  })
  expect(sizes[1]!).toBeLessThan(sizes[0]! * 2)
})
test('source replacement and image path compose; removing absent images is a no-op', () => {
  const doc = fixture()
  const source = (artifact: string) => ({ source: { kind: 'script', artifact } }) as never
  doc.transact(local, (tx) => tx.updateNode(id('item_0'), source('v1')))
  const v2 = { ...(source('v2') as object), 'source.images': ['image'] } as never
  doc.transact(local, (tx) => tx.updateNode(id('item_0'), v2))
  const updated = doc.get(id('item_0')) as AnyNode & { source: unknown }
  expect(updated.source).toEqual({ kind: 'script', artifact: 'v2', images: ['image'] })
  const removal = (tx: DocumentTx) => tx.updateNode(id('item_0'), {}, ['source.images'])
  expect(fixture().transact(local, removal).commit).toBeNull()
})

const buildImages = (artifact: string, thumbnail = 'thumbnail') => ({
  artifact,
  thumbnail,
  floorPlan: 'floor-plan',
})
const scriptSource = (artifact: string, images?: ReturnType<typeof buildImages>) => ({
  kind: 'script',
  artifact,
  ...(images ? { images } : {}),
})
const sourceOf = (doc: SceneDocument) =>
  (doc.get(id('item_0')) as AnyNode & { source: ReturnType<typeof scriptSource> })?.source
const setSource = (artifact: string) => (tx: DocumentTx) =>
  tx.updateNode(id('item_0'), { source: scriptSource(artifact) } as never)
const captureImages = (doc: SceneDocument, artifact: string, thumbnail?: string) =>
  doc.transact(ignored, (tx) =>
    tx.updateNode(id('item_0'), {
      'source.images': buildImages(artifact, thumbnail),
    } as never),
  )
function scriptedFixture(imageArtifact = 'A') {
  const doc = fixture()
  doc.transact(ignored, (tx) =>
    tx.updateNode(id('item_0'), {
      source: scriptSource('A'),
      'source.images': buildImages(imageArtifact),
    } as never),
  )
  return doc
}
function expectExactCommit(before: SceneDocument, commit: DocumentCommit, after: SceneDocument) {
  const original = before.snapshot()
  before.apply(commit.patch, before.revision(), ignored)
  expect(before.snapshot()).toEqual(after.snapshot())
  before.apply(commit.inverse, before.revision(), ignored)
  expect(before.snapshot()).toEqual(original)
}

test('redo restores images captured after a build edit without an annotation undo step', () => {
  const doc = scriptedFixture()
  expect(doc.history.canUndo()).toBe(false)
  doc.transact(local, setSource('E'))
  const token = doc.history.entries().past[0]!
  captureImages(doc, 'E')
  expect(doc.history.entries().past).toEqual([token])
  const commits: DocumentCommit[] = []
  doc.subscribe((commit) => commits.push(commit))
  for (let round = 0; round < 2; round++) {
    const beforeUndo = new SceneDocument(doc.snapshot())
    doc.history.undo()
    expect(sourceOf(doc)).toEqual(scriptSource('A', buildImages('A')))
    expect(doc.history.canUndo()).toBe(false)
    expectExactCommit(beforeUndo, commits.at(-1)!, doc)
    const beforeRedo = new SceneDocument(doc.snapshot())
    doc.history.redo()
    expect(sourceOf(doc)).toEqual(scriptSource('E', buildImages('E')))
    expect(doc.history.entries().past).toEqual([token])
    expectExactCommit(beforeRedo, commits.at(-1)!, doc)
  }
  expect(commits.map((commit) => commit.kind)).toEqual(['undo', 'redo', 'undo', 'redo'])
})

test.each(['A', 'another-build'])(
  'delete undo restores only matching build images (%s)',
  (artifact) => {
    const doc = scriptedFixture(artifact)
    doc.transact(local, (tx) => tx.deleteNode(id('item_0')))
    const commits: DocumentCommit[] = []
    doc.subscribe((commit) => commits.push(commit))
    const deleted = new SceneDocument(doc.snapshot())
    doc.history.undo()
    expect(sourceOf(doc)).toEqual(
      scriptSource('A', artifact === 'A' ? buildImages('A') : undefined),
    )
    expect(doc.history.canUndo()).toBe(false)
    expectExactCommit(deleted, commits[0]!, doc)
    doc.history.redo()
    expect(doc.get(id('item_0'))).toBeUndefined()
    expect(commits.map((commit) => commit.kind)).toEqual(['undo', 'redo'])
  },
)

test.each([false, true])(
  'build annotations survive atomic history steps and gestures (%p)',
  (gesture) => {
    const doc = scriptedFixture()
    const release = gesture ? doc.history.beginGesture('builds') : () => {}
    doc.transact(local, setSource('E'))
    doc.transact(local, setSource('F'))
    release()
    captureImages(doc, 'F')
    const commits: DocumentCommit[] = []
    doc.subscribe((commit) => commits.push(commit))
    doc.history.undo(gesture ? 1 : 2)
    expect(sourceOf(doc)).toEqual(scriptSource('A', buildImages('A')))
    expect(doc.history.canUndo()).toBe(false)
    doc.history.redo(gesture ? 1 : 2)
    expect(sourceOf(doc)).toEqual(scriptSource('F', buildImages('F')))
    expect(commits.map((commit) => commit.kind)).toEqual(['undo', 'redo'])
  },
)

test('images captured after creation and while undone survive repeated restoration', () => {
  const doc = fixture()
  doc.transact(ignored, (tx) => tx.deleteNode(id('item_0')))
  doc.transact(local, (tx) =>
    tx.createNode(node('item_0', 'level_a', { source: scriptSource('A') })),
  )
  captureImages(doc, 'A')
  doc.history.undo()
  doc.history.redo()
  expect(sourceOf(doc)).toEqual(scriptSource('A', buildImages('A')))
  doc.transact(local, setSource('E'))
  captureImages(doc, 'E')
  doc.history.undo()
  captureImages(doc, 'A', 'new-thumbnail')
  expect(doc.history.canRedo()).toBe(true)
  doc.history.redo()
  doc.history.undo()
  expect(sourceOf(doc)).toEqual(scriptSource('A', buildImages('A', 'new-thumbnail')))
  expect(doc.history.entries().past).toHaveLength(1)
})
test('gestures: net-zero has no step, overlapping keys share one, failed replay keeps grouping', () => {
  const doc = fixture()
  const end = doc.history.beginGesture('g')
  doc.transact(local, rename('B'))
  doc.transact(local, rename('A'))
  end()
  expect(doc.history.canUndo()).toBe(false)
  const endA = doc.history.beginGesture('a')
  doc.transact(local, rename('B'))
  const token = doc.history.entries().past[0]!
  const endB = doc.history.beginGesture('b')
  endA()
  doc.transact(local, rename('C'))
  endB()
  doc.history.undo()
  expect([doc.history.canUndo(), nameOf(doc)]).toEqual([false, 'A'])
  expect(doc.history.materialize(token).nodes.item_0?.name).toBe('C')
  const commits = ['B', 'C'].map((name) => doc.transact(local, rename(name)).commit!)
  const failures = ['replay failed']
  const history = new DocumentHistory(
    () => {
      if (failures.shift()) throw new Error('replay failed')
    },
    () => {},
  )
  const endG = history.beginGesture('g')
  history.record(commits[0]!)
  expect(() => history.undo()).toThrow('replay failed')
  history.record(commits[1]!)
  endG()
  history.undo()
  expect(history.canUndo()).toBe(false)
})
test('settlers see previous-round deltas once per round; a caught failure stops later ones', () => {
  const doc = fixture(3)
  const rounds: string[][] = []
  const second: string[][] = []
  doc.registerSettler((commit, tx) => {
    rounds.push([...commit.changedIds])
    if (commit.changedIds.has(id('item_0'))) tx.updateNode(id('item_1'), { name: 'derived' })
    if (commit.changedIds.has(id('item_1'))) tx.updateNode(id('item_2'), { name: 'settled' })
  })
  const stop = doc.registerSettler((commit) => void second.push([...commit.changedIds]))
  const commit = doc.transact(local, rename('B')).commit!
  expect(rounds).toEqual([['item_0'], ['item_1'], ['item_2']])
  expect(second).toEqual(rounds)
  expect([...commit.changedIds]).toEqual(['item_0', 'item_1', 'item_2'])
  stop()
  const poisoned = fixture()
  const before = poisoned.snapshot()
  const observed: unknown[] = []
  poisoned.registerSettler((_c, tx) => {
    tx.updateNode(id('item_0'), { name: 'poisoned' })
    expect(() => tx.updateNode(id('missing'), { name: 'fail' })).toThrow()
  })
  poisoned.registerSettler(() => void observed.push(true))
  expect(() => poisoned.transact(local, rename('B'))).toThrow()
  expect(observed).toEqual([])
  expect(poisoned.snapshot()).toBe(before)
})
test('omitted parents mean root and batches respect declared child order', () => {
  const doc = new SceneDocument()
  const level = node('level_a', null, { children: ['item_1', 'item_2'] })
  const site = { id: id('site_1'), type: 'site', object: 'node' } as AnyNode
  const nodes = [site, level, node('item_2'), node('item_1')]
  doc.transact(local, (tx) => tx.createNodes(nodes.map((n) => ({ node: n }))))
  expect(doc.roots()).toEqual(['site_1', 'level_a'])
  expect(doc.children(id('level_a'))).toEqual(['item_1', 'item_2'])
})
test('transient previews own their data, merge by owner and stay out of the document', () => {
  const doc = fixture()
  const before = doc.snapshot()
  const buffer = new Float32Array([1, 2])
  const cycle: { self?: unknown } = {}
  cycle.self = cycle
  let events = 0
  doc.transient.subscribe(() => events++)
  doc.transient.publish('a', { overrides: { item_0: { buffer, cycle } } })
  buffer[0] = 9
  const owned = doc.transient.read('a')!.overrides!.item_0!
  expect((owned.buffer as Float32Array)[0]).toBe(1)
  expect((owned.cycle as typeof cycle).self).toBe(owned.cycle)
  doc.transient.publish('a', { overrides: { item_0: { name: 'preview' } } })
  const overrides = doc.transient.read('a')!.overrides
  doc.transient.publish('a', { overrides, transforms: {} })
  expect(doc.transient.read('a')!.overrides).toBe(overrides)
  doc.transient.publish('b', { draftNodes: [node('item_draft')] })
  expect([...doc.transient.entries()].map(([owner]) => owner)).toEqual(['a', 'b'])
  expect(doc.get(id('item_draft'))).toBeUndefined()
  expect(doc.snapshot()).toBe(before)
  expect(doc.history.canUndo()).toBe(false)
  expect(() => doc.load({ ...before, collections: null } as never)).toThrow()
  expect([...doc.transient.entries()]).toHaveLength(2)
  doc.load(before)
  expect([...doc.transient.entries()]).toEqual([])
  expect(events).toBe(5)
  doc.transient.clearAll()
  expect(events).toBe(5)
  doc.dispose()
  expect(() => doc.transient.publish('a', {})).toThrow('disposed')
})
test('history tokens materialize exact boundaries lazily and survive ignored edits', () => {
  const doc = fixture()
  const original = doc.snapshot()
  const snapshots = doc.diagnostics.snapshots
  let events = 0
  doc.history.subscribe(() => events++)
  doc.transact(local, rename('B'))
  const token = doc.history.entries().past[0]!
  doc.transact(ignored, create('item_remote'))
  expect(doc.history.entries().past[0]).toBe(token)
  expect(doc.diagnostics.snapshots).toBe(snapshots)
  expect(doc.history.materialize(token)).toEqual(original)
  expect(doc.history.materialize(token)).toBe(doc.history.materialize(token))
  doc.history.undo()
  expect(doc.history.entries().future[0]).toBe(token)
  expect(doc.history.materialize(token).nodes.item_0?.name).toBe('B')
  expect(doc.history.materialize(token).nodes.item_remote).toBeUndefined()
  expect(events).toBe(2)
  doc.history.clear()
  expect(() => doc.history.materialize(token)).toThrow('expired')
})
test('history steps are atomic, pauses reset on load, and commits declare their kind', () => {
  const doc = fixture()
  const kinds: string[] = []
  doc.subscribe((c) => kinds.push(c.kind))
  for (const name of ['B', 'C', 'D']) doc.transact(local, rename(name))
  doc.history.undo(2)
  expect([nameOf(doc), doc.history.entries().past.length]).toEqual(['B', 1])
  doc.history.redo(2)
  expect(nameOf(doc)).toBe('D')
  doc.history.pause()
  doc.history.pause()
  doc.history.resetPauses()
  expect(doc.history.isPaused()).toBe(false)
  doc.history.pause()
  doc.load(doc.snapshot())
  expect(doc.history.isPaused()).toBe(false)
  expect(kinds).toEqual(['edit', 'edit', 'edit', 'undo', 'redo', 'load'])
})
test('patch application owns caller data without freezing it', () => {
  const doc = fixture()
  const extra = { nested: { value: 'owned' } }
  const nodeUpdates = [{ id: id('item_0'), data: { extra } as never, removeFields: [] }]
  const patch = { nodeCreates: [], nodeDeletes: [], nodeUpdates, materialChanges: [] }
  doc.apply(patch, doc.revision(), local)
  expect(Object.isFrozen(extra)).toBe(false)
  extra.nested.value = 'caller changed'
  expect((doc.get(id('item_0')) as AnyNode & { extra: typeof extra }).extra.nested.value).toBe(
    'owned',
  )
})
