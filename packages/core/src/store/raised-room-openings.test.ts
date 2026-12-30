import { afterEach, expect, test } from 'bun:test'
import { buildLevelDuplicateCreateOps } from '../building/level-duplication'
import { createZone } from '../commands/structure/create-zone'
import { cutFloorOpening } from '../commands/structure/floor-opening'
import { structureChangeBatch } from '../commands/structure/shared'
import { area, difference, intersection, union } from '../lib/polygon-boolean'
import { cloneNodesInto } from '../registry/subtree'
import {
  closeLiveScene,
  openLiveScene,
  settle,
  snapshotOf,
} from '../runtime/__fixtures__/live-scene'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  ElevatorNode,
  LevelNode,
  SlabNode,
  StairNode,
  StairSegmentNode,
} from '../schema'
import { generateId } from '../schema/base'
import { authorStairOpeningPatches, planOwnedFloorOpenings } from '../systems/owned-floor-openings'
import { type SceneCommit, subscribeSceneCommits } from './history-control'
import useLiveNodeOverrides from './use-live-node-overrides'
import useLiveTransforms from './use-live-transforms'
import useScene, {
  applySceneSnapshot,
  clearSceneHistory,
  runSceneHistoryDraftWrite,
} from './use-scene'

afterEach(closeLiveScene)
const scene = () => useScene.getState()
const nodes = () => scene().nodes as Record<string, AnyNode>
const set = (id: string, data: object) => scene().updateNode(id as AnyNodeId, data as never)
const box = (x0: number, x1: number, z0 = 0, z1 = 6): [number, number][] => [
  [x0, z0],
  [x1, z0],
  [x1, z1],
  [x0, z1],
]

/** Storeys of 3 m, each with the rooms given, side by side. */
async function storeys(rooms: [number, number][][][]) {
  const levels = rooms.map((_, level) =>
    LevelNode.parse({ id: `level_${level}`, parentId: 'building_f', level, height: 3 }),
  )
  const building = BuildingNode.parse({ id: 'building_f', children: levels.map((l) => l.id) })
  await openLiveScene(
    snapshotOf({
      nodes: Object.fromEntries([building, ...levels].map((n) => [n.id, n])),
      rootNodeIds: [building.id],
    }),
  )
  for (const [i, outlines] of rooms.entries())
    for (const polygon of outlines)
      scene().applyNodeChanges(
        structureChangeBatch(
          createZone(nodes(), { levelId: `level_${i}`, polygon, enclose: true, mintId: generateId })
            .changes,
        ),
      )
  await settle()
}
async function stair(to: string, x = 2) {
  const span = { fromLevelId: 'level_0', toLevelId: to }
  scene().createNodes([
    {
      node: StairNode.parse({
        id: 'stair_way',
        parentId: 'level_0',
        position: [x, 0, 1],
        stairType: 'straight',
        slabOpeningMode: 'destination',
        children: ['sseg_way'],
        ...span,
      }),
      parentId: 'level_0' as AnyNodeId,
    },
    {
      node: StairSegmentNode.parse({
        id: 'sseg_way',
        parentId: 'stair_way',
        segmentType: 'stair',
        width: 1,
        length: 3,
        height: to === 'level_1' ? 3 : 6,
        stepCount: 16,
      }),
      parentId: 'stair_way' as AnyNodeId,
    },
  ])
  await settle()
}
const room = (level: number, i = 0) =>
  Object.values(nodes()).filter((n) => n.type === 'zone' && n.parentId === `level_${level}`)[i]!.id
type Hole = [number, number][]
/** What cuts each floor and ceiling, by its storey and where along x it lies. */
const holes = () =>
  Object.values(nodes())
    .flatMap((node) => {
      if (node.type !== 'slab' && node.type !== 'ceiling') return []
      return (node.holes as Hole[]).map((hole, i) => {
        const id = node.holeMetadata[i]?.openingId as AnyNodeId
        const opening = nodes()[id]
        const by = opening?.type === 'floor-opening' ? opening.source : 'room'
        const xs = hole.map(([x]) => x)
        return `${node.type}${nodes()[node.parentId!]!.type === 'level' && (nodes()[node.parentId!] as LevelNode).level} ${by} ${Math.min(...xs).toFixed(1)}-${Math.max(...xs).toFixed(1)}`
      })
    })
    .sort()
