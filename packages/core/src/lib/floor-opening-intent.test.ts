import { expect, test } from 'bun:test'
import { duplicateZone } from '../commands/structure/duplicate-zone'
import { cutFloorOpening, removeFloorOpening } from '../commands/structure/floor-opening'
import { applyToScratch, structureChangeBatch } from '../commands/structure/shared'
import {
  type AnyNode,
  BuildingNode,
  CeilingNode,
  LevelNode,
  SeparatorNode,
  SlabNode,
  StairNode,
  WallNode,
  ZoneNode,
} from '../schema'
import { cloneLevelSubtree } from '../utils/clone-scene-graph'
import { migrateFloorOpeningNodes } from '../utils/floor-opening-migration'
import { reconcileStructureOnLoad } from '../utils/reconcile-structure-on-load'
import { area, intersection, union } from './polygon-boolean'
import { reconcileSceneStructure, splitPolygonToSimpleRings } from './structure-reconcile'

const outline: [number, number][] = [
  [0, 0],
  [6, 0],
  [6, 5],
  [0, 5],
]
const aperture: [number, number][] = [
  [2, 2],
  [3, 2],
  [3, 3],
  [2, 3],
]
const mintId = (() => {
  let n = 0
  return (kind: string) => `${kind}_test_${n++}`
})()

function house() {
  const building = BuildingNode.parse({ id: 'building_openings' })
  const levels = [0, 1].map((number) => {
    const id = `level_openings_${number}`
    const walls = outline.map((start, index) =>
      WallNode.parse({
        id: `wall_openings_${number}_${index}`,
        parentId: id,
        start,
        end: outline[(index + 1) % 4],
      }),
    )
    const level = LevelNode.parse({
      id,
      parentId: building.id,
      level: number,
      children: walls.map((wall) => wall.id),
    })
    return [level, ...walls]
  })
  const nodes = Object.fromEntries([building, ...levels.flat()].map((node) => [node.id, node]))
  return reconcileSceneStructure({ nodes, mintId }).nodes
}

function surface(nodes: Record<string, AnyNode>, levelId: string, kind: 'slab' | 'ceiling') {
  return Object.values(nodes).find((node) => node.type === kind && node.parentId === levelId) as
    | Extract<AnyNode, { type: typeof kind }>
    | undefined
}

test('a floor-only opening cuts the overlapping authored slab and generated plate and heals both', () => {
  const before = house()
  const levelId = 'level_openings_1'
  const plate = surface(before, levelId, 'slab')!
  const manualHole: [number, number][] = [
    [1, 1],
    [1.5, 1],
    [1.5, 1.5],
    [1, 1.5],
  ]
  const platform = SlabNode.parse({
    parentId: levelId,
    elevation: 0.05,
    thickness: 0.019,
    polygon: [
      [0, 0],
      [2.5, 0],
      [2.5, 5],
      [0, 5],
    ],
    holes: [manualHole],
    holeMetadata: [{ source: 'manual' }],
  })
  const nodes = { ...before, [platform.id]: platform }
  const plan = cutFloorOpening(nodes, { levelId, polygon: aperture, cutsAdjacent: false, mintId })
  const openingId = plan.openingIds[0]!
  const cut = reconcileSceneStructure({
    nodes: applyToScratch(nodes, structureChangeBatch(plan.changes)),
    mintId,
  }).nodes
  const slab = cut[platform.id] as SlabNode
  expect(slab.holes[0]).toEqual(manualHole)
  expect(slab.holeMetadata).toEqual([{ source: 'manual' }, { source: 'floor-opening', openingId }])
  expect(area(union([slab.holes[1]!]))).toBeCloseTo(0.5)
  expect((cut[plate.id] as SlabNode).holeMetadata).toContainEqual({
    source: 'floor-opening',
    openingId,
  })
  expect(reconcileSceneStructure({ nodes: cut, mintId }).patches).toEqual([])
  const opening = cut[openingId]
  if (opening?.type !== 'floor-opening') throw Error('Expected the authored floor opening')
  const moved = reconcileSceneStructure({
    nodes: { ...cut, [openingId]: { ...opening, polygon: manualHole } },
    mintId,
  }).nodes
  expect(moved[platform.id]).toEqual(platform)
  const removal = removeFloorOpening(cut, openingId)
  const healed = reconcileSceneStructure({
    nodes: applyToScratch(cut, structureChangeBatch(removal.changes)),
    mintId,
  }).nodes
  expect(healed[platform.id]).toEqual(platform)
  expect((healed[plate.id] as SlabNode).holeMetadata).not.toContainEqual({
    source: 'floor-opening',
    openingId,
  })
})

