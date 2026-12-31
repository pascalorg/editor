import { describe, expect, test } from 'bun:test'
import { twoRooms } from '../agent-operations/__fixtures__/dressing-scenes'
import { AGENT_OPERATIONS } from '../agent-operations/index'
import { type AnyNode, type AnyNodeId, BuildingNode, ItemNode, LevelNode } from '../schema'
import { snapshotOf } from './__fixtures__/live-scene'
import {
  applyPatchWithDependencies,
  captureRegistryVersions,
  createSceneEnvironment,
  createSceneStore,
  effectIds,
  loadCanonicalSnapshot,
  openDetachedScene,
  type SceneSnapshot,
  type SceneStore,
  sceneDocumentOf,
} from './index'

/**
 * What an authoring operation planned on a copy of the scene depends on: an edit elsewhere lands
 * beside it, one that changes what it was decided from makes it conflict.
 */

const context = () => ({
  activeLevelId: null,
  selection: [],
  units: 'metric' as const,
  catalogVersion: 'test',
  registryVersions: captureRegistryVersions(),
})

function plan(base: SceneSnapshot, tool: keyof typeof AGENT_OPERATIONS, input: object) {
  const scene = openDetachedScene(base, {
    base: { kind: 'authority', seq: 1 },
    context: context(),
    ids: effectIds('effect'),
  })
  scene.execute(AGENT_OPERATIONS[tool], input as never, { activeLevelId: null })
  const patch = scene.patch()
  const dependencies = scene.dependencies()
  return {
    patch,
    dependencies,
    /** The plan applied after `edit`, a person's own through the editor's actions. */
    after(edit: (store: SceneStore) => void) {
      const store = createSceneStore(createSceneEnvironment('person'))
      loadCanonicalSnapshot(store, base)
      edit(store)
      return applyPatchWithDependencies(sceneDocumentOf(store), patch, dependencies, base)
    },
  }
}

/** The scene with the ceilings and floors its walls make, as a saved one holds them. */
function settledRooms(): SceneSnapshot {
  const scene = openDetachedScene(
    snapshotOf(
      twoRooms({
        extra: [LevelNode.parse({ id: 'level_up', level: 1, parentId: 'building_main' })],
      }),
    ),
    {
      base: { kind: 'authority', seq: 0 },
      context: context(),
      ids: effectIds('settle'),
    },
  )
  scene.reconcile(scene.store.getState().nodes, { allLevels: true })
  return sceneDocumentOf(scene.store)
}

const item = (id: string, x: number, lights = 0) =>
  ItemNode.parse({
    id,
    position: [x, 0, 1],
    asset: {
      id: `asset_${id}`,
      name: id,
      category: lights ? 'lighting' : 'furniture',
      thumbnail: '',
      src: 'asset://item.glb',
      dimensions: [0.3, 0.5, 0.3],
      ...(lights
        ? {
            interactive: {
              controls: [],
              effects: Array.from({ length: lights }, () => ({
                kind: 'light',
                intensityRange: [0, 1],
              })),
            },
          }
        : {}),
    },
  })

describe('dressing a room beside other edits', () => {
  const DRESSINGS = [
    [
      'set_wall_trim',
      { kind: 'skirting', wallIds: ['wall_w'], faces: 'both', finish: 'library:preset-white' },
    ],
    [
      'dress_room',
      {
        zoneIds: ['zone_salon'],
        wallFinish: 'library:preset-white',
        layers: [{ kind: 'skirting' }, { kind: 'crown' }],
      },
    ],
    [
      'dress_room',
      {
        zoneIds: ['zone_salon'],
        wallFinish: 'library:preset-white',
        ceilingFinish: 'library:preset-white',
        ceilingMedallion: { enabled: true, style: 'moulure-anneaux', diameter: 0.6 },
        layers: [{ kind: 'skirting' }, { kind: 'wainscot', finish: 'library:preset-softwhite' }],
      },
    ],
  ] as const

  test.each(DRESSINGS)('%s reads only what it dresses', (tool, input) => {
    const planned = plan(settledRooms(), tool, input)
    expect(planned.patch.nodeUpdates.map(({ id }) => id)).toContain('wall_w' as AnyNodeId)
    expect(
      planned.dependencies.filter((read) => read.kind === 'query' && read.predicate === null),
    ).toEqual([])
    // A painted band is measured on its storey's wall heights; nothing upstairs has a say.
    const bands = JSON.stringify(input).includes('wainscot')
    const applied = planned.after((store) =>
      store
        .getState()
        .createNode(item('item_theirs', 1), (bands ? 'level_up' : 'level_0') as AnyNodeId),
    )
    expect(applied).toMatchObject({ ok: true })
    if (applied.ok)
      expect(applied.next.nodes['wall_w' as AnyNodeId]).toMatchObject({
        skirting: { enabled: true },
      })
  })

  test('a trim is written beside a new name for its wall', () => {
    const applied = plan(settledRooms(), 'set_wall_trim', {
      kind: 'skirting',
      wallIds: ['wall_w'],
      faces: 'both',
    }).after((store) => store.getState().updateNode('wall_w' as AnyNodeId, { name: 'West' }))
    expect(applied).toMatchObject({ ok: true })
    if (applied.ok)
      expect(applied.next.nodes['wall_w' as AnyNodeId]).toMatchObject({
        name: 'West',
        skirting: { enabled: true },
      })
  })

  test.each(DRESSINGS)('%s conflicts with an edit of a face it dresses', (tool, input) => {
    const planned = plan(settledRooms(), tool, input)
    const applied = planned.after((store) =>
      store.getState().updateNode(
        'wall_w' as AnyNodeId,
        {
          skirting: { enabled: true, height: 0.3, sides: 'both' },
        } as Partial<AnyNode>,
      ),
    )
    expect(applied.ok).toBe(false)
  })
})