async function lift(to: string) {
  const node = ElevatorNode.parse({
    id: 'elevator_way',
    parentId: 'building_f',
    position: [2, 0, 3],
    fromLevelId: 'level_0',
    toLevelId: to,
  })
  scene().createNode(node, 'building_f' as AnyNodeId)
  await settle()
}
const wayUp = (kind: string, to: string) => (kind === 'stair' ? stair(to) : lift(to))
const at = { stair: '1.5-2.5', elevator: '0.9-3.1' }
const kinds = ['stair', 'elevator'] as const
const high = { top: { value: 5 } }
const history = () => useScene.temporal.getState()

test.each(kinds)('a %s in a room open to the storey above cuts no floor there', async (kind) => {
  await storeys([[box(0, 5)], [box(0, 8)], [box(0, 8)]])
  set(room(0), high)
  await wayUp(kind, 'level_2')
  const by = `${kind} ${at[kind]}`
  const others = [`ceiling0 ${by}`, `ceiling1 ${by}`, `slab2 ${by}`]
  const inHighRoom = [...others, 'slab1 room 0.1-5.0'].sort()
  const inLowRoom = [...others, `slab1 ${by}`].sort()
  expect(holes()).toEqual(inHighRoom)
  clearSceneHistory()
  set(room(0), { top: undefined })
  await settle()
  expect(holes()).toEqual(inLowRoom)
  history().undo()
  await settle()
  expect(holes()).toEqual(inHighRoom)
  history().redo()
  await settle()
  expect(holes()).toEqual(inLowRoom)
  set(room(0), high)
  await settle()
  expect(holes()).toEqual(inHighRoom)
})

test.each(kinds)('a local replacement includes the openings of a loaded %s', async (kind) => {
  await storeys([[box(0, 8)], [box(0, 8)]])
  const saved = structuredClone(nodes())
  await wayUp(kind, 'level_1')
  // Older builds can have the owner but no cuts. Add just the owner and its children.
  for (const node of Object.values(nodes())) {
    if (node.type !== 'stair' && node.type !== 'stair-segment' && node.type !== 'elevator') continue
    saved[node.id] = node
    const parent = saved[node.parentId!] as BuildingNode | LevelNode
    if (node.type !== 'stair-segment') (parent.children as string[]).push(node.id)
  }
  await openLiveScene(snapshotOf({ nodes: {}, rootNodeIds: [] }))
  const commits: SceneCommit[] = []
  const stop = subscribeSceneCommits((commit) => commits.push(commit))
  try {
    applySceneSnapshot(
      {
        ...snapshotOf({ nodes: saved, rootNodeIds: ['building_f'] }),
        familyVersions: scene().familyVersions,
      },
      { origin: 'local' },
    )
    await settle()
    expect(holes()).toHaveLength(2)
    expect(commits.map((c) => c.origin)).toEqual(['local'])
    expect(commits[0]!.current.nodes).toEqual(nodes())
  } finally {
    stop()
  }
})

test('a stair half in a high room opens the floor beside it', async () => {
  await storeys([[box(0, 2), box(2, 8)], [box(0, 8)]])
  await stair('level_1')
  const floor = () => holes().filter((hole) => hole.startsWith('slab1'))
  expect(floor()).toEqual(['slab1 stair 1.5-2.5'])
  set(room(0), high)
  await settle()
  expect(floor()).toEqual(['slab1 room 0.1-2.0', 'slab1 stair 1.5-2.5'])
})

const cut = async (input: object) => {
  const plan = cutFloorOpening(nodes(), {
    mintId: generateId,
    polygon: box(1, 2, 2, 3),
    ...input,
  } as never)
  scene().applyNodeChanges(structureChangeBatch(plan.changes))
  await settle()
}
test('an opening in a ceiling also cuts the floor of the next storey, and no other', async () => {
  await storeys([[box(0, 5)], [box(0, 8)], [box(0, 8)]])
  await cut({ levelId: 'level_0', drawnOn: 'ceiling' })
  const low = ['ceiling0 manual 1.0-2.0', 'slab1 manual 1.0-2.0']
  // The floor over it is open there: nothing is cut in another storey's instead.
  const raised = ['ceiling0 manual 1.0-2.0', 'slab1 room 0.1-5.0']
  expect(holes()).toEqual(low)
  clearSceneHistory()
  for (const [act, expected] of [
    [() => set(room(0), high), raised],
    [() => history().undo(), low],
    [() => history().redo(), raised],
    [() => set(room(0), { top: undefined }), low],
  ] as const) {
    act()
    await settle()
    expect(holes()).toEqual(expected)
  }
})

