import { expect, test } from 'bun:test'
import { cloneNodesInto, collectSubtree } from '../registry/subtree'
import type { Assembly, ProfileSet } from '../schema'
import {
  BeamNode,
  ColumnNode,
  LevelNode,
  RoofNode,
  RoofSegmentNode,
  SlabNode,
  WallNode,
} from '../schema'
import { cloneSceneGraph } from '../utils/clone-scene-graph'
import * as ops from './index'
import { settleSceneEdit } from './operation-graph'

const section = { kind: 'HEB', width: 0.2, depth: 0.2, web: 0.009, flange: 0.015 } as const
const layers = (thickness: number): Assembly => ({
  layers: [{ id: 'body', role: 'structure', core: true, thickness }],
})
const recipe = { kind: 'recipe', recipeId: 'pascal:extruded-profile', version: 1 } as const

test('a type, override, one-off and frozen copy survive history and JSON', () => {
  const doc = new ops.SceneDocument()
  const type = ops.defineElementType(doc, {
    bimClass: 'member',
    shape: recipe,
    profileSet: section,
    params: { height: 3 },
  }).node
  expect(type.profileSet).toEqual(section)
  const a = ops.placeElement(doc, { typeId: type.id }).node
  const b = ops.placeElement(doc, { typeId: type.id }).node
  const read = () => ops.elementBuildUp(doc, a.id).profileSet
  const custom: ProfileSet = { ...section, flange: 0.02 }
  ops.overrideElementBuildUp(doc, a.id, { profileSet: custom })
  ops.updateElementType(doc, type.id, { profileSet: { ...section, depth: 0.3 } })
  expect(read()).toEqual(custom)
  expect(ops.elementBuildUp(doc, b.id).profileSet?.kind).toBe('HEB')
  ops.overrideElementBuildUp(doc, a.id, { profileSet: null })
  expect(read()).toMatchObject({ depth: 0.3 })
  const before = doc.snapshot()
  const copy = ops.duplicateElementType(doc, type.id, { forNode: a.id, name: 'One-off' }).node
  expect(doc.get(a.id)).toMatchObject({ typeId: copy.id })
  expect(doc.get(b.id)).toMatchObject({ typeId: type.id })
  doc.history.undo()
  expect(doc.snapshot()).toEqual(before)
  doc.history.redo()
  ops.updateElementType(doc, copy.id, { profileSet: custom })
  ops.unlinkElementType(doc, a.id)
  expect(doc.get(a.id)).toMatchObject({
    shapeSource: recipe,
    params: { height: 3 },
    profileSet: custom,
  })
  expect(doc.get(a.id)).not.toHaveProperty('typeId')
  const loaded = new ops.SceneDocument(JSON.parse(JSON.stringify(doc.snapshot())))
  expect(loaded.snapshot()).toEqual(doc.snapshot())
  expect(ops.elementBuildUp(loaded, a.id).profileSet).toEqual(custom)
  ops.linkElementType(loaded, a.id, type.id)
  expect(loaded.get(a.id)).toMatchObject({ typeId: type.id })
})

test('invalid sections and repeated layer IDs roll back the whole edit', () => {
  const doc = new ops.SceneDocument()
  const type = ops.defineElementType(doc, { bimClass: 'member', shape: recipe }).node
  const before = doc.snapshot()
  expect(() => ops.updateElementType(doc, type.id, { layerSet: layers(0) })).toThrow()
  const body = layers(0.1).layers[0]!
  expect(() =>
    ops.updateElementType(doc, type.id, { layerSet: { layers: [body, body] } }),
  ).toThrow()
  expect(() =>
    ops.updateElementType(doc, type.id, { profileSet: { ...section, flange: 0.11 } }),
  ).toThrow()
  expect(() =>
    ops.updateElementType(doc, type.id, {
      profileSet: {
        kind: 'polygon',
        points: [
          [0, 0],
          [2, 2],
          [0, 2],
          [1, 0],
        ],
      },
    }),
  ).toThrow()
  expect(doc.snapshot()).toEqual(before)
})

