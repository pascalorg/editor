import { expect, spyOn, test } from 'bun:test'
import { multiLevelWallFixture } from '../../../../fixtures/multi-level-wall'
import { DocumentIndexes } from '../document/indexes'
import { SceneDocument } from '../document/scene-document'
import { spatialGridManager } from '../hooks/spatial-grid/spatial-grid-manager'
import {
  initSpatialGridSync,
  markCoveringDependentsBelow,
  markLevelHeightDependents,
} from '../hooks/spatial-grid/spatial-grid-sync'
import { normalizeScene, upgradeFamilies } from '../ingress/normalize-scene'
import { previewLevelWalls } from '../lib/__fixtures__/preview-level-walls'
import {
  getOpeningFloorDatum,
  getOpeningFloorTarget,
  getOpeningWallPlacement,
  wallSupportForNodes,
} from '../lib/opening-floor-datum'
import { roomWallInputs } from '../lib/room-wall-inputs'
import {
  initSpaceDetectionSync,
  type Space,
  structureLevelsForChange,
} from '../lib/space-detection'
import { reconcileSceneStructure } from '../lib/structure-reconcile'
import { createTerrainField } from '../lib/terrain-field'
import { commitTerrainField } from '../lib/terrain-source-persisted'
import { wallThroughCuts } from '../lib/wall-through-cuts'
import { cloneNodesInto } from '../registry/subtree'
import { indexedNodeRecord } from '../runtime/node-queries'
import { editRecord } from '../runtime/record-edits'
import {
  type AnyNode,
  BuildingNode,
  ColumnNode,
  type DoorNode,
  LevelNode,
  SiteNode,
  SlabNode,
  WallNode,
  ZoneNode,
} from '../schema'
import { getLevelElevations, getWallPlaneTop, getWallTop } from '../services/storey'
import { createSceneEnvironment } from '../store/scene-environment'
import useScene, { createSceneStore } from '../store/use-scene'
import { getSlabSupportMetrics, resetSlabSupportMetrics } from '../systems/slab/slab-support'
import * as levelMiters from '../systems/wall/level-miter-cache'
import { resolveWallTop, wallFollowsStorey } from '../systems/wall/wall-top'
import { cloneSceneGraph } from '../utils/clone-scene-graph'
import { authoredProjection, derivedParts } from './derived'
import { intentReader, resolveAll, settleIntentGraph } from './graph'
import { levelBoundaries, verticalLevelIndexes } from './level-index'
import { resolveIntentSteps } from './resolver'
import { verticalMembership } from './vertical-levels'

const local = { origin: 'local', history: 'record' } as const

test('the storey lists tell where a wall begins and ends, also after its floor has moved', () => {
  const { doc, slabs, walls } = multiLevelWallFixture()
  const envelope = () => {
    const { baseY, topY } = verticalLevelIndexes(doc.retainedView().nodes).members.get(
      walls[0]!.id,
    )!
    return { baseY, topY }
  }
  expect(envelope()).toEqual({ baseY: 0, topY: 9 })
  doc.transact(local, (tx) => tx.updateNode(slabs[0]!.id, { floorHeight: 0.4, elevation: 0.4 }))
  const nodes = doc.retainedView().nodes
  const { baseY, topY } = verticalMembership(nodes[walls[0]!.id]!, nodes)!
  expect(envelope()).toEqual({ baseY, topY })
  expect(baseY).toBeCloseTo(0.4)
  const { members } = verticalLevelIndexes(nodes)
  expect([...members].map(([id, { topY }]) => [id, topY])).toEqual(
    [...members.keys()].map((id) => [id, verticalMembership(nodes[id]!, nodes)!.topY]),
  )
})

test('a storey list read once stays what it was when the draft it was read from goes on', () => {
  const { doc, levels, walls } = multiLevelWallFixture()
  const id = walls[0]!.id
  const draft = editRecord(doc.retainedView().nodes) as Record<string, AnyNode>
  const crossing = { ...walls[0]!, top: undefined, height: 4 }
  draft[id] = crossing
  const [read, unread] = [0, 1].map(() => verticalLevelIndexes(draft).members.get(id)!)
  const first = { ...read! }
  expect(first.crossed).toEqual([levels[1]!.id])
  draft[id] = { ...crossing, height: 2.5 }
  expect(read!.topY).toBe(first.topY)
  expect({ ...unread! }).toEqual(first)
  const kept = verticalLevelIndexes(doc.retainedView().nodes).members.get(id)!
  delete draft[id]
  expect(unread!.baseY).toBe(first.baseY)
  expect(verticalLevelIndexes(draft).members.get(id)).toBeUndefined()
  expect(kept.topY).toBe(9)
})

