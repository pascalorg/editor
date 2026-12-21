import { expect, test } from 'bun:test'
import {
  type AnyNode,
  BuildingNode,
  CeilingNode,
  LevelNode,
  RoofNode,
  RoofSegmentNode,
  SlabNode,
  ZoneNode,
} from '../schema'
import { getLevelElevations } from '../services/storey'
import { expandFloorIntentChanges, floorIntentConflicts } from './floor-intent-changes'

test('raising or lowering a plate carries overlapping level-supported roofs on its roof level', () => {
  const building = BuildingNode.parse({})
  const ground = LevelNode.parse({ parentId: building.id, level: 0 })
  const roofLevel = LevelNode.parse({ parentId: building.id, level: 1, metadata: { role: 'roof' } })
  const plate = SlabNode.parse({
    parentId: ground.id,
    polygon: [
      [1, 1],
      [5, 1],
      [5, 5],
      [1, 5],
    ],
    plateRole: 'base',
    elevation: 0.25,
    floorHeight: 0.25,
  })
  const segment = RoofSegmentNode.parse({ position: [3, 0, 3], width: 2, depth: 2 })
  const roof = RoofNode.parse({
    parentId: roofLevel.id,
    children: [segment.id],
    position: [0, -0.25, 0],
    support: { kind: 'level' },
  })
  const distant = RoofNode.parse({ parentId: roofLevel.id, position: [10, 0, 0] })
  const wallSupported = RoofNode.parse({
    parentId: roofLevel.id,
    position: [3, 0, 3],
    support: { kind: 'walls' },
  })
  const zone = ZoneNode.parse({
    parentId: ground.id,
    polygon: plate.polygon,
    name: 'Room',
    spaceRole: 'room',
  })
  const nodes = Object.fromEntries(
    [
      { ...building, children: [ground.id, roofLevel.id] },
      { ...ground, children: [zone.id, plate.id] },
      { ...roofLevel, children: [roof.id, distant.id, wallSupported.id] },
      zone,
      { ...plate, zoneIds: [zone.id] },
      roof,
      { ...segment, parentId: roof.id },
      distant,
      wallSupported,
    ].map((node) => [node.id, node]),
  )
  for (const top of [0.35, 0.15]) {
    const changes = expandFloorIntentChanges(nodes, [{ id: plate.id, data: { floorHeight: top } }])
    expect(changes.map((change) => change.id).sort()).toEqual([plate.id, roof.id].sort())
    expect(changes.find((change) => change.id === roof.id)?.data).toEqual({
      position: [0, top === 0.35 ? -0.15 : -0.35, 0],
    })
    expect(floorIntentConflicts(nodes, changes)).toEqual([])
  }

  // Emptying an intermediate storey leaves the ground floor under the roof.
  const middle = LevelNode.parse({ parentId: building.id, level: 1 })
  const last = ZoneNode.parse({ parentId: middle.id, polygon: plate.polygon, name: 'Removed' })
  const stacked = {
    ...nodes,
    [building.id]: { ...building, children: [ground.id, middle.id, roofLevel.id] },
    [roofLevel.id]: { ...roofLevel, level: 2, children: [roof.id, distant.id, wallSupported.id] },
    [middle.id]: { ...middle, children: [last.id] },
    [last.id]: last,
  }
  const lift = [{ id: plate.id, data: { floorHeight: 0.35 } }]
  const emptied = expandFloorIntentChanges(stacked, lift, [], [last.id])
  expect(emptied.find((u) => u.id === roof.id)?.data).toEqual({ position: [0, -0.15, 0] })

  // A roomless sliver under the same roof is not another occupied wing.
  const remnant = SlabNode.parse({
    ...plate,
    id: 'slab_remnant',
    zoneIds: [],
    polygon: [
      [2, 2],
      [2.2, 2],
      [2.2, 4],
      [2, 4],
    ],
  })
  const withRemnant = {
    ...nodes,
    [remnant.id]: remnant,
    [ground.id]: { ...ground, children: [zone.id, plate.id, remnant.id] },
  }
  expect(
    floorIntentConflicts(withRemnant, [{ id: plate.id, data: { floorHeight: 0.35 } }]),
  ).toEqual([])

  // A roof level that also holds a ceiling follows the plate through its own level elevation.
  const ceiling = CeilingNode.parse({ parentId: roofLevel.id, polygon: plate.polygon })
  const withCeiling: Record<string, AnyNode> = {
    ...nodes,
    [roofLevel.id]: { ...roofLevel, children: [roof.id, distant.id, wallSupported.id, ceiling.id] },
    [ceiling.id]: ceiling,
  }
  const changes = expandFloorIntentChanges(withCeiling, [
    { id: plate.id, data: { floorHeight: 0.35 } },
  ])
  expect(changes.some((change) => change.id === roof.id)).toBe(false)
  const after = { ...withCeiling, [plate.id]: { ...plate, zoneIds: [zone.id], floorHeight: 0.35 } }
  expect(
    getLevelElevations(after).get(roofLevel.id)!.baseY -
      getLevelElevations(withCeiling).get(roofLevel.id)!.baseY,
  ).toBeCloseTo(0.1)
  expect(floorIntentConflicts(withCeiling, changes)).toEqual([])
})