test('an opening in a floor cuts no ceiling that is over that floor', async () => {
  await storeys([[box(0, 5), box(5, 8)], [box(0, 8)]])
  await cut({ levelId: 'level_1', polygon: box(4, 7, 2, 3) })
  const ceilings = () =>
    Object.values(nodes()).filter((node) => node.type === 'ceiling' && node.parentId === 'level_0')
  // Over the edge of each of the two ceilings: it is taken out of their outlines.
  const notched = () =>
    ceilings().filter((node) => 'polygon' in node && (node.polygon as Hole).length > 4)
  expect(notched()).toHaveLength(2)
  set(room(0), high)
  await settle()
  expect(notched()).toHaveLength(1)
  set(room(0), { top: undefined })
  await settle()
  expect(notched()).toHaveLength(2)
})

test.each(kinds)('a copied storey has no hole of a %s that does not go there', async (kind) => {
  await storeys([[box(0, 8)], [box(0, 8)]])
  await wayUp(kind, 'level_1')
  const opening = Object.values(nodes()).find(
    (node) => node.type === 'floor-opening' && node.parentId === 'level_1',
  )!
  scene().updateNodes(authorStairOpeningPatches(nodes(), opening.id, box(1, 4, 1, 4)) as never)
  await settle()
  const drawn = [`ceiling0 ${kind} 1.0-4.0`, `slab1 ${kind} 1.0-4.0`]
  expect(holes()).toEqual(drawn)
  const plan = buildLevelDuplicateCreateOps({
    nodes: nodes(),
    level: nodes().level_1 as LevelNode,
    levels: Object.values(nodes()).filter((node): node is LevelNode => node.type === 'level'),
    preset: 'everything',
  })
  scene().applyNodeChanges({ create: plan.createOps, update: plan.updateOps })
  await settle()
  expect(Object.values(nodes()).filter((node) => node.type === 'level')).toHaveLength(3)
  expect(holes()).toEqual(drawn)
})

test('the copy of a stair that passed a storey opens the ceiling and floor over it alike', async () => {
  const deep = [box(0, 8, 0, 12)]
  await storeys([deep, deep, deep])
  await stair('level_2')
  set('sseg_way', { length: 8, stepCount: 32 })
  await settle()
  const opening = Object.values(nodes()).find(
    (node) => node.type === 'floor-opening' && node.parentId === 'level_2',
  )!
  scene().updateNodes(authorStairOpeningPatches(nodes(), opening.id, box(1, 3, 6, 9)) as never)
  await settle()
  expect(holes()).toContain('slab2 stair 1.0-3.0')
  const levels = Object.values(nodes()).filter((node): node is LevelNode => node.type === 'level')
  const plan = buildLevelDuplicateCreateOps({
    nodes: nodes(),
    level: nodes().level_0 as LevelNode,
    levels,
    preset: 'everything',
    position: 'below',
  })
  scene().applyNodeChanges({
    create: plan.createOps,
    update: [...plan.updateOps, ...plan.shiftedLevels.map(({ id, ...data }) => ({ id, data }))],
  } as never)
  await settle()
  const copied = Object.values(nodes()).find((n) => n.type === 'stair' && n.id !== 'stair_way')!
  const cuts = Object.values(nodes()).flatMap((node) => {
    if (node.type !== 'slab' && node.type !== 'ceiling') return []
    return (node.holes as Hole[]).filter((_, i) => {
      const by = nodes()[node.holeMetadata[i]?.openingId as AnyNodeId]
      return by?.type === 'floor-opening' && by.ownerId === copied.id
    })
  })
  expect(cuts).toHaveLength(2)
  expect(cuts[0]).toEqual(cuts[1]!)
})

test.each(kinds)('a copied %s opens nothing until it is put down', async (kind) => {
  await storeys([[box(0, 8)], [box(0, 8)]])
  await wayUp(kind, 'level_1')
  const before = holes()
  clearSceneHistory()
  const copyOf = (ids: string[], metadata: object) => {
    const root = nodes()[ids[0]!] as ElevatorNode
    const copy = cloneNodesInto(
      ids.map((id, i) => (i ? nodes()[id]! : { ...root, metadata })) as AnyNode[],
      {
        rootId: root.id,
        parentId: root.parentId as AnyNodeId,
        position: [5.5, 0, root.position[2]],
      },
      (id) => nodes()[id] as never,
    )
    return copy.nodes.map((node) => ({ node, parentId: node.parentId as AnyNodeId }))
  }
  const ghost = copyOf(kind === 'stair' ? ['stair_way', 'sseg_way'] : ['elevator_way'], {
    isNew: true,
  })
  runSceneHistoryDraftWrite(() => scene().createNodes(ghost))
  await settle()
  expect(holes()).toEqual(before)
  const placed = copyOf(
    ghost.map(({ node }) => node.id),
    {},
  )
  scene().applyNodeChanges({ delete: [ghost[0]!.node.id], create: placed })
  await settle()
  expect(holes()).toHaveLength(2 * before.length)
  history().undo()
  await settle()
  expect(holes()).toEqual(before)
  history().redo()
  await settle()
  expect(holes()).toHaveLength(2 * before.length)
})

