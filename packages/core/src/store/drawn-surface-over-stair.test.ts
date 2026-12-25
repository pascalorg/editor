import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createZone } from '../commands/structure/create-zone'
import { structureChangeBatch } from '../commands/structure/shared'
import { initSpaceDetectionSync } from '../lib/space-detection'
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
} from '../schema'
import { initializeElevatorOpeningSync } from '../systems/elevator/elevator-opening-system'
import { initializeStairOpeningSync } from '../systems/stair/stair-opening-system'
import { pauseSceneHistory, resumeSceneHistory } from './history-control'
import useScene, { clearSceneHistory } from './use-scene'

type Ring = [number, number][]
const rect = (x0: number, z0: number, x1: number, z1: number): Ring => [
  [x0, z0],
  [x1, z0],
  [x1, z1],
  [x0, z1],
]
const GROUND = 'level_drawn_0'
const UPPER = 'level_drawn_1'
const BUILDING = 'building_drawn'
const nodes = () => useScene.getState().nodes as Record<string, AnyNode>
const settle = () => new Promise((resolve) => setTimeout(resolve, 5))
const saved = () => JSON.parse(JSON.stringify(nodes())) as Record<string, AnyNode>
const openings = () =>
  Object.values(nodes()).filter((n): n is FloorOpeningNode => n.type === 'floor-opening')

/**
 * What an installed plugin with openings of its own does: on every change of a surface it writes the
 * holes back, and calls each one it has no name for `manual`.
 */
const otherOpeningWriter = () => {
  let writing = false
  return useScene.subscribeChanges((state, _previous, changedIds) => {
    if (writing) return
    const updates = [...(changedIds ?? Object.keys(state.nodes))].flatMap((id) => {
      const node = state.nodes[id as AnyNodeId]
      if (node?.type !== 'slab' && node?.type !== 'ceiling') return []
      if (node.holeMetadata.every(({ source }) => source === 'manual')) return []
      return [
        {
          id: node.id as AnyNodeId,
          data: {
            holes: node.holes,
            holeMetadata: node.holes.map(() => ({ source: 'manual' as const })),
            metadata: node.metadata,
          },
        },
      ]
    })
    if (!updates.length) return
    writing = true
    pauseSceneHistory(useScene)
    try {
      useScene.getState().updateNodes(updates)
    } finally {
      resumeSceneHistory(useScene)
      writing = false
    }
  })
}

