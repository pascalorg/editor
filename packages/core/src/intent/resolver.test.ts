import { describe, expect, spyOn, test } from 'bun:test'
import { DocumentIndexes } from '../document/indexes'
import { SceneDocument } from '../document/scene-document'
import { createDocumentWorkerHandler } from '../document/worker'
import { normalizeScene } from '../ingress/normalize-scene'
import { cloneNodesInto } from '../registry/subtree'
import { indexedNodeRecord, queryNodes } from '../runtime/node-queries'
import {
  BuildingNode,
  ElementNode,
  ElementTypeNode,
  LevelNode,
  RoofNode,
  SeparatorNode,
  StructuralGridNode,
} from '../schema'
import { Binding, PlanBinding } from '../schema/intent'
import { beginSceneHistoryDraft } from '../store/history-drafts'
import { createSceneEnvironment } from '../store/scene-environment'
import useScene, {
  applySceneOperationPatch,
  createSceneStore,
  type SceneState,
} from '../store/use-scene'
import { cloneLevelSubtree, cloneSceneGraph } from '../utils/clone-scene-graph'
import { authoredProjection, derivedParts, mergeAuthoredParts } from './derived'
import { intentIndexDiagnostics, intentReader, resolveAll, settleIntentGraph } from './graph'
import * as resolverKernel from './resolver'
import { BindingCycleError, resolveIntent, wouldCycle } from './resolver'

const local = { origin: 'local', history: 'record' } as const
function fixture(count = 1) {
  const doc = new SceneDocument()
  const building = BuildingNode.parse({ id: 'building_b' })
  const a = LevelNode.parse({ id: 'level_a', parentId: building.id, level: 0, height: 3 })
  const b = LevelNode.parse({ id: 'level_b', parentId: building.id, level: 1, height: 4 })
  const x = StructuralGridNode.parse({
    id: 'structural-grid_x',
    parentId: a.id,
    start: [0, 0],
    end: [10, 0],
  })
  const z = StructuralGridNode.parse({
    id: 'structural-grid_z',
    parentId: a.id,
    start: [0, 0],
    end: [0, 10],
  })
  const type = ElementTypeNode.parse({
    id: 'element-type_t',
    bimClass: 'building-element-proxy',
    shapeSource: { kind: 'none' },
    paramSchema: [{ id: 'h', kind: 'number', default: 2, axis: 'y', scope: 'type' }],
  })
  const followers = Array.from({ length: count }, (_, i) =>
    ElementNode.parse({
      id: `element_${i}`,
      bimClass: 'building-element-proxy',
      parentId: a.id,
      containedIn: a.id,
      typeId: type.id,
      position: [2, 1, 3],
      params: { h: 2 },
      top: { target: b.id, offset: 0, feature: 'elevation' },
    }),
  )
  doc.transact(local, (tx) =>
    tx.createNodes([building, a, b, x, z, type, ...followers].map((node) => ({ node }))),
  )
  doc.history.clear()
  return { doc, building, a, b, x, z, type, followers, node: followers[0]! }
}
const element = (doc: SceneDocument, id = 'element_0') => doc.get(id) as ElementNode
const one = (target: string, along = 2) =>
  PlanBinding.parse({ primary: { target, offset: 3 }, along })

