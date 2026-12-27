import { describe, expect, test } from 'bun:test'
import { SceneDocument } from '../document/scene-document'
import {
  type AnyNode,
  BuildingNode,
  CeilingNode,
  LevelNode,
  RoofNode,
  RoofSegmentNode,
  SiteNode,
  SlabNode,
  WallNode,
  ZoneNode,
} from '../schema'
import { area } from './polygon-boolean'
import { computeRoomVolume, roomVolumeDiagnostics } from './room-volume'
import { reconcileLevelStructure } from './structure-kernel'
import { deriveZoneQuantityReport } from './zone-quantities'

const local = { kind: 'local' as const, source: 'test' }

function makeTwoStoreyScene() {
  const site = SiteNode.parse({ id: 'site_1', parentId: null })
  const building = BuildingNode.parse({ id: 'building_1', parentId: site.id })
  const level0 = LevelNode.parse({
    id: 'level_0',
    parentId: building.id,
    level: 0,
    height: 3.0,
  })
  const level1 = LevelNode.parse({
    id: 'level_1',
    parentId: building.id,
    level: 1,
    height: 3.0,
  })
  const doc = new SceneDocument()
  doc.transact(local, (tx) => {
    tx.createNodes([{ node: site }, { node: building }, { node: level0 }, { node: level1 }])
  })
  return { doc, site, building, level0, level1 }
}

