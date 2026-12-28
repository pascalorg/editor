import { expect, test } from 'bun:test'
import { divideZone, mezzanineMaxElevation } from '../commands/structure'
import { applyToScratch, structureChangeBatch } from '../commands/structure/shared'
import {
  type AnyNode,
  BuildingNode,
  LevelNode,
  SeparatorNode,
  SlabNode,
  WallNode,
  type ZoneNode,
} from '../schema'
import { resolveCeilingHeight } from '../services/level-height'
import { reconcileStructureOnLoad } from '../utils/reconcile-structure-on-load'
import { reconcileStructureWithStableIds } from '../utils/structure-id'
import { roomOpenings } from './floor-opening-intent'
import { area, difference, intersection, type Ring, union } from './polygon-boolean'
import { computeRoomVolume, roomCeilingSuppressed } from './room-volume'
import { changedStructureLevelIds, structureLevelsForChange } from './space-detection'

const square = (a: number, b: number): Ring => [
  [a, a],
  [b, a],
  [b, b],
  [a, b],
]
const top = { target: 'level_0', feature: 'top', offset: 3 }
function house(count = 2, upper?: Ring) {
  const levels = Array.from({ length: count }, (_, i) => i)
  const building = BuildingNode.parse({
    id: 'building_1',
    children: levels.map((i) => `level_${i}`),
  })
  const nodes: Record<string, AnyNode> = { [building.id]: building }
  for (const level of levels) {
    const polygon = level ? (upper ?? square(-level, 4 + level)) : square(0, 4)
    const walls = polygon.map((start, i) =>
      (upper && level ? SeparatorNode : WallNode).parse({
        id: `${upper && level ? 'separator' : 'wall'}_${level}_${i}`,
        parentId: `level_${level}`,
        start,
        end: polygon[(i + 1) % 4],
      }),
    )
    const storey = LevelNode.parse({
      id: `level_${level}`,
      level,
      height: 3,
      parentId: building.id,
      children: walls.map((w) => w.id),
    })
    for (const node of [storey, ...walls]) nodes[node.id] = node
  }
  const initial = reconcileStructureWithStableIds({ nodes }).nodes
  const room = Object.values(initial).find(
    (n): n is ZoneNode => n.type === 'zone' && n.parentId === 'level_0',
  )!
  return { initial, room }
}

test('a wall deletion retires surfaces without enumerating the document', async () => {
  const { SceneDocument } = await import('../document/scene-document')
  const { editRecord } = await import('../runtime/record-edits')
  const { initial } = house()
  const doc = new SceneDocument({
    ...new SceneDocument().snapshot(),
    nodes: initial,
    rootNodeIds: ['building_1'],
  })
  const before = doc.retainedView().nodes
  const scans = doc.diagnostics.nodeEnumerations
  const nodes = editRecord(before)
  delete nodes.wall_0_3
  const level = nodes.level_0 as LevelNode
  nodes[level.id] = { ...level, children: level.children.filter((id) => id !== 'wall_0_3') }
  const result = reconcileStructureWithStableIds({
    nodes,
    previousNodes: before,
    levelIds: [level.id],
  })
  expect(doc.diagnostics.nodeEnumerations).toBe(scans)
  expect(
    Object.values(result.nodes).some((n) => n.type === 'slab' && n.parentId === level.id),
  ).toBe(false)
})

test('top alone invalidates every previously or newly crossed level', () => {
  const { initial, room } = house()
  const tall = { ...initial, [room.id]: { ...room, top } }
  for (const levels of [structureLevelsForChange, changedStructureLevelIds]) {
    expect(levels(tall, initial).sort()).toEqual(['level_0', 'level_1'])
  }
})
test('existing ceiling and floor details survive a given top, reload and its removal', () => {
  const { initial, room } = house()
  const ceiling = Object.values(initial).find((n) => n.type === 'ceiling' && n.zoneId === room.id)!
  const plate = Object.values(initial).find((n) => n.type === 'slab' && n.parentId === 'level_1')!
  const details = { holes: [square(1, 2)], holeMetadata: [{ source: 'manual' as const }] }
  Object.assign(initial, {
    [ceiling.id]: { ...ceiling, ...details, name: 'Vault', height: 2.45 },
    [plate.id]: { ...plate, ...details, name: 'Stone' },
  })
  const tall = reconcileStructureWithStableIds({
    nodes: { ...initial, [room.id]: { ...room, top } },
    previousNodes: initial,
  }).nodes
  expect(tall[ceiling.id]?.visible).toBe(true)
  const cut = tall[plate.id]
  expect(cut?.type === 'slab' && area([{ outer: cut.polygon, holes: cut.holes }])).toBeLessThan(26)
  for (const nodes of [tall, reconcileStructureOnLoad(JSON.parse(JSON.stringify(tall))).nodes]) {
    const finish = nodes[ceiling.id] as import('../schema').CeilingNode
    expect(finish.visible).toBe(true)
    // It is at the height the room was given, and keeps its own for when that is taken back.
    expect(roomCeilingSuppressed(finish, nodes)).toBeFalse()
    expect([finish.height, resolveCeilingHeight(finish, nodes)]).toEqual([2.45, 6])
    const restored = reconcileStructureWithStableIds({
      nodes: { ...nodes, [room.id]: room },
      previousNodes: nodes,
    }).nodes
    expect(restored[ceiling.id]).toMatchObject({ name: 'Vault', height: 2.45, visible: true })
    expect(restored[plate.id]?.name).toBe('Stone')
    // The loader promotes legacy cutouts to owned openings and may reverse winding.
    for (const id of [ceiling.id, plate.id]) {
      const surface = restored[id]!
      if (surface.type !== 'ceiling' && surface.type !== 'slab') throw Error('Lost surface')
      expect(surface.holes).toHaveLength(1)
      expect(area(intersection(surface.holes[0]!, square(1, 2)))).toBeCloseTo(1)
    }
  }
})