describe('intent resolver', () => {
  test('indexed records expose every node to record readers and queries', () => {
    const { doc } = fixture()
    const roof = RoofNode.parse({})
    const separator = SeparatorNode.parse({ start: [0, 0], end: [4, 0] })
    const nodes = { ...doc.snapshot().nodes, [roof.id]: roof, [separator.id]: separator }
    const reader = intentReader(nodes)
    const record = indexedNodeRecord(reader.get, reader.byKind, reader.ids)
    expect(Object.values(record)).toEqual(Object.values(nodes))
    expect(Object.keys(record)).toEqual(Object.keys(nodes))
    expect(Object.entries(record)).toEqual(Object.entries(nodes))
    expect({ ...record }).toEqual(nodes)
    for (const [id, node] of Object.entries(nodes)) {
      expect(id in record).toBe(true)
      expect(Object.getOwnPropertyDescriptor(record, id)).toEqual({
        value: node,
        enumerable: true,
        configurable: true,
        writable: true,
      })
    }
    expect('missing' in record).toBe(false)
    expect(Object.getOwnPropertyDescriptor(record, 'missing')).toBeUndefined()
    expect(queryNodes(record, {})).toEqual(Object.values(nodes))
    expect(queryNodes(record, { parentId: null })).toEqual(
      Object.values(nodes).filter((node) => node.parentId === null),
    )
    expect(queryNodes(record, { type: 'roof' })).toEqual([roof])
    expect(queryNodes(record, { type: 'separator' })).toEqual([separator])
  })
  test('schemas permit unresolved values and enforce exactly one-axis along', () => {
    expect(Binding.parse({ target: 'level_a' })).toEqual({ target: 'level_a', offset: 0 })
    expect(PlanBinding.safeParse({ primary: { target: 'a' } }).success).toBe(false)
    expect(
      PlanBinding.safeParse({ primary: { target: 'a' }, secondary: { target: 'b' }, along: 0 })
        .success,
    ).toBe(false)
  })
  test('all commit origins and undo/redo resolve before publication', () => {
    const { doc, a, node } = fixture()
    const seen: number[] = []
    const settled: string[][] = []
    doc.registerSettler(
      (commit) => {
        settled.push([...commit.changedIds])
      },
      { replay: true },
    )
    doc.subscribe(() => seen.push(element(doc, node.id).top!.value!))
    expect(element(doc).params.h).toBe(2)
    for (const origin of ['local', 'host'] as const)
      doc.transact({ origin, history: origin === 'host' ? 'ignore' : 'record' }, (tx) =>
        tx.updateNode(a.id, { height: 5 }),
      )
    expect(element(doc).params.h).toBe(4)
    doc.history.undo()
    expect(element(doc).params.h).toBe(2)
    doc.history.redo()
    expect(element(doc).params.h).toBe(4)
    expect(seen).toEqual([5, 3, 5])
    expect(settled).toEqual([[a.id], [node.id], [a.id], [node.id], [a.id], [node.id]])
  })
  test('delete freezes with authored fields; one undo restores binding and target', () => {
    const { doc, b } = fixture()
    doc.transact(local, (tx) => tx.deleteNode(b.id))
    expect(element(doc).top).toBeUndefined()
    expect(element(doc).params.h).toBe(2)
    expect(JSON.stringify(doc.snapshot().nodes)).not.toContain(`"target":"${b.id}"`)
    doc.history.undo()
    expect(element(doc).top?.target).toBe(b.id)
    expect(element(doc).top?.value).toBe(3)
    doc.history.redo()
    expect(element(doc).top).toBeUndefined()
  })
  test('missing target and cycles refuse the entire transaction', () => {
    const { doc, node } = fixture()
    const before = doc.snapshot()
    expect(() =>
      doc.transact(local, (tx) => tx.updateNode(node.id, { top: { target: node.id, offset: 0 } })),
    ).toThrow(BindingCycleError)
    expect(doc.snapshot()).toEqual(before)
    expect(() =>
      doc.transact(local, (tx) =>
        tx.updateNode(node.id, { top: { target: 'level_missing', offset: 0 } }),
      ),
    ).toThrow('Invalid binding target')
    expect(doc.snapshot()).toEqual(before)
    const cycle = { ...node, top: { target: 'element_other', offset: 0 } }
    expect(wouldCycle((id) => (id === node.id ? cycle : undefined), 'element_other', node.id)).toBe(
      true,
    )
  })
  test('one-axis rotation is path independent, preserves Y, and undoes exactly', () => {
    const { doc, node, x } = fixture()
    doc.transact(local, (tx) => tx.updateNode(node.id, { planBinding: one(x.id) }))
    const position = element(doc).position
    doc.transact(local, (tx) => tx.updateNode(x.id, { end: [0, 10] }))
    expect(element(doc).position).toEqual([-3, 1, 2])
    doc.history.undo()
    expect(element(doc).position).toEqual(position)
    doc.transact(local, (tx) => tx.updateNode(node.id, { planBinding: one(x.id, 8) }))
    expect(element(doc).position).toEqual([8, 1, 3])
  })
  test('two axes solve signed offsets, promote a surviving axis and freeze parallel axes', () => {
    const { doc, node, x, z } = fixture()
    doc.transact(local, (tx) =>
      tx.updateNode(node.id, {
        planBinding: PlanBinding.parse({
          primary: { target: x.id, offset: 3 },
          secondary: { target: z.id, offset: -2 },
        }),
      }),
    )
    expect(element(doc).position).toEqual([2, 1, 3])
    doc.transact(local, (tx) => tx.updateNode(z.id, { end: [10, 0] }))
    expect(element(doc).planBinding?.secondary).toBeUndefined()
    expect(element(doc).position).toEqual([2, 1, 3])
    doc.history.undo()
    doc.transact(local, (tx) => tx.deleteNode(x.id))
    expect(element(doc).planBinding?.primary.target).toBe(z.id)
    expect(element(doc).position).toEqual([2, 1, 3])
    doc.transact(local, (tx) => tx.deleteNode(z.id))
    expect(element(doc).planBinding).toBeUndefined()
    expect(element(doc).position).toEqual([2, 1, 3])
  })
  test('new near-parallel pair is refused', () => {
    const { doc, node, x, z } = fixture()
    doc.transact(local, (tx) => tx.updateNode(z.id, { end: [10, 0.01] }))
    expect(() =>
      doc.transact(local, (tx) =>
        tx.updateNode(node.id, {
          planBinding: PlanBinding.parse({
            primary: { target: x.id },
            secondary: { target: z.id },
          }),
        }),
      ),
    ).toThrow('one degree')
  })
  test('own level frame changes re-resolve a base-bound element', () => {
    const { doc, node, a, b } = fixture()
    doc.transact(local, (tx) =>
      tx.updateNode(node.id, {
        base: { target: a.id, offset: 1 },
        top: { target: b.id, offset: 1, feature: 'elevation' },
      }),
    )
    expect(element(doc).position[1]).toBe(1)
    expect(element(doc).params.h).toBe(3)
    doc.transact(local, (tx) => tx.updateNode(b.id, { baseElevation: 2 }))
    expect(element(doc).params.h).toBe(5)
  })
  test('moving a level between buildings invalidates both level stacks', () => {
    const { doc, building, node } = fixture()
    const other = BuildingNode.parse({ id: 'building_other' })
    const middle = LevelNode.parse({
      id: 'level_middle',
      parentId: building.id,
      level: 0.5,
      height: 2,
    })
    const c = LevelNode.parse({ id: 'level_c', parentId: other.id, level: 0, height: 3 })
    const d = LevelNode.parse({ id: 'level_d', parentId: other.id, level: 1, height: 4 })
    const follower = ElementNode.parse({
      ...node,
      id: 'element_other',
      parentId: c.id,
      containedIn: c.id,
      top: { target: d.id, feature: 'elevation' },
    })
    doc.transact(local, (tx) =>
      tx.createNodes([other, middle, c, d, follower].map((node) => ({ node }))),
    )
    expect(element(doc).params.h).toBe(4)
    expect(element(doc, follower.id).params.h).toBe(2)
    doc.transact(local, (tx) => tx.updateNode(middle.id, { parentId: other.id }))
    expect(element(doc).params.h).toBe(2)
    expect(element(doc, follower.id).params.h).toBe(4)
    const authored = Object.fromEntries(
      Object.entries(doc.snapshot().nodes).map(([id, node]) => [
        id,
        authoredProjection(node, (id) => doc.get(id)),
      ]),
    )
    expect(resolveAll(authored)).toEqual(doc.snapshot().nodes)
  })
  test('local undo has no stale follower inverse after a concurrent bind', () => {
    const { doc, a, node } = fixture()
    doc.transact(local, (tx) => tx.updateNode(a.id, { height: 6 }))
    doc.transact({ origin: 'host', history: 'ignore' }, (tx) =>
      tx.updateNode(node.id, { top: { target: a.id, offset: 1 } }),
    )
    doc.history.undo()
    expect(element(doc).top?.value).toBe(4)
    expect(element(doc).params.h).toBe(3)
  })
  test('undo gives an element its whole top or leaves the one somebody else gave it', () => {
    const another = { origin: 'host', history: 'ignore' } as const
    const lost = fixture()
    const { doc, b, node } = lost
    doc.transact(local, (tx) => tx.updateNode(node.id, { top: undefined, params: { h: 5 } }))
    doc.transact(another, (tx) => tx.deleteNode(b.id))
    doc.history.undo()
    expect(element(doc).top).toBeUndefined()
    expect(element(doc).params.h).toBe(2)

    const other = fixture()
    const bind = { top: { target: other.a.id, offset: 0, feature: 'top' }, name: 'Post' } as const
    other.doc.transact(local, (tx) => tx.updateNode(node.id, bind))
    other.doc.transact(another, (tx) =>
      tx.updateNode(node.id, { top: undefined, params: { h: 8 } }),
    )
    other.doc.history.undo()
    expect(element(other.doc)).toMatchObject({ params: { h: 8 } })
    expect(element(other.doc).top).toBeUndefined()
    expect(element(other.doc).name).not.toBe('Post')
  })
  test('load overwrites drift even on current-version scenes', () => {
    const { doc } = fixture()
    const snapshot = structuredClone(doc.snapshot())
    Object.assign(snapshot.nodes.element_0!, {
      top: { target: 'level_b', feature: 'elevation', offset: 0, value: -999 },
      params: { h: 999 },
    })
    const normalized = normalizeScene(snapshot).scene
    expect(element(new SceneDocument(normalized)).params.h).toBe(2)
    expect(element(new SceneDocument(snapshot)).top?.value).toBe(3)
  })
  test('clean bound graphs retain identity when resolution produces no patches', () => {
    const { doc } = fixture()
    const nodes = doc.snapshot().nodes
    expect(resolveAll(nodes)).toBe(nodes)
  })
  test('copy remaps internal targets, keeps same-building targets and freezes across buildings', () => {
    const { doc, a, x, node } = fixture()
    doc.transact(local, (tx) => tx.updateNode(node.id, { planBinding: one(x.id) }))
    const source = doc.snapshot()
    const clone = cloneLevelSubtree(source.nodes, a.id)
    const copy = clone.clonedNodes.find(
      (entry) => entry.id === clone.idMap.get(node.id),
    ) as ElementNode
    expect(copy.planBinding?.primary.target).toBe(clone.idMap.get(x.id))
    expect(copy.top?.target).toBe('level_b')
    const other = BuildingNode.parse({ id: 'building_other' })
    doc.transact(local, (tx) => tx.createNode(other))
    const same = cloneNodesInto([element(doc)], { rootId: node.id, parentId: a.id }, (id) =>
      doc.get(id),
    ).nodes[0] as ElementNode
    expect(same.top?.target).toBe('level_b')
    const implicit = cloneNodesInto([element(doc)], { rootId: node.id }, (id) => doc.get(id))
      .nodes[0] as ElementNode
    expect(implicit.top?.target).toBe('level_b')
    const floating = { ...element(doc), parentId: null, containedIn: null }
    const looseAxis = { ...x, parentId: null }
    const loose = cloneNodesInto([floating], { rootId: node.id }, (id) =>
      id === x.id ? looseAxis : undefined,
    ).nodes[0] as ElementNode
    expect(loose.planBinding).toBeUndefined()
    const outside = cloneNodesInto([element(doc)], { rootId: node.id, parentId: other.id }, (id) =>
      doc.get(id),
    ).nodes[0] as ElementNode
    expect(outside.top).toBeUndefined()
    expect(outside.planBinding).toBeUndefined()
    expect(outside.params.h).toBe(2)
    const whole = cloneSceneGraph(source)
    expect(JSON.stringify(whole)).not.toContain('"target":"level_b"')
  })
  for (const twoAxes of [false, true])
    test(`positioned clones preserve ${twoAxes ? 'two-axis' : 'one-axis'} intent and vertical displacement`, () => {
      const { doc, node, a, x, z } = fixture()
      doc.transact(local, (tx) =>
        tx.updateNode(node.id, {
          base: { target: a.id, offset: 1 },
          planBinding: twoAxes
            ? { primary: { target: x.id, offset: 3 }, secondary: { target: z.id, offset: -2 } }
            : one(x.id),
        }),
      )
      const source = structuredClone(element(doc))
      const cloned = cloneNodesInto(
        [element(doc)],
        { rootId: node.id, parentId: a.id, position: [6, 1.5, 1] },
        (id) => doc.get(id),
      )
      doc.transact(local, (tx) => tx.createNodes(cloned.nodes.map((node) => ({ node }))))
      const copy = element(doc, cloned.rootId)
      expect(copy.position).toEqual([6, 1.5, 1])
      expect(copy.base?.offset).toBe(1.5)
      expect(copy.planBinding?.primary).toMatchObject({ target: x.id, offset: 1 })
      if (twoAxes) expect(copy.planBinding?.secondary).toMatchObject({ target: z.id, offset: -6 })
      else expect(copy.planBinding?.along).toBe(6)
      expect(element(doc)).toEqual(source)
      doc.transact(local, (tx) => tx.updateNode(x.id, { start: [0, 4], end: [10, 4] }))
      expect(element(doc, cloned.rootId).position).toEqual([6, 1.5, 5])

      const other = BuildingNode.parse({ id: 'building_positioned' })
      doc.transact(local, (tx) => tx.createNode(other))
      const frozen = cloneNodesInto(
        [element(doc)],
        { rootId: node.id, parentId: other.id, position: [8, 2, -1] },
        (id) => doc.get(id),
      )
      doc.transact(local, (tx) => tx.createNodes(frozen.nodes.map((node) => ({ node }))))
      expect(element(doc, frozen.rootId).position).toEqual([8, 2, -1])
      expect(element(doc, frozen.rootId).planBinding).toBeUndefined()
      expect(element(doc, frozen.rootId).base).toBeUndefined()
    })
  test('derived masks distinguish base + plan transitions and preserve authored projections', () => {
    const { doc, node, a, x } = fixture()
    doc.transact(local, (tx) =>
      tx.updateNode(node.id, { base: { target: a.id, offset: 2 }, planBinding: one(x.id) }),
    )
    const current = element(doc)
    expect(derivedParts(current, (id) => doc.get(id)).position).toEqual(['x', 'y', 'z'])
    const projected = authoredProjection(current, (id) => doc.get(id))
    expect(projected.position).toEqual([0, 0, 0])
    expect(projected.params).toEqual({})
    expect(JSON.stringify(projected)).not.toContain('"value"')
  })
  test('seeded incremental edits equal full recomputation', () => {
    const { doc, node, a, x } = fixture()
    doc.transact(local, (tx) => tx.updateNode(node.id, { planBinding: one(x.id) }))
    let seed = 12345
    for (let i = 0; i < 80; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      const n = (seed % 200) / 20
      doc.transact(local, (tx) =>
        i % 2 ? tx.updateNode(a.id, { height: 2 + n }) : tx.updateNode(x.id, { end: [10, n] }),
      )
      const authored = Object.fromEntries(
        Object.entries(doc.snapshot().nodes).map(([id, value]) => [
          id,
          authoredProjection(value, (id) => doc.get(id)),
        ]),
      )
      expect(resolveAll(authored)).toEqual(doc.snapshot().nodes)
    }
  })
  test('reverse index limits evaluation to changed nodes and followers in a 50k scene', () => {
    const { doc, a, node } = fixture(500)
    const nodes = new Map(Object.entries(doc.snapshot().nodes))
    for (let i = 0; i < 50_000; i++)
      nodes.set(`element_passive_${i}`, { ...node, id: `element_passive_${i}`, top: undefined })
    const indexes = new DocumentIndexes(nodes)
    for (const node of nodes.values()) indexes.node(undefined, node)
    const evaluated: string[] = []
    const reader = {
      get: (id: string) => nodes.get(id),
      byKind: (kind: string) => [...(indexes.kind.get(kind) ?? [])].map((id) => nodes.get(id)!),
      ids: () => nodes.keys(),
      followers: (key: string) => indexes.followers.get(key) ?? [],
      evaluated: (id: string) => evaluated.push(id),
    }
    resolveIntent(reader, ['element_passive_2'])
    expect(evaluated).toEqual(['element_passive_2'])
    evaluated.length = 0
    resolveIntent(reader, [a.id])
    expect(evaluated.length).toBe(501)
    const document = new SceneDocument({ ...doc.snapshot(), nodes: Object.fromEntries(nodes) })
    const kernel = resolverKernel.resolveIntentSteps
    const trace = spyOn(resolverKernel, 'resolveIntentSteps').mockImplementation(
      function* (reader, ids) {
        return yield* kernel({ ...reader, evaluated: (id) => evaluated.push(id) }, ids)
      },
    )
    try {
      evaluated.length = 0
      const enumerations = document.diagnostics.nodeEnumerations
      document.transact(local, (tx) => tx.updateNode('element_passive_2', { name: 'Edited' }))
      expect(evaluated).toEqual(['element_passive_2'])
      evaluated.length = 0
      const writes = document.diagnostics.nodeWrites
      document.transact(local, (tx) => tx.updateNode(a.id, { height: 5 }))
      expect(new Set(evaluated)).toEqual(
        new Set([a.id, ...Array.from({ length: 500 }, (_, i) => `element_${i}`)]),
      )
      expect(document.diagnostics.nodeWrites - writes).toBe(501)
      expect(document.diagnostics.nodeEnumerations).toBe(enumerations)
      evaluated.length = 0
      const settledWrites = document.diagnostics.nodeWrites
      const noOp = document.transact(local, (tx) => tx.updateNode(a.id, { height: 5 }))
      expect(noOp.commit).toBeNull()
      expect(evaluated).toEqual([])
      expect(document.diagnostics.nodeWrites).toBe(settledWrites)
    } finally {
      trace.mockRestore()
      document.dispose()
    }
  })
})