describe('3D rooms: top bindings, real-shape volume, double-height & sloped roof', () => {
  test('unbound room keeps exact legacy extent: floor plate to ceiling or storey top', () => {
    const { doc, level0 } = makeTwoStoreyScene()
    const poly: [number, number][] = [
      [0, 0],
      [4, 0],
      [4, 5],
      [0, 5],
    ]
    const zone = ZoneNode.parse({
      id: 'zone_1',
      parentId: level0.id,
      name: 'Living Room',
      polygon: poly,
      spaceRole: 'room',
    })
    const slab = SlabNode.parse({
      id: 'slab_1',
      parentId: level0.id,
      polygon: poly,
      elevation: 0.1,
      thickness: 0.1,
      zoneIds: [zone.id],
    })
    const ceiling = CeilingNode.parse({
      id: 'ceiling_1',
      parentId: level0.id,
      polygon: poly,
      height: 2.6,
      zoneId: zone.id,
    })

    doc.transact(local, (tx) => {
      tx.createNodes([{ node: zone }, { node: slab }, { node: ceiling }])
    })
    const nodes = doc.snapshot().nodes
    const vol = computeRoomVolume(nodes[zone.id] as ZoneNode, nodes)!
    expect(vol.sloped).toBe(false)
    expect(vol.baseY).toBeCloseTo(0.1, 5)
    expect(vol.maxTopY).toBeCloseTo(2.6, 5)
    expect(vol.meanClearHeight).toBeCloseTo(2.5, 5)
    expect(vol.floorArea).toBeCloseTo(20, 5)
    expect(vol.ceilingArea).toBeCloseTo(20, 5)
    expect(vol.wallArea).toBeCloseTo(18 * 2.5, 5)
    expect(vol.volume).toBeCloseTo(50, 5)

    // Without a ceiling, falls back to storey top (3.0)
    doc.transact(local, (tx) => tx.deleteNode(ceiling.id))
    const nodesNoCeiling = doc.snapshot().nodes
    const volNoCeiling = computeRoomVolume(nodesNoCeiling[zone.id] as ZoneNode, nodesNoCeiling)!
    expect(volNoCeiling.maxTopY).toBeCloseTo(3.0, 5)
    expect(volNoCeiling.meanClearHeight).toBeCloseTo(2.9, 5)
    expect(volNoCeiling.volume).toBeCloseTo(20 * 2.9, 5)
  })

  test('double-height room offset from its storey top opens the upper floor', () => {
    const { doc, level0, level1 } = makeTwoStoreyScene()
    const poly: [number, number][] = [
      [0, 0],
      [6, 0],
      [6, 4],
      [0, 4],
    ]
    // Build upper storey enclosed room overlapping the double-height room below
    const upperWalls = [
      WallNode.parse({ id: 'wall_u1', parentId: level1.id, start: [0, 0], end: [6, 0] }),
      WallNode.parse({ id: 'wall_u2', parentId: level1.id, start: [6, 0], end: [6, 8] }),
      WallNode.parse({ id: 'wall_u3', parentId: level1.id, start: [6, 8], end: [0, 8] }),
      WallNode.parse({ id: 'wall_u4', parentId: level1.id, start: [0, 8], end: [0, 0] }),
    ]
    const atrium = ZoneNode.parse({
      id: 'zone_atrium',
      parentId: level0.id,
      name: 'Atrium',
      polygon: poly,
      spaceRole: 'room',
      top: { target: level0.id, feature: 'top', offset: 3 },
    })

    doc.transact(local, (tx) => {
      tx.createNodes([...upperWalls.map((node) => ({ node })), { node: atrium }])
    })

    const settledAtrium = doc.get(atrium.id) as ZoneNode
    expect(settledAtrium.top).toEqual(atrium.top)
    expect(settledAtrium.ceilingHeight).toBe(atrium.ceilingHeight)

    const snap = doc.snapshot().nodes
    const vol = computeRoomVolume(settledAtrium, snap)!
    expect(vol.meanClearHeight).toBeCloseTo(6.0, 5)
    expect(vol.volume).toBeCloseTo(24 * 6.0, 5)
    expect(vol.crossedLevelIds).toContain(level1.id)

    // Upper storey floor reconciliation opens the floor plate over the atrium footprint
    let nextId = 0
    const upperPlan = reconcileLevelStructure({
      nodes: snap,
      levelId: level1.id,
      mintId: (kind) => `${kind}_test_${++nextId}`,
    })
    const upperSlabs = upperPlan.patches
      .filter((p) => p.op === 'create' && p.node.type === 'slab')
      .map((p) => (p as { op: 'create'; node: SlabNode }).node)
    expect(upperSlabs.length).toBeGreaterThan(0)
    // Upper room is 6x8 = 48 m²; atrium opens 6x4 = 24 m², leaving ~24 m² of floor on level 1
    const remainingUpperFloorArea = upperSlabs.reduce((sum, s) => {
      const outerA = Math.abs(
        s.polygon.reduce((acc, pt, i) => {
          const next = s.polygon[(i + 1) % s.polygon.length]!
          return acc + pt[0] * next[1] - next[0] * pt[1]
        }, 0) / 2,
      )
      const holesA = (s.holes ?? []).reduce(
        (hSum, hole) =>
          hSum +
          Math.abs(
            hole.reduce((acc, pt, i) => {
              const next = hole[(i + 1) % hole.length]!
              return acc + pt[0] * next[1] - next[0] * pt[1]
            }, 0) / 2,
          ),
        0,
      )
      return sum + (outerA - holesA)
    }, 0)
    // Upper room is 6x8 (~50 m² incl. wall footprints); atrium opens the 6x4 clear interior (~24 m² cut),
    // leaving the remaining half of the floor plus wall bearing strips (~26 m²).
    expect(remainingUpperFloorArea).toBeGreaterThan(22)
    expect(remainingUpperFloorArea).toBeLessThan(28)

    // Raising its storey height updates atrium top and volume in the same edit and undo
    doc.transact(local, (tx) => {
      tx.updateNode(level0.id, { height: 4.0 })
    })
    expect(doc.get(atrium.id)).toEqual(settledAtrium)
    const tallerVol = computeRoomVolume(doc.get(atrium.id) as ZoneNode, doc.snapshot().nodes)!
    expect(tallerVol.volume).toBeCloseTo(24 * 7.0, 5)

    doc.history.undo()
    expect(computeRoomVolume(doc.get(atrium.id) as ZoneNode, doc.snapshot().nodes)?.maxTopY).toBe(6)
  })

  test('room bound to a gable roof underside computes exact sloped volume, ceiling area, wall area, and clear heights', () => {
    const { doc, level0 } = makeTwoStoreyScene()
    // 8m wide (x: -4..4) x 6m deep (z: -3..3) room directly under a centered gable roof
    const poly: [number, number][] = [
      [-4, -3],
      [4, -3],
      [4, 3],
      [-4, 3],
    ]
    const roof = RoofNode.parse({
      id: 'roof_1',
      parentId: level0.id,
      position: [0, 3.0, 0],
      rotation: 0,
      support: { kind: 'level' },
    })
    // Gable roof: width 8 (along X ridge), depth 6 (slope along Z from z=±3 to ridge z=0)
    // Pitch 45° -> tan(45°) = 1 -> ridge rise = 3.0 m above eave!
    // Roof underside at eave = 3.0, at ridge (z=0) = 6.0 (assuming thickness/offset accounted for by evaluator)
    const seg = RoofSegmentNode.parse({
      id: 'rseg_1',
      parentId: roof.id,
      position: [0, 0, 0],
      width: 8,
      depth: 6,
      pitch: 45,
      roofType: 'gable',
      overhang: 0,
      thickness: 0.2,
    })
    const room = ZoneNode.parse({
      id: 'zone_attic',
      parentId: level0.id,
      name: 'Attic Loft',
      polygon: poly,
      spaceRole: 'room',
      top: { target: roof.id, feature: 'underside', offset: 0 },
    })

    doc.transact(local, (tx) => {
      tx.createNodes([{ node: roof }, { node: seg }, { node: room }])
    })

    const nodes = doc.snapshot().nodes
    const resolvedRoom = nodes[room.id] as ZoneNode
    const vol = computeRoomVolume(resolvedRoom, nodes)!

    expect(vol.sloped).toBe(true)
    expect(vol.floorArea).toBeCloseTo(48, 3)
    // At 45° gable over depth 6 (half-depth 3), ridge rises 3.0m above eave:
    // minClearHeight = eave underside, maxClearHeight = eave underside + 3.0
    expect(vol.maxClearHeight - vol.minClearHeight).toBeCloseTo(3.0, 2)
    // Mean clear height of a symmetric gable = minClearHeight + 0.5 * 3.0
    expect(vol.meanClearHeight).toBeCloseTo(vol.minClearHeight + 1.5, 2)
    // Exact volume = floorArea * meanClearHeight
    expect(vol.volume).toBeCloseTo(48 * (vol.minClearHeight + 1.5), 1)
    // Sloped ceiling area = floorArea / cos(45°) = 48 * sqrt(2) ≈ 67.88 m²
    expect(vol.ceilingArea).toBeCloseTo(48 * Math.SQRT2, 1)
    // Wall area = 2 long eave walls (8 * minH) + 2 gable end walls (6 * (minH + 1.5))
    const expectedWallArea = 2 * (8 * vol.minClearHeight) + 2 * (6 * (vol.minClearHeight + 1.5))
    expect(vol.wallArea).toBeCloseTo(expectedWallArea, 1)

    // Quantity report picks up the real sloped volume
    const report = deriveZoneQuantityReport(resolvedRoom, nodes)
    expect(report.volume.status).toBe('available')
    if (report.volume.status === 'available') {
      expect(report.volume.value).toBeCloseTo(vol.volume, 4)
    }

    // Caching: repeated call on same immutable snapshot returns identical cached object
    const cached = computeRoomVolume(resolvedRoom, nodes)
    expect(cached).toBe(vol)
  })

  test('only the own storey top and shaped caps are offered or accepted for a room', async () => {
    const { collectVerticalDatums, buildBindTopPatch } = await import('../intent/snap')
    const { doc, room, level0, level1, roof } = attic()
    const ceiling = CeilingNode.parse({
      id: 'ceiling_a',
      parentId: level0.id,
      polygon: room.polygon,
      height: 2.4,
    })
    const slab = SlabNode.parse({
      id: 'slab_a',
      parentId: level1.id,
      polygon: room.polygon,
      elevation: 0.2,
      thickness: 0.1,
    })
    doc.transact(local, (tx) => tx.createNodes([{ node: ceiling }, { node: slab }]))
    const nodes = doc.snapshot().nodes
    expect(
      collectVerticalDatums(nodes, room.id, { forField: 'top' }).map((d) => [d.target, d.feature]),
    ).toEqual([
      [level0.id, 'top'],
      [roof.id, 'underside'],
    ])
    for (const [target, feature] of [
      [ceiling.id, 'underside'],
      [slab.id, 'top'],
      [slab.id, 'underside'],
      [level1.id, 'top'],
      [level0.id, 'elevation'],
    ] as const) {
      const top = { target, feature, offset: 0.12 }
      expect(buildBindTopPatch({ node: room, nodes, datum: top })).toBeNull()
      expect(() => doc.transact(local, (tx) => tx.updateNode(room.id, { top }))).toThrow()
      expect(doc.get(room.id)).toEqual(room)
    }
  })
})

