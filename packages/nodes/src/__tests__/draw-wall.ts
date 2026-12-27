import {
  type AnyNodeId,
  isNativeWall,
  placementEditChanges,
  runAsSingleSceneHistoryStep,
  useScene,
  type WallConstructionOptions,
  WallNode,
  type WallPlanPoint,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { joinedEndRadius } from '../../../editor/src/lib/joined-end-snap'
import { planDrawnWalls } from '../wall/draw-plan'

/** A wall as the tool commits it from two placed points; null when the plan refuses it. */
export function drawWall(
  start: WallPlanPoint,
  end: WallPlanPoint,
  options: WallConstructionOptions = {},
): WallNode | null {
  const { levelId } = useViewer.getState().selection
  const { nodes, applyNodeChanges } = useScene.getState()
  if (!levelId) return null
  try {
    return runAsSingleSceneHistoryStep(useScene, () => {
      const plan = planDrawnWalls(WallNode.parse({ start, end, parentId: levelId }), nodes, {
        source: 'line',
        polygon: [start, end],
        turned: false,
        open: true,
        run: {
          joinRadius: joinedEndRadius(false),
          base: {
            elevation: options.constructionElevation ?? null,
            supportSlabId: options.preferredSupportSlabId ?? null,
            sourceNodeId: options.constructionSourceNodeId ?? null,
            flat: !!options.flatConstructionBase,
          },
          cap: options.supportCap ?? null,
          placed: [],
        },
      })
      applyNodeChanges(placementEditChanges(plan) as never)
      const wall = useScene.getState().nodes[plan.node.id as AnyNodeId]
      return isNativeWall(wall) ? wall : null
    })
  } catch {
    return null
  }
}