test('local and authored remote applies mark resolved followers dirty', () => {
  const { doc, a, node } = fixture()
  const environment = createSceneEnvironment('intent-dirty')
  const store = createSceneStore(environment)
  try {
    store.document.load(doc.snapshot())
    store.getState().dirtyNodes.clear()
    store.getState().updateNode(a.id, { height: 5 })
    expect(store.getState().dirtyNodes.has(node.id)).toBe(true)
    store.getState().dirtyNodes.clear()
    store.document.apply(
      {
        nodeCreates: [],
        nodeDeletes: [],
        materialChanges: [],
        nodeUpdates: [{ id: a.id, data: { height: 7 }, removeFields: [] }],
      },
      store.document.revision(),
      { origin: 'host', history: 'ignore' },
    )
    expect(store.getState().dirtyNodes.has(node.id)).toBe(true)
    expect((store.getState().nodes[node.id] as ElementNode).params.h).toBe(6)
  } finally {
    environment.dispose()
  }
})

test('worker replicas consume resolved patches without running the resolver', () => {
  const { doc, a, node } = fixture()
  const snapshot = doc.snapshot(),
    base = doc.revision()
  const commit = doc.transact(local, (tx) => tx.updateNode(a.id, { height: 5 })).commit!
  const results: unknown[] = []
  const resolve = spyOn(resolverKernel, 'resolveIntent')
  const steps = spyOn(resolverKernel, 'resolveIntentSteps')
  try {
    const handler = createDocumentWorkerHandler(
      (document, id: string) => document.get(id),
      (result) => results.push(result),
    )
    const { nodes, ...header } = snapshot
    handler({ kind: 'begin', snapshot: header, generation: 1 })
    handler({ kind: 'nodes', nodes: Object.values(nodes) })
    handler({ kind: 'ready', revision: base })
    handler({ kind: 'patch', base, revision: commit.revision, patch: commit.patch })
    handler({ kind: 'job', id: 1, revision: commit.revision, input: node.id })
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({ output: doc.get(node.id) })
    expect(resolve).not.toHaveBeenCalled()
    expect(steps).not.toHaveBeenCalled()
  } finally {
    resolve.mockRestore()
    steps.mockRestore()
  }
})