test('one floor opening cuts the upper plate and the lower ceiling, then restores both', () => {
  const before = house()
  const plan = cutFloorOpening(before, { levelId: 'level_openings_1', polygon: aperture, mintId })
  const next = reconcileSceneStructure({
    nodes: applyToScratch(before, structureChangeBatch(plan.changes)),
    mintId,
  }).nodes
  const upper = surface(next, 'level_openings_1', 'slab')!
  const lower = surface(next, 'level_openings_0', 'ceiling')!
  const ownCeiling = surface(next, 'level_openings_1', 'ceiling')!
  expect(upper.holeMetadata.some((entry) => entry.openingId === plan.openingIds[0])).toBe(true)
  expect(lower.holeMetadata.some((entry) => entry.openingId === plan.openingIds[0])).toBe(true)
  expect(ownCeiling.holeMetadata.some((entry) => entry.openingId === plan.openingIds[0])).toBe(
    false,
  )
  expect(reconcileSceneStructure({ nodes: next, mintId }).patches).toEqual([])
  const removed = removeFloorOpening(next, plan.openingIds[0]!)
  const restored = reconcileSceneStructure({
    nodes: applyToScratch(next, structureChangeBatch(removed.changes)),
    mintId,
  }).nodes
  expect(
    surface(restored, 'level_openings_1', 'slab')?.holeMetadata.some(
      (entry) => entry.source === 'floor-opening',
    ),
  ).toBe(false)
  expect(
    surface(restored, 'level_openings_0', 'ceiling')?.holeMetadata.some(
      (entry) => entry.source === 'floor-opening',
    ),
  ).toBe(false)
  expect(reconcileSceneStructure({ nodes: restored, mintId }).patches).toEqual([])
})

test('ceiling-only top storey leaves the floor unchanged', () => {
  const before = house()
  const plan = cutFloorOpening(before, {
    levelId: 'level_openings_1',
    polygon: aperture,
    drawnOn: 'ceiling',
    mintId,
  })
  const next = reconcileSceneStructure({
    nodes: applyToScratch(before, structureChangeBatch(plan.changes)),
    mintId,
  }).nodes
  expect(plan.openingIds).toHaveLength(1)
  expect(
    surface(next, 'level_openings_1', 'ceiling')?.holeMetadata.some(
      (entry) => entry.source === 'floor-opening',
    ),
  ).toBe(true)
  expect(
    surface(next, 'level_openings_1', 'slab')?.holeMetadata.some(
      (entry) => entry.source === 'floor-opening',
    ),
  ).toBe(false)
})

test('ceiling-drawn opening cuts that ceiling and the floor above', () => {
  const before = house()
  const plan = cutFloorOpening(before, {
    levelId: 'level_openings_0',
    polygon: aperture,
    drawnOn: 'ceiling',
    mintId,
  })
  const next = reconcileSceneStructure({
    nodes: applyToScratch(before, structureChangeBatch(plan.changes)),
    mintId,
  }).nodes
  const id = plan.openingIds[0]
  expect(
    surface(next, 'level_openings_0', 'ceiling')?.holeMetadata.some(
      (entry) => entry.openingId === id,
    ),
  ).toBe(true)
  expect(
    surface(next, 'level_openings_1', 'slab')?.holeMetadata.some((entry) => entry.openingId === id),
  ).toBe(true)
  expect(
    surface(next, 'level_openings_0', 'slab')?.holeMetadata.some((entry) => entry.openingId === id),
  ).toBe(false)
})

