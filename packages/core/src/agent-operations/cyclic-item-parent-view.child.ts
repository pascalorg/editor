/**
 * Product path for an interior view of a scene whose items parent each other.
 * Prints one JSON line and exits when planning returns. A parent cycle makes
 * the vulnerable planner run without returning.
 */

import { normalizeIncomingNode, normalizeScene } from '../ingress/normalize-scene'
import { queryNodes } from '../runtime/node-queries'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  ItemNode,
  LevelNode,
  SiteNode,
  WallNode,
  ZoneNode,
} from '../schema'
import { createSceneEnvironment } from '../store/scene-environment'
import { createSceneStore } from '../store/use-scene'
import { sceneViewPlan } from './scene-view'
import { verifyScene } from './verify-scene'

type Graph = { nodes: Record<string, AnyNode>; rootNodeIds: AnyNodeId[]; zoneId: string }

const asset = (id: string) => ({
  id,
  category: 'furniture',
  name: id,
  thumbnail: '',
  src: `/items/${id}/model.glb`,
  dimensions: [0.6, 1.2, 0.6] as [number, number, number],
})

function roomGraph(items: AnyNode[], tag: string): Graph {
  const siteId = `site_${tag}`
  const buildingId = `building_${tag}`
  const levelId = `level_${tag}`
  const zoneId = `zone_${tag}`
  const walls = (
    [
      [
        [0, 0],
        [8, 0],
      ],
      [
        [8, 0],
        [8, 6],
      ],
      [
        [8, 6],
        [0, 6],
      ],
      [
        [0, 6],
        [0, 0],
      ],
    ] as [number, number][][]
  ).map(([start, end], index) =>
    WallNode.parse({ id: `wall_${tag}_${index}`, parentId: levelId, start, end }),
  )
  const zone = ZoneNode.parse({
    id: zoneId,
    parentId: levelId,
    name: 'Room',
    polygon: [
      [1, 1],
      [5, 1],
      [5, 4],
      [1, 4],
    ],
  })
  const site = SiteNode.parse({ id: siteId, children: [buildingId] })
  const building = BuildingNode.parse({
    id: buildingId,
    parentId: siteId,
    children: [levelId],
  })
  const level = LevelNode.parse({
    id: levelId,
    parentId: buildingId,
    level: 0,
    height: 3,
    children: [...walls.map((wall) => wall.id), zone.id, items[0]!.id],
  })
  const nodes = Object.fromEntries(
    [site, building, level, ...walls, zone, ...items].map((node) => [node.id, node]),
  ) as Record<string, AnyNode>
  // No parentless root: normalization then keeps nodes it cannot reach from a root,
  // including two items whose parents are only each other.
  return { nodes, rootNodeIds: [], zoneId }
}

/** Two items whose parent fields point at each other, listed from the room's floor. */
function mutualParents(): Graph {
  const a = ItemNode.parse({
    id: 'item_cycle_a',
    parentId: 'item_cycle_b',
    name: 'A',
    children: ['item_cycle_b'],
    asset: asset('item_cycle_a'),
  })
  const b = ItemNode.parse({
    id: 'item_cycle_b',
    parentId: 'item_cycle_a',
    name: 'B',
    children: ['item_cycle_a'],
    asset: asset('item_cycle_b'),
  })
  return roomGraph([a, b], 'mutual')
}

/** One item whose parent is itself. */
function selfParent(): Graph {
  const item = ItemNode.parse({
    id: 'item_cycle_self',
    parentId: 'item_cycle_self',
    name: 'Self',
    children: ['item_cycle_self'],
    asset: asset('item_cycle_self'),
  })
  return roomGraph([item], 'self')
}

/** The same room with an item that stands on the floor: planning this must return. */
function acyclic(): Graph {
  const item = ItemNode.parse({
    id: 'item_cycle_floor',
    parentId: 'level_plain',
    name: 'Chair',
    asset: asset('item_cycle_floor'),
  })
  return roomGraph([item], 'plain')
}

function itemParentCycle(nodes: Readonly<Record<string, AnyNode>>): boolean {
  const items = queryNodes(nodes, { type: 'item' })
  const byId = new Map(items.map((node) => [node.id, node]))
  for (const item of items) {
    const seen = new Set<string>()
    let parent = byId.get(item.parentId ?? '')
    while (parent?.type === 'item') {
      if (seen.has(parent.id)) return true
      seen.add(parent.id)
      parent = byId.get(parent.parentId ?? '')
    }
  }
  return false
}

/**
 * The save_scene graph argument: strict normalization, then each node parsed
 * again, then a JSON round trip as the scene store serializes it.
 */
function acceptGraph(graph: Graph): Graph {
  const migration = normalizeScene(
    { nodes: graph.nodes, rootNodeIds: graph.rootNodeIds },
    { strict: true },
  ).scene
  for (const node of Object.values(migration.nodes)) normalizeIncomingNode(node)
  const stored = JSON.parse(JSON.stringify(migration)) as {
    nodes: Record<string, AnyNode>
    rootNodeIds: AnyNodeId[]
  }
  return { nodes: stored.nodes, rootNodeIds: stored.rootNodeIds, zoneId: graph.zoneId }
}

function loadAndPlan(graph: Graph): { retained: boolean } {
  const accepted = acceptGraph(graph)
  const environment = createSceneEnvironment('cyclic-item-parent-view')
  const store = createSceneStore(environment)
  try {
    try {
      store.getState().setScene(accepted.nodes, accepted.rootNodeIds)
    } catch (error) {
      const loaded = store.getState().nodes
      if (itemParentCycle(loaded)) {
        sceneViewPlan(loaded, { interior: { zoneId: graph.zoneId } })
        verifyScene(loaded, undefined, { activeLevelId: null })
      }
      console.error(
        JSON.stringify({
          phase: 'load-refused',
          retained: itemParentCycle(loaded),
          message: error instanceof Error ? error.message : String(error),
        }),
      )
      return { retained: false }
    }
    const loaded = store.getState().nodes
    const retained = itemParentCycle(loaded)
    console.error(JSON.stringify({ phase: 'loaded', zoneId: graph.zoneId, retained }))
    sceneViewPlan(loaded, { interior: { zoneId: graph.zoneId } })
    verifyScene(loaded, undefined, { activeLevelId: null })
    return { retained }
  } finally {
    environment.dispose()
  }
}

const results = [acyclic(), mutualParents(), selfParent()].map((graph) => ({
  zoneId: graph.zoneId,
  ...loadAndPlan(graph),
}))
console.log(JSON.stringify({ ok: true, results }))