for (const draft of [false, true])
  test(`mixed history masks survive a peer unbind (draft=${draft})`, () => {
    const { doc, node, x } = fixture()
    doc.transact(local, (tx) =>
      tx.updateNode(node.id, { planBinding: one(x.id), params: { h: 2, width: 1 } }),
    )
    const environment = createSceneEnvironment('masked-history')
    const store = createSceneStore(environment)
    try {
      store.document.load(doc.snapshot())
      if (draft)
        store.getState().createNode(
          ElementNode.parse({
            ...node,
            id: 'element_draft',
            top: undefined,
            metadata: { isNew: true },
          }),
          node.parentId!,
        )
      store.temporal.getState().clear()
      store.getState().updateNode(node.id, { position: [2, 1.5, 3], params: { h: 2, width: 4 } })
      store.document.transact({ origin: 'host', history: 'ignore' }, (tx) =>
        tx.updateNode(node.id, { position: [20, 1.5, 30], params: { h: 9, width: 4 } }, [
          'planBinding',
          'top',
        ]),
      )
      store.temporal.getState().undo()
      const restored = store.getState().nodes[node.id] as ElementNode
      expect(restored.position).toEqual([20, 1, 30])
      expect(restored.params).toEqual({ h: 9, width: 1 })
      expect(restored.planBinding).toBeUndefined()
      expect(restored.top).toBeUndefined()
    } finally {
      environment.dispose()
    }
  })