function attic(z = 0, y = 3) {
  const { doc, building, level0, level1 } = makeTwoStoreyScene()
  const roof = RoofNode.parse({ id: 'roof_a', parentId: level0.id, position: [0, y, z] })
  const segment = RoofSegmentNode.parse({
    id: 'rseg_a',
    parentId: roof.id,
    width: 6,
    depth: 6,
    pitch: 45,
    roofType: 'gable',
    wallHeight: 0,
    overhang: 2 * Math.abs(z),
  })
  const room = ZoneNode.parse({
    id: 'zone_a',
    name: 'Loft',
    parentId: level0.id,
    polygon: [
      [-3, -3],
      [3, -3],
      [3, 3],
      [-3, 3],
    ],
    spaceRole: 'room',
    top: { target: roof.id, feature: 'underside' },
  })
  doc.transact(local, (tx) => tx.createNodes([roof, segment, room].map((node) => ({ node }))))
  return { doc, level0, level1, room, roof, segment, building }
}

test('raising a roof on one copy-on-write draft invalidates its volume', async () => {
  const { doc, room, roof } = attic()
  const { editRecord } = await import('../runtime/record-edits')
  const draft = editRecord(doc.snapshot().nodes)
  const volume = () => computeRoomVolume(draft[room.id] as ZoneNode, draft)?.volume
  expect(volume()).toBeCloseTo(162)
  draft[roof.id] = { ...draft[roof.id]!, position: [0, 4.5, 0] } as RoofNode
  expect(volume()).toBeCloseTo(216)
})
test('a gable clipped at the floor forms a triangular prism', () => {
  const { doc, room } = attic()
  doc.transact(local, (tx) => tx.updateNode(room.id, { floor: { elevation: 4 } }))
  const vol = computeRoomVolume(doc.get(room.id) as ZoneNode, doc.snapshot().nodes)!
  expect(vol.meanTopY).toBeCloseTo(5, 5)
  expect(vol.meanClearHeight).toBeCloseTo(1, 5)
  expect(vol.volume).toBeCloseTo(24, 5)
  expect(vol.ceilingArea).toBeCloseTo(24 * Math.SQRT2, 5)
  expect(vol.wallArea).toBeCloseTo(8, 5)
})
test('the ridge between sample points sets the height and only its crossing opens the floor', async () => {
  const { doc, level1, room } = attic(0.5, 0.4)
  doc.transact(local, (tx) =>
    tx.updateNode(room.id, {
      holes: [
        [
          [0, 0.4],
          [1, 0.4],
          [1, 0.6],
          [0, 0.6],
        ],
      ],
    }),
  )
  expect(
    computeRoomVolume(doc.get(room.id) as ZoneNode, doc.snapshot().nodes)?.maxTopY,
  ).toBeCloseTo(3.4)
  const { openingsForSurface } = await import('./floor-opening-intent')
  const { area, union } = await import('./polygon-boolean')
  const cuts = openingsForSurface(doc.snapshot().nodes, level1.id, 'floor')
  expect(area(union(cuts.map((c) => c.polygon)))).toBeCloseTo(4.6, 4)
})
test('overlapping sloping planes meet at their intersection', () => {
  const { doc, room, segment } = attic()
  const other = RoofSegmentNode.parse({
    parentId: segment.parentId,
    id: 'rseg_b',
    position: [0, 0.4, 1],
    width: 6,
    depth: 6,
    pitch: 45,
    roofType: 'gable',
    wallHeight: 0,
    overhang: 0,
  })
  doc.transact(local, (tx) => tx.createNodes([{ node: other }]))
  // The second slope gains 1.4 m after z=1, tapering to zero at z=0.3.
  expect(computeRoomVolume(doc.get(room.id) as ZoneNode, doc.snapshot().nodes)?.volume).toBeCloseTo(
    162 + 6 * 1.4 * 2.35,
    4,
  )
})
test('measured height follows a drawn sunken floor without changing the room', () => {
  const { doc, level0 } = makeTwoStoreyScene()
  const polygon = [
    [0, 0],
    [4, 0],
    [4, 4],
    [0, 4],
  ]
  const slab = SlabNode.parse({ id: 'slab_a', parentId: level0.id, polygon, elevation: -0.5 })
  const room = ZoneNode.parse({
    id: 'zone_a',
    name: 'Loft',
    parentId: level0.id,
    polygon,
    floor: { sourceSlabId: slab.id },
    top: { target: level0.id, feature: 'top' },
  })
  doc.transact(local, (tx) => tx.createNodes([{ node: slab }, { node: room }]))
  expect(
    computeRoomVolume(doc.get(room.id) as ZoneNode, doc.snapshot().nodes)?.maxClearHeight,
  ).toBeCloseTo(3.5)
  doc.transact(local, (tx) => tx.updateNode(slab.id, { elevation: -0.25 }))
  expect(
    computeRoomVolume(doc.get(room.id) as ZoneNode, doc.snapshot().nodes)?.maxClearHeight,
  ).toBeCloseTo(3.25)
})

