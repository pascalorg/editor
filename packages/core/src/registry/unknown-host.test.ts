import { afterEach, beforeEach, expect, test } from 'bun:test'
import { duplicateNode } from '../agent-operations/duplicate-node'
import { moveNode } from '../agent-operations/move-node'
import { FAMILY_VERSIONS } from '../ingress/family-versions'
import { normalizeScene } from '../ingress/normalize-scene'
import { resolveAll, settleIntentGraph } from '../intent/graph'
import { frame } from '../procedural-items/spatial'
import { BuildingNode, DoorNode, ItemNode, LevelNode, SiteNode } from '../schema'
import type { AnyNode, AnyNodeId } from '../schema/types'
import { loadPlugin, nodeRegistry } from './registry'
import type { Plugin } from './types'
import { validateElementRelations } from './validate-relations'

const pane = { id: 'pane_a', type: 'test:pane', parentId: 'level_a', visible: true, metadata: {} }
const glazed: Plugin = {
  id: 'test:glazed',
  apiVersion: 1,
  kinds: {
    'test:pane': {
      surfaceHost: {
        features: () => ['a'],
        evaluate: (_node, _face, u, v) => frame([u, v, 0], [Math.PI / 2, 0, 0]),
        opening: { features: () => ['a'] },
      },
    },
  },
}

let restore: () => void
beforeEach(() => {
  restore = nodeRegistry._snapshot()
  nodeRegistry._reset()
})
afterEach(() => restore())

const door = DoorNode.parse({
  id: 'door_a',
  parentId: pane.id,
  containedIn: 'level_a',
  position: [1, 1.05, 0],
  hostedBy: { hostId: pane.id, surfaceId: 'a', cutMode: 'through' },
  surfaceBinding: { target: pane.id, feature: 'a', u: 1, v: 1.05, pose: 'normal' },
}) as AnyNode
const site = SiteNode.parse({ id: 'site_a', children: ['building_a'] })
const building = BuildingNode.parse({
  id: 'building_a',
  parentId: site.id,
  children: ['level_a'],
})
const level = LevelNode.parse({ id: 'level_a', parentId: building.id, children: [pane.id] })
const record = (...nodes: unknown[]) =>
  Object.fromEntries(nodes.map((node) => [(node as AnyNode).id, node])) as Record<
    AnyNodeId,
    AnyNode
  >
const attached = {
  nodes: record(site, building, level, { ...pane, children: [door.id] }, door),
  rootNodeIds: [site.id] as AnyNodeId[],
  familyVersions: { ...FAMILY_VERSIONS },
}
const held = {
  ...attached,
  nodes: record(site, building, level, { ...pane, children: [] }),
  quarantine: {
    nodes: { [door.id]: door },
    versions: { [door.id]: FAMILY_VERSIONS.door! },
    links: { [door.id]: { parentId: pane.id, index: 0 } },
    rootNodeIds: [],
  },
}

for (const storedGraph of [undefined, 'repair', 'inspect'] as const) {
  test(`a door held for want of its plugin stays held (${storedGraph ?? 'live'})`, () => {
    const { scene } = normalizeScene(structuredClone(held) as never, {
      storedGraph,
      strict: false,
    })
    expect(Object.keys(scene.quarantine?.nodes ?? {})).toEqual([door.id])
    expect(resolveAll(scene.nodes as never)).not.toHaveProperty(door.id)
  })

  test(`a door on a plugin's face stays as it was stored without it (${storedGraph ?? 'live'})`, () => {
    const { scene } = normalizeScene(structuredClone(attached) as never, {
      storedGraph,
      strict: false,
    })
    expect(scene.quarantine).toBeUndefined()
    expect(resolveAll(scene.nodes as never)[door.id as never] as unknown).toEqual(door)
  })
}

test('its plugin brings a held door back', async () => {
  await loadPlugin(glazed)
  const { scene } = normalizeScene(structuredClone(held) as never, { strict: false })
  expect(scene.quarantine).toBeUndefined()
  expect(scene.nodes[door.id]).toMatchObject({ parentId: pane.id })
})

test('a scene handed in puts nothing new on the face of an unknown host', () => {
  const { roof: _, ...older } = FAMILY_VERSIONS
  const draft = { ...structuredClone(attached), familyVersions: older }
  expect(() => normalizeScene(draft as never, { strict: true })).toThrow('surface')
})

const get = (nodes: Record<string, AnyNode>) => (id: string) => nodes[id]

