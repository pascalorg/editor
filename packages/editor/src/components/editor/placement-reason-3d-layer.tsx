'use client'

import { relativeSurfaceFrame, useScene, worldPoses } from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { LocalizedHtml as Html } from '@pascal-app/viewer/ui'
import { memo, useLayoutEffect, useRef } from 'react'
import type { Group } from 'three'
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
 * group, so the anchor is carried from the level into the building frame. The anchor follows
 * the cursor through the group's transform, so only a new reason renders the label again.
 */
export const PlacementReason3DLayer = memo(function PlacementReason3DLayer() {
  const reason = usePlacementPreview((s) => (s.valid || !s.reasonAt ? null : s.reason))
  const levelId = useViewer((s) => s.selection.levelId)
  const buildingId = useViewer((s) => s.selection.buildingId)
  const anchor = useRef<Group>(null)
  const shown = !!reason && !!levelId
  useLayoutEffect(() => {
    if (!(shown && levelId)) return
    const place = ({ reasonAt: at }: { reasonAt: [number, number, number] | null }) => {
      if (!(at && anchor.current)) return
      const poses = worldPoses(useScene.getState().nodes, { explicitParents: true })
      const level = relativeSurfaceFrame(
        poses.pose(levelId) ?? identity,
        buildingId ? (poses.pose(buildingId) ?? identity) : identity,
      )
      anchor.current.position.set(
        ...(level.position.map(
          (v, i) =>
            v + at[0] * level.axes[0][i]! + at[1] * level.axes[1][i]! + at[2] * level.axes[2][i]!,
        ) as [number, number, number]),
      )
    }
    place(usePlacementPreview.getState())
    return usePlacementPreview.subscribe(place)
  }, [shown, levelId, buildingId])
  if (!shown) return null
  return (
    <group ref={anchor}>
      <Html style={{ pointerEvents: 'none', userSelect: 'none' }} zIndexRange={[30, 0]}>
        <div
          className="whitespace-nowrap rounded-full bg-red-600 px-2.5 py-1 font-medium font-sans text-[11px] text-white shadow-md"
          data-placement-reason
          role="status"
          style={{ transform: 'translate(16px, -150%)' }}
        >
          {reason}
        </div>
      </Html>
    </group>
  )
})