test('a hand-drawn floor keeps its own holes as the room below opens and closes', () => {
  const { initial, room } = house()
  const slab = SlabNode.parse({
    id: 'slab_drawn',
    parentId: 'level_1',
    polygon: square(-2, 6),
    holes: [square(-1, -0.5)],
    holeMetadata: [{ source: 'manual' }],
  })
  const level = initial.level_1!
  const nodes = {
    ...initial,
    [slab.id]: slab,
    [level.id]: { ...level, children: [...level.children, slab.id] },
  }
  const tall = reconcileStructureWithStableIds({
    nodes: { ...nodes, [room.id]: { ...room, top } },
    previousNodes: nodes,
  }).nodes
  expect(tall[slab.id]?.holes).toHaveLength(2)
  for (const state of [tall, reconcileStructureOnLoad(JSON.parse(JSON.stringify(tall))).nodes]) {
    const healed = reconcileStructureWithStableIds({
      nodes: { ...state, [room.id]: room },
      previousNodes: state,
    }).nodes
    expect(healed[slab.id]?.holes).toHaveLength(1)
    expect(area(intersection(healed[slab.id].holes[0], square(-1, -0.5)))).toBeCloseTo(0.25)
  }
})

test('a free top below the storey has the ceiling at it and drives the quantity report', async () => {
  const { initial, room } = house()
  const { deriveZoneQuantityReport } = await import('./zone-quantities')
  const ceiling = Object.values(initial).find((n) => n.type === 'ceiling' && n.zoneId === room.id)!
  const low = { ...room, top: { value: 2.1 } }
  const nodes = reconcileStructureWithStableIds({
    nodes: { ...initial, [room.id]: low },
    previousNodes: initial,
  }).nodes
  const finish = nodes[ceiling.id] as import('../schema').CeilingNode
  expect(finish.visible).toBe(true)
  expect(roomCeilingSuppressed(finish, nodes)).toBeFalse()
  expect(resolveCeilingHeight(finish, nodes)).toBe(2.1)
  const shape = computeRoomVolume(low, nodes)!
  expect(shape.maxTopY).toBe(2.1)
  expect(deriveZoneQuantityReport(low, nodes).volume).toMatchObject({
    status: 'available',
    value: shape.volume,
  })
})
test('upper rooms lose just the cut, even when the cut splits the room or consumes it', async () => {
  const { initial, room } = house()
  const upper = Object.values(initial).find(
    (n): n is ZoneNode => n.type === 'zone' && n.parentId === 'level_1',
  )!
  for (const [polygon, expected] of [
    [square(-1, 5), 20],
    [
      [
        [-1, 1],
        [5, 1],
        [5, 2],
        [-1, 2],
      ],
      2,
    ],
    [square(1, 3), 0],
  ] as [Ring, number][]) {
    const cap = { ...upper, polygon, top: { value: 2.8 } }
    const nodes = {
      ...initial,
      [room.id]: { ...room, polygon: square(0, 4), top },
      [upper.id]: cap,
    }
    const shape = computeRoomVolume(cap, nodes)!
    expect(shape.floorArea).toBeCloseTo(expected)
    expect(shape.volume).toBeCloseTo(expected * (2.8 - shape.baseY))
  }
})

