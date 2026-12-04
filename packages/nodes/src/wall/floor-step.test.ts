import { afterEach, expect, spyOn, test } from 'bun:test'
import {
  type AnyNode,
  computeWallSlabSupport,
  ItemNode,
  SlabNode,
  spatialGridManager,
  useLiveNodeOverrides,
  useScene,
  WallNode,
  type WallTrimConfig,
  ZoneNode,
} from '@pascal-app/core'
import { floorStepFixture } from '../../../core/src/systems/slab/__fixtures__/floor-step'
import { createSlabDependencyTracker } from '../slab/dependency-tracker'
import { resetWallTreatmentLevels, updateWallTreatmentLevels } from './system'
import {
  buildWallTreatmentLevelData,
  createWallTreatmentSelector,
  useWallTreatmentLevelData,
} from './treatment-level-data'
import { buildTrimGeometry, wallTreatmentProudOffsets } from './treatments'

const original = useScene.getState()
afterEach(() => {
  resetWallTreatmentLevels()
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

test('a floor edit invalidates the skirting selector once without changing the wall', () => {
  const { divider, walls, slabs, nodes } = floorStepFixture()
  useScene.setState({ nodes, dirtyNodes: new Set(walls.map((wall) => wall.id)) })
  for (const node of Object.values(nodes)) spatialGridManager.handleNodeCreated(node, 'level_step')
  updateWallTreatmentLevels()
  const select = createWallTreatmentSelector(divider, [])
  const before = select(useWallTreatmentLevelData.getState())!
  const lower = { ...slabs[1]!, elevation: -0.6 }
  useScene.setState({ nodes: { ...nodes, [lower.id]: lower }, dirtyNodes: new Set() })
  spatialGridManager.handleNodeUpdated(lower, 'level_step')
  updateWallTreatmentLevels()
  const after = select(useWallTreatmentLevelData.getState())!
  expect(after).not.toBe(before)
  expect(after.supports!.get(divider.id)!.faceDatum.b[0]!.elevation).toBe(-0.6)
  updateWallTreatmentLevels()
  expect(select(useWallTreatmentLevelData.getState())).toBe(after)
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
  const { spyOn } = await import('bun:test')
  const { useLiveTransforms } = await import('@pascal-app/core')
  const { walls, nodes } = floorStepFixture()
  useScene.setState({ nodes, dirtyNodes: new Set(walls.map((wall) => wall.id)) })
  for (const node of Object.values(nodes)) spatialGridManager.handleNodeCreated(node, 'level_step')
  updateWallTreatmentLevels()
  const spy = spyOn(spatialGridManager, 'getSlabSupportForWall')
  try {
    for (let i = 0; i < 20; i++) {
      useLiveTransforms.getState().set('item_drag', { position: [i, 0, 0], rotation: 0 })
      updateWallTreatmentLevels()
    }
    useScene.setState({ nodes: { ...nodes } })
    updateWallTreatmentLevels()
    expect(spy).not.toHaveBeenCalled()
    const wall = { ...walls[0]!, supportOffset: 0.1 }
    useScene.setState({ nodes: { ...nodes, [wall.id]: wall } })
    updateWallTreatmentLevels()
    expect(spy).toHaveBeenCalledTimes(1)
  } finally {
    spy.mockRestore()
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
  updateWallTreatmentLevels()
  const walls = [...fx.walls, ...farWalls]
  const supports = () => useWallTreatmentLevelData.getState().byLevelId.get(level.id)!.supports!
  const fresh = (wall: WallNode, edit: Record<string, AnyNode>) =>
    computeWallSlabSupport(wall, slabs, walls, undefined, undefined, 0, { ...nodes, ...edit })
  return { ...fx, nodes, level, walls, slabs, supports, fresh }
}

test('unrelated children and a far slab edit recompute only the walls near that slab', () => {
  const { nodes, level, slabs } = farRoomScene()
  const spy = spyOn(spatialGridManager, 'getSlabSupportForWall')
  try {
    const asset = {
      id: 'chair',
      category: 'furniture',
      name: 'Chair',
      thumbnail: '/c.png',
      src: '/c.glb',
    }
    const item = ItemNode.parse({ id: 'item_unrelated', parentId: level.id, asset })
    const withItem = {
      ...nodes,
      [item.id]: item,
      [level.id]: { ...level, children: [...level.children, item.id] },
    }
    useScene.setState({ nodes: withItem, dirtyNodes: new Set() })
    updateWallTreatmentLevels()
    expect(spy).toHaveBeenCalledTimes(0)
    const raised = { ...slabs.at(-1)!, elevation: 0.35 }
    useScene.setState({ nodes: { ...withItem, [raised.id]: raised }, dirtyNodes: new Set() })
    spatialGridManager.handleNodeUpdated(raised, level.id)
    updateWallTreatmentLevels()
    expect(spy).toHaveBeenCalledTimes(4)
  } finally {
    spy.mockRestore()
  }
})

test('shortening or removing a room separator updates the far exterior wall face datum', () => {
  const { nodes, level, walls, boundary, supports, fresh } = farRoomScene()
  const farWall = walls[1]! // x = 8, faces the low room (-0.4 m)
  const datum = () => supports().get(farWall.id)!.faceDatum.a[0]!.elevation
  expect(datum()).toBeCloseTo(-0.4, 6)
  const spy = spyOn(spatialGridManager, 'getSlabSupportForWall')
  try {
    // A shortened separator merges both rooms; the higher room wins the tie-break.
    useLiveNodeOverrides.getState().set(boundary.id, { end: [4, 2] })
    useScene.setState({ dirtyNodes: new Set() })
    updateWallTreatmentLevels()
    const shortened = fresh(farWall, { [boundary.id]: { ...boundary, end: [4, 2] } as AnyNode })
    expect(datum()).toBeCloseTo(0.05, 6)
    expect(datum()).toBeCloseTo(shortened.faceDatum.a[0]!.elevation, 6)
    expect(spy).toHaveBeenCalledTimes(4) // the merged room's walls, not the far room's
    useLiveNodeOverrides.getState().clear(boundary.id)
    updateWallTreatmentLevels()
    expect(datum()).toBeCloseTo(-0.4, 6)
    const { [boundary.id]: _removed, ...withoutSeparator } = nodes
    const children = level.children.filter((id) => id !== boundary.id)
    spy.mockClear()
    const next = { ...withoutSeparator, [level.id]: { ...level, children } }
    useScene.setState({ nodes: next, dirtyNodes: new Set() })
    updateWallTreatmentLevels()
    expect(datum()).toBeCloseTo(0.05, 6)
    expect(spy).toHaveBeenCalledTimes(4)
  } finally {
    spy.mockRestore()
    useLiveNodeOverrides.getState().clearAll()
  }
})

test('a topology change recomputes the level when a base plate lift is automatic', () => {
  const { walls, boundary, supports, fresh } = farRoomScene(true)
  const spy = spyOn(spatialGridManager, 'getSlabSupportForWall')
  try {
    useLiveNodeOverrides.getState().set(boundary.id, { end: [4, 2] })
    useScene.setState({ dirtyNodes: new Set() })
    updateWallTreatmentLevels()
    expect(spy).toHaveBeenCalledTimes(walls.length)
    const edit = { [boundary.id]: { ...boundary, end: [4, 2] } as AnyNode }
    for (const wall of walls)
      expect(supports().get(wall.id)!.faceDatum).toEqual(fresh(wall, edit).faceDatum)
  } finally {
    spy.mockRestore()
    useLiveNodeOverrides.getState().clearAll()
  }
})

test('floor-length windows expose plate steps and invalidate plate partitions', async () => {
  const { WindowNode, computePlateSurfacePartition, classifyPlateSideAt, plateLevelContext } =
    await import('@pascal-app/core')
  const { divider, nodes, door, slabs, level } = floorStepFixture()
  const window = WindowNode.parse({
    ...door,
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