const local = { origin: 'local', history: 'record' } as const
const path = { start: [0, 0], end: [4, 0] }
const slab = () =>
  SlabNode.parse({
    polygon: [
      [0, 0],
      [1, 0],
      [1, 1],
    ],
    elevation: 1,
    thickness: 0.1,
  })

test('linked layers drive solid dimensions with one undo and authority replay', () => {
  const doc = new ops.SceneDocument()
  const a = WallNode.parse({ ...path, thickness: 0.13 })
  const b = WallNode.parse({ ...path, start: [0, 2], end: [4, 2] })
  const c = WallNode.parse({ ...path, start: [0, 3], end: [4, 3], thickness: 0.14 })
  const type = ops.defineElementType(doc, {
    bimClass: 'wall',
    shape: a.shapeSource,
    layerSet: layers(0.2),
  }).node
  doc.transact(local, (tx) => tx.createNodes([a, b, c].map((node) => ({ node }))))
  ops.linkElementType(doc, a.id, type.id)
  ops.linkElementType(doc, b.id, type.id)
  ops.overrideElementBuildUp(doc, b.id, { layerSet: layers(0.12) })
  const before = doc.snapshot()
  const copied = new ops.SceneDocument(cloneSceneGraph(before))
  const [copiedType] = copied.byKind('element-type')
  expect(copiedType!.id).not.toBe(type.id)
  ops.updateElementType(copied, copiedType!.id, { layerSet: layers(0.28) })
  expect(
    copied
      .byKind('wall')
      .map((w) => w.thickness)
      .sort(),
  ).toEqual([0.12, 0.14, 0.28])
  const { node, commit } = ops.updateElementType(doc, type.id, { layerSet: layers(0.24) })
  expect(doc.get(a.id)).toMatchObject({ assembly: layers(0.24), thickness: 0.24 })
  expect(doc.get(b.id)).toMatchObject({ thickness: 0.12 })
  expect(doc.get(c.id)).toMatchObject({ thickness: 0.14 })
  expect(new Set(commit?.changedIds)).toEqual(new Set([type.id, a.id]))
  expect(commit?.patch.authored?.has(a.id)).toBe(false)
  const replay = settleSceneEdit(before.nodes, { ...before.nodes, [type.id]: node }, [type.id])
  expect(replay.nodes).toEqual(doc.snapshot().nodes)
  doc.history.undo()
  expect(doc.snapshot()).toEqual(before)
  doc.history.redo()
  ops.unlinkElementType(doc, a.id)
  ops.updateElementType(doc, type.id, { layerSet: layers(0.3) })
  expect(doc.get(a.id)).toMatchObject({ thickness: 0.24 })
  ops.overrideElementBuildUp(doc, b.id, { layerSet: null })
  expect(doc.get(b.id)).toMatchObject({ thickness: 0.3 })
  expect(new ops.SceneDocument(JSON.parse(JSON.stringify(doc.snapshot()))).snapshot()).toEqual(
    doc.snapshot(),
  )
})

test('a typed slab keeps its top, a roof drives every plane and members use their section', () => {
  const doc = new ops.SceneDocument()
  const level = LevelNode.parse({})
  const roof = RoofNode.parse({ parentId: level.id })
  const planes = [0, 1].map(() =>
    RoofSegmentNode.parse({ parentId: roof.id, containedIn: level.id }),
  )
  const floor = slab()
  const column = ColumnNode.parse({})
  const beam = BeamNode.parse(path)
  doc.transact(local, (tx) =>
    tx.createNodes([level, roof, ...planes, floor, column, beam].map((node) => ({ node }))),
  )
  for (const node of [floor, roof, column, beam]) {
    const type = ops.defineElementType(doc, {
      bimClass: node.type,
      shape: node.shapeSource,
      ...('width' in node ? { profileSet: section } : { layerSet: layers(0.2) }),
    }).node
    ops.linkElementType(doc, node.id, type.id)
  }
  expect(doc.get(floor.id)).toMatchObject({ thickness: 0.2, elevation: 1 })
  for (const p of planes)
    expect(doc.get(p.id)).toMatchObject({ deckThickness: 0.2, shingleThickness: 0 })
  for (const member of [column, beam])
    expect(doc.get(member.id)).toMatchObject({ width: 0.2, depth: 0.2, section })
})

