import { describe, expect, test } from 'bun:test'
import { normalizeScene } from '../ingress/normalize-scene'
import { resolveElementTransform } from '../lib/element-transform'
import { createSceneApi } from '../registry/scene-api'
import { cloneNodesInto } from '../registry/subtree'
import { applyPatchWithDependencies } from '../runtime/apply'
import { SlabNode, WallNode } from '../schema'
import { isElementNode } from '../schema/element-classes'
import { BuildingNode } from '../schema/nodes/building'
import { ColumnConstruction } from '../schema/nodes/column'
import type { ElementLike } from '../schema/nodes/element'
import { ClassElementNode, ElementTypeNode, PlacementTable } from '../schema/nodes/element'
import { LevelNode } from '../schema/nodes/level'
import { SlabConstruction } from '../schema/nodes/slab'
import { WindowConstruction } from '../schema/nodes/window'
import { AnyNode } from '../schema/types'
import { getLevelElevations } from '../services/storey'
import { createSceneEnvironment } from '../store/scene-environment'
import useScene, {
  applySceneOperationPatch,
  createSceneStore,
  nextSceneOperationState,
  type SceneOperationPatch,
} from '../store/use-scene'
import { cloneLevelSubtree, cloneSceneGraph } from '../utils/clone-scene-graph'
import { migrateElementShape } from '../utils/element-shape-migration'
import { validateBuildJson } from '../validation/validate-build-json'
import { SceneDocument } from './scene-document'
import type { DocumentPatch } from './types'

const local = { origin: 'local', history: 'record' } as const
const square = [-4, 4, 4, -4].map((x, i) => [x, i < 2 ? -4 : 4])
const frame = { origin: [0, 0, 1], uAxis: [1, 0, 0], normal: [0, 0, 1] }
const cutMode = 'analytic-2d'
const surface = { surfaceId: 'front', frame, polygon: square, thickness: 0.2, cutMode }
const hostId = 'element_host'
const hostedBy = { hostId, hostPlacementId: 'row', surfaceId: 'front', cutMode: 'none' }
const yaw = [0, Math.PI / 2, 0]
/** Rotated building > level > host assembly row (with a rolled part) > hosted window. */
function fixture() {
  const doc = new SceneDocument()
  const building = BuildingNode.parse({ id: 'building_b', position: [10, 0, 0], rotation: yaw })
  const level = LevelNode.parse({ id: 'level_l', parentId: building.id, baseElevation: 2 })
  level.height = 3
  const shape = { kind: 'none' }
  const partType = ElementTypeNode.parse({
    id: 'element-type_part',
    bimClass: 'column',
    shapeSource: shape,
  })
  const pier = { partId: 'pier', typeId: partType.id, bimClass: 'column', namePattern: 'Pier' }
  const parts = [{ ...pier, localPosition: [1, 0, 0], localRotation: [0, 0, Math.PI / 2] }]
  const typeInput = {
    bimClass: 'assembly',
    shapeSource: shape,
    parts,
    contracts: { hostsOpening: [surface] },
  }
  const type = ElementTypeNode.parse({ id: 'element-type_t', ...typeInput })
  const pose = [3, 0, 0, 0, 0, Math.PI / 2]
  const partOverrides = { pier: { poseDelta: [2, 0, 0, 0, 0, 0] } }
  const row = { placementId: 'row', slotKey: 'i:0', pose, poseDelta: [99, 0, 0, 0, 0, 0] }
  const placements = { generator: { kind: 'explicit' }, rows: [{ ...row, partOverrides }] }
  const contained = { parentId: level.id, containedIn: level.id, rotation: yaw }
  const hostInput = { id: hostId, type: 'assembly', typeId: type.id, position: [2, 0, 0] }
  const host = ClassElementNode.parse({ ...contained, ...hostInput, placements })
  const childInput = { id: 'element_child', type: 'window', hostedBy, position: [1, 2, 0.5] }
  const child = WindowConstruction.parse({
    ...contained,
    ...childInput,
    type: 'window',
    parentId: host.id,
  })
  doc.transact(local, (tx) =>
    tx.createNodes([building, level, partType, type, host, child].map((node) => ({ node }))),
  )
  doc.history.clear()
  return { doc, building, level, partType, type, host, child }
}
const empty = { nodeCreates: [], nodeUpdates: [], nodeDeletes: [], materialChanges: [] }
const patch = (data: Partial<DocumentPatch>) => ({ ...empty, ...data }) as DocumentPatch
function unchangedOnFailure(doc: SceneDocument, run: () => unknown) {
  const before = doc.snapshot()
  const revision = doc.revision()
  expect(run).toThrow()
  expect(doc.snapshot()).toEqual(before)
  expect(doc.revision()).toEqual(revision)
}
const rejects = (doc: SceneDocument, write: Parameters<SceneDocument['transact']>[1]) =>
  unchangedOnFailure(doc, () => doc.transact(local, write))
