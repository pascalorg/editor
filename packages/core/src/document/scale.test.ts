import { expect, spyOn, test } from 'bun:test'
import { familyVersionFields } from '../ingress/family-versions'
import type { ElementLike, ElementNodeId } from '../schema/nodes/element'
import type { AnyNode, AnyNodeId } from '../schema/types'
import { detachPart, overridePlacement, placeElementSet, setRepetition } from './element-ops'
import { SceneDocument } from './scene-document'
import { SceneSaveReplica, sameRevision, saveReplicaPatch } from './serialization'

const local = { origin: 'local', history: 'record' } as const
const generator = (count: number) => ({
  kind: 'linear' as const,
  count,
  axis: [1, 0, 0] as [number, number, number],
  pitch: 1,
  align: 'start' as const,
  namePattern: '{i}',
})
function repeated(count: number) {
  const doc = new SceneDocument()
  const { node } = placeElementSet(doc, { bimClass: 'column', generator: generator(count) })
  doc.history.clear()
  return { doc, id: node.id, placementId: node.placements!.rows[0]!.placementId }
}
const element = (doc: SceneDocument, id: ElementNodeId) => doc.get(id) as ElementLike

test('row patch bytes are independent of siblings; round-trip, history and retained rows are exact', () => {
  const bytes: number[] = []
  for (const count of [10, 10000]) {
    const { doc, id, placementId } = repeated(count)
    const before = doc.snapshot()
    const sibling = element(doc, id).placements!.rows[1]
    const { commit } = overridePlacement(doc, { nodeId: id, placementId }, { name: 'Changed' })
    bytes.push(JSON.stringify([commit!.patch, commit!.inverse]).length)
    expect(element(doc, id).placements!.rows[1]).toBe(sibling)
    expect(doc.history.entries().past).toHaveLength(1)
    const after = doc.snapshot()
    const replica = new SceneDocument(before)
    replica.apply(structuredClone(commit!.patch), replica.revision(), local)
    expect(replica.snapshot()).toEqual(after)
    expect(new SceneDocument(JSON.parse(JSON.stringify(after))).snapshot()).toEqual(after)
    doc.history.undo()
    expect(doc.snapshot()).toEqual(before)
    doc.history.redo()
    expect(doc.snapshot()).toEqual(after)
  }
  expect(bytes[1]).toBe(bytes[0])
  expect(bytes[0]).toBeLessThan(1000)
})

test('repetition truncation, restored overrides and detach replay row deltas exactly', () => {
  const { doc, id, placementId } = repeated(100)
  overridePlacement(doc, { nodeId: id, placementId }, { name: 'Custom' })
  const before = doc.snapshot()
  const commit = setRepetition(doc, id, generator(99)).commit!
  expect(JSON.stringify(commit.patch).length).toBeLessThan(1000)
  expect(element(doc, id).placements!.rows[0]).toBe(
    (before.nodes[id] as ElementLike).placements!.rows[0],
  )
  doc.history.undo()
  expect(doc.snapshot()).toEqual(before)
  const detached = detachPart(doc, { nodeId: id, placementId })
  expect(JSON.stringify(detached.commit!.patch).length).toBeLessThan(2000)
  doc.history.undo()
  expect(doc.snapshot()).toEqual(before)
})

test('row edits validate identity, retain siblings through multiple writes, and cancel a gesture', () => {
  const { doc, id, placementId } = repeated(3)
  const before = doc.snapshot()
  const row = element(doc, id).placements!.rows[0]!
  expect(() =>
    doc.transact(local, (tx) =>
      tx.updateNode(id, {
        'placements.rows.0': {
          ...row,
          placementId: element(doc, id).placements!.rows[1]!.placementId,
        },
      } as Partial<AnyNode>),
    ),
  ).toThrow('Duplicate')
  expect(doc.snapshot()).toBe(before)
  doc.transact(local, () => {
    overridePlacement(doc, { nodeId: id, placementId }, { name: 'A' })
    overridePlacement(
      doc,
      { nodeId: id, placementId: element(doc, id).placements!.rows[2]!.placementId },
      { name: 'B' },
    )
  })
  doc.history.undo()
  expect(doc.snapshot()).toEqual(before)
  doc.history.clear()
  const release = doc.history.beginGesture('row')
  overridePlacement(doc, { nodeId: id, placementId }, { name: 'A' })
  overridePlacement(doc, { nodeId: id, placementId }, { name: null })
  release()
  expect(doc.history.canUndo()).toBe(false)
})

