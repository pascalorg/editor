import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNodeId,
  defineElementType,
  detachPart,
  type ElementNode,
  emitter,
  LevelNode,
  type NodeEvent,
  overridePlacement,
  placeElement,
  placeElementSet,
  registerNode,
  SceneDocument,
  sceneRegistry,
  setRepetition,
  updateElementType,
  useScene,
} from '@pascal-app/core'
import { type JsonValue, validateGeometryResult } from '@pascal-app/core/geometry'
import {
  buildIdResolver,
  decodeIdReadback,
  plainGeometryToObject3D,
  resolveHitSubId,
  useNodeEvents,
  useViewer,
  visibleShares,
} from '@pascal-app/viewer'
import { type BatchedMesh, Group, Raycaster, Scene, Vector3 } from 'three'
import {
  collectBatchCandidate,
  hideBatchedNode,
  revealBatchedNode,
} from '../shared/node-batch/candidates'
import { NodeBatchStore } from '../shared/node-batch/store'
import { elementRenderDefinition } from './definition.render'
import { buildPlainElementGeometry } from './plain-geometry'

function fixture(doc = new SceneDocument()) {
  const level = LevelNode.parse({ id: 'level_elements' })
  doc.transact({ origin: 'local', history: 'ignore' }, (tx) => tx.createNode(level))
  const { node: type } = defineElementType(doc, {
    id: 'element-type_box',
    bimClass: 'communications-appliance',
    shape: { kind: 'recipe', recipeId: 'pascal:box', version: 1 },
    params: { width: 1, depth: 1, height: 2 },
  })
  const { node } = placeElementSet(doc, {
    id: 'element_set',
    typeId: type.id,
    containedIn: level.id,
    generator: {
      kind: 'linear',
      axis: [1, 0, 0],
      count: 12,
      pitch: 2,
      align: 'start',
      namePattern: 'Box {n}',
    },
  })
  return { doc, node, type, level }
}
function build(doc: SceneDocument, id: AnyNodeId) {
  return buildPlainElementGeometry({
    node: doc.get(id) as ElementNode,
    deps: { nodes: doc.view().nodes as unknown as Record<string, JsonValue> },
    detail: 'high',
    depsVersion: String(doc.revision()),
  })
}
beforeEach(() => {
  const saved = useScene.getState()
  const viewer = useViewer.getState()
  useScene.setState({ nodes: {}, rootNodeIds: [] })
  cleanups.push(() => {
    useScene.setState(saved)
    useViewer.setState(viewer)
  })
})
const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

test('12 rows share buffers; row 7 overrides, suppression and composite detach preserve siblings', () => {
  const { doc, node, type } = fixture()
  const address = `${node.id}#pl_i_7`
  const first = build(doc, node.id)
  validateGeometryResult(first)
  expect(first.parts).toHaveLength(1)
  expect(first.parts[0]!.instanceKeys).toHaveLength(12)
  expect(first.parts[0]!.instanceKeys![7]).toBe(address)
  expect(first.parts[0]!.instanceMatrices![7 * 16 + 12]).toBe(14)
  const hash = first.parts[0]!.geometryMetadata!.geometryHash
  overridePlacement(
    doc,
    { nodeId: node.id, placementId: 'pl_i_7' },
    { paramOverrides: { height: 3 } },
  )
  const edited = build(doc, node.id)
  validateGeometryResult(edited)
  expect(edited.parts).toHaveLength(2)
  expect(
    edited.parts.find((p) => p.geometryMetadata!.geometryHash === hash)!.instanceKeys,
  ).toHaveLength(11)
  const row7 = edited.parts.find((p) => p.instanceKeys!.includes(address))!
  expect(row7.geometryMetadata!.geometryHash).not.toBe(hash)
  expect(row7.bounds[4]).toBe(3)
  detachPart(doc, { nodeId: node.id, placementId: 'pl_i_7' })
  expect(build(doc, node.id).parts.flatMap((p) => p.instanceKeys!)).not.toContain(address)
  doc.history.undo()
  const assembly = defineElementType(doc, {
    bimClass: 'assembly',
    shape: { kind: 'none' },
    parts: [
      {
        partId: 'box',
        typeId: type.id,
        bimClass: 'communications-appliance',
        namePattern: 'Box',
        localPosition: [1, 0, 0],
        localRotation: [0, 0, 0],
      },
    ],
  }).node
  doc.transact({ origin: 'local', history: 'record' }, (tx) =>
    tx.updateNode(node.id, { typeId: assembly.id }),
  )
  expect(build(doc, node.id).parts[0]!.instanceKeys![7]).toBe(`${address}/box`)
  detachPart(doc, { nodeId: node.id, placementId: 'pl_i_7', partId: 'box' })
  expect(build(doc, node.id).parts.flatMap((p) => p.instanceKeys!)).not.toContain(`${address}/box`)
  expect(build(doc, node.id).parts[0]!.instanceKeys).toHaveLength(11)
})

