import { expect, spyOn, test } from 'bun:test'
import { SceneDocument } from '../document/scene-document'
import { normalizeScene } from '../ingress/normalize-scene'
import { worldPoses } from '../procedural-items/world-pose'
import { nodeRegistry } from '../registry/registry'
import {
  BuildingNode,
  CabinetModuleNode,
  CabinetNode,
  ClassElementNode,
  ItemNode,
  LevelNode,
  RoofNode,
  RoofSegmentNode,
  RoofType,
  ShelfNode,
  SlabNode,
  WallNode,
} from '../schema'
import { SurfaceBinding } from '../schema/intent'
import { cloneLevelSubtree } from '../utils/clone-scene-graph'
import { authoredProjection, derivedParts, mergeAuthoredParts } from './derived'
import { resolveAll, settleIntentGraph } from './graph'
import { evaluateSurface, surfaceFeatures } from './surface-charts'
import { resolveNodeSurfacePose, resolveSurfacePose } from './surface-placement'

const local = { origin: 'local', history: 'record' } as const
function fixture() {
  const building = BuildingNode.parse({ id: 'building_b' })
  const level = LevelNode.parse({ id: 'level_l', parentId: building.id })
  const roof = RoofNode.parse({ id: 'roof_r', parentId: level.id })
  const host = RoofSegmentNode.parse({
    id: 'rseg_s',
    containedIn: level.id,
    parentId: roof.id,
    roofType: 'gable',
    width: 10,
    depth: 8,
    pitch: 30,
  })
  const follower = ClassElementNode.parse({
    id: 'pump_p',
    type: 'pump',
    parentId: level.id,
    containedIn: level.id,
    surfaceBinding: {
      target: host.id,
      feature: 'slope:front',
      u: 1,
      v: 2,
      offset: 0,
      pose: 'normal',
    },
  })
  const doc = new SceneDocument()
  doc.transact(local, (tx) =>
    tx.createNodes([building, level, roof, host, follower].map((node) => ({ node }))),
  )
  doc.history.clear()
  return { doc, host, follower, level }
}

test('a free-class element follows roof pitch, freezes on non-parent host deletion, and undoes once', () => {
  const { doc, host, follower } = fixture()
  const before = doc.get(follower.id) as typeof follower
  doc.transact(local, (tx) => tx.updateNode(host.id, { pitch: 45 }))
  const pitched = doc.get(follower.id) as typeof follower
  expect(pitched.position[1]).toBeGreaterThan(before.position[1])
  expect(pitched.rotation).not.toEqual(before.rotation)
  doc.history.undo()
  expect(doc.get(follower.id)).toEqual(before)
  doc.history.clear()
  doc.transact(local, (tx) => tx.deleteNode(host.id))
  const frozen = doc.get(follower.id) as typeof follower
  expect(frozen.surfaceBinding).toBeUndefined()
  expect(frozen.position).toEqual(before.position)
  expect(frozen.rotation).toEqual(before.rotation)
  doc.history.undo()
  expect(doc.get(host.id)).toEqual(host)
  expect(doc.get(follower.id)).toEqual(before)
  expect(doc.history.canUndo()).toBe(false)
})

test('surface pose is derived in projections and incoming component masks', () => {
  const { doc, follower } = fixture()
  const node = doc.get(follower.id)!
  expect(derivedParts(node)).toMatchObject({ position: ['x', 'y', 'z'], rotation: ['x', 'y', 'z'] })
  expect(authoredProjection(node).rotation).toEqual([0, 0, 0])
  expect(mergeAuthoredParts('rotation', [1, 2, 3], [9, 9, 9], derivedParts(node).rotation)).toEqual(
    [1, 2, 3],
  )
})

