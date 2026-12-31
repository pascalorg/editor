import {
  type DormerNode,
  DormerWallFace,
  dormerWallFacePointToDormer,
} from '../schema/nodes/dormer'
import type { RoofSegmentNode } from '../schema/nodes/roof-segment'
import type { WindowNode } from '../schema/nodes/window'
import {
  type DormerExposureContext,
  type DormerWindowExposure,
  dormerCoveringExposure,
} from './dormer-roof-context'

export function getDormerWindowExposure(
  dormer: DormerNode,
  window: WindowNode,
  hostSegment: RoofSegmentNode,
  context?: DormerExposureContext,
): DormerWindowExposure {
  if (
    window.parentId !== dormer.id ||
    window.dormerId !== dormer.id ||
    !DormerWallFace.options.includes(window.dormerFace as DormerWallFace) ||
    dormer.parentId !== hostSegment.id ||
    dormer.roofSegmentId !== hostSegment.id ||
    ![dormer.width, dormer.depth, dormer.rotation, ...dormer.position, ...window.position].every(
      Number.isFinite,
    ) ||
    dormer.width <= 0 ||
    dormer.depth <= 0
  )
    return { status: 'unmeasured', reason: 'invalid-window', nodeIds: [window.id] }
  const point = dormerWallFacePointToDormer(dormer, window.dormerFace!, window.position)
  const cos = Math.cos(dormer.rotation)
  const sin = Math.sin(dormer.rotation)
  return dormerCoveringExposure(
    [
      dormer.position[0] + point[0] * cos + point[2] * sin,
      dormer.position[1] + point[1],
      dormer.position[2] - point[0] * sin + point[2] * cos,
    ],
    hostSegment,
    dormer.id,
    context,
  )
}

/**
 * Which end faces of a dormer stand clear of the finished roof at the middle of their window.
 * `getDormerExposedFaces` goes by the slope of its own segment; this reads the whole covering.
 */
export function getDormerFacesClearOfCovering(
  dormer: Pick<
    DormerNode,
    'depth' | 'id' | 'position' | 'rotation' | 'wallSkirtHeight' | 'windowOffsetX' | 'windowOffsetY'
  >,
  hostSegment: RoofSegmentNode,
  context: DormerExposureContext,
): { front: boolean; back: boolean } {
  const halfDepth = dormer.depth / 2
  const [dormerX, dormerY, dormerZ] = dormer.position
  const windowCenterY = dormerY - dormer.wallSkirtHeight / 2 + dormer.windowOffsetY
  const cos = Math.cos(dormer.rotation)
  const sin = Math.sin(dormer.rotation)
  const clears = (side: number) => {
    const x = side * dormer.windowOffsetX
    return (
      dormerCoveringExposure(
        [
          dormerX + x * cos + side * halfDepth * sin,
          windowCenterY,
          dormerZ - x * sin + side * halfDepth * cos,
        ],
        hostSegment,
        dormer.id,
        context,
      ).status === 'exposed'
    )
  }
  return { front: clears(1), back: clears(-1) }
}