test('clear heights over terrain start on the ground when a room has no floor', async () => {
  const { doc, level0, site } = makeTwoStoreyScene()
  const { encodeTerrainField } = await import('./terrain-codec')
  const { createTerrainField, applyHeightPatch, flattenPatch } = await import('./terrain-field')
  const field = createTerrainField({ cols: 17, rows: 17, spacing: 1, origin: [-8, -8] })
  const terrain = encodeTerrainField(
    applyHeightPatch(
      field,
      flattenPatch(field, { minX: 1, minZ: 1, maxX: 6, maxZ: 6 }, 1.5) as never,
    ),
  )
  const room = ZoneNode.parse({
    id: 'zone_t',
    name: 'Court',
    parentId: level0.id,
    polygon: [
      [2, 2],
      [4, 2],
      [4, 4],
      [2, 4],
    ],
    hasFloor: false,
    top: { target: level0.id, feature: 'top' },
  })
  doc.transact(local, (tx) => {
    tx.updateNode(site.id, { terrain })
    tx.createNodes([{ node: room }])
  })
  expect(
    computeRoomVolume(doc.get(room.id) as ZoneNode, doc.snapshot().nodes)?.maxClearHeight,
  ).toBeCloseTo(1.5)
})
test('losing the last supported roof face releases the room at its previous mean', () => {
  const { doc, room, segment } = attic()
  doc.transact(local, (tx) => tx.updateNode(segment.id, { roofType: 'conical' }))
  expect(doc.get(room.id)).toMatchObject({ top: { value: 4.5 } })
  doc.history.undo()
  expect(doc.get(room.id)).toEqual(room)
})