test('a mezzanine uses its host ceiling above its own floor', async () => {
  const { initial, room } = house()
  const ceiling = Object.values(initial).find((n) => n.type === 'ceiling' && n.zoneId === room.id)!
  const deck = {
    ...room,
    id: 'zone_mezz',
    hostZoneId: room.id,
    floor: { elevation: 1.2 },
  } as ZoneNode
  const volume = computeRoomVolume(deck, {
    ...initial,
    [ceiling.id]: { ...ceiling, height: 2.45 },
    [deck.id]: deck,
  })
  expect(volume?.meanClearHeight).toBeCloseTo(1.25)
})

test('a mezzanine may stand as high as the room it is in lets it, and has a ceiling there', () => {
  const { initial, room } = house()
  const deck = {
    ...room,
    id: 'zone_mezz',
    hostZoneId: room.id,
    polygon: square(0.5, 2),
    floor: { support: 'open', elevation: 2.4 },
  } as ZoneNode
  const level = initial.level_0 as LevelNode
  const lay = (host: ZoneNode) => {
    const nodes = {
      ...initial,
      [host.id]: host,
      [deck.id]: deck,
      [level.id]: { ...level, children: [...level.children, deck.id] },
    } as typeof initial
    const settled = reconcileStructureWithStableIds({ nodes, previousNodes: initial }).nodes
    return {
      max: mezzanineMaxElevation(settled, deck),
      ceiling: Object.values(settled).some((n) => n.type === 'ceiling' && n.zoneId === deck.id),
    }
  }
  expect(lay(room)).toEqual({ max: 2.7, ceiling: false })
  expect(lay({ ...room, top: { value: 5 } })).toEqual({ max: 4.7, ceiling: true })
  expect(lay({ ...room, top: { value: 2.6 } })).toEqual({ max: 2.3, ceiling: false })
})

test('both halves of a divided room keep its top', () => {
  const { initial, room } = house()
  const tall = { ...initial, [room.id]: { ...room, top: { value: 4 } } }
  const cut = divideZone(tall, {
    zoneId: room.id,
    path: [
      [2, 0],
      [2, 4],
    ],
    mintId: (kind) => `${kind}_line`,
  })
  expect(cut.conflicts ?? []).toEqual([])
  const { nodes } = reconcileStructureWithStableIds({
    nodes: applyToScratch(tall, structureChangeBatch(cut.changes)),
    previousNodes: tall,
  })
  const halves = Object.values(nodes).filter(
    (n): n is ZoneNode => n.type === 'zone' && n.parentId === 'level_0',
  )
  expect(halves.map(({ top }) => top)).toEqual([{ value: 4 }, { value: 4 }])
  // Taken away again, the room that is kept says how high it is.
  const line = Object.values(nodes).find((n) => n.type === 'separator')!
  const [first] = halves
  const { [line.id]: _, ...open } = nodes
  const storey = open.level_0 as LevelNode
  const joined = reconcileStructureWithStableIds({
    nodes: {
      ...open,
      level_0: { ...storey, children: storey.children.filter((id) => id !== line.id) },
      [first!.id]: { ...first!, top: { value: 3.5 } },
      [halves[1]!.id]: { ...halves[1]!, top: { value: 3.2 } },
    } as typeof nodes,
    previousNodes: nodes,
  }).nodes
  const kept = Object.values(joined).filter(
    (n): n is ZoneNode => n.type === 'zone' && n.parentId === 'level_0',
  )
  expect(kept).toHaveLength(1)
  expect(kept[0]!.top).toEqual({ value: kept[0]!.id === first!.id ? 3.5 : 3.2 })
})

