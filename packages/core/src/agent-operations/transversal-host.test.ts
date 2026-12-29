import { describe, expect, test } from 'bun:test'
import { type AnyNode, ItemNode } from '../schema'
import {
  codeOf,
  compiledBox,
  recordedBrief,
  twoStoreyScene,
} from './__fixtures__/transversal-scene'
import { addObject } from './add-object'
import { applySceneChanges } from './apply-changes'
import { AGENT_OPERATIONS } from './index'
import type { AgentContext, SceneNodes } from './types'

// add_object decides what may stand on a building or a site. An edit that puts a standing object
// there, or gives it another kind, is held to the same answer.

const envelope = (host: 'building' | 'site') => ({
  name: 'Folded shell',
  kind: 'envelope' as const,
  host,
  spans: 'Niveau 0 -> Niveau 1',
  why: 'One continuous shell.',
})
const brief = recordedBrief([envelope('building'), envelope('site')])
const open: AgentContext = { activeLevelId: 'level_0', designBrief: brief }
const closed: AgentContext = { ...open, allowedTransversals: {} }

/** A scripted object standing on the ground floor, as add_object leaves it. */
function standing(name: string, category: string, size: [number, number, number]) {
  const nodes = twoStoreyScene()
  const outcome = addObject(
    nodes,
    {
      parentId: 'level_0',
      name,
      category,
      reason: 'No catalog piece matches it.',
      compiled: compiledBox(size),
    },
    open,
  )
  const id = outcome.changes!.create![0]!.node.id as string
  return { id, nodes: applySceneChanges(nodes, outcome.changes) as SceneNodes }
}

const chair = () => standing('Bergère', 'chair', [0.7, 0.9, 0.7])
const shell = () => standing('Folded shell', 'roof-shell', [12, 6, 8])
const toBuilding = { parentId: 'building_1', transversal: 'envelope' }
const update = (
  { id, nodes }: ReturnType<typeof chair>,
  data: Record<string, unknown>,
  context: AgentContext = open,
) => AGENT_OPERATIONS.update_node(nodes, { id, data }, context)

describe('update_node onto a building or a site', () => {
  test('a chair is refused where the session hosts no transversal, as add_object refuses it', () => {
    for (const parentId of ['building_1', 'site_1'])
      expect(codeOf(() => update(chair(), { parentId, transversal: 'envelope' }, closed))).toBe(
        'transversal_not_allowed_for_trade',
      )
  })

  test('each rule of add_object holds the resulting object', () => {
    expect(codeOf(() => update(chair(), { parentId: 'building_1' }))).toBe('transversal_required')
    expect(codeOf(() => update(chair(), toBuilding))).toBe('transversal_invalid_category')
    expect(codeOf(() => update(shell(), { ...toBuilding, transversal: 'structure' }))).toBe(
      'transversal_not_in_brief',
    )
    expect(codeOf(() => update(shell(), toBuilding, { ...open, designBrief: null }))).toBe(
      'design_brief_required',
    )
    const low = standing('Canopy', 'canopy', [4, 2.4, 2])
    expect(codeOf(() => update(low, toBuilding))).toBe('not_transversal')
    expect(codeOf(() => update(shell(), { transversal: 'envelope' }))).toBe(
      'transversal_wrong_host',
    )
  })

  test('a declared shell moves up, keeps its other edits free, and comes back without its kind', () => {
    const { id, nodes } = shell()
    const up = applySceneChanges(nodes, update({ id, nodes }, toBuilding).changes) as SceneNodes
    expect(up[id]).toMatchObject(toBuilding)
    // Nothing about its host changes: a session that may host none still names or moves it.
    expect(codeOf(() => update({ id, nodes: up }, { name: 'Shell' }, closed))).toBeNull()
    expect(codeOf(() => update({ id, nodes: up }, { transversal: 'structure' }))).toBe(
      'transversal_not_in_brief',
    )
    expect(codeOf(() => update({ id, nodes: up }, { parentId: 'level_0' }))).toBe(
      'transversal_wrong_host',
    )
    const down = update({ id, nodes: up }, { parentId: 'level_0', transversal: null })
    const back = applySceneChanges(up, down.changes)[id] as ItemNode
    expect([back.parentId, back.transversal]).toEqual(['level_0', undefined])
  })

  test('another body where it stands is a rebuild: refused where add_object would refuse it', () => {
    const { id, nodes } = shell()
    const up = applySceneChanges(nodes, update({ id, nodes }, toBuilding).changes) as SceneNodes
    const at = { id, nodes: up }
    const none = { ...closed, designBrief: null }
    expect(codeOf(() => update(at, { scale: [1, 1.2, 1] }, closed))).toBe(
      'transversal_not_allowed_for_trade',
    )
    expect(codeOf(() => update(at, { scale: [1, 0.1, 1] }))).toBe('not_transversal')
    // As add_object's own rebuild, it asks for no brief; the same size again is no rebuild.
    expect(
      codeOf(() => update(at, { scale: [1, 1.2, 1] }, { ...open, designBrief: null })),
    ).toBeNull()
    expect(codeOf(() => update(at, { scale: [1, 1, 1] }, none))).toBeNull()
  })

  test('a catalog piece may stand on the open site, unless the session is held to its floors', () => {
    const planter = ItemNode.parse({
      id: 'item_planter',
      parentId: 'level_0',
      asset: {
        id: 'planter',
        name: 'Planter',
        category: 'outdoor',
        thumbnail: '',
        src: 'asset://planter.glb',
        dimensions: [1, 1, 1],
      },
    }) as AnyNode
    const at = { id: planter.id, nodes: { ...twoStoreyScene(), [planter.id]: planter } }
    expect(codeOf(() => update(at, { parentId: 'site_1' }))).toBeNull()
    expect(codeOf(() => update(at, { parentId: 'site_1' }, closed))).toBe('transversal_required')
    expect(codeOf(() => update(at, { parentId: 'building_1' }))).toBe('transversal_required')
  })
})

describe('the other ways there', () => {
  test('a call of run_batch is refused on its own', () => {
    const { id, nodes } = chair()
    const calls = [{ tool: 'update_node', input: { id, data: toBuilding } }]
    const { result, changes } = AGENT_OPERATIONS.run_batch(
      nodes,
      { calls, onRefusal: 'skip' },
      closed,
    )
    expect(result.calls).toMatchObject([{ code: 'transversal_not_allowed_for_trade' }])
    expect(changes).toBeUndefined()
  })

  test('a copy of a site dome is a second one: mirrored or arrayed, it is asked for again', () => {
    const { id, nodes } = shell()
    const move = { parentId: 'site_1', transversal: 'envelope' }
    const domed = applySceneChanges(nodes, update({ id, nodes }, move).changes) as SceneNodes
    const mirror = (context: AgentContext) =>
      AGENT_OPERATIONS.mirror_nodes(domed, { ids: [id], axis: 'x', axisCoord: 20 }, context)
    const array = (context: AgentContext) =>
      AGENT_OPERATIONS.array_nodes(
        domed,
        { ids: [id], pattern: 'linear', count: 2, step: [20, 0] },
        context,
      )
    for (const copy of [mirror, array]) {
      expect(codeOf(() => copy(closed))).toBe('transversal_not_allowed_for_trade')
      expect(codeOf(() => copy(open))).toBeNull()
    }
  })
})