test('batched ID and source raycast paths preserve row 7 through hover, selection and rejoin', () => {
  const { doc, node, level } = fixture()
  registerNode(elementRenderDefinition)
  useScene.setState({ nodes: doc.view().nodes, rootNodeIds: [level.id] })
  const scene = new Scene(),
    root = new Group(),
    source = plainGeometryToObject3D(build(doc, node.id), node.id)
  scene.add(root)
  root.add(source)
  sceneRegistry.nodes.set(level.id, root)
  sceneRegistry.nodes.set(node.id, source)
  cleanups.push(() => {
    revealBatchedNode(node.id)
    sceneRegistry.nodes.delete(level.id)
    sceneRegistry.nodes.delete(node.id)
  })
  scene.updateMatrixWorld(true)
  const candidate = collectBatchCandidate(node.id)!
  expect(candidate.entries).toHaveLength(12)
  const store = new NodeBatchStore((id) => (id === level.id ? root : undefined))
  cleanups.push(() => store.disposeAll())
  expect(store.join([candidate], 3)).toHaveLength(12)
  expect(
    store.syncUnchangedNode(node.id, {
      ...candidate,
      entries: candidate.entries.map((entry, i) =>
        i === 7 ? { ...entry, subId: `${node.id}#different` } : entry,
      ),
    }),
  ).toBe('changed')
  hideBatchedNode(candidate)
  const batch = root.children.find((o) => (o as BatchedMesh).isBatchedMesh) as BatchedMesh
  const address = `${node.id}#pl_i_7`
  const resolver = buildIdResolver(scene)
  const batchIndex = resolver.resolve(batch, 7)
  expect(resolver.entries[batchIndex]!.subId).toBe(address)
  const buffer = decodeIdReadback(
    new Float32Array([batchIndex, 14, 1, 0]),
    1,
    1,
    false,
    resolver.entries,
  )
  expect(buffer.entries[buffer.ids[0]!]!.subId).toBe(address)
  expect(visibleShares(buffer)[0]!.subId).toBe(address)
  expect(resolveHitSubId({ object: batch, batchId: 7 })).toBe(address)
  // Batches are draw-only; source meshes remain raycastable while draw-hidden.
  const ray = new Raycaster(new Vector3(14, 1, 5), new Vector3(0, 0, -1))
  ray.layers.enableAll()
  const hit = ray.intersectObject(source, true)[0]!
  expect(resolveHitSubId(hit)).toBe(address)
  expect(resolver.entries[resolver.resolve(hit.object, hit.instanceId)]!.subId).toBe(address)
  const events = useNodeEvents(node, 'element')
  const select = (e: NodeEvent) => useViewer.getState().setSelection({ selectedIds: [e.node.id] })
  const hover = (e: NodeEvent) => useViewer.getState().setHoveredId(e.node.id)
  emitter.on('element:click', select)
  emitter.on('element:enter', hover)
  cleanups.push(() => {
    emitter.off('element:click', select)
    emitter.off('element:enter', hover)
  })
  useViewer.setState({ cameraDragging: false, inputDragging: false })
  const event = { ...hit, point: hit.point, button: 0, stopPropagation() {} } as Parameters<
    typeof events.onPointerEnter
  >[0]
  let ancestorSubId: string | undefined
  const ancestor = (e: NodeEvent) => {
    ancestorSubId = e.subId
  }
  emitter.on('level:enter', ancestor)
  useNodeEvents(level, 'level').onPointerEnter(event)
  emitter.off('level:enter', ancestor)
  expect(ancestorSubId).toBeUndefined()
  events.onPointerEnter(event)
  expect(useViewer.getState().hoveredSubId).toBe(address)
  events.onPointerUp(event)
  expect(useViewer.getState().selection.selectedIds).toEqual([node.id])
  expect(useViewer.getState().selectedSubId).toBe(address)
  useViewer.getState().setSelection({ selectedIds: [] })
  useViewer.getState().setHoveredId(null)
  expect(useViewer.getState().selectedSubId).toBeNull()
  expect(useViewer.getState().hoveredSubId).toBeNull()
  store.release(node.id)
  expect(resolveHitSubId({ object: batch, batchId: 7 })).toBeUndefined()
  expect(buildIdResolver(scene).resolve(batch, 7)).toBe(0)
  revealBatchedNode(node.id)
  store.flushReleases(Infinity)
  const fallbackHit = ray.intersectObject(source, true)[0]!
  expect(resolveHitSubId(fallbackHit)).toBe(address)
  const fallbackEvent = { ...event, ...fallbackHit } as typeof event
  events.onPointerEnter(fallbackEvent)
  events.onPointerUp(fallbackEvent)
  expect(useViewer.getState().hoveredSubId).toBe(address)
  expect(useViewer.getState().selectedSubId).toBe(address)
  expect(store.join([collectBatchCandidate(node.id)!], 3)).toHaveLength(12)
  const rejoined = root.children.find((o) => (o as BatchedMesh).isBatchedMesh) as BatchedMesh
  const index = rejoined.userData.subIds.indexOf(address)
  const after = buildIdResolver(scene)
  expect(after.entries[after.resolve(rejoined, index)]!.subId).toBe(address)
})

