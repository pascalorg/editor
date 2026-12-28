import { afterEach, expect, spyOn, test } from 'bun:test'
import {
  type AnyNode,
  calculateLevelMiters,
  computeWallSlabSupport,
  ItemNode,
  SlabNode,
  spatialGridManager,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
  WallNode,
  type WallTrimConfig,
  type wallSupportForNodes,
  ZoneNode,
} from '@pascal-app/core'
import { floorStepFixture } from '../../../core/src/systems/slab/__fixtures__/floor-step'
import { createSlabDependencyTracker } from '../slab/dependency-tracker'
import { treatmentProudKeys } from './treatment-level-data'

function buildWallTreatmentLevelData(
  _levelId: string,
  walls: WallNode[],
  offsets: number[],
  supports: Map<string, ReturnType<typeof wallSupportForNodes>>,
) {
  return {
    walls,
    supports,
    miterDataByProud: new Map(
      treatmentProudKeys(offsets).map((offset) => [offset, calculateLevelMiters(walls, offset)]),
    ),
  }
}

import { mountWalls } from '../__tests__/compiled-scene'
import { wallRenderDefinition } from './definition.render'
import type { WallGeometryDeps } from './plain-geometry'
import { buildTrimGeometry, wallTreatmentProudOffsets } from './treatments'

// Count the actual support packets sent to the builder, including the face runs.
async function mountedSupports(walls: WallNode[]) {
  const view = await mountWalls(walls.map((w) => w.id))
  const supports = new Map<string, NonNullable<WallGeometryDeps['support']>>()
  const geometry = wallRenderDefinition.compiledGeometry
  const original = geometry.dependencies
  const reads = spyOn(geometry, 'dependencies').mockImplementation((node, ctx) => {
    const deps = original(node, ctx)
    supports.set(
      node.id,
      (deps as unknown as { workerInputs: WallGeometryDeps }).workerInputs.support!,
    )
    return deps
  })
  await view.settle()
  expect(supports.size).toBe(walls.length)
  reads.mockClear()
  return {
    supports,
    reads,
    settle: view.settle,
    async close() {
      reads.mockRestore()
      await view.dispose()
    },
  }
}
const original = useScene.getState()
afterEach(() => {
  spatialGridManager.clear()
  useScene.setState(original)
})
const trim: WallTrimConfig = {
  enabled: true,
  height: 0.1,
  proud: 0.02,
  profile: 'flat',
  sides: 'both',
}

test('each skirting sits on its room floor and stops at the floor opening', () => {
  const { divider, walls, slabs, nodes, door } = floorStepFixture()
  const wall = { ...divider, skirting: trim }
  useScene.setState({ nodes })
  const support = computeWallSlabSupport(wall, slabs, walls, undefined, undefined, 0, nodes)
  const data = buildWallTreatmentLevelData(
    'level_step',
    walls,
    wallTreatmentProudOffsets(wall),
    new Map([[wall.id, support]]),
  )
  for (const [side, elevation] of [
    ['a', 0.05],
    ['b', -0.4],
  ] as const) {
    const geometry = buildTrimGeometry(wall, side, trim, 'skirting', [door], data)!
    geometry.computeBoundingBox()
    expect(geometry.boundingBox!.min.y + support.elevation).toBeCloseTo(elevation, 6)
    expect(geometry.boundingBox!.max.y + support.elevation).toBeCloseTo(elevation + trim.height, 6)
    const positions = geometry.getAttribute('position')
    for (let i = 0; i < positions.count; i++)
      expect(positions.getX(i) <= 1.5 || positions.getX(i) >= 2.5).toBe(true)
    geometry.dispose()
  }
})

test('a floor edit invalidates the skirting selector once without changing the wall', async () => {
  const { divider, walls, slabs, nodes } = floorStepFixture()
  useScene.setState({ nodes, dirtyNodes: new Set(walls.map((wall) => wall.id)) })
  for (const node of Object.values(nodes)) spatialGridManager.handleNodeCreated(node, 'level_step')
  const view = await mountedSupports(walls)
  try {
    const before = view.supports.get(divider.id)!
    const lower = { ...slabs[1]!, elevation: -0.6 }
    useScene.document.transact({ origin: 'local', history: 'record' }, (tx) =>
      tx.updateNode(lower.id, { elevation: lower.elevation }),
    )
    spatialGridManager.handleNodeUpdated(lower, 'level_step')
    await view.settle()
    const after = view.supports.get(divider.id)!
    expect(after).not.toBe(before)
    expect(after.faceDatum.b[0]!.elevation).toBe(-0.6)
    expect(view.reads.mock.calls.filter(([n]) => n.id === divider.id)).toHaveLength(1)
    await view.settle()
    expect(view.supports.get(divider.id)).toBe(after)
  } finally {
    await view.close()
  }
})