test.each(kinds)(
  'a %s saved as still being placed keeps its cuts, and so does a copy',
  async (kind) => {
    await storeys([[box(0, 8)], [box(0, 8)]])
    await wayUp(kind, 'level_1')
    const saved = holes()
    await reopen((all) => {
      all[`${kind}_way`]!.metadata = { isNew: true }
    })
    set('level_1', { name: 'Upstairs' })
    await settle()
    expect(holes()).toEqual(saved)
    set(`${kind}_way`, { name: 'Way up' })
    await settle()
    expect(holes()).toEqual(saved)
    if (kind === 'elevator') return
    const plan = buildLevelDuplicateCreateOps({
      nodes: nodes(),
      level: nodes().level_0 as LevelNode,
      levels: Object.values(nodes()).filter((node): node is LevelNode => node.type === 'level'),
      preset: 'everything',
      position: 'below',
    })
    scene().applyNodeChanges({
      create: plan.createOps,
      update: [...plan.updateOps, ...plan.shiftedLevels.map(({ id, ...data }) => ({ id, data }))],
    } as never)
    await settle()
    expect(holes()).toHaveLength(2 * saved.length)
  },
)

test('an opening whose floor or ceiling was made anew is cut again', async () => {
  await storeys([[box(0, 8)], [box(0, 8)]])
  await stair('level_1')
  const before = nodes()
  for (const opening of Object.values(before)) {
    if (opening.type !== 'floor-opening') continue
    const { id, surfaceId } = opening
    const lost = { ...before, [id]: { ...opening, surfaceId: undefined } } as typeof before
    expect(planOwnedFloorOpenings(lost, { previous: before, source: 'stair' })).toEqual([
      { op: 'update', id, data: { surfaceId } } as never,
    ])
  }
})

/** Saves the scene as `edit` leaves it, and opens it again. */
async function reopen(edit: (saved: Record<string, AnyNode>) => void = () => {}) {
  const saved = JSON.parse(JSON.stringify(nodes()))
  edit(saved)
  await openLiveScene(snapshotOf({ nodes: saved, rootNodeIds: ['building_f'] }))
}
/** The stair's opening as an older release cut it: wider than its owner would now. */
function older(saved: Record<string, AnyNode>) {
  const wide = box(1, 3, 1, 5)
  const each = (cuts?: Record<string, Hole[]>) =>
    cuts && Object.fromEntries(Object.keys(cuts).map((id) => [id, [wide]]))
  const ids = new Set<unknown>()
  for (const node of Object.values(saved))
    if (node.type === 'floor-opening' && node.source === 'stair') {
      ids.add(node.id)
      node.polygon = wide
      node.metadata = {}
      node.legacyPlateCuts = each(node.legacyPlateCuts)
      node.legacyCeilingCuts = each(node.legacyCeilingCuts)
    }
  for (const node of Object.values(saved))
    if (node.type === 'slab' || node.type === 'ceiling')
      node.holes = node.holes.map((hole, i) =>
        ids.has(node.holeMetadata[i]?.openingId) ? wide : hole,
      )
}

test('an older opening stays when another room changes', async () => {
  await storeys([[box(0, 5), box(5, 8)], [box(0, 8)]])
  await stair('level_1')
  await reopen(older)
  const saved = ['ceiling0 stair 1.0-3.0', 'slab1 stair 1.0-3.0']
  expect(holes()).toEqual(saved)
  for (const [act, expected] of [
    [() => set(room(0, 1), { top: { value: 2.6 } }), saved],
    [() => history().undo(), saved],
    [
      () =>
        useScene.document.transact({ origin: 'host', history: 'ignore' }, () =>
          set(room(0, 1), { top: { value: 2.4 } }),
        ),
      saved,
    ],
  ] as const) {
    act()
    await settle()
    expect(holes()).toEqual([...expected])
  }
  await reopen()
  expect(holes()).toEqual(saved)
})