test('binding settlement converges through document, facade, operation replay and history', () => {
  const { doc, node, a, b } = fixture()
  const check = (run: () => void, expected: number) => {
    run()
    expect(element(doc).params.h).toBe(expected)
  }
  check(() => {
    doc.transact(local, (tx) => {
      tx.updateNode(a.id, { height: 4 })
      tx.updateNode(a.id, { height: 5 })
    })
  }, 4)
  check(() => doc.history.undo(), 2)
  check(() => doc.history.redo(), 4)
  check(() => {
    doc.apply(
      {
        nodeCreates: [],
        nodeDeletes: [],
        nodeUpdates: [{ id: a.id, data: { height: 7 }, removeFields: [] }],
        materialChanges: [],
      },
      doc.revision(),
      { origin: 'host', history: 'ignore' },
    )
  }, 6)
  const environment = createSceneEnvironment('writer-settlement'),
    store = createSceneStore(environment)
  try {
    store.document.load(doc.snapshot())
    const settled: string[][] = []
    store.document.registerSettler((commit) => {
      settled.push([...commit.changedIds])
    })
    store.getState().updateNode(a.id, { height: 8 })
    expect(settled.flat()).toContain(node.id)
    expect((store.getState().nodes[node.id] as ElementNode).params.h).toBe(7)
    store.getState().deleteNode(b.id)
    expect((store.getState().nodes[node.id] as ElementNode).top).toBeUndefined()
    expect((store.getState().nodes[node.id] as ElementNode).params.h).toBe(7)
  } finally {
    environment.dispose()
  }
})

test('load refuses stored parallel axes instead of freezing stale cached positions', () => {
  const { doc, node, x, z } = fixture()
  doc.transact(local, (tx) =>
    tx.updateNode(node.id, {
      planBinding: PlanBinding.parse({ primary: { target: x.id }, secondary: { target: z.id } }),
    }),
  )
  const snapshot = structuredClone(doc.snapshot())
  ;(snapshot.nodes[z.id] as StructuralGridNode).end = [10, 0]
  ;(snapshot.nodes[node.id] as ElementNode).position = [999, 1, 999]
  expect(() => new SceneDocument(normalizeScene(snapshot).scene)).toThrow('one degree')
})

test('base binding must name its containment level', () => {
  const { doc, node, b } = fixture()
  expect(() =>
    doc.transact(local, (tx) => tx.updateNode(node.id, { base: { target: b.id, offset: 0 } })),
  ).toThrow('containedIn')
})

test('immutable authority boundaries retain their index across edits and rebases', () => {
  const { doc, a, node } = fixture(1000)
  const base = doc.snapshot().nodes
  const indexed = intentIndexDiagnostics.hydratedNodes
  for (let i = 0; i < 3; i++) {
    const changed = { ...base, [a.id]: { ...base[a.id], height: 5 + i } } as typeof base
    const result = settleIntentGraph(base, changed, [a.id])
    expect((result.nodes[node.id] as ElementNode).params.h).toBe(4 + i)
    const next = {
      ...result.nodes,
      [node.id]: { ...result.nodes[node.id], name: 'edited' },
    } as typeof base
    settleIntentGraph(result.nodes, next, [node.id])
  }
  expect(intentIndexDiagnostics.hydratedNodes).toBe(indexed)
  // A retained boundary still has its own memberships after a live document edit.
  doc.transact(local, (tx) => tx.updateNode(node.id, {}, ['top']))
  const changed = { ...base, [a.id]: { ...base[a.id], height: 8 } } as typeof base
  expect((settleIntentGraph(base, changed, [a.id]).nodes[node.id] as ElementNode).params.h).toBe(7)
})

test('load enters resolution only once after normalization', () => {
  const { doc } = fixture()
  const resolve = spyOn(resolverKernel, 'resolveIntentSteps')
  try {
    const normalized = normalizeScene(doc.snapshot()).scene
    new SceneDocument(normalized)
    expect(resolve).toHaveBeenCalledTimes(1)
  } finally {
    resolve.mockRestore()
  }
})

