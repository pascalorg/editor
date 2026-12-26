import { expect, test } from 'bun:test'
import { SceneDocument } from '../document/scene-document'
import { intentReader } from '../intent/graph'
import { settleIntent } from '../intent/settlement'
import { VerticalLevelIndexes, verticalMembership } from '../intent/vertical-levels'
import { resolveElevatorSupportY } from '../lib/elevator-support'
import { cloneNodesInto } from '../registry/subtree'
import {
  type AnyNode,
  BuildingNode,
  type ElevatorNode,
  ItemNode,
  LevelNode,
  SlabNode,
  type StairNode,
} from '../schema'
import { nativeKindFor } from '../schema/element-base-kinds'
import { bimClassOf } from '../schema/element-classes'
import {
  resolveElevatorLevels,
  resolveElevatorServiceLevelIds,
} from '../systems/elevator/elevator-service'
import { resolveStairTotalRise } from '../systems/stair/stair-rise-query'
import { normalizeScene } from './normalize-scene'

function fixture(deck = false) {
  const building = BuildingNode.parse({
    id: 'building_home',
    children: ['level_a', 'level_b', 'level_c', 'elevator_home'],
  })
  const levels = ['level_a', 'level_b', 'level_c'].map((id, level) =>
    LevelNode.parse({
      id,
      parentId: building.id,
      level,
      height: 3,
      children: level === 0 ? ['stair_home', ...(deck ? ['slab_deck'] : [])] : [],
    }),
  )
  const slab = SlabNode.parse({
    id: 'slab_deck',
    parentId: 'level_a',
    elevation: 3,
    polygon: [
      [5, 0],
      [7, 0],
      [7, 2],
      [5, 2],
    ],
  })
  const span = { fromLevelId: 'level_a', toLevelId: 'level_c' }
  const stair = {
    id: 'stair_home',
    type: 'stair',
    parentId: 'level_a',
    ...span,
    children: ['sseg_z', 'sseg_l', 'sseg_a'],
    railingMode: 'both',
    ...(deck && { deckSlabId: slab.id }),
  }
  const parts = stair.children.map((id, i) => ({
    id,
    parentId: stair.id,
    type: 'stair-segment',
    height: [1.2, 0.2, 1.6][i],
    segmentType: i === 1 ? 'landing' : 'stair',
    stepCount: 9,
  }))
  const lift = {
    id: 'elevator_home',
    type: 'elevator',
    parentId: building.id,
    ...span,
    defaultLevelId: 'level_c',
    servedLevelIds: levels.map((l) => l.id),
    disabledLevelIds: ['level_c'],
    serviceOnlyLevelIds: ['level_b'],
    cabHeight: 2.4,
  }
  const input = {
    nodes: Object.fromEntries(
      [building, ...levels, stair, ...parts, lift, ...(deck ? [slab] : [])].map((n) => [n.id, n]),
    ),
    rootNodeIds: [building.id],
  }
  const { scene } = normalizeScene(input, { strict: true })
  const doc = new SceneDocument({ ...scene, collections: {}, materials: {}, installedPlugins: [] })
  return {
    doc,
    stair: () => doc.get('stair_home') as StairNode,
    lift: () => doc.get('elevator_home') as ElevatorNode,
  }
}
const local = { origin: 'local' } as const
const peer = { origin: 'host', history: 'ignore' } as const

