import { describe, expect, test } from 'bun:test'
import { AGENT_OPERATIONS } from '../agent-operations'
import { applySceneChanges } from '../agent-operations/apply-changes'
import { applyAgentOutcome } from '../agent-operations/apply-outcome'
import type { AgentOperation } from '../agent-operations/types'
import { type AnyNode, BuildingNode, LevelNode, SiteNode, SlabNode } from '../schema'
import { generateId } from '../schema/base'
import { MIN_SLAB_THICKNESS } from '../schema/nodes/slab'
import { filterDerivedNodeWrites } from '../store/derived-node-guard'
import { upperFloorHeightControl, upperFloorTopWrite } from './floor-foundation-datum'
import { expandFloorIntentChanges } from './floor-intent-changes'
import { reconcileSceneStructure } from './structure-reconcile'
import { encodeTerrainField } from './terrain-codec'
import { createTerrainField } from './terrain-field'

type Scene = Record<string, AnyNode>

const settle = (nodes: Scene): Scene => ({
  ...(reconcileSceneStructure({ nodes, mintId: (kind) => generateId(kind) }).nodes as Scene),
})

/** One tool as both surfaces run it: its changes applied, then the scene settled. */
function runSettled(nodes: Scene, tool: string, input: Record<string, unknown>) {
  const operation = (AGENT_OPERATIONS as unknown as Record<string, AgentOperation<never>>)[tool]!
  let after = nodes
  applyAgentOutcome(operation(nodes, input as never, { activeLevelId: null }), {
    getNodes: () => after,
    applyChanges: (changes) => {
      after = applySceneChanges(after, changes) as Scene
    },
    reconcile: () => {
      after = settle(after)
    },
  })
  return { nodes: settle(after) }
}

/** A 12 x 8 m room made by `create_room` on a sloped 30 x 40 m lot: its floor rests on the ground. */
function agentHouse({ ground }: { ground: (x: number, z: number) => number }) {
  const field = createTerrainField({ origin: [-20, -24], spacing: 0.5, cols: 81, rows: 97 })
  for (let row = 0; row < field.rows; row++)
    for (let col = 0; col < field.cols; col++)
      field.heights[row * field.cols + col] = Math.round(
        ground(-20 + col * 0.5, -24 + row * 0.5) / field.step,
      )
  const nodes = [
    SiteNode.parse({
      id: 'site_lot',
      polygon: {
        type: 'polygon',
        points: [
          [-15, -20],
          [15, -20],
          [15, 20],
          [-15, 20],
        ],
      },
      terrain: encodeTerrainField(field),
      children: ['building_house'],
    }),
    BuildingNode.parse({ id: 'building_house', parentId: 'site_lot', children: ['level_ground'] }),
    LevelNode.parse({
      id: 'level_ground',
      parentId: 'building_house',
      level: 0,
      name: 'Ground floor',
      height: 2.7,
    }),
  ] as AnyNode[]
  const empty = settle(Object.fromEntries(nodes.map((node) => [node.id, node])))
  return runSettled(empty, 'create_room', {
    levelId: 'level_ground',
    name: 'Living',
    polygon: [
      [-6, -4],
      [6, -4],
      [6, 4],
      [-6, 4],
    ],
  }).nodes
}

/*
 * A floor plate that stands over a level holds its underside: a new top makes it thicker or
 * thinner. No write may leave it with no thickness (a scene of 13 Nov 2026 stored one at
 * -1.419 m: a floor put back 1.47 m lower came out thinner than nothing).
 */

