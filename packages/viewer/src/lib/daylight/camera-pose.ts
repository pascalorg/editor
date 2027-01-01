import { type Camera, type Matrix4, Quaternion, Vector3 } from 'three'

/**
 * Below this a pose is the same picture. A controller that rebuilds its quaternion from yaw and
 * pitch every frame rounds differently each time, so a held camera is never bitwise still.
 */
const POSE_EPSILON = 1e-5

export function sameTransform(a: Matrix4, b: Matrix4): boolean {
  for (let i = 0; i < 16; i++)
    if (Math.abs(a.elements[i]! - b.elements[i]!) > POSE_EPSILON) return false
  return true
}

/** The last view a consumer saw. */
export class CameraPose {
  private camera: Camera | null = null
  private readonly position = new Vector3()
  private readonly quaternion = new Quaternion()
  private world: Matrix4 | null = null
  private scale = 0

  /** Whether the view moved since the last call. The first view has moved from nothing. */
  moved(camera: Camera): boolean {
    const { position, quaternion, matrixWorld } = camera
    const scale = camera.projectionMatrix.elements[5]!
    // The local pose too: a controller can write it after the world matrix was last composed.
    const moved =
      this.camera !== null &&
      (this.camera !== camera ||
        !sameTransform(this.world!, matrixWorld) ||
        this.position.distanceToSquared(position) > POSE_EPSILON ** 2 ||
        this.quaternion.angleTo(quaternion) > POSE_EPSILON ||
        Math.abs(this.scale - scale) > POSE_EPSILON)
    this.camera = camera
    this.world = (this.world ?? matrixWorld.clone()).copy(matrixWorld)
    this.position.copy(position)
    this.quaternion.copy(quaternion)
    this.scale = scale
    return moved
  }
}