test('seeded two- and three-storey edits keep sampled volumes, floor cuts and exact undo', async () => {
  const { default: scene, clearSceneHistory } = await import('../store/use-scene')
  const { duplicateZone, applyZoneTransformPlan } = await import('../commands/structure')
  const { containsPoint } = await import('./polygon-boolean')
  const { initSpaceDetectionSync } = await import('./space-detection')
  const saved = scene.getState(),
    raf = globalThis.requestAnimationFrame,
    cancel = globalThis.cancelAnimationFrame
  globalThis.requestAnimationFrame ??= (cb) => {
    cb(0)
    return 0
  }
  globalThis.cancelAnimationFrame ??= () => {}
  const { initial, room } = house()
  scene.setState({
    nodes: initial,
    rootNodeIds: ['building_1'],
    dirtyNodes: new Set(),
    readOnly: false,
    collections: {},
    materials: {},
  })
  const stop = initSpaceDetectionSync(scene, {
    getState: () => ({ spaces: {}, setSpaces: () => {} }),
  })
  clearSceneHistory()
  let seed = 395,
    sequence = 0
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed / 2 ** 32
  }
  const read = () => scene.getState().nodes
  const check = () => {
    const nodes = read(),
      all = Object.values(nodes)
    const hall = nodes[room.id] as ZoneNode
    const width = (nodes.wall_0_1 as WallNode).start[0]
    const levels = all
      .filter((n): n is LevelNode => n.type === 'level')
      .sort((a, b) => a.level - b.level)
    const cap = hall.top ? ('value' in hall.top ? hall.top.value : 3 + hall.top.offset) : 3
    const finish = all.find((n) => n.type === 'ceiling' && n.zoneId === hall.id)!
    expect(finish.visible).toBeTrue()
    const shape = computeRoomVolume(hall, nodes)!
    if (hall.top) expect(shape.volume).toBeCloseTo(width * 4 * (cap - shape.baseY), 3)
    for (const [index, level] of levels.entries()) {
      if (!index) continue
      const upper = all.find((n): n is ZoneNode => n.type === 'zone' && n.parentId === level.id)!
      const floors = all.flatMap((n) =>
        n.type === 'slab' && n.parentId === level.id ? [{ outer: n.polygon, holes: n.holes }] : [],
      )
      const ceiling = all.find((n) => n.type === 'ceiling' && n.zoneId === upper.id)!
      const volume = computeRoomVolume(upper, nodes)!
      let samples = 0
      for (let i = 0; i < 60; i++)
        for (let j = 0; j < 60; j++) {
          const x = (i + 0.5) / 10 - 1,
            z = (j + 0.5) / 10 - 1
          const solid = !(cap > 3 * index && x > 0 && x < width && z > 0 && z < 4)
          if (solid) samples++
          if (solid !== containsPoint(floors, [x, z]))
            throw Error(`Wrong floor at ${[index, x, z, width, cap].join(', ')}`)
        }
      const expected =
        (samples / 100) * (((ceiling.type === 'ceiling' && ceiling.height) || 3) - volume.baseY)
      expect(Math.abs(volume.volume / expected - 1)).toBeLessThan(0.01)
    }
  }
  const step = (edit: () => void) => {
    const before = read()
    edit()
    const after = read()
    expect(after).not.toBe(before)
    check()
    scene.temporal.getState().undo()
    expect(read()).toEqual(before)
    check()
    scene.temporal.getState().redo()
    expect(read()).toEqual(after)
  }
  try {
    for (let i = 0; i < 10; i++) {
      const choice = i % 4 === 0 ? top : i % 4 === 2 ? undefined : { value: 2 + random() * 7 }
      step(() => scene.getState().updateNode(room.id, { top: choice }))
      const proposed = (25 + Math.floor(random() * 19)) / 10
      const width = proposed === (read().wall_0_1 as WallNode).start[0] ? 4.4 : proposed
      step(() =>
        scene.getState().updateNodes([
          { id: 'wall_0_0', data: { end: [width, 0] } },
          { id: 'wall_0_1', data: { start: [width, 0], end: [width, 4] } },
          { id: 'wall_0_2', data: { start: [width, 4] } },
        ]),
      )
      if (i === 4)
        step(() => {
          const middle = LevelNode.parse({
            id: 'level_mid',
            parentId: 'building_1',
            height: 3,
            level: 0.5,
          })
          const polygon = square(-1, 5)
          scene.getState().createNodes([
            { node: middle, parentId: 'building_1' },
            ...polygon.map((start, j) => ({
              node: WallNode.parse({
                id: `wall_m_${j}`,
                start,
                end: polygon[(j + 1) % 4],
                parentId: middle.id,
              }),
              parentId: middle.id,
            })),
          ])
        })
      if (i === 1 || i === 5) {
        const plan = duplicateZone(read(), {
          zoneId: room.id,
          translate: [8 + random(), 0],
          mintId: (kind) => `${kind}_copy${++sequence}`,
        })
        step(() => applyZoneTransformPlan(plan))
        const copy = read()[plan.zoneId] as ZoneNode
        expect(copy.top).toEqual(choice)
        step(() => scene.getState().deleteNodes([copy.id, ...copy.boundaryWallIds]))
      }
    }
  } finally {
    stop()
    scene.setState(saved, true)
    clearSceneHistory()
    globalThis.requestAnimationFrame = raf
    globalThis.cancelAnimationFrame = cancel
  }
}, 120_000)

function atLevel(nodes: Record<string, AnyNode>, index: number) {
  return Object.values(nodes).find(
    (n): n is ZoneNode => n.type === 'zone' && n.parentId === `level_${index}`,
  )!
}

