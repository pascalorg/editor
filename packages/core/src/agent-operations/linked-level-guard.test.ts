import { describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  BuildingNode,
  ItemNode,
  LevelNode,
  SiteNode,
  WallNode,
  ZoneNode,
} from '../schema'
import { codeOf, compiledBox } from './__fixtures__/transversal-scene'
import { addColumn } from './add-column'
import { addObject } from './add-object'
import { applySceneChanges } from './apply-changes'
import { applyAgentOutcome } from './apply-outcome'
import { createRoom } from './create-room'
import { AGENT_OPERATIONS } from './index'
import { linkedWriteRefusal } from './linked-level-guard'
import type {
  AgentContext,
  AgentOperationOutcome,
  NodeWrite,
  SceneChanges,
  SceneNodes,
} from './types'
import { addWallOpening } from './wall-opening'

// A linked level draws its prototype's content. Content of its own is drawn nowhere until a detach
// doubles it, so no operation writes any onto one.

const context: AgentContext = { activeLevelId: 'level_0' }
const study = [
  [0, 0],
  [6, 0],
  [6, 4],
  [0, 4],
]
const annex = { name: 'Annex', polygon: study.map(([x, z]) => [x! + 6, z!]) }

const after = (nodes: SceneNodes, outcome: AgentOperationOutcome) =>
  applySceneChanges(nodes, outcome.changes) as SceneNodes

/** A 6 × 4 m study on the ground floor, and a second storey linked to it. */
function tower() {
  const base = Object.fromEntries(
    [
      SiteNode.parse({ id: 'site_1', children: ['building_1'] }),
      BuildingNode.parse({ id: 'building_1', parentId: 'site_1', children: ['level_0'] }),
      LevelNode.parse({ id: 'level_0', name: 'Ground', parentId: 'building_1', level: 0 }),
    ].map((node) => [node.id, node]),
  ) as SceneNodes
  const room = after(
    base,
    createRoom(base, { levelId: 'level_0', name: 'Study', polygon: study }, context),
  )
  const linked = AGENT_OPERATIONS.duplicate_level(
    room,
    { levelId: 'level_0', mode: 'linked', count: 1 },
    context,
  )
  const [levelId] = (linked.result as { createdLevelIds: string[] }).createdLevelIds
  return { nodes: after(room, linked), levelId: levelId! }
}

const chair = (id: string, parentId: string) =>
  ItemNode.parse({
    id,
    parentId,
    asset: {
      id: 'chair',
      name: 'Chair',
      category: 'seating',
      thumbnail: '',
      src: 'asset://chair.glb',
      dimensions: [0.5, 1, 0.5],
    },
  })
const withNode = (nodes: SceneNodes, node: AnyNode) =>
  applySceneChanges(nodes, { create: [{ node, parentId: node.parentId! }] }) as SceneNodes