let stops: (() => void)[] = []
const start = () => {
  stops = [
    otherOpeningWriter(),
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

const flight = (id: string, data: Record<string, unknown> = {}) =>
  StairSegmentNode.parse({
    id,
    parentId: 'stair_drawn',
    width: 1,
    length: 2.6,
    height: 2.5,
    stepCount: 12,
    ...data,
  })
const stair = (data: Record<string, unknown>, segments: AnyNode[] = []) => [
  StairNode.parse({
    id: 'stair_drawn',
    parentId: GROUND,
    position: [3, 0, 1],
    fromLevelId: GROUND,
    toLevelId: UPPER,
    slabOpeningMode: 'destination',
    children: segments.map(({ id }) => id),
    ...data,
  }),
  ...segments,
]
const owners: Record<string, () => AnyNode[]> = {
  'straight stair': () => stair({}, [flight('sseg_a')]),
  'stair with a landing': () =>
    stair({}, [
      flight('sseg_a', { length: 1.6, height: 1.25, stepCount: 6 }),
      flight('sseg_b', { segmentType: 'landing', length: 1, height: 0 }),
      flight('sseg_c', { length: 1.6, height: 1.25, stepCount: 6, attachmentSide: 'left' }),
    ]),
  'curved stair': () =>
    stair({ stairType: 'curved', position: [4, 0, 3], innerRadius: 0.9, width: 1, stepCount: 14 }),
  lift: () => [
    ElevatorNode.parse({
      id: 'elevator_drawn',
      parentId: BUILDING,
      position: [3, 0, 2],
      fromLevelId: GROUND,
      toLevelId: UPPER,
      width: 1.6,
      depth: 1.6,
    }),
  ],
}

/** `current`: with the versions the save carries. Without them the whole upgrade runs again. */
const load = async (scene: Record<string, AnyNode>, current = false) => {
  const { familyVersions } = useScene.getState()
  stop()
  useScene.getState().unloadScene()
  useScene
    .getState()
    .setScene(
      structuredClone(scene) as never,
      [BUILDING as AnyNodeId],
      current ? { familyVersions } : undefined,
    )
  clearSceneHistory()
  start()
  await settle()
}
const open = async () => {
  const list = [
    BuildingNode.parse({ id: BUILDING, children: [GROUND, UPPER] }),
    LevelNode.parse({ id: GROUND, parentId: BUILDING, level: 0, height: 2.5 }),
    LevelNode.parse({ id: UPPER, parentId: BUILDING, level: 1, height: 2.5 }),
  ]
  await load(Object.fromEntries(list.map((n) => [n.id, n])))
  const plan = createZone(nodes(), {
    levelId: GROUND,
    polygon: rect(0, 0, 9, 8),
    enclose: true,
    mintId: generateId,
    name: 'Hall',
  })
  useScene.getState().applyNodeChanges(structureChangeBatch(plan.changes))
  await settle()
}
const add = async (list: AnyNode[]) => {
  useScene.getState().applyNodeChanges({
    create: list.map((node) => ({ node, parentId: node.parentId as AnyNodeId })),
  })
  await settle()
}
const drawn = {
  slab: () => SlabNode.parse({ id: 'slab_drawn', parentId: UPPER, polygon: rect(-1, -1, 12, 11) }),
  ceiling: () =>
    CeilingNode.parse({
      id: 'ceiling_drawn',
      parentId: GROUND,
      polygon: rect(-1, -1, 12, 11),
      height: 2.45,
    }),
}
type Side = keyof typeof drawn
const surface = (side: Side) => nodes()[`${side}_drawn`] as SlabNode | CeilingNode
const box = (ring: Ring) => [
  Math.min(...ring.map(([x]) => x)),
  Math.min(...ring.map(([, z]) => z)),
  Math.max(...ring.map(([x]) => x)),
  Math.max(...ring.map(([, z]) => z)),
]
/** The holes of the surface, and that each belongs to the one owner. */
const owned = (side: Side, ownerId: string) => {
  const { holes, holeMetadata } = surface(side)
  expect(holeMetadata).toHaveLength(holes.length)
  for (const metadata of holeMetadata) {
    expect(metadata.source).toBe('floor-opening')
    expect(nodes()[metadata.openingId!]).toMatchObject({ type: 'floor-opening', ownerId })
  }
  return holes as Ring[]
}

for (const side of ['slab', 'ceiling'] as const)
  for (const [name, make] of Object.entries(owners))
    for (const order of ['before', 'after'] as const)
      describe(`a ${side} drawn ${order} the ${name}`, () => {
        const build = async () => {
          await open()
          const list = make()
          if (order === 'before') await add([drawn[side]()])
          await add(list)
          if (order === 'after') await add([drawn[side]()])
          return list[0]!.id
        }
        const move = async (id: string) => {
          const { position } = nodes()[id] as StairNode
          useScene.getState().updateNode(
            id as AnyNodeId,
            {
              position: [position[0] + 2, position[1], position[2] + 1],
            } as Partial<AnyNode>,
          )
          await settle()
        }

        test('its hole is the owner’s, moves and goes with it, and comes back', async () => {
          const id = await build()
          const first = owned(side, id)
          expect(first).toHaveLength(1)
          const before = saved()

          await move(id)
          const moved = owned(side, id)
          expect(moved).toHaveLength(1)
          for (const [i, value] of box(moved[0]!).entries())
            expect(value).toBeCloseTo(box(first[0]!)[i]! + (i % 2 ? 1 : 2), 3)
          const after = saved()
          useScene.temporal.getState().undo()
          await settle()
          expect(saved()).toEqual(before)
          useScene.temporal.getState().redo()
          await settle()
          expect(saved()).toEqual(after)

          useScene.getState().deleteNode(id as AnyNodeId)
          await settle()
          expect(surface(side).holes).toEqual([])
          expect(openings()).toEqual([])
          useScene.temporal.getState().undo()
          await settle()
          expect(saved()).toEqual(after)
          useScene.temporal.getState().redo()
          await settle()
          expect(surface(side).holes).toEqual([])
          expect(openings()).toEqual([])
        })

        test('opening it again changes nothing, and it still follows', async () => {
          const id = await build()
          const first = saved()
          for (const current of [true, false, false, true]) {
            await load(saved(), current)
            expect(saved()).toEqual(first)
          }
          await move(id)
          expect(owned(side, id)).toHaveLength(1)
          useScene.getState().deleteNode(id as AnyNodeId)
          await settle()
          expect(surface(side).holes).toEqual([])
        })

        test('a scene saved with unmarked copies of it opens with the one hole, and keeps every hand-made one', async () => {
          const id = await build()
          const first = saved()
          const broken = saved()
          const target = broken[`${side}_drawn`] as SlabNode
          const cut = target.holes[0]!
          const byHand = [rect(9.5, 8.5, 10.5, 9.5), cut.map(([x, z]) => [x + 0.01, z]) as Ring]
          target.holes = [cut, ...byHand, cut, cut]
          target.holeMetadata = target.holes.map(() => ({ source: 'manual' as const }))
          await load(broken)
          const healed = surface(side)
          const manual = healed.holes.filter((_, i) => healed.holeMetadata[i]!.source === 'manual')
          expect(manual).toEqual(byHand)
          expect(healed.holes).toHaveLength(3)
          expect(openings()).toEqual(
            Object.values(first).filter((n): n is FloorOpeningNode => n.type === 'floor-opening'),
          )
          const once = saved()
          await load(saved())
          expect(saved()).toEqual(once)
          useScene.getState().deleteNode(id as AnyNodeId)
          await settle()
          expect(surface(side).holes).toEqual(byHand)
        })
      })

for (const [name, make] of Object.entries(owners))
  test(`the ${name} deleted as the first edit after a slab is drawn takes every hole of its own`, async () => {
    await open()
    // Its writes would bring the room detection up to date before the delete.
    stops[0]!()
    await add(make())
    // As the drawing tools write it: straight to the document, the holes joining the same edit.
    useScene.transaction(() =>
      useScene.document.transact({ origin: 'local', history: 'record' }, (tx) =>
        tx.createNode(drawn.slab(), UPPER as AnyNodeId),
      ),
    )
    await settle()
    const owner = make()[0]!.id as AnyNodeId
    expect(new Set(openings().map(({ parentId }) => parentId))).toEqual(new Set([GROUND, UPPER]))
    const before = saved()
    useScene.getState().deleteNode(owner)
    await settle()
    expect(openings()).toEqual([])
    for (const node of Object.values(nodes()))
      if (node.type === 'slab' || node.type === 'ceiling') expect(node.holes).toEqual([])
    useScene.temporal.getState().undo()
    await settle()
    expect(saved()).toEqual(before)
  })

for (const [name, make] of Object.entries(owners))
  test(`a move of the ${name} under a slab hung low from the storey above is undone exactly`, async () => {
    await open()
    await add(make())
    await add([{ ...drawn.slab(), elevation: -2.45 } as AnyNode])
    const id = make()[0]!.id as AnyNodeId
    const before = saved()
    const [x, y, z] = (nodes()[id] as StairNode).position
    useScene.getState().updateNode(id, { position: [x + 2, y, z + 1] } as Partial<AnyNode>)
    await settle()
    const after = saved()
    useScene.temporal.getState().undo()
    await settle()
    expect(saved()).toEqual(before)
    useScene.temporal.getState().redo()
    await settle()
    expect(saved()).toEqual(after)
  })

test('a hole made by hand on the outline of a marked one stays, and only a new outline makes a hole somebody’s own', async () => {
  await open()
  await add([drawn.slab()])
  await add(owners['straight stair']!())
  const cut = surface('slab').holes[0] as Ring
  const { openingId } = surface('slab').holeMetadata[0]!
  const manual = { source: 'manual' as const }
  const write = (holes: Ring[], holeMetadata: unknown[]) => {
    stop()
    useScene
      .getState()
      .updateNode('slab_drawn' as AnyNodeId, { holes, holeMetadata } as Partial<AnyNode>)
    return surface('slab').holeMetadata
  }
  const mark = { source: 'floor-opening', openingId }
  expect(write([cut, cut], [manual, mark])).toEqual([manual, mark] as never)
  expect(write([cut, cut], [manual, manual])).toEqual([mark, manual] as never)
  expect(write([rect(4, 4, 5, 5)], [manual])).toEqual([manual])
})
