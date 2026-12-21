// How one step of a SpaceMouse moves a view. The 3Dconnexion driver keeps its
// own copy of the camera and writes it back; only the change between two
// writes is used, so a limit this editor enforces (the floor, the closest
// orbit, a level horizon) never leaves slack to push back through.

import { Matrix4, Vector3 } from 'three'

export type SpaceMouseMotion = {
  /** Travel of the view across itself, in world units. */
  right: number
  up: number
  /** Turn about the orbit target, in radians. */
  azimuth: number
  polar: number
  /** Travel toward the target, in world units. */
  forward: number
  /** Factor on the visible width; parallel views zoom by it. */
  widthFactor: number
}

// Within this angle of straight down or up, the view direction no longer says
// which way the view is turned; its right-hand axis does.
const POLE_ANGLE = 0.2
// A step that turns the view this far from where it faced has no usable
// crossing with the old view plane; the orbit keeps its distance instead.
const MIN_FACING = 0.1

const right = new Vector3()
const up = new Vector3()
const back = new Vector3()
const position = new Vector3()
const movedRight = new Vector3()
const movedUp = new Vector3()
const movedBack = new Vector3()
const movedPosition = new Vector3()
const target = new Vector3()
const offset = new Vector3()
const moved = new Matrix4()

function orbitAngles(viewRight: Vector3, viewBack: Vector3) {
  const polar = Math.acos(Math.min(Math.max(viewBack.y, -1), 1))
  const azimuth =
    Math.min(polar, Math.PI - polar) < POLE_ANGLE
      ? Math.atan2(-viewRight.z, viewRight.x)
      : Math.atan2(viewBack.x, viewBack.z)
  return { azimuth, polar }
}

/**
 * The orbit moves that carry `camera` (camera to world, aimed at a target
 * `distance` away) through the step from `previous` to `next`. Roll is dropped.
 */
export function spaceMouseMotion(
  camera: Matrix4,
  distance: number,
  previous: Matrix4,
  next: Matrix4,
): SpaceMouseMotion {
  moved.copy(previous).invert().multiply(next).premultiply(camera)
  camera.extractBasis(right, up, back)
  moved.extractBasis(movedRight, movedUp, movedBack)
  position.setFromMatrixPosition(camera)
  movedPosition.setFromMatrixPosition(moved)
  target.copy(position).addScaledVector(back, -distance)

  // The target stays in the plane through it that faces the camera: what moves
  // it there is a pan, and what is left along the view is the zoom.
  const facing = movedBack.dot(back)
  const nextDistance =
    facing > MIN_FACING ? offset.copy(movedPosition).sub(target).dot(back) / facing : distance
  offset.copy(movedPosition).addScaledVector(movedBack, -nextDistance).sub(target)

  const from = orbitAngles(right, back)
  const to = orbitAngles(movedRight, movedBack)
  const turn = to.azimuth - from.azimuth
  return {
    right: offset.dot(right),
    up: offset.dot(up),
    azimuth: Math.atan2(Math.sin(turn), Math.cos(turn)),
    polar: to.polar - from.polar,
    forward: distance - nextDistance,
    widthFactor: 1,
  }
}