test('old ordered flights remain unequal, preview and commit scale around a landing, and an explicit rise wins', () => {
  const { doc, stair } = fixture(true)
  expect(stair()).toMatchObject({
    children: ['sseg_z', 'sseg_l', 'sseg_a'],
    base: { target: 'level_a' },
    top: { target: 'slab_deck', feature: 'surface', value: 3 },
  })
  expect(bimClassOf(doc.get('sseg_l')!)).toBe('slab')
  expect(bimClassOf(doc.get('sseg_z')!)).toBe('stair-flight')
  expect(nativeKindFor('slab', 'stair-segment')).toBe('stair-segment')
  expect(doc.get('sseg_l')).toMatchObject({
    containedIn: 'level_a',
    partOf: { assemblyId: stair().id, partId: 'sseg_l' },
    height: 0.2,
  })
  const before = doc.snapshot()
  const preview = doc.previewIntentOverrides({ slab_deck: { elevation: 5.8 } })
  expect(preview.sseg_z?.height).toBeCloseTo(2.4)
  expect(preview.sseg_a?.height).toBeCloseTo(3.2)
  expect(doc.snapshot()).toEqual(before)
  doc.transact(local, (tx) => tx.updateNode('slab_deck', { elevation: 5.8 }))
  expect(doc.get('sseg_z')).toMatchObject(preview.sseg_z!)
  expect(doc.get('sseg_a')).toMatchObject(preview.sseg_a!)
  expect(doc.get('sseg_l')).toMatchObject({ height: 0.2 })
  doc.transact(local, (tx) => tx.updateNode(stair().id, { totalRise: 5.8 }))
  expect(stair().top).toBeUndefined()
  doc.transact(peer, (tx) => tx.updateNode('slab_deck', { elevation: 3.2 }))
  expect(resolveStairTotalRise(stair(), doc.snapshot().nodes)).toBe(5.8)
  expect(stair().railingMode).toBe('both')
  doc.history.undo()
  expect(stair().top).toMatchObject({ target: 'slab_deck', value: 3.2 })
  expect(doc.get('slab_deck')).toMatchObject({ elevation: 3.2 })
})

test('a preview that leaves a stair and a lift at their height does not report them', () => {
  const { doc } = fixture(true)
  // The floor grows sideways: the stair landing on it depends on it, and rises just as far.
  const { polygon } = doc.get('slab_deck') as SlabNode
  const wider = polygon.map(([x, z]) => [x * 2, z * 2])
  expect(doc.previewIntentOverrides({ slab_deck: { polygon: wider } })).toEqual({})
  const raised = doc.previewIntentOverrides({ slab_deck: { polygon: wider, elevation: 5.8 } })
  expect(raised.stair_home?.top).toMatchObject({ value: 5.8 })
})

test('a stair follows its storey and its floor, not what is moved on it', () => {
  const { doc } = fixture(true)
  const chair = ItemNode.parse({
    ...{ id: 'item_chair', parentId: 'level_a', position: [6, 0, 1] },
    asset: { id: 'chair', category: 'furniture', name: 'Chair', thumbnail: '', src: '/chair.glb' },
  })
  doc.transact(local, (tx) => tx.createNode(chair, chair.parentId!))
  const followersOf = (id: string, patch: object) =>
    [...doc.previewIntentFollowers([id], new Map([[id, { ...patch }]])).followers].sort()
  expect(followersOf(chair.id, { position: [5, 0, 1] })).toEqual([])
  expect(followersOf('level_a', { height: 4 })).toContain('stair_home')
  expect(followersOf('slab_deck', { elevation: 5 })).toContain('stair_home')
  // What cuts or widens a floor, or draws the ground anew, leaves it at its height.
  const { polygon, elevation } = doc.get('slab_deck') as SlabNode
  const wider = polygon.map(([x, z]) => [x * 2, z * 2])
  expect(followersOf('slab_deck', { holes: [polygon], holeMetadata: [] })).toEqual([])
  expect(followersOf('slab_deck', { polygon: wider, elevation })).toEqual([])
  expect(followersOf('building_home', { position: [4, 0, 0] })).toEqual([])
  expect(followersOf('level_c', { name: 'Attic' })).toEqual([])
  expect(followersOf('level_b', { baseElevation: 1 })).toEqual(['elevator_home', 'stair_home'])
})

test('a peer deletes the upper stop, undo preserves frozen limits, repaired access and the peer edit', () => {
  const { doc, lift, stair } = fixture()
  expect(lift()).toMatchObject({
    parentId: 'building_home',
    containedIn: 'building_home',
    defaultLevelId: 'level_a',
    top: { target: 'level_c', value: 9 },
  })
  doc.transact(local, (tx) => tx.updateNode(lift().id, { cabHeight: 2.6 }))
  doc.transact(peer, (tx) => tx.deleteNodes(['level_c']))
  expect(stair()).toMatchObject({ toLevelId: null, totalRise: 6 })
  expect(stair().top).toBeUndefined()
  expect(lift()).toMatchObject({
    toLevelId: 'level_b',
    servedLevelIds: ['level_a', 'level_b'],
    disabledLevelIds: [],
    serviceOnlyLevelIds: ['level_b'],
    shaftTopY: 9,
  })
  expect(lift().top).toBeUndefined()
  doc.history.undo()
  expect(lift()).toMatchObject({ cabHeight: 2.4, shaftTopY: 9, toLevelId: 'level_b' })
  expect(doc.get('level_c')).toBeUndefined()
  const snapshot = doc.snapshot()
  const reloaded = normalizeScene(JSON.parse(JSON.stringify(snapshot)), { strict: true }).scene
  expect(reloaded.nodes).toEqual(JSON.parse(JSON.stringify(snapshot.nodes)))
  expect(resolveElevatorLevels(lift(), snapshot.nodes).shaftTopY).toBe(9)
})