function checkFloors(nodes: Record<string, AnyNode>) {
  const all = Object.values(nodes)
  const rooms = all.filter((n): n is ZoneNode => n.type === 'zone')
  const volumes = rooms.map((r) => computeRoomVolume(r, nodes)!)
  for (const level of all.filter((n) => n.type === 'level')) {
    const cuts = union(volumes.flatMap((v) => v.section(level.id)))
    const plates = all.flatMap((n) =>
      n.type === 'slab' && n.parentId === level.id ? [{ outer: n.polygon, holes: n.holes }] : [],
    )
    for (const r of rooms.filter((r) => r.parentId === level.id)) {
      const plan = { outer: r.polygon, holes: r.holes }
      const expected = cuts.length ? difference(plan, cuts) : [plan]
      const actual = intersection(plates, plan)
      expect(area(difference(expected, actual)), level.id).toBeLessThan(0.001)
      expect(area(difference(actual, expected)), level.id).toBeLessThan(0.001)
    }
  }
}

test('a middle storey height moves the floors a free cap cuts both ways', () => {
  const { initial, room } = house(3)
  let before = reconcileStructureWithStableIds({
    nodes: { ...initial, [room.id]: { ...room, top: { value: 6.5 } } },
  }).nodes
  checkFloors(before)
  for (const height of [4, 3]) {
    const nodes = { ...before, level_1: { ...(before.level_1 as LevelNode), height } }
    const levelIds = structureLevelsForChange(before, nodes)
    const after = reconcileStructureWithStableIds({ nodes, levelIds, previousNodes: before }).nodes
    checkFloors(after)
    expect(levelIds).toContain('level_2')
    before = after
  }
})

test('lower wall motion changes the cut made by the next room, even with only the lowest level requested', () => {
  const { initial, room } = house(4)
  for (let i = 0; i < 3; i++) {
    const r = atLevel(initial, i)
    initial[r.id] = { ...r, top: { value: 4 } }
  }
  const before = reconcileStructureWithStableIds({ nodes: initial }).nodes
  checkFloors(before)
  const nodes = { ...before }
  for (const [i, patch] of [
    { end: [3, 0] },
    { start: [3, 0], end: [3, 4] },
    { start: [3, 4] },
  ].entries()) {
    const id = `wall_0_${i}`
    nodes[id] = { ...nodes[id], ...patch } as WallNode
  }
  const after = reconcileStructureWithStableIds({
    nodes,
    previousNodes: before,
    levelIds: [room.parentId!],
  }).nodes
  checkFloors(after)
  expect(structureLevelsForChange(before, nodes).sort()).toEqual([
    'level_0',
    'level_1',
    'level_2',
    'level_3',
  ])
})

