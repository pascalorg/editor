import { describe, expect, test } from 'bun:test'
import {
  captureRegistryVersions,
  createAgentHost,
  type DetachedScene,
  effectIds,
  isEmptyScenePatch,
  openDetachedScene,
} from '../runtime'
import { snapshotOf } from '../runtime/__fixtures__/live-scene'
import { type AnyNode, type AnyNodeId, ItemNode, LevelNode, WallNode } from '../schema'
import { codeOf, twoStoreyScene } from './__fixtures__/transversal-scene'
import type { AgentContext, AgentOperation, SceneChanges, SceneNodes } from './types'

// A plugin's operation knows none of the placement rules. Whatever it writes, at once or after the
// host has reconciled, is held to them, and a refused call leaves nothing behind.

const closed: AgentContext = { activeLevelId: 'level_0', allowedTransversals: {} }

/** Two storeys, and a third linked to the ground floor. */
function tower(): SceneNodes {
  const nodes = twoStoreyScene() as Record<string, AnyNode>
  const linked = LevelNode.parse({
    id: 'level_2',
    parentId: 'building_1',
    level: 2,
    instanceOf: { prototypeLevelId: 'level_0' },
  })
  const building = nodes.building_1 as Extract<AnyNode, { type: 'building' }>
  return {
    ...nodes,
    building_1: { ...building, children: [...building.children, linked.id] },
    [linked.id]: linked,
  }
}

const open = (nodes = tower()): DetachedScene =>
  openDetachedScene(snapshotOf({ nodes, rootNodeIds: ['site_1' as AnyNodeId] }), {
    base: { kind: 'authority', seq: 1 },
    context: {
      activeLevelId: null,
      selection: [],
      units: 'metric',
      catalogVersion: 'test',
      registryVersions: captureRegistryVersions(),
    },
    ids: effectIds('plugin'),
  })

const wallOn = (id: string, parentId: string): SceneChanges => ({
  create: [{ node: WallNode.parse({ id, start: [8, 0], end: [8, 4] }), parentId }],
})
const shell = (parentId: string, transversal?: 'envelope'): SceneChanges => ({
  create: [
    {
      parentId,
      node: ItemNode.parse({
        id: 'item_shell',
        name: 'Folded shell',
        ...(transversal ? { transversal } : {}),
        asset: {
          id: 'shell',
          name: 'Folded shell',
          category: 'roof-shell',
          thumbnail: '',
          src: 'asset://shell.glb',
          dimensions: [12, 6, 8],
        },
      }),
    },
  ],
})
const plugin =
  (changes: SceneChanges | undefined, late?: SceneChanges): AgentOperation<object> =>
  () => ({
    result: { ok: true },
    ...(changes && { changes }),
    ...(late && { afterReconcile: () => ({ result: { late: true }, changes: late }) }),
  })

describe('what a plugin’s operation writes', () => {
  const refused: [string, SceneChanges | undefined, SceneChanges | undefined, string][] = [
    ['a wall on a linked level', wallOn('wall_a', 'level_2'), undefined, 'level_is_linked'],
    [
      'such a wall written after the reconcile',
      wallOn('wall_a', 'level_0'),
      wallOn('wall_b', 'level_2'),
      'level_is_linked',
    ],
    [
      'an envelope where the session hosts none',
      shell('building_1', 'envelope'),
      undefined,
      'transversal_not_allowed_for_trade',
    ],
    [
      'such an envelope written after the reconcile',
      wallOn('wall_a', 'level_0'),
      shell('building_1', 'envelope'),
      'transversal_not_allowed_for_trade',
    ],
    [
      'an object it creates on a floor and moves to the building at once',
      {
        ...shell('level_0'),
        update: [
          {
            id: 'item_shell',
            data: { parentId: 'building_1', transversal: 'envelope' } as Partial<AnyNode>,
          },
        ],
      },
      undefined,
      'transversal_not_allowed_for_trade',
    ],
    [
      'an object moved to the site after the reconcile',
      shell('level_0'),
      {
        update: [
          {
            id: 'item_shell',
            data: { parentId: 'site_1', transversal: 'envelope' } as Partial<AnyNode>,
          },
        ],
      },
      'transversal_not_allowed_for_trade',
    ],
  ]
  for (const [name, changes, late, code] of refused)
    test(`${name} is refused, and the whole call taken back`, () => {
      const scene = open()
      const before = scene.store.getState().nodes
      expect(codeOf(() => scene.execute(plugin(changes, late), {}, closed))).toBe(code)
      expect(scene.store.getState().nodes).toEqual(before)
      expect(isEmptyScenePatch(scene.patch())).toBe(true)
      // The scene takes the next call as if that one had never run.
      const next = plugin(wallOn('wall_a', 'level_0'), wallOn('wall_c', 'level_1'))
      expect(scene.execute(next, {}, closed)).toEqual({ late: true })
      const nodes = scene.store.getState().nodes as SceneNodes
      expect([nodes.wall_a?.parentId, nodes.wall_c?.parentId]).toEqual(['level_0', 'level_1'])
      scene.dispose()
    })

  test('a host lent out alone takes a throwing call back too', () => {
    const scene = open()
    const host = createAgentHost(scene)
    const before = scene.store.getState().nodes
    let applied = false
    expect(() =>
      host.atomically?.(() => {
        host.applyChanges(wallOn('wall_a', 'level_0'))
        applied = 'wall_a' in scene.store.getState().nodes
        throw new RangeError()
      }),
    ).toThrow(RangeError)
    expect(applied).toBe(true)
    expect(scene.store.getState().nodes).toEqual(before)
    scene.dispose()
  })

  test('an envelope the session permits stands, at once or after the reconcile', () => {
    const permits: AgentContext = {
      activeLevelId: 'level_0',
      allowedTransversals: { building: ['envelope'] },
    }
    const up = shell('building_1', 'envelope')
    for (const call of [plugin(up), plugin(wallOn('wall_a', 'level_0'), up)]) {
      const scene = open()
      expect(codeOf(() => scene.execute(call, {}, permits))).toBeNull()
      expect((scene.store.getState().nodes as SceneNodes).item_shell?.parentId).toBe('building_1')
      scene.dispose()
    }
  })
})
