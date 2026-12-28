import { afterEach, beforeEach, expect, test } from 'bun:test'
import { createZone } from '../commands/structure/create-zone'
import { structureChangeBatch } from '../commands/structure/shared'
import {
  initSpaceDetectionSync,
  pauseSpaceDetection,
  resumeSpaceDetection,
} from '../lib/space-detection'
import { applyStructureReconciliation } from '../lib/structure-commit'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  CeilingNode,
  ElevatorNode,
  type FloorOpeningNode,
  generateId,
  LevelNode,
  SlabNode,
  StairNode,
  StairSegmentNode,
  type ZoneNode,
} from '../schema'
import { reconcileDocument } from '../systems/document-reconcile'
import { initializeElevatorOpeningSync } from '../systems/elevator/elevator-opening-system'
import { authorStairOpeningPatches } from '../systems/owned-floor-openings'
import { initializeStairOpeningSync } from '../systems/stair/stair-opening-system'
import { runSettlingDocument } from './document-settling'
import {
  pauseSceneHistory,
  resumeSceneHistory,
  type SceneCommit,
  subscribeSceneCommits,
} from './history-control'
import useScene, { clearSceneHistory } from './use-scene'

const rect = (x0: number, z0: number, x1: number, z1: number): [number, number][] => [
  [x0, z0],
  [x1, z0],
  [x1, z1],
  [x0, z1],
]
const GROUND = 'level_over_0'
const UPPER = 'level_over_1'
const STAIR = 'stair_over'
const LIFT = 'elevator_over'
const nodes = () => useScene.getState().nodes as Record<string, AnyNode>
const settle = () => new Promise((resolve) => setTimeout(resolve, 5))
const openings = () =>
  Object.values(nodes()).filter((n): n is FloorOpeningNode => n.type === 'floor-opening')
const surface = (level: string, type: 'slab' | 'ceiling') =>
  Object.values(nodes()).find((n) => n.parentId === level && n.type === type) as CeilingNode
/** Holes in each surface of the void: the ceiling below and the floor above. */
const holes = () => [
  surface(GROUND, 'ceiling')?.holes?.length ?? 0,
  surface(UPPER, 'slab')?.holes?.length ?? 0,
]
const room = (level: string, name: string, polygon = rect(0, 0, 8, 6)) => {
  const plan = createZone(nodes(), {
    levelId: level,
    polygon,
    enclose: true,
    mintId: generateId,
    name,
  })
  useScene.getState().applyNodeChanges(structureChangeBatch(plan.changes))
}

let stops: (() => void)[] = []
const start = () => {
  stops = [
    initSpaceDetectionSync(useScene, { getState: () => ({ spaces: {}, setSpaces: () => {} }) }),
    initializeStairOpeningSync(),
    initializeElevatorOpeningSync(),
  ]
}
const stop = () => {
  for (const end of stops) end()
}
const frames = [globalThis.requestAnimationFrame, globalThis.cancelAnimationFrame] as const
beforeEach(() => {
  globalThis.requestAnimationFrame = ((callback: FrameRequestCallback) => {
    callback(0)
    return 1
  }) as typeof requestAnimationFrame
  globalThis.cancelAnimationFrame = () => {}
})
afterEach(() => {
  stop()
  globalThis.requestAnimationFrame = frames[0]
  globalThis.cancelAnimationFrame = frames[1]
})

function open(owner: 'stair' | 'elevator') {
  const segment = StairSegmentNode.parse({
    id: 'sseg_over',
    parentId: STAIR,
    width: 1,
    length: 2.6,
    height: 2.5,
    stepCount: 12,
  })
  const stair = StairNode.parse({
    id: STAIR,
    parentId: GROUND,
    position: [3, 0, 1],
    fromLevelId: GROUND,
    toLevelId: UPPER,
    slabOpeningMode: 'destination',
    children: [segment.id],
  })
  const lift = ElevatorNode.parse({
    id: LIFT,
    parentId: 'building_over',
    position: [3, 0, 2],
    fromLevelId: GROUND,
    toLevelId: UPPER,
    width: 1.6,
    depth: 1.6,
  })
  const own = owner === 'stair' ? [stair, segment] : [lift]
  const list = [
    BuildingNode.parse({
      id: 'building_over',
      children: [GROUND, UPPER, ...(owner === 'stair' ? [] : [LIFT])],
    }),
    LevelNode.parse({
      id: GROUND,
      parentId: 'building_over',
      level: 0,
      height: 2.5,
      children: owner === 'stair' ? [STAIR] : [],
    }),
    LevelNode.parse({ id: UPPER, parentId: 'building_over', level: 1, height: 2.5 }),
    ...own,
  ]
  useScene.setState({
    nodes: Object.fromEntries(list.map((n) => [n.id, n])) as Record<AnyNodeId, AnyNode>,
    rootNodeIds: ['building_over' as AnyNodeId],
    dirtyNodes: new Set(),
    materials: {},
    collections: {},
    readOnly: false,
  })
  clearSceneHistory()
  start()
}