test('seeded 2–5 storey buildings keep every floor cut through edits, replay and reload', async () => {
  const { default: scene, clearSceneHistory, getSceneDocument } = await import('../store/use-scene')
  const { duplicateZone, applyZoneTransformPlan } = await import('../commands/structure')
  const { initSpaceDetectionSync } = await import('./space-detection')
  const { RoofNode, RoofSegmentNode } = await import('../schema')
  const { SceneDocument } = await import('../document/scene-document')
  const saved = scene.getState(),
    raf = globalThis.requestAnimationFrame,
    cancel = globalThis.cancelAnimationFrame
  globalThis.requestAnimationFrame ??= (cb) => {
    cb(0)
    return 0
  }
  globalThis.cancelAnimationFrame ??= () => {}
  const read = () => scene.getState().nodes
  let seed = 841,
    sequence = 0
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed / 2 ** 32
  }
  const step = (edit: () => void) => {
    const before = read()
    edit()
    const after = read()
    expect(after).not.toBe(before)
    checkFloors(after)
    scene.temporal.getState().undo()
    expect(read()).toEqual(before)
    checkFloors(read())
    scene.temporal.getState().redo()
    expect(read()).toEqual(after)
    checkFloors(read())
  }
  const reload = () => {
    const doc = new SceneDocument(JSON.parse(JSON.stringify(getSceneDocument())))
    const nodes = reconcileStructureOnLoad(doc.snapshot().nodes).nodes
    checkFloors(nodes)
    for (const room of Object.values(read()))
      if (room.type === 'zone') expect((nodes[room.id] as ZoneNode).top).toEqual(room.top)
  }
  try {
    for (const count of [2, 3, 4, 5]) {
      const { initial, room } = house(count)
      scene.setState({
        nodes: initial,
        rootNodeIds: ['building_1'],
        dirtyNodes: new Set(),
        readOnly: false,
        collections: {},
        materials: {},
      })
      const stop = initSpaceDetectionSync(scene, {
        getState: () => ({ spaces: {}, setSpaces: () => {} }),
      })
      clearSceneHistory()
      try {
        const store = scene.getState()
        for (let i = 0; i < count - 1; i++)
          step(() => store.updateNode(atLevel(read(), i).id, { top: { value: 4 + random() * 5 } }))
        for (let i = 0; i < count; i++) {
          step(() => store.updateNode(`level_${i}`, { height: 2.5 + random() }))
          const width = 4 + i + random() / 2
          step(() =>
            store.updateNodes([
              { id: `wall_${i}_0`, data: { end: [width, -i] } },
              { id: `wall_${i}_1`, data: { start: [width, -i], end: [width, 4 + i] } },
              { id: `wall_${i}_2`, data: { start: [width, 4 + i] } },
            ]),
          )
        }
        const roof = RoofNode.parse({
          id: 'roof_cap',
          parentId: room.parentId,
          position: [2, 2.5 + random(), 2],
        })
        const segment = RoofSegmentNode.parse({
          id: 'rseg_cap',
          parentId: roof.id,
          width: 6,
          depth: 6,
          pitch: 35 + random() * 15,
          roofType: 'gable',
          wallHeight: 0,
          overhang: 0,
        })
        step(() =>
          store.createNodes([roof, segment].map((node) => ({ node, parentId: node.parentId }))),
        )
        const cap = { target: roof.id, feature: 'underside' as const, offset: 0 }
        step(() => store.updateNode(room.id, { top: cap }))
        step(() => store.updateNode(segment.id, { pitch: 25 + random() * 8 }))
        reload()
        const plan = duplicateZone(read(), {
          zoneId: room.id,
          translate: [15 + random(), 0],
          mintId: (kind) => `${kind}_copy${++sequence}`,
        })
        step(() => applyZoneTransformPlan(plan))
        const copy = read()[plan.zoneId] as ZoneNode
        expect(copy.top).toEqual({
          value: computeRoomVolume(read()[room.id] as ZoneNode, read())!.meanTopY,
        })
        step(() => store.deleteNodes([copy.id, ...copy.boundaryWallIds]))
        const mean = computeRoomVolume(atLevel(read(), 0), read())!.meanTopY
        step(() => store.deleteNode(roof.id))
        expect(atLevel(read(), 0).top).toEqual({ value: mean })
        scene.temporal.getState().undo()
        const divider = WallNode.parse({
          id: 'wall_split',
          parentId: room.parentId,
          start: [2, 0],
          end: [2, 4],
        })
        const roomCount = () =>
          Object.values(read()).filter((n) => n.type === 'zone' && n.parentId === room.parentId)
            .length
        step(() => store.createNode(divider, room.parentId))
        expect(roomCount()).toBe(2)
        step(() => store.deleteNode(divider.id))
        expect(roomCount()).toBe(1)
        if (count < 5) {
          const mid = LevelNode.parse({
            id: 'level_between',
            parentId: 'building_1',
            height: 2 + random(),
            level: 0.5,
          })
          const plan = square(-0.5, 4.5)
          step(() =>
            store.createNodes([
              { node: mid, parentId: mid.parentId },
              ...plan.map((start, i) => ({
                node: WallNode.parse({ start, end: plan[(i + 1) % 4], parentId: mid.id }),
                parentId: mid.id,
              })),
            ]),
          )
          step(() => store.deleteNode(mid.id))
        }
        const hall = atLevel(read(), 0)
        step(() => store.updateNode(hall.id, { top: { value: 2 } }))
        const local = read()
        const peer = { value: (count % 2 ? 5 : 2) + random() / 4 }
        scene.document.transact({ origin: 'host', history: 'ignore' }, (tx) =>
          tx.updateNode(hall.id, { top: peer }),
        )
        const rebuilt = Object.values(read()).find((n) => n.type === 'slab' && !local[n.id])
        if (rebuilt)
          scene.document.transact({ origin: 'host', history: 'ignore' }, (tx) =>
            tx.updateNode(rebuilt.id, { name: 'Oak' }),
          )
        const remote = read()
        checkFloors(remote)
        scene.temporal.getState().undo()
        expect(read()).toEqual(remote)
        checkFloors(read())
        scene.temporal.getState().redo()
        expect(atLevel(read(), 0).top).toEqual(peer)
        expect(read()).toEqual(remote)
        reload()
      } finally {
        stop()
      }
    }
  } finally {
    scene.setState(saved, true)
    clearSceneHistory()
    globalThis.requestAnimationFrame = raf
    globalThis.cancelAnimationFrame = cancel
  }
}, 120000)
test('undoing a roof made before another person attached the room heals the upper floor', async () => {
  const { default: scene, clearSceneHistory } = await import('../store/use-scene')
  const { initSpaceDetectionSync } = await import('./space-detection')
  const { RoofNode, RoofSegmentNode } = await import('../schema')
  const { initial, room } = house()
  const saved = scene.getState()
  scene.setState({
    nodes: initial,
    rootNodeIds: ['building_1'],
    dirtyNodes: new Set(),
    readOnly: false,
    collections: {},
    materials: {},
  })
  const stop = initSpaceDetectionSync(scene, {
    getState: () => ({ spaces: {}, setSpaces: () => {} }),
  })
  clearSceneHistory()
  try {
    const roof = RoofNode.parse({ id: 'roof_1', parentId: room.parentId, position: [2, 1.1, 2] })
    const segment = RoofSegmentNode.parse({
      id: 'rseg_1',
      parentId: roof.id,
      width: 6,
      depth: 6,
      pitch: (Math.atan(0.9) * 180) / Math.PI,
      wallHeight: 0,
      roofType: 'gable',
    })
    scene.getState().createNodes([roof, segment].map((node) => ({ node, parentId: node.parentId })))
    scene.document.transact({ origin: 'host', history: 'ignore' }, (tx) =>
      tx.updateNode(room.id, { top: { target: roof.id, feature: 'underside', offset: 0 } }),
    )
    const read = () => scene.getState().nodes
    const shape = () => computeRoomVolume(read()[room.id] as ZoneNode, read())!
    expect(shape().meanTopY).toBeCloseTo(2.9)
    expect(area(union(shape().section('level_1')))).toBeCloseTo(7.11, 1)
    checkFloors(read())
    scene.temporal.getState().undo()
    expect(read()[roof.id]).toBeUndefined()
    expect(read()[room.id]).toMatchObject({ top: { value: 2.9 } })
    expect(shape().crossedLevelIds).toEqual([])
    checkFloors(read())
    scene.temporal.getState().redo()
    checkFloors(read())
  } finally {
    stop()
    scene.setState(saved, true)
    clearSceneHistory()
  }
})

