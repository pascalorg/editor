import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import {
  type AnyNodeId,
  SlabNode,
  sceneRegistry,
  spatialGridManager,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
  type WallNode,
} from '@pascal-app/core'
import { pendingSceneBuildCount } from '@pascal-app/viewer'
import { create } from '@react-three/test-renderer'
import { createElement } from 'react'
import { Group } from 'three'
import {
  advanceWallTreatmentLevels,
  resetWallTreatmentLevels,
  updateWallTreatmentLevels,
  WallTreatmentMiterSystem,
} from './system'
import { useWallTreatmentLevelData } from './treatment-level-data'

const originalScene = useScene.getState()

afterEach(() => {
  resetWallTreatmentLevels()
  useLiveNodeOverrides.getState().clearAll()
  useLiveTransforms.getState().clearAll()
  spatialGridManager.clear()
  useScene.setState(originalScene)
})

function wall(id: string, parentId = 'level_a'): WallNode {
  return {
    id,
    type: 'wall',
    parentId,
    start: [0, 0],
    end: [3, 0],
    thickness: 0.1,
    children: [],
  } as unknown as WallNode
}

function setWalls(walls: WallNode[], dirtyIds = walls.map((node) => node.id)) {
  const levelIds = [...new Set(walls.map((node) => node.parentId))]
  useScene.setState({
    nodes: Object.fromEntries([
      ...walls.map((node) => [node.id, node]),
      ...levelIds.map((id) => [
        id,
        {
          id,
          type: 'level',
          children: walls.filter((node) => node.parentId === id).map((node) => node.id),
        },
      ]),
    ]),
    dirtyNodes: new Set(dirtyIds),
  } as never)
}

function countWrites() {
  const writes: string[] = []
  const unsubscribe = useWallTreatmentLevelData.subscribe((state, previous) => {
    for (const [levelId, data] of state.byLevelId) {
      if (data !== previous.byLevelId.get(levelId)) writes.push(levelId)
    }
  })
  return { writes, unsubscribe }
}