test('stop policies follow interior and end storey deletion and recover on undo and redo', () => {
  const { doc, lift } = fixture()
  doc.transact(local, (tx) => tx.deleteNodes(['level_b']))
  expect(lift().servedLevelIds).toEqual(['level_a', 'level_c'])
  expect(lift().serviceOnlyLevelIds).toEqual([])
  doc.history.undo()
  expect(lift().serviceOnlyLevelIds).toEqual(['level_b'])
  doc.transact(local, (tx) => tx.deleteNodes(['level_a']))
  expect(lift()).toMatchObject({ fromLevelId: 'level_b', defaultLevelId: 'level_b', shaftBaseY: 0 })
  expect(lift().base).toBeUndefined()
  doc.history.undo()
  expect(lift().base).toMatchObject({ target: 'level_a' })
  expect(lift().shaftBaseY).toBeUndefined()
  doc.history.redo()
  expect(lift().shaftBaseY).toBe(0)
  expect(lift().base).toBeUndefined()
})

test('removing a binding at equal elevation freezes it and disabling all stops leaves no default', () => {
  const { doc, lift, stair } = fixture(true)
  doc.transact(local, (tx) => tx.updateNode(stair().id, {}, ['top']))
  expect(stair().totalRise).toBe(3)
  expect(stair().top).toBeUndefined()
  doc.transact(local, (tx) =>
    tx.updateNode(lift().id, { disabledLevelIds: ['level_a', 'level_b', 'level_c'] }),
  )
  expect(lift().defaultLevelId).toBeNull()
  expect(resolveElevatorLevels(lift(), doc.snapshot().nodes).defaultEntry).toBeNull()
  doc.transact(local, (tx) => tx.deleteNodes(['slab_deck']))
  expect(stair().totalRise).toBe(3)
  expect(stair().deckSlabId).toBeUndefined()
})

test('building copy maps every stop and ordered member without leaking original identities', () => {
  const { doc } = fixture(true)
  const members = Object.values(doc.snapshot().nodes) as AnyNode[]
  const { nodes, idMap } = cloneNodesInto(members, { rootId: 'building_home' }, (id) => doc.get(id))
  const copied = Object.fromEntries(nodes.map((n) => [n.id, n]))
  const lift = copied[idMap.get('elevator_home')!] as ElevatorNode
  const ids = ['level_a', 'level_b', 'level_c'].map((id) => idMap.get(id as never))
  expect(resolveElevatorServiceLevelIds(lift, copied)).toEqual(ids)
  expect(lift).toMatchObject({
    parentId: idMap.get('building_home'),
    base: { target: ids[0] },
    top: { target: ids[2] },
    servedLevelIds: ids,
    defaultLevelId: ids[0],
    serviceOnlyLevelIds: [ids[1]],
    disabledLevelIds: [ids[2]],
  })
  const part = idMap.get('sseg_l')!
  expect(copied[part]).toMatchObject({
    containedIn: ids[0],
    partOf: { assemblyId: idMap.get('stair_home'), partId: part },
  })
  expect(copied[idMap.get('stair_home')!]).toMatchObject({
    top: { target: idMap.get('slab_deck') },
    children: ['sseg_z', 'sseg_l', 'sseg_a'].map((id) => idMap.get(id as never)),
  })
})