test('type changes invalidate every user, including users of composite types and undo', () => {
  const { doc, node, type, level } = useScene.transaction(() => fixture(useScene.document))
  const second = useScene.transaction(() =>
    placeElementSet(doc, {
      typeId: type.id,
      containedIn: level.id,
      generator: { kind: 'explicit' },
      rows: [{ placementId: 'other', pose: [0, 0, 0, 0, 0, 0] }],
    }),
  ).node
  const composite = useScene.transaction(() => {
    const assembly = defineElementType(doc, {
      bimClass: 'assembly',
      shape: { kind: 'none' },
      parts: [
        {
          partId: 'box',
          typeId: type.id,
          bimClass: 'communications-appliance',
          namePattern: 'Box',
          localPosition: [0, 0, 0],
          localRotation: [0, 0, 0],
        },
      ],
    }).node
    return placeElementSet(doc, {
      typeId: assembly.id,
      containedIn: level.id,
      generator: {
        kind: 'linear',
        axis: [1, 0, 0],
        count: 2,
        pitch: 2,
        align: 'start',
        namePattern: '{n}',
      },
    }).node
  })
  useScene.getState().dirtyNodes.clear()
  const oldHash = build(doc, node.id).geometryHash
  useScene.transaction(() => updateElementType(doc, type.id, { params: { height: 4 } }))
  expect(useScene.getState().dirtyNodes.has(node.id)).toBe(true)
  expect(useScene.getState().dirtyNodes.has(second.id)).toBe(true)
  expect(useScene.getState().dirtyNodes.has(composite.id)).toBe(true)
  expect(build(doc, composite.id).parts[0]!.bounds[4]).toBe(4)
  expect(useScene.getState().dirtyNodes.has(type.id)).toBe(false)
  expect(build(doc, node.id).geometryHash).not.toBe(oldHash)
  expect(build(doc, second.id).parts[0]!.bounds[4]).toBe(4)
  useScene.getState().dirtyNodes.clear()
  useScene.temporal.getState().undo()
  expect(useScene.getState().dirtyNodes.has(node.id)).toBe(true)
  expect(build(doc, node.id).geometryHash).toBe(oldHash)
})

test('scene changes retire suppressed, detached, shrunk and deleted physical targets in standalone viewer', () => {
  const { doc, node, level } = fixture()
  useScene.setState({ nodes: doc.view().nodes, rootNodeIds: [level.id] })
  const address = `${node.id}#pl_i_7`
  const select = (subId = address) => {
    useViewer.getState().setSelection({ selectedIds: [node.id], selectedSubId: subId })
    useViewer.getState().setHoveredId(node.id, subId)
  }
  select()
  useScene.transaction(() =>
    detachPart(useScene.document, { nodeId: node.id, placementId: 'pl_i_7' }),
  )
  expect(useViewer.getState().selectedSubId).toBeNull()
  expect(useViewer.getState().hoveredSubId).toBeNull()
  useScene.temporal.getState().undo()
  select()
  useScene.transaction(() =>
    useScene.document.transact({ origin: 'local', history: 'record' }, (tx) =>
      tx.updateNode(node.id, {
        placements: { ...node.placements!, rows: node.placements!.rows.slice(0, 7) },
      }),
    ),
  )
  expect(useViewer.getState().selectedSubId).toBeNull()
  useScene.temporal.getState().undo()
  select()
  useScene.transaction(() =>
    useScene.document.transact({ origin: 'local', history: 'record' }, (tx) =>
      tx.deleteNode(node.id),
    ),
  )
  expect(useViewer.getState().selectedSubId).toBeNull()
  expect(useViewer.getState().hoveredSubId).toBeNull()
  expect(useViewer.getState().hoveredId).toBeNull()
  expect(useViewer.getState().selection.selectedIds).toEqual([])
})

