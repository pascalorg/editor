import { createSceneApi, type LinesetNode, useScene } from '@pascal-app/core'
import { addLiquidLineBeside } from '@pascal-app/core/agent-operations'

export function addLiquidLineBesideSelected(node: LinesetNode, side: 'left' | 'right' = 'left') {
  const result = addLiquidLineBeside(
    useScene.getState().nodes,
    { linesetId: node.id, side },
    { activeLevelId: node.parentId },
  )
  createSceneApi(useScene).applyChanges!(result.changes!)
}