test('opening warnings never block later edits, authority replay or undo', async () => {
  const { doc, level0, level1 } = makeTwoStoreyScene()
  const { ItemNode } = await import('../schema')
  const polygon = [
    [0, 0],
    [4, 0],
    [4, 4],
    [0, 4],
  ]
  const room = ZoneNode.parse({
    id: 'zone_bottom',
    name: 'Hall',
    spaceRole: 'room',
    parentId: level0.id,
    polygon,
  })
  const loft = ZoneNode.parse({
    id: 'zone_up',
    name: 'Library',
    spaceRole: 'room',
    parentId: level1.id,
    polygon,
  })
  const chair = ItemNode.parse({
    id: 'item_chair',
    name: 'Chair',
    parentId: level1.id,
    position: [4.1, 0, 2],
    asset: {
      id: 'chair',
      category: 'seat',
      name: 'Chair',
      thumbnail: 'chair.webp',
      src: '/chair.glb',
      dimensions: [0.6, 1, 0.6],
    },
  })
  doc.transact(local, (tx) => tx.createNodes([room, loft, chair].map((node) => ({ node }))))
  const top = { value: 6 }
  const raise = () => doc.transact(local, (tx) => tx.updateNode(room.id, { top }))
  raise()
  doc.transact(local, (tx) => tx.updateNode(chair.id, { position: [6, 0, 2] }))
  doc.history.undo()
  expect(doc.get(chair.id)).toMatchObject({ position: chair.position })
  const { planSceneOperationGraph } = await import('../document/operation-graph')
  const before = doc.snapshot()
  const position: [number, number, number] = [2, 0, 2]
  const staged = { ...before.nodes, [chair.id]: { ...before.nodes[chair.id], position } }
  expect(() =>
    planSceneOperationGraph(before, staged, {
      creates: [],
      deletes: [],
      updates: [chair.id],
      childLists: new Set(),
      complete: true,
    }),
  ).not.toThrow()
  doc.transact(local, (tx) => tx.updateNode(chair.id, { position }))
  expect(doc.get(chair.id)).toMatchObject({ position })
})

test('moving a ridge with no change in maximum height still shifts its opening', async () => {
  const { doc, level1, roof } = attic(0.5, 0.4)
  const before = doc.snapshot().nodes
  doc.transact(local, (tx) => tx.updateNode(roof.id, { position: [0, 0.4, -0.5] }))
  const after = doc.snapshot().nodes
  const { changedStructureLevelIds, structureLevelsForChange } = await import('./space-detection')
  for (const levels of [changedStructureLevelIds, structureLevelsForChange])
    expect(levels(before, after)).toContain(level1.id)
})

test('an edit that opens floor above names the rooms that had it, and says only what is new', async () => {
  const { doc, level1 } = makeTwoStoreyScene()
  const { floorToOpen, openedFloor } = await import('./opened-floor')
  const upstairs = (id: string, name: string, x: number, extra = {}) =>
    ZoneNode.parse({
      id,
      name,
      spaceRole: 'room',
      parentId: level1.id,
      polygon: [
        [x, 0],
        [x + 2, 0],
        [x + 2, 4],
        [x, 4],
      ],
      ...extra,
    })
  const bath = upstairs('zone_bath', 'Bathroom', 0)
  const bed = upstairs('zone_bed', 'Bedroom', 2)
  const away = upstairs('zone_away', 'Study', 20)
  const open = upstairs('zone_open', 'Void', 0, { hasFloor: false })
  const deck = SlabNode.parse({
    id: 'slab_drawn',
    parentId: level1.id,
    polygon: [
      [0, 0],
      [4, 0],
      [4, 4],
      [0, 4],
    ],
  })
  const hall = ZoneNode.parse({
    id: 'zone_hall',
    name: 'Hall',
    spaceRole: 'room',
    parentId: 'level_0',
    polygon: bath.polygon,
  })
  const nodesOf = (...list: AnyNode[]) => ({
    ...doc.snapshot().nodes,
    ...Object.fromEntries(list.map((node) => [node.id, node])),
    [level1.id]: {
      ...level1,
      children: list.filter((n) => n.parentId === level1.id).map((n) => n.id),
    },
  })
  const said = (before: ZoneNode, after: ZoneNode, ...floor: AnyNode[]) =>
    openedFloor(
      nodesOf(before, ...floor) as Record<string, AnyNode>,
      nodesOf(after, ...floor) as Record<string, AnyNode>,
    )?.map(({ name }) => name)
  const high = { ...hall, top: { value: 6 } }
  const wide = { ...high, polygon: deck.polygon }
  expect(said(hall, high, bath, bed, away, open, deck)).toEqual(['Bathroom'])
  expect(said(high, wide, bath, bed, away, deck)).toEqual(['Bedroom'])
  expect(said(high, { ...high, top: { value: 6.5 } }, bath, deck)).toBeUndefined()
  expect(said(high, hall, bath, deck)).toBeUndefined()
  // A top in hand says so before it is written, and only of what is still there.
  const toOpen = (now: ZoneNode, held: ZoneNode) => {
    const nodes = nodesOf(now, bath, deck) as Record<string, AnyNode>
    return floorToOpen(nodes, computeRoomVolume(held, { ...nodes, [held.id]: held })!).map(
      ({ levelId, cut }) => [levelId, area(cut)],
    )
  }
  expect(toOpen(hall, high)).toEqual([[level1.id, 8]])
  expect(toOpen(high, wide)).toEqual([[level1.id, 8]])
  expect(toOpen(high, { ...high, top: { value: 6.5 } })).toEqual([])
  // Floor without a room is opened too; where there is none, nothing is.
  expect(said(hall, high, deck)).toEqual([])
  expect(said(hall, high, bath)).toBeUndefined()
})