test('terrain base plates resolve wall bindings with the complete support scene', () => {
  const { doc, building, levels, slabs, walls } = multiLevelWallFixture()
  const snapshot = doc.snapshot()
  const terrain = createTerrainField({ spacing: 8, cols: 3, rows: 3 })
  terrain.heights.fill(100)
  const site = SiteNode.parse({ terrain: commitTerrainField(terrain), children: [building.id] })
  const zone = ZoneNode.parse({
    parentId: levels[0]!.id,
    name: 'Room',
    spaceRole: 'room',
    polygon: slabs[0]!.polygon,
    boundaryWallIds: walls.map((wall) => wall.id),
  })
  const nodes: Record<string, AnyNode> = {
    ...snapshot.nodes,
    [site.id]: site,
    [building.id]: { ...snapshot.nodes[building.id], parentId: site.id } as AnyNode,
    [zone.id]: zone,
    [levels[0]!.id]: {
      ...snapshot.nodes[levels[0]!.id],
      children: [...(snapshot.nodes[levels[0]!.id] as LevelNode).children, zone.id],
    } as AnyNode,
    [slabs[0]!.id]: {
      ...slabs[0]!,
      plateRole: 'base',
      boundary: 'auto',
      floorHeight: 1.05,
      elevation: 1.05,
      zoneIds: [zone.id],
    },
  }
  for (const wall of walls) nodes[wall.id] = { ...nodes[wall.id], top: wall.top } as WallNode
  const reader = intentReader(nodes)
  const support = indexedNodeRecord(reader.get, reader.byKind, reader.ids)
  const steps = resolveIntentSteps(
    reader,
    walls.map((wall) => wall.id),
  )
  let step = steps.next()
  while (!step.done) step = steps.next()
  const expectedBase = wallSupportForNodes(nodes[walls[0]!.id] as WallNode, nodes).elevation
  expect(expectedBase).toBeCloseTo(1.05)
  expect(step.value.find((patch) => patch.id === walls[0]!.id)?.data).toMatchObject({
    top: { value: 9 },
    height: 9 - expectedBase,
  })
  expect(getLevelElevations(support)).toEqual(getLevelElevations(nodes))
  expect(getLevelElevations(nodes).get(levels[2]!.id)?.baseY).toBeCloseTo(6)
  const loaded = new SceneDocument({ ...snapshot, nodes, rootNodeIds: [site.id] })
  expect(getLevelElevations(support)).toEqual(getLevelElevations(loaded.retainedView().nodes))
  expect(loaded.retainedView().nodes[walls[0]!.id]).toMatchObject({
    top: { value: 9 },
    height: 9 - expectedBase,
  })
  expect(resolveAll(nodes)).toEqual(loaded.snapshot().nodes)
  const changed = { ...nodes, [levels[1]!.id]: { ...nodes[levels[1]!.id], height: 4 } as AnyNode }
  const settled = settleIntentGraph(nodes, changed, [levels[1]!.id]).nodes
  expect(settled[walls[0]!.id]).toMatchObject({
    top: { value: 10 },
    height: 10 - expectedBase,
  })
  loaded.transact(local, (tx) => tx.updateNode(levels[1]!.id, { height: 4 }))
  expect(loaded.snapshot().nodes).toEqual(settled)
})

test('level 1 to 3 wall follows both lower heights; one-step undo and unchanged reload', () => {
  const { doc, levels, walls } = multiLevelWallFixture()
  doc.load(normalizeScene(doc.snapshot(), { strict: true }).scene)
  doc.history.clear()
  const before = doc.snapshot()
  expect((doc.get(walls[0]!.id) as WallNode).height).toBe(9)
  for (const level of levels.slice(0, 2)) {
    doc.transact(local, (tx) => tx.updateNode(level.id, { height: 4 }))
    const wall = doc.get(walls[0]!.id) as WallNode
    expect(wall.height).toBe(10)
    expect(wall.top?.value).toBe(10)
    expect(derivedParts(wall)).toEqual({ top: ['value'], height: ['*'] })
    expect(authoredProjection(wall)).not.toHaveProperty('height')
    const saved = doc.snapshot()
    const loaded = new SceneDocument(
      normalizeScene(JSON.parse(JSON.stringify(saved)), { strict: true }).scene,
    )
    expect(loaded.snapshot().nodes).toEqual(saved.nodes)
    doc.history.undo()
    expect(doc.snapshot().nodes).toEqual(before.nodes)
    expect(doc.history.canUndo()).toBe(false)
    doc.history.clear()
  }
})

test('a wall base binding follows the target, survives reload and restores on undo', () => {
  const { doc, levels, walls } = multiLevelWallFixture()
  const id = walls[0]!.id
  doc.transact(local, (tx) =>
    tx.updateNode(id, { base: { target: levels[0]!.id, feature: 'top', offset: 0.25 } }),
  )
  const elevation = () =>
    wallSupportForNodes(doc.get(id) as WallNode, doc.retainedView().nodes).elevation
  expect(elevation()).toBeCloseTo(3.25)
  doc.transact(local, (tx) => tx.updateNode(levels[0]!.id, { height: 4 }))
  expect(elevation()).toBeCloseTo(4.25)
  const saved = normalizeScene(JSON.parse(JSON.stringify(doc.snapshot())), { strict: true }).scene
  expect(saved.nodes[id]).toMatchObject({ base: { value: 4.25 } })
  doc.history.undo()
  expect(elevation()).toBeCloseTo(3.25)
})

