'use client'

import { type FloorplanToolContext, useEditor, visibleScene } from '@pascal-app/editor'
import { useCallback } from 'react'
import { useRobotPlacement } from './placement'

/**
 * The plan's placement tool, which takes the input when the plan is shown alone: the same placement
 * as in 3D, its ghost drawn by the plan from the published placement preview.
 */
export default function RobotFloorplanTool(_context: FloorplanToolContext) {
  const owns = useCallback(() => visibleScene(useEditor.getState()) === '2d', [])
  useRobotPlacement({ owns })
  return null
}