describe('wall treatment frame updates', () => {
  test('writes once across repeated dirty frames with unchanged wall identities', () => {
    setWalls([wall('wall_a')])
    const { writes, unsubscribe } = countWrites()
    try {
      updateWallTreatmentLevels()
      updateWallTreatmentLevels()
      expect(writes).toEqual(['level_a'])
    } finally {
      unsubscribe()
    }
  })

  test('writes only the overridden level once per live override and once on clearing', () => {
    setWalls([wall('wall_a'), wall('wall_b', 'level_b')])
    updateWallTreatmentLevels()
    useScene.setState({ dirtyNodes: new Set() })
    const { writes, unsubscribe } = countWrites()
    try {
      useLiveNodeOverrides.getState().set('wall_a', { end: [4, 1] })
      updateWallTreatmentLevels()
      updateWallTreatmentLevels()
      expect(writes).toEqual(['level_a'])
      expect(useWallTreatmentLevelData.getState().byLevelId.get('level_a')?.walls[0]?.end).toEqual([
        4, 1,
      ])

      useLiveNodeOverrides.getState().set('wall_a', { end: [5, 1] })
      updateWallTreatmentLevels()
      updateWallTreatmentLevels()
      expect(writes).toEqual(['level_a', 'level_a'])

      useLiveNodeOverrides.getState().clear('wall_a')
      updateWallTreatmentLevels()
      updateWallTreatmentLevels()
      expect(writes).toEqual(['level_a', 'level_a', 'level_a'])
      expect(useWallTreatmentLevelData.getState().byLevelId.get('level_a')?.walls[0]?.end).toEqual([
        3, 0,
      ])
    } finally {
      unsubscribe()
    }
  })

  test('invalidates effective walls when the stored wall changes under a live override', () => {
    const node = wall('wall_a')
    useLiveNodeOverrides.getState().set(node.id, { end: [4, 1] })
    setWalls([node])
    updateWallTreatmentLevels()
    setWalls([{ ...node, thickness: 0.3 }])
    updateWallTreatmentLevels()
    const effective = useWallTreatmentLevelData.getState().byLevelId.get('level_a')?.walls[0]
    expect(effective?.thickness).toBe(0.3)
    expect(effective?.end).toEqual([4, 1])
  })

  test('writes after wall addition and treatment proud changes', () => {
    const a = wall('wall_a')
    const b = wall('wall_b')
    setWalls([a])
    updateWallTreatmentLevels()
    const { writes, unsubscribe } = countWrites()
    try {
      setWalls([a, b])
      updateWallTreatmentLevels()
      expect(writes).toEqual(['level_a'])
      const treated = {
        ...a,
        skirting: { enabled: true, proud: 0.02, height: 0.1, profile: 'flat', sides: 'both' },
      } as WallNode
      setWalls([treated, b])
      updateWallTreatmentLevels()
      const before = useWallTreatmentLevelData.getState().byLevelId.get('level_a')!
      setWalls([{ ...treated, skirting: { ...treated.skirting!, proud: 0.04 } }, b])
      updateWallTreatmentLevels()
      updateWallTreatmentLevels()
      expect(writes).toEqual(['level_a', 'level_a', 'level_a'])
      const after = useWallTreatmentLevelData.getState().byLevelId.get('level_a')!
      expect([...after.miterDataByProud.keys()]).not.toEqual([...before.miterDataByProud.keys()])
    } finally {
      unsubscribe()
    }
  })

  test('updates old and new levels when a wall moves between them', () => {
    const a = wall('wall_a')
    const b = wall('wall_b', 'level_b')
    setWalls([a, b])
    updateWallTreatmentLevels()
    const { writes, unsubscribe } = countWrites()
    try {
      setWalls([a, { ...b, parentId: a.parentId }], [b.id])
      updateWallTreatmentLevels()
      expect(writes).toEqual(['level_a'])
      expect(useWallTreatmentLevelData.getState().byLevelId.has('level_b')).toBe(false)
      expect(useWallTreatmentLevelData.getState().byLevelId.get('level_a')?.walls).toHaveLength(2)
    } finally {
      unsubscribe()
    }
  })

  test('removes stale neighbors and handles an empty level with only the level dirty', () => {
    const a = wall('wall_a')
    const b = { ...wall('wall_b'), end: [0, 3] } as WallNode
    setWalls([a, b])
    updateWallTreatmentLevels()
    setWalls([a], [])
    updateWallTreatmentLevels()
    expect(useWallTreatmentLevelData.getState().byLevelId.get('level_a')?.walls).toEqual([a])
    const nodes = { ...useScene.getState().nodes }
    delete nodes[a.id]
    nodes[a.parentId as AnyNodeId] = { id: a.parentId, type: 'level', children: [] } as never
    useScene.setState({ nodes, dirtyNodes: new Set([a.parentId as AnyNodeId]) })
    updateWallTreatmentLevels()
    expect(useWallTreatmentLevelData.getState().byLevelId.get('level_a')?.walls).toEqual([])
  })

  test('clears removed levels even when no nodes are dirty and rebuilds reused ids', () => {
    const a = wall('wall_a')
    setWalls([a])
    updateWallTreatmentLevels()
    useScene.setState({ nodes: {}, dirtyNodes: new Set() })
    updateWallTreatmentLevels()
    expect(useWallTreatmentLevelData.getState().byLevelId.size).toBe(0)
    setWalls([a])
    updateWallTreatmentLevels()
    expect(useWallTreatmentLevelData.getState().byLevelId.get('level_a')?.walls).toEqual([a])
  })

  test('teardown clears published data and permits an identical scene to rebuild', () => {
    setWalls([wall('wall_a')])
    updateWallTreatmentLevels()
    const before = useWallTreatmentLevelData.getState().byLevelId.get('level_a')
    resetWallTreatmentLevels()
    expect(useWallTreatmentLevelData.getState().byLevelId.size).toBe(0)
    updateWallTreatmentLevels()
    const after = useWallTreatmentLevelData.getState().byLevelId.get('level_a')
    expect(after).toEqual(before)
    expect(after?.miterDataByProud.get(0)).not.toBe(before?.miterDataByProud.get(0))
  })
})

