'use client'

import { relativeSurfaceFrame, useScene, worldPoses } from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { LocalizedHtml as Html } from '@pascal-app/viewer/ui'
import { memo } from 'react'
import usePlacementPreview from '../../store/use-placement-preview'

const identity = {
  position: [0, 0, 0] as [number, number, number],
  axes: [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ] as [[number, number, number], [number, number, number], [number, number, number]],
}

/**
 * Why a placement ghost is red, beside the cursor in 3D. Placement families publish the
 * refusal reason with its level-local anchor; this layer sits in the building-local tool
 * group, so the anchor is carried from the level into the building frame.
 */
export const PlacementReason3DLayer = memo(function PlacementReason3DLayer() {
  const valid = usePlacementPreview((s) => s.valid)
  const reason = usePlacementPreview((s) => s.reason)
  const at = usePlacementPreview((s) => s.reasonAt)
  const levelId = useViewer((s) => s.selection.levelId)
  const buildingId = useViewer((s) => s.selection.buildingId)
  if (valid || !reason || !at || !levelId) return null
  const poses = worldPoses(useScene.getState().nodes, { explicitParents: true })
  const level = relativeSurfaceFrame(
    poses.pose(levelId) ?? identity,
    buildingId ? (poses.pose(buildingId) ?? identity) : identity,
  )
  const position = level.position.map(
    (v, i) => v + at[0] * level.axes[0][i]! + at[1] * level.axes[1][i]! + at[2] * level.axes[2][i]!,
  ) as [number, number, number]
  return (
    <Html
      position={position}
      style={{ pointerEvents: 'none', userSelect: 'none' }}
      zIndexRange={[30, 0]}
    >
      <div
        className="whitespace-nowrap rounded-full bg-red-600 px-2.5 py-1 font-medium font-sans text-[11px] text-white shadow-md"
        data-placement-reason
        role="status"
        style={{ transform: 'translate(16px, -150%)' }}
      >
        {reason}
      </div>
    </Html>
  )
})