test('an opening in a floor stays in the ceiling under it when a room below is raised', async () => {
  await storeys([[box(0, 5)], [box(0, 8)], [box(0, 8)]])
  await cut({ levelId: 'level_2' })
  const linked = ['ceiling1 manual 1.0-2.0', 'slab2 manual 1.0-2.0']
  expect(holes()).toEqual(linked)
  set(room(0), high)
  await settle()
  const raised = [linked[0]!, 'slab1 room 0.1-5.0', linked[1]!]
  expect(holes()).toEqual(raised)
  await reopen()
  expect(holes()).toEqual(raised)
})

test('an older ceiling that is higher than its storey keeps the opening over it', async () => {
  await storeys([[box(0, 5)], [box(0, 8)]])
  await cut({ levelId: 'level_1' })
  await reopen((saved) => {
    for (const node of Object.values(saved)) if (node.type === 'ceiling') node.height = 3.4
  })
  const linked = ['ceiling0 manual 1.0-2.0', 'slab1 manual 1.0-2.0']
  expect(holes()).toEqual(linked)
  set(room(1), { top: { value: 2.6 } })
  await settle()
  expect(holes()).toEqual(linked)
})

async function copyStorey(level: string, position: 'above' | 'below' = 'above') {
  const before = nodes()
  const plan = buildLevelDuplicateCreateOps({
    nodes: before,
    level: before[level] as LevelNode,
    levels: Object.values(before).filter((node): node is LevelNode => node.type === 'level'),
    preset: 'everything',
    position,
  })
  scene().applyNodeChanges({
    create: plan.createOps,
    update: [...plan.updateOps, ...plan.shiftedLevels.map(({ id, ...data }) => ({ id, data }))],
  } as never)
  await settle()
}
test.each(['above', 'below'] as const)(
  'a storey copied with its stair has the drawn opening on every face, %s',
  async (position) => {
    await storeys([[box(0, 8)], [box(0, 8)]])
    await stair('level_1')
    const opening = Object.values(nodes()).find(
      (node) => node.type === 'floor-opening' && node.parentId === 'level_1',
    )!
    scene().updateNodes(authorStairOpeningPatches(nodes(), opening.id, box(1, 3, 1, 5)) as never)
    await settle()
    clearSceneHistory()
    const before = nodes()
    await copyStorey('level_0', position)
    const all = ['ceiling0', 'ceiling1', 'slab1', 'slab2'].map((on) => `${on} stair 1.0-3.0`)
    expect(holes()).toEqual(all)
    const copied = nodes()
    history().undo()
    await settle()
    expect(nodes()).toEqual(before)
    history().redo()
    await settle()
    expect(nodes()).toEqual(copied)
    await reopen()
    expect(holes()).toEqual(all)
  },
)

test('a storey copied with a stair that goes on for two cuts for the shorter one', async () => {
  await storeys([[box(0, 8)], [box(0, 8)], [box(0, 8)]])
  await stair('level_2')
  const was = new Set(Object.keys(nodes()))
  await copyStorey('level_0', 'below')
  const copied = Object.values(nodes()).find((n) => n.type === 'stair' && !was.has(n.id))!
  const starts = Object.values(nodes()).flatMap((node) =>
    node.type === 'floor-opening' && node.ownerId === copied.id
      ? Object.values({ ...node.legacyPlateCuts, ...node.legacyCeilingCuts }).map((rings) =>
          Math.min(...(rings as Hole[]).flat().map(([, z]) => z)),
        )
      : [],
  )
  expect(starts).toHaveLength(2)
  expect(starts[0]).toBe(starts[1]!)
  // As a stair laid there by hand is cut.
  const by = nodes()
  set(copied.id, { slabOpeningMode: 'none' })
  await settle()
  set(copied.id, { slabOpeningMode: 'destination' })
  await settle()
  const cutsOf = (all: Record<string, AnyNode>) =>
    Object.values(all)
      .flatMap((n) =>
        n.type === 'floor-opening' && n.ownerId === copied.id
          ? Object.entries({ ...n.legacyPlateCuts, ...n.legacyCeilingCuts })
          : [],
      )
      .sort()
  expect(cutsOf(nodes())).toEqual(cutsOf(by))
})

test('a stair switched off leaves no older hole when the storey is given back its height', async () => {
  await storeys([[box(0, 8)], [box(0, 8)]])
  await stair('level_1')
  await reopen(older)
  for (const act of [
    () => set(room(0), high),
    () => set('stair_way', { slabOpeningMode: 'none' }),
    () => set(room(0), { top: undefined }),
  ]) {
    act()
    await settle()
  }
  expect(holes()).toEqual([])
  await reopen()
  expect(holes()).toEqual([])
})

