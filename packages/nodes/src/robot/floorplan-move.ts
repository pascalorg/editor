import {
  type AnyNodeId,
  type FloorplanMoveTarget,
  type RobotNode,
  snapScalar,
  useLiveNodeOverrides,
} from '@pascal-app/core'
import { getSegmentGridStep, isGridSnapActive } from '@pascal-app/editor'
import { robotPlacement } from './stored-placement'

/**
 * Moves a robot in the plan: its plan position follows the cursor (on the grid when grid snapping
 * is on), previewed as a live override and written once on drop. Its height above the floor is
 * kept, so a parked drone stays parked.
 */
export const robotFloorplanMoveTarget: FloorplanMoveTarget<RobotNode> = ({ node, sceneApi }) => {
  const robotId = node.id as AnyNodeId
  const [startX, startY, startZ] = robotPlacement(node).position
  let last: [number, number, number] | null = null

  return {
    affectedIds: [robotId],
    apply({ planPoint }) {
      const step = isGridSnapActive() ? getSegmentGridStep() : 0
      const snap = (value: number) => (step > 0 ? snapScalar(value, step) : value)
      const next: [number, number, number] = [snap(planPoint[0]), startY, snap(planPoint[1])]
      if (last && last[0] === next[0] && last[2] === next[2]) return
      last = next
      useLiveNodeOverrides.getState().set(robotId, { position: next })
      sceneApi?.markDirty(robotId)
    },
    canCommit() {
      return Boolean(sceneApi && last && (last[0] !== startX || last[2] !== startZ))
    },
    commit() {
      if (!(sceneApi && last)) return
      useLiveNodeOverrides.getState().clear(robotId)
      sceneApi.update(robotId, { position: last })
    },
  }
}
