import * as THREE from 'three'

export const DOWN = new THREE.Vector3(0, -1, 0)
const UP = new THREE.Vector3(0, 1, 0)
export const SPAWN_EYE_HEIGHT = 1.65
export const RAYCAST_CLEARANCE = 25

export const FIRST_PERSON_SPAWN_EYE_HEIGHT = SPAWN_EYE_HEIGHT

/** What a walker collides with around them, or all of it. */
export type WalkWorld = {
  mesh: THREE.Mesh
  meshes?: THREE.Mesh[]
  coverage?: THREE.Box3
  bounds: THREE.Box3 | null
  dispose: () => void
}

export type FirstPersonSpawn = {
  position: [number, number, number]
  yaw: number
}

const supportMargin = new THREE.Vector3(2, 4, 2)
const guard = new THREE.Box3()

export function withinWalkCoverage(world: WalkWorld, position: THREE.Vector3) {
  return (
    !world.coverage ||
    world.coverage.containsBox(guard.setFromCenterAndSize(position, supportMargin))
  )
}

export function isSpawnFloorHit(hit: THREE.Intersection) {
  // Nobody starts or lands on a hedge or a trunk: the ground under it is the floor.
  if ((hit.object as THREE.Mesh).geometry.userData.walkObstacle) return false
  return (
    !hit.face || hit.face.normal.clone().transformDirection(hit.object.matrixWorld).dot(UP) > 0.2
  )
}

export function deriveFirstPersonSpawn(camera: THREE.Camera, world: WalkWorld): FirstPersonSpawn {
  const direction = new THREE.Vector3()
  camera.getWorldDirection(direction)
  direction.y = 0
  if (direction.lengthSq() < 1e-6) {
    direction.set(0, 0, -1)
  } else {
    direction.normalize()
  }

  const yaw = Math.atan2(-direction.x, -direction.z)
  const raycaster = new THREE.Raycaster()
  const candidates: Array<[number, number]> = [[camera.position.x, camera.position.z]]

  const boundsCenter = world.bounds?.getCenter(new THREE.Vector3())
  if (boundsCenter) {
    candidates.push([boundsCenter.x, boundsCenter.z])
  }

  for (const [x, z] of candidates) {
    const topY =
      Math.max(world.bounds?.max.y ?? camera.position.y, camera.position.y) + RAYCAST_CLEARANCE
    raycaster.set(new THREE.Vector3(x, topY, z), DOWN)
    const intersections = raycaster.intersectObjects(world.meshes ?? [world.mesh], false)
    const hit = intersections.find(isSpawnFloorHit)

    if (hit) {
      return {
        position: [hit.point.x, hit.point.y + SPAWN_EYE_HEIGHT, hit.point.z],
        yaw,
      }
    }
  }

  return {
    position: [camera.position.x, Math.max(camera.position.y, SPAWN_EYE_HEIGHT), camera.position.z],
    yaw,
  }
}