test.each([
  ['stair', 'as cut'],
  ['stair', 'drawn'],
  ['stair', 'older'],
  ['elevator', 'as cut'],
  ['elevator', 'drawn'],
] as const)('a %s dragged with its opening %s shows what the drop leaves', async (kind, made) => {
  await storeys([[box(0, 8)], [box(0, 8)]])
  await wayUp(kind, 'level_1')
  const way = `${kind}_way`
  if (made === 'older') await reopen(older)
  if (made === 'drawn') {
    const opening = Object.values(nodes()).find((n) => n.type === 'floor-opening')!
    scene().updateNodes(authorStairOpeningPatches(nodes(), opening.id, box(1, 3, 1, 5)) as never)
    await settle()
  }
  const surfaces = () =>
    Object.values(nodes())
      .filter((node) => node.type === 'slab' || node.type === 'ceiling')
      .map((node) => {
        const live = { ...node, ...useLiveNodeOverrides.getState().get(node.id) }
        return [node.id, live.polygon, live.holes]
      })
  const still = surfaces()
  const { position } = nodes()[way] as StairNode
  const drag = (by: number) => {
    const at = { position: [position[0] + by, 0, position[2]] as [number, number, number] }
    useLiveNodeOverrides.getState().set(way, { ...at, rotation: 0 })
    useLiveTransforms.getState().set(way, { ...at, rotation: 0 })
    return at
  }
  const drop = () => {
    useLiveNodeOverrides.getState().clear(way)
    useLiveTransforms.getState().clear(way)
  }
  for (const by of [0.01, 0.3, 3]) {
    const at = drag(by)
    const shown = surfaces()
    expect(shown).not.toEqual(still)
    drop()
    expect(surfaces()).toEqual(still)
    drag(by)
    set(way, at)
    drop()
    await settle()
    expect(surfaces()).toEqual(shown)
    history().undo()
    await settle()
    expect(surfaces()).toEqual(still)
  }
})

test('a lift whose opening was reshaped opens the ceiling too once it goes on up', async () => {
  await storeys([[box(0, 8)], [box(0, 8)], [box(0, 8)]])
  await lift('level_1')
  const opening = Object.values(nodes()).find(
    (node) => node.type === 'floor-opening' && node.parentId === 'level_1',
  )!
  scene().updateNodes(authorStairOpeningPatches(nodes(), opening.id, box(1, 4, 1, 4)) as never)
  await settle()
  set('elevator_way', { toLevelId: 'level_2' })
  await settle()
  const on = [
    'ceiling0 elevator 1.0-4.0',
    'ceiling1 elevator 0.9-3.1',
    'slab1 elevator 1.0-4.0',
    'slab2 elevator 0.9-3.1',
  ]
  expect(holes()).toEqual(on)
  await reopen()
  expect(holes()).toEqual(on)
  set('elevator_way', { toLevelId: 'level_1' })
  await settle()
  expect(holes()).toEqual([on[0]!, on[2]!])
})

test('a lift reshaped twice leaves no opening where it no longer goes', async () => {
  await storeys([[box(0, 8)], [box(0, 8)], [box(0, 8)]])
  await lift('level_2')
  const widen = async () => {
    const opening = Object.values(nodes()).find(
      (node) => node.type === 'floor-opening' && node.parentId === 'level_2',
    )!
    scene().updateNodes(authorStairOpeningPatches(nodes(), opening.id, box(1, 4, 1, 4)) as never)
    await settle()
  }
  set('elevator_way', { fromLevelId: 'level_1' })
  await settle()
  await widen()
  set('elevator_way', { fromLevelId: 'level_0' })
  await settle()
  await widen()
  set('elevator_way', { fromLevelId: 'level_1' })
  await settle()
  const on = ['ceiling1 elevator 1.0-4.0', 'slab2 elevator 1.0-4.0']
  expect(holes()).toEqual(on)
  await reopen()
  expect(holes()).toEqual(on)
})