test('bound wall skips storey-follow even at equal height; elected base and slab clamp stay distinct', () => {
  const { doc, levels, slabs, walls } = multiLevelWallFixture()
  const id = walls[0]!.id
  doc.transact(local, (tx) =>
    tx.updateNode(id, { top: { target: levels[0]!.id, feature: 'top', offset: 0 } }),
  )
  let wall = doc.get(id) as WallNode
  expect(wall.height).toBe(3)
  expect(wallFollowsStorey(wall, 3)).toBe(false)
  doc.transact(local, (tx) =>
    tx.updateNode(id, { top: { target: levels[2]!.id, feature: 'elevation', offset: -0.1 } }),
  )
  wall = doc.get(id) as WallNode
  expect(wall.height).toBeCloseTo(5.9)
  expect(getWallPlaneTop(wall, levels[0]!.id, doc.snapshot().nodes)).toBeCloseTo(5.8)
  expect(getWallTop(wall, levels[0]!.id, doc.snapshot().nodes, 0, 0)).toBeCloseTo(5.8)
  expect(wallThroughCuts(slabs[2]!, doc.snapshot().nodes)).toHaveLength(3)
  const dirty = new Set<string>()
  markCoveringDependentsBelow(levels[2]!.id, doc.snapshot().nodes, (id) => dirty.add(id))
  expect(dirty.has(id)).toBe(true)
  doc.transact(local, (tx) => tx.updateNode(slabs[2]!.id, { thickness: 0.5 }))
  expect(getWallPlaneTop(doc.get(id) as WallNode, levels[0]!.id, doc.snapshot().nodes)).toBeCloseTo(
    5.5,
  )
  expect((doc.get(id) as WallNode).height).toBeCloseTo(5.9)
  doc.transact(local, (tx) => tx.updateNode(slabs[0]!.id, { elevation: 0.1 }))
  expect((doc.get(id) as WallNode).height).toBeCloseTo(5.8)
})

test('crossed levels bound rooms and daylight keeps upper hosted openings in world height', () => {
  const { doc, levels, walls } = multiLevelWallFixture()
  const nodes = doc.snapshot().nodes
  const indexes = verticalLevelIndexes(nodes)
  expect(indexes.members.get(walls[0]!.id)?.crossed).toEqual(levels.slice(1).map((l) => l.id))
  let serial = 0
  const result = reconcileSceneStructure({ nodes, mintId: (kind) => `${kind}_multi${serial++}` })
  for (const level of levels) {
    expect(levelBoundaries(nodes, level.id).filter((n) => n.type === 'wall')).toHaveLength(4)
    expect(
      Object.values(result.nodes).filter((n) => n.type === 'zone' && n.parentId === level.id),
    ).toHaveLength(1)
    const inputs = roomWallInputs(nodes, level.id)
    expect(inputs).toHaveLength(4)
    expect(
      inputs.find((n) => n.id === walls[0]!.id)?.openings.map((o) => [o.sill, o.head]),
    ).toEqual([
      [3, 5],
      [6, 8],
    ])
    expect(
      inputs
        .find((n) => n.id === walls[2]!.id)
        ?.openings.map((o) => [o.sill, Number(o.head.toFixed(5))]),
    ).toEqual([
      [4, 5.2],
      [7, 8.2],
    ])
  }
  const before = doc.retainedView().nodes
  doc.transact(local, (tx) => tx.updateNode(walls[0]!.id, { start: [-1, 0] }))
  expect(structureLevelsForChange(before, doc.retainedView().nodes).sort()).toEqual(
    levels.map((l) => l.id).sort(),
  )
})

test('parapet cuts the floor and bounds its terrace; boundingLevels threshold is 0.35 m', () => {
  const { doc, walls, levels, slabs } = multiLevelWallFixture()
  for (const height of [1.1, 0.35, 0.349, 0.2, 0.001, 0]) {
    doc.transact(local, (tx) => {
      for (const wall of walls)
        tx.updateNode(wall.id, {
          top: { target: levels[1]!.id, feature: 'elevation', offset: height },
        })
    })
    const nodes = doc.retainedView().nodes
    const indexes = verticalLevelIndexes(nodes)
    expect(indexes.crossedLevels.get(levels[1]!.id)?.size ?? 0).toBe(height > 0.001 ? 4 : 0)
    expect(indexes.boundingLevels.get(levels[1]!.id)?.size ?? 0).toBe(height >= 0.35 ? 4 : 0)
    expect(wallThroughCuts(slabs[1]!, nodes)).toHaveLength(height > 0.001 ? 4 : 0)
    let serial = 0
    const result = reconcileSceneStructure({
      nodes,
      levelIds: [levels[1]!.id],
      mintId: (kind) => `${kind}_parapet${serial++}`,
    })
    expect(
      Object.values(result.nodes).filter((n) => n.type === 'zone' && n.parentId === levels[1]!.id),
    ).toHaveLength(height >= 0.35 ? 1 : 0)
  }
})

