import type { AnyNode, TerrainBreakNode } from '@pascal-app/core'
import type { NodeEditContribution } from '../definition-contributions'
import { planNewTerrainBreak, terrainBreakLotLine } from './edit'
import { terrainBreakToolOptions, useTerrainBreakDraft } from './options'
import { terrainBreakParametrics } from './parametrics'

type Point = [number, number]

/** Two points give the direction; the break runs on across the lot both ways. */
function draftTerrainBreak(
  node: TerrainBreakNode,
  nodes: Readonly<Record<string, AnyNode>> = {},
): Partial<TerrainBreakNode> {
  const drafted = useTerrainBreakDraft.getState()
  const [start, end] = (node as { path?: Point[] }).path ?? []
  const site = nodes[node.parentId ?? '']
  if (!(start && end)) return { ...drafted }
  try {
    return {
      ...drafted,
      line: terrainBreakLotLine(site as Parameters<typeof terrainBreakLotLine>[0], start, end),
    }
  } catch {
    // Off the lot, it is refused as drawn.
    return { ...drafted, line: [start, end] }
  }
}

/** Terrain break: two points on the ground, in the 3D view or on the plan, and its numbers in the panel. */
export const terrainBreakEditContribution: NodeEditContribution<typeof TerrainBreakNode> = {
  snapProfile: 'structural',
  placement: {
    family: 'draw-along-path',
    options: { ends: 'free', vertical: false, closable: false, single: true },
    placedFields: (node, context) => draftTerrainBreak(node, context?.nodes),
    create: planNewTerrainBreak,
  },
  toolOptions: terrainBreakToolOptions,
  parametrics: terrainBreakParametrics,
}
