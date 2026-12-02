// Test-only reference copy of the pre-incremental implementation for independent parity testing.
import type { AnyNode, SlabNode, WallNode } from '../../../schema'
import { extractRooms as rawExtractRooms } from './room-graph-reference'
import type { BoundaryNode } from './room-topology-index-reference'
import {
  getRenderableSlabPolygon as rawGetRenderableSlabPolygon,
  type SlabPolygonContext,
} from './slab-polygon-reference'
import { reconcileLevelStructure as rawReconcileLevelStructure } from './structure-kernel-reference'
import {
  referenceReconcileSceneStructure,
  type SceneStructureInput,
  type SceneStructureResult,
} from './structure-reconcile-reference'

function clonePlainNodes(nodes: Readonly<Record<string, AnyNode>>): Record<string, AnyNode> {
  const out: Record<string, AnyNode> = {}
  for (const [id, node] of Object.entries(nodes)) {
    out[id] = structuredClone(node)
  }
  return out
}

export function referenceExtractRooms(
  boundaries: BoundaryNode[],
  options?: { includeHoles?: boolean },
) {
  return rawExtractRooms(
    boundaries.map((boundary) => structuredClone(boundary)),
    options,
  )
}

export function referenceGetRenderableSlabPolygon(
  slabNode: SlabNode,
  context: SlabPolygonContext,
): Array<[number, number]> {
  return rawGetRenderableSlabPolygon(structuredClone(slabNode), {
    walls: context.walls.map((wall) => structuredClone(wall)) as WallNode[],
    siblingSlabs: context.siblingSlabs.map((slab) => structuredClone(slab)),
  })
}

export function referenceReconcileLevelStructure(
  input: Parameters<typeof rawReconcileLevelStructure>[0],
): ReturnType<typeof rawReconcileLevelStructure> {
  return rawReconcileLevelStructure({
    ...input,
    nodes: clonePlainNodes(input.nodes),
    previousNodes: input.previousNodes ? clonePlainNodes(input.previousNodes) : undefined,
  })
}

export { referenceReconcileSceneStructure, type SceneStructureInput, type SceneStructureResult }
