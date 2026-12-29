import type { McpServer } from '@modelcontextprotocol/server'
import { isNativeSlab, worldPoses } from '@pascal-app/core'
import { terrainFactsForNode } from '@pascal-app/core/agent-operations'
import type { AnyNode, AnyNodeId } from '@pascal-app/core/schema'
import { z } from 'zod'
import type { SceneOperations } from '../operations'
import { READ_ONLY_TOOL_ANNOTATIONS } from './annotations'
import { ProtocolErrorCode, throwMcpError } from './errors'
import { resolveNodeWorldPoint } from './node-world-point'
import { NodeIdSchema } from './schemas'

export const measureInput = {
  fromId: NodeIdSchema,
  toId: NodeIdSchema,
}

export const measureOutput = {
  distanceMeters: z.number(),
  fromPoint: z.array(z.number()).optional(),
  toPoint: z.array(z.number()).optional(),
  approximate: z.array(z.object({ id: z.string(), reason: z.string() })).optional(),
  areaSqMeters: z.number().optional(),
  units: z.literal('meters'),
  areaUnits: z.literal('square_meters').optional(),
  /** A terrain break measured against itself: its line, length, side heights, drops, face area. */
  terrainBreak: z.record(z.string(), z.unknown()).optional(),
  /** A site measured against itself: the facts of each of its terrain breaks. */
  breaks: z.array(z.record(z.string(), z.unknown())).optional(),
}

/** Compute polygon area via the shoelace formula. */
function shoelaceArea(polygon: Array<[number, number]>): number {
  if (polygon.length < 3) return 0
  let sum = 0
  const n = polygon.length
  for (let i = 0; i < n; i++) {
    const [x1, z1] = polygon[i]!
    const [x2, z2] = polygon[(i + 1) % n]!
    sum += x1 * z2 - x2 * z1
  }
  return Math.abs(sum) / 2
}

export function registerMeasure(server: McpServer, bridge: SceneOperations): void {
  server.registerTool(
    'measure',
    {
      title: 'Measure',
      description:
        "Measure the distance (in meters) between two nodes, or the net area of a polygon node when fromId === toId. Distance is between world-space reference points, returned as fromPoint/toPoint: a positioned node's origin in its host's frame (an item's base, a door's or window's centre in its wall), a wall's or fence's midpoint at its base, a slab's, ceiling's or zone's polygon centroid on its plane, a block's or imported mesh's vertex-bounds centre, a level's plan centre on its base plane, and another container's descendants' centre. `approximate` lists nodes whose renderer derives the pose from data not modelled here (a downspout at its gutter outlet, a gutter at the eave), with the reason.",
      inputSchema: z.object(measureInput),
      outputSchema: z.object(measureOutput),
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
    },
    async ({ fromId, toId }) => {
      const from = bridge.getNode(fromId as AnyNodeId)
      if (!from) {
        throwMcpError(ProtocolErrorCode.InvalidParams, `Node not found: ${fromId}`)
      }
      const to = bridge.getNode(toId as AnyNodeId)
      if (!to) {
        throwMcpError(ProtocolErrorCode.InvalidParams, `Node not found: ${toId}`)
      }

      // Self-measurement: compute area for polygon-bearing nodes.
      if (fromId === toId) {
        const n = from as AnyNode
        if (n.type === 'zone' || isNativeSlab(n) || n.type === 'ceiling') {
          const holes = n.type === 'zone' ? [] : n.holes
          const holeArea = Array.isArray(holes)
            ? holes.reduce((sum, hole) => sum + shoelaceArea(hole), 0)
            : 0
          const area = Math.max(0, shoelaceArea(n.polygon) - holeArea)
          const payload = {
            distanceMeters: 0,
            areaSqMeters: area,
            units: 'meters' as const,
            areaUnits: 'square_meters' as const,
          }
          return {
            content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
            structuredContent: payload,
          }
        }
        // For non-polygon self, distance is 0 and no area; a terrain break or a site says its breaks.
        const payload = {
          distanceMeters: 0,
          units: 'meters' as const,
          ...terrainFactsForNode(n, bridge.getNodes()),
        }
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
          structuredContent: payload,
        }
      }

      const nodes = bridge.getNodes()
      const poses = worldPoses(nodes)
      const pointOf = (node: AnyNode) => {
        try {
          const point = resolveNodeWorldPoint(node.id, nodes, poses)
          if (point) return point
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err)
          throwMcpError(
            ProtocolErrorCode.InvalidRequest,
            `Cannot derive a world point for ${node.type} ${node.id}: ${reason}`,
          )
        }
        throwMcpError(
          ProtocolErrorCode.InvalidRequest,
          `Cannot derive a world point for ${node.type} ${node.id}`,
        )
      }
      const fromResolved = pointOf(from as AnyNode)
      const toResolved = pointOf(to as AnyNode)
      const fromPoint = fromResolved.point
      const toPoint = toResolved.point
      const approximate: Array<{ id: string; reason: string }> = []
      if (fromResolved.approximate)
        approximate.push({ id: from.id, reason: fromResolved.approximate })
      if (toResolved.approximate) approximate.push({ id: to.id, reason: toResolved.approximate })

      const dx = fromPoint[0] - toPoint[0]
      const dy = fromPoint[1] - toPoint[1]
      const dz = fromPoint[2] - toPoint[2]
      const distance = Math.sqrt(dx * dx + dy * dy + dz * dz)

      const payload = {
        distanceMeters: distance,
        fromPoint,
        toPoint,
        ...(approximate.length > 0 ? { approximate } : {}),
        units: 'meters' as const,
      }
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
        structuredContent: payload,
      }
    },
  )
}