describe('a new top on a plate that holds its underside', () => {
  const plate = { elevation: 0.3, thickness: 0.2 }
  for (const [name, top, expected] of [
    ['raised: thicker, the underside held', 0.5, { elevation: 0.5, thickness: 0.4 }],
    [
      'lowered within the floor: thinner, the underside held',
      0.15,
      { elevation: 0.15, thickness: 0.05 },
    ],
    ['lowered to the thinnest slab', 0.12, { elevation: 0.12, thickness: MIN_SLAB_THICKNESS }],
    [
      'lowered under the underside: the plate moves whole',
      0.05,
      { elevation: 0.05, thickness: 0.2 },
    ],
    ['lowered far under it', -1.4, { elevation: -1.4, thickness: 0.2 }],
  ] as const)
    test(name, () => {
      expect(upperFloorTopWrite(plate, top)).toEqual(expected)
    })

  test('a plate stored thinner than a slab can be takes a slab thickness when its top is written', () => {
    expect(upperFloorTopWrite({ elevation: 0.05, thickness: -1.4188 }, 0.05)).toEqual({
      elevation: 0.05,
      thickness: 0.05,
    })
  })
})

describe('the main floor of a house with a level under it, lifted by the ground before that level was added', () => {
  let house = agentHouse({ ground: (_x, z) => -0.16 * z })
  house = runSettled(house, 'add_level', { position: 'below', name: 'Lower', height: 2.7 }).nodes
  const lower = Object.values(house).find(
    (node): node is LevelNode => node.type === 'level' && node.name === 'Lower',
  ) as LevelNode
  house = runSettled(house, 'create_room', {
    levelId: lower.id,
    name: 'Rumpus',
    polygon: [
      [-6, -4],
      [6, -4],
      [6, 4],
      [-6, 4],
    ],
  }).nodes
  const main = Object.values(house).find(
    (node): node is SlabNode => node.type === 'slab' && node.parentId === 'level_ground',
  ) as SlabNode

  test('it kept the lift: 0.69 m over its base, 0.05 m thick', () => {
    expect(main.elevation).toBeCloseTo(0.69, 2)
    expect(main.thickness).toBe(0.05)
  })

  for (const top of [0.05, 0.3, 0.66, 0.9])
    test(`its top written to ${top} m: the floor is stored at least ${MIN_SLAB_THICKNESS} m thick, by the intent and by the store`, () => {
      const update = [{ id: main.id, data: { elevation: top } as Partial<AnyNode> }]
      const expanded = expandFloorIntentChanges(house, update).find((each) => each.id === main.id)
        ?.data as Partial<SlabNode>
      expect(expanded.elevation).toBe(top)
      expect(expanded.thickness as number).toBeGreaterThanOrEqual(MIN_SLAB_THICKNESS)
      const kept = filterDerivedNodeWrites(house, { update }).update?.find(
        (each) => each.id === main.id,
      )?.data as Partial<SlabNode>
      expect(kept.elevation).toBe(top)
      expect(kept.thickness as number).toBeGreaterThanOrEqual(MIN_SLAB_THICKNESS)
    })
})

/*
 * A thickness under the 20 mm minimum was read as a new top: 19 mm on a 50 mm plate kept 50 mm and
 * put the floor 31 mm lower, with everything that stands on it.
 */