test('chunked load keeps the old document until atomic publication and owns nested data', async () => {
  const { doc } = repeated(3)
  const before = doc.snapshot()
  const input = repeated(1000).doc.snapshot()
  const mutable = structuredClone(input)
  let yields = 0,
    commits = 0
  doc.subscribe(() => {
    commits++
    expect(doc.nodeCount).toBe(1)
  })
  await doc.loadChunked(mutable, {
    budgetMs: 0.1,
    yieldTask: async () => {
      yields++
      expect(doc.snapshot()).toBe(before)
    },
  })
  expect(yields).toBeGreaterThan(1)
  expect(commits).toBe(1)
  expect(doc.snapshot()).toEqual(input)
  const node = Object.values(mutable.nodes)[0] as ElementLike
  node.placements!.rows[0]!.name = 'Mutated caller'
  expect(doc.snapshot()).toEqual(input)
  expect(doc.history.canUndo()).toBe(false)
  expect(doc.diagnostics.nodeWrites).toBe(1)
})

test('failed, aborted and superseded staged loads preserve the current epoch', async () => {
  const { doc } = repeated(2)
  const before = doc.snapshot(),
    revision = doc.revision()
  await expect(doc.loadChunked({ ...before, collections: null } as never)).rejects.toThrow()
  const controller = new AbortController()
  await expect(
    doc.loadChunked(before, {
      budgetMs: 0.0001,
      signal: controller.signal,
      yieldTask: async () => controller.abort(),
    }),
  ).rejects.toThrow()
  expect(doc.snapshot()).toBe(before)
  expect(doc.revision()).toBe(revision)
  let edited = false
  await expect(
    doc.loadChunked(before, {
      budgetMs: 0.0001,
      yieldTask: async () => {
        if (edited) return
        edited = true
        doc.transact(local, (tx) => tx.updateNode(doc.roots()[0]!, { name: 'Concurrent edit' }))
      },
    }),
  ).rejects.toThrow('Revision conflict')
  expect(doc.get(doc.roots()[0]!)!.name).toBe('Concurrent edit')
})

test('lazy loaded history preserves kind, parent queries and deleted boundaries', () => {
  const { doc, id, placementId } = repeated(3)
  const loaded = new SceneDocument(doc.snapshot())
  const before = loaded.snapshot()
  expect(loaded.get(id)).toBe(before.nodes[id])
  overridePlacement(loaded, { nodeId: id, placementId }, { name: 'Changed' })
  const token = loaded.history.entries().past[0]!
  expect(loaded.history.materialize(token)).toEqual(before)
  loaded.transact(local, (tx) => tx.deleteNode(id))
  expect(Object.keys(loaded.snapshot().nodes)).toHaveLength(0)
  loaded.history.undo(2)
  expect(loaded.snapshot()).toEqual(before)
})

test('save replica consumes cloneable revisioned patches, rejects gaps, and checkpoints undo', () => {
  const { doc, id, placementId } = repeated(1000)
  const replica = new SceneSaveReplica()
  replica.receive({ kind: 'reset', revision: doc.revision(), snapshot: doc.snapshot() })
  let sentBytes = 0
  doc.subscribe((commit) => {
    const message = saveReplicaPatch(commit)
    sentBytes = JSON.stringify(message).length
    replica.receive(structuredClone(message))
  })
  const { commit } = overridePlacement(doc, { nodeId: id, placementId }, { name: 'Saved' })
  expect(sentBytes).toBeLessThan(1000)
  expect(JSON.parse(replica.checkpoint().json)).toEqual(JSON.parse(JSON.stringify(doc.snapshot())))
  expect(sameRevision(replica.checkpoint().revision, doc.revision())).toBe(true)
  expect(() => replica.receive(saveReplicaPatch(commit!))).toThrow('Revision conflict')
  doc.history.undo()
  expect(JSON.parse(replica.checkpoint().json)).toEqual(JSON.parse(JSON.stringify(doc.snapshot())))
  expect(doc.get('element_missing' as AnyNodeId)).toBeUndefined()
})