const rejectsRaw = (doc: SceneDocument, data: Partial<DocumentPatch>) =>
  unchangedOnFailure(doc, () => doc.apply(patch(data), doc.revision(), local))
function close(actual: ArrayLike<number>, expected: readonly number[]) {
  expect(Array.from(actual, (n) => +n.toFixed(9) + 0)).toEqual([...expected])
}
/** Runs `run` against a fresh store loaded with `doc`, disposing its environment afterwards. */
function withStore(doc: SceneDocument, run: (store: ReturnType<typeof createSceneStore>) => void) {
  const environment = createSceneEnvironment('element-contract')
  const store = createSceneStore(environment)
  try {
    store.document.load(doc.snapshot())
    run(store)
  } finally {
    environment.dispose()
  }
}

describe('element schemas', () => {
  test('union members parse every shape arm and reject invalid shapes and relationships', () => {
    const { host, type } = fixture()
    expect(AnyNode.parse(host)).toEqual(host)
    const badHosts = [{ parentId: null }, { containedIn: 'element_x' }, { rotation: [0, NaN, 0] }]
    for (const bad of badHosts)
      expect(ClassElementNode.safeParse({ ...host, ...bad }).success).toBe(false)
    expect(ElementTypeNode.safeParse({ ...type, parentId: 'level_l' }).success).toBe(false)
    const plainGeometry = { geometryHash: 'e', bounds: [0, 0, 0, 0, 0, 0], materialSlots: [] }
    const manifest = { bounds: { min: [0, 0, 0], max: [0, 0, 0] }, triangles: 0 }
    const script = { kind: 'script', script: 'a'.repeat(64), artifact: 'b'.repeat(64), manifest }
    for (const shape of [
      { kind: 'script', source: script, plainGeometry: { ...plainGeometry, parts: [] } },
      { kind: 'none' },
      { kind: 'recipe', recipeId: 'pascal:box', version: 1 },
      { kind: 'template', pin: { id: 'box', v: 1 } },
      { kind: 'mesh', plainGeometry: { ...plainGeometry, parts: [] } },
    ]) {
      const current = ElementTypeNode.parse({ ...type, shapeSource: shape })
      expect(current.shapeSource).toMatchObject(shape)
      const { shapeSource, ...legacy } = current
      expect(AnyNode.parse(migrateElementShape({ ...legacy, shape: shapeSource }))).toEqual(current)
    }
    expect(ElementTypeNode.safeParse({ ...type, shapeSource: { kind: 'script' } }).success).toBe(
      false,
    )
  })
  test('saved element shapes migrate through both document and store loads without losing payloads', () => {
    const { doc, host, type } = fixture()
    doc.transact(local, (tx) =>
      tx.updateNode(host.id, {
        shapeSource: { kind: 'recipe', recipeId: 'pascal:box', version: 1 },
      }),
    )
    const current = doc.snapshot()
    const saved = JSON.parse(JSON.stringify(current))
    for (const node of Object.values(saved.nodes) as Record<string, unknown>[]) {
      if (!('shapeSource' in node)) continue
      node.shape = node.shapeSource
      delete node.shapeSource
    }
    saved.familyVersions = { ...saved.familyVersions, element: 2, 'element-type': 2 }
    const legacyJson = JSON.stringify(saved)
    const loaded = new SceneDocument(normalizeScene(saved).scene)
    expect(loaded.snapshot().nodes).toEqual(current.nodes)
    expect(JSON.stringify(saved)).toBe(legacyJson)
    for (const id of [host.id, type.id]) {
      const node = loaded.get(id)!
      expect(AnyNode.parse(node)).toEqual(node)
      expect(migrateElementShape(node)).toBe(node)
    }
    withStore(doc, (store) => {
      store.getState().setScene(saved.nodes, saved.rootNodeIds)
      expect(store.getState().nodes[host.id]).toEqual(current.nodes[host.id])
      expect(store.getState().nodes[type.id]).toEqual(current.nodes[type.id])
    })
    const slab = { type: 'plugin:surface', shape: 'rectangle' }
    expect(migrateElementShape(slab)).toBe(slab)
  })
  test('placement tables round-trip retained rows and reject retained rows that are also active', () => {
    const row = { placementId: 'old', slotKey: 'i:11', pose: [22, 0, 0, 0, 1, 0], suppressed: true }
    const partOverrides = { pier: { slotOverrides: { body: 'scene:mat_red' } } }
    const overrides = { poseMode: 'offset', poseDelta: [0, 1, 0, 0, 0, 0], partOverrides }
    const retained = { ...row, ...overrides, paramOverrides: { h: 2.6 }, detachedParts: ['pier'] }
    const generator = { kind: 'linear', count: 0, axis: [1, 0, 0], pitch: 2, align: 'start' }
    const input = { generator: { ...generator, namePattern: 'R' }, rows: [] }
    const table = PlacementTable.parse({ ...input, retainedOverrides: { 'i:11': retained } })
    expect(PlacementTable.parse(JSON.parse(JSON.stringify(table)))).toEqual(table)
    expect(PlacementTable.safeParse({ ...table, rows: [retained] }).success).toBe(false)
  })
})