describe('a thickness written on a plate that holds its underside', () => {
  const upperRoom = (floor: Partial<SlabNode> = {}) => {
    const polygon: [number, number][] = [
      [0, 0],
      [4, 0],
      [4, 4],
      [0, 4],
    ]
    const nodes = [
      BuildingNode.parse({ id: 'building_house', children: ['level_low', 'level_up'] }),
      LevelNode.parse({ id: 'level_low', parentId: 'building_house', level: 0, height: 2.7 }),
      LevelNode.parse({
        id: 'level_up',
        parentId: 'building_house',
        level: 1,
        height: 2.7,
        children: ['slab_up'],
      }),
      SlabNode.parse({
        id: 'slab_up',
        parentId: 'level_up',
        plateRole: 'base',
        boundary: 'auto',
        autoFromWalls: true,
        polygon,
        elevation: 0.05,
        thickness: 0.05,
        ...floor,
      }),
    ] as AnyNode[]
    return Object.fromEntries(nodes.map((node) => [node.id, node])) as Scene
  }
  const write = (nodes: Scene, data: Partial<SlabNode>) =>
    filterDerivedNodeWrites(nodes, {
      update: [{ id: 'slab_up' as SlabNode['id'], data: data as Partial<AnyNode> }],
    }).update?.find((each) => each.id === 'slab_up')?.data as Partial<SlabNode>

  for (const thickness of [0.019, 0.001, 0, -1])
    test(`${thickness} m: ${MIN_SLAB_THICKNESS} m thick, and the floor stays where it is`, () => {
      expect(write(upperRoom(), { thickness })).toMatchObject({
        elevation: 0.05,
        thickness: MIN_SLAB_THICKNESS,
      })
    })

  test('a floor lifted off its storey stays where it is too', () => {
    const nodes = upperRoom({ elevation: 0.7, thickness: 0.3 })
    expect(write(nodes, { thickness: 0.019 })).toMatchObject({
      elevation: 0.7,
      thickness: MIN_SLAB_THICKNESS,
    })
  })

  test('a floor whose top is a stored height stays at that height', () => {
    const nodes = upperRoom({ elevation: 0.05, floorHeight: 0.4, thickness: 0.3 })
    expect(write(nodes, { thickness: 0.019 })).toMatchObject({
      elevation: 0.4,
      thickness: MIN_SLAB_THICKNESS,
    })
  })

  // Just under the minimum, whether or not the micrometre it is stored at rounds up to it.
  for (const thickness of [0.0199991, 0.0199994, 0.019999, 0.0199996, 0.0199999, 0.01999999])
    test(`${thickness} m, a hair under the minimum, is raised to it on the same floor`, () => {
      const nodes = upperRoom()
      const raised = { elevation: 0.05, thickness: MIN_SLAB_THICKNESS }
      expect(write(nodes, { thickness })).toMatchObject(raised)
      const data = { thickness } as Partial<AnyNode>
      const once = expandFloorIntentChanges(nodes, [{ id: 'slab_up' as SlabNode['id'], data }])
      expect(once[0]!.data).toMatchObject(raised)
      expect(expandFloorIntentChanges(nodes, once)).toEqual(once)
    })

  test('a top drawn down to its lowest leaves the minimum, whatever the subtraction rounds to', () => {
    for (const floor of [
      { elevation: 0.05, thickness: 0.3 },
      { elevation: 0.35, thickness: 0.3 },
      { elevation: 0.12, thickness: 0.1 },
    ]) {
      const nodes = upperRoom(floor)
      const plate = nodes.slab_up as SlabNode
      const lowest = floor.elevation - floor.thickness + MIN_SLAB_THICKNESS
      const written = write(nodes, upperFloorHeightControl(nodes, plate, lowest)!.write)
      expect(written.elevation).toBeCloseTo(lowest, 6)
      expect(written.thickness).toBeCloseTo(MIN_SLAB_THICKNESS, 6)
    }
  })

  test('the minimum itself, and more, hold the underside', () => {
    expect(write(upperRoom(), { thickness: MIN_SLAB_THICKNESS })).toMatchObject({
      elevation: MIN_SLAB_THICKNESS,
      thickness: MIN_SLAB_THICKNESS,
    })
    expect(write(upperRoom(), { thickness: 0.1 })).toMatchObject({ elevation: 0.1, thickness: 0.1 })
  })

  test('a plan the store expands a second time says the same', () => {
    const nodes = upperRoom()
    const data = { thickness: 0.019 } as Partial<AnyNode>
    const once = expandFloorIntentChanges(nodes, [{ id: 'slab_up' as SlabNode['id'], data }])
    expect(expandFloorIntentChanges(nodes, once)).toEqual(once)
    expect(write(nodes, once[0]!.data as Partial<SlabNode>)).toMatchObject({
      elevation: 0.05,
      thickness: MIN_SLAB_THICKNESS,
    })
  })
})