test('one type change affects only its thousand users and replays with a concurrent override', () => {
  const doc = new ops.SceneDocument()
  const type = ops.defineElementType(doc, {
    bimClass: 'wall',
    shape: { kind: 'native', recipeId: 'wall' },
    layerSet: layers(0.2),
  }).node
  const walls = Array.from({ length: 2000 }, (_, i) =>
    WallNode.parse({ start: [0, i], end: [3, i], ...(i < 1000 ? { typeId: type.id } : {}) }),
  )
  doc.transact(local, (tx) => tx.createNodes(walls.map((node) => ({ node }))))
  const base = doc.snapshot()
  const { node, commit } = ops.updateElementType(doc, type.id, { layerSet: layers(0.25) })
  expect(new Set(commit!.changedIds)).toEqual(
    new Set([type.id, ...walls.slice(0, 1000).map((w) => w.id)]),
  )
  const first = walls[0]!
  const peer = new ops.SceneDocument(base)
  ops.overrideElementBuildUp(peer, first.id, { layerSet: layers(0.14) })
  const draft = peer.snapshot().nodes
  const replay = settleSceneEdit(draft, { ...draft, [type.id]: node }, [type.id])
  ops.overrideElementBuildUp(doc, first.id, { layerSet: layers(0.14) })
  expect(replay.nodes[first.id]).toEqual(doc.get(first.id))
  expect(replay.nodes[walls[1]!.id]).toMatchObject({ thickness: 0.25 })
})

test('clearing a local section releases the shape and unlinking keeps it editable', () => {
  const doc = new ops.SceneDocument()
  const column = ColumnNode.parse({})
  doc.transact(local, (tx) => tx.createNode(column))
  ops.overrideElementBuildUp(doc, column.id, { profileSet: section })
  ops.overrideElementBuildUp(doc, column.id, { profileSet: null })
  expect(ops.elementBuildUp(doc, column.id)).toEqual({})
  const type = ops.defineElementType(doc, {
    bimClass: 'column',
    shape: column.shapeSource,
    profileSet: section,
  }).node
  ops.linkElementType(doc, column.id, type.id)
  ops.overrideElementBuildUp(doc, column.id, { profileSet: { ...section, width: 0.25 } })
  ops.unlinkElementType(doc, column.id)
  expect(doc.get(column.id)).toMatchObject({ section: { ...section, width: 0.25 } })
  doc.transact(local, (tx) => tx.updateNode(column.id, { width: 0.4 }, ['section']))
  expect(doc.get(column.id)).toMatchObject({ width: 0.4 })
})

test('type edits leave automatic, pierced and recessed floors at their own tops through replay and undo', () => {
  const doc = new ops.SceneDocument()
  const type = ops.defineElementType(doc, {
    bimClass: 'slab',
    shape: slab().shapeSource,
    layerSet: layers(0.1),
  }).node
  const holes = [
    [
      [1, 1],
      [2, 1],
      [2, 2],
      [1, 2],
    ],
  ]
  const floors = [
    { plateRole: 'base', autoFromWalls: true, elevation: 0.05 },
    { elevation: 1 },
    { recessed: true, elevation: -1, recessedRimElevation: 0.05 },
  ].map((fields) =>
    SlabNode.parse({
      polygon: [
        [0, 0],
        [4, 0],
        [4, 4],
        [0, 4],
      ],
      holes,
      thickness: 0.1,
      typeId: type.id,
      ...fields,
    }),
  )
  doc.transact(local, (tx) => tx.createNodes(floors.map((node) => ({ node }))))
  const before = doc.snapshot()
  const { node } = ops.updateElementType(doc, type.id, { layerSet: layers(0.4) })
  const replay = settleSceneEdit(before.nodes, { ...before.nodes, [type.id]: node }, [type.id])
  for (const floor of floors) {
    expect(doc.get(floor.id)).toMatchObject({ ...floor, thickness: 0.4, assembly: layers(0.4) })
    expect(replay.nodes[floor.id]).toEqual(doc.get(floor.id))
  }
  doc.history.undo()
  expect(doc.snapshot()).toEqual(before)
})