test('a ridge continuing an inside corner adds no wall and every face faces outward', () => {
  const { doc, room } = attic()
  const shape = computeRoomVolume(
    {
      ...room,
      polygon: [
        [-3, -3],
        [3, -3],
        [3, 0],
        [0, 0],
        [0, 3],
        [-3, 3],
      ],
    },
    doc.snapshot().nodes,
  )!
  // lower eave + upper half eave, three half gables plus the return along the ridge
  expect(shape.wallArea).toBeCloseTo(9 * 3 + 12 * 4.5 + 3 * 6)
  const edges = new Map<string, number>()
  for (const mesh of [shape.topTriangles, shape.floorTriangles, shape.wallQuads])
    for (let i = 0; i < mesh.length; i += 9) {
      const point = (j: number) => mesh.slice(i + j * 3, i + j * 3 + 3).join(',')
      for (let j = 0; j < 3; j++) {
        const a = point(j),
          b = point((j + 1) % 3)
        const edge = a < b ? `${a} ${b}` : `${b} ${a}`
        edges.set(edge, (edges.get(edge) ?? 0) + (a < b ? 1 : -1))
      }
    }
  expect([...edges.values()].every((v) => v === 0)).toBe(true)
})
test('deleting a sloped cap freezes its mean once and undo restores the binding', () => {
  const { doc, room, roof } = attic()
  doc.transact(local, (tx) => tx.deleteNode(roof.id))
  expect((doc.get(room.id) as ZoneNode).top).toEqual({ value: 4.5 })
  doc.history.undo()
  expect(doc.get(room.id)).toEqual(room)
})
test('the same live draft reuses the room shape, including an offset preview', () => {
  const { doc, room } = attic()
  const nodes = doc.snapshot().nodes
  const live = { ...room, top: { target: 'roof_a', feature: 'underside', offset: 0.2 } }
  expect(computeRoomVolume(live, nodes)).toBe(computeRoomVolume(live, nodes))
})

test('headless binding, detach and free edits emit only the authored choice', async () => {
  const { buildTopHeightEdit, buildUnbindTopPatch, buildBindTopPatch } = await import(
    '../intent/snap'
  )
  const { doc, room, level0 } = attic()
  const nodes = doc.snapshot().nodes
  const node = { ...room, top: undefined }
  expect(buildTopHeightEdit({ node, nodes, requestedHeight: 4 }).patch).toEqual({
    top: { value: 4 },
  })
  const datum = { target: level0.id, feature: 'top' }
  expect(buildBindTopPatch({ node, nodes, datum })).toEqual({ top: { ...datum, offset: 0 } })
  expect(buildUnbindTopPatch({ node: room, nodes, resolvedHeight: 6 })).toEqual({
    top: { value: 4.5 },
  })
})

test('undoing a roof creation freezes the top another author attached to it', () => {
  const { doc, room, roof, segment } = attic()
  doc.transact(local, (tx) => tx.deleteNode(roof.id))
  doc.transact(local, (tx) => tx.createNodes([{ node: roof }, { node: segment }]))
  doc.transact({ origin: 'host', history: 'ignore' }, (tx) =>
    tx.updateNode(room.id, { top: { ...room.top, offset: 0.2 } }),
  )
  doc.history.undo()
  expect(doc.get(roof.id)).toBeUndefined()
  expect((doc.get(room.id) as ZoneNode).top).toEqual({ value: 4.7 })
})