test('wall faces respect justification; slab top and shelf board ids are headless', () => {
  const wall = WallNode.parse({ start: [0, 0], end: [4, 0], thickness: 0.2, justification: 'a' })
  expect(evaluateSurface(wall, 'a', 2, 1).position).toEqual([2, 1, 0.2])
  expect(evaluateSurface(wall, 'b', 2, 1).position).toEqual([2, 1, 0])
  const slab = SlabNode.parse({
    elevation: 0.8,
    polygon: [
      [0, 0],
      [4, 0],
      [4, 4],
      [0, 4],
    ],
  })
  expect(evaluateSurface(slab, 'top', 2, 3).position).toEqual([2, 0.8, 3])
  const shelf = ShelfNode.parse({
    rows: 2,
    height: 1,
    boardIds: ['low', 'high', 'c', 'd', 'e', 'f', 'g', 'h'],
  })
  expect(surfaceFeatures(shelf)).toEqual(['board:low', 'board:high'])
  expect(evaluateSurface(shelf, 'board:high', 0, 0).position[1]).toBeCloseTo(1 + shelf.thickness)
  expect(() => evaluateSurface(shelf, 'row:1', 0, 0)).toThrow()
})

test('surface binding validates coordinates and refuses contradictory pose owners', () => {
  expect(
    SurfaceBinding.safeParse({ target: 'x', feature: 'top', u: NaN, v: 0, pose: 'normal' }).success,
  ).toBe(false)
  const { doc, follower, level } = fixture()
  expect(() =>
    doc.transact(local, (tx) =>
      tx.updateNode(follower.id, { base: { target: level.id, offset: 0 } }),
    ),
  ).toThrow('pose ownership')
})

test('pure graph settlement reposes followers when any host field changes', () => {
  const { doc, host, follower } = fixture()
  const nodes = doc.view().nodes
  const before = resolveAll(nodes)
  const result = settleIntentGraph(
    before,
    { ...before, [host.id]: { ...host, position: [2, 3, 4] } },
    [host.id],
  )
  expect((result.nodes[follower.id] as typeof follower).position).not.toEqual(
    (before[follower.id] as typeof follower).position,
  )
})

test('copy remaps internal surface hosts and malformed ingress quarantines the follower', () => {
  const { doc, host, follower, level } = fixture()
  const copy = cloneLevelSubtree(doc.snapshot().nodes, level.id)
  const cloned = copy.clonedNodes.find(
    (node) => node.id === copy.idMap.get(follower.id),
  ) as typeof follower
  expect(cloned.surfaceBinding?.target).toBe(copy.idMap.get(host.id))
  const snapshot = doc.snapshot()
  const normalized = normalizeScene(
    {
      ...snapshot,
      familyVersions: { ...snapshot.familyVersions, element: 5 },
      nodes: {
        ...snapshot.nodes,
        [follower.id]: { ...follower, surfaceBinding: { ...follower.surfaceBinding!, u: NaN } },
      },
    },
    { strict: false },
  )
  expect(normalized.scene.nodes[follower.id]).toBeUndefined()
  expect(normalized.scene.quarantine?.nodes[follower.id]).toBeDefined()
})

test('vertical binding preserves authored yaw while deriving tilt and position', () => {
  const { doc, host, level } = fixture()
  const shelf = ShelfNode.parse({
    parentId: level.id,
    rotation: [0, 0.7, 0],
    surfaceBinding: {
      target: host.id,
      feature: 'slope:front',
      u: 1,
      v: 1,
      offset: 0,
      pose: 'vertical',
    },
  })
  doc.transact(local, (tx) => tx.createNode(shelf))
  const rotation = (doc.get(shelf.id) as typeof shelf).rotation
  expect(rotation[0]).toBeCloseTo(0)
  expect(rotation[1]).toBeCloseTo(0.7)
  expect(rotation[2]).toBeCloseTo(0)
  expect(derivedParts(shelf).rotation).toEqual(['x', 'z'])
  doc.transact(local, (tx) => tx.updateNode(host.id, { pitch: 45 }))
  expect((doc.get(shelf.id) as typeof shelf).rotation[1]).toBe(0.7)
})

test('roof role names stay finite and stable through pitch changes for every roof type', () => {
  for (const roofType of RoofType.options) {
    const host = RoofSegmentNode.parse({ roofType, pitch: 30 })
    const features = surfaceFeatures(host)
    expect(features.length).toBeGreaterThan(0)
    expect(new Set(features).size).toBe(features.length)
    for (const pitch of [0, 15, 45]) {
      const changed = { ...host, pitch }
      expect(surfaceFeatures(changed)).toEqual(features)
      for (const feature of features)
        expect(evaluateSurface(changed, feature, 0.25, 0.25).position.every(Number.isFinite)).toBe(
          true,
        )
    }
  }
})