describe('writes onto a linked level', () => {
  const { nodes, levelId } = tower()
  const run = (tool: keyof typeof AGENT_OPERATIONS, input: object, scene = nodes) =>
    (AGENT_OPERATIONS[tool] as (typeof AGENT_OPERATIONS)['create_room'])(
      scene,
      input as never,
      context,
    )

  const writes: [string, () => unknown][] = [
    ['create_room', () => run('create_room', { levelId, ...annex })],
    ['create_rooms', () => run('create_rooms', { levelId, rooms: [annex] })],
    ['add_wall', () => run('add_wall', { levelId, start: [8, 0], end: [8, 4] })],
    ['add_shelf', () => run('add_shelf', { level: levelId, x: 2, z: 2 })],
    ['add_column', () => addColumn(nodes, { level: levelId, x: 2, z: 2 } as never, context)],
    [
      'add_object',
      () =>
        addObject(
          nodes,
          { parentId: levelId, name: 'Totem', reason: 'None', compiled: compiledBox([1, 1, 1]) },
          context,
        ),
    ],
    [
      'a reparent',
      () =>
        run(
          'update_node',
          { id: 'item_chair', data: { parentId: levelId } },
          withNode(nodes, chair('item_chair', 'level_0')),
        ),
    ],
  ]
  for (const [name, write] of writes)
    test(`${name} is refused until the level is detached`, () => {
      expect(codeOf(write)).toBe('level_is_linked')
    })

  test('no host applies what any other operation, such as a plugin’s, puts there', () => {
    const wall = WallNode.parse({ id: 'wall_plugin', start: [8, 0], end: [8, 4] })
    const applied: unknown[] = []
    const host = {
      getNodes: () => nodes,
      applyChanges: (changes: unknown) => applied.push(changes),
      reconcile: () => {},
    }
    const place = (parentId: string) => () =>
      applyAgentOutcome({ result: {}, changes: { create: [{ node: wall, parentId }] } }, host)
    expect(codeOf(place(levelId))).toBe('level_is_linked')
    expect(applied).toEqual([])
    expect(codeOf(place('level_0'))).toBeNull()
    expect(applied).toHaveLength(1)
  })

  test('a call of run_batch is refused on its own', () => {
    const calls = [{ tool: 'add_wall', input: { levelId, start: [8, 0], end: [8, 4] } }]
    const { result, changes } = run('run_batch', { calls, onRefusal: 'skip' })
    expect(result).toMatchObject({ applied: 0, calls: [{ code: 'level_is_linked' }] })
    expect(changes).toBeUndefined()
  })

  test('a door on a wall the linked level hides is refused', () => {
    const wall = WallNode.parse({ id: 'wall_own', parentId: levelId, start: [8, 0], end: [8, 4] })
    const scene = withNode(nodes, wall)
    expect(codeOf(() => addWallOpening(scene, { kind: 'door', wallId: wall.id, t: 0.5 }))).toBe(
      'level_is_linked',
    )
  })

  test('the prototype still takes them, and so does the level once detached', () => {
    expect(codeOf(() => run('create_room', { levelId: 'level_0', ...annex }))).toBeNull()
    const free = after(nodes, run('detach_level_instance', { levelId }))
    const built = after(free, run('create_room', { levelId, ...annex }, free))
    const rooms = Object.values(built).filter(
      (node) => node.type === 'zone' && node.parentId === levelId,
    )
    expect(rooms.map((room) => room.name).sort()).toEqual(['Annex', 'Study'])
    const batch = [
      { tool: 'detach_level_instance', input: { levelId } },
      { tool: 'add_wall', input: { levelId, start: [8, 0], end: [8, 4] } },
    ]
    expect(codeOf(() => run('run_batch', { calls: batch }))).toBeNull()
  })

  test('a level that keeps its own content is not linked over it', () => {
    const free = after(nodes, run('detach_level_instance', { levelId }))
    const instanceOf = { prototypeLevelId: 'level_0', rotationDeg: 0, mirrorAxis: 'none' }
    expect(codeOf(() => run('update_node', { id: levelId, data: { instanceOf } }, free))).toBe(
      'linked_level_own_content',
    )
  })

  test('a link that no longer resolves cannot be detached, so its level stays writable', () => {
    const broken = {
      ...nodes,
      [levelId]: {
        ...nodes[levelId],
        instanceOf: { prototypeLevelId: 'level_gone', rotationDeg: 0, mirrorAxis: 'none' },
      } as AnyNode,
    }
    expect(codeOf(() => run('create_room', { levelId, ...annex }, broken))).toBeNull()

    // The link may come back only once that content is gone.
    const own = after(broken, run('create_room', { levelId, ...annex }, broken))
    const instanceOf = { prototypeLevelId: 'level_0', rotationDeg: 0, mirrorAxis: 'none' }
    const repair = { id: levelId, data: { instanceOf } }
    expect(codeOf(() => run('update_node', repair, own))).toBe('linked_level_own_content')
    expect(codeOf(() => run('update_node', repair, broken))).toBeNull()
    const gone = LevelNode.parse({ id: 'level_gone', parentId: 'building_1', level: 5 })
    const bringBack = { result: {}, changes: { create: [{ node: gone, parentId: 'building_1' }] } }
    const applyTo = (scene: SceneNodes) => () =>
      applyAgentOutcome(bringBack, {
        getNodes: () => scene,
        applyChanges: () => {},
        reconcile: () => {},
      })
    expect(codeOf(applyTo(own))).toBe('linked_level_own_content')
    expect(codeOf(applyTo(broken))).toBeNull()
  })

  describe('a level C linked to a level B whose own link is broken', () => {
    const link = (prototypeLevelId: string) => ({
      prototypeLevelId,
      rotationDeg: 0,
      mirrorAxis: 'none' as const,
    })
    /** C follows B, which follows a level that is gone; C takes a room meanwhile. */
    const chain = (filled = true) => {
      const base = { ...nodes, [levelId]: { ...nodes[levelId], instanceOf: link('level_c') } }
      const c = LevelNode.parse({
        id: 'level_c',
        parentId: 'building_1',
        level: 2,
        instanceOf: link('level_gone'),
      })
      const broken = withNode(base as SceneNodes, c)
      return filled ? after(broken, run('create_room', { levelId, ...annex }, broken)) : broken
    }
    const applyTo = (scene: SceneNodes, changes: SceneChanges) => () =>
      applyAgentOutcome(
        { result: {}, changes },
        { getNodes: () => scene, applyChanges: () => {}, reconcile: () => {} },
      )
    const mends: [string, (scene: SceneNodes) => unknown][] = [
      [
        'mending B',
        (scene) =>
          run('update_node', { id: 'level_c', data: { instanceOf: link('level_0') } }, scene),
      ],
      [
        'making B a level of its own',
        (scene) => run('update_node', { id: 'level_c', data: { instanceOf: null } }, scene),
      ],
      [
        'bringing back the level B follows',
        (scene) =>
          applyTo(scene, {
            create: [
              {
                node: LevelNode.parse({ id: 'level_gone', level: 5 }),
                parentId: 'building_1',
              },
            ],
          })(),
      ],
    ]
    for (const [name, mend] of mends)
      test(`${name} is refused while C holds content of its own`, () => {
        expect(codeOf(() => mend(chain()))).toBe('linked_level_own_content')
        expect(codeOf(() => mend(chain(false)))).toBeNull()
      })

    test('a longer chain is followed to its end', () => {
      const d = LevelNode.parse({
        id: 'level_d',
        parentId: 'building_1',
        level: 3,
        instanceOf: link(levelId),
      })
      const scene = withNode(chain(false), d)
      const filled = after(scene, run('create_room', { levelId: 'level_d', ...annex }, scene))
      expect(codeOf(() => mends[0]![1](filled))).toBe('linked_level_own_content')
    })

    test('a level written over as a linked one keeps what stands on it', () => {
      const scene = chain()
      const over = { ...scene[levelId], instanceOf: link('level_0'), children: [] } as AnyNode
      const create = [{ node: over, parentId: 'building_1' }]
      expect(codeOf(applyTo(scene, { create }))).toBe('linked_level_own_content')
    })

    test('deleted and made again, C holds what its new list names', () => {
      const scene = chain()
      const c = scene[levelId] as LevelNode
      const own = c.children[0]!
      const foreign = (scene.level_0 as LevelNode).children[0]!
      const mend = { op: 'update', id: 'level_c', data: { instanceOf: link('level_0') } } as const
      const remade = (children: string[], ...rest: NodeWrite[]) =>
        linkedWriteRefusal(scene, [
          { op: 'delete', id: levelId },
          { op: 'create', node: { ...c, children } as AnyNode, parentId: 'building_1' },
          ...rest,
        ])
      expect(remade([own], mend)).toMatchObject({
        code: 'linked_level_own_content',
        details: { levelId, nodeIds: [own] },
      })
      expect(remade([foreign], mend)?.details.nodeIds).toEqual([foreign])
      expect(remade([own, 'wall_gone'], mend, { op: 'delete', id: own })).toBeNull()
      expect(remade([], mend)).toBeNull()
      expect(remade([own])).toBeNull()
    })

    test('a list of children written onto a linked level is content put there', () => {
      const wall = (nodes.level_0 as LevelNode).children[0]!
      const update = [{ id: levelId, data: { children: [wall] } as Partial<AnyNode> }]
      expect(codeOf(applyTo(nodes, { update }))).toBe('linked_level_own_content')
    })

    test('emptied or detached in the same edit, C lets B be mended', () => {
      const scene = chain()
      const own = (scene[levelId] as LevelNode).children
      const mend = { id: 'level_c', data: { instanceOf: link('level_0') } }
      expect(codeOf(applyTo(scene, { update: [mend], delete: [...own] }))).toBeNull()
      const free = { id: levelId, data: { instanceOf: undefined } }
      expect(codeOf(applyTo(scene, { update: [mend, free] }))).toBeNull()
    })
  })

  test('verify_scene names what a linked level already hides', () => {
    const verify = (scene: SceneNodes) =>
      run('verify_scene', {}, scene).result as unknown as {
        valid: boolean
        issues: { type: string; nodeIds?: string[] }[]
      }
    const found = (scene: SceneNodes) =>
      verify(scene).issues.filter((issue) => issue.type === 'linked_level_own_content')
    expect(found(nodes)).toEqual([])
    const zone = ZoneNode.parse({
      id: 'zone_hidden',
      parentId: levelId,
      name: 'Annex',
      polygon: annex.polygon as [number, number][],
    })
    const hidden = withNode(nodes, zone)
    expect(verify(hidden).valid).toBe(false)
    expect(found(hidden)).toMatchObject([{ levelId, nodeIds: ['zone_hidden'] }])
    const summary = run('get_level_summary', { levelId }, hidden).result as unknown as {
      linkedNote: string
    }
    expect(summary.linkedNote).toContain('hides 1 node of its own')
    expect(codeOf(() => run('delete_node', { id: 'zone_hidden' }, hidden))).toBeNull()
  })
})