test('no cut changes in a walk of edits elsewhere, undone, opened again and copied', async () => {
  const rooms = [box(0, 5), box(5, 12)]
  await storeys([rooms, rooms, rooms])
  await stair('level_1')
  await cut({ levelId: 'level_2', polygon: box(3.4, 3.9, 0.5, 1.5) })
  await cut({ levelId: 'level_0', drawnOn: 'ceiling', polygon: box(3.4, 3.9, 0.5, 1.5) })
  scene().createNode(
    ElevatorNode.parse({
      ...{ id: 'elevator_way', parentId: 'building_f', position: [3.6, 0, 4] },
      ...{ fromLevelId: 'level_0', toLevelId: 'level_2' },
    }),
    'building_f' as AnyNodeId,
  )
  await settle()
  await reopen(older)
  /** Every cut on this side of the house, but those that only a copied storey makes. */
  const own = new Set(Object.keys(nodes()))
  const cuts = () =>
    ['level_0', 'level_1', 'level_2'].flatMap((level) =>
      Object.values(nodes())
        .flatMap((node) =>
          (node.type === 'slab' || node.type === 'ceiling') && node.parentId === level
            ? (node.holes as Hole[])
                .filter(
                  (hole, i) =>
                    hole.every(([x]) => x < 5) && own.has(node.holeMetadata[i]?.openingId ?? ''),
                )
                .map((hole) => `${level} ${node.type} ${JSON.stringify([...hole].sort())}`)
            : [],
        )
        .sort(),
    )
  const saved = cuts()
  expect(saved.length).toBeGreaterThan(8)
  let seed = 7
  const any = (n: number) => {
    seed = (seed * 48271) % 2147483647
    return seed % n
  }
  const far = (level: number) =>
    Object.values(nodes()).find(
      (node) =>
        node.type === 'zone' &&
        node.parentId === `level_${level}` &&
        (node.polygon as Hole).every(([x]) => x > 4.5),
    )
  const did: string[] = []
  for (let step = 0; step < 200; step++) {
    const level = any(3)
    const kind = any(8)
    did.push(`${kind}:${level}`)
    const zone = far(level)
    if (kind === 0 && zone) set(zone.id, { top: { value: [2.6, 5, 5.99, 3.4][any(4)] } })
    if (kind === 1 && zone) set(zone.id, { top: undefined })
    if (kind === 2)
      for (const wall of Object.values(nodes()))
        if (wall.type === 'wall' && wall.parentId === `level_${level}`) {
          const x = 11 + (step % 5) / 4
          const at = ([wx, z]: Hole[0]) => (wx > 10 ? [x, z] : [wx, z])
          const [start, end] = [at(wall.start), at(wall.end)]
          if (start[0] !== wall.start[0] || end[0] !== wall.end[0]) set(wall.id, { start, end })
        }
    if (kind === 3) set('elevator_way', { name: `Way ${step}` })
    if (kind === 4) history().undo()
    if (kind === 5) history().redo()
    if (kind === 6) await reopen()
    if (kind === 7) {
      await copyStorey('level_2')
      expect([did.join(' '), cuts()]).toEqual([did.join(' '), saved])
      history().undo()
    }
    await settle()
    expect([did.join(' '), cuts()]).toEqual([did.join(' '), saved])
  }
}, 60_000)

const outline = (id: string) =>
  (({ ...nodes()[id], ...useLiveNodeOverrides.getState().get(id as AnyNodeId) }) as SlabNode)
    .polygon
/** What is left of each floor and ceiling, as it is shown now. */
const plates = () =>
  new Map(
    Object.values(nodes()).flatMap((node) => {
      if (node.type !== 'slab' && node.type !== 'ceiling') return []
      const { polygon, holes } = { ...node, ...useLiveNodeOverrides.getState().get(node.id) }
      return [[node.id, difference(polygon as Hole, union(holes as Hole[]))]]
    }),
  )
/** Shows `edit` as a gesture does, then drops it: at each tick both leave the same. */
async function ticks(edits: Record<string, object>[]) {
  const { transient } = useScene.document
  const still = plates()
  for (const edit of edits) {
    transient.publish('edit-gesture:1', { overrides: edit as never }, { transfer: true })
    const shown = plates()
    const outlines = new Map(Object.keys(nodes()).map((id) => [id, outline(id)]))
    expect(shown).not.toEqual(still)
    transient.clear('edit-gesture:1')
    expect(plates()).toEqual(still)
    clearSceneHistory()
    scene().updateNodes(Object.entries(edit).map(([id, data]) => ({ id, data })) as never)
    await settle()
    for (const [id, left] of plates()) {
      const over = [
        // The ceiling of a room made higher also grows up to its walls.
        difference(intersection(left, outlines.get(id)!), shown.get(id)!),
        difference(shown.get(id)!, left),
      ]
      expect([id, ...over.map((part) => area(part) < 1e-6)]).toEqual([id, true, true])
    }
    history().undo()
    await settle()
    expect(plates()).toEqual(still)
  }
  // Of one drag, each tick shows what it would alone.
  const alone = edits.map((edit) => {
    transient.publish('edit-gesture:1', { overrides: edit as never }, { transfer: true })
    const shown = plates()
    transient.clear('edit-gesture:1')
    return shown
  })
  for (const [i, edit] of edits.entries()) {
    transient.publish('edit-gesture:1', { overrides: edit as never }, { transfer: true })
    expect(plates()).toEqual(alone[i]!)
  }
  transient.clear('edit-gesture:1')
}