test('a roof spanning two plates moved by different heights is order-independent and reported as a conflict', () => {
  const building = BuildingNode.parse({})
  const ground = LevelNode.parse({ parentId: building.id, level: 0 })
  const roofLevel = LevelNode.parse({ parentId: building.id, level: 1, metadata: { role: 'roof' } })
  const plateA = SlabNode.parse({
    id: 'slab_plate_a',
    parentId: ground.id,
    polygon: [
      [0, 0],
      [4, 0],
      [4, 4],
      [0, 4],
    ],
    plateRole: 'base',
    elevation: 0.25,
    floorHeight: 0.25,
  })
  const plateB = SlabNode.parse({
    id: 'slab_plate_b',
    parentId: ground.id,
    polygon: [
      [6, 0],
      [10, 0],
      [10, 4],
      [6, 4],
    ],
    plateRole: 'base',
    elevation: 0.25,
    floorHeight: 0.25,
  })
  const segment = RoofSegmentNode.parse({ position: [5, 0, 2], width: 10, depth: 4 })
  const roof = RoofNode.parse({
    parentId: roofLevel.id,
    children: [segment.id],
    position: [0, -0.25, 0],
    support: { kind: 'level' },
  })
  const nodes: Record<string, AnyNode> = Object.fromEntries(
    [
      { ...building, children: [ground.id, roofLevel.id] },
      { ...ground, children: [plateA.id, plateB.id] },
      { ...roofLevel, children: [roof.id] },
      plateA,
      plateB,
      roof,
      { ...segment, parentId: roof.id },
    ].map((node) => [node.id, node]),
  )
  const moveA = { id: plateA.id, data: { floorHeight: 0.35 } }
  const moveB = { id: plateB.id, data: { floorHeight: 0.65 } }

  const ab = expandFloorIntentChanges(nodes, [moveA, moveB])
  const ba = expandFloorIntentChanges(nodes, [moveB, moveA])
  expect(ab.find((u) => u.id === roof.id)?.data).toEqual(ba.find((u) => u.id === roof.id)?.data)

  for (const plan of [ab, ba, [moveA, moveB], [moveB, moveA]]) {
    expect(floorIntentConflicts(nodes, plan)).toEqual([
      expect.objectContaining({
        code: 'floor-foundation-shared-storey',
        severity: 'error',
        nodeIds: [roof.id, plateA.id, plateB.id],
      }),
    ])
  }

  // Moving only plateA while plateB remains stationary under the shared roof also conflicts.
  const onlyA = expandFloorIntentChanges(nodes, [moveA])
  for (const plan of [onlyA, [moveA]]) {
    expect(floorIntentConflicts(nodes, plan)).toEqual([
      expect.objectContaining({
        code: 'floor-foundation-shared-storey',
        severity: 'error',
        nodeIds: [roof.id, plateA.id, plateB.id],
      }),
    ])
  }

  // This edit shrinks the roof to the moved wing in the same batch.
  const shrink = {
    id: segment.id,
    data: { position: [2, 0, 2] as [number, number, number], width: 3 },
  }
  expect(floorIntentConflicts(nodes, [moveA, shrink])).toEqual([])
  expect(floorIntentConflicts(nodes, [moveA], [], [roof.id, segment.id])).toEqual([])

  // Lowering A follows only its remaining support when B is removed.
  const lower = { id: plateA.id, data: { floorHeight: 0.15 } }
  const retained = expandFloorIntentChanges(nodes, [lower], [], [plateB.id])
  expect(retained.find((change) => change.id === roof.id)?.data).toEqual({
    position: [0, -0.35, 0],
  })
  expect(floorIntentConflicts(nodes, retained, [], [plateB.id])).toEqual([])

  const transient = SlabNode.parse({ ...plateB, id: 'slab_temporary' })
  const deleted = [plateB.id, transient.id]
  expect(expandFloorIntentChanges(nodes, [lower], [transient], deleted)).toEqual(retained)
  expect(floorIntentConflicts(nodes, retained, [transient], deleted)).toEqual([])

  // Moving both plates by the same height succeeds with zero conflicts.
  const same = expandFloorIntentChanges(nodes, [
    { id: plateA.id, data: { floorHeight: 0.35 } },
    { id: plateB.id, data: { floorHeight: 0.35 } },
  ])
  expect(same.find((u) => u.id === roof.id)?.data).toEqual({ position: [0, -0.15, 0] })
  expect(floorIntentConflicts(nodes, same)).toEqual([])
})