test.each(['stair', 'elevator'] as const)(
  'closing rooms around a %s opens the ceiling and the floor over it, saved as loaded',
  async (owner) => {
    open(owner)
    await settle()
    room(GROUND, 'Hall')
    await settle()
    expect(holes()).toEqual([1, 0])
    room(UPPER, 'Landing')
    await settle()
    expect(holes()).toEqual([1, 1])
    useScene.temporal.getState().undo()
    useScene.temporal.getState().undo()
    await settle()
    expect(surface(GROUND, 'ceiling')).toBeUndefined()
    useScene.temporal.getState().redo()
    useScene.temporal.getState().redo()
    await settle()
    expect(holes()).toEqual([1, 1])

    const saved = JSON.parse(JSON.stringify(nodes())) as Record<string, AnyNode>
    stop()
    useScene.getState().setScene(structuredClone(saved) as never, ['building_over' as AnyNodeId])
    start()
    await settle()
    expect(JSON.parse(JSON.stringify(nodes()))).toEqual(saved)
  },
)

test('a room opened and closed again around a stair gets its hole back', async () => {
  open('stair')
  await settle()
  room(GROUND, 'Hall')
  await settle()
  const wall = Object.values(nodes()).find((n) => n.type === 'wall' && n.parentId === GROUND)!
  useScene.getState().deleteNode(wall.id)
  await settle()
  const { links: _links, ...bare } = wall as Extract<AnyNode, { type: 'wall' }>
  useScene.getState().createNode({ ...bare, id: 'wall_again' } as AnyNode, GROUND as AnyNodeId)
  await settle()
  expect(surface(GROUND, 'ceiling')).toBeDefined()
  expect(holes()).toEqual([1, 0])
})

test('one settled pass gives the same as the live editor, so a saved edit is complete', async () => {
  open('stair')
  await settle()
  stop()
  const before = nodes()
  const ceiling = CeilingNode.parse({
    id: 'ceiling_over',
    parentId: GROUND,
    polygon: rect(0, 0, 8, 6),
  })
  useScene.getState().createNode(ceiling, GROUND as AnyNodeId)
  reconcileDocument(useScene, before as never)
  expect(holes()).toEqual([1, 0])
})

test('a hole that a person reshaped stays theirs when its ceiling is split', async () => {
  open('stair')
  await settle()
  room(GROUND, 'Hall')
  room(UPPER, 'Landing')
  await settle()
  const drawn = rect(2, 0.5, 5, 4)
  useScene
    .getState()
    .updateNodes(
      authorStairOpeningPatches(
        nodes(),
        openings().find((o) => o.parentId === UPPER)!.id,
        drawn,
      ) as never,
    )
  await settle()
  const shaped = openings()
  const again = CeilingNode.parse({
    id: 'ceiling_again',
    parentId: GROUND,
    polygon: rect(0, 0, 8, 6),
  })
  const old = surface(GROUND, 'ceiling')
  useScene.getState().applyNodeChanges({
    delete: [old.id as AnyNodeId],
    create: [{ node: again, parentId: GROUND as AnyNodeId }],
  })
  await settle()
  expect(openings()).toEqual(shaped)
})

test('an opening that a person took away does not return with another ceiling', async () => {
  open('stair')
  await settle()
  room(GROUND, 'Hall')
  room(UPPER, 'Landing')
  await settle()
  const below = openings().find((o) => o.parentId === GROUND)!
  useScene.getState().deleteNode(below.id)
  await settle()
  expect(openings().map((o) => o.parentId)).toEqual([])
  useScene.getState().createNode(
    CeilingNode.parse({
      id: 'ceiling_lower',
      parentId: GROUND,
      polygon: rect(1, 0, 7, 5),
      height: 2.4,
    }),
    GROUND as AnyNodeId,
  )
  await settle()
  expect(openings().map((o) => o.parentId)).toEqual([])
})

test('a ceiling enlarged over a stair is opened, and its other opening is left alone', async () => {
  open('stair')
  await settle()
  room(UPPER, 'Landing')
  await settle()
  const above = openings()
  const small = CeilingNode.parse({
    id: 'ceiling_small',
    parentId: GROUND,
    polygon: rect(5, 0, 8, 6),
  })
  useScene.getState().createNode(small, GROUND as AnyNodeId)
  await settle()
  expect(openings()).toEqual(above)
  useScene.getState().updateNode(small.id, { polygon: rect(0, 0, 8, 6) })
  await settle()
  expect(
    openings()
      .map((o) => o.parentId)
      .sort(),
  ).toEqual([GROUND, UPPER])
  expect(openings()).toContainEqual(above[0]!)
})