test('the save replica runs in a worker with cloneable snapshots and patches', async () => {
  const { doc, id, placementId } = repeated(3)
  const snapshot = doc.snapshot(),
    revision = doc.revision()
  const { commit } = overridePlacement(doc, { nodeId: id, placementId }, { name: 'Worker edit' })
  const url = URL.createObjectURL(
    new Blob(
      [
        `
    import { SceneSaveReplica } from ${JSON.stringify(new URL('./serialization.ts', import.meta.url).href)};
    const replica = new SceneSaveReplica();
    self.onmessage = ({ data }) => {
      for (const message of data) replica.receive(message);
      self.postMessage(replica.checkpoint());
    };
  `,
      ],
      { type: 'text/javascript' },
    ),
  )
  const worker = new Worker(url)
  try {
    const result = new Promise<{ json: string }>((resolve, reject) => {
      worker.onmessage = (event) => resolve(event.data)
      worker.onerror = reject
    })
    worker.postMessage([{ kind: 'reset', snapshot, revision }, saveReplicaPatch(commit!)])
    expect(JSON.parse((await result).json)).toEqual(JSON.parse(JSON.stringify(doc.snapshot())))
  } finally {
    worker.terminate()
    URL.revokeObjectURL(url)
  }
})

test('loaded history queries preserve order across edits and append recreated identities', () => {
  const nodes = ['item_a', 'item_b', 'item_c'].map(
    (id) =>
      ({
        id: id as AnyNodeId,
        type: 'item',
        object: 'node',
        parentId: null,
      }) as AnyNode,
  )
  const doc = new SceneDocument({
    ...familyVersionFields(),
    nodes: Object.fromEntries(nodes.map((node) => [node.id, node])),
    rootNodeIds: nodes.map((node) => node.id),
    collections: {},
    materials: {},
    installedPlugins: [],
  })
  const before = doc.retainedView()
  doc.transact(local, (tx) => tx.updateNode(nodes[0]!.id, { name: 'Edited' }))
  expect(Object.keys(doc.snapshot().nodes)).toEqual(nodes.map((node) => node.id))
  doc.transact(local, (tx) => tx.deleteNode(nodes[0]!.id))
  doc.transact(local, (tx) => tx.createNode(nodes[0]!))
  expect(Object.keys(doc.snapshot().nodes)).toEqual([nodes[1]!.id, nodes[2]!.id, nodes[0]!.id])
  expect(Object.keys(before.nodes)).toEqual(nodes.map((node) => node.id))
})

test('load reports only changed nodes and snapshots each listener set during notification', () => {
  const { doc, id } = repeated(2)
  const before = doc.snapshot()
  let nodeCalls = 0,
    kindCalls = 0,
    lateCalls = 0
  doc.subscribeNode(id, () => {
    nodeCalls++
    doc.subscribeNode(id, () => lateCalls++)
  })
  doc.subscribeKind('element', () => {
    kindCalls++
    doc.subscribeKind('element', () => lateCalls++)
  })
  const unchanged = doc.load(structuredClone(before))
  expect([...unchanged.changedIds]).toEqual([])
  expect(unchanged.patch.nodeCreates).toEqual([])
  expect(unchanged.patch.nodeDeletes).toEqual([])
  expect(unchanged.patch.nodeUpdates).toEqual([])
  expect(doc.get(id)).toBe(before.nodes[id])
  expect(nodeCalls + kindCalls).toBe(0)
  let commitCalls = 0
  doc.subscribe(() => {
    commitCalls++
    doc.subscribe(() => lateCalls++)
  })
  const changed = structuredClone(before)
  changed.nodes[id]!.name = 'Reloaded'
  const commit = doc.load(changed)
  expect([...commit.changedIds]).toEqual([id])
  expect(commit.patch.nodeCreates).toEqual([])
  expect(commit.patch.nodeDeletes).toEqual([])
  expect(commit.patch.nodeUpdates).toHaveLength(1)
  expect([commitCalls, nodeCalls, kindCalls, lateCalls]).toEqual([1, 1, 1, 0])
})

