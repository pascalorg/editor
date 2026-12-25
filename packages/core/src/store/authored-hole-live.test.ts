import { afterEach, beforeEach, expect, test } from 'bun:test'
import { createZone } from '../commands/structure/create-zone'
import { structureChangeBatch } from '../commands/structure/shared'
import { area } from '../lib/polygon-boolean'
import { initSpaceDetectionSync } from '../lib/space-detection'
import {
  type AnyNode,
  BuildingNode,
  CeilingNode,
  ElevatorNode,
  generateId,
  LevelNode,
  SlabNode,
  StairNode,
  StairSegmentNode,
} from '../schema'
import { initializeElevatorOpeningSync } from '../systems/elevator/elevator-opening-system'
import { authorStairOpeningPatches, surfaceHoleOwner } from '../systems/owned-floor-openings'
import { initializeStairOpeningSync } from '../systems/stair/stair-opening-system'
import useScene, { clearSceneHistory } from './use-scene'

type Ring = [number, number][]
type Surface = SlabNode | CeilingNode

const rect = (x0: number, z0: number, x1: number, z1: number): Ring => [
  [x0, z0],
  [x1, z0],
  [x1, z1],
  [x0, z1],
]
const frames = {
  requestAnimationFrame: globalThis.requestAnimationFrame,
  cancelAnimationFrame: globalThis.cancelAnimationFrame,
}
const LEVELS = ['level_hole_0', 'level_hole_1', 'level_hole_2'] as const
let stops: (() => void)[] = []

const nodes = () => useScene.getState().nodes as Record<string, AnyNode>
const settle = async () => {
  for (let index = 0; index < 8; index++) await Promise.resolve()
}
const surfaces = (levelId: string, type: 'slab' | 'ceiling') =>
  Object.values(nodes()).filter(
    (node): node is Surface => node.parentId === levelId && node.type === type,
  )
const holesOf = (levelId: string, type: 'slab' | 'ceiling') =>
  surfaces(levelId, type).flatMap((surface) => surface.holes as Ring[])
const span = (ring: Ring) => [
  Math.min(...ring.map(([x]) => x)),
  Math.max(...ring.map(([x]) => x)),
  Math.min(...ring.map(([, z]) => z)),
  Math.max(...ring.map(([, z]) => z)),
]
const expectHole = (levelId: string, type: 'slab' | 'ceiling', box: number[]) => {
  const holes = holesOf(levelId, type)
  expect(holes).toHaveLength(1)
  for (const [index, value] of span(holes[0]!).entries()) expect(value).toBeCloseTo(box[index]!, 3)
}
/** Reshapes the hole of the level's surface the way a corner drag does. */
const reshape = (levelId: string, type: 'slab' | 'ceiling', ring: Ring) => {
  const surface = surfaces(levelId, type).find((entry) => entry.holes.length)!
  const owner = surfaceHoleOwner(nodes(), surface, 0)!
  const patches = authorStairOpeningPatches(nodes(), owner.opening!.id, ring)
  useScene.getState().updateNodes(patches)
  return { owner, patches }
}

beforeEach(() => {
  globalThis.requestAnimationFrame = ((callback: FrameRequestCallback) => {
    callback(0)
    return 1
  }) as typeof requestAnimationFrame
  globalThis.cancelAnimationFrame = () => {}
  const building = BuildingNode.parse({ id: 'building_hole', children: [...LEVELS] })
  const levels = LEVELS.map((id, level) => LevelNode.parse({ id, parentId: building.id, level }))
  useScene.setState({
    nodes: Object.fromEntries([building, ...levels].map((node) => [node.id, node])) as never,
    rootNodeIds: [building.id],
    dirtyNodes: new Set(),
    materials: {},
    collections: {},
    readOnly: false,
  })
  clearSceneHistory()
  stops = [
    initSpaceDetectionSync(useScene, { getState: () => ({ spaces: {}, setSpaces: () => {} }) }),
    initializeElevatorOpeningSync(),
    initializeStairOpeningSync(),
  ]
})
afterEach(() => {
  for (const stop of stops.reverse()) stop()
  clearSceneHistory()
  Object.assign(globalThis, frames)
})