test('an unbound document performs no intent evaluation on ordinary edits', () => {
  const { doc, node } = fixture()
  doc.transact(local, (tx) => tx.updateNode(node.id, {}, ['top']))
  const count = doc.diagnostics.intentSettlements
  doc.transact(local, (tx) => tx.updateNode(node.id, { name: 'ordinary edit' }))
  expect(doc.diagnostics.intentSettlements).toBe(count)
})

for (const writer of ['single', 'batch', 'changes', 'compatibility'] as const)
  test(`store ${writer} writes resolve creations and freeze deletions`, () => {
    const { doc, a, b } = fixture()
    const environment = createSceneEnvironment(`intent-${writer}`)
    const store = createSceneStore(environment)
    try {
      store.document.load(doc.snapshot())
      const node = ElementNode.parse({
        ...doc.get('element_0'),
        id: 'element_writer',
        params: { h: 999 },
      })
      const state = store.getState()
      if (writer === 'single') state.createNode(node, a.id)
      else if (writer === 'batch') state.createNodes([{ node, parentId: a.id }])
      else if (writer === 'changes') state.applyNodeChanges({ create: [{ node, parentId: a.id }] })
      else
        store.setState({
          nodes: {
            ...state.nodes,
            [node.id]: node,
            [a.id]: {
              ...state.nodes[a.id],
              children: [...(state.nodes[a.id] as LevelNode).children, node.id],
            } as LevelNode,
          },
        })
      expect((store.getState().nodes[node.id] as ElementNode).params.h).toBe(2)
      if (writer === 'single') state.deleteNode(b.id)
      else if (writer === 'batch') state.deleteNodes([b.id])
      else if (writer === 'changes') state.applyNodeChanges({ delete: [b.id] })
      else {
        const nodes = { ...store.getState().nodes }
        delete nodes[b.id]
        const parent = nodes[b.parentId!] as BuildingNode
        nodes[parent.id] = { ...parent, children: parent.children.filter((id) => id !== b.id) }
        store.setState({ nodes })
      }
      expect((store.getState().nodes[node.id] as ElementNode).top).toBeUndefined()
      expect((store.getState().nodes[node.id] as ElementNode).params.h).toBe(2)
    } finally {
      environment.dispose()
    }
  })

test('carried bound drafts resolve from the restored targets on undo and redo', () => {
  const { doc, a, node, x } = fixture()
  const environment = createSceneEnvironment('carried-bound-draft')
  const store = createSceneStore(environment)
  try {
    environment.run(() => {
      store.document.load(doc.snapshot())
      store.transaction(() => {
        store.getState().updateNode(a.id, { height: 5 })
        store.getState().updateNode(x.id, { start: [0, 4], end: [10, 4] })
      })
      const draft = ElementNode.parse({ ...node, id: 'element_carried', planBinding: one(x.id) })
      const end = beginSceneHistoryDraft(draft.id, null, store.getState().nodes)
      try {
        store.getState().createNode(draft, a.id)
        const read = () => store.getState().nodes[draft.id] as ElementNode
        expect(read().params.h).toBe(4)
        expect(read().position).toEqual([2, 1, 7])
        store.temporal.getState().undo()
        expect(read().params.h).toBe(2)
        expect(read().position).toEqual([2, 1, 3])
        expect(read().top?.value).toBe(3)
        store.temporal.getState().redo()
        expect(read().params.h).toBe(4)
        expect(read().position).toEqual([2, 1, 7])
        expect(read().top?.value).toBe(5)
      } finally {
        end()
      }
    })
  } finally {
    environment.dispose()
  }
})

for (const direction of ['undo', 'redo'] as const)
  test(`carried bound drafts freeze when ${direction} deletes their target`, () => {
    const { doc, a, b, node } = fixture()
    const environment = createSceneEnvironment('carried-deleted-target')
    const store = createSceneStore(environment)
    try {
      environment.run(() => {
        store.document.load(doc.snapshot())
        store.getState().deleteNode(b.id)
        if (direction === 'undo') {
          store.temporal.getState().clear()
          store.getState().createNode(b, b.parentId!)
        } else store.temporal.getState().undo()
        const draft = ElementNode.parse({ ...node, id: 'element_carried' })
        const end = beginSceneHistoryDraft(draft.id, null, store.getState().nodes)
        try {
          store.getState().createNode(draft, a.id)
          const read = () => store.getState().nodes[draft.id] as ElementNode
          expect(read().top?.target).toBe(b.id)
          store.temporal.getState()[direction]()
          expect(store.getState().nodes[b.id]).toBeUndefined()
          expect(read().top).toBeUndefined()
          expect(read().params.h).toBe(2)
          store.temporal.getState()[direction === 'undo' ? 'redo' : 'undo']()
          expect(store.getState().nodes[b.id]).toBeDefined()
          expect(read().top).toBeUndefined()
          expect(read().params.h).toBe(2)
        } finally {
          end()
        }
      })
    } finally {
      environment.dispose()
    }
  })

test('authored two-axis merges preserve both axes without trusting cached values', () => {
  const { node, x, z } = fixture()
  const incoming = PlanBinding.parse({
    primary: { target: x.id, feature: 'axis', offset: 3, value: 999 },
    secondary: { target: z.id, feature: 'axis', offset: -2, value: -999 },
  })
  const current = { primary: { target: x.id, offset: 8, value: 8 }, along: 2 }
  expect(
    mergeAuthoredParts(
      'planBinding',
      current,
      incoming,
      derivedParts({ ...node, planBinding: incoming }).planBinding,
    ),
  ).toEqual({
    primary: { target: x.id, feature: 'axis', offset: 3, value: 3 },
    secondary: { target: z.id, feature: 'axis', offset: -2, value: -2 },
  })
})

