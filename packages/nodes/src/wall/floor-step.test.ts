import { afterEach, expect, test } from 'bun:test'
import {
  computeWallSlabSupport,
  spatialGridManager,
  useScene,
  type WallTrimConfig,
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

test('editing one room slab recomputes wall support only for walls near that slab', async () => {
  const { spyOn } = await import('bun:test')
  const { ItemNode, LevelNode, SlabNode, WallNode, ZoneNode } = await import('@pascal-app/core')
  const levelId = 'level_many_rooms'
  const nodes: Record<string, import('@pascal-app/core').AnyNode> = {}
  const childIds: string[] = []
  const slabs: import('@pascal-app/core').SlabNode[] = []
  // 8 separated 4x4 rooms placed 10 m apart (32 walls total).
  for (let r = 0; r < 8; r++) {
    const ox = r * 10
    const corners: [number, number][] = [
      [ox, 0],
      [ox + 4, 0],
      [ox + 4, 4],
      [ox, 4],
    ]
    const wallIds: string[] = []
    for (let i = 0; i < 4; i++) {
      const w = WallNode.parse({
        id: `wall_r${r}_${i}`,
        parentId: levelId,
        start: corners[i],
        end: corners[(i + 1) % 4],
      })
      nodes[w.id] = w
      childIds.push(w.id)
      wallIds.push(w.id)
    }
    const zone = ZoneNode.parse({
      id: `zone_r${r}`,
      parentId: levelId,
      name: `Room ${r}`,
      spaceRole: 'room',
      polygon: corners,
      boundaryWallIds: wallIds,
    })
    const slab = SlabNode.parse({
      id: `slab_r${r}`,
      parentId: levelId,
      elevation: 0.05,
      polygon: corners,
      zoneIds: [zone.id],
    })
    nodes[zone.id] = zone
    nodes[slab.id] = slab
    childIds.push(zone.id, slab.id)
    slabs.push(slab)
  }
  const level = LevelNode.parse({ id: levelId, children: childIds })
  nodes[level.id] = level

  useScene.setState({ nodes, dirtyNodes: new Set([level.id]) })
  for (const node of Object.values(nodes)) spatialGridManager.handleNodeCreated(node, levelId)
  updateWallTreatmentLevels()

  const spy = spyOn(spatialGridManager, 'getSlabSupportForWall')
  try {
    // Adding an unrelated item to level.children recomputes zero walls.
    const item = ItemNode.parse({
      id: 'item_unrelated',
      parentId: levelId,
      position: [1, 0, 1],
      asset: {
        id: 'chair',
        category: 'furniture',
        name: 'Chair',
        thumbnail: '/chair.png',
        src: '/chair.glb',
        dimensions: [0.5, 0.8, 0.5],
      },
    })
    const withItem = {
      ...nodes,
      [item.id]: item,
      [level.id]: { ...level, children: [...level.children, item.id] },
    }
    useScene.setState({ nodes: withItem, dirtyNodes: new Set() })
    updateWallTreatmentLevels()
    expect(spy).toHaveBeenCalledTimes(0)

    // Raising room 0's slab recomputes only room 0's 4 walls, not the other 28 walls.
    const raised = { ...slabs[0]!, elevation: 0.35 }
    const nextNodes = { ...withItem, [raised.id]: raised }
    useScene.setState({ nodes: nextNodes, dirtyNodes: new Set() })
    spatialGridManager.handleNodeUpdated(raised, levelId)
    updateWallTreatmentLevels()
    expect(spy).toHaveBeenCalledTimes(4)
  } finally {
    spy.mockRestore()
  }
})

test('shortening or removing a room separator invalidates the far exterior wall face datum', async () => {
  const { useLiveNodeOverrides, LevelNode, SlabNode, WallNode, ZoneNode } = await import(
    '@pascal-app/core'
  )
  const { walls, boundary, zones, slabs, level, nodes } = floorStepFixture(true)
  const baseSlabs = slabs.map((slab) => ({ ...slab, plateRole: 'base' as const }))
  // Add an unrelated disconnected room 20 m away to verify topology invalidation stays scoped to affected rooms.
  const farCorners: [number, number][] = [
    [20, 0],
    [24, 0],
    [24, 4],
    [20, 4],
  ]
  const farWalls = farCorners.map((start, i) =>
    WallNode.parse({
      id: `wall_far_${i}`,
      parentId: level.id,
      start,
      end: farCorners[(i + 1) % 4],
      thickness: 0.2,
    }),
  )
  const farZone = ZoneNode.parse({
    id: 'zone_far',
    parentId: level.id,
    name: 'Far Room',
    spaceRole: 'room',
    enclosureStatus: 'enclosed',
    polygon: farCorners,
    floor: { elevation: 0.15 },
  })
  const farSlab = SlabNode.parse({
    id: 'slab_far',
    parentId: level.id,
    plateRole: 'base',
    boundary: 'auto',
    zoneIds: [farZone.id],
    elevation: 0.15,
    thickness: 0.1,
    polygon: farCorners,
  })
  const nextLevel = LevelNode.parse({
    ...level,
    children: [...level.children, ...farWalls.map((w) => w.id), farZone.id, farSlab.id],
  })
  const baseNodes: Record<string, import('@pascal-app/core').AnyNode> = {
    ...nodes,
    [nextLevel.id]: nextLevel,
    [baseSlabs[0]!.id]: baseSlabs[0]!,
    [baseSlabs[1]!.id]: baseSlabs[1]!,
    ...Object.fromEntries(farWalls.map((w) => [w.id, w])),
    [farZone.id]: farZone,
    [farSlab.id]: farSlab,
  }
  const farWall = walls[1]! // [8, 0] -> [8, 4], 4 m away from separator at x = 4

  useScene.setState({ nodes: baseNodes, dirtyNodes: new Set([nextLevel.id]) })
  for (const node of Object.values(baseNodes)) {
    spatialGridManager.handleNodeCreated(node, nextLevel.id)
  }

  const { spyOn } = await import('bun:test')
  try {
    updateWallTreatmentLevels()
    const initialSupport = useWallTreatmentLevelData
      .getState()
      .byLevelId.get(nextLevel.id)!
      .supports!.get(farWall.id)!
    // Face a of [8,0]->[8,4] faces interior (-x) into zone_step_1 (-0.4 m).
    expect(initialSupport.faceDatum.a[0]!.elevation).toBeCloseTo(-0.4, 6)

    const spy = spyOn(spatialGridManager, 'getSlabSupportForWall')
    try {
      // Shorten the separator via live override so the two rooms merge into one 8x4 room
      // (tie-break selects zone_step_0 at +0.05 m).
      useLiveNodeOverrides.getState().set(boundary.id, { end: [4, 2] })
      useScene.setState({ dirtyNodes: new Set() })
      updateWallTreatmentLevels()

      const shortenedSupport = useWallTreatmentLevelData
        .getState()
        .byLevelId.get(nextLevel.id)!
        .supports!.get(farWall.id)!
      const freshShortened = computeWallSlabSupport(
        farWall,
        [...baseSlabs, farSlab],
        [...walls, ...farWalls],
        undefined,
        undefined,
        0,
        {
          ...baseNodes,
          [boundary.id]: { ...boundary, end: [4, 2] as [number, number] },
        },
      )
      expect(shortenedSupport.faceDatum.a[0]!.elevation).toBeCloseTo(0.05, 6)
      expect(shortenedSupport.faceDatum.a[0]!.elevation).toBeCloseTo(
        freshShortened.faceDatum.a[0]!.elevation,
        6,
      )
      // Only the 4 walls of the merged room recomputed; the 4 walls of the far disconnected room were reused.
      expect(spy).toHaveBeenCalledTimes(4)

      // Clear override: rooms split again and far exterior wall returns to -0.4 m.
      useLiveNodeOverrides.getState().clear(boundary.id)
      updateWallTreatmentLevels()
      const restoredSupport = useWallTreatmentLevelData
        .getState()
        .byLevelId.get(nextLevel.id)!
        .supports!.get(farWall.id)!
      expect(restoredSupport.faceDatum.a[0]!.elevation).toBeCloseTo(-0.4, 6)

      // Remove the separator from the scene completely: far exterior wall updates to +0.05 m.
      const withoutSepNodes = { ...baseNodes }
      delete withoutSepNodes[boundary.id]
      withoutSepNodes[nextLevel.id] = {
        ...nextLevel,
        children: nextLevel.children.filter((id) => id !== boundary.id),
      }
      spy.mockClear()
      useScene.setState({ nodes: withoutSepNodes, dirtyNodes: new Set() })
      updateWallTreatmentLevels()

      const removedSupport = useWallTreatmentLevelData
        .getState()
        .byLevelId.get(nextLevel.id)!
        .supports!.get(farWall.id)!
      expect(removedSupport.faceDatum.a[0]!.elevation).toBeCloseTo(0.05, 6)
      expect(spy).toHaveBeenCalledTimes(4)
    } finally {
      spy.mockRestore()
    }
  } finally {
    useLiveNodeOverrides.getState().clearAll()
  }
})

test('a topology change recomputes the level when a base plate lift is automatic', async () => {
  const { useLiveNodeOverrides, LevelNode, WallNode, ZoneNode } = await import('@pascal-app/core')
  const { walls: roomWalls, boundary, slabs, level, nodes } = floorStepFixture(true)
  // A disconnected room 20 m away shares the right room's plate, so the topology edit below
  // touches none of its walls directly.
  const farCorners: [number, number][] = [
    [20, 0],
    [24, 0],
    [24, 4],
    [20, 4],
  ]
  const farWalls = farCorners.map((start, i) =>
    WallNode.parse({
      id: `wall_far_${i}`,
      parentId: level.id,
      start,
      end: farCorners[(i + 1) % 4],
      thickness: 0.2,
    }),
  )
  const farZone = ZoneNode.parse({
    id: 'zone_far',
    parentId: level.id,
    name: 'Far Room',
    spaceRole: 'room',
    enclosureStatus: 'enclosed',
    polygon: farCorners,
  })
  // floorHeight without referenceFloorElevation: the lift follows room topology.
  const liftedSlabs = slabs.map((slab, i) => ({
    ...slab,
    plateRole: 'base' as const,
    ...(i === 1 ? { floorHeight: 0.55, zoneIds: [...(slab.zoneIds ?? []), farZone.id] } : {}),
  }))
  const nextLevel = LevelNode.parse({
    ...level,
    children: [...level.children, ...farWalls.map((w) => w.id), farZone.id],
  })
  const walls = [...roomWalls, ...farWalls]
  const baseNodes: Record<string, import('@pascal-app/core').AnyNode> = {
    ...nodes,
    [nextLevel.id]: nextLevel,
    ...Object.fromEntries(liftedSlabs.map((slab) => [slab.id, slab])),
    ...Object.fromEntries(farWalls.map((w) => [w.id, w])),
    [farZone.id]: farZone,
  }
  useScene.setState({ nodes: baseNodes, dirtyNodes: new Set([nextLevel.id]) })
  for (const node of Object.values(baseNodes))
    spatialGridManager.handleNodeCreated(node, nextLevel.id)

  const { spyOn } = await import('bun:test')
  try {
    updateWallTreatmentLevels()
    const spy = spyOn(spatialGridManager, 'getSlabSupportForWall')
    try {
      useLiveNodeOverrides.getState().set(boundary.id, { end: [4, 2] })
      useScene.setState({ dirtyNodes: new Set() })
      updateWallTreatmentLevels()
      const supports = useWallTreatmentLevelData.getState().byLevelId.get(nextLevel.id)!.supports!
      expect(spy).toHaveBeenCalledTimes(walls.length)
      for (const wall of walls) {
        const fresh = computeWallSlabSupport(wall, liftedSlabs, walls, undefined, undefined, 0, {
          ...baseNodes,
          [boundary.id]: { ...boundary, end: [4, 2] as [number, number] },
        })
        expect(supports.get(wall.id)!.faceDatum).toEqual(fresh.faceDatum)
      }
    } finally {
      spy.mockRestore()
    }
  } finally {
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