test('link replaces an old override only where the destination declares a set', () => {
  const doc = new ops.SceneDocument()
  const wall = WallNode.parse({ ...path, layerSet: layers(0.15) })
  doc.transact(local, (tx) => tx.createNode(wall))
  const input = { bimClass: 'wall', shape: wall.shapeSource } as const
  const live = ops.defineElementType(doc, { ...input, layerSet: layers(0.3) }).node
  const bare = ops.defineElementType(doc, input).node
  ops.linkElementType(doc, wall.id, live.id)
  expect(doc.get(wall.id)).toMatchObject({ assembly: layers(0.3), thickness: 0.3 })
  ops.linkElementType(doc, wall.id, bare.id)
  expect(doc.get(wall.id)).toMatchObject({ assembly: layers(0.3), thickness: 0.3 })
  const member = ops.defineElementType(doc, {
    bimClass: 'member',
    shape: recipe,
    profileSet: section,
  }).node
  const item = ops.placeElement(doc, { typeId: member.id }).node
  ops.unlinkElementType(doc, item.id)
  ops.linkElementType(doc, item.id, member.id)
  ops.updateElementType(doc, member.id, { profileSet: { ...section, width: 0.4 } })
  expect(ops.elementBuildUp(doc, item.id).profileSet).toMatchObject({ width: 0.4 })
})

test('copy adopts the project definition, importing it once even after the destination edits it', () => {
  const source = new ops.SceneDocument()
  const wall = WallNode.parse(path)
  const type = ops.defineElementType(source, {
    bimClass: 'wall',
    shape: wall.shapeSource,
    layerSet: layers(0.2),
  }).node
  source.transact(local, (tx) => tx.createNode({ ...wall, typeId: type.id }))
  const paste = (doc: ops.SceneDocument) => {
    const subtree = collectSubtree(source.snapshot().nodes, wall.id)!
    const batch = cloneNodesInto(
      [subtree.root, ...subtree.descendants],
      { rootId: wall.id },
      (id) => doc.get(id),
    )
    doc.transact(local, (tx) => tx.createNodes(batch.nodes.map((node) => ({ node }))))
    return doc.get(batch.rootId)
  }
  expect(paste(source)).toMatchObject({ typeId: type.id })
  const other = new ops.SceneDocument()
  paste(other)
  const [imported] = other.byKind('element-type')
  ops.updateElementType(other, imported!.id, { layerSet: layers(0.45) })
  expect(paste(other)).toMatchObject({ typeId: imported!.id, thickness: 0.45 })
  expect(other.byKind('element-type')).toHaveLength(1)
})

