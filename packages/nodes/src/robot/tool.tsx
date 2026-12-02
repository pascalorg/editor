'use client'

import { sceneRegistry } from '@pascal-app/core'
import { getFloorStackPreviewPosition, useEditor, visibleScene } from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { useCallback, useRef, useState } from 'react'
import type { Group } from 'three'
import { useRobotPlacement } from './placement'
import { RobotModel } from './renderer'

/**
 * The 3D placement tool: the robot a click places follows the cursor as a ghost on the overlay
 * layer, standing on the floor under it. In split view it also takes the plan's grid events; in
 * the plan alone the plan's tool places instead.
 */
const RobotTool = () => {
  const activeLevelId = useViewer((state) => state.selection.levelId)
  const ghost = useRef<Group>(null)
  const [aimed, setAimed] = useState(false)
  const owns = useCallback(() => visibleScene(useEditor.getState()) !== '2d', [])
  const preview = useRobotPlacement({
    owns,
    onAim: (pose) => {
      setAimed(pose !== null)
      if (!(pose && ghost.current && activeLevelId)) return
      ghost.current.position.set(
        ...getFloorStackPreviewPosition({
          node: preview,
          position: pose.position,
          rotation: pose.rotation,
          levelId: activeLevelId,
        }),
      )
      // The pose is level-local and the tool is mounted in the building's frame: the ghost goes
      // through the level's placement (its storey's elevation), where the placed robot will stand.
      const level = sceneRegistry.nodes.get(activeLevelId)
      const parent = ghost.current.parent
      if (level && parent) {
        level.updateWorldMatrix(true, false)
        parent.updateWorldMatrix(true, false)
        parent.worldToLocal(ghost.current.position.applyMatrix4(level.matrixWorld))
      }
      ghost.current.rotation.y = pose.rotation
    },
  })

  if (!activeLevelId) return null
  return (
    <group ref={ghost} visible={aimed}>
      <RobotModel ghost node={preview} />
    </group>
  )
}

export default RobotTool