test('authored surface rotation changes orientation and survives later host pitch edits', () => {
  const { doc, host, follower } = fixture()
  const before = (doc.get(follower.id) as typeof follower).rotation
  doc.transact(local, (tx) => tx.updateNode(follower.id, { surfaceRotation: Math.PI / 4 }))
  const turned = doc.get(follower.id) as typeof follower
  expect(turned.rotation).not.toEqual(before)
  doc.transact(local, (tx) => tx.updateNode(host.id, { pitch: 45 }))
  expect((doc.get(follower.id) as typeof follower).surfaceRotation).toBe(Math.PI / 4)
})

test('removing a shelf board freezes its follower and restores the binding on undo', () => {
  const { doc, level } = fixture()
  const shelf = ShelfNode.parse({ parentId: level.id, rows: 2 })
  const book = ClassElementNode.parse({
    id: 'furniture_book',
    type: 'furniture',
    parentId: level.id,
    containedIn: level.id,
    surfaceBinding: { target: shelf.id, feature: 'board:board-2', u: 0, v: 0, pose: 'vertical' },
  })
  doc.transact(local, (tx) => tx.createNodes([{ node: shelf }, { node: book }]))
  const before = doc.get(book.id) as typeof book
  doc.history.clear()
  doc.transact(local, (tx) => tx.updateNode(shelf.id, { rows: 1 }))
  expect((doc.get(book.id) as typeof book).surfaceBinding).toBeUndefined()
  expect((doc.get(book.id) as typeof book).position).toEqual(before.position)
  doc.history.undo()
  expect(doc.get(book.id)).toEqual(before)
  expect(doc.history.canUndo()).toBe(false)
})

test('bound shelf surfaces resolve without consulting the node registry', () => {
  const level = LevelNode.parse({})
  const shelf = ShelfNode.parse({ parentId: level.id, position: [2, 0, 3] })
  const nodes = { [level.id]: level, [shelf.id]: shelf }
  const binding = SurfaceBinding.parse({
    target: shelf.id,
    feature: 'board:board-1',
    u: 0.2,
    v: 0.1,
    pose: 'normal',
  })
  const expected = resolveSurfacePose(binding, level.id, nodes)
  const lookup = spyOn(nodeRegistry, 'get').mockImplementation(() => {
    throw new Error('Registry accessed')
  })
  try {
    expect(resolveSurfacePose(binding, level.id, nodes)).toEqual(expected)
  } finally {
    lookup.mockRestore()
  }
})

test('countertop bindings share span identity, follow module height, copy and freeze on span deletion', () => {
  const { doc, level } = fixture()
  const cabinet = CabinetNode.parse({ parentId: level.id, withCountertop: true })
  const module = CabinetModuleNode.parse({ parentId: cabinet.id, position: [0, 0.1, 0] })
  cabinet.children = [module.id]
  const feature = `countertop:${module.id}`
  const book = ClassElementNode.parse({
    id: 'furniture_counter',
    type: 'furniture',
    parentId: level.id,
    containedIn: level.id,
    surfaceBinding: { target: cabinet.id, feature, u: 0.1, v: 0.2, pose: 'vertical' },
  })
  doc.transact(local, (tx) => tx.createNodes([cabinet, module, book].map((node) => ({ node }))))
  const before = doc.get(book.id) as typeof book
  doc.transact(local, (tx) =>
    tx.updateNode(module.id, { carcassHeight: module.carcassHeight + 0.2 }),
  )
  expect((doc.get(book.id) as typeof book).position[1] - before.position[1]).toBeCloseTo(0.2)
  const copy = cloneLevelSubtree(doc.snapshot().nodes, level.id)
  const copied = copy.clonedNodes.find((node) => node.id === copy.idMap.get(book.id)) as typeof book
  expect(copied.surfaceBinding?.target).toBe(copy.idMap.get(cabinet.id))
  expect(copied.surfaceBinding?.feature).toBe(`countertop:${copy.idMap.get(module.id)}`)
  doc.history.clear()
  const placed = doc.get(book.id) as typeof book
  doc.transact(local, (tx) => tx.deleteNode(module.id))
  expect((doc.get(book.id) as typeof book).surfaceBinding).toBeUndefined()
  expect((doc.get(book.id) as typeof book).position).toEqual(placed.position)
  doc.history.undo()
  expect(doc.get(book.id)).toEqual(placed)
})