test('direct edits become local choices until inheritance is resumed, including across reload and undo', () => {
  const doc = new ops.SceneDocument()
  const floor = slab(),
    wall = WallNode.parse(path),
    column = ColumnNode.parse({}),
    beam = BeamNode.parse(path)
  const level = LevelNode.parse({}),
    roof = RoofNode.parse({ parentId: level.id }),
    plane = RoofSegmentNode.parse({ parentId: roof.id, containedIn: level.id })
  doc.transact(local, (tx) =>
    tx.createNodes([floor, wall, column, beam, level, roof, plane].map((node) => ({ node }))),
  )
  const types = [floor, wall, column, beam, roof].map((node) => {
    const type = ops.defineElementType(doc, {
      bimClass: node.type,
      shape: node.shapeSource,
      ...('width' in node ? { profileSet: section } : { layerSet: layers(0.2) }),
    }).node
    ops.linkElementType(doc, node.id, type.id)
    return type
  })
  const before = doc.snapshot()
  doc.transact(local, (tx) => {
    tx.updateNode(floor.id, { thickness: 0.5 })
    tx.updateNode(wall.id, { thickness: 0.3, assembly: layers(0.3) })
    tx.updateNode(column.id, { width: 0.5, crossSection: 'round', radius: 0.4 })
    tx.updateNode(beam.id, { depth: 0.6 })
    tx.updateNode(plane.id, { deckThickness: 0.1 })
  })
  expect(doc.get(floor.id)).toMatchObject({ elevation: 1, thickness: 0.5 })
  const edited = doc.snapshot()
  doc.history.undo()
  expect(doc.snapshot()).toEqual(before)
  doc.history.redo()
  expect(doc.snapshot()).toEqual(edited)
  const peer = new ops.SceneDocument(JSON.parse(JSON.stringify(edited)))
  for (const type of types)
    ops.updateElementType(
      peer,
      type.id,
      type.layerSet ? { layerSet: layers(0.4) } : { profileSet: { ...section, width: 0.35 } },
    )
  expect(peer.get(floor.id)).toMatchObject({ elevation: 1, thickness: 0.5 })
  expect(peer.get(wall.id)).toMatchObject({ thickness: 0.3, assembly: layers(0.3) })
  expect(peer.get(column.id)).toMatchObject({ width: 0.5, crossSection: 'round', radius: 0.4 })
  expect(peer.get(column.id)).not.toHaveProperty('section')
  expect(peer.get(beam.id)).toMatchObject({ depth: 0.6 })
  expect(peer.get(plane.id)).toMatchObject({ deckThickness: 0.1 })
  for (const node of [floor, wall, plane])
    ops.overrideElementBuildUp(peer, node.id, { layerSet: null })
  for (const node of [column, beam]) ops.overrideElementBuildUp(peer, node.id, { profileSet: null })
  expect(peer.get(floor.id)).toMatchObject({ elevation: 1, thickness: 0.4 })
  expect(peer.get(wall.id)).toMatchObject({ thickness: 0.4 })
  expect(peer.get(column.id)).toMatchObject({ section: { ...section, width: 0.35 } })
  expect(peer.get(plane.id)).toMatchObject({ deckThickness: 0.4 })
  const replay = settleSceneEdit(
    before.nodes,
    { ...before.nodes, [floor.id]: { ...before.nodes[floor.id], thickness: 0.5 } },
    [floor.id],
  )
  expect(replay.nodes[floor.id]).toEqual(edited.nodes[floor.id])
})

test('a scripted member opts out without blocking peers and resumes when the script is removed', () => {
  const doc = new ops.SceneDocument()
  const source = {
    kind: 'script',
    script: 'a'.repeat(64),
    artifact: 'b'.repeat(64),
    manifest: { bounds: { min: [0, 0, 0], max: [1, 1, 1] }, triangles: 12 },
  }
  const a = ColumnNode.parse({ source }),
    b = ColumnNode.parse({})
  const type = ops.defineElementType(doc, { bimClass: 'column', shape: a.shapeSource }).node
  doc.transact(local, (tx) =>
    tx.createNodes([a, b].map((node) => ({ node: { ...node, typeId: type.id } }))),
  )
  ops.updateElementType(doc, type.id, { profileSet: section })
  expect(doc.get(a.id)).toMatchObject(a)
  expect(doc.get(b.id)).toMatchObject({ section })
  expect(ops.elementBuildUp(doc, a.id)).toEqual({ following: false, reason: 'scripted' })
  doc.transact(local, (tx) => tx.updateNode(b.id, { source: a.source }))
  expect(ops.elementBuildUp(doc, b.id)).toEqual({ following: false, reason: 'scripted' })
  doc.transact(local, (tx) => tx.updateNode(a.id, {}, ['source']))
  expect(doc.get(a.id)).toMatchObject({ section })
})