test('a lift hole reshaped on one floor cuts the whole shaft and follows the lift', async () => {
  for (const levelId of LEVELS)
    useScene.getState().applyNodeChanges(
      structureChangeBatch(
        createZone(nodes(), {
          levelId,
          polygon: rect(0, 0, 8, 6),
          enclose: true,
          mintId: generateId,
        }).changes,
      ),
    )
  await settle()
  const lift = ElevatorNode.parse({
    id: 'elevator_hole',
    parentId: 'building_hole',
    position: [4, 0, 3],
    width: 1.6,
    depth: 1.6,
    fromLevelId: LEVELS[0],
    toLevelId: LEVELS[2],
  })
  useScene.getState().createNode(lift, 'building_hole' as never)
  await settle()
  expect(holesOf(LEVELS[1], 'slab')).toHaveLength(1)
  expect(holesOf(LEVELS[1], 'ceiling')).toHaveLength(1)

  const { owner } = reshape(LEVELS[1], 'slab', rect(2.5, 1.5, 5.5, 4.5))
  expect(owner).toMatchObject({ source: 'elevator', ownerId: lift.id })
  await settle()
  const box = [2.5, 5.5, 1.5, 4.5]
  for (const [levelId, type] of [
    [LEVELS[1], 'slab'],
    [LEVELS[2], 'slab'],
    [LEVELS[0], 'ceiling'],
    [LEVELS[1], 'ceiling'],
  ] as const)
    expectHole(levelId, type, box)

  // Touching the lift re-syncs it: the drawn shape stays, and moves with it.
  useScene.getState().updateNode(lift.id, { name: 'Main lift' })
  await settle()
  expectHole(LEVELS[2], 'slab', box)
  useScene.getState().updateNode(lift.id, { position: [4.5, 0, 3] })
  await settle()
  expectHole(LEVELS[1], 'slab', [3, 6, 1.5, 4.5])
  expectHole(LEVELS[0], 'ceiling', [3, 6, 1.5, 4.5])

  // A storey the lift no longer serves heals.
  useScene.getState().updateNode(lift.id, { toLevelId: LEVELS[1] })
  await settle()
  expect(holesOf(LEVELS[2], 'slab')).toEqual([])
  expectHole(LEVELS[1], 'slab', [3, 6, 1.5, 4.5])
})

test('a stair hole in a hand-drawn floor and ceiling keeps the shape it is given', async () => {
  const slab = SlabNode.parse({
    id: 'slab_hole',
    parentId: LEVELS[1],
    polygon: rect(0, 0, 8, 6),
  })
  const ceiling = CeilingNode.parse({
    id: 'ceiling_hole',
    parentId: LEVELS[0],
    polygon: rect(0, 0, 8, 6),
  })
  const stair = StairNode.parse({
    id: 'stair_hole',
    parentId: LEVELS[0],
    fromLevelId: LEVELS[0],
    toLevelId: LEVELS[1],
    slabOpeningMode: 'destination',
    position: [3, 0, 1],
    children: ['sseg_hole'],
  })
  const flight = StairSegmentNode.parse({
    id: 'sseg_hole',
    parentId: stair.id,
    length: 3,
    height: 3,
    width: 1,
  })
  useScene
    .getState()
    .applyNodeChanges(
      structureChangeBatch([slab, ceiling, stair, flight].map((node) => ({ op: 'create', node }))),
    )
  await settle()
  expect(holesOf(LEVELS[1], 'slab')).toHaveLength(1)
  expect(holesOf(LEVELS[0], 'ceiling')).toHaveLength(1)
  const { owner, patches } = reshape(LEVELS[0], 'ceiling', rect(2, 1, 4.5, 4))
  expect(owner).toMatchObject({ source: 'stair', ownerId: stair.id })
  expect(patches).toHaveLength(2)
  await settle()
  expectHole(LEVELS[1], 'slab', [2, 4.5, 1, 4])
  expectHole(LEVELS[0], 'ceiling', [2, 4.5, 1, 4])
  useScene.getState().updateNode(stair.id, { position: [3.5, 0, 1] })
  await settle()
  expectHole(LEVELS[1], 'slab', [2.5, 5, 1, 4])
  expect(area([{ outer: holesOf(LEVELS[0], 'ceiling')[0]!, holes: [] }])).toBeCloseTo(7.5, 3)
})

/** A stair and a hand-drawn floor above and ceiling below it, as one edit. */
function handDrawn(polygon: Ring) {
  const slab = SlabNode.parse({ id: 'slab_hole', parentId: LEVELS[1], polygon })
  const ceiling = CeilingNode.parse({ id: 'ceiling_hole', parentId: LEVELS[0], polygon })
  const stair = StairNode.parse({
    id: 'stair_hole',
    parentId: LEVELS[0],
    fromLevelId: LEVELS[0],
    toLevelId: LEVELS[1],
    slabOpeningMode: 'destination',
    position: [3, 0, 1],
    children: ['sseg_hole'],
  })
  const flight = StairSegmentNode.parse({
    id: 'sseg_hole',
    parentId: stair.id,
    length: 3,
    height: 3,
    width: 1,
  })
  useScene
    .getState()
    .applyNodeChanges(
      structureChangeBatch([slab, ceiling, stair, flight].map((node) => ({ op: 'create', node }))),
    )
  return stair
}

