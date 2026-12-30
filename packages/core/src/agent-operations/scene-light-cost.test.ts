import { expect, test } from 'bun:test'
import chandelierJson from '../procedural-items/__fixtures__/chandelier_six_arms.json'
import { parseRecipe } from '../procedural-items/recipe'
import { type AnyNode, BuildingNode, ItemNode, LevelNode, ProceduralItemNode } from '../schema'
import { geometryPerfCheckIssues, geometryPerformanceBudget } from './geometry-perf-checks'
import { readLamps } from './lamp-readings'
import { lightingFacts } from './lighting-facts'
import { sceneLightCost } from './scene-light-cost'
import { sitePlaces } from './site-places'
import type { SceneNodes } from './types'

const NO_COSTS = { kinds: [], cost: () => undefined }

const graph = (...nodes: AnyNode[]) =>
  Object.fromEntries(nodes.map((node) => [node.id, node])) as SceneNodes

/** A tower: a lobby, a typical floor and `linked` storeys that show the typical floor again. */
function tower(linked: number) {
  const level = (id: string, number: number, instanceOf?: object) =>
    LevelNode.parse({
      id,
      level: number,
      parentId: 'building_t',
      ...(instanceOf && { instanceOf }),
    })
  const levels = [
    level('level_lobby', 0),
    level('level_typical', 1),
    ...Array.from({ length: linked }, (_, i) =>
      level(`level_linked${i}`, i + 2, { prototypeLevelId: 'level_typical' }),
    ),
  ]
  const building = BuildingNode.parse({
    id: 'building_t',
    children: levels.map(({ id }) => id),
  })
  return [building, ...levels] as AnyNode[]
}

function lamp(id: string, parentId: string, shadows: readonly boolean[]) {
  return ItemNode.parse({
    id,
    parentId,
    asset: {
      id: 'lamp',
      category: 'lighting',
      name: 'Lamp',
      thumbnail: '',
      src: 'https://example.com/lamp.glb',
      interactive: {
        controls: [],
        effects: shadows.map((casts) => ({
          kind: 'light',
          intensityRange: [0, 5],
          ...(casts && { shadows: true }),
        })),
      },
    },
  })
}

test('a linked storey projects its prototype lamps again, as lighting_facts counts them', () => {
  const nodes = graph(
    ...tower(9),
    lamp('item_lobby', 'level_lobby', [true]),
    lamp('item_a', 'level_typical', [true, false]),
    lamp('item_b', 'level_typical', [false]),
  )
  expect(sceneLightCost(nodes, NO_COSTS)).toEqual({
    authored: { total: 4, shadowed: 2 },
    expanded: { total: 31, shadowed: 11 },
    shadowNodeIds: ['item_a', 'item_lobby'],
  })
  expect(lightingFacts(nodes, {}, { activeLevelId: null }).result).toMatchObject({
    lamps: { authored: 4, projected: 31 },
  })

  const budget = geometryPerformanceBudget(nodes)
  expect(budget.lights).toEqual({ total: 31, shadowed: 11, authored: { total: 4, shadowed: 2 } })
  expect(budget.bands).toMatchObject({ lights: 'green', shadowLights: 'red' })
  expect(geometryPerfCheckIssues(nodes)).toContainEqual({
    type: 'scene_excessive_shadow_lights',
    severity: 'warning',
    tier: 'red',
    nodeIds: ['item_a', 'item_lobby'],
    message:
      '11 visible lights request shadows (2 authored, the rest projected on linked storeys). Reserve castShadow = true for hero lights.',
  })
})

test('the lights band reads the drawn lamps: 5 authored over 20 linked storeys pass red', () => {
  const lamps = Array.from({ length: 5 }, (_, i) => lamp(`item_${i}`, 'level_typical', [false]))
  const alone = geometryPerformanceBudget(graph(...tower(0), ...lamps))
  expect(alone.lights).toEqual({ total: 5, shadowed: 0 })
  expect(alone.bands.lights).toBe('green')
  const linked = geometryPerformanceBudget(graph(...tower(20), ...lamps))
  expect(linked.lights.total).toBe(105)
  expect(linked.bands).toMatchObject({ lights: 'red', shadowLights: 'green' })
})

test('hidden storeys, hidden lamps and what hangs under a linked storey draw no light', () => {
  const [building, lobby, typical, first, second] = tower(2)
  const own = lamp('item_own', 'level_typical', [true])
  const hiddenLamp = { ...lamp('item_hidden', 'level_typical', [true]), visible: false }
  const stray = lamp('item_stray', 'level_linked0', [true])
  const count = (...nodes: AnyNode[]) => sceneLightCost(graph(...nodes), NO_COSTS).expanded.total
  expect(count(building!, lobby!, typical!, first!, second!, own, hiddenLamp, stray)).toBe(3)
  expect(count(building!, lobby!, typical!, first!, { ...second!, visible: false }, own)).toBe(2)
  // Hiding the storey itself hides its lamps in lighting_facts, on every storey.
  const hiddenPrototype = [building!, { ...typical!, visible: false }, first!, own]
  expect(count(...hiddenPrototype)).toBe(0)
  const nodes = graph(...hiddenPrototype)
  expect(readLamps(nodes, sitePlaces(nodes))).toEqual([])
  expect(count({ ...building!, visible: false }, typical!, first!, own)).toBe(0)
})

test('recipe lamps count, and a kind that declares its cost is read by it', () => {
  const recipe = ProceduralItemNode.parse({
    id: 'procedural-item_lamp',
    parentId: 'level_typical',
    recipe: parseRecipe(structuredClone(chandelierJson)),
  })
  const nodes = graph(...tower(3), recipe)
  const readings = readLamps(nodes, sitePlaces(nodes))
  expect(readings.map(({ storeys }) => storeys)).toEqual([4, 4, 4, 4, 4, 4])
  expect(sceneLightCost(nodes, NO_COSTS)).toMatchObject({
    authored: { total: 6, shadowed: 0 },
    expanded: { total: 24, shadowed: 0 },
  })
  const declared = {
    kinds: ['procedural-item'],
    cost: () => ({ drawsEstimate: 1, lights: 2, shadowLights: 1, waterSurfaces: 0 }),
  }
  expect(sceneLightCost(nodes, declared).expanded).toEqual({ total: 8, shadowed: 4 })
})