function wingStack(layout: 'two-storey' | 'stationary-wing' | 'porch') {
  const building = BuildingNode.parse({})
  const ground = LevelNode.parse({ parentId: building.id, level: 0 })
  const upper = LevelNode.parse({ parentId: building.id, level: 1 })
  const attic = LevelNode.parse({
    parentId: building.id,
    level: layout === 'stationary-wing' ? 1 : 2,
    metadata: { role: 'roof' },
  })
  const nodes: Record<string, AnyNode> = {}
  function add(node: AnyNode) {
    nodes[node.id] = node
    const parent = node.parentId && nodes[node.parentId]
    if (parent && 'children' in parent)
      nodes[parent.id] = { ...parent, children: [...parent.children, node.id] } as AnyNode
  }
  add(building)
  add(ground)
  if (layout !== 'stationary-wing') add(upper)
  add(attic)
  function plate(parent: LevelNode, x: number) {
    const polygon = [
      [x, 0],
      [x + 4, 0],
      [x + 4, 4],
      [x, 4],
    ]
    const zone = ZoneNode.parse({ parentId: parent.id, polygon, name: 'Room', spaceRole: 'room' })
    const base = SlabNode.parse({
      parentId: parent.id,
      polygon,
      zoneIds: [zone.id],
      plateRole: 'base',
      elevation: 0.25,
      floorHeight: 0.25,
    })
    add(zone)
    add(base)
    return base
  }
  const left = plate(ground, 0)
  if (layout === 'stationary-wing') {
    plate(ground, 6)
    add(CeilingNode.parse({ parentId: attic.id, polygon: left.polygon }))
  } else {
    plate(upper, layout === 'porch' ? 6 : 0)
  }
  function roof(parent: LevelNode, x: number) {
    const node = RoofNode.parse({
      parentId: parent.id,
      position: [0, 0, 0],
      support: { kind: 'level' },
    })
    add(node)
    add(RoofSegmentNode.parse({ parentId: node.id, position: [x, 0, 2], width: 2, depth: 2 }))
    return node
  }
  const ownerRoof = roof(layout === 'porch' ? upper : attic, 2)
  const otherRoof = layout === 'stationary-wing' ? roof(attic, 8) : null
  function height(graph: Record<string, AnyNode>, node: RoofNode) {
    return (
      getLevelElevations(graph).get(node.parentId!)!.baseY +
      (graph[node.id] as RoofNode).position[1]
    )
  }
  const changes = expandFloorIntentChanges(nodes, [{ id: left.id, data: { floorHeight: 0.35 } }])
  const after = { ...nodes }
  for (const { id, data } of changes) after[id] = { ...after[id], ...data } as AnyNode
  const displacement = (node: RoofNode) => height(after, node) - height(nodes, node)
  return {
    owner: displacement(ownerRoof),
    other: otherRoof && displacement(otherRoof),
    conflicts: floorIntentConflicts(nodes, changes),
  }
}

test('a ground floor lift carries the roof above an unchanged upper plate', () => {
  const result = wingStack('two-storey')
  expect(result.owner).toBeCloseTo(0.1)
  expect(result.conflicts).toEqual([])
})

test('a stationary wing stays at its world height when the other wing lifts the roof level', () => {
  const result = wingStack('stationary-wing')
  expect(result.owner).toBeCloseTo(0.1)
  expect(result.other).toBeCloseTo(0)
  expect(result.conflicts).toEqual([])
})

test('a low porch roof on an occupied level follows the plate below', () => {
  const result = wingStack('porch')
  expect(result.owner).toBeCloseTo(0.1)
  expect(result.conflicts).toEqual([])
})