test('a reshaped hole comes back when its stair moves off the floor and returns', async () => {
  const stair = handDrawn(rect(0, 0, 8, 6))
  await settle()
  reshape(LEVELS[1], 'slab', rect(2, 1, 4.5, 4))
  await settle()
  useScene.getState().updateNode(stair.id, { position: [30, 0, 1] })
  await settle()
  expect(holesOf(LEVELS[1], 'slab')).toEqual([])
  expect(holesOf(LEVELS[0], 'ceiling')).toEqual([])
  useScene.getState().updateNode(stair.id, { position: [3, 0, 1] })
  await settle()
  expectHole(LEVELS[1], 'slab', [2, 4.5, 1, 4])
  expectHole(LEVELS[0], 'ceiling', [2, 4.5, 1, 4])
})

test('a hole across a notch stays its two pieces however often the stair is touched', async () => {
  // A U: the hole's middle falls in the notch.
  const stair = handDrawn([
    [0, 0],
    [8, 0],
    [8, 6],
    [5, 6],
    [5, 2],
    [3, 2],
    [3, 6],
    [0, 6],
  ])
  await settle()
  reshape(LEVELS[1], 'slab', rect(2, 3, 6, 4))
  for (const name of ['First', 'Second', 'Third']) {
    useScene.getState().updateNode(stair.id, { name })
    await settle()
    expect(holesOf(LEVELS[1], 'slab')).toHaveLength(2)
    expect(holesOf(LEVELS[0], 'ceiling')).toHaveLength(2)
  }
})

/** A stair from the first storey through the second to the third, each a 14 by 6 room. */
function throughThree() {
  for (const levelId of LEVELS)
    useScene.getState().applyNodeChanges(
      structureChangeBatch(
        createZone(nodes(), {
          levelId,
          polygon: rect(0, 0, 14, 6),
          enclose: true,
          mintId: generateId,
        }).changes,
      ),
    )
  const stair = StairNode.parse({
    id: 'stair_two',
    parentId: LEVELS[0],
    fromLevelId: LEVELS[0],
    toLevelId: LEVELS[2],
    slabOpeningMode: 'destination',
    position: [7, 0, 0.5],
    stepCount: 32,
    children: ['sseg_two'],
  })
  const flight = StairSegmentNode.parse({
    id: 'sseg_two',
    parentId: stair.id,
    length: 5,
    height: 5,
    width: 1,
  })
  useScene
    .getState()
    .applyNodeChanges(structureChangeBatch([stair, flight].map((node) => ({ op: 'create', node }))))
  return stair
}

for (const [type, other, levels] of [
  ['slab', 'ceiling', [LEVELS[1], LEVELS[0]]],
  ['ceiling', 'slab', [LEVELS[1], LEVELS[2]]],
] as const)
  test(`the ${type} hole of a storey a stair passes keeps its shape, apart from the storey's other hole`, async () => {
    const stair = throughThree()
    await settle()
    const middle = LEVELS[1]
    const kept = holesOf(middle, other).map(span)
    expect(kept).toHaveLength(1)
    expect(holesOf(middle, type)).toHaveLength(1)

    const surface = surfaces(middle, type).find((entry) => entry.holes.length)!
    const owner = surfaceHoleOwner(nodes(), surface, 0)!
    const patches = authorStairOpeningPatches(
      nodes(),
      owner.opening!.id,
      rect(6, 1, 9, 5),
      type === 'slab' ? 'floor' : 'ceiling',
    )
    // The floor and the ceiling under it: one void.
    expect(patches).toHaveLength(2)
    useScene.getState().updateNodes(patches)
    await settle()
    const box = [6, 9, 1, 5]
    expectHole(middle, type, box)
    expectHole(levels[1], other, box)
    // The storey's other hole is another void: it still follows the stair.
    expect(holesOf(middle, other).map(span)).toEqual(kept)

    // Selected again, reached from the other surface of the storey, the right opening answers.
    const again = surfaceHoleOwner(nodes(), surfaces(middle, type)[0]!, 0)!
    expect(again.opening).toMatchObject({ drawnOn: type === 'slab' ? 'floor' : 'ceiling' })

    // Opened again, the storey still has both.
    useScene.getState().setScene(structuredClone(nodes()) as never, ['building_hole'] as never)
    await settle()
    expectHole(middle, type, box)
    expectHole(levels[1], other, box)
    expect(holesOf(middle, other).map(span)).toEqual(kept)

    useScene.getState().updateNode(stair.id, { position: [8, 0, 0.5] })
    await settle()
    expectHole(middle, type, [7, 10, 1, 5])
    expectHole(levels[1], other, [7, 10, 1, 5])
    expect(holesOf(middle, other).map(span)[0]![0]).toBeCloseTo(kept[0]![0]! + 1, 3)

    // The stair now ends on the storey it passed: what it no longer passes heals.
    useScene.getState().updateNode(stair.id, { toLevelId: middle })
    await settle()
    expect(holesOf(LEVELS[2], 'slab')).toEqual([])
    expect(holesOf(middle, 'ceiling')).toEqual([])
    expect(holesOf(middle, 'slab')).toHaveLength(1)
  })