test('non-solid variants refuse layered links, direct sets and incompatible type edits without partial writes', () => {
  for (const wallType of ['curtain', 'railing']) {
    const doc = new ops.SceneDocument()
    const wall = WallNode.parse({ ...path, wallType })
    doc.transact(local, (tx) => tx.createNode(wall))
    const input = { bimClass: 'wall', shape: wall.shapeSource } as const
    const type = ops.defineElementType(doc, { ...input, layerSet: layers(0.3) }).node
    const blank = ops.defineElementType(doc, input).node
    const before = doc.snapshot()
    expect(() => ops.linkElementType(doc, wall.id, type.id)).toThrow(/layers/)
    expect(() => ops.overrideElementBuildUp(doc, wall.id, { layerSet: layers(0.2) })).toThrow(
      /layers/,
    )
    expect(() =>
      settleSceneEdit(before.nodes, { ...before.nodes, [wall.id]: { ...wall, typeId: type.id } }, [
        wall.id,
      ]),
    ).toThrow(/layers/)
    expect(doc.snapshot()).toEqual(before)
    ops.linkElementType(doc, wall.id, blank.id)
    expect(() => ops.updateElementType(doc, blank.id, { layerSet: layers(0.35) })).toThrow(/layers/)
  }
})

test('only recipes declaring layered construction accept a stack', () => {
  const doc = new ops.SceneDocument()
  for (const recipeId of ['pascal:box', 'example:custom']) {
    const shape = { kind: 'recipe', recipeId, version: 1 } as const
    expect(() =>
      ops.defineElementType(doc, { bimClass: 'plate', shape, layerSet: layers(0.3) }),
    ).toThrow(/layers/)
    const type = ops.defineElementType(doc, { bimClass: 'plate', shape }).node
    expect(() => ops.placeElement(doc, { typeId: type.id, layerSet: layers(0.3) })).toThrow(
      /layers/,
    )
  }
  const plate = ops.defineElementType(doc, {
    bimClass: 'plate',
    shape: { kind: 'recipe', recipeId: 'pascal:extruded-plate', version: 1 },
    layerSet: layers(0.2),
  }).node
  expect(
    ops.elementBuildUp(doc, ops.placeElement(doc, { typeId: plate.id }).node.id).layerSet,
  ).toEqual(layers(0.2))
})

test('editing member dimensions releases the section into a visible native shape or reports a conflict', () => {
  const doc = new ops.SceneDocument()
  const column = ColumnNode.parse({})
  const type = ops.defineElementType(doc, {
    bimClass: 'column',
    shape: column.shapeSource,
    profileSet: section,
  }).node
  doc.transact(local, (tx) => tx.createNode({ ...column, typeId: type.id }))
  const before = doc.snapshot()
  expect(() =>
    doc.transact(local, (tx) =>
      tx.updateNode(column.id, { section: { ...section, width: 0.3 }, width: 0.6 }),
    ),
  ).toThrow(/width/)
  expect(doc.snapshot()).toEqual(before)
  doc.transact(local, (tx) => tx.updateNode(column.id, { width: 0.32 }))
  expect(doc.get(column.id)).toMatchObject({ width: 0.32, depth: 0.2, crossSection: 'rectangular' })
  ops.overrideElementBuildUp(doc, column.id, { profileSet: null })
  doc.transact(local, (tx) => tx.updateNode(column.id, { radius: 0.16 }))
  expect(doc.get(column.id)).toMatchObject({ radius: 0.16, crossSection: 'round' })
})

test('adding layers to an empty shared definition is reversible without losing the previous assembly', () => {
  const doc = new ops.SceneDocument()
  const wall = WallNode.parse({ ...path, assembly: layers(0.13), thickness: 0.13 })
  const type = ops.defineElementType(doc, { bimClass: 'wall', shape: wall.shapeSource }).node
  doc.transact(local, (tx) => tx.createNode({ ...wall, typeId: type.id }))
  const before = doc.snapshot()
  ops.updateElementType(doc, type.id, { layerSet: layers(0.32) })
  expect(doc.get(wall.id)).toMatchObject({ thickness: 0.32 })
  doc.history.undo()
  expect(doc.snapshot()).toEqual(before)
  doc.history.redo()
  const reloaded = new ops.SceneDocument(JSON.parse(JSON.stringify(doc.snapshot())))
  ops.updateElementType(reloaded, type.id, { layerSet: null })
  expect(reloaded.get(wall.id)).toEqual(before.nodes[wall.id])
})