test.each(['stair', 'elevator'] as const)(
  'opening a scene saved without the %s opening shows it and saves nothing',
  async (owner) => {
    open(owner)
    await settle()
    stop()
    // As it was saved before: rooms closed, no opening over the stair or lift.
    const saved = nodes()
    const list = [
      CeilingNode.parse({ id: 'ceiling_kept', parentId: GROUND, polygon: rect(0, 0, 8, 6) }),
      SlabNode.parse({ id: 'slab_kept', parentId: UPPER, polygon: rect(0, 0, 8, 6) }),
    ]
    const scene = Object.fromEntries(
      Object.values(saved).map((n) => [
        n.id,
        n.type === 'level'
          ? {
              ...n,
              children: [
                ...n.children,
                ...list.filter((s) => s.parentId === n.id).map((s) => s.id),
              ],
            }
          : n,
      ]),
    )
    for (const node of list) scene[node.id] = node
    for (const mountedFirst of [false, true]) {
      useScene.getState().unloadScene()
      const local: SceneCommit[] = []
      const unsubscribe = subscribeSceneCommits((commit) => {
        if (commit.origin === 'local') local.push(commit)
      })
      if (mountedFirst) start()
      useScene.getState().setScene(structuredClone(scene) as never, ['building_over' as AnyNodeId])
      if (!mountedFirst) start()
      await settle()
      expect(openings().length).toBeGreaterThan(0)
      expect(local).toEqual([])
      unsubscribe()
      stop()
    }
  },
)

test('an opening of a lift that a person took away does not return with the next floor change', async () => {
  open('elevator')
  await settle()
  room(GROUND, 'Hall')
  room(UPPER, 'Landing')
  await settle()
  const above = openings().find((o) => o.parentId === UPPER)!
  useScene.getState().deleteNode(above.id)
  await settle()
  expect(openings().map((o) => o.parentId)).toEqual([])
  room(UPPER, 'Study', rect(20, 0, 26, 6))
  await settle()
  useScene.getState().updateNode(surface(UPPER, 'slab').id, { thickness: 0.3 } as never)
  await settle()
  expect(openings().map((o) => o.parentId)).toEqual([])
  // Moved, it stays off: that is said of the lift, not of a place.
  useScene.getState().updateNode(LIFT as AnyNodeId, { position: [3.2, 0, 2] } as never)
  await settle()
  expect(openings()).toEqual([])
  useScene.getState().updateNode(LIFT as AnyNodeId, { slabOpeningMode: 'destination' } as never)
  await settle()
  expect(
    openings()
      .map((o) => o.parentId)
      .sort(),
  ).toEqual([GROUND, UPPER])
  useScene.getState().updateNode(LIFT as AnyNodeId, { slabOpeningMode: 'none' } as never)
  await settle()
  expect(openings()).toEqual([])
  expect(holes()).toEqual([0, 0])
  useScene.temporal.getState().undo()
  await settle()
  expect(holes()).toEqual([1, 1])
})

test.each([
  ['stair', false],
  ['stair', true],
  ['elevator', false],
  ['elevator', true],
] as const)(
  'an opening of a %s closed right after it was made leaves no hole (in a batch: %s)',
  async (owner, batch) => {
    open(owner)
    await settle()
    room(GROUND, 'Hall')
    room(UPPER, 'Landing')
    await settle()
    expect(holes()).toEqual([1, 1])
    if (batch) pauseSpaceDetection()
    useScene.getState().applyNodeChanges({ delete: openings().map(({ id }) => id) })
    if (batch) resumeSpaceDetection()
    await settle()
    expect(openings()).toEqual([])
    expect(holes()).toEqual([0, 0])
  },
)

test('a floor a host takes into its neighbour’s while it settles is not one somebody deleted', async () => {
  open('stair')
  room(UPPER, 'Hall', rect(0, 0, 4, 6))
  room(UPPER, 'Garage', rect(4, 0, 8, 6))
  await settle()
  const garage = () => Object.values(nodes()).find((n) => n.name === 'Garage') as ZoneNode
  const slabs = () => Object.values(nodes()).filter((n) => n.type === 'slab').length
  const set = (floor: ZoneNode['floor']) => useScene.getState().updateNode(garage().id, { floor })
  set({ drop: 0.1 })
  await settle()
  expect(slabs()).toBe(2)
  // The host hears of the edit first and draws the floors itself, inside the edit's own step.
  stop()
  let busy = false
  const host = useScene.subscribe((_state, previous) => {
    if (busy) return
    busy = true
    pauseSceneHistory(useScene)
    runSettlingDocument(useScene, () =>
      applyStructureReconciliation(useScene, {
        levelIds: [UPPER],
        previousNodes: previous.nodes as Record<string, AnyNode>,
        mintId: generateId,
      }),
    )
    resumeSceneHistory(useScene)
    busy = false
  })
  start()
  stops.push(host)
  set(undefined)
  await settle()
  expect(slabs()).toBe(1)
  expect(garage().hasFloor).toBeUndefined()
})