describe('an edit that takes lights beside other edits', () => {
  /** 20 lights: five in the lamp the edit hides, a quarter of them. */
  const lit = () => {
    const nodes: AnyNode[] = [
      BuildingNode.parse({ id: 'building_a', children: ['level_a', 'level_b'] }),
      LevelNode.parse({ id: 'level_a', level: 0, parentId: 'building_a' }),
      LevelNode.parse({ id: 'level_b', level: 1, parentId: 'building_a' }),
      item('item_chair', 9),
      ...['item_gone', 'item_x', 'item_y', 'item_z'].map((id, at) => item(id, at, 5)),
    ]
    for (const node of nodes.slice(3)) node.parentId = 'level_a'
    ;(nodes[1] as LevelNode).children = nodes.slice(3).map((node) => node.id) as never
    return snapshotOf({
      nodes: Object.fromEntries(nodes.map((node) => [node.id, node])),
      rootNodeIds: ['building_a'],
    })
  }
  const gone = () => plan(lit(), 'update_node', { id: 'item_gone', data: { visible: false } })

  test('conflicts once the lights left make it a cut to acknowledge', () => {
    const applied = gone().after((store) =>
      store.getState().deleteNodes(['item_x', 'item_y'] as AnyNodeId[]),
    )
    expect(applied.ok).toBe(false)
  })

  test('conflicts when the storey it takes them from is shown on another meanwhile', () => {
    const applied = gone().after((store) =>
      store.getState().updateNode(
        'level_b' as AnyNodeId,
        {
          instanceOf: { prototypeLevelId: 'level_a', rotationDeg: 0, mirrorAxis: 'none' },
        } as Partial<AnyNode>,
      ),
    )
    expect(applied.ok).toBe(false)
  })

  test('lands beside an edit that leaves the lights as they were', () => {
    const applied = gone().after((store) => {
      store.getState().createNode(item('item_theirs', 6), 'level_a' as AnyNodeId)
      store.getState().updateNode('item_x' as AnyNodeId, { position: [3, 0, 3] })
      store.getState().updateNode('item_chair' as AnyNodeId, { name: 'Chair' })
    })
    expect(applied).toMatchObject({ ok: true })
  })

  test('an edit that takes no light depends on none', () => {
    const planned = plan(lit(), 'update_node', { id: 'item_chair', data: { visible: false } })
    const applied = planned.after((store) =>
      store.getState().deleteNodes(['item_x', 'item_y', 'item_z'] as AnyNodeId[]),
    )
    expect(applied).toMatchObject({ ok: true })
  })

  test('an acknowledged cut stands whatever the lights left', () => {
    const planned = plan(lit(), 'update_node', {
      id: 'item_gone',
      data: { visible: false },
      acknowledge: ['light_sources_cut'],
    })
    const applied = planned.after((store) =>
      store.getState().deleteNodes(['item_x', 'item_y'] as AnyNodeId[]),
    )
    expect(applied).toMatchObject({ ok: true })
  })

  test.each([0, 1, 4])(
    'hiding a linked storey with %i initial prototype lights conflicts when lights are added to its prototype',
    (initialLights) => {
      const protoItems = initialLights > 0 ? [item('item_init', 1, initialLights)] : []
      for (const node of protoItems) node.parentId = 'level_proto'
      const nodes: AnyNode[] = [
        BuildingNode.parse({
          id: 'building_a',
          children: ['level_proto', 'level_copy', 'level_other'],
        }),
        LevelNode.parse({
          id: 'level_proto',
          level: 0,
          parentId: 'building_a',
          children: protoItems.map((n) => n.id),
        }),
        LevelNode.parse({
          id: 'level_copy',
          level: 1,
          parentId: 'building_a',
          instanceOf: { prototypeLevelId: 'level_proto', rotationDeg: 0, mirrorAxis: 'none' },
        }),
        LevelNode.parse({ id: 'level_other', level: 2, parentId: 'building_a' }),
        ...protoItems,
      ]
      const base = snapshotOf({
        nodes: Object.fromEntries(nodes.map((node) => [node.id, node])),
        rootNodeIds: ['building_a'],
      })
      const planned = plan(base, 'update_node', { id: 'level_copy', data: { visible: false } })
      const concurrent = planned.after((store) =>
        store.getState().createNode(item('item_added', 2, 10), 'level_proto' as AnyNodeId),
      )
      expect(concurrent.ok).toBe(false)

      // An unrelated edit on another storey still lands cleanly beside hiding the linked copy.
      const unrelated = planned.after((store) =>
        store.getState().createNode(item('item_chair_up', 3, 0), 'level_other' as AnyNodeId),
      )
      expect(unrelated).toMatchObject({ ok: true })
    },
  )
})