test('manual ceiling below is left whole and reported as a hint', () => {
  const before = house()
  const ceiling = surface(before, 'level_openings_0', 'ceiling')!
  const manual = { ...ceiling, boundary: undefined, autoFromWalls: false }
  const nodes = { ...before, [ceiling.id]: manual } as Record<string, AnyNode>
  const plan = cutFloorOpening(nodes, { levelId: 'level_openings_1', polygon: aperture, mintId })
  expect(plan.hints).toEqual([
    expect.objectContaining({ code: 'manual-ceiling', surfaceIds: [ceiling.id] }),
  ])
  const next = reconcileSceneStructure({
    nodes: applyToScratch(nodes, structureChangeBatch(plan.changes)),
    mintId,
  }).nodes
  expect((next[ceiling.id] as Extract<AnyNode, { type: 'ceiling' }>).holes).toEqual(ceiling.holes)
  expect(
    surface(next, 'level_openings_1', 'slab')?.holeMetadata.some(
      (entry) => entry.source === 'floor-opening',
    ),
  ).toBe(true)
})

test('mezzanine hatch cuts only its hosted plate', () => {
  const before = house()
  const host = Object.values(before).find(
    (node) => node.type === 'zone' && node.parentId === 'level_openings_0',
  )!
  if (host.type !== 'zone') throw Error('missing host')
  const mezz = ZoneNode.parse({
    id: 'zone_openings_mezzanine',
    parentId: host.parentId,
    hostZoneId: host.id,
    name: 'Mezzanine',
    spaceRole: 'room',
    polygon: [
      [1, 1],
      [4, 1],
      [4, 4],
      [1, 4],
    ],
    floor: { support: 'open', elevation: 1.4, thickness: 0.2 },
  })
  const level = before[host.parentId!] as Extract<AnyNode, { type: 'level' }>
  const withMezz = reconcileSceneStructure({
    nodes: {
      ...before,
      [mezz.id]: mezz,
      [level.id]: { ...level, children: [...level.children, mezz.id] },
    },
    mintId,
  }).nodes
  const unhosted = cutFloorOpening(withMezz, {
    levelId: level.id,
    polygon: aperture,
    mintId,
  })
  const throughBase = reconcileSceneStructure({
    nodes: applyToScratch(withMezz, structureChangeBatch(unhosted.changes)),
    mintId,
  }).nodes
  expect(
    Object.values(throughBase)
      .filter((node) => node.type === 'slab' && node.support === 'open')
      .some((node) =>
        node.holeMetadata.some((entry) => entry.openingId === unhosted.openingIds[0]),
      ),
  ).toBe(false)
  const plan = cutFloorOpening(withMezz, { zoneId: mezz.id, polygon: aperture, mintId })
  const next = reconcileSceneStructure({
    nodes: applyToScratch(withMezz, structureChangeBatch(plan.changes)),
    mintId,
  }).nodes
  expect(
    (next[plan.openingIds[0]!] as Extract<AnyNode, { type: 'floor-opening' }>).hostZoneId,
  ).toBe(mezz.id)
  expect(
    Object.values(next)
      .filter((node) => node.type === 'slab' && node.support === 'open')
      .some((node) => node.holeMetadata.some((entry) => entry.openingId === plan.openingIds[0])),
  ).toBe(true)
  expect(
    Object.values(next)
      .filter((node) => node.type === 'slab' && node.plateRole === 'base')
      .some((node) => node.holeMetadata.some((entry) => entry.openingId === plan.openingIds[0])),
  ).toBe(false)
  expect(
    surface(next, 'level_openings_0', 'ceiling')?.holeMetadata.some(
      (entry) => entry.openingId === plan.openingIds[0],
    ),
  ).toBe(false)
  const cloned = cloneLevelSubtree(next as Record<never, AnyNode>, level.id)
  const copy = cloned.clonedNodes.find((node) => node.type === 'floor-opening')
  expect(copy).toMatchObject({ hostZoneId: cloned.idMap.get(mezz.id) })
  expect(
    cloned.clonedNodes
      .filter((node) => node.type === 'slab')
      .some((node) => node.holeMetadata.some((entry) => entry.openingId === copy?.id)),
  ).toBe(true)
})

test('room divide preserves an opening identity and its cut', () => {
  const before = house()
  const plan = cutFloorOpening(before, { levelId: 'level_openings_1', polygon: aperture, mintId })
  const opened = reconcileSceneStructure({
    nodes: applyToScratch(before, structureChangeBatch(plan.changes)),
    mintId,
  }).nodes
  const separator = SeparatorNode.parse({
    id: 'separator_openings_divide',
    parentId: 'level_openings_1',
    start: [4, 0],
    end: [4, 5],
  })
  const level = opened['level_openings_1'] as Extract<AnyNode, { type: 'level' }>
  const divided = reconcileSceneStructure({
    nodes: {
      ...opened,
      [separator.id]: separator,
      [level.id]: { ...level, children: [...level.children, separator.id] },
    },
    mintId,
  }).nodes
  expect(divided[plan.openingIds[0]!] as AnyNode).toEqual(opened[plan.openingIds[0]!])
  expect(
    Object.values(divided)
      .filter((node) => node.type === 'slab' && node.parentId === level.id)
      .some((node) => node.holeMetadata.some((entry) => entry.openingId === plan.openingIds[0])),
  ).toBe(true)
})