test("a lift's notch follows the floor that grows over its whole shaft", async () => {
  open('elevator')
  await settle()
  const floor = SlabNode.parse({ id: 'slab_edge', parentId: UPPER, polygon: rect(3, 0, 8, 6) })
  useScene.getState().createNode(floor, UPPER as AnyNodeId)
  await settle()
  const width = () => {
    const xs = surface(UPPER, 'slab').holes[0]!.map(([x]) => x!)
    return Math.max(...xs) - Math.min(...xs)
  }
  const notch = width()
  useScene.getState().updateNode(floor.id, { polygon: rect(0, 0, 8, 6) })
  await settle()
  expect(width()).toBeCloseTo(notch * 2, 5)
})

test.each(['serviceOnlyLevelIds', 'disabledLevelIds'])(
  'a floor in the %s of a lift is opened as any other',
  async (field) => {
    open('elevator')
    await settle()
    useScene.getState().updateNode(LIFT as AnyNodeId, { [field]: [UPPER] } as never)
    room(GROUND, 'Hall')
    room(UPPER, 'Landing')
    await settle()
    expect(holes()).toEqual([1, 1])
  },
)

test.each(['stair', 'elevator'] as const)(
  'a room over a %s is one undo step, and settling it again changes nothing',
  async (owner) => {
    open(owner)
    await settle()
    const steps = () => useScene.temporal.getState().pastStates.length
    room(UPPER, 'Landing')
    await settle()
    expect(holes()[1]).toBe(1)
    expect(steps()).toBe(1)
    const settled = JSON.stringify(nodes())
    reconcileDocument(useScene, nodes() as never, { allLevels: true })
    expect(JSON.stringify(nodes())).toBe(settled)
    useScene.temporal.getState().undo()
    await settle()
    expect(openings()).toEqual([])
  },
)

test.each(['stair', 'elevator'] as const)(
  'a %s whose opening is missing keeps its floor whole when another floor changes',
  async (owner) => {
    open(owner)
    await settle()
    room(UPPER, 'Landing')
    await settle()
    // As a scene that never had it, once open: nothing is owed to the floor that was there.
    useScene.getState().deleteNode(openings()[0]!.id)
    await settle()
    clearSceneHistory()
    room(UPPER, 'Study', rect(20, 0, 26, 6))
    await settle()
    expect(openings()).toEqual([])
  },
)

test('a detached writer leaves the opening of a lift away as well', async () => {
  open('elevator')
  await settle()
  room(UPPER, 'Landing')
  await settle()
  stop()
  const landing = surface(UPPER, 'slab')
  for (const edit of [
    () => useScene.getState().deleteNode(openings()[0]!.id),
    () => useScene.getState().updateNode(landing.id, { thickness: 0.3 } as never),
  ]) {
    const before = nodes()
    edit()
    reconcileDocument(useScene, before as never)
    expect(openings()).toEqual([])
  }
})

test.each(['stair', 'elevator'] as const)(
  'a room taken down over a %s and built again is open over it, and stays with it',
  async (owner) => {
    open(owner)
    room(GROUND, 'Hall')
    room(UPPER, 'Landing')
    await settle()
    expect(holes()).toEqual([1, 1])
    const walls = Object.values(nodes()).filter((n) => n.type === 'wall' && n.parentId === UPPER)
    useScene.getState().deleteNodes(walls.map(({ id }) => id))
    await settle()
    expect(surface(UPPER, 'slab')).toBeUndefined()
    expect(holes()).toEqual([1, 0])
    room(UPPER, 'Landing')
    await settle()
    expect(holes()).toEqual([1, 1])
    expect(openings().filter(({ metadata }) => metadata.ownerPose)).toEqual([])
    const id = (owner === 'stair' ? STAIR : LIFT) as AnyNodeId
    useScene.getState().updateNode(id, { position: [5, 0, 2.5] })
    await settle()
    expect(holes()).toEqual([1, 1])
    const xs = surface(UPPER, 'slab').holes[0]!.map(([x]) => x)
    expect((Math.min(...xs) + Math.max(...xs)) / 2).toBeCloseTo(5, 0)
  },
)
