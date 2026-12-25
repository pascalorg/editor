import type { AnyNodeId, SpawnNode } from '@pascal-app/core'
import { createSceneApi, nodeRegistry, useScene } from '@pascal-app/core'
import { Suspense, useEffect, useMemo } from 'react'
import { movesAsDrawing } from '../../../lib/gizmo-handles'
import { holdPlacementDrag } from '../../../lib/placement-drag-release'
import { useMovingNode } from '../../../store/use-interaction-scope'
import { DrawingFamilyMoveTool } from '../families/drawing-family-move-tool'
import { MoveRegistryNodeTool } from '../registry/move-registry-node-tool'
import { getRegistryAffordanceTool } from '../shared/affordance-dispatch'

/**
 * MoveTool dispatcher. Routes to (in order):
 *
 *   1. `def.affordanceTools.move` — kind-owned move component, lazy-loaded
 *      via `getRegistryAffordanceTool`: the fitting ghost movers
 *      (duct-fitting / pipe-fitting) and the like. A kind that ships its own mover wins
 *      even if it also declares `capabilities.movable` (duct-fitting keeps
 *      `movable` for the inspector / hint readers but places via its ghost).
 *   2. `DrawingFamilyMoveTool` — a kind that moves by its own grip (`ownMoveHandle`).
 *   3. `MoveRegistryNodeTool` — generic translate-on-XZ for kinds that only
 *      declare `capabilities.movable` (shelf, spawn, duct-terminal,
 *      hvac-equipment, …).
 */
export const MoveTool: React.FC<{
  onNodeMoved?: (nodeId: AnyNodeId) => void
  onSpawnMoved?: (nodeId: SpawnNode['id']) => void
}> = ({ onNodeMoved }) => {
  const movingNode = useMovingNode()
  const sceneApi = useMemo(() => createSceneApi(useScene), [])
  // The tool's own effects come first: this only holds the press for one that says nothing of it.
  const movingId = movingNode?.id
  useEffect(() => (movingId ? holdPlacementDrag() : undefined), [movingId])

  if (!movingNode) return null

  const def = nodeRegistry.forNode(movingNode)

  const RegistryMove = getRegistryAffordanceTool(movingNode, 'move')
  if (RegistryMove) {
    return (
      <Suspense fallback={null}>
        <RegistryMove node={movingNode} sceneApi={sceneApi} />
      </Suspense>
    )
  }

  if (movesAsDrawing(movingNode)) return <DrawingFamilyMoveTool />

  if (def?.capabilities?.movable) {
    return <MoveRegistryNodeTool node={movingNode} />
  }

  return null
}
