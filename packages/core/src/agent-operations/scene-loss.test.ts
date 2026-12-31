import { describe, expect, test } from 'bun:test'
import { z } from 'zod'
import { AGENT_TOOL_CONTRACTS, isAgentRefusal } from '../agent-tools'
import pendantJson from '../procedural-items/__fixtures__/pendant_lamp.json'
import { ProceduralItemNode } from '../procedural-items/node'
import { parseRecipe } from '../procedural-items/recipe'
import { type AnyNode, BuildingNode, ItemNode, LevelNode, SiteNode } from '../schema'
import { achievedChanges } from './achieved'
import { applySceneChanges } from './apply-changes'
import { AGENT_OPERATIONS } from './index'
import { changesSince, measureScene } from './scene-measure'
import type { AgentContext, SceneNodes } from './types'

// What an edit takes from the scene's lights: said in every answer, and refused in
// bulk until the caller acknowledges it.

const lamp = (id: string, parentId: string, lights = 1, x = 0) =>
  ItemNode.parse({
    id,
    parentId,
    position: [x, 0, 0],
    name: 'Lamp',
    asset: {
      id: 'lamp',
      name: 'Lamp',
      category: 'lighting',
      thumbnail: '',
      src: 'asset://lamp.glb',
      dimensions: [0.3, 0.5, 0.3],
      interactive: {
        controls: [],
        effects: Array.from({ length: lights }, () => ({
          kind: 'light',
          intensityRange: [0, 1],
        })),
      },
    },
  })

/** A luminaire of a plugin's kind, which core knows only by its switch. */
const street = (id: string, data: object = {}) =>
  ({
    object: 'node',
    id,
    type: 'streets:post-light',
    parentId: 'site_1',
    visible: true,
    lightOn: true,
    intensity: 1.8,
    ...data,
  }) as unknown as AnyNode

/** A site with a two-storey building, whose upper floor shows the ground one's content. */
function scene(content: AnyNode[], { linked = false } = {}): SceneNodes {
  const under = (id: string) => content.filter((node) => node.parentId === id).map(({ id }) => id)
  const nodes = [
    SiteNode.parse({ id: 'site_1', children: ['building_1'] }),
    BuildingNode.parse({
      id: 'building_1',
      parentId: 'site_1',
      children: ['level_0', ...(linked ? ['level_1'] : [])],
    }),
    LevelNode.parse({
      id: 'level_0',
      parentId: 'building_1',
      level: 0,
      height: 3,
      children: under('level_0'),
    }),
    ...(linked
      ? [
          LevelNode.parse({
            id: 'level_1',
            parentId: 'building_1',
            level: 1,
            height: 3,
            instanceOf: { prototypeLevelId: 'level_0' },
          }),
        ]
      : []),
  ]
  const site = nodes[0] as SiteNode
  const children = [...site.children, ...under('site_1')] as SiteNode['children']
  return Object.fromEntries(
    [{ ...site, children }, ...nodes.slice(1), ...content].map((node) => [node.id, node]),
  ) as SceneNodes
}

function run(tool: string, nodes: SceneNodes, input: unknown) {
  const contract = AGENT_TOOL_CONTRACTS.find((candidate) => candidate.name === tool)!
  return (AGENT_OPERATIONS as Record<string, (typeof AGENT_OPERATIONS)['delete_node']>)[tool]!(
    nodes,
    z.object(contract.input).parse(input) as never,
    { activeLevelId: null, materials: {} } as AgentContext,
  )
}

function refusal(call: () => unknown) {
  try {
    call()
  } catch (error) {
    if (isAgentRefusal(error)) return error
    throw error
  }
  throw new Error('not refused')
}

const lamps = (count: number) =>
  Array.from({ length: count }, (_, i) => lamp(`item_lamp${i}`, 'level_0', 1, i * 2))
const deletes = (ids: string[]) => ids.map((id) => ({ tool: 'delete_node', input: { id } }))
const firstLamps = (count: number) => Array.from({ length: count }, (_, i) => `item_lamp${i}`)