test('undo and redo keep a peer’s later choice, including a return to the old attachment', () => {
  for (const choice of ['free', 'attached', 'clear']) {
    const { doc, room } = attic()
    const peer = choice === 'free' ? { value: 7 } : choice === 'attached' ? room.top : undefined
    doc.transact(local, (tx) => tx.updateNode(room.id, { top: { value: 5 }, name: 'Local name' }))
    doc.transact({ origin: 'host', history: 'ignore' }, (tx) =>
      tx.updateNode(room.id, peer ? { top: peer } : {}, peer ? [] : ['top']),
    )
    for (let i = 0; i < 2; i++) {
      doc.history.undo()
      expect((doc.get(room.id) as ZoneNode).top).toEqual(peer)
      expect(doc.get(room.id)?.name).toBe(room.name)
      doc.history.redo()
      expect((doc.get(room.id) as ZoneNode).top).toEqual(peer)
      expect(doc.get(room.id)?.name).toBe('Local name')
    }
  }
})

test('a carried room whose roof vanished during undo keeps the last displayed mean', async () => {
  const { beginSceneHistoryDraft, withDraftsRestored } = await import('../store/history-drafts')
  const { doc, room, roof } = attic()
  const before = doc.snapshot().nodes
  const end = beginSceneHistoryDraft(room.id, null, before)
  try {
    doc.history.undo()
    expect(doc.get(roof.id)).toBeUndefined()
    const restored = withDraftsRestored(before, doc.snapshot().nodes)
    expect((restored![room.id] as ZoneNode).top).toEqual({ value: 4.5 })
  } finally {
    end()
  }
})

test('undo after a peer removed the previous roof restores its former mean instead of a dangling reference', () => {
  const { doc, room, roof } = attic()
  doc.transact(local, (tx) => tx.updateNode(room.id, { top: { value: 7 } }))
  doc.transact({ origin: 'host', history: 'ignore' }, (tx) => tx.deleteNode(roof.id))
  doc.history.undo()
  expect((doc.get(room.id) as ZoneNode).top).toEqual({ value: 4.5 })
  doc.history.redo()
  expect((doc.get(room.id) as ZoneNode).top).toEqual({ value: 7 })
})

test('a mezzanine follows the host roof over its own footprint', () => {
  const { doc, room } = attic()
  const mezz = ZoneNode.parse({
    ...room,
    id: 'zone_deck',
    hostZoneId: room.id,
    top: undefined,
    floor: { elevation: 2 },
    polygon: [
      [-2, -1],
      [2, -1],
      [2, 1],
      [-2, 1],
    ],
  })
  const shape = computeRoomVolume(mezz, doc.snapshot().nodes)!
  expect(shape.meanClearHeight).toBeCloseTo(3.5)
  expect(shape.maxTopY).toBeCloseTo(6)
  expect(shape.minTopY).toBeCloseTo(5)
})

test('perimeter and schedule area exclude nonpositive clearance and include the new boundary', () => {
  const { doc, room } = attic()
  doc.transact(local, (tx) => tx.updateNode(room.id, { floor: { elevation: 4 } }))
  const report = deriveZoneQuantityReport(doc.get(room.id) as ZoneNode, doc.snapshot().nodes)
  expect(report.footprintArea).toBeCloseTo(24)
  expect(report.perimeter).toBeCloseTo(20)
})

test('unrelated pointer drafts build one unbound shape until its ceiling changes', async () => {
  const { editRecord } = await import('../runtime/record-edits')
  const { doc, room, level0, roof } = attic()
  const ceiling = CeilingNode.parse({
    id: 'ceiling_plain',
    zoneId: room.id,
    parentId: level0.id,
    height: 2.5,
    polygon: room.polygon,
  })
  doc.transact(local, (tx) => {
    tx.updateNode(room.id, {}, ['top'])
    tx.createNode(ceiling)
  })
  const nodes = doc.retainedView().nodes
  const unbound = nodes[room.id] as ZoneNode
  const start = roomVolumeDiagnostics.computations
  const shapes = new Set()
  for (let i = 0; i < 24; i++) {
    const draft = editRecord(nodes)
    draft[roof.id] = { ...roof, position: [0, i, 0] }
    shapes.add(computeRoomVolume(unbound, draft))
  }
  expect(roomVolumeDiagnostics.computations - start).toBe(1)
  expect(shapes.size).toBe(1)
  const draft = editRecord(nodes)
  draft[ceiling.id] = { ...ceiling, height: 2.2 }
  const resized = computeRoomVolume(unbound, draft)!
  expect(shapes.has(resized)).toBeFalse()
  expect(resized.meanTopY).toBe(2.2)
})

test('undo restores a free choice when creating the roof and attaching it were one edit', () => {
  const { doc, room, roof, segment } = attic()
  doc.transact(local, (tx) => tx.deleteNode(roof.id))
  doc.transact(local, (tx) => tx.updateNode(room.id, { top: { value: 2.5 } }))
  const before = doc.get(room.id)
  doc.transact(local, (tx) => {
    tx.createNodes([{ node: roof }, { node: segment }])
    tx.updateNode(room.id, { top: room.top })
  })
  doc.history.undo()
  expect(doc.get(room.id)).toEqual(before)
  doc.history.redo()
  expect(doc.get(room.id)).toEqual(room)
})