test('DocumentIndexes maintain memberships across updates and deletion without rewriting other buckets', () => {
  const { doc, walls, levels } = multiLevelWallFixture()
  const map = new Map(Object.entries(doc.snapshot().nodes))
  const index = new DocumentIndexes(map)
  for (const node of map.values()) index.node(undefined, node)
  expect(index.crossedLevels.get(levels[1]!.id)?.size).toBe(4)
  const previous = map.get(walls[0]!.id) as WallNode
  const next = { ...previous, top: { ...previous.top!, value: 3.2 }, height: 3.2 }
  map.set(next.id, next)
  index.node(previous, next)
  expect(index.boundingLevels.get(levels[1]!.id)?.has(next.id) ?? false).toBe(false)
  expect(index.crossedLevels.get(levels[2]!.id)?.has(next.id) ?? false).toBe(false)
  map.delete(next.id)
  index.node(next, undefined)
  expect(index.crossedLevels.get(levels[1]!.id)?.has(next.id) ?? false).toBe(false)
  expect(index.topLevel.get(levels[1]!.id)?.has(next.id) ?? false).toBe(false)
})

test('wall v11 upgrade is identity, never infers a binding; target deletion freezes the mirror', () => {
  const { doc, walls, levels } = multiLevelWallFixture()
  doc.transact(local, (tx) => tx.updateNode(walls[0]!.id, {}, ['top']))
  const source = {
    ...doc.snapshot(),
    familyVersions: { ...doc.snapshot().familyVersions, wall: 10 },
  }
  const upgraded = upgradeFamilies(source)
  expect(upgraded.nodes).toEqual(source.nodes)
  expect((upgraded.nodes[walls[0]!.id] as WallNode).top).toBeUndefined()
  expect(upgraded.familyVersions?.wall).toBe(13)
  doc.transact(local, (tx) => tx.deleteNode(levels[2]!.id))
  const frozen = doc.get(walls[1]!.id) as WallNode
  expect(frozen.top).toBeUndefined()
  expect(frozen.height).toBe(9)
})

test('live room topology includes crossed walls on load, edit and one-step undo', () => {
  const { doc, levels, walls } = multiLevelWallFixture()
  const store = createSceneStore(createSceneEnvironment('multi-level rooms'))
  const source = doc.snapshot()
  store.getState().setScene(source.nodes, source.rootNodeIds, source)
  let spaces: Record<string, Space> = {}
  const stop = initSpaceDetectionSync(store, {
    getState: () => ({
      spaces,
      setSpaces: (value: typeof spaces) => {
        spaces = value
      },
    }),
  })
  try {
    expect(
      Object.values(spaces)
        .map((s) => s.levelId)
        .sort(),
    ).toEqual(levels.map((l) => l.id).sort())
    store.temporal.getState().clear()
    const before = store.document.snapshot()
    store.getState().updateNodes(
      walls.map((wall) => ({
        id: wall.id,
        data: { top: { target: levels[1]!.id, feature: 'elevation', offset: 0.2 } },
      })),
    )
    expect(Object.values(spaces).map((s) => s.levelId)).toEqual([levels[0]!.id])
    store.temporal.getState().undo()
    expect(
      Object.values(spaces)
        .map((s) => s.levelId)
        .sort(),
    ).toEqual(levels.map((l) => l.id).sort())
    expect(store.document.snapshot().nodes).toEqual(before.nodes)
    expect(store.document.history.canUndo()).toBe(false)
  } finally {
    stop()
  }
})

test('bound tops ignore storey and unresolved draft clamps; base slabs never cover them', () => {
  const { doc, walls, levels, slabs } = multiLevelWallFixture()
  let wall = doc.get(walls[0]!.id) as WallNode
  expect(resolveWallTop(wall, 3, 0)).toBe(9)
  expect(resolveWallTop({ ...wall, top: { ...wall.top!, value: undefined } }, 3, 0)).toBe(9)
  expect(
    getWallTop(
      { ...wall, top: { ...wall.top!, value: undefined } },
      levels[0]!.id,
      doc.retainedView().nodes,
      0,
      0,
    ),
  ).toBe(9)
  doc.transact(local, (tx) => {
    tx.updateNode(slabs[0]!.id, { elevation: 1, thickness: 1 })
    tx.updateNode(wall.id, {
      supportSlabId: 'ground',
      top: { target: levels[0]!.id, feature: 'elevation', offset: 0.5 },
    })
  })
  wall = doc.get(wall.id) as WallNode
  expect(getWallTop(wall, levels[0]!.id, doc.retainedView().nodes, 0, 0)).toBe(0.5)
})