for (const own of [false, true])
  test(`a raised room and its mezzanine cut the upper manual slab once, own top ${own}`, async () => {
    const { ZoneNode } = await import('../schema')
    const { initial, room } = house()
    const mezz = ZoneNode.parse({
      id: 'zone_deck',
      top: own ? { value: 5 } : undefined,
      name: 'Gallery',
      spaceRole: 'room',
      parentId: room.parentId,
      hostZoneId: room.id,
      polygon: square(1, 3),
      floor: { support: 'open', elevation: 1.5 },
    })
    const slab = SlabNode.parse({
      id: 'slab_gallery',
      parentId: 'level_1',
      polygon: square(-3, 7),
    })
    const nodes = {
      ...initial,
      [room.id]: { ...room, top: { value: 5 } },
      [mezz.id]: mezz,
      [slab.id]: slab,
    }
    for (const node of [slab, mezz]) {
      const parent = initial[node.parentId!] as LevelNode
      nodes[parent.id] = { ...parent, children: [...parent.children, node.id] }
    }
    const result = reconcileStructureWithStableIds({ nodes, previousNodes: initial }).nodes
    const plate = result[slab.id] as SlabNode
    expect(computeRoomVolume(mezz, result)?.maxTopY).toBe(5)
    expect(plate.holes).toHaveLength(1)
    expect([...roomOpenings(result, 'level_1')].map((cut) => cut.ownerId)).toEqual([room.id])
    expect(area([{ outer: plate.polygon, holes: plate.holes }])).toBeCloseTo(84)
  })