test('copy into another storey or building keeps the shown top when the target no longer fits', async () => {
  const { cloneNodesInto } = await import('../registry/subtree')
  const { doc, room, level0, level1 } = attic()
  const building = BuildingNode.parse({ id: 'building_2' })
  const other = LevelNode.parse({ id: 'level_2', parentId: building.id, height: 4 })
  doc.transact(local, (tx) => tx.createNodes([{ node: building }, { node: other }]))
  for (const [source, parent] of [
    [room, other],
    [{ ...room, top: { target: level0.id, feature: 'top', offset: -0.2 } }, level1],
  ] as const) {
    doc.transact(local, (tx) => tx.updateNode(room.id, { top: source.top }))
    const original = doc.snapshot().nodes
    const mean = computeRoomVolume(source, original)!.meanTopY
    const [copy] = cloneNodesInto(
      [source],
      { rootId: source.id, parentId: parent.id },
      (id) => original[id],
    ).nodes
    expect(copy).toMatchObject({ top: { value: mean } })
    doc.transact(local, (tx) => tx.createNode(copy!))
    expect(computeRoomVolume(copy as ZoneNode, doc.snapshot().nodes)?.meanTopY).toBe(mean)
    doc.history.undo()
    expect(doc.snapshot().nodes).toEqual(original)
  }
})

test('undoing detachment after a peer moved the roof out of reach keeps the displayed height', () => {
  const { doc, room, roof } = attic()
  doc.transact(local, (tx) => tx.updateNode(room.id, { top: { value: 7 } }))
  doc.transact({ origin: 'host', history: 'ignore' }, (tx) =>
    tx.updateNode(roof.id, { position: [0, 3, 40] }),
  )
  doc.history.undo()
  expect(doc.get(room.id)).toMatchObject({ top: { value: 4.5 } })
  doc.history.redo()
  expect(doc.get(room.id)).toMatchObject({ top: { value: 7 } })
})

test('same-level copy checks the landing outline before retaining the roof', async () => {
  const { cloneNodesInto } = await import('../registry/subtree')
  const { doc, room } = attic()
  const nodes = doc.snapshot().nodes
  const landed = { ...room, polygon: room.polygon.map(([x, z]): [number, number] => [x + 10, z]) }
  const copy = cloneNodesInto(
    [landed],
    { rootId: room.id, parentId: room.parentId },
    (id) => nodes[id],
  ).nodes[0] as ZoneNode
  doc.transact(local, (tx) => tx.createNode(copy))
  expect(copy.polygon[0]).toEqual([7, -3])
  expect(copy.top).toEqual({ value: computeRoomVolume(room, nodes)!.meanTopY })
})
test('two roof offers survive changing free previews on the same outline', async () => {
  const { collectVerticalDatums } = await import('../intent/snap')
  const { doc, room, roof, segment } = attic()
  const other = RoofNode.parse({ ...roof, id: 'roof_b', position: [0, 4, 0], children: [] })
  doc.transact(local, (tx) =>
    tx.createNodes([
      { node: other },
      {
        node: RoofSegmentNode.parse({
          ...segment,
          partOf: undefined,
          id: 'rseg_b',
          parentId: other.id,
        }),
      },
    ]),
  )
  const nodes = doc.retainedView().nodes
  const offers = () =>
    collectVerticalDatums(nodes, room.id, { forField: 'top' }).map((d) => d.localElevation)
  expect(offers()).toEqual([3, 6, 7])
  const start = roomVolumeDiagnostics.computations
  for (let i = 0; i < 100; i++) {
    offers()
    offers()
    computeRoomVolume({ ...room, top: { value: 2 + i / 100 } }, nodes)
  }
  expect(roomVolumeDiagnostics.computations - start).toBe(100)
})

test('a distant change in storey height does not rebuild the lobby section', async () => {
  const { doc, level0, level1, room, building } = attic()
  const high = LevelNode.parse({ id: 'level_2', parentId: building.id, level: 2, height: 3 })
  doc.transact(local, (tx) => {
    tx.createNode(high)
    tx.updateNode(room.id, { top: { value: 5 } })
  })
  const shape = () => computeRoomVolume(doc.get(room.id) as ZoneNode, doc.retainedView().nodes)!
  const first = shape().section(level1.id)
  expect(first.length).toBeGreaterThan(0)
  doc.transact(local, (tx) => tx.updateNode(high.id, { height: 4 }))
  expect(shape().section(level1.id) === first).toBeTrue()
  doc.transact(local, (tx) => tx.updateNode(level0.id, { height: 6 }))
  expect(shape().section(level1.id)).toEqual([])
})
