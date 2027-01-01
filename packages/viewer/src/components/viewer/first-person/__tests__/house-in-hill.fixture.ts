import { type AnyNode, type AnyNodeId, reconcileSceneStructure } from '@pascal-app/core'
import {
  AGENT_OPERATIONS,
  type AgentOperation,
  applyAgentOutcome,
  applySceneChanges,
} from '@pascal-app/core/agent-operations'
import { BuildingNode, generateId, LevelNode, SiteNode } from '@pascal-app/core/schema'

type Nodes = Record<AnyNodeId, AnyNode>

const settle = (nodes: Nodes): Nodes => ({
  ...(reconcileSceneStructure({ nodes, mintId: (kind) => generateId(kind) }).nodes as Nodes),
})

/** One agent tool as a host runs it: its changes, then what derives from them. */
function run(nodes: Nodes, tool: string, input: Record<string, unknown>): Nodes {
  let after = nodes
  const operation = (AGENT_OPERATIONS as Record<string, AgentOperation<never>>)[tool]!
  applyAgentOutcome(operation(nodes, input as never, { activeLevelId: null }), {
    getNodes: () => after,
    applyChanges: (changes) => {
      after = applySceneChanges(after, changes) as Nodes
    },
    reconcile: () => {
      after = settle(after)
    },
  })
  return settle(after)
}

/**
 * A one-room house (x -6..6, z -4..4) with a door in its front wall (+z) and one in its rear, put
 * in a hill open to +z on a 30 x 40 m lot, `site_lot`.
 */
export function houseInHill(): Nodes {
  const level = LevelNode.parse({
    id: 'level_ground',
    parentId: 'building_house',
    level: 0,
    name: 'Ground floor',
    height: 2.7,
  })
  const building = BuildingNode.parse({
    id: 'building_house',
    parentId: 'site_lot',
    children: [level.id],
  })
  const site = SiteNode.parse({
    id: 'site_lot',
    terrainVersion: 2,
    polygon: {
      type: 'polygon',
      points: [
        [-15, -20],
        [15, -20],
        [15, 20],
        [-15, 20],
      ],
    },
    frontEdge: 2,
    children: [building.id],
  })
  const lot = settle({ [site.id]: site, [building.id]: building, [level.id]: level } as Nodes)
  const house = run(lot, 'create_room', {
    levelId: level.id,
    name: 'Living',
    polygon: [
      [-6, -4],
      [6, -4],
      [6, 4],
      [-6, 4],
    ],
    doors: [
      { wallIndex: 2, t: 0.5 },
      { wallIndex: 0, t: 0.75 },
    ],
  })
  return run(house, 'seat_house', { strategy: 'earth_sheltered' })
}