test('undo skips rows removed or shifted by a host edit without wedging history', () => {
  for (const mode of ['remove', 'shrink', 'shift'] as const) {
    const { doc, id } = repeated(3)
    const rows = element(doc, id).placements!.rows
    overridePlacement(doc, { nodeId: id, placementId: rows[1]!.placementId }, { name: 'Local' })
    doc.transact({ origin: 'host', history: 'ignore' }, (tx) => {
      if (mode === 'remove') tx.updateNode(id, {}, ['placements'])
      else
        tx.updateNode(id, {
          placements: {
            generator: { kind: 'explicit' },
            rows: mode === 'shrink' ? [rows[0]!] : [rows[1]!, rows[2]!],
          },
        } as Partial<AnyNode>)
    })
    const host = doc.snapshot()
    expect(() => doc.history.undo()).not.toThrow()
    expect(doc.snapshot()).toEqual(host)
    expect(doc.history.canUndo()).toBe(false)
    expect(() => doc.history.redo()).not.toThrow()
    expect(doc.snapshot()).toEqual(host)
  }
})

test('truncated overrides restore with their identity, clear retained state, and survive detach then repetition', () => {
  const { doc, id } = repeated(12)
  const last = element(doc, id).placements!.rows[11]!
  overridePlacement(doc, { nodeId: id, placementId: last.placementId }, { name: 'Retained' })
  const full = doc.snapshot()
  setRepetition(doc, id, generator(2))
  const shrunk = doc.snapshot()
  expect(element(doc, id).placements!.retainedOverrides?.[last.slotKey!]?.name).toBe('Retained')
  doc.history.undo()
  expect(doc.snapshot()).toEqual(full)
  doc.history.redo()
  expect(doc.snapshot()).toEqual(shrunk)
  setRepetition(doc, id, generator(12))
  expect(element(doc, id).placements!.rows[11]!.placementId).toBe(last.placementId)
  expect(element(doc, id).placements!.rows[11]!.name).toBe('Retained')
  expect(element(doc, id).placements!.retainedOverrides?.[last.slotKey!]).toBeUndefined()
  const restored = doc.snapshot()
  detachPart(doc, { nodeId: id, placementId: last.placementId })
  const detached = doc.snapshot()
  setRepetition(doc, id, generator(13))
  expect(element(doc, id).placements!.rows[11]!.suppressed).toBe(true)
  doc.history.undo()
  expect(doc.snapshot()).toEqual(detached)
  doc.history.undo()
  expect(doc.snapshot()).toEqual(restored)
})

test('overriding one generated placement computes only its requested slot', () => {
  const doc = new SceneDocument()
  const { node } = placeElementSet(doc, {
    bimClass: 'column',
    generator: {
      kind: 'ellipse',
      count: 1000,
      rx: 4,
      rz: 3,
      startAngle: 0,
      sweep: Math.PI * 2,
      faceOutward: true,
      namePattern: '{i}',
    },
  })
  const row = node.placements!.rows[500]!
  const cos = spyOn(Math, 'cos')
  try {
    overridePlacement(doc, { nodeId: node.id, placementId: row.placementId }, { name: null })
    expect(cos.mock.calls.length).toBeLessThan(20)
    expect(element(doc, node.id).placements!.rows[500]!.pose).toEqual(row.pose)
  } finally {
    cos.mockRestore()
  }
})