test('treatment support settles across bounded slices and discards superseded input', () => {
  const walls = Array.from(
    { length: 100 },
    (_, index) =>
      ({
        ...wall(`wall_slice${index}`),
        start: [index * 4, 0],
        end: [index * 4 + 3, 0],
      }) as WallNode,
  )
  setWalls(walls)
  const { writes, unsubscribe } = countWrites()
  try {
    expect(advanceWallTreatmentLevels(0)).toBe(true)
    expect(writes).toEqual([])
    expect(advanceWallTreatmentLevels(0)).toBe(true)
    const changed = { ...walls[0]!, thickness: 0.4 }
    // Geometry can drain the dirty marks while treatment work is still queued.
    setWalls([changed, ...walls.slice(1)], [])
    let frames = 0
    while (advanceWallTreatmentLevels(0) && frames++ < 120) {
      expect(writes).toEqual([])
    }
    expect(frames).toBeGreaterThan(90)
    expect(frames).toBeLessThan(120)
    expect(writes).toEqual(['level_a'])
    expect(useWallTreatmentLevelData.getState().byLevelId.get('level_a')?.walls[0]?.thickness).toBe(
      0.4,
    )
    expect(advanceWallTreatmentLevels(0)).toBe(false)
    expect(writes).toEqual(['level_a'])
  } finally {
    unsubscribe()
  }
})

function supportScene() {
  const walls = [
    wall('wall_old'),
    { ...wall('wall_new'), start: [10, 0], end: [13, 0] } as WallNode,
    { ...wall('wall_far'), start: [20, 0], end: [23, 0] } as WallNode,
  ]
  setWalls(walls)
  const slab = SlabNode.parse({
    id: 'slab_drag',
    parentId: 'level_a',
    elevation: 0.5,
    autoFromWalls: false,
    polygon: [
      [-1, -1],
      [4, -1],
      [4, 1],
      [-1, 1],
    ],
  })
  const nodes = useScene.getState().nodes
  useScene.setState({
    nodes: {
      ...nodes,
      [slab.id]: slab,
      level_a: { ...nodes.level_a, children: [...walls.map((w) => w.id), slab.id] },
    },
  } as never)
  spatialGridManager.handleNodeCreated(slab, 'level_a')
  return { walls, slab }
}

function supportElevations() {
  const supports = useWallTreatmentLevelData.getState().byLevelId.get('level_a')!.supports!
  return ['wall_old', 'wall_new'].map((id) => supports.get(id)!.elevation)
}

test('slab transforms between slices never publish mixed support and clearing restores support', () => {
  const { slab } = supportScene()
  expect(advanceWallTreatmentLevels(0)).toBe(true)
  expect(advanceWallTreatmentLevels(0)).toBe(true)
  expect(useWallTreatmentLevelData.getState().byLevelId.size).toBe(0)
  useLiveTransforms.getState().set(slab.id, { position: [10, 0, 0], rotation: 0 })
  updateWallTreatmentLevels()
  expect(supportElevations()).toEqual([0, 0.5])
  useLiveTransforms.getState().clear(slab.id)
  updateWallTreatmentLevels()
  expect(supportElevations()).toEqual([0.5, 0])
})

