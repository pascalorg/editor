import {
  type AnyNodeId,
  type FloorplanAffordance,
  type RobotNode,
  useLiveNodeOverrides,
} from '@pascal-app/core'
import { isAngleSnapActive } from '@pascal-app/editor'
import { rotateAffordanceDelta } from '../shared/rotate-affordance'
import { robotPlacement } from './stored-placement'

/** Turns a robot about the point it stands on from the plan's rotate arrow, written once on release. */
export const robotRotateAffordance: FloorplanAffordance<RobotNode> = {
  start({ node, initialPlanPoint, sceneApi }) {
    const robotId = node.id as AnyNodeId
    const placed = robotPlacement(node)
    const [cx, , cz] = placed.position
    const initialAngle = Math.atan2(initialPlanPoint[1] - cz, initialPlanPoint[0] - cx)
    let rotation = placed.rotation

    return {
      affectedIds: [robotId],
      apply({ planPoint }) {
        const delta = rotateAffordanceDelta({
          center: [cx, cz],
          initialAngle,
          planPoint,
          free: !isAngleSnapActive(),
        })
        rotation = placed.rotation - delta
        useLiveNodeOverrides.getState().set(robotId, { rotation })
        sceneApi?.markDirty(robotId)
      },
      canCommit() {
        return Boolean(sceneApi) && rotation !== placed.rotation
      },
      commit() {
        useLiveNodeOverrides.getState().clear(robotId)
        sceneApi?.update(robotId, { rotation })
      },
    }
  },
}