test('an edit keeps an unknown attachment, and neither makes nor changes one', () => {
  const read = get(attached.nodes)
  const edited = { ...door, name: 'Entry' } as AnyNode
  expect(() => validateElementRelations(edited, read, undefined, door)).not.toThrow()
  const moved = { ...door, hostedBy: { ...door.hostedBy!, surfaceId: 'b' } } as AnyNode
  for (const [node, before] of [
    [door, undefined],
    [moved, door],
  ] as const)
    expect(() => validateElementRelations(node, read, undefined, before)).toThrow('surface')
})

test('a thing bound to an unknown host keeps its place when either changes, and none is bound', () => {
  const lamp = ItemNode.parse({
    id: 'item_a',
    parentId: level.id,
    position: [2, 1, 0],
    surfaceBinding: { target: pane.id, feature: 'a', u: 2, v: 1, pose: 'normal' },
    asset: {
      id: 'lamp',
      name: 'Lamp',
      category: 'light',
      thumbnail: '',
      src: '/lamp.glb',
      dimensions: [0.2, 0.2, 0.2],
    },
  }) as AnyNode
  const nodes = record(site, building, level, pane, lamp)
  const settle = (next: AnyNode, before = nodes) =>
    settleIntentGraph(before, { ...before, [next.id]: next }, [next.id]).nodes[lamp.id]
  expect(settle({ ...pane, name: 'Glass' } as unknown as AnyNode)).toEqual(lamp)
  expect(settle({ ...lamp, name: 'Sconce' } as AnyNode)).toEqual({
    ...lamp,
    name: 'Sconce',
  } as AnyNode)
  const { [lamp.id]: _, ...without } = nodes
  expect(() => settle(lamp, without as typeof nodes)).toThrow('Invalid binding target')
})

const context = { activeLevelId: level.id }
const plain = { ...pane, position: [1, 0.2, 2], rotation: [0, 0.5, 0] }

test('an agent moves a plugin object only where its kind says it stands', async () => {
  // Its position says nothing of what it draws: this one is painted where its strokes are.
  const painted = { ...plain, strokes: [{ points: [[2, 0]] }] }
  const kept = () => {
    for (const node of [plain, painted, { ...plain, otherId: level.id }, pane]) {
      const nodes = record(site, building, level, node)
      const { create } = duplicateNode(nodes, { ids: [pane.id] }, context).changes!
      expect(create![0]!.node).toEqual({ ...node, id: create![0]!.node.id } as never)
      expect(() => moveNode(nodes, { id: pane.id, by: [1, 0] }, context)).toThrow('no seat')
      expect(() => duplicateNode(nodes, { ids: [pane.id], offset: [6, 0] }, context)).toThrow(
        'no seat',
      )
    }
  }
  kept()
  await loadPlugin(glazed)
  kept()
  const place = { points: ['position', 'strokes[].points[]'] }
  nodeRegistry._reset()
  await loadPlugin({ ...glazed, kinds: { 'test:pane': { place } } })
  const nodes = record(site, building, level, painted)
  expect(moveNode(nodes, { id: pane.id, by: [1, 0] }, context).changes!.update).toEqual([
    { id: pane.id, data: { position: [2, 0.2, 2], strokes: [{ points: [[3, 0]] }] } },
  ] as never)
})

test('an agent turns nothing that stores no turn, and says so', () => {
  const segment = { ...pane, id: 'rseg_a', type: 'roof-segment', position: [0, 0, 0], rotation: 0 }
  const piece = { ...pane, parentId: segment.id, position: [1, 0, 1] }
  const turn = (node: object) =>
    moveNode(
      record(site, building, level, segment, node),
      { id: pane.id, by: [1, 0], rotation: 90 },
      context,
    ).changes!.update![0]!.data
  for (const node of [piece, { ...piece, rotation: null }])
    expect(() => turn(node)).toThrow('stores no turn')
  expect(turn({ ...piece, rotation: 0 })).toEqual({
    position: [2, 0, 1],
    rotation: Math.PI / 2,
  } as never)
})

test('a definition says nothing its plugin leaves out of what it declares', async () => {
  const nodes = [
    {
      kind: 'test:pane',
      schemaVersion: 1,
      schema: LevelNode,
      capabilities: { deletable: true, duplicable: false },
    },
  ]
  await expect(loadPlugin({ ...glazed, nodes } as unknown as Plugin)).rejects.toThrow('duplicable')
  await expect(
    loadPlugin({ ...glazed, kinds: {}, nodes: [{ ...nodes[0], capabilities: {} }] } as never),
  ).rejects.toThrow('test:pane')
})