describe('transaction boundary', () => {
  test('parent, container and byLevel agree, including nested containers and detached roots', () => {
    const { doc, level, building, host, child } = fixture()
    expect(doc.byLevel(level.id).map((n) => n.id)).toContain(child.id)
    rejects(doc, (tx) => tx.updateNode(host.id, { containedIn: null }))
    rejects(doc, (tx) => tx.reparentNode(child.id, level.id))
    rejects(doc, (tx) => tx.updateNode(host.id, { containedIn: building.id, parentId: level.id }))
    const inside = (id: string) =>
      ColumnConstruction.parse({
        id: `element_${id}`,
        type: 'column',
        containedIn: id,
        parentId: id,
      })
    const root = ColumnConstruction.parse({ type: 'column', containedIn: null })
    doc.transact(local, (tx) => tx.createNodes([{ node: root }, { node: inside(building.id) }]))
    expect(doc.byLevel(null).map((n) => n.id)).toContain(root.id)
    expect(validateBuildJson(doc.snapshot()).ok).toBe(true)
    // A container nested under a level cannot claim a null level for its elements.
    const nested = BuildingNode.parse({ parentId: level.id })
    rejects(doc, (tx) => tx.createNodes([{ node: nested }, { node: inside(nested.id) }]))
  })
  test('updates and deletes reject dangling, self and cyclic references and roll back indexes', () => {
    const { doc, type, partType, host, child, level } = fixture()
    for (const id of [type.id, partType.id]) rejects(doc, (tx) => tx.deleteNode(id))
    for (const data of [
      { typeId: 'element-type_missing' },
      { supportedBy: { nodeId: 'element_missing' } },
      { supportedBy: { nodeId: type.id } },
      { supportedBy: { nodeId: child.id } },
      { hostedBy: { ...hostedBy, hostPlacementId: 'missing' } },
      { hostedBy: { ...hostedBy, surfaceId: 'missing' } },
      { partOf: { assemblyId: 'element_missing', partId: 'p' } },
      { partOf: { assemblyId: child.id, partId: 'loop' } },
    ])
      rejects(doc, (tx) => tx.updateNode(child.id, data as Partial<AnyNode>))
    rejects(doc, (tx) => tx.updateNode(type.id, { contracts: { hostsOpening: [] } }))
    const emptyRows = { placements: { generator: { kind: 'explicit' as const }, rows: [] } }
    rejects(doc, (tx) => tx.updateNode(host.id, emptyRows))
    const cyclicParts = { parts: [{ ...type.parts![0]!, typeId: type.id }] }
    for (const id of [type.id, partType.id]) rejects(doc, (tx) => tx.updateNode(id, cyclicParts))
    const sibling = WindowConstruction.parse({ ...child, id: 'element_sibling' })
    doc.transact(local, (tx) => tx.createNode(sibling))
    for (const link of [
      (id: string) => ({ partOf: { assemblyId: id, partId: 'p' } }),
      (id: string) => ({ supportedBy: { nodeId: id } }),
    ])
      rejects(doc, (tx) => {
        tx.updateNode(child.id, link(sibling.id))
        tx.updateNode(sibling.id, link(child.id))
      })
    // A support/assembly outside the parent chain still guards its delete and re-containment.
    const support = SlabConstruction.parse({
      type: 'slab',
      containedIn: level.id,
      parentId: level.id,
    })
    const partOf = { assemblyId: support.id, partId: 'p' }
    doc.transact(local, (tx) => {
      tx.createNode(support)
      tx.updateNode(child.id, { supportedBy: { nodeId: support.id }, partOf })
    })
    rejects(doc, (tx) => tx.deleteNode(support.id))
    rejects(doc, (tx) => tx.updateNode(support.id, { containedIn: null, parentId: null }))
    doc.transact(local, (tx) => {
      tx.updateNode(host.id, {}, ['typeId'])
      tx.updateNode(child.id, { parentId: 'level_l' }, ['hostedBy', 'supportedBy', 'partOf'])
      tx.updateNode(sibling.id, { parentId: 'level_l' }, ['hostedBy'])
      for (const id of [support.id, type.id, partType.id]) tx.deleteNode(id)
    })
    doc.history.undo()
    expect(doc.get(type.id)).toBeDefined()
    doc.history.redo()
    expect(doc.get(partType.id)).toBeUndefined()
  })
  test('raw replays are guarded and commit patch/inverse replay exactly', () => {
    const { doc, type, host, child } = fixture()
    for (const node of [type, host]) rejectsRaw(doc, { nodeDeletes: [{ node, position: -1 }] })
    rejectsRaw(doc, { nodeUpdates: [{ id: child.id, data: { typeId: 'element-type_missing' } }] })
    const before = doc.snapshot()
    const commit = doc.transact(local, (tx) => tx.updateNode(host.id, { name: 'Changed' })).commit!
    const copy = new SceneDocument(before)
    copy.apply(commit.patch, copy.revision(), local)
    expect(copy.snapshot()).toEqual(doc.snapshot())
    copy.apply(commit.inverse, copy.revision(), local)
    expect(copy.snapshot()).toEqual(before)
  })
  test('settlers cannot publish invalid references; legacy loads stay tolerant until touched', () => {
    const { doc, host, child } = fixture()
    const missingType = { typeId: 'element-type_missing' }
    const stop = doc.registerSettler((_, tx) => tx.updateNode(child.id, missingType))
    rejects(doc, (tx) => tx.updateNode(host.id, { name: 'Trigger' }))
    stop()
    const saved = structuredClone(doc.snapshot())
    saved.nodes[child.id] = { ...saved.nodes[child.id]!, ...missingType } as AnyNode
    const legacy = new SceneDocument(saved)
    expect(legacy.get(child.id)).toEqual(saved.nodes[child.id])
    const unrelated = ClassElementNode.parse({
      id: 'plate_fixture',
      type: 'plate',
      containedIn: null,
    })
    legacy.transact(local, (tx) => tx.createNode(unrelated))
    rejects(legacy, (tx) => tx.updateNode(child.id, { name: 'Touched' }))
  })
  test('element types reject spatial children through raw orders, updates and bulk writes', () => {
    const { doc, type, level } = fixture()
    const wall = WallNode.parse({ start: [0, 0], end: [4, 0], parentId: type.id })
    const order = { parentId: type.id, id: wall.id, position: { previous: null, next: null } }
    rejectsRaw(doc, { nodeCreates: [{ node: wall, position: -1 }], orderChanges: [order] })
    rejects(doc, (tx) => tx.updateNode(type.id, { children: [] } as Partial<AnyNode>))
    const levelWall = { ...wall, id: 'wall_level', parentId: level.id }
    doc.transact(local, (tx) => tx.createNode(levelWall))
    rejects(doc, (tx) => tx.reparentNode(levelWall.id, type.id))
    withStore(doc, (store) => {
      const update = { update: [{ id: levelWall.id, data: { parentId: type.id } }] }
      const message = 'Element types cannot contain spatial children'
      expect(() => store.getState().applyNodeChanges(update)).toThrow(message)
      expect(store.document.snapshot()).toEqual(doc.snapshot())
    })
  })
  test('all patch entry points reject broken reverse references without publishing or throwing', () => {
    const { doc, type, child, level } = fixture()
    const support = WallNode.parse({ start: [0, 0], end: [4, 0], parentId: level.id })
    doc.transact(local, (tx) => tx.createNode(support))
    doc.transact(local, (tx) => tx.updateNode(child.id, { supportedBy: { nodeId: support.id } }))
    const before = doc.snapshot()
    const typeAt = before.rootNodeIds.indexOf(type.id)
    const supportAt = (before.nodes[level.id] as LevelNode).children.indexOf(support.id)
    const contracts = { hostsOpening: [] }
    const saved = useScene.document.snapshot()
    try {
      useScene.document.load(before)
      for (const change of [
        patch({ nodeDeletes: [{ node: type, position: typeAt }] }),
        patch({ nodeUpdates: [{ id: type.id, data: { contracts }, removeFields: [] }] }),
        patch({ nodeDeletes: [{ node: support, position: supportAt }] }),
      ] as SceneOperationPatch[]) {
        expect(nextSceneOperationState(before, change)).toBeNull()
        expect(applyPatchWithDependencies(before, change, [], before).ok).toBe(false)
        expect(applySceneOperationPatch(change)).toBe(false)
        expect(useScene.document.snapshot()).toEqual(before)
      }
    } finally {
      useScene.document.load(saved)
    }
  })
})

