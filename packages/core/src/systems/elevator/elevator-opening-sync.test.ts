import { describe, expect, test } from 'bun:test'
import type { AnyNode } from '../../schema'
import { BuildingNode, CeilingNode, ElevatorNode, LevelNode, SlabNode } from '../../schema'
import { syncAutoElevatorOpenings } from './elevator-opening-sync'

describe('syncAutoElevatorOpenings', () => {
  test('does not add elevator holes when a manual surface hole already covers them', () => {
    const building = BuildingNode.parse({ name: 'Building' })
    const ground = LevelNode.parse({ name: 'Ground', level: 0, parentId: building.id })
    const upper = LevelNode.parse({ name: 'Upper', level: 1, parentId: building.id })
    const elevator = ElevatorNode.parse({
      name: 'Elevator',
      parentId: building.id,
      position: [2, 0, 1.5],
      width: 1.6,
      depth: 1.6,
    })
    const buildingWithChildren = {
      ...building,
      children: [ground.id, upper.id, elevator.id],
    }
    const manualOpening: Array<[number, number]> = [
      [1, 0.5],
      [3, 0.5],
      [3, 2.5],
      [1, 2.5],
    ]
    const sourceCeiling = CeilingNode.parse({
      name: 'Source Ceiling',
      parentId: ground.id,
      polygon: [
        [0, 0],
        [4, 0],
        [4, 3],
        [0, 3],
      ],
      holes: [manualOpening],
      holeMetadata: [{ source: 'manual' }],
    })
    const upperSlab = SlabNode.parse({
      name: 'Upper Slab',
      parentId: upper.id,
      polygon: [
        [0, 0],
        [4, 0],
        [4, 3],
        [0, 3],
      ],
      holes: [manualOpening],
      holeMetadata: [{ source: 'manual' }],
    })
    const nodes = Object.fromEntries(
      [buildingWithChildren, ground, upper, elevator, sourceCeiling, upperSlab].map((node) => [
        node.id,
        node,
      ]),
    ) as Record<string, AnyNode>

    const updates = syncAutoElevatorOpenings(nodes)

    expect(updates.find((update) => update.id === upperSlab.id)).toBeUndefined()
    expect(updates.find((update) => update.id === sourceCeiling.id)).toBeUndefined()
  })

  test('a lift at the edge of a floor notches it, and one that only grazes it leaves it whole', () => {
    const building = BuildingNode.parse({ name: 'Building' })
    const ground = LevelNode.parse({ level: 0, parentId: building.id })
    const upper = LevelNode.parse({ level: 1, parentId: building.id })
    const polygon: Array<[number, number]> = [
      [0, 0],
      [4, 0],
      [4, 3],
      [0, 3],
    ]
    const ceiling = CeilingNode.parse({ parentId: ground.id, polygon })
    const slab = SlabNode.parse({ parentId: upper.id, polygon })
    const cuts = (x: number) => {
      const lift = ElevatorNode.parse({ parentId: building.id, position: [x, 0, 1.5] })
      const home = { ...building, children: [ground.id, upper.id, lift.id] }
      const nodes = Object.fromEntries(
        [home, ground, upper, ceiling, slab, lift].map((node) => [node.id, node]),
      ) as Record<string, AnyNode>
      return [slab.id, ceiling.id].map(
        (id) =>
          syncAutoElevatorOpenings(nodes).find((update) => update.id === id)?.data.holes ?? [],
      )
    }
    const half = Math.max(...cuts(2)[0]![0]!.map(([x]) => x)) - 2
    for (const holes of cuts(0.3)) {
      expect(holes).toHaveLength(1)
      const xs = holes[0]!.map(([x]) => x)
      expect(Math.min(...xs)).toBeCloseTo(0)
      expect(Math.max(...xs)).toBeCloseTo(0.3 + half)
    }
    expect(cuts(-half + 0.001)).toEqual([[], []])
  })

  test('adds elevator holes when an existing manual hole is too small', () => {
    const building = BuildingNode.parse({ name: 'Building' })
    const ground = LevelNode.parse({ name: 'Ground', level: 0, parentId: building.id })
    const upper = LevelNode.parse({ name: 'Upper', level: 1, parentId: building.id })
    const elevator = ElevatorNode.parse({
      name: 'Elevator',
      parentId: building.id,
      position: [2, 0, 1.5],
      width: 1.6,
      depth: 1.6,
    })
    const buildingWithChildren = {
      ...building,
      children: [ground.id, upper.id, elevator.id],
    }
    const smallManualOpening: Array<[number, number]> = [
      [1.7, 1.2],
      [2.3, 1.2],
      [2.3, 1.8],
      [1.7, 1.8],
    ]
    const upperSlab = SlabNode.parse({
      name: 'Upper Slab',
      parentId: upper.id,
      polygon: [
        [0, 0],
        [4, 0],
        [4, 3],
        [0, 3],
      ],
      holes: [smallManualOpening],
      holeMetadata: [{ source: 'manual' }],
    })
    const nodes = Object.fromEntries(
      [buildingWithChildren, ground, upper, elevator, upperSlab].map((node) => [node.id, node]),
    ) as Record<string, AnyNode>

    const updates = syncAutoElevatorOpenings(nodes)
    const slabUpdate = updates.find((update) => update.id === upperSlab.id)

    expect(slabUpdate?.data.holes).toHaveLength(2)
    expect(slabUpdate?.data.holes?.[0]).toEqual(smallManualOpening)
    expect(slabUpdate?.data.holeMetadata).toEqual([
      { source: 'manual' },
      { source: 'elevator', elevatorId: elevator.id },
    ])
  })

  test('removes stale auto elevator holes when a manual hole overlaps the elevator opening', () => {
    const building = BuildingNode.parse({ name: 'Building' })
    const ground = LevelNode.parse({ name: 'Ground', level: 0, parentId: building.id })
    const upper = LevelNode.parse({ name: 'Upper', level: 1, parentId: building.id })
    const elevator = ElevatorNode.parse({
      name: 'Elevator',
      parentId: building.id,
      position: [2, 0, 1.5],
      width: 1.6,
      depth: 1.6,
    })
    const buildingWithChildren = {
      ...building,
      children: [ground.id, upper.id, elevator.id],
    }
    const manualOpening: Array<[number, number]> = [
      [1, 0.5],
      [3, 0.5],
      [3, 2.5],
      [1, 2.5],
    ]
    const staleAutoOpening: Array<[number, number]> = [
      [1.12, 0.62],
      [2.88, 0.62],
      [2.88, 2.38],
      [1.12, 2.38],
    ]
    const upperSlab = SlabNode.parse({
      name: 'Upper Slab',
      parentId: upper.id,
      polygon: [
        [0, 0],
        [4, 0],
        [4, 3],
        [0, 3],
      ],
      holes: [manualOpening, staleAutoOpening],
      holeMetadata: [{ source: 'manual' }, { source: 'elevator', elevatorId: elevator.id }],
    })
    const nodes = Object.fromEntries(
      [buildingWithChildren, ground, upper, elevator, upperSlab].map((node) => [node.id, node]),
    ) as Record<string, AnyNode>

    const updates = syncAutoElevatorOpenings(nodes)
    const slabUpdate = updates.find((update) => update.id === upperSlab.id)

    expect(slabUpdate?.data.holes).toEqual([manualOpening])
    expect(slabUpdate?.data.holeMetadata).toEqual([{ source: 'manual' }])
  })
})