test('legacy manual plate holes adopt deterministic nodes and load idempotently', () => {
  const before = house()
  const plate = surface(before, 'level_openings_1', 'slab') as SlabNode
  const source = {
    ...before,
    [plate.id]: {
      ...plate,
      holes: [...plate.holes, aperture],
      holeMetadata: [...plate.holeMetadata, { source: 'manual' as const }],
    },
  }
  const lowerCeiling = surface(source, 'level_openings_0', 'ceiling')!
  const first = migrateFloorOpeningNodes(source)
  expect(first.created).toBe(1)
  expect(migrateFloorOpeningNodes(first.nodes).changed).toBe(false)
  const loaded = reconcileStructureOnLoad(source).nodes
  const adopted = Object.values(loaded).filter((node) => node.type === 'floor-opening')
  expect(adopted).toHaveLength(1)
  expect(adopted[0]).toMatchObject({
    cutsAdjacent: false,
    legacyPlateCuts: { [plate.id]: [aperture] },
  })
  expect(surface(loaded, 'level_openings_0', 'ceiling')).toEqual(lowerCeiling)
  expect(area(union(surface(loaded, 'level_openings_1', 'slab')!.holes))).toBeCloseTo(1)
  const removed = removeFloorOpening(loaded, adopted[0]!.id)
  const restored = reconcileSceneStructure({
    nodes: applyToScratch(loaded, structureChangeBatch(removed.changes)),
    mintId,
  }).nodes
  expect(area(union(surface(restored, 'level_openings_1', 'slab')!.holes))).toBe(0)
  expect(reconcileStructureOnLoad(loaded).nodes).toEqual(loaded)
  expect(reconcileSceneStructure({ nodes: loaded, mintId }).patches).toEqual([])
  expect(area([{ outer: aperture, holes: [] }])).toBe(1)
})

test('legacy cuts retain their original plate layer and ignore tiny fragments', () => {
  const before = house()
  const base = surface(before, 'level_openings_1', 'slab') as SlabNode
  const platform = SlabNode.parse({
    ...base,
    id: 'slab_legacy_platform_only',
    plateRole: 'platform',
    elevation: 0.45,
    holes: [
      aperture,
      [
        [0, 0],
        [0.001, 0],
        [0, 0.001],
      ],
    ],
    holeMetadata: [{ source: 'manual' }, { source: 'manual' }],
  })
  const migrated = migrateFloorOpeningNodes({ ...before, [platform.id]: platform })
  const adopted = Object.values(migrated.nodes).filter(
    (node): node is Extract<AnyNode, { type: 'floor-opening' }> =>
      (node as AnyNode).type === 'floor-opening',
  )
  expect(adopted).toHaveLength(1)
  expect(adopted[0]!.legacyPlateCuts).toEqual({ [platform.id]: [aperture] })
  expect(adopted[0]!.legacyPlateCuts?.[base.id]).toBeUndefined()
})

test('legacy floor and matching lower ceiling hole adopt one linked void', () => {
  const before = house()
  const plate = surface(before, 'level_openings_1', 'slab') as SlabNode
  const ceiling = surface(before, 'level_openings_0', 'ceiling')!
  const source = {
    ...before,
    [plate.id]: {
      ...plate,
      holes: [...plate.holes, aperture],
      holeMetadata: [...plate.holeMetadata, { source: 'manual' as const }],
    },
    [ceiling.id]: {
      ...ceiling,
      holes: [...ceiling.holes, aperture],
      holeMetadata: [...ceiling.holeMetadata, { source: 'manual' as const }],
    },
  }
  const loaded = reconcileStructureOnLoad(source).nodes
  const opening = Object.values(loaded).find((node) => node.type === 'floor-opening')!
  expect(opening.type).toBe('floor-opening')
  if (opening.type !== 'floor-opening') return
  expect(opening.cutsAdjacent).toBe(true)
  const lower = surface(loaded, 'level_openings_0', 'ceiling')!
  expect(lower.holes).toHaveLength(1)
  expect(lower.holeMetadata).toContainEqual(
    expect.objectContaining({ source: 'floor-opening', openingId: opening.id }),
  )
  expect(reconcileSceneStructure({ nodes: loaded, mintId }).patches).toEqual([])
})