describe('effective rigid transforms', () => {
  test('composes hosted rows, row poses, part local poses and part deltas exactly once', () => {
    const { doc, host, child, type } = fixture()
    const matrix = resolveElementTransform(doc, { nodeId: child.id })
    // Building and host yaw combine to pi; row roll maps [u,v] to [-v,u].
    close(matrix.slice(0, 15), [0, 0, 1, 0, 1, 0, 0, 0, 0, 1, 0, 0, 9, 3, -3.5])
    const at = { nodeId: host.id, placementId: 'row' }
    close(resolveElementTransform(doc, at).slice(12, 15), [7, 2, -2])
    close(resolveElementTransform(doc, { ...at, partId: 'pier' }).slice(12, 15), [9, 3, -2])
    expect(() => resolveElementTransform(doc, { ...at, placementId: 'unknown' })).toThrow()
    expect(() => resolveElementTransform(doc, { nodeId: host.id, partId: 'unknown' })).toThrow()
    const badFrame = { ...frame, uAxis: [2, 0, 0] }
    const contracts = { hostsOpening: [{ ...surface, frame: badFrame }] }
    rejects(doc, (tx) => tx.updateNode(type.id, { contracts } as Partial<AnyNode>))
    const snapshot = doc.snapshot()
    const nodes = { ...snapshot.nodes, [host.id]: { ...host, parentId: child.id } }
    const cyclic = new SceneDocument({ ...snapshot, nodes })
    expect(() => resolveElementTransform(cyclic, { nodeId: child.id })).toThrow('cycle')
  })
  test('upper-storey elements follow the shared storey elevation, live inside a transaction', () => {
    const { doc, building, level } = fixture()
    const upper = LevelNode.parse({ parentId: building.id, level: 1 })
    const foundation = { type: 'solid', height: 0.5 }
    const slab = SlabNode.parse({ parentId: level.id, polygon: square, plateRole: 'base' })
    slab.foundation = foundation as typeof slab.foundation
    const inUpper = { parentId: upper.id, containedIn: upper.id }
    const element = SlabConstruction.parse({ ...inUpper, type: 'slab' })
    doc.transact(local, (tx) => tx.createNodes([upper, slab, element].map((node) => ({ node }))))
    const y = () => resolveElementTransform(doc, { nodeId: element.id })[13]!
    const expected = getLevelElevations(doc.snapshot().nodes).get(upper.id)!.baseY
    expect(y()).toBeCloseTo(expected, 10)
    doc.transact(local, (tx) => {
      tx.updateNode(level.id, { height: 4 })
      expect(y()).toBeCloseTo(expected + 1, 10)
    })
    doc.history.undo()
    expect(y()).toBeCloseTo(expected, 10)
  })
})