describe('lights', () => {
  test('a batch that takes most of them one by one is refused, then goes through acknowledged', () => {
    const nodes = scene(lamps(12))
    const calls = deletes(firstLamps(10))
    const error = refusal(() => run('run_batch', nodes, { calls }))
    expect(error.code).toBe('light_sources_cut')
    expect(error.details).toEqual({ lost: { lights: { before: 12, after: 2 } } })
    const outcome = run('run_batch', nodes, { calls, acknowledge: ['light_sources_cut'] })
    expect(outcome.changes?.delete).toHaveLength(10)
  })

  test('a skipped call acknowledges nothing for the ones that ran', () => {
    const nodes = scene(lamps(8))
    const acknowledge = ['light_sources_cut']
    const refused = { tool: 'delete_node', input: { id: 'item_missing', acknowledge } }
    const calls = [...deletes(firstLamps(7)), refused]
    const error = refusal(() => run('run_batch', nodes, { calls, onRefusal: 'skip' }))
    expect(error.code).toBe('light_sources_cut')
    expect(error.details).toEqual({ lost: { lights: { before: 8, after: 1 } } })
    // A call that ran speaks for the batch, as the batch itself does.
    const [first, ...rest] = deletes(firstLamps(7))
    const spoken = { ...first!, input: { ...first!.input, acknowledge } }
    for (const input of [
      { calls: [spoken, ...rest], onRefusal: 'skip' },
      { calls, onRefusal: 'skip', acknowledge },
    ])
      expect(run('run_batch', nodes, input).changes?.delete).toHaveLength(7)
  })

  test('a built fitting counts as a catalog one does', () => {
    const built = Array.from({ length: 6 }, (_, i) =>
      ProceduralItemNode.parse({
        id: `procedural-item_${i}`,
        parentId: 'level_0',
        recipe: parseRecipe(pendantJson),
        position: [i * 2, 0, 0],
      }),
    )
    const calls = deletes(built.map(({ id }) => id))
    expect(refusal(() => run('run_batch', scene(built), { calls })).details).toEqual({
      lost: { lights: { before: 6, after: 0 } },
    })
  })

  test('go with the storey that holds them, linked storeys counted', () => {
    const nodes = scene(lamps(6), { linked: true })
    const lost = achievedChanges(nodes, { delete: ['item_lamp0', 'item_lamp1'] }).lost
    expect(lost).toEqual({ lights: { before: 12, after: 8 } })
    expect(refusal(() => run('delete_node', nodes, { id: 'building_1' })).details).toEqual({
      lost: { lights: { before: 12, after: 0 } },
    })
  })

  test('a small cut, a small share and a replacement pass', () => {
    const run4of6 = run('run_batch', scene(lamps(6)), { calls: deletes(firstLamps(4)) })
    expect(run4of6.result.applied).toBe(4)
    const run6of40 = run('run_batch', scene(lamps(40)), { calls: deletes(firstLamps(6)) })
    expect(run6of40.result.applied).toBe(6)
    const replaced = achievedChanges(scene(lamps(2)), {
      delete: ['item_lamp0', 'item_lamp1'],
      create: [{ node: lamp('item_new', 'level_0', 2), parentId: 'level_0' }],
    })
    expect(replaced.lost).toBeUndefined()
  })
})

test('luminaires switched off are named; dimmed to zero counts, repainting does not', () => {
  const nodes = scene([street('post_a'), street('post_b'), street('post_c', { lightOn: false })])
  const update = (id: string, data: object) => ({
    after: achievedChanges(nodes, { update: [{ id, data: data as Partial<AnyNode> }] }).lost,
  })
  expect(update('post_a', { lightOn: false }).after).toEqual({
    lights: { before: 2, after: 1 },
    switchedOff: ['post_a'],
  })
  expect(update('post_b', { intensity: 0 }).after?.switchedOff).toEqual(['post_b'])
  expect(update('post_b', { lightColor: '#ffffff' }).after).toBeUndefined()
  expect(update('post_c', { intensity: 0 }).after).toBeUndefined()
})

test('a look back finds the lights many small edits took from a storey', () => {
  const nodes = scene(lamps(12))
  const checkpoint = { name: 'start', measure: measureScene(nodes) }
  const without = (count: number) =>
    applySceneChanges(nodes, { delete: firstLamps(count) }) as SceneNodes
  expect(changesSince(checkpoint, without(2)).issues).toEqual([])
  const { issues } = changesSince(checkpoint, without(9))
  expect(issues).toHaveLength(1)
  expect(issues[0]!.message).toContain('3 lights, 12 at checkpoint "start"')
})
