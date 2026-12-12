import { afterEach, beforeEach, expect, test } from 'bun:test'
import type { ElementLike } from '@pascal-app/core'
import {
  type AnyNodeId,
  defineElementType,
  detachPart,
  emitter,
  LevelNode,
  type NodeEvent,
  overridePlacement,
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
  plainGeometryToObject3D,
  resolveHitSubId,
  useNodeEvents,
  useViewer,
} from '@pascal-app/viewer'
import { Group, type Mesh, Raycaster, Scene, Vector3 } from 'three'
import {
  collectBatchCandidate,
  hideBatchedNode,
  revealBatchedNode,
} from '../shared/node-batch/candidates'
import { NodeBatchStore } from '../shared/node-batch/store'
import { elementRenderDefinition } from './definition.render'
import { buildPlainElementGeometry } from './plain-geometry'

const linear = (count: number) =>
  ({
    kind: 'linear',
    axis: [1, 0, 0],
    count,
    pitch: 2,
    align: 'start',
    namePattern: '{n}',
  }) as const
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
    generator: linear(12),
  })
  return { doc, node, type, level }
}
/** An assembly type with one box part, so its rows address `#row/box`. */
function assembly(doc: SceneDocument, typeId: string, localPosition: [number, number, number]) {
  const part = { partId: 'box', typeId, bimClass: 'communications-appliance', namePattern: 'Box' }
  return defineElementType(doc, {
    bimClass: 'assembly',
    shape: { kind: 'none' },
    parts: [{ ...part, localPosition, localRotation: [0, 0, 0] }],
  }).node
}
const retype = (doc: SceneDocument, id: AnyNodeId, typeId: string) =>
  doc.transact({ origin: 'local', history: 'record' }, (tx) => tx.updateNode(id, { typeId }))