test('moving and raising a door invalidate plate exposure even when the wall is unchanged', () => {
  const { divider, nodes, door, slabs } = floorStepFixture()
  const withDoor = { ...nodes, [divider.id]: { ...divider, children: [door.id] }, [door.id]: door }
  const update = createSlabDependencyTracker(withDoor)
  expect(update(withDoor)).toEqual([])
  const moved = {
    ...withDoor,
    [door.id]: { ...door, position: [3, 1, 0] as [number, number, number] },
  }
  expect(update(moved).sort()).toEqual(slabs.map((slab) => slab.id).sort())
  expect(update(moved)).toEqual([])
  expect(update({ ...moved, [door.id]: { ...door, position: [3, 2, 0] } }).sort()).toEqual(
    slabs.map((slab) => slab.id).sort(),
  )
})

test('unrelated live transforms and scene edits do not recompute wall support', async () => {
  const { walls, nodes } = floorStepFixture()
  useScene.setState({ nodes, dirtyNodes: new Set(walls.map((wall) => wall.id)) })
  for (const node of Object.values(nodes)) spatialGridManager.handleNodeCreated(node, 'level_step')
  const view = await mountedSupports(walls)
  const spy = view.reads
  try {
    for (let i = 0; i < 20; i++) {
      useLiveTransforms.getState().set('item_drag', { position: [i, 0, 0], rotation: 0 })
      await view.settle()
    }
    useScene.getState().updateNode('level_step', { name: 'Renamed' })
    await view.settle()
    expect(spy).not.toHaveBeenCalled()
    const wall = { ...walls[0]!, supportOffset: 0.1 }
    useScene.document.transact({ origin: 'local', history: 'record' }, (tx) =>
      tx.updateNode(wall.id, { supportOffset: 0.1 }),
    )
    await view.settle()
    expect(spy).toHaveBeenCalledTimes(1)
  } finally {
    await view.close()
    useLiveTransforms.getState().clearAll()
  }
})

const farRing = [20, 24, 24, 20].map((x, i): [number, number] => [x, i < 2 ? 0 : 4])
// The separated two-room step scene as base plates, plus a disconnected room 20 m away that has
// its own plate, or (`sharedLift`) shares the low room's plate with an automatic floor lift.
function farRoomScene(sharedLift = false) {
  const fx = floorStepFixture(true)
  const parentId = fx.level.id
  const farWalls = farRing.map((start, i) =>
    WallNode.parse({ id: `wall_far_${i}`, parentId, start, end: farRing[(i + 1) % 4] }),
  )
  const farZone = ZoneNode.parse({
    id: 'zone_far',
    parentId,
    name: 'Far',
    spaceRole: 'room',
    enclosureStatus: 'enclosed',
    polygon: farRing,
    floor: sharedLift ? undefined : { elevation: 0.15 },
  })
  const slabs: SlabNode[] = fx.slabs.map((slab, i) =>
    sharedLift && i === 1
      ? { ...slab, plateRole: 'base', floorHeight: 0.55, zoneIds: [...slab.zoneIds!, farZone.id] }
      : { ...slab, plateRole: 'base' },
  )
  if (!sharedLift) {
    const farSlab = { plateRole: 'base', boundary: 'auto', elevation: 0.15, polygon: farRing }
    slabs.push(SlabNode.parse({ id: 'slab_far', parentId, zoneIds: [farZone.id], ...farSlab }))
  }
  const added = [...farWalls, farZone, ...slabs]
  const children = [...new Set([...fx.level.children, ...added.map((node) => node.id)])]
  const level = { ...fx.level, children }
  const nodes: Record<string, AnyNode> = {
    ...fx.nodes,
    ...Object.fromEntries(added.map((node) => [node.id, node])),
    [level.id]: level,
  }
  useScene.setState({ nodes, dirtyNodes: new Set([level.id]) })
  for (const node of Object.values(nodes)) spatialGridManager.handleNodeCreated(node, level.id)
  const walls = [...fx.walls, ...farWalls]
  const fresh = (wall: WallNode, edit: Record<string, AnyNode>) =>
    computeWallSlabSupport(wall, slabs, walls, undefined, undefined, 0, { ...nodes, ...edit })
  return { ...fx, nodes, level, walls, slabs, fresh }
}

test('unrelated children and a far slab edit recompute only the walls near that slab', async () => {
  const { nodes, level, slabs, walls } = farRoomScene()
  const view = await mountedSupports(walls)
  const spy = view.reads
  try {
    const asset = {
      id: 'chair',
      category: 'furniture',
      name: 'Chair',
      thumbnail: '/c.png',
      src: '/c.glb',
    }
    const item = ItemNode.parse({ id: 'item_unrelated', parentId: level.id, asset })
    useScene.getState().createNode(item, level.id)
    await view.settle()
    expect(spy).toHaveBeenCalledTimes(0)
    const raised = { ...slabs.at(-1)!, elevation: 0.35 }
    useScene.document.transact({ origin: 'local', history: 'record' }, (tx) =>
      tx.updateNode(raised.id, { elevation: raised.elevation }),
    )
    spatialGridManager.handleNodeUpdated(raised, level.id)
    await view.settle()
    expect(spy).toHaveBeenCalledTimes(4)
  } finally {
    await view.close()
  }
})