test('a strip produces separate valid ceiling components and an edge notch keeps its opening link', () => {
  const before = house()
  const strip = cutFloorOpening(before, {
    levelId: 'level_openings_1',
    polygon: [
      [2.5, -1],
      [3.5, -1],
      [3.5, 6],
      [2.5, 6],
    ],
    mintId,
  })
  const split = reconcileSceneStructure({
    nodes: applyToScratch(before, structureChangeBatch(strip.changes)),
    mintId,
  }).nodes
  const ceilings = Object.values(split).filter(
    (node) => node.type === 'ceiling' && node.parentId === 'level_openings_0',
  )
  expect(ceilings).toHaveLength(2)
  expect(ceilings.every((ceiling) => ceiling.holes.length === 0)).toBe(true)
  expect(ceilings.every((ceiling) => ceiling.openingIds?.includes(strip.openingIds[0]!))).toBe(true)
  expect(reconcileSceneStructure({ nodes: split, mintId }).patches).toEqual([])

  const notch = cutFloorOpening(before, {
    levelId: 'level_openings_1',
    polygon: [
      [0, 2],
      [1.5, 2],
      [1.5, 3],
      [0, 3],
    ],
    mintId,
  })
  const notched = reconcileSceneStructure({
    nodes: applyToScratch(before, structureChangeBatch(notch.changes)),
    mintId,
  }).nodes
  expect(surface(notched, 'level_openings_0', 'ceiling')?.openingIds).toContain(notch.openingIds[0])
})

test('deleting a stair retires its owned opening and restores the surfaces', () => {
  const before = house()
  const stair = StairNode.parse({
    id: 'stair_owned_opening',
    parentId: 'level_openings_0',
    fromLevelId: 'level_openings_0',
    toLevelId: 'level_openings_1',
  })
  const first = { ...before, [stair.id]: stair }
  const plan = cutFloorOpening(first, {
    levelId: 'level_openings_1',
    polygon: aperture,
    source: 'stair',
    ownerId: stair.id,
    mintId,
  })
  const withStair = reconcileSceneStructure({
    nodes: applyToScratch(first, structureChangeBatch(plan.changes)),
    mintId,
  }).nodes
  expect(withStair[plan.openingIds[0]!]?.type).toBe('floor-opening')
  const openingId = plan.openingIds[0]!
  const opening = withStair[openingId]
  if (opening?.type !== 'floor-opening') throw Error('Expected a stair opening')
  const manual = CeilingNode.parse({
    parentId: stair.parentId,
    polygon: outline,
    holes: [aperture],
    holeMetadata: [{ source: 'floor-opening', openingId }],
  })
  const withoutStair = { ...withStair, [manual.id]: manual }
  delete withoutStair[stair.id]
  const restored = reconcileSceneStructure({ nodes: withoutStair, mintId }).nodes
  const legacy = reconcileSceneStructure({
    nodes: {
      ...withoutStair,
      [openingId]: { ...opening, legacyCeilingCuts: { [manual.id]: [aperture] } },
    },
    mintId,
  }).nodes
  expect((restored[manual.id] as CeilingNode).holes).toEqual([])
  expect((legacy[manual.id] as CeilingNode).holes).toEqual([])
  expect(restored[plan.openingIds[0]!]).toBeUndefined()
  expect(surface(restored, 'level_openings_1', 'slab')?.holeMetadata).not.toContainEqual(
    expect.objectContaining({ openingId: plan.openingIds[0] }),
  )
  expect(reconcileSceneStructure({ nodes: restored, mintId }).patches).toEqual([])
})

