import { expect, test } from 'bun:test'
import { z } from 'zod'
import { isAgentRefusal, viewSceneTool } from '../agent-tools'
import {
  type AnyNode,
  BuildingNode,
  CeilingNode,
  ItemNode,
  LevelNode,
  RoofNode,
  WallNode,
  ZoneNode,
} from '../schema'
import { sceneViewInterior, sceneViewNote, sceneViewPlan } from './scene-view'

type Poly = [number, number][]
const rect = (x0: number, z0: number, x1: number, z1: number): Poly => [
  [x0, z0],
  [x1, z0],
  [x1, z1],
  [x0, z1],
]
const room = (id: string, polygon: Poly) =>
  ZoneNode.parse({ id, parentId: 'level_0', name: `Room ${id}`, polygon })

/** Two storeys of 3 m, 20 × 10 m, a ceiling over the lower and a roof over the upper, and rooms. */
function withRooms(zones: ZoneNode[]): Record<string, AnyNode> {
  const outline = rect(0, 0, 20, 10)
  const walls = ['level_0', 'level_1'].flatMap((parentId) =>
    outline.map((start, i) =>
      WallNode.parse({ id: `wall_${parentId}_${i}`, parentId, start, end: outline[(i + 1) % 4] }),
    ),
  )
  const content: AnyNode[] = [
    ...walls,
    CeilingNode.parse({ id: 'ceiling_0', parentId: 'level_0', polygon: outline }),
    RoofNode.parse({ id: 'roof_1', parentId: 'level_1' }),
    ...zones,
  ]
  const levels = [0, 1].map((level) =>
    LevelNode.parse({
      id: `level_${level}`,
      parentId: 'building_main',
      level,
      height: 3,
      children: content.filter((node) => node.parentId === `level_${level}`).map(({ id }) => id),
    }),
  )
  const building = BuildingNode.parse({ id: 'building_main', children: ['level_0', 'level_1'] })
  return Object.fromEntries([building, ...levels, ...content].map((node) => [node.id, node]))
}

function refusalOf(run: () => unknown): string | undefined {
  try {
    run()
  } catch (error) {
    if (isAgentRefusal(error)) return error.code
    throw error
  }
  return undefined
}

// The cut took the vault and the chandelier out of every interior picture.
test('cutaway: false leaves the floor whole, its ceilings and what hangs from them shown', () => {
  const nodes = withRooms([room('zone_a', rect(1, 1, 5, 5)), room('zone_far', rect(14, 1, 19, 5))])
  const overFar = CeilingNode.parse({
    id: 'ceiling_far',
    parentId: 'level_0',
    polygon: rect(14, 1, 19, 5),
  })
  const chandelier = ItemNode.parse({
    id: 'item_chandelier',
    parentId: 'ceiling_0',
    position: [3, 0, 3],
    asset: {
      id: 'chandelier',
      name: 'Chandelier',
      category: 'lighting',
      thumbnail: '',
      src: '/chandelier.glb',
      dimensions: [1, 1, 1],
      attachTo: 'ceiling',
    },
  })
  const ground = nodes.level_0 as LevelNode
  nodes[overFar.id] = overFar
  nodes[chandelier.id] = chandelier
  nodes.level_0 = { ...ground, children: [...ground.children, overFar.id] } as AnyNode
  const over = nodes.ceiling_0 as CeilingNode
  nodes.ceiling_0 = { ...over, children: [chandelier.id] } as AnyNode

  const cut = sceneViewPlan(nodes, { interior: { zoneId: 'zone_a' } })
  const whole = sceneViewPlan(nodes, { interior: { zoneId: 'zone_a', cutaway: false } })
  expect(cut.interior).toEqual({ levelId: 'level_0', roomId: 'zone_a' })
  expect(sceneViewPlan(nodes, { interior: { zoneId: 'zone_a', cutaway: true } }).interior).toEqual(
    cut.interior,
  )
  expect(whole.interior).toEqual({ levelId: 'level_0', roomId: 'zone_a', cutaway: false })
  expect(whole.pose).toEqual(cut.pose)
  expect(
    sceneViewPlan(nodes, { interior: { levelId: 'level_0', cutaway: false } }).interior,
  ).toEqual({ levelId: 'level_0', cutaway: false })

  expect(sceneViewInterior(nodes, 'level_0', cut.interior).cutHeight).toBeCloseTo(1.95, 6)
  const shown = sceneViewInterior(nodes, 'level_0', whole.interior)
  expect(shown.cutHeight).toBeNull()
  expect(shown.hiddenIds).toEqual(['level_1'])

  // Isolated, the room keeps its own ceiling and light; the far room's ceiling goes with it.
  const alone = sceneViewInterior(nodes, 'level_0', { ...whole.interior, isolate: true })
  expect(alone.cutHeight).toBeNull()
  expect(alone.hiddenIds).toEqual(expect.arrayContaining(['ceiling_far', 'level_1', 'zone_far']))
  expect(alone.hiddenIds).not.toContain('ceiling_0')
  expect(alone.hiddenIds).not.toContain('item_chandelier')

  // The chandelier can be looked at, which the cut view refuses.
  const at = (cutaway?: boolean) => () =>
    sceneViewPlan(nodes, { target: 'item_chandelier', interior: { zoneId: 'zone_a', cutaway } })
  expect(refusalOf(at())).toBe('interior_target_elsewhere')
  expect(at(false)).not.toThrow()

  const note = sceneViewNote(nodes, whole.interior, whole.pose)
  expect(note).toContain('its ceiling is in the picture')
  expect(note).not.toContain('0.65')
})

test('the contract keeps cutaway: false', () => {
  const contract = z.object(viewSceneTool.input)
  const whole = { interior: { zoneId: 'zone_a', cutaway: false } }
  expect(contract.parse(whole)).toEqual(whole)
})