test('a frozen shelf stays at its world height above another elevated floor', () => {
  const { doc, host, level } = fixture()
  const slab = SlabNode.parse({
    parentId: level.id,
    elevation: 0.8,
    polygon: [
      [-10, -10],
      [10, -10],
      [10, 10],
      [-10, 10],
    ],
  })
  const shelf = ShelfNode.parse({
    parentId: level.id,
    surfaceBinding: {
      target: host.id,
      feature: 'slope:front',
      u: 1,
      v: 1,
      offset: 0.2,
      pose: 'vertical',
    },
  })
  doc.transact(local, (tx) => {
    tx.createNode(slab)
    tx.createNode(shelf)
  })
  const before = worldPoses(doc.view().nodes, { builtinOnly: true }).pose(shelf.id)!.position
  doc.transact(local, (tx) => tx.deleteNode(host.id))
  const frozen = worldPoses(doc.view().nodes, { builtinOnly: true }).pose(shelf.id)!.position
  // Freezing goes world → local → world, so the last bit can differ between platforms.
  for (const [axis, value] of frozen.entries()) expect(value).toBeCloseTo(before[axis]!, 9)
  expect((doc.get(shelf.id) as ShelfNode).surfaceBinding).toBeUndefined()
  doc.history.undo()
  expect(worldPoses(doc.view().nodes, { builtinOnly: true }).pose(shelf.id)!.position).toEqual(
    before,
  )
  expect((doc.get(shelf.id) as ShelfNode).surfaceBinding?.target).toBe(host.id)
})

test('vertical wall item preserves authored yaw, normal wall item faces the wall normal', () => {
  const wall = WallNode.parse({ start: [0, 0], end: [4, 0], thickness: 0.2, justification: 'a' })
  const item = ItemNode.parse({
    rotation: [0, 0.7, 0],
    asset: { id: 'shelf', category: 'cabinet', name: 'Shelf', src: 'asset://shelf', thumbnail: '' },
  })
  const binding = SurfaceBinding.parse({
    target: wall.id,
    feature: 'a',
    u: 2,
    v: 1,
    pose: 'vertical',
  })
  const nodes = { [wall.id]: wall }
  const vertical = resolveNodeSurfacePose(item, binding, null, nodes)
  expect(vertical.position).toEqual([2, 1, 0.2])
  expect(vertical.rotation).toEqual([0, 0.7, 0])
  const normal = resolveNodeSurfacePose(item, { ...binding, pose: 'normal' }, null, nodes)
  expect(normal.rotation).not.toEqual(vertical.rotation)
})

test('a wall fixture with a baked facing keeps its local yaw through a wall turn and undo', () => {
  const wall = WallNode.parse({ id: 'wall_host', start: [1, 1], end: [1, 5], thickness: 0.2 })
  const item = ItemNode.parse({
    id: 'item_mirror',
    asset: {
      id: 'mirror',
      category: 'furniture',
      name: 'Mirror',
      src: 'asset://mirror',
      thumbnail: '',
    },
    surfaceBinding: {
      target: wall.id,
      feature: 'b',
      u: 2,
      v: 1,
      pose: 'normal',
      wallYaw: -Math.PI / 2,
    },
  })
  const doc = new SceneDocument()
  doc.transact(local, (tx) => tx.createNodes([{ node: wall }, { node: item }]))
  doc.history.clear()
  const read = () => doc.get(item.id) as ItemNode
  expect(read().surfaceBinding?.wallYaw).toBe(-Math.PI / 2)
  expect(read().rotation).toEqual([0, 0, 0])
  doc.transact(local, (tx) => tx.updateNode(wall.id, { start: [4, 3], end: [8, 3] }))
  expect(read().rotation[1]).toBeCloseTo(Math.PI / 2, 10)
  expect(read().position[0]).toBeCloseTo(6, 10)
  expect(read().position[2]).toBeCloseTo(2.9, 10)
  doc.history.undo()
  expect(read().rotation).toEqual([0, 0, 0])
  doc.history.redo()
  expect(read().rotation[1]).toBeCloseTo(Math.PI / 2, 10)
})