test.each(kinds)(
  'a %s moved in a group with its ceiling or floor is shown as it lands',
  async (kind) => {
    await storeys([[box(0, 8)], [box(0, 8)]])
    await wayUp(kind, 'level_1')
    const slab = SlabNode.parse({ id: 'slab_own', parentId: 'level_1', polygon: box(0, 5, 7, 12) })
    scene().createNode(slab, 'level_1' as AnyNodeId)
    await settle()
    const way = nodes()[`${kind}_way`] as StairNode
    set(way.id, { position: [2, 0, kind === 'stair' ? 8 : 9.5] })
    await settle()
    expect((nodes().slab_own as SlabNode).holes).toHaveLength(1)
    const group = (x: number, z: number) => ({
      [way.id]: { position: [2 + x, 0, (kind === 'stair' ? 8 : 9.5) + z], rotation: 0 },
      slab_own: {
        polygon: slab.polygon.map(([px, pz]) => [px + x, pz + z]),
        holes: (nodes().slab_own as SlabNode).holes.map((hole) =>
          hole.map(([px, pz]) => [px + x, pz + z]),
        ),
      },
    })
    await ticks([group(0.3, 0), group(3, 1), group(12, 0)])
  },
)
test('a floor dragged up or down is shown with the opening its stair then has', async () => {
  await storeys([[box(0, 8)], [box(0, 8)]])
  await stair('level_1')
  const plate = Object.values(nodes()).find((n) => n.type === 'slab' && n.parentId === 'level_1')!
  await ticks([0.2, 0.35, 0.5].map((elevation) => ({ [plate.id]: { elevation } })))
})

test('a room made higher than its stair climbs closes the hole over it, shown as it lands', async () => {
  await storeys([[box(0, 8)], [box(0, 8)]])
  await stair('level_1')
  const heights = [3.6, 3.7, 4].map((value) => ({ [room(0)]: { top: { value } } }))
  await ticks(heights)
  const cut = holes()
  const now = async (edit: object) => {
    set(room(0), edit)
    await settle()
    return holes().filter((hole) => hole.includes('stair'))
  }
  expect(await now({ top: { value: 3.6 } })).toEqual(['ceiling0 stair 1.5-2.5'])
  expect(await now({ top: { value: 3.7 } })).toEqual([])
  expect(await now({ top: undefined })).toEqual(cut)
})

test('the holes of two stairs are listed alike, whichever stair came first', async () => {
  const listed = async (ways: string[]) => {
    await storeys([[box(-20, -12)], [box(-20, -12)]])
    const deck = { id: 'slab_deck', parentId: 'level_1', polygon: box(0, 9, 0, 9) }
    scene().createNode(SlabNode.parse(deck), 'level_1' as AnyNodeId)
    for (const way of ways) {
      const span = { fromLevelId: 'level_0', toLevelId: 'level_1' }
      const at = {
        parentId: 'level_0',
        position: [way === 'a' ? 2 : 4, 0, 1],
        children: [`sseg_${way}`],
      }
      const stair = { id: `stair_${way}`, slabOpeningMode: 'destination', ...at, ...span }
      const flight = { id: `sseg_${way}`, parentId: stair.id, width: 1, length: 3, height: 3 }
      scene().createNodes([
        { node: StairNode.parse(stair), parentId: 'level_0' as AnyNodeId },
        { node: StairSegmentNode.parse(flight), parentId: stair.id as AnyNodeId },
      ])
      await settle()
    }
    set('stair_a', { position: [6, 0, 3] })
    await settle()
    const { holes, holeMetadata } = nodes().slab_deck as SlabNode
    closeLiveScene()
    return { holes, holeMetadata }
  }
  const one = await listed(['a', 'b'])
  expect(one.holes).toHaveLength(2)
  expect(await listed(['b', 'a'])).toEqual(one)
})