describe('clone and paste', () => {
  test('whole-scene clones remap types and relationships but keep local ids and authored strings', () => {
    const { doc, host, child, type } = fixture()
    doc.transact(local, (tx) => tx.updateNode(host.id, { params: { mark: type.id } }))
    const snapshot = doc.snapshot()
    const clone = cloneSceneGraph(snapshot)
    const elements = Object.values(clone.nodes).filter((n) => isElementNode(n)) as ElementLike[]
    const newHost = elements.find((n) => !n.hostedBy)!
    const newChild = elements.find((n) => n.hostedBy)!
    expect(newHost.id).not.toBe(host.id)
    expect(newHost.typeId).not.toBe(type.id)
    expect(newHost.params.mark).toBe(type.id)
    expect(newHost.placements).toEqual(host.placements)
    expect(newChild.hostedBy).toEqual({ ...hostedBy, hostId: newHost.id })
    const newType = clone.nodes[newHost.typeId!] as ElementTypeNode
    expect(clone.nodes[newType.parts![0]!.typeId!]?.type).toBe('element-type')
    const copy = new SceneDocument({ ...snapshot, ...clone })
    copy.transact(local, (tx) => tx.updateNode(newHost.id, { name: 'Valid copy' }))
  })
  test('level and clipboard clones share external types, remap internal links, drop external ones', () => {
    const { doc, host, child, level, type } = fixture()
    const levelClone = cloneLevelSubtree(doc.snapshot().nodes, level.id)
    const clonedHost = levelClone.clonedNodes.find((n) => isElementNode(n) && !n.hostedBy)
    expect(clonedHost).toMatchObject({ typeId: type.id, containedIn: levelClone.newLevelId })
    const external = ClassElementNode.parse({ ...host, id: 'element_external' })
    const other = LevelNode.parse({ ...level, id: 'level_other' })
    doc.transact(local, (tx) => {
      tx.createNodes([{ node: external }, { node: other }])
      tx.updateNode(child.id, { partOf: { assemblyId: external.id, partId: 'p' } })
    })
    const roots = [doc.get(host.id)!, doc.get(child.id)!]
    const paste = cloneNodesInto(roots, { rootId: host.id, parentId: other.id })
    const [pasted, pastedChild] = paste.nodes as ElementLike[]
    expect(pasted).toMatchObject({ typeId: type.id, containedIn: other.id })
    expect(pastedChild).toMatchObject({ containedIn: other.id, hostedBy: { hostId: pasted!.id } })
    expect(pastedChild!.partOf).toBeUndefined()
    doc.transact(local, (tx) => tx.createNodes(paste.nodes.map((node) => ({ node }))))
    const inPlace = cloneNodesInto([child], { rootId: child.id, parentId: child.parentId })
    expect(inPlace.nodes[0]).toMatchObject({ parentId: host.id, containedIn: level.id, hostedBy })
    doc.transact(local, (tx) => tx.createNodes(inPlace.nodes.map((node) => ({ node }))))
    withStore(doc, (store) => {
      const id = createSceneApi(store).cloneNodesInto!([type], {
        rootId: type.id,
        parentId: level.id,
      })!
      expect(store.getState().nodes[id]?.parentId).toBeNull()
      expect('position' in store.getState().nodes[id]!).toBe(false)
    })
  })
  test.each(['absent', 'different', 'suppressed', 'matching'] as const)(
    'pasting onto a host with %s placements retargets it and keeps only an active placement',
    (rows) => {
      const { doc, host, child } = fixture()
      const row = {
        ...host.placements!.rows[0]!,
        placementId: rows === 'different' ? 'other_row' : 'row',
        suppressed: rows === 'suppressed',
      }
      const placements = rows === 'absent' ? undefined : { ...host.placements!, rows: [row] }
      const destination = ClassElementNode.parse({ ...host, id: 'element_destination', placements })
      doc.transact(local, (tx) => tx.createNode(destination))
      withStore(doc, (store) => {
        const api = createSceneApi(store)
        const id = api.cloneNodesInto!([child], { rootId: child.id, parentId: destination.id })!
        const copied = store.getState().nodes[id] as ElementLike
        expect(copied).toMatchObject({ parentId: destination.id, containedIn: host.containedIn })
        expect(copied.hostedBy?.hostId).toBe(destination.id)
        expect(copied.hostedBy?.hostPlacementId).toBe(rows === 'matching' ? 'row' : undefined)
      })
    },
  )
})