function build(doc: SceneDocument, id: AnyNodeId) {
  return buildPlainElementGeometry({
    node: doc.get(id) as ElementLike,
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
  retype(doc, node.id, assembly(doc, type.id, [1, 0, 0]).id)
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
  hideBatchedNode(candidate)
  const batch = root.children.find((o) => o.userData.nodeBatch) as Mesh
  const address = `${node.id}#pl_i_7`
  const resolver = buildIdResolver(scene)
  const atRowSeven = batch.geometry.getAttribute('position')
  const entities = batch.geometry.getAttribute('pascalEntity')
  let rowSevenVertices = 0
  for (let i = 0; i < atRowSeven.count; i++) {
    if (Math.abs(atRowSeven.getX(i) - 14) < 1) {
      expect(entities.getX(i)).toBe(7)
      rowSevenVertices++
    }
  }
  expect(rowSevenVertices).toBeGreaterThan(0)
  const batchIndex = resolver.resolve(batch, 7)
  expect(resolver.entries[batchIndex]!.subId).toBe(address)
  expect(resolveHitSubId({ object: batch, batchId: 7 })).toBe(address)
  // Batches are draw-only; source meshes remain raycastable while draw-hidden.
  const ray = new Raycaster(new Vector3(14, 1, 5), new Vector3(0, 0, -1))
  ray.layers.enableAll()
  const hit = ray.intersectObject(source, true)[0]!
  expect(resolveHitSubId(hit)).toBe(address)
  expect(resolver.entries[resolver.resolve(hit.object, hit.instanceId)]!.subId).toBe(address)
  expect(node.type).toBe('communications-appliance')
  const events = useNodeEvents(node, node.type)
  const select = (e: NodeEvent) => useViewer.getState().setSelection({ selectedIds: [e.node.id] })
  const hover = (e: NodeEvent) => useViewer.getState().setHoveredId(e.node.id)
  emitter.on(`${node.type}:click`, select)
  emitter.on(`${node.type}:enter`, hover)
  cleanups.push(() => {
    emitter.off(`${node.type}:click`, select)
    emitter.off(`${node.type}:enter`, hover)
  })
  useViewer.setState({ cameraDragging: false, inputDragging: false })
  const event = { ...hit, point: hit.point, button: 0, stopPropagation() {} } as Parameters<
    typeof events.onPointerEnter
  >[0]
  events.onPointerEnter(event)
  expect(useViewer.getState().hoveredSubId).toBe(address)
  events.onPointerUp(event)
  expect(useViewer.getState().selection.selectedIds).toEqual([node.id])
  expect(useViewer.getState().selectedSubId).toBe(address)
  useViewer.getState().setSelection({ selectedIds: [] })
  useViewer.getState().setHoveredId(null)
  store.release(node.id)
  expect(resolveHitSubId({ object: batch, batchId: 7 })).toBeUndefined()
  expect(buildIdResolver(scene).resolve(batch, 7)).toBe(0)
  revealBatchedNode(node.id)
  store.flushReleases(Infinity)
  expect(resolveHitSubId(ray.intersectObject(source, true)[0]!)).toBe(address)
  expect(store.join([collectBatchCandidate(node.id)!], 3)).toHaveLength(12)
  const rejoined = root.children.find((o) => o.userData.nodeBatch) as Mesh
  const index = rejoined.userData.subIds.indexOf(address)
  const after = buildIdResolver(scene)
  expect(after.entries[after.resolve(rejoined, index)]!.subId).toBe(address)
})

test('type changes invalidate every user, including users of composite types and undo', () => {
  const { doc, node, type, level } = useScene.transaction(() => fixture(useScene.document))
  const composite = useScene.transaction(
    () =>
      placeElementSet(doc, {
        typeId: assembly(doc, type.id, [0, 0, 0]).id,
        containedIn: level.id,
        generator: { kind: 'explicit' },
        rows: [{ placementId: 'a', pose: [0, 0, 0, 0, 0, 0] }],
      }).node,
  )
  useScene.getState().dirtyNodes.clear()
  const oldHash = build(doc, node.id).geometryHash
  useScene.transaction(() => updateElementType(doc, type.id, { params: { height: 4 } }))
  expect(useScene.getState().dirtyNodes.has(node.id)).toBe(true)
  expect(useScene.getState().dirtyNodes.has(composite.id)).toBe(true)
  expect(build(doc, composite.id).parts[0]!.bounds[4]).toBe(4)
  expect(useScene.getState().dirtyNodes.has(type.id)).toBe(false)
  expect(build(doc, node.id).geometryHash).not.toBe(oldHash)
  useScene.getState().dirtyNodes.clear()
  useScene.temporal.getState().undo()
  expect(useScene.getState().dirtyNodes.has(node.id)).toBe(true)
  expect(build(doc, node.id).geometryHash).toBe(oldHash)
})

const live = () => useScene.document
const inTx = (fn: () => unknown) => void useScene.transaction(fn)
/** Each row prepares a selected sub-address, then makes the edit that must retire it. */
const retirements: Array<
  [string, (id: AnyNodeId, type: string) => string, (id: AnyNodeId) => void]
> = [
  [
    'detaching it',
    () => 'pl_i_7',
    (id) => inTx(() => detachPart(live(), { nodeId: id, placementId: 'pl_i_7' })),
  ],
  ['shrinking the set', () => 'pl_i_7', (id) => inTx(() => setRepetition(live(), id, linear(7)))],
  [
    'deleting the set',
    () => 'pl_i_7',
    (id) => inTx(() => live().transact({ origin: 'local' }, (tx) => tx.deleteNode(id))),
  ],
  [
    'undoing the growth that made it',
    (id) => {
      setRepetition(live(), id, linear(14))
      return 'pl_i_13'
    },
    () => useScene.temporal.getState().undo(),
  ],
  [
    'detaching a composite part',
    (id, type) => {
      retype(live(), id, assembly(live(), type, [0, 0, 0]).id)
      return 'pl_i_7/box'
    },
    (id) => inTx(() => detachPart(live(), { nodeId: id, placementId: 'pl_i_7', partId: 'box' })),
  ],
]
test.each(retirements)('a selected and hovered row is retired by %s', (_, prepare, edit) => {
  const { doc, node, type, level } = fixture()
  useScene.setState({ nodes: doc.view().nodes, rootNodeIds: [level.id] })
  const address = `${node.id}#${useScene.transaction(() => prepare(node.id, type.id))}`
  useViewer.getState().setSelection({ selectedIds: [node.id], selectedSubId: address })
  useViewer.getState().setHoveredId(node.id, address)
  edit(node.id)
  expect(useViewer.getState().selectedSubId).toBeNull()
  expect(useViewer.getState().hoveredSubId).toBeNull()
})

test('paintable recipe triangles have metre-scale UVs on boxes, caps and opening reveals', async () => {
  const { buildElementRecipe, ELEMENT_RECIPE_IDS } = await import('./recipes')
  for (const recipe of ELEMENT_RECIPE_IDS) {
    const result = buildElementRecipe(recipe, 1, { width: 3, depth: 2, height: 4 }, 'high')
    for (const part of result.parts) {
      expect(part.uvs?.length).toBe((part.positions.length / 3) * 2)
      const indices = part.indices ?? Array.from({ length: part.positions.length / 3 }, (_, i) => i)
      for (let i = 0; i < indices.length; i += 3) {
        for (let edge = 0; edge < 3; edge++) {
          const a = indices[i + edge]!,
            b = indices[i + ((edge + 1) % 3)]!
          const distance = Math.hypot(
            ...[0, 1, 2].map(
              (axis) => part.positions[a * 3 + axis]! - part.positions[b * 3 + axis]!,
            ),
          )
          const uvDistance = Math.hypot(
            part.uvs![a * 2]! - part.uvs![b * 2]!,
            part.uvs![a * 2 + 1]! - part.uvs![b * 2 + 1]!,
          )
          expect(uvDistance).toBeCloseTo(distance, 5)
        }
      }
    }
  }
})

test.each([
  'pascal:extruded-plate',
  'pascal:extruded-slab',
  'pascal:framed-opening',
  'pascal:extruded-profile',
])('%s caps and vertical reveals keep texture V increasing upward', async (recipe) => {
  const { buildElementRecipe } = await import('./recipes')
  const result = buildElementRecipe(
    recipe,
    1,
    { width: 3, height: 4 },
    'high',
    undefined,
    recipe === 'pascal:extruded-plate'
      ? [
          [
            [-0.5, 1],
            [0.5, 1],
            [0.5, 3],
            [-0.5, 3],
          ],
        ]
      : [],
  )
  const part = result.parts[0]!
  const tested = new Set<number>()
  for (let i = 0; i < part.positions.length / 3; i++) {
    const nx = part.normals[i * 3]!,
      nz = part.normals[i * 3 + 2]!
    if (Math.abs(nx) > 0.99 || Math.abs(nz) > 0.99) {
      expect(part.uvs![i * 2 + 1]).toBeCloseTo(part.positions[i * 3 + 1]!, 5)
      tested.add(nx || nz * 2)
    }
  }
  expect([...tested].sort()).toEqual([-1, -2, 1, 2])
})