test('direct binding edits re-aim the arrival and lift, while conflicts roll back', () => {
  const { doc, stair, lift } = fixture(true)
  doc.transact(local, (tx) =>
    tx.updateNode(stair().id, { top: { target: 'slab_deck', feature: 'surface', offset: 0.1 } }),
  )
  expect(stair().top?.value).toBeCloseTo(3.1)
  doc.transact(local, (tx) =>
    tx.updateNode(stair().id, { top: { target: 'level_b', feature: 'elevation', offset: 0.25 } }),
  )
  expect(stair().deckSlabId).toBeUndefined()
  expect(stair().toLevelId).toBe('level_b')
  expect(stair().top?.value).toBeCloseTo(3.25)
  doc.transact(local, (tx) =>
    tx.updateNode(stair().id, { base: { target: 'level_a', feature: 'elevation', offset: 0.5 } }),
  )
  expect(stair().position[1]).toBe(0.5)
  expect(resolveStairTotalRise(stair(), doc.snapshot().nodes)).toBeCloseTo(2.75)
  doc.transact(local, (tx) =>
    tx.updateNode(lift().id, { top: { target: 'level_b', feature: 'top', offset: 0.4 } }),
  )
  expect(lift()).toMatchObject({ toLevelId: 'level_b', top: { value: 6.4 }, disabledLevelIds: [] })
  const foreign = BuildingNode.parse({ id: 'building_remote' })
  const outside = LevelNode.parse({ id: 'level_remote', level: 2, parentId: foreign.id })
  doc.transact(local, (tx) => {
    tx.createNode(foreign)
    tx.createNode(outside, foreign.id)
  })
  const unchanged = doc.snapshot()
  for (const invalid of [
    { toLevelId: outside.id },
    { defaultLevelId: outside.id },
    { serviceOnlyLevelIds: [outside.id] },
    { servedLevelIds: ['level_a', 'level_a'] },
  ]) {
    expect(() => doc.transact(local, (tx) => tx.updateNode(lift().id, invalid))).toThrow()
    expect(doc.snapshot()).toEqual(unchanged)
  }
  for (const invalid of [
    { toLevelId: outside.id },
    { top: { target: outside.id, feature: 'elevation', offset: 0 } },
    { top: { target: 'level_c', feature: 'top', offset: 0 } },
    { top: { target: 'stair_home', feature: 'surface', offset: 0 } },
    { top: { target: 'level_c', feature: 'elevation', offset: 0 }, toLevelId: 'level_a' },
  ]) {
    expect(() => doc.transact(local, (tx) => tx.updateNode(stair().id, invalid))).toThrow()
    expect(doc.snapshot()).toEqual(unchanged)
  }
})

test('unresolved historical targets survive reload as source data without dangling relations', () => {
  const building = BuildingNode.parse({ id: 'building_old', children: ['level_old'] })
  const level = LevelNode.parse({ id: 'level_old', parentId: building.id, children: ['stair_old'] })
  const stale = { fromLevelId: 'level_lost', toLevelId: 'level_absent', deckSlabId: 'slab_missing' }
  const stair = { type: 'stair', id: 'stair_old', parentId: level.id, ...stale }
  const { scene } = normalizeScene(
    {
      rootNodeIds: [building.id],
      nodes: { building_old: building, level_old: level, stair_old: stair },
    },
    { strict: true },
  )
  expect(scene.nodes.stair_old).toMatchObject({
    parentId: level.id,
    fromLevelId: null,
    toLevelId: null,
    metadata: { legacyStairTargets: stale },
  })
  expect(scene.nodes.stair_old).not.toHaveProperty('deckSlabId')
  const saved = JSON.parse(JSON.stringify(scene))
  expect(normalizeScene(saved, { strict: true }).scene.nodes).toEqual(saved.nodes)
})

test('a detached lift copy retargets its complete policy to the destination building', () => {
  const { lift } = fixture()
  const ids = ['level_left', 'level_mid', 'level_right']
  const parent = BuildingNode.parse({ id: 'building_new', children: ids })
  const destination = Object.fromEntries(
    [parent, ...ids.map((id, level) => LevelNode.parse({ id, level, parentId: parent.id }))].map(
      (n) => [n.id, n],
    ),
  )
  const { nodes } = cloneNodesInto(
    [lift()],
    { rootId: lift().id, parentId: parent.id },
    (id) => destination[id],
  )
  expect(nodes[0]).toMatchObject({
    parentId: parent.id,
    containedIn: parent.id,
    fromLevelId: ids[0],
    toLevelId: ids[2],
    base: { target: ids[0] },
    top: { target: ids[2] },
    defaultLevelId: ids[0],
    servedLevelIds: ids,
    disabledLevelIds: [ids[2]],
    serviceOnlyLevelIds: [ids[1]],
  })
  expect(lift().servedLevelIds).toEqual(['level_a', 'level_b', 'level_c'])
})