for (const direction of ['undo', 'redo'] as const)
  for (const change of ['parallel axes', 'primary deletion'] as const)
    test(`carried two-axis drafts converge on ${direction} with ${change}`, () => {
      const { doc, a, node, x, z } = fixture()
      const environment = createSceneEnvironment('carried-two-axis-draft')
      const store = createSceneStore(environment)
      try {
        environment.run(() => {
          store.document.load(doc.snapshot())
          if (change === 'parallel axes') store.getState().updateNode(z.id, { end: [10, 0] })
          else store.getState().deleteNode(x.id)
          if (direction === 'undo') {
            store.temporal.getState().clear()
            if (change === 'parallel axes') store.getState().updateNode(z.id, { end: z.end })
            else store.getState().createNode(x, a.id)
          } else store.temporal.getState().undo()
          const draft = ElementNode.parse({
            ...node,
            id: 'element_carried',
            planBinding: {
              primary: { target: x.id, offset: 3 },
              secondary: { target: z.id, feature: 'axis', offset: -2 },
            },
          })
          const end = beginSceneHistoryDraft(draft.id, null, store.getState().nodes)
          try {
            store.getState().createNode(draft, a.id)
            const observed: ElementNode[] = []
            const stop = store.subscribe((state) =>
              observed.push(state.nodes[draft.id] as ElementNode),
            )
            try {
              expect(() => store.temporal.getState()[direction]()).not.toThrow()
              const settled = store.getState().nodes[draft.id] as ElementNode
              expect(settled.position).toEqual([2, 1, 3])
              expect(settled.planBinding).toEqual(
                change === 'parallel axes'
                  ? { primary: { target: x.id, offset: 3, value: 3 }, along: 2 }
                  : {
                      primary: { target: z.id, feature: 'axis', offset: -2, value: -2 },
                      along: 3,
                    },
              )
              expect(observed.length).toBeGreaterThan(0)
              if (change === 'primary deletion') expect(observed.at(-1)).toEqual(settled)
              expect(observed.at(-1)?.planBinding?.primary.value).toBe(
                change === 'parallel axes' ? 3 : -2,
              )
              expect(store.document.get(draft.id)).toEqual(settled)
            } finally {
              stop()
            }
          } finally {
            end()
          }
        })
      } finally {
        environment.dispose()
      }
    })

for (const trigger of ['follower', 'sibling target'] as const)
  test(`subscriber deletes a binding target in the same round as a ${trigger} edit`, () => {
    const { doc, a, b, node } = fixture()
    const environment = createSceneEnvironment('subscriber-deleted-target')
    const store = createSceneStore(environment)
    try {
      store.document.load(doc.snapshot())
      const observed: ElementNode[] = []
      store.subscribe((state) => {
        const follower = state.nodes[node.id] as ElementNode
        observed.push(follower)
        const triggered =
          trigger === 'follower'
            ? follower.name === 'Edited'
            : (state.nodes[a.id] as LevelNode).height === 5
        if (triggered && state.nodes[b.id]) state.deleteNode(b.id)
      })
      expect(() => {
        if (trigger === 'follower') store.getState().updateNode(node.id, { name: 'Edited' })
        else store.getState().updateNode(a.id, { height: 5 })
      }).not.toThrow()
      const settled = store.getState().nodes[node.id] as ElementNode
      expect(store.getState().nodes[b.id]).toBeUndefined()
      expect(settled.top).toBeUndefined()
      expect(settled.params.h).toBe(2)
      expect(settled.position).toEqual([2, 1, 3])
      expect(observed.at(-1)).toEqual(settled)
      expect(store.document.get(node.id)).toEqual(settled)
    } finally {
      environment.dispose()
    }
  })

test('cross-level copies bind their base to destination containment and keep other building targets', () => {
  const { doc, a, b, node, x } = fixture()
  doc.transact(local, (tx) =>
    tx.updateNode(node.id, {
      base: { target: a.id, offset: 1 },
      top: { target: b.id, feature: 'top', offset: 0 },
      planBinding: one(x.id),
    }),
  )
  const copy = cloneNodesInto([element(doc)], { rootId: node.id, parentId: b.id }, (id) =>
    doc.get(id),
  )
  doc.transact(local, (tx) => tx.createNodes(copy.nodes.map((node) => ({ node }))))
  const copied = element(doc, copy.rootId)
  expect(copied.base).toEqual({ target: b.id, offset: 1, value: 1 })
  expect(copied.containedIn).toBe(b.id)
  expect(copied.top?.target).toBe(b.id)
  expect(copied.planBinding?.primary.target).toBe(x.id)
  expect(copied.position).toEqual([2, 1, 3])
  expect(copied.params.h).toBe(3)
})

test('public store subscribers receive resolved followers and their changed ids across settlement rounds', () => {
  const { doc, a, b, node, followers } = fixture(3)
  const environment = createSceneEnvironment('settled-store-observers')
  const store = createSceneStore(environment)
  try {
    store.document.load(doc.snapshot())
    const observed: [SceneState, SceneState][] = []
    const changed: [SceneState, SceneState, ReadonlySet<string>][] = []
    store.subscribe((next, previous) => observed.push([next, previous]))
    store.subscribeChanges((next, previous, ids) => changed.push([next, previous, ids]))
    // A later writer changes the target again; subsequent rounds resolve and notify followers.
    store.document.registerSettler(
      (_commit, tx) => {
        const height = (tx.get(a.id) as LevelNode).height
        if (height === 5 || height === 8) tx.updateNode(a.id, { height: height + 1 })
      },
      { replay: true },
    )
    const read = (state: SceneState) => state.nodes[node.id] as ElementNode
    let previous = read(store.getState())
    const check = (run: () => void, height: number, bound = true) => {
      observed.length = changed.length = 0
      run()
      expect(observed.length).toBeGreaterThan(0)
      expect(changed.length).toBeGreaterThan(0)
      expect(read(observed[0]![1])).toEqual(previous)
      for (const next of [observed.at(-1)![0], changed.at(-1)![0]]) {
        expect(read(next)).toEqual(read(store.getState()))
        expect(read(next).params.h).toBe(height)
        expect(read(next).top).toEqual(
          bound ? { target: b.id, feature: 'elevation', offset: 0, value: height + 1 } : undefined,
        )
      }
      for (const follower of followers) {
        const notification = changed.findLast(
          ([next, _before, ids]) =>
            ids.has(follower.id) && (next.nodes[follower.id] as ElementNode).params.h === height,
        )
        expect(notification).toBeDefined()
        expect((notification![0].nodes[follower.id] as ElementNode).top).toEqual(
          read(store.getState()).top,
        )
      }
      previous = read(store.getState())
    }
    check(() => store.getState().updateNode(a.id, { height: 5 }), 5)
    expect(changed[0]![2].has(a.id)).toBe(true)
    check(() => store.temporal.getState().undo(), 2)
    check(() => store.temporal.getState().redo(), 5)
    check(() => {
      store.document.apply(
        {
          nodeCreates: [],
          nodeUpdates: [{ id: a.id, data: { height: 8 }, removeFields: [] }],
          nodeDeletes: [],
          materialChanges: [],
        },
        store.document.revision(),
        { origin: 'host', history: 'ignore' },
      )
    }, 8)
    check(() => store.getState().deleteNode(b.id), 8, false)
    expect(changed[0]![2].has(b.id)).toBe(true)
    observed.length = changed.length = 0
    expect(() =>
      store.transaction(() => {
        store.getState().updateNode(a.id, { height: 9 })
        throw new Error('Rejected edit')
      }),
    ).toThrow('Rejected edit')
    expect(read(store.getState())).toEqual(previous)
  } finally {
    environment.dispose()
  }
})