test('invalid row patches are refused atomically and row conflicts read nested fields', () => {
  const { doc, host } = fixture()
  const before = doc.snapshot()
  const row = (before.nodes[host.id] as ElementLike).placements!.rows[0]!
  const saved = useScene.document.snapshot()
  const change = (data: Record<string, unknown>) =>
    patch({ nodeUpdates: [{ id: host.id, data, removeFields: [] }] })
  try {
    useScene.document.load(before)
    for (const data of [
      { 'placements.rows.': row },
      { 'placements.rows.01': row },
      { 'placements.rows.-1': row },
      { 'placements.rows.2': row },
      { 'placements.rows.0': null },
      { 'placements.rows.0': { placementId: 'invalid' } },
      { 'placements.rows.length': 100 },
      {
        'placements.rows.1': { ...row, placementId: 'new', slotKey: 'i:1' },
        'placements.rows.0': row,
      },
    ]) {
      expect(nextSceneOperationState(before, change(data))).toBeNull()
      expect(applySceneOperationPatch(change(data))).toBe(false)
      expect(useScene.document.snapshot()).toEqual(before)
    }
    const appended = Object.fromEntries(
      Array.from({ length: 11 }, (_, offset) => {
        const index = offset + 1
        return [
          `placements.rows.${index}`,
          { ...row, placementId: `extra_${index}`, slotKey: `i:${index}` },
        ]
      }),
    )
    expect(
      applySceneOperationPatch(change({ ...appended, 'placements.rows.length': 12 }), {
        undoable: true,
      }),
    ).toBe(true)
    expect((useScene.document.get(host.id) as ElementLike).placements!.rows).toHaveLength(12)
    useScene.document.history.undo()
    expect(useScene.document.snapshot()).toEqual(before)
    const without = structuredClone(before)
    delete (without.nodes[host.id] as ElementLike).placements
    useScene.document.load(without)
    expect(applySceneOperationPatch(change({ 'placements.rows.0': row }))).toBe(false)
    const current = structuredClone(before)
    ;(current.nodes[host.id] as ElementLike).placements!.rows[0]!.name = 'Concurrent'
    const result = applyPatchWithDependencies(
      current,
      change({ 'placements.rows.0': { ...row, name: 'Ours' } }),
      [],
      before,
    )
    expect(result).toEqual({
      ok: false,
      changed: [{ kind: 'node', id: host.id, field: 'placements.rows.0', reason: 'write' }],
    })
    expect(
      applyPatchWithDependencies(
        current,
        patch({}),
        [{ kind: 'node', id: host.id, fields: ['placements.rows.0'] }],
        before,
      ).ok,
    ).toBe(false)
  } finally {
    useScene.document.load(saved)
  }
})