test('SceneDocument vertical indexes track level offsets, intermediate heights, removal and history', () => {
  const { doc, walls, levels } = multiLevelWallFixture()
  doc.transact(local, (tx) =>
    tx.updateNode(walls[0]!.id, {
      top: { target: levels[0]!.id, feature: 'elevation', offset: 6.4 },
    }),
  )
  const initial = doc.retainedView().nodes
  expect(verticalLevelIndexes(initial).boundingLevels.get(levels[2]!.id)?.has(walls[0]!.id)).toBe(
    true,
  )
  doc.transact(local, (tx) => tx.updateNode(levels[1]!.id, { height: 3.2 }))
  const after = doc.retainedView().nodes
  expect(
    verticalLevelIndexes(after).boundingLevels.get(levels[2]!.id)?.has(walls[0]!.id) ?? false,
  ).toBe(false)
  expect(verticalLevelIndexes(initial).boundingLevels.get(levels[2]!.id)?.has(walls[0]!.id)).toBe(
    true,
  )
  const dirty = new Set<string>()
  markLevelHeightDependents(doc.get(levels[1]!.id) as never, after, (id) => dirty.add(id))
  expect(dirty.has(walls[0]!.id)).toBe(true)
  doc.history.undo()
  expect(
    verticalLevelIndexes(doc.retainedView().nodes)
      .boundingLevels.get(levels[2]!.id)
      ?.has(walls[0]!.id),
  ).toBe(true)
  doc.transact(local, (tx) => tx.updateNode(levels[1]!.id, { baseElevation: 0.3 }))
  expect(
    verticalLevelIndexes(doc.retainedView().nodes)
      .boundingLevels.get(levels[2]!.id)
      ?.has(walls[0]!.id) ?? false,
  ).toBe(false)
  doc.transact(local, (tx) => tx.deleteNode(walls[0]!.id))
  expect(verticalLevelIndexes(doc.retainedView().nodes).members.has(walls[0]!.id)).toBe(false)
})

test('legacy levels linked by building children keep their stack and hosted children', () => {
  const { doc, walls, levels, building, openings } = multiLevelWallFixture()
  const snapshot = doc.snapshot()
  const nodes = { ...snapshot.nodes }
  for (const level of levels) nodes[level.id] = { ...nodes[level.id], parentId: null } as AnyNode
  const otherLevel = LevelNode.parse({ level: 0, height: 20 })
  const otherBuilding = BuildingNode.parse({ children: [otherLevel.id] })
  nodes[otherLevel.id] = otherLevel
  nodes[otherBuilding.id] = otherBuilding
  const loaded = new SceneDocument({
    ...snapshot,
    nodes,
    rootNodeIds: [...snapshot.rootNodeIds, otherBuilding.id],
  })
  expect(loaded.get(building.id)?.children).toEqual(levels.map((l) => l.id))
  expect(loaded.get(walls[0]!.id)?.children).toContain(openings[0]!.id)
  const index = (loaded as unknown as { indexes: DocumentIndexes }).indexes
  expect(index.crossedLevels.get(levels[1]!.id)?.size).toBe(4)
  expect(index.boundingLevels.get(levels[2]!.id)?.size).toBe(4)
  expect(index.topLevel.get(levels[2]!.id)?.size).toBe(4)
  const before = loaded.retainedView().nodes
  expect(verticalLevelIndexes(before).boundingLevels.get(levels[2]!.id)?.size).toBe(4)
  loaded.transact(local, (tx) => tx.updateNode(levels[1]!.id, { height: 4 }))
  expect((loaded.get(walls[0]!.id) as WallNode).height).toBe(10)
  expect(index.boundingLevels.get(levels[2]!.id)?.size).toBe(4)
  expect(index.topLevel.get(levels[2]!.id)?.size).toBe(4)
  expect(
    verticalLevelIndexes(loaded.retainedView().nodes).boundingLevels.get(levels[2]!.id)?.size,
  ).toBe(4)
  loaded.transact(local, (tx) =>
    tx.updateNode(walls[0]!.id, {
      top: { target: levels[0]!.id, feature: 'elevation', offset: 7.4 },
    }),
  )
  expect(
    verticalLevelIndexes(loaded.retainedView().nodes)
      .boundingLevels.get(levels[2]!.id)
      ?.has(walls[0]!.id),
  ).toBe(true)
  loaded.transact(local, (tx) => tx.updateNode(levels[1]!.id, { height: 4.2 }))
  expect(index.boundingLevels.get(levels[2]!.id)?.has(walls[0]!.id) ?? false).toBe(false)
  loaded.history.undo()
  expect(index.boundingLevels.get(levels[2]!.id)?.has(walls[0]!.id)).toBe(true)
  loaded.history.redo()
  expect(
    verticalLevelIndexes(loaded.retainedView().nodes)
      .boundingLevels.get(levels[2]!.id)
      ?.has(walls[0]!.id) ?? false,
  ).toBe(false)
})

test('wall top copy remaps internal targets, keeps local targets and freezes foreign targets', () => {
  const { doc, walls, levels } = multiLevelWallFixture()
  const snapshot = doc.snapshot()
  const cloned = cloneSceneGraph(snapshot)
  const clonedTop = Object.values(cloned.nodes).find((n) => n.type === 'level' && n.level === 2)!
  const copiedWalls = Object.values(cloned.nodes).filter((n): n is WallNode => n.type === 'wall')
  expect(copiedWalls).toHaveLength(4)
  for (const wall of copiedWalls) expect(wall.top?.target).toBe(clonedTop.id)
  const source = doc.get(walls[0]!.id) as WallNode
  const localCopy = cloneNodesInto([source], { rootId: source.id, parentId: levels[1]!.id }, (id) =>
    doc.get(id),
  ).nodes[0] as WallNode
  expect(localCopy.top?.target).toBe(levels[2]!.id)
  const other = BuildingNode.parse({})
  doc.transact(local, (tx) => tx.createNode(other))
  const foreign = cloneNodesInto([source], { rootId: source.id, parentId: other.id }, (id) =>
    doc.get(id),
  ).nodes[0] as WallNode
  expect(foreign.top).toBeUndefined()
  expect(foreign.height).toBe(source.height)
})

