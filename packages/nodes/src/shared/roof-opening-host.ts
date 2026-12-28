import type { AnyNodeId, RoofSegmentNode, RoofWallFaceId } from '@pascal-app/core'
import {
  type DoorNode,
  getDoorOpeningSize,
  getMaxRoofRectHeightFromAnchor,
  getMaxRoofRectWidthFromAnchor,
  getRoofSegmentWallFace,
  openingHostFacing,
} from '@pascal-app/core'

/**
 * Host-side helpers for openings (door / window) hosted on a roof-segment
 * wall face: resize-handle limits derived from the face profile. Hosted children
 * store FACE-LOCAL coords ([u, v, z-from-mid-plane]) + `roofFace`.
 */

type RoofHostedOpening = {
  roofSegmentId?: string
  roofFace?: RoofWallFaceId
  position: [number, number, number]
  width: number
  height: number
} & Partial<
  Pick<DoorNode, 'rotation' | 'doorType' | 'sidelightLeft' | 'sidelightRight' | 'transomHeight'>
>

type SceneReader = { get: (id: AnyNodeId) => unknown }

function resolveHostFace(node: RoofHostedOpening, scene: SceneReader) {
  if (!(node.roofSegmentId && node.roofFace)) return null
  const segment = scene.get(node.roofSegmentId as AnyNodeId) as RoofSegmentNode | undefined
  if (segment?.type !== 'roof-segment') return null
  return getRoofSegmentWallFace(segment, node.roofFace)
}

/**
 * Resize-handle width limit for a roof-hosted opening: the opposite edge
 * is anchored, `growSign` (+1 = door-local +X arrow) is the direction
 * the dragged edge moves. Null when the node is not roof-hosted.
 */
export function readRoofFaceWidthMax(
  node: RoofHostedOpening,
  scene: SceneReader,
  growSign: number,
): number | null {
  const face = resolveHostFace(node, scene)
  if (!face) return null
  const size = getDoorOpeningSize(node)
  const centerX = node.position[0] - size.leafOffsetX * openingHostFacing(node)
  const centerY = node.position[1] + (size.height - node.height) / 2
  const direction = growSign * openingHostFacing(node)
  const anchorU = centerX - (direction * size.width) / 2
  return (
    getMaxRoofRectWidthFromAnchor(face, anchorU, direction, centerY, size.height) -
    (size.width - node.width)
  )
}

/**
 * Resize-handle height limit for a roof-hosted opening. `growSign` +1 =
 * bottom edge anchored, top grows up; -1 = top anchored, bottom grows
 * down. Null when the node is not roof-hosted.
 */
export function readRoofFaceHeightMax(
  node: RoofHostedOpening,
  scene: SceneReader,
  growSign: number,
): number | null {
  const face = resolveHostFace(node, scene)
  if (!face) return null
  const size = getDoorOpeningSize(node)
  const centerX = node.position[0] - size.leafOffsetX * openingHostFacing(node)
  const centerY = node.position[1] + (size.height - node.height) / 2
  const anchorV = centerY - (growSign * size.height) / 2
  return (
    getMaxRoofRectHeightFromAnchor(face, centerX, size.width, anchorV, growSign) -
    (size.height - node.height)
  )
}