test('duplicating a room clears an uncopied pool owner reference', () => {
  const before = house()
  const plan = cutFloorOpening(before, {
    levelId: 'level_openings_1',
    polygon: aperture,
    source: 'plugin:pool',
    ownerId: 'pool_original',
    mintId,
  })
  const opened = reconcileSceneStructure({
    nodes: applyToScratch(before, structureChangeBatch(plan.changes)),
    mintId,
  }).nodes
  const zone = Object.values(opened).find(
    (node) => node.type === 'zone' && node.parentId === 'level_openings_1',
  )!
  const copied = duplicateZone(opened, { zoneId: zone.id, translate: [10, 0], mintId })
  const cloned = copied.changes.find(
    (change) => change.op === 'create' && change.node.type === 'floor-opening',
  )
  expect(cloned?.op).toBe('create')
  if (cloned?.op === 'create' && cloned.node.type === 'floor-opening') {
    expect(cloned.node.source).toBe('manual')
    expect(cloned.node.ownerId).toBeUndefined()
  }
})

test('legacy pool ownership migrates onto its opening node', () => {
  const before = house()
  const plate = surface(before, 'level_openings_0', 'slab') as SlabNode
  const source = {
    ...before,
    [plate.id]: {
      ...plate,
      holes: [...plate.holes, aperture],
      holeMetadata: [...plate.holeMetadata, { source: 'manual' as const }],
      metadata: {
        ...plate.metadata,
        poolManagedOpenings: [
          { poolId: 'pool_legacy', polygon: aperture, holeIndex: plate.holes.length },
        ],
      },
    },
  }
  const migrated = migrateFloorOpeningNodes(source)
  const opening = Object.values(migrated.nodes).find(
    (node) => (node as AnyNode).type === 'floor-opening',
  ) as Extract<AnyNode, { type: 'floor-opening' }>
  expect(opening).toMatchObject({ source: 'plugin:pool', ownerId: 'pool_legacy' })
  expect(migrateFloorOpeningNodes(migrated.nodes).changed).toBe(false)
})

test('a floor opening enclosing a manual hole emits disjoint derived rings without subtracting the manual hole twice', () => {
  const before = house()
  const bigPoly: [number, number][] = [
    [0, 0],
    [10, 0],
    [10, 10],
    [0, 10],
  ]
  const manualHole: [number, number][] = [
    [4, 4],
    [6, 4],
    [6, 6],
    [4, 6],
  ]
  const enclosingOpening: [number, number][] = [
    [2, 2],
    [8, 2],
    [8, 8],
    [2, 8],
  ]
  const level = before.level_openings_0 as Extract<AnyNode, { type: 'level' }>
  const manualSlab = SlabNode.parse({
    id: 'slab_manual_enclosing',
    parentId: level.id,
    elevation: 0.05,
    thickness: 0.05,
    polygon: bigPoly,
    holes: [manualHole],
    holeMetadata: [{ source: 'manual' }],
  })
  const seeded = {
    ...before,
    [manualSlab.id]: manualSlab,
    [level.id]: { ...level, children: [...level.children, manualSlab.id] },
  }
  const plan = cutFloorOpening(seeded, {
    levelId: level.id,
    polygon: enclosingOpening,
    mintId,
  })
  const opened = reconcileSceneStructure({
    nodes: applyToScratch(seeded, structureChangeBatch(plan.changes)),
    mintId,
  }).nodes
  const updated = opened[manualSlab.id] as SlabNode
  // Manual hole stays intact, and derived rings tile only the surrounding annulus (32 m^2),
  // so summing hole areas (as slabQuickMeasurement does) yields 100 - 36 = 64 m^2, never 60 m^2.
  expect(updated.holes[0]).toEqual(manualHole)
  expect(updated.holeMetadata[0]).toEqual({ source: 'manual' })
  const ringArea = (ring: [number, number][]) => area([{ outer: ring, holes: [] }])
  const holeAreaSum = updated.holes.reduce((sum, hole) => sum + ringArea(hole), 0)
  expect(ringArea(updated.polygon) - holeAreaSum).toBeCloseTo(64, 6)
  expect(area(union(updated.holes))).toBeCloseTo(36, 6)
  // Every pair of holes is disjoint (zero overlap area).
  for (let i = 0; i < updated.holes.length; i++) {
    for (let j = i + 1; j < updated.holes.length; j++) {
      expect(area(intersection(updated.holes[i]!, updated.holes[j]!))).toBeCloseTo(0, 6)
    }
  }
  // Idempotent on re-reconciliation.
  expect(reconcileSceneStructure({ nodes: opened, mintId }).patches).toEqual([])
  // Removing the floor opening removes all derived pieces while preserving the manual hole (96 m^2).
  const removed = removeFloorOpening(opened, plan.openingIds[0]!)
  const healed = reconcileSceneStructure({
    nodes: applyToScratch(opened, structureChangeBatch(removed.changes)),
    mintId,
  }).nodes
  const healedSlab = healed[manualSlab.id] as SlabNode
  expect(healedSlab.holes).toEqual([manualHole])
  expect(
    ringArea(healedSlab.polygon) - healedSlab.holes.reduce((sum, h) => sum + ringArea(h), 0),
  ).toBeCloseTo(96, 6)
})