test('a floor and its ceiling, each drawn by hand around one stair, both open again as drawn', async () => {
  const stair = throughThree()
  await settle()
  const sides = [
    ['slab', 'floor', [...rect(6, 1, 9, 5), [5, 3]] as Ring],
    [
      'ceiling',
      'ceiling',
      [
        [6, 1],
        [9, 1],
        [8, 5],
      ] as Ring,
    ],
  ] as const
  for (const [type, side, ring] of sides) {
    const { opening } = surfaceHoleOwner(nodes(), surfaces(LEVELS[1], type)[0]!, 0)!
    useScene.getState().updateNodes(authorStairOpeningPatches(nodes(), opening!.id, ring, side))
    await settle()
  }
  const drawn = () => sides.map(([type]) => holesOf(LEVELS[1], type))
  const corners = () => drawn().map((rings) => rings.map((ring) => ring.length))
  expect(corners()).toEqual([[5], [3]])
  const before = drawn()
  useScene.getState().setScene(structuredClone(nodes()) as never, ['building_hole'] as never)
  await settle()
  expect(drawn()).toEqual(before)
  useScene.getState().updateNode(stair.id, { position: [8, 0, 0.5] })
  await settle()
  expect(corners()).toEqual([[5], [3]])
})

test('a stair and its asynchronously derived openings do not block earlier history', async () => {
  for (const levelId of LEVELS.slice(0, 2))
    useScene.getState().applyNodeChanges(
      structureChangeBatch(
        createZone(nodes(), {
          levelId,
          polygon: rect(0, 0, 8, 6),
          enclose: true,
          mintId: generateId,
        }).changes,
      ),
    )
  await settle()
  const stair = StairNode.parse({
    parentId: LEVELS[0],
    fromLevelId: LEVELS[0],
    toLevelId: LEVELS[1],
    slabOpeningMode: 'destination',
    position: [3, 0, 1],
    children: ['sseg_late'],
  })
  const flight = StairSegmentNode.parse({
    id: 'sseg_late',
    parentId: stair.id,
    length: 3,
    height: 3,
    width: 1,
  })
  useScene.transaction(() =>
    useScene.document.transact({ origin: 'local', history: 'record' }, (tx) =>
      tx.applyNodeChanges({
        create: [stair, flight].map((node) => ({ node, parentId: node.parentId! })),
        update: [],
        delete: [],
      }),
    ),
  )
  await settle()
  expect(holesOf(LEVELS[1], 'slab')).toHaveLength(1)
  useScene.temporal.getState().undo()
  await settle()
  expect(nodes()[stair.id]).toBeUndefined()
  expect(holesOf(LEVELS[1], 'slab')).toEqual([])
  useScene.temporal.getState().redo()
  await settle()
  expect(holesOf(LEVELS[1], 'slab')).toHaveLength(1)
  useScene.temporal.getState().undo(2)
  await settle()
  expect(nodes()[stair.id]).toBeUndefined()
  expect(surfaces(LEVELS[1], 'slab')).toHaveLength(0)
})

test('turning the opening off and undoing restores the drawn outline on both surfaces', async () => {
  const stair = handDrawn(rect(0, 0, 8, 6))
  await settle()
  const { owner } = reshape(LEVELS[1], 'slab', rect(2, 1, 4.5, 4))
  await settle()
  const drawn = nodes()[owner.opening!.id]
  clearSceneHistory()
  useScene.getState().updateNode(stair.id, { slabOpeningMode: 'none' })
  await settle()
  for (let i = 0; i < 2; i++) {
    expect(holesOf(LEVELS[1], 'slab')).toEqual([])
    expect(holesOf(LEVELS[0], 'ceiling')).toEqual([])
    useScene.temporal.getState().undo()
    await settle()
    expectHole(LEVELS[1], 'slab', [2, 4.5, 1, 4])
    expectHole(LEVELS[0], 'ceiling', [2, 4.5, 1, 4])
    expect(nodes()[owner.opening!.id]).toEqual(drawn)
    useScene.temporal.getState().redo()
    await settle()
  }
})