test('identity upgrades validate invalid walls and columns and refuse pre-baseline promotion', () => {
  const wall = WallNode.parse({ start: [0, 0], end: [4, 0] })
  expect(() =>
    upgradeFamilies({
      nodes: { [wall.id]: { ...wall, start: null } },
      rootNodeIds: [wall.id],
      familyVersions: { wall: 10 },
    }),
  ).toThrow()
  const col = ColumnNode.parse({})
  expect(() =>
    upgradeFamilies({
      nodes: { [col.id]: { ...col, position: null } },
      rootNodeIds: [col.id],
      familyVersions: { column: 1 },
    }),
  ).toThrow()
  expect(() =>
    upgradeFamilies({
      nodes: { [wall.id]: wall },
      rootNodeIds: [wall.id],
      familyVersions: { wall: 1 },
    }),
  ).toThrow('Missing upgrader')
})

test('pre-baseline wall loads run legacy graph repair before the identity upgrade', () => {
  const level = LevelNode.parse({})
  const wall = WallNode.parse({ parentId: level.id, start: [0, 0], end: [4, 0] })
  const source = {
    nodes: { [level.id]: level, [wall.id]: wall },
    rootNodeIds: [level.id],
    familyVersions: { wall: 1 },
  }
  const { scene } = normalizeScene(source, { strict: true })
  expect(scene.nodes[wall.id]).toBeDefined()
  expect((scene.nodes[level.id] as LevelNode).children).toContain(wall.id)
  expect((scene.nodes[wall.id] as WallNode).top).toBeUndefined()
  expect(scene.familyVersions?.wall).toBe(13)
})

test('top-only edits re-detect exactly the levels that gain or lose a boundary', () => {
  const { doc, walls, levels } = multiLevelWallFixture()
  const before = doc.retainedView().nodes
  doc.transact(local, (tx) =>
    tx.updateNode(walls[0]!.id, {
      top: { target: levels[2]!.id, feature: 'elevation', offset: 0.2 },
    }),
  )
  const after = doc.retainedView().nodes
  expect(structureLevelsForChange(before, after)).toEqual([levels[2]!.id])
  doc.transact(local, (tx) =>
    tx.updateNode(walls[0]!.id, {
      top: { target: levels[2]!.id, feature: 'elevation', offset: 0.1 },
    }),
  )
  expect(structureLevelsForChange(after, doc.retainedView().nodes)).toEqual([])
  const preview = previewLevelWalls(levels[1]!.id, doc.retainedView().nodes)
  expect(preview).toBeDefined()
})

test('sunken covering slabs cut walls above their lifted top and clamp walls inside their solid', () => {
  const { doc: fixture, walls, levels, slabs } = multiLevelWallFixture()
  const doc = new SceneDocument()
  doc.load(fixture.snapshot())
  doc.transact(local, (tx) => {
    for (const wall of walls)
      tx.updateNode(wall.id, { top: { target: levels[1]!.id, feature: 'elevation', offset: -0.1 } })
    tx.updateNode(slabs[1]!.id, { elevation: -0.2 })
  })
  const miters = spyOn(levelMiters, 'getCachedLevelMiters')
  try {
    const nodes = doc.retainedView().nodes
    const slab = doc.get(slabs[1]!.id) as never
    const cuts = wallThroughCuts(slab, nodes)
    expect(cuts).toHaveLength(4)
    expect(miters.mock.calls.length).toBeGreaterThan(0)
    miters.mockClear()
    expect(wallThroughCuts(slab, nodes)).toEqual(cuts)
    expect(miters).not.toHaveBeenCalled()
  } finally {
    miters.mockRestore()
  }
  doc.transact(local, (tx) =>
    tx.updateNode(walls[0]!.id, {
      top: { target: levels[1]!.id, feature: 'elevation', offset: -0.3 },
    }),
  )
  expect(wallThroughCuts(doc.get(slabs[1]!.id) as never, doc.retainedView().nodes)).toHaveLength(3)
  expect(
    getWallTop(doc.get(walls[0]!.id) as WallNode, levels[0]!.id, doc.retainedView().nodes, 0, 0),
  ).toBeCloseTo(2.6)
})