test('vertical crossings stay separate from room boundaries and support reads the proposed plates', () => {
  const { doc, stair, lift } = fixture(true)
  const nodes = doc.snapshot().nodes
  expect(verticalMembership(lift(), nodes)).toMatchObject({
    baseLevel: 'level_a',
    topY: 9,
    crossed: ['level_b', 'level_c'],
    bounding: [],
  })
  expect(verticalMembership(stair(), nodes)).toMatchObject({ topY: 3, crossed: [], bounding: [] })
  const point = { buildingId: lift().parentId, preferredLevelId: 'level_a', x: 6, z: 1 }
  expect(resolveElevatorSupportY({ ...point, nodes })).toBe(3)
  const slab = nodes.slab_deck as SlabNode
  const cut = SlabNode.parse({ ...slab, holes: [slab.polygon] })
  expect(resolveElevatorSupportY({ ...point, nodes: { ...nodes, slab_deck: cut } })).toBe(0)
  doc.transact(local, (tx) => tx.updateNode(stair().id, { deckSlabId: undefined }))
  expect(verticalMembership(stair(), doc.snapshot().nodes)).toMatchObject({
    topY: 6,
    crossed: ['level_b'],
    bounding: [],
  })
})

test('open service bounds follow new levels on both ends and survive a strict reload', () => {
  const { doc, lift } = fixture()
  doc.transact(local, (tx) =>
    tx.updateNode(lift().id, {
      fromLevelId: null,
      toLevelId: null,
      servedLevelIds: undefined,
      defaultLevelId: null,
    }),
  )
  for (const level of [-1, 3]) {
    const added = LevelNode.parse({ level, parentId: 'building_home' })
    doc.transact(local, (tx) => tx.createNode(added, 'building_home'))
    const served = resolveElevatorServiceLevelIds(lift(), doc.snapshot().nodes)
    expect(lift().base?.target).toBe(served[0])
    expect(lift().top?.target).toBe(served.at(-1))
    if (level < 0) expect(lift().base?.target).toBe(added.id)
    expect(normalizeScene(doc.snapshot(), { strict: true }).scene.nodes[lift().id]).toEqual(lift())
  }
})

test('moving departure to the arrival storey replays without freezing the old climb', () => {
  const { doc, stair } = fixture()
  doc.transact(local, (tx) => tx.updateNode(stair().id, { fromLevelId: 'level_c' }))
  const changed = doc.snapshot()
  expect(stair().totalRise).toBeUndefined()
  doc.history.undo()
  expect(stair().fromLevelId).toBe('level_a')
  doc.history.redo()
  expect(doc.snapshot()).toEqual(changed)
})

test('painting the floor a stair stands on leaves its height unasked, raising it does not', () => {
  const { doc, stair } = fixture(true)
  const rise = () => resolveStairTotalRise(stair(), doc.snapshot().nodes)
  const settle = (data: Partial<SlabNode>) => {
    const before = doc.snapshot().nodes
    const asked: string[] = []
    const reader = intentReader({ ...before, slab_deck: { ...before.slab_deck, ...data } }, before)
    settleIntent({ ...reader, evaluated: (id) => asked.push(id) }, ['slab_deck'])
    return asked
  }
  const slots = { surface: 'library:preset-white' }
  expect(settle({ slots })).toEqual([])
  expect(settle({ slots, elevation: 5.8 })).toContain('stair_home')
  const start = rise()
  doc.transact(local, (tx) => tx.updateNode('slab_deck', { slots }))
  expect(doc.get('slab_deck')).toMatchObject({ slots })
  expect(rise()).toBe(start)
  doc.transact(local, (tx) => tx.updateNode('slab_deck', { slots: {}, elevation: 5.8 }))
  expect(rise()).toBeCloseTo(start + 2.8)
})

test('paint is no reason to work out again which storeys a node reaches', () => {
  const { doc } = fixture(true)
  const { nodes } = doc.snapshot()
  const indexes = new VerticalLevelIndexes()
  for (const node of Object.values(nodes)) indexes.node(undefined, node)
  indexes.flush(nodes)
  const floor = nodes.slab_deck as SlabNode
  const painted = { ...floor, slots: { surface: 'library:preset-white' } }
  indexes.node(floor, painted)
  expect(indexes.pending).toBe(false)
  indexes.node(painted, { ...floor, elevation: 5.8 })
  expect(indexes.pending).toBe(true)
})
