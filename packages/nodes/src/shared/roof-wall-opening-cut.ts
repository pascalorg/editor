import type { DoorNode, RoofSegmentNode, WindowNode } from '@pascal-app/core'
import {
  getDoorOpeningSize,
  getRoofWallFaceFrame,
  openingHostFacing,
  roofFacePointToSegment,
} from '@pascal-app/core'
import {
  buildOpeningCutoutGeometry,
  getOpeningCutoutBottomPadding,
} from '@pascal-app/viewer/geometry'
import * as THREE from 'three'

/**
 * CSG cut for a door / window hosted on a roof-segment wall face
 * (`capabilities.roofAccessory.buildCut`). The cut goes through the wall
 * mid-plane, derived from the CURRENT host geometry (the opening stores
 * face-local coords), so the hole follows segment resizes for free.
 * Plain rectangles cut a box; shaped openings (arch / rounded /
 * frameless `opening` kind) reuse the wall pipeline's cutout profile so
 * roof-hosted holes match wall-hosted ones.
 *
 * Returns null for wall-hosted openings: their cut is handled by the
 * wall system's own cutout pipeline.
 */
export function buildRoofWallOpeningCut(
  node: DoorNode | WindowNode,
  hostSegment: RoofSegmentNode,
): THREE.BufferGeometry | null {
  if (!node.roofSegmentId || !node.roofFace) return null

  const wallThickness = hostSegment.wallThickness ?? 0.1
  // Through the wall both ways, but well short of the rake/eave overhang
  // so the cut never nicks the soffit or fascia bands.
  const depth = wallThickness * 2 + 0.04

  // A door's cut bottom is coplanar with the wall brush base — extend it
  // slightly downward so three-bvh-csg never has to clip coplanar faces.
  // Only a flat bottom chord may extend; a rounded bottom is never
  // coplanar and shifting it would distort the profile.
  const bottom = node.position[1] - node.height / 2
  const bottomPad = getOpeningCutoutBottomPadding(node, bottom)

  const center = roofFacePointToSegment(hostSegment, node.roofFace, [
    node.position[0],
    node.position[1],
    0,
  ])
  const { yaw } = getRoofWallFaceFrame(hostSegment, node.roofFace)

  const geo = buildCutGeometry(node, wallThickness, depth, bottomPad)
  geo.rotateY(yaw)
  geo.translate(center[0], center[1], center[2])
  return geo
}

function buildCutGeometry(
  node: DoorNode | WindowNode,
  wallThickness: number,
  depth: number,
  bottomPad: number,
): THREE.BufferGeometry {
  const size = getDoorOpeningSize(node)
  const offsetX = -size.leafOffsetX * openingHostFacing(node)
  const offsetY = (size.height - node.height) / 2
  const shaped =
    node.openingKind === 'opening' ||
    node.openingShape === 'arch' ||
    node.openingShape === 'rounded' ||
    node.openingShape === 'circle'

  if (!shaped) {
    const geo = new THREE.BoxGeometry(size.width, size.height + bottomPad, depth)
    geo.translate(offsetX, offsetY - bottomPad / 2, 0)
    return geo
  }

  const halfWidth = size.width / 2
  const halfHeight = size.height / 2
  return buildOpeningCutoutGeometry(
    node,
    {
      left: offsetX - halfWidth,
      right: offsetX + halfWidth,
      bottom: offsetY - halfHeight - bottomPad,
      top: offsetY + halfHeight,
    },
    depth,
    wallThickness,
  )
}