test('upper floor-anchored doors keep their upper sill in cuts and placement', () => {
  const { doc, walls, levels, openings, slabs } = multiLevelWallFixture()
  const opening = openings[0]!
  doc.transact(local, (tx) => {
    tx.updateNode(opening.id, { verticalAnchor: 'floor' })
    tx.updateNode(slabs[0]!.id, {
      polygon: [
        [-1, -1],
        [7, -1],
        [7, 7],
        [-1, 7],
      ],
    })
  })
  const nodes = doc.retainedView().nodes
  expect(
    roomWallInputs(nodes, levels[1]!.id).find((w) => w.id === walls[0]!.id)?.openings[0]?.sill,
  ).toBe(3)
  expect(
    getOpeningWallPlacement(nodes[walls[0]!.id] as WallNode, nodes[opening.id] as never, nodes)
      .position[1],
  ).toBe(4)
  doc.transact(local, (tx) => tx.updateNode(slabs[1]!.id, { elevation: 0.2 }))
  const raised = doc.retainedView().nodes
  expect(
    roomWallInputs(raised, levels[1]!.id).find((w) => w.id === walls[0]!.id)?.openings[0]?.sill,
  ).toBeCloseTo(3.2)
  expect(
    getOpeningWallPlacement(raised[walls[0]!.id] as WallNode, raised[opening.id] as never, raised)
      .position[1],
  ).toBeCloseTo(4.2)
})

test.each([
  ['with a top', {}],
  ['of a plain height', { top: undefined, height: 9 }],
])(
  'over a step in the floor below, in a wall %s, an upper door stands on its own floor',
  (_, how) => {
    const { doc, slabs, walls, openings } = multiLevelWallFixture()
    // The floor beside the wall steps up under the door; the wall stands on the lower one.
    const step = SlabNode.parse({
      ...slabs[0]!,
      id: 'slab_step',
      elevation: 0.5,
      polygon: [
        [1, 0],
        [4, 0],
        [4, -2],
        [1, -2],
      ],
    })
    const found = openings.find((o) => o.id === 'door_multi1') as DoorNode
    const door = { ...found, verticalAnchor: 'floor' } as DoorNode
    doc.transact(local, (tx) => {
      tx.createNodes([{ node: step }])
      tx.updateNode(walls[0]!.id, how)
    })
    const { nodes } = doc.retainedView()
    const wall = nodes[walls[0]!.id] as WallNode
    const sill = door.position[1] - door.height / 2
    // Downstairs, the same door goes up with the step.
    const below = { ...door, position: [2, 1, 0] } as DoorNode
    expect(getOpeningFloorDatum(wall, below, nodes)).toBeCloseTo(0.5, 6)
    expect(getOpeningFloorDatum(wall, door, nodes) + sill).toBeCloseTo(3, 6)
    expect(getOpeningFloorTarget(wall, door, nodes) + sill).toBeCloseTo(3, 6)
  },
)

test('incremental document indexes never enumerate the node map or copy away children and fields', () => {
  const { doc, levels, walls } = multiLevelWallFixture()
  const map = new Map(Object.entries(doc.snapshot().nodes))
  const index = new DocumentIndexes(map)
  for (const node of map.values()) index.node(undefined, node)
  const enumerate = spyOn(map, Symbol.iterator).mockImplementation(() => {
    throw new Error('whole scene copy')
  })
  try {
    expect(index.boundingLevels.get(levels[1]!.id)?.size).toBe(4)
    const before = map.get(walls[0]!.id) as WallNode
    const after = { ...before, top: { ...before.top!, value: 3.2 }, height: 3.2 }
    map.set(after.id, after)
    index.node(before, after)
    index.flushLevels()
    expect(index.boundingLevels.get(levels[1]!.id)?.has(after.id) ?? false).toBe(false)
    expect(map.get(after.id)).toBe(after)
    expect(map.get(after.id)?.children).toEqual(before.children)
    expect(enumerate).not.toHaveBeenCalled()
  } finally {
    enumerate.mockRestore()
  }
})

test('structure previews reshape upper rooms from their bounding walls', () => {
  const { doc, levels } = multiLevelWallFixture()
  let serial = 0
  const nodes = reconcileSceneStructure({
    nodes: doc.snapshot().nodes,
    mintId: (kind) => `${kind}_preview_base${serial++}`,
  }).nodes
  const preview = previewLevelWalls(levels[1]!.id, nodes)
  const divider = WallNode.parse({ parentId: levels[1]!.id, start: [3, 0], end: [3, 6] })
  const patches = preview([divider])
  const zone = Object.values(nodes).find((n) => n.type === 'zone' && n.parentId === levels[1]!.id)!
  expect(patches.some((p) => p.id === zone.id && 'polygon' in p.data)).toBe(true)
})