test('a floor opening enclosing 18 manual holes splits deeply without losing holes or double-subtracting', () => {
  const before = house()
  const bigPoly: [number, number][] = [
    [0, 0],
    [10, 0],
    [10, 10],
    [0, 10],
  ]
  const manualHoles: [number, number][][] = []
  for (let row = 0; row < 3; row++) {
    for (let col = 0; col < 6; col++) {
      const x0 = 2.2 + col * 0.9
      const z0 = 2.5 + row * 1.8
      manualHoles.push([
        [x0, z0],
        [x0 + 0.5, z0],
        [x0 + 0.5, z0 + 0.8],
        [x0, z0 + 0.8],
      ])
    }
  }
  const enclosingOpening: [number, number][] = [
    [2, 2],
    [8, 2],
    [8, 8],
    [2, 8],
  ]
  const level = before.level_openings_0 as Extract<AnyNode, { type: 'level' }>
  const manualSlab = SlabNode.parse({
    id: 'slab_manual_18_holes',
    parentId: level.id,
    elevation: 0.05,
    thickness: 0.05,
    polygon: bigPoly,
    holes: manualHoles,
    holeMetadata: manualHoles.map(() => ({ source: 'manual' as const })),
  })
  const seeded = {
    ...before,
    [manualSlab.id]: manualSlab,
    [level.id]: { ...level, children: [...level.children, manualSlab.id] },
  }
  const plan = cutFloorOpening(seeded, {
    levelId: level.id,
    polygon: enclosingOpening,
    mintId,
  })
  const opened = reconcileSceneStructure({
    nodes: applyToScratch(seeded, structureChangeBatch(plan.changes)),
    mintId,
  }).nodes
  const updated = opened[manualSlab.id] as SlabNode
  expect(updated.holes.slice(0, 18)).toEqual(manualHoles)
  const ringArea = (ring: [number, number][]) => area([{ outer: ring, holes: [] }])
  const holeAreaSum = updated.holes.reduce((sum, hole) => sum + ringArea(hole), 0)
  // 10x10 slab (100 m^2) minus 6x6 opening (36 m^2) = 64 m^2 with zero double subtraction.
  expect(ringArea(updated.polygon) - holeAreaSum).toBeCloseTo(64, 6)
  expect(area(union(updated.holes))).toBeCloseTo(36, 6)
  for (let i = 0; i < updated.holes.length; i++) {
    for (let j = i + 1; j < updated.holes.length; j++) {
      expect(area(intersection(updated.holes[i]!, updated.holes[j]!))).toBeCloseTo(0, 6)
    }
  }
  expect(reconcileSceneStructure({ nodes: opened, mintId }).patches).toEqual([])
})

test('splitPolygonToSimpleRings preserves exact cut area via triangulation when recursion is capped', () => {
  const outer: [number, number][] = [
    [2, 2],
    [8, 2],
    [8, 8],
    [2, 8],
  ]
  const cHole: [number, number][] = [
    [3, 3],
    [7, 3],
    [7, 4],
    [4, 4],
    [4, 6],
    [7, 6],
    [7, 7],
    [3, 7],
  ]
  const squareHole: [number, number][] = [
    [5, 4.5],
    [6, 4.5],
    [6, 5.5],
    [5, 5.5],
  ]
  const poly = { outer, holes: [cHole, squareHole] }
  const expectedCutArea = area([poly])
  for (const maxDepth of [0, 1]) {
    const rings = splitPolygonToSimpleRings(poly, 0, maxDepth)
    expect(rings.length).toBeGreaterThan(0)
    const ringAreaSum = rings.reduce((sum, ring) => sum + area([{ outer: ring, holes: [] }]), 0)
    expect(ringAreaSum).toBeCloseTo(expectedCutArea, 6)
    expect(area(union(rings))).toBeCloseTo(expectedCutArea, 6)
    expect(area(union([...rings, ...poly.holes]))).toBeCloseTo(area([{ outer, holes: [] }]), 6)
    for (const hole of poly.holes) {
      for (const ring of rings) {
        expect(area(intersection(ring, hole))).toBeCloseTo(0, 6)
      }
    }
    for (let i = 0; i < rings.length; i++) {
      for (let j = i + 1; j < rings.length; j++) {
        expect(area(intersection(rings[i]!, rings[j]!))).toBeCloseTo(0, 6)
      }
    }
  }
})