test('shortening or removing a room separator updates the far exterior wall face datum', async () => {
  const { nodes, level, walls, boundary, fresh } = farRoomScene()
  const view = await mountedSupports(walls)
  const spy = view.reads
  const farWall = walls[1]! // x = 8, faces the low room (-0.4 m)
  const datum = () => view.supports.get(farWall.id)!.faceDatum.a[0]!.elevation
  expect(datum()).toBeCloseTo(-0.4, 6)
  try {
    // A shortened separator merges both rooms; the higher room wins the tie-break.
    useLiveNodeOverrides.getState().set(boundary.id, { end: [4, 2] })
    useScene.setState({ dirtyNodes: new Set() })
    await view.settle()
    const shortened = fresh(farWall, { [boundary.id]: { ...boundary, end: [4, 2] } as AnyNode })
    expect(datum()).toBeCloseTo(0.05, 6)
    expect(datum()).toBeCloseTo(shortened.faceDatum.a[0]!.elevation, 6)
    expect(spy).toHaveBeenCalledTimes(4) // the merged room's walls, not the far room's
    useLiveNodeOverrides.getState().clear(boundary.id)
    await view.settle()
    expect(datum()).toBeCloseTo(-0.4, 6)
    spy.mockClear()
    useScene.getState().deleteNode(boundary.id)
    await view.settle()
    expect(datum()).toBeCloseTo(0.05, 6)
    expect(spy).toHaveBeenCalledTimes(4)
  } finally {
    await view.close()
    useLiveNodeOverrides.getState().clearAll()
  }
})

test('a topology change recomputes the level when a base plate lift is automatic', async () => {
  const { walls, boundary, fresh } = farRoomScene(true)
  const view = await mountedSupports(walls)
  const spy = view.reads
  try {
    useLiveNodeOverrides.getState().set(boundary.id, { end: [4, 2] })
    useScene.setState({ dirtyNodes: new Set() })
    await view.settle()
    expect(spy).toHaveBeenCalledTimes(walls.length)
    const edit = { [boundary.id]: { ...boundary, end: [4, 2] } as AnyNode }
    for (const wall of walls)
      expect(view.supports.get(wall.id)!.faceDatum).toEqual(fresh(wall, edit).faceDatum)
  } finally {
    await view.close()
    useLiveNodeOverrides.getState().clearAll()
  }
})

test('floor-length windows expose plate steps and invalidate plate partitions', async () => {
  const { WindowNode, computePlateSurfacePartition, classifyPlateSideAt, plateLevelContext } =
    await import('@pascal-app/core')
  const { divider, nodes, door, slabs, level } = floorStepFixture()
  const window = WindowNode.parse({
    ...door,
    shapeSource: undefined,
    id: 'window_step',
    type: 'window',
    openingKind: 'window',
  })
  const withWindow = {
    ...nodes,
    [divider.id]: { ...divider, children: [window.id] },
    [window.id]: window,
  }
  const tracker = createSlabDependencyTracker(withWindow)
  const context = plateLevelContext(level, (id) => withWindow[id])
  const before = computePlateSurfacePartition(slabs[0]!, context)!
  expect(classifyPlateSideAt(before, [4.1, 2])).toBe('riser')
  const moved = {
    ...withWindow,
    [window.id]: { ...window, position: [3, 1, 0] as [number, number, number] },
  }
  expect(tracker(moved).sort()).toEqual(slabs.map((slab) => slab.id).sort())
  expect(
    computePlateSurfacePartition(
      slabs[0]!,
      plateLevelContext(level, (id) => moved[id]),
    ),
  ).not.toBe(before)
})

test('low-side skirting stops at floor-length windows and continues below high sills', async () => {
  const { WindowNode } = await import('@pascal-app/core')
  const { divider, walls, slabs, nodes, door } = floorStepFixture()
  useScene.setState({ nodes })
  const support = computeWallSlabSupport(divider, slabs, walls, undefined, undefined, 0, nodes)
  const window = WindowNode.parse({
    ...door,
    shapeSource: undefined,
    id: 'window_step',
    type: 'window',
    openingKind: 'window',
  })
  for (const [opening, faceDatum, continuous] of [
    [window, support.faceDatum, false],
    [
      { ...door, position: [2, 2, 0] as [number, number, number] },
      { a: support.faceDatum.b, b: support.faceDatum.b },
      true,
    ],
  ] as const) {
    const data = buildWallTreatmentLevelData(
      'level_step',
      walls,
      wallTreatmentProudOffsets(divider),
      new Map([[divider.id, { ...support, faceDatum }]]),
    )
    const geometry = buildTrimGeometry(divider, 'b', trim, 'skirting', [opening], data)!
    // An uninterrupted run has triangles spanning the opening's center station.
    const positions = geometry.getAttribute('position')
    let crosses = false
    for (let i = 0; i < positions.count; i += 3) {
      const xs = [positions.getX(i), positions.getX(i + 1), positions.getX(i + 2)]
      if (Math.min(...xs) < 2 && Math.max(...xs) > 2) crosses = true
    }
    expect(crosses).toBe(continuous)
    geometry.dispose()
  }
})