test('an unchanged level finishes while another level receives a preview every frame', () => {
  const walls = Array.from(
    { length: 12 },
    (_, i) =>
      ({
        ...wall(`wall_stable${i}`, 'level_stable'),
        start: [i * 4, 0],
        end: [i * 4 + 3, 0],
      }) as WallNode,
  )
  setWalls([wall('wall_drag'), ...walls])
  for (let frame = 0; frame < 40; frame++) {
    useLiveNodeOverrides.getState().set('wall_drag', { end: [4 + frame, 0] })
    advanceWallTreatmentLevels(0)
  }
  expect(useWallTreatmentLevelData.getState().byLevelId.get('level_stable')?.walls).toEqual(walls)
  expect(
    useWallTreatmentLevelData.getState().byLevelId.get('level_a')?.walls[0]?.end[0],
  ).toBeGreaterThan(30)
})

test('continuous local edits preserve unfinished support and publish within the slice budget', () => {
  const walls = Array.from(
    { length: 20 },
    (_, i) =>
      ({
        ...wall(`wall_drag${i}`),
        start: [i * 4, 0],
        end: [i * 4 + 3, 0],
      }) as WallNode,
  )
  setWalls(walls)
  let now = 0
  const clock = spyOn(performance, 'now').mockImplementation(() => now)
  const query = spatialGridManager.getSlabSupportForWall.bind(spatialGridManager)
  const support = spyOn(spatialGridManager, 'getSlabSupportForWall').mockImplementation(
    (...args) => {
      now += 2
      return query(...args)
    },
  )
  const { writes, unsubscribe } = countWrites()
  try {
    for (let frame = 0; frame < 30; frame++) {
      useLiveNodeOverrides.getState().set(walls[0]!.id, { end: [3, frame / 100] })
      const start = now
      advanceWallTreatmentLevels(4)
      expect(now - start).toBeLessThanOrEqual(4)
    }
    expect(writes.length).toBeGreaterThan(10)
    expect(useWallTreatmentLevelData.getState().byLevelId.get('level_a')?.walls[0]?.end).toEqual([
      3, 0.29,
    ])
  } finally {
    unsubscribe()
    support.mockRestore()
    clock.mockRestore()
  }
})

test('mounted treatment system slices, holds production readiness and releases on finish or unmount', async () => {
  globalThis.cancelAnimationFrame ??= () => {}
  const globals = globalThis as Record<string, unknown>
  const previousAct = globals.IS_REACT_ACT_ENVIRONMENT
  globals.IS_REACT_ACT_ENVIRONMENT = true
  setWalls(
    Array.from(
      { length: 12 },
      (_, i) =>
        ({
          ...wall(`wall_mounted${i}`),
          start: [i * 4, 0],
          end: [i * 4 + 3, 0],
        }) as WallNode,
    ),
  )
  useScene.setState({ rootNodeIds: ['level_a'], dirtyNodes: new Set() } as never)
  sceneRegistry.nodes.set('level_a', new Group())
  let now = 0
  const clock = spyOn(performance, 'now').mockImplementation(() => now)
  const query = spatialGridManager.getSlabSupportForWall.bind(spatialGridManager)
  const support = spyOn(spatialGridManager, 'getSlabSupportForWall').mockImplementation(
    (...args) => {
      now += 2
      return query(...args)
    },
  )
  const renderer = await create(createElement(WallTreatmentMiterSystem))
  try {
    await renderer.advanceFrames(1, 0.016)
    expect(support).toHaveBeenCalledTimes(2)
    expect(useWallTreatmentLevelData.getState().byLevelId.size).toBe(0)
    expect(pendingSceneBuildCount()).toBe(1)
    await renderer.advanceFrames(5, 0.016)
    expect(useWallTreatmentLevelData.getState().byLevelId.has('level_a')).toBe(true)
    expect(pendingSceneBuildCount()).toBe(0)
    resetWallTreatmentLevels()
    await renderer.advanceFrames(1, 0.016)
    expect(pendingSceneBuildCount()).toBe(1)
  } finally {
    await renderer.unmount()
    expect(pendingSceneBuildCount()).toBe(0)
    support.mockRestore()
    clock.mockRestore()
    sceneRegistry.nodes.delete('level_a')
    globals.IS_REACT_ACT_ENVIRONMENT = previousAct
  }
})