test('top-only wall edits reach the spatial grid and intermediate elevation edits dirty distant clamps', () => {
  const { doc, walls, levels } = multiLevelWallFixture()
  const previous = useScene.getState()
  useScene.setState({
    nodes: doc.snapshot().nodes,
    rootNodeIds: doc.snapshot().rootNodeIds,
    dirtyNodes: new Set(),
  })
  const stop = initSpatialGridSync()
  const updated = spyOn(spatialGridManager, 'handleNodeUpdated')
  try {
    // Same value and height, different target/feature: only top changes.
    useScene
      .getState()
      .updateNode(walls[0]!.id, { top: { target: levels[2]!.id, feature: 'elevation', offset: 3 } })
    expect(updated.mock.calls.some(([node]) => node.id === walls[0]!.id)).toBe(true)
    useScene.getState().updateNode(walls[0]!.id, {
      top: { target: levels[0]!.id, feature: 'elevation', offset: 5.9 },
    })
    useScene.getState().dirtyNodes.clear()
    useScene.getState().updateNode(levels[1]!.id, { baseElevation: 0.1 })
    expect(useScene.getState().dirtyNodes.has(walls[0]!.id)).toBe(true)
    useScene.getState().dirtyNodes.clear()
    useScene.getState().updateNode(levels[1]!.id, { height: 3.1 })
    expect(useScene.getState().dirtyNodes.has(walls[0]!.id)).toBe(true)
  } finally {
    updated.mockRestore()
    stop()
    spatialGridManager.clear()
    useScene.setState(previous)
  }
})

test('raising the building re-resolves cached bound wall tops in room inputs', () => {
  const { doc: fixture, building, walls, levels, slabs } = multiLevelWallFixture()
  const doc = new SceneDocument(fixture.snapshot())
  const terrain = createTerrainField({ spacing: 8, cols: 3, rows: 3 })
  const site = SiteNode.parse({ terrain: commitTerrainField(terrain) })
  const zone = ZoneNode.parse({
    parentId: levels[1]!.id,
    name: 'Room',
    spaceRole: 'room',
    polygon: slabs[1]!.polygon,
  })
  doc.transact(local, (tx) => {
    tx.createNode(site)
    tx.reparentNode(building.id, site.id)
    tx.createNode(zone)
    tx.updateNode(levels[0]!.id, { baseElevation: -3 })
    // At grade this plate adds no lift; raising the building lifts level 2 by 0.2 m.
    tx.updateNode(slabs[1]!.id, {
      plateRole: 'base',
      boundary: 'auto',
      elevation: 0.25,
      referenceFloorElevation: 0.05,
      zoneIds: [zone.id],
    })
    for (const wall of walls)
      tx.updateNode(wall.id, {
        top: { target: levels[0]!.id, feature: 'elevation', offset: 6 },
      })
  })
  const topOf = (nodes: Record<string, AnyNode>) =>
    roomWallInputs(nodes, levels[0]!.id).find((w) => w.id === walls[0]!.id)?.top
  const before = doc.retainedView().nodes
  expect(topOf(before)).toEqual([expect.closeTo(2.8), expect.closeTo(2.8)])
  doc.transact(local, (tx) => tx.updateNode(building.id, { position: [0, 1, 0] }))
  const raised = doc.retainedView().nodes
  expect(raised[walls[0]!.id]).toBe(before[walls[0]!.id])
  const cachedTop = topOf(raised)
  const freshTop = topOf({ ...raised })
  expect(freshTop).toEqual([4, 4])
  expect(cachedTop).toEqual(freshTop)
})

test('an unbound sloped legacy wall crosses by its supported high end and leaves the upper band on resize', () => {
  const { doc, levels, walls } = multiLevelWallFixture()
  const wall = walls[0]!
  doc.transact(local, (tx) =>
    tx.updateNode(wall.id, {
      top: undefined,
      height: 2.8,
      endHeightOffset: 0.7,
      supportSlabId: 'ground',
      supportOffset: 0.1,
    }),
  )
  const before = verticalLevelIndexes(doc.retainedView().nodes)
  const member = before.members.get(wall.id)!
  expect(member.baseY).toBeCloseTo(0.1)
  expect(member.topY).toBeCloseTo(3.6)
  expect(member.crossed).toEqual([levels[1]!.id])
  doc.transact(local, (tx) => tx.updateNode(wall.id, { endHeightOffset: 0 }))
  expect(
    verticalLevelIndexes(doc.retainedView().nodes).crossedLevels.get(levels[1]!.id)?.has(wall.id) ??
      false,
  ).toBe(false)
  expect(before.crossedLevels.get(levels[1]!.id)?.has(wall.id)).toBe(true)
})

test('listing which storeys a wall crosses outlines a floor only when it decides one', () => {
  const { doc, levels, slabs, walls } = multiLevelWallFixture()
  const wall = walls[0]!
  doc.transact(local, (tx) => tx.updateNode(slabs[0]!.id, { elevation: 0.1 }))
  const listed = (height: number) => {
    doc.transact(local, (tx) => tx.updateNode(wall.id, { top: undefined, height }))
    const { nodes } = doc.retainedView()
    resetSlabSupportMetrics()
    const member = verticalLevelIndexes({ ...nodes }).reach.get(wall.id)
    const { carriedRawCount, recomputedRawCount } = getSlabSupportMetrics()
    const outlined = carriedRawCount + recomputedRawCount
    expect(member?.crossed ?? []).toEqual(verticalMembership(nodes[wall.id]!, nodes)?.crossed ?? [])
    return { outlined, crossed: member?.crossed }
  }
  expect(listed(4)).toEqual({ outlined: 0, crossed: [levels[1]!.id] })
  // From the ground it ends at the next storey, from the floor above it.
  expect(listed(2.95).outlined).toBeGreaterThan(0)
})
