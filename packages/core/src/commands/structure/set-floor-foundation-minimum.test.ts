import { describe, expect, test } from 'bun:test'
import { AGENT_OPERATIONS } from '../../agent-operations'
import { applySceneChanges } from '../../agent-operations/apply-changes'
import { applyAgentOutcome } from '../../agent-operations/apply-outcome'
import type { AgentOperation } from '../../agent-operations/types'
import { floorPlateHoldsUnderside } from '../../lib/floor-foundation-datum'
import { reconcileSceneStructure } from '../../lib/structure-reconcile'
import { type AnyNode, BuildingNode, LevelNode, SiteNode, type SlabNode } from '../../schema'
import { generateId } from '../../schema/base'
import { MIN_SLAB_THICKNESS } from '../../schema/nodes/slab'
import { setFloorFoundation } from './set-floor-foundation'

// The floor commands on a storey's floor that stands on the walls below: a thickness under a slab's
// minimum is raised to it as asked, before any rounding, and nobody's floor moves.

type Scene = Record<string, AnyNode>

const settle = (nodes: Scene): Scene => ({
  ...(reconcileSceneStructure({ nodes, mintId: (kind) => generateId(kind) }).nodes as Scene),
})

/** One tool as both surfaces run it: its changes applied, then the scene settled. */
function run(nodes: Scene, tool: string, input: Record<string, unknown>) {
  const operation = (AGENT_OPERATIONS as unknown as Record<string, AgentOperation<never>>)[tool]!
  let after = nodes
  const result = applyAgentOutcome(operation(nodes, input as never, { activeLevelId: null }), {
    getNodes: () => after,
    applyChanges: (changes) => {
      after = applySceneChanges(after, changes) as Scene
    },
    reconcile: () => {
      after = settle(after)
    },
  })
  return { nodes: settle(after), result }
}

const rectangle = (x: number, width: number) => [
  [x, 0],
  [x + width, 0],
  [x + width, 4],
  [x, 4],
]

/** Two rooms apart on the ground, and one upstairs on each. */
function house() {
  let nodes = settle(
    Object.fromEntries(
      [
        SiteNode.parse({ id: 'site_lot', children: ['building_house'] }),
        BuildingNode.parse({
          id: 'building_house',
          parentId: 'site_lot',
          children: ['level_low', 'level_up'],
        }),
        LevelNode.parse({ id: 'level_low', parentId: 'building_house', level: 0, height: 2.7 }),
        LevelNode.parse({ id: 'level_up', parentId: 'building_house', level: 1, height: 2.7 }),
      ].map((node) => [node.id, node as AnyNode]),
    ),
  )
  for (const levelId of ['level_low', 'level_up'])
    for (const [name, x] of [
      ['Study', 0],
      ['Annex', 10],
    ] as const)
      nodes = run(nodes, 'create_room', {
        levelId,
        name: `${name} ${levelId}`,
        polygon: rectangle(x, 4),
      }).nodes
  const plate = (levelId: string, name: string) => {
    const zone = Object.values(nodes).find((node) => node.name === `${name} ${levelId}`)!
    const slab = Object.values(nodes).find(
      (node): node is SlabNode =>
        node.type === 'slab' && node.plateRole === 'base' && !!node.zoneIds?.includes(zone.id),
    )!
    return { zoneId: zone.id, slab }
  }
  return { nodes, plate }
}

const topOf = (node: AnyNode | undefined) =>
  (node as SlabNode).floorHeight ?? (node as SlabNode).elevation

describe('a thickness under the minimum on a floor that holds its underside', () => {
  const { nodes, plate } = house()
  const study = plate('level_up', 'Study')
  const annex = plate('level_up', 'Annex')
  const below = plate('level_low', 'Annex')

  test('the floors upstairs stand on the walls below, 50 mm thick', () => {
    for (const { slab } of [study, annex]) {
      expect(floorPlateHoldsUnderside(nodes, slab)).toBe(true)
      expect([topOf(slab), slab.thickness]).toEqual([0.05, 0.05])
    }
    expect(floorPlateHoldsUnderside(nodes, below.slab)).toBe(false)
  })

  for (const thickness of [0, 0.001, 0.0195, 0.0199994, 0.0199996, 0.0199999, 0.01999999]) {
    const tools = [
      ['set_floor_foundation', { slabId: study.slab.id, patch: { thickness } }],
      ['set_room_floor_construction', { zoneId: study.zoneId, patch: { thickness } }],
    ] as const
    for (const [tool, input] of tools)
      test(`${tool}, ${thickness} m: ${MIN_SLAB_THICKNESS} m thick, and the floor stays`, () => {
        const { nodes: after, result } = run(nodes, tool, input)
        expect(result.conflicts ?? []).toEqual([])
        expect(after[study.slab.id]).toMatchObject({ thickness: MIN_SLAB_THICKNESS })
        expect(topOf(after[study.slab.id])).toBe(0.05)
        expect(after[annex.slab.id]).toEqual(nodes[annex.slab.id]!)
      })
  }

  const write = (input: Parameters<typeof setFloorFoundation>[1]) => {
    const plan = setFloorFoundation(nodes, input)
    expect(plan.conflicts).toEqual([])
    const update = plan.changes.flatMap((change) => (change.op === 'update' ? [change] : []))
    return applySceneChanges(nodes, { update }) as Scene
  }

  test('a group keeps every floor level: only the one asked for, or all of one construction', () => {
    const slabIds = [study.slab.id, annex.slab.id]
    const patch = { thickness: 0.0199996 }
    const one = write({ slabIds, patch })
    expect(slabIds.map((id) => (one[id] as SlabNode).thickness)).toEqual([MIN_SLAB_THICKNESS, 0.05])
    const all = write({ slabIds, patch, sameConstruction: true })
    for (const id of slabIds) {
      expect(all[id]).toMatchObject({ thickness: MIN_SLAB_THICKNESS })
      expect([topOf(one[id]), topOf(all[id])]).toEqual([0.05, 0.05])
    }
  })

  test('a floor of the same construction on the ground stays level with it', () => {
    const slabIds = [study.slab.id, below.slab.id]
    const after = write({ slabIds, patch: { thickness: 0.0199996 }, sameConstruction: true })
    expect(topOf(after[study.slab.id])).toBe(0.05)
    expect(topOf(after[below.slab.id])).toBe(topOf(below.slab))
  })

  test('the minimum itself still lowers the floor, and a negative one is no thickness', () => {
    const after = write({ slabId: study.slab.id, patch: { thickness: MIN_SLAB_THICKNESS } })
    expect(topOf(after[study.slab.id])).toBeCloseTo(MIN_SLAB_THICKNESS, 6)
    expect((after[study.slab.id] as SlabNode).thickness).toBeCloseTo(MIN_SLAB_THICKNESS, 6)
    expect(() =>
      setFloorFoundation(nodes, { slabId: study.slab.id, patch: { thickness: -0.01 } }),
    ).toThrow()
  })
})