for (const legacyParent of [false, true]) {
  test(`elevator openings stay inside the owning building with legacy parenting ${legacyParent}`, () => {
    const a = BuildingNode.parse({})
    const b = BuildingNode.parse({})
    const groundA = LevelNode.parse({ parentId: a.id, level: 0 })
    const upperA = LevelNode.parse({ parentId: a.id, level: 1 })
    const groundB = LevelNode.parse({ parentId: b.id, level: 0 })
    const upperB = LevelNode.parse({ parentId: b.id, level: 1 })
    const elevator = ElevatorNode.parse({
      parentId: legacyParent ? groundA.id : a.id,
      fromLevelId: groundA.id,
      toLevelId: upperA.id,
    })
    a.children = [groundA.id, upperA.id, ...(legacyParent ? [] : [elevator.id])]
    b.children = [groundB.id, upperB.id]
    if (legacyParent) groundA.children = [elevator.id]
    const polygon: [number, number][] = [
      [-5, -5],
      [5, -5],
      [5, 5],
      [-5, 5],
    ]
    const ownSlab = SlabNode.parse({ parentId: upperA.id, polygon })
    const ownCeiling = CeilingNode.parse({ parentId: groundA.id, polygon })
    const otherSlab = SlabNode.parse({ parentId: upperB.id, polygon })
    const otherCeiling = CeilingNode.parse({ parentId: groundB.id, polygon })
    const nodes = Object.fromEntries(
      [
        a,
        b,
        groundA,
        upperA,
        groundB,
        upperB,
        elevator,
        ownSlab,
        ownCeiling,
        otherSlab,
        otherCeiling,
      ].map((n) => [n.id, n]),
    )
    const ids = syncAutoElevatorOpenings(nodes).map((update) => update.id)
    expect(ids).toContain(ownSlab.id)
    expect(ids).toContain(ownCeiling.id)
    expect(ids).not.toContain(otherSlab.id)
    expect(ids).not.toContain(otherCeiling.id)
  })
}