test('useScene operation replay notifies observers with resolved followers', () => {
  const { doc, a, node } = fixture()
  const original = useScene.document.snapshot()
  useScene.document.load(doc.snapshot())
  const observed: ElementNode[] = []
  const changed: { node: ElementNode; ids: ReadonlySet<string> }[] = []
  const stop = useScene.subscribe((state) => observed.push(state.nodes[node.id] as ElementNode))
  const stopChanges = useScene.subscribeChanges((state, _before, ids) =>
    changed.push({ node: state.nodes[node.id] as ElementNode, ids }),
  )
  try {
    expect(
      applySceneOperationPatch({
        nodeCreates: [],
        nodeDeletes: [],
        nodeUpdates: [{ id: a.id, data: { height: 8 }, removeFields: [] }],
        materialChanges: [],
      }),
    ).toBe(true)
    expect(observed.at(-1)?.params.h).toBe(7)
    expect(observed.at(-1)?.top?.value).toBe(8)
    expect(changed.at(-1)?.node).toEqual(observed.at(-1))
    expect(
      changed.some(({ node: follower, ids }) => ids.has(node.id) && follower.params.h === 7),
    ).toBe(true)
  } finally {
    stop()
    stopChanges()
    useScene.document.load(original)
  }
})

test('copies into a non-level container freeze only base when top shares its target', () => {
  const { doc, building, a, node } = fixture()
  doc.transact(local, (tx) =>
    tx.updateNode(node.id, {
      base: { target: a.id, offset: 1 },
      top: { target: a.id, feature: 'top', offset: 0 },
    }),
  )
  const source = element(doc)
  const copy = cloneNodesInto([source], { rootId: node.id, parentId: building.id }, (id) =>
    doc.get(id),
  )
  doc.transact(local, (tx) => tx.createNodes(copy.nodes.map((node) => ({ node }))))
  const copied = element(doc, copy.rootId)
  expect(copied.containedIn).toBe(building.id)
  expect(copied.base).toBeUndefined()
  expect(copied.position).toEqual(source.position)
  expect(copied.top).toEqual(source.top)
  doc.transact(local, (tx) => tx.updateNode(a.id, { height: 6 }))
  expect(element(doc, copy.rootId).position).toEqual(source.position)
  expect(element(doc, copy.rootId).params.h).toBe(5)
  expect(element(doc).base?.target).toBe(a.id)
})

for (const revert of ['transaction', 'settler'] as const)
  test(`net-zero ${revert} leaves facade and document followers synchronized`, () => {
    const { doc, a, node } = fixture()
    const environment = createSceneEnvironment('net-zero-binding')
    const store = createSceneStore(environment)
    try {
      store.document.load(doc.snapshot())
      const before = store.document.snapshot()
      const observed: ElementNode[] = []
      store.subscribe((state) => observed.push(state.nodes[node.id] as ElementNode))
      if (revert === 'settler')
        store.document.registerSettler((_commit, tx) => {
          if ((tx.get(a.id) as LevelNode).height === 5) tx.updateNode(a.id, { height: 3 })
        })
      store.transaction(() => {
        store.getState().updateNode(a.id, { height: 5 })
        if (revert === 'transaction') store.getState().updateNode(a.id, { height: 3 })
      })
      expect(store.document.snapshot()).toEqual(before)
      expect(observed.length).toBeGreaterThan(0)
      expect(observed.at(-1)).toEqual(before.nodes[node.id] as ElementNode)
      expect(store.getState().nodes[node.id]).toEqual(before.nodes[node.id])
      expect(store.getState().nodes).toEqual(store.document.snapshot().nodes)
      expect(store.temporal.getState().pastStates).toHaveLength(0)
    } finally {
      environment.dispose()
    }
  })

test('load replay writers resolve newly created bindings in the existing follow-up commit', () => {
  const { doc, a, node } = fixture()
  const snapshot = doc.snapshot()
  const follower = ElementNode.parse({ ...node, id: 'element_load', params: { h: 999 } })
  doc.registerSettler(
    (commit, tx) => {
      if (commit.kind === 'load' && !tx.get(follower.id)) tx.createNode(follower, a.id)
    },
    { replay: true },
  )
  const published: string[][] = []
  doc.subscribe((commit) => published.push([...commit.changedIds]))
  doc.load(snapshot)
  expect(element(doc, follower.id).params.h).toBe(2)
  expect(element(doc, follower.id).top?.value).toBe(3)
  expect(published.at(-1)).toContain(follower.id)
  expect(doc.history.canUndo()).toBe(false)
})