test('undo after a peer lowers the room restores the whole upper plate, including edge cuts', async () => {
  const { default: scene, clearSceneHistory } = await import('../store/use-scene')
  const { initSpaceDetectionSync } = await import('./space-detection')
  const saved = scene.getState()
  let seed = 451
  const shifts = Array.from({ length: 5 }, () => {
    seed = (seed * 16807) % 2147483647
    return (seed / 2147483647) * 3 + 0.5
  })
  for (const shift of [2, 0, ...shifts]) {
    const { initial, room } = house(
      2,
      square(0.5, 3.5).map(([x, y]) => [x + shift, y]),
    )
    scene.setState({
      nodes: initial,
      rootNodeIds: ['building_1'],
      dirtyNodes: new Set(),
      readOnly: false,
      collections: {},
      materials: {},
    })
    const stop = initSpaceDetectionSync(scene, {
      getState: () => ({ spaces: {}, setSpaces: () => {} }),
    })
    const read = () => scene.getState().nodes
    try {
      scene.getState().updateNode(room.id, { top: { value: 6 } })
      const plates = () =>
        Object.values(read()).filter(
          (n): n is SlabNode => n.type === 'slab' && n.parentId === 'level_1',
        )
      expect(plates().every((p) => !p.holes.length)).toBeTrue()
      expect(area(union(plates().map((p) => p.polygon)))).toBeCloseTo(3 * (shift ? shift - 0.5 : 0))
      clearSceneHistory()
      scene.getState().updateNode('level_0', { height: 7 })
      checkFloors(read())
      scene.document.transact({ origin: 'host', history: 'ignore' }, (tx) =>
        tx.updateNode(room.id, { top: { value: 2.5 } }),
      )
      checkFloors(read())
      scene.temporal.getState().undo()
      expect(read()[room.id]).toMatchObject({ top: { value: 2.5 } })
      checkFloors(read())
      scene.temporal.getState().redo()
      checkFloors(read())
    } finally {
      stop()
      scene.setState(saved, true)
      clearSceneHistory()
    }
  }
})
test('a wall move skips all 200 short rooms on 50 storeys', async () => {
  const { SceneDocument } = await import('../document/scene-document')
  const { ZoneNode } = await import('../schema')
  const { editRecord } = await import('../runtime/record-edits')
  const { roomVolumeDiagnostics } = await import('./room-volume')
  const building = BuildingNode.parse({ id: 'building_1', children: [] })
  const nodes: Record<string, AnyNode> = { [building.id]: building }
  for (let i = 0; i < 50; i++) {
    const level = LevelNode.parse({
      id: `level_${i}`,
      parentId: building.id,
      height: 3,
      level: i,
      children: [],
    })
    building.children.push(level.id)
    nodes[level.id] = level
    for (let j = 0; j < 4; j++) {
      const room = ZoneNode.parse({
        id: `zone_${i}_${j}`,
        name: 'Room',
        parentId: level.id,
        polygon: square(4 * j, 4 * j + 3),
        spaceRole: 'room',
        top: { value: 2.6 },
      })
      level.children.push(room.id)
      nodes[room.id] = room
    }
  }
  const wall = WallNode.parse({ id: 'wall_a', parentId: 'level_0', start: [0, 0], end: [3, 0] })
  nodes[wall.id] = wall
  ;(nodes.level_0 as LevelNode).children.push(wall.id)
  const doc = new SceneDocument({
    ...new SceneDocument().snapshot(),
    nodes,
    rootNodeIds: [building.id],
  })
  const before = doc.retainedView().nodes
  const after = editRecord(before)
  after[wall.id] = { ...wall, end: [4, 0] }
  const start = roomVolumeDiagnostics.computations
  const levels = structureLevelsForChange(before, after)
  expect([...levels]).toEqual(['level_0'])
  expect(roomVolumeDiagnostics.computations - start).toBe(0)
})

test('a host deleting the upper plate turns off the floor for its room', async () => {
  const { default: scene, clearSceneHistory } = await import('../store/use-scene')
  const { initSpaceDetectionSync } = await import('./space-detection')
  const { initial } = house()
  const plate = Object.values(initial).find(
    (n): n is SlabNode => n.type === 'slab' && n.parentId === 'level_1',
  )!
  const saved = scene.getState()
  scene.setState({
    nodes: initial,
    rootNodeIds: ['building_1'],
    dirtyNodes: new Set(),
    readOnly: false,
    collections: {},
    materials: {},
  })
  const stop = initSpaceDetectionSync(scene, {
    getState: () => ({ spaces: {}, setSpaces: () => {} }),
  })
  try {
    scene.document.transact({ origin: 'host', history: 'ignore' }, (tx) => tx.deleteNode(plate.id))
    const nodes = scene.getState().nodes
    expect(nodes[plate.id]).toBeUndefined()
    expect(nodes[plate.zoneIds![0]!]).toMatchObject({ hasFloor: false })
  } finally {
    stop()
    scene.setState(saved, true)
    clearSceneHistory()
  }
})

test('a top floor wall move leaves a double-height lobby alone and lowering it settles each floor once', async () => {
  const { SceneDocument } = await import('../document/scene-document')
  const { editRecord } = await import('../runtime/record-edits')
  const { initial, room } = house(50)
  const tall = reconcileStructureWithStableIds({
    nodes: { ...initial, [room.id]: { ...room, top: { value: 5 } } },
    previousNodes: initial,
    levelIds: ['level_0'],
  }).nodes
  const doc = new SceneDocument({
    ...new SceneDocument().snapshot(),
    nodes: tall,
    rootNodeIds: ['building_1'],
  })
  const before = doc.retainedView().nodes
  const settle = (node: AnyNode) => {
    const nodes = editRecord(before)
    nodes[node.id] = node
    return reconcileStructureWithStableIds({
      nodes,
      previousNodes: before,
      levelIds: structureLevelsForChange(before, nodes),
    }).levelMetrics!.map((m) => m.levelId)
  }
  const wall = before.wall_49_0 as WallNode
  const moved = settle({ ...wall, end: [wall.end[0] + 1, wall.end[1]] })
  const lowered = settle({ ...room, top: { value: 2.6 } })
  const raised = settle({ ...room, top: { value: 5.5 } })
  expect({ moved, lowered, raised }).toEqual({
    raised: ['level_0'],
    moved: ['level_49'],
    lowered: ['level_1', 'level_0'],
  })
}, 120_000)
