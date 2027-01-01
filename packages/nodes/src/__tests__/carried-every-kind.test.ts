import { afterAll, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  collectParticipants,
  groupPlanner,
  ItemNode,
  isCarried,
  LevelNode,
  nodeRegistry,
  registerNode,
} from '@pascal-app/core'
import { applySceneChanges, duplicateNode, moveNode } from '@pascal-app/core/agent-operations'
import { isAgentRefusal } from '@pascal-app/core/agent-tools'
import { builtinPlugin } from '../index'

// An assistant's move and copy, on a server, are what a group carried by hand comes to.

const restore = nodeRegistry._snapshot()
for (const definition of builtinPlugin.nodes ?? [])
  if (!nodeRegistry.get(definition.kind)) registerNode(definition)
afterAll(restore)

type Vec2 = [number, number]
// Square to the lines below: by hand a wall goes no other way.
const by: Vec2 = [0, 10]
const polygon: Vec2[] = [
  [0, 0],
  [4, 0],
  [4, 4],
  [0, 4],
]
const painted = polygon.slice(0, 3)
const context = { activeLevelId: null }

/** What a kind cannot make up by itself, with everything it can keep beside its place. */
const NEEDED: Record<string, object> = {
  zone: { name: 'Room', polygon },
  slab: { polygon, holes: [painted] },
  ceiling: {
    polygon,
    holes: [painted],
    regions: [{ id: 'region_a', polygon: painted, finish: '#ffffff' }],
    children: ['item_lamp'],
  },
  fence: {
    start: [0, 0],
    end: [4, 0],
    path: [
      [0, 0],
      [2, 3],
      [4, 0],
    ],
  },
  lawn: {
    outline: polygon,
    strokes: [{ points: painted, radiusM: 0.5, effect: 'bare', strength: 1 }],
  },
  planting: { outline: polygon, center: undefined, area: undefined },
  wall: { start: [0, 0], end: [4, 0] },
  elevator: { parentId: 'building_a' },
  guide: { url: 'asset://plan' },
  'roof-vent': { type: 'roof-vent', containedIn: 'level_a' },
  element: { containedIn: 'level_a' },
}

function sceneWith(kind: string) {
  const definition = builtinPlugin.nodes.find((one) => one.kind === kind)!
  let defaults = {}
  try {
    defaults = definition.defaults()
  } catch {}
  const node = definition.schema.parse({
    ...defaults,
    parentId: 'level_a',
    ...NEEDED[kind],
  }) as AnyNode
  const lamp = ItemNode.parse({
    id: 'item_lamp',
    parentId: node.id,
    position: [2, -0.3, 2],
    asset: {
      ...{ id: 'lamp', name: 'Lamp', category: 'lighting', thumbnail: '', src: '/lamp.glb' },
      ...{ attachTo: 'ceiling', dimensions: [0.3, 0.3, 0.3] },
    },
  })
  const level = LevelNode.parse({ id: 'level_a', parentId: 'building_a', children: [node.id] })
  const own = node.parentId === level.id ? [] : [node.id]
  if (own.length) level.children = []
  const building = BuildingNode.parse({ id: 'building_a', children: [level.id, ...own] })
  const hosted = 'children' in node && (node.children as string[]).includes(lamp.id) ? [lamp] : []
  const nodes = Object.fromEntries([building, level, node, ...hosted].map((one) => [one.id, one]))
  return { node, nodes: nodes as Record<AnyNodeId, AnyNode> }
}

/** Kinds that never stand on a level by themselves: the storeys, parts of others, and the ground. */
const elsewhere = new Set(
  'site building level element-type stair-segment ramp terrain-break terrain-tile'.split(' '),
)
const kinds = builtinPlugin.nodes.map(({ kind }) => kind).filter((kind) => !elsewhere.has(kind))

/** What a server sends to a tool of its own, or to its host. */
const notMoved = new Set(
  'fence-gate fence-opening elevator unit roof roof-segment stair zone downspout'.split(' '),
)
const notCopied = new Set([
  ...notMoved,
  ...'spawn separator floor-opening rock hedge planting tree lawn guide scan'.split(' '),
])

const refusal = (run: () => unknown): string | null => {
  try {
    run()
    return null
  } catch (error) {
    if (isAgentRefusal(error)) return error.code
    throw error
  }
}
const byHand = (ids: string[], nodes: Record<AnyNodeId, AnyNode>, copies: boolean) =>
  groupPlanner({ ids, levelId: 'level_a', pivot: [0, 0], copies })(nodes, { turn: 0, by }).writes

test.each(kinds)('%s: a server moves what a hand moves', (kind) => {
  const { node, nodes } = sceneWith(kind)
  const why = refusal(() => moveNode(nodes, { id: node.id, by }, context))
  const hand = isCarried(node, 'level_a', nodes) ? byHand([node.id], nodes, false) : []
  expect(why !== null).toBe(notMoved.has(kind))
  if (why) return
  const moved = applySceneChanges(nodes, moveNode(nodes, { id: node.id, by }, context).changes)
  for (const [id, data] of hand) expect(moved[id]).toMatchObject(data as object)
  expect(hand.length).toBeGreaterThan(0)
})

test.each(kinds)('%s: a server copies what a hand copies', (kind) => {
  const { node, nodes } = sceneWith(kind)
  const copyAt = (offset: Vec2) => duplicateNode(nodes, { ids: [node.id], offset }, context)
  const why = refusal(() => copyAt(by))
  expect(why !== null).toBe(notCopied.has(kind))
  if (why) return
  const created = (offset: Vec2) => copyAt(offset).changes.create!.map((one) => one.node)
  const still = created([0, 0])
  const all = { ...nodes, ...Object.fromEntries(still.map((one) => [one.id, one])) }
  const hand = byHand([still[0]!.id], all, true)
  const server = created(by)
  for (const [id, data] of hand)
    expect(server[still.findIndex((one) => one.id === id)]).toMatchObject(data as object)
  expect(hand.length).toBe(collectParticipants([node.id], nodes, 'level_a').length)
})