test('a floor opening enclosing a concave C-shaped manual hole cuts all remaining floor area idempotently', () => {
  const before = house()
  const bigPoly: [number, number][] = [
    [0, 0],
    [10, 0],
    [10, 10],
    [0, 10],
  ]
  const cHole: [number, number][] = [
    [3, 3],
    [7, 3],
    [7, 4],
    [4, 4],
    [4, 6],
    [7, 6],
    [7, 7],
    [3, 7],
  ]
  const enclosingOpening: [number, number][] = [
    [2, 2],
    [8, 2],
    [8, 8],
    [2, 8],
  ]
  const level = before.level_openings_0 as Extract<AnyNode, { type: 'level' }>
  const manualSlab = SlabNode.parse({
    id: 'slab_manual_c_hole',
    parentId: level.id,
    elevation: 0.05,
    thickness: 0.05,
    polygon: bigPoly,
    holes: [cHole],
    holeMetadata: [{ source: 'manual' as const }],
  })
  const seeded = {
    ...before,
    [manualSlab.id]: manualSlab,
    [level.id]: { ...level, children: [...level.children, manualSlab.id] },
  }
  const plan = cutFloorOpening(seeded, {
    levelId: level.id,
    polygon: enclosingOpening,
    mintId,
  })
  const opened = reconcileSceneStructure({
    nodes: applyToScratch(seeded, structureChangeBatch(plan.changes)),
    mintId,
  }).nodes
  const updated = opened[manualSlab.id] as SlabNode
  expect(updated.holes[0]).toEqual(cHole)
  const ringArea = (ring: [number, number][]) => area([{ outer: ring, holes: [] }])
  const holeAreaSum = updated.holes.reduce((sum, hole) => sum + ringArea(hole), 0)
  // 10x10 slab (100 m^2) minus 6x6 opening (36 m^2) = 64 m^2, zero dropped cut or double subtraction.
  expect(ringArea(updated.polygon) - holeAreaSum).toBeCloseTo(64, 6)
  expect(area(union(updated.holes))).toBeCloseTo(36, 6)
  expect(reconcileSceneStructure({ nodes: opened, mintId }).patches).toEqual([])
})

test('removing a cut heals an associated manual slab before generating the surrounding floor', () => {
  const before = house()
  const levelId = 'level_openings_0'
  const level = before[levelId] as LevelNode
  const plate = surface(before, levelId, 'slab') as SlabNode
  const platform = SlabNode.parse({
    parentId: levelId,
    elevation: plate.elevation,
    thickness: plate.thickness,
    associatedZoneIds: plate.zoneIds ?? [],
    polygon: [
      [1, 1],
      [4, 1],
      [4, 4],
      [1, 4],
    ],
  })
  const nodes = {
    ...before,
    [platform.id]: platform,
    [levelId]: { ...level, children: [...level.children, platform.id] },
  }
  const plan = cutFloorOpening(nodes, { levelId, polygon: aperture, cutsAdjacent: false, mintId })
  const cut = reconcileSceneStructure({
    nodes: applyToScratch(nodes, structureChangeBatch(plan.changes)),
    mintId,
  }).nodes
  expect((cut[platform.id] as SlabNode).holes).toHaveLength(1)
  const removal = removeFloorOpening(cut, plan.openingIds[0]!)
  const healed = reconcileSceneStructure({
    nodes: applyToScratch(cut, structureChangeBatch(removal.changes)),
    mintId,
  }).nodes
  expect((healed[platform.id] as SlabNode).holes).toEqual([])
  expect(reconcileSceneStructure({ nodes: healed, mintId }).patches).toEqual([])
})