test('slot insertion order does not split identical appearance buckets', () => {
  const { doc, node } = fixture()
  overridePlacement(
    doc,
    { nodeId: node.id, placementId: 'pl_i_0' },
    { slotOverrides: { body: 'scene:blue', trim: 'scene:gray' } },
  )
  overridePlacement(
    doc,
    { nodeId: node.id, placementId: 'pl_i_1' },
    { slotOverrides: { trim: 'scene:gray', body: 'scene:blue' } },
  )
  expect(build(doc, node.id).parts).toHaveLength(2)
})

test('assembly edits invalidate hosted dependents but leave partOf children clean', () => {
  const { doc, level, node } = useScene.transaction(() => fixture(useScene.document))
  const child = useScene.transaction(() =>
    placeElement(doc, {
      containedIn: level.id,
      partOf: { assemblyId: node.id, partId: 'independent' },
      bimClass: 'communications-appliance',
      shape: { kind: 'recipe', recipeId: 'pascal:box', version: 1 },
    }),
  ).node
  useScene.getState().dirtyNodes.clear()
  useScene.transaction(() =>
    doc.transact({ origin: 'local', history: 'record' }, (tx) =>
      tx.updateNode(node.id, { position: [2, 0, 0] }),
    ),
  )
  expect(useScene.getState().dirtyNodes.has(node.id)).toBe(true)
  expect(useScene.getState().dirtyNodes.has(child.id)).toBe(false)
})

test('undo grow and composite detach clear surviving owners physical targets', () => {
  const { doc, node, type, level } = fixture()
  useScene.setState({ nodes: doc.view().nodes, rootNodeIds: [level.id] })
  const live = useScene.document
  const select = (address: string) => {
    useViewer.getState().setSelection({ selectedIds: [node.id], selectedSubId: address })
    useViewer.getState().setHoveredId(node.id, address)
  }
  useScene.transaction(() =>
    setRepetition(live, node.id, {
      kind: 'linear',
      axis: [1, 0, 0],
      count: 14,
      pitch: 2,
      align: 'start',
      namePattern: '{n}',
    }),
  )
  select(`${node.id}#pl_i_13`)
  useScene.temporal.getState().undo()
  expect(useViewer.getState().selectedSubId).toBeNull()
  expect(useViewer.getState().hoveredSubId).toBeNull()
  useScene.transaction(() => {
    const composite = defineElementType(live, {
      bimClass: 'assembly',
      shape: { kind: 'none' },
      parts: [
        {
          partId: 'box',
          typeId: type.id,
          bimClass: 'communications-appliance',
          namePattern: 'Box',
          localPosition: [0, 0, 0],
          localRotation: [0, 0, 0],
        },
      ],
    }).node
    live.transact({ origin: 'local', history: 'record' }, (tx) =>
      tx.updateNode(node.id, { typeId: composite.id }),
    )
  })
  select(`${node.id}#pl_i_7/box`)
  useScene.transaction(() =>
    detachPart(live, { nodeId: node.id, placementId: 'pl_i_7', partId: 'box' }),
  )
  expect(useViewer.getState().selectedSubId).toBeNull()
  expect(useViewer.getState().hoveredSubId).toBeNull()
})

test('placement build indexes rows once instead of scanning the table for each instance', () => {
  const { doc, node } = fixture()
  const rows = node.placements!.rows
  let reads = 0
  const observed = new Proxy(rows, {
    get(target, key, receiver) {
      if (typeof key === 'string' && /^\d+$/.test(key)) reads++
      return Reflect.get(target, key, receiver)
    },
  })
  buildPlainElementGeometry({
    node: { ...node, placements: { ...node.placements!, rows: observed } },
    deps: { nodes: doc.view().nodes as unknown as Record<string, JsonValue> },
    detail: 'high',
    depsVersion: 'test',
  })
  expect(reads).toBeLessThanOrEqual(rows.length * 3)
})
