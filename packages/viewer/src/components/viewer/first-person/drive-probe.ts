import { type AnyNodeId, useScene } from '@pascal-app/core'
import * as THREE from 'three'
import { nodesInBox } from '../../../engine/compiler/nodes-in-box'
import type { ViewerEngine } from '../../../engine/viewer-engine'
import { setSurfaceRaycastLayers } from '../../../lib/layers'
import { openingHitMaterial } from '../../../systems/wall/opening-pick-volume'
import { isOnlyDrawn, raycastSolid, type Solid } from './drive-solids'
import * as Drive from './driving-physics'
import { createSolidsAround, isSoft } from './solids-around'
import { createStandingCapsule } from './standing-room'
import { type Cast, clearanceOf } from './way-ahead'

const V = (x = 0, y = 0, z = 0) => new THREE.Vector3(x, y, z)
/** Metres a wheel may stand above or below the middle of the car: a kerb, not a wall or a drop. */
const MAX_SIDE_STEP = 0.3

const [world, place] = [new THREE.Matrix4(), new THREE.Matrix4()]
const [normals, normal] = [new THREE.Matrix3(), V()]

/** How far the face of a hit is from upright: 1 is level, whichever way it looks. */
function levelness({ face, object, instanceId, batchId }: THREE.Intersection) {
  world.copy(object.matrixWorld)
  const many = object as THREE.InstancedMesh & THREE.BatchedMesh
  const one = many.isInstancedMesh ? instanceId : many.isBatchedMesh ? batchId : undefined
  if (one !== undefined) world.multiply(many.getMatrixAt(one, place))
  // A face that is squashed turns the other way than what lies along it.
  return Math.abs(normal.copy(face!.normal).applyNormalMatrix(normals.getNormalMatrix(world)).y)
}

/** Rays against what the car can stand on or run into: live meshes and the compiled scene. */
export function createProbe(
  scene: THREE.Scene,
  engine: ViewerEngine | null,
  own: THREE.Object3D[],
  carId: () => string | undefined,
) {
  const ray = new THREE.Raycaster()
  setSurfaceRaycastLayers(ray.layers)
  const [end, met] = [V(), V()]
  const { nearby, batch, ownerOf } = createSolidsAround(scene, own, carId)
  const capsule = createStandingCapsule()

  /** Whether a node is in the scene, with its plugin, and not of a kind to drive through. */
  function isSolid(id: string | undefined) {
    const kind = useScene.getState().nodes[id as AnyNodeId]?.type
    return !!kind && !isSoft(kind)
  }
  /** Deleted or uninstalled nodes may be mounted for a frame yet. What is no node's is as it looks. */
  const counts = (solid: Solid) => {
    const { mesh } = solid
    const [owner, nodeId] = [ownerOf(solid), mesh.userData.nodeId as string | undefined]
    return (
      mesh.layers.test(ray.layers) &&
      (owner === undefined || isSolid(owner)) &&
      (nodeId === undefined || isSolid(nodeId))
    )
  }

  /** Distance to the nearest surface of these, or of `compiled` nodes, that is level or upright. */
  function castAt(
    solids: readonly Solid[],
    compiled: ReadonlySet<string> | undefined,
    from: THREE.Vector3,
    direction: THREE.Vector3,
    far: number,
    floor: boolean,
  ) {
    ray.set(from, direction)
    ray.far = far
    const hits: THREE.Intersection[] = []
    for (const solid of solids) {
      const { box } = solid
      if (!box.containsPoint(from)) {
        const entry = ray.ray.intersectBox(box, met)
        if (!entry || entry.distanceTo(from) > far) continue
      }
      if (counts(solid) && !isOnlyDrawn(solid.mesh, solid)) raycastSolid(solid, ray, hits)
    }
    if (engine && compiled?.size !== 0) hits.push(...engine.compiler.pick(ray, undefined, compiled))
    let nearest = Number.POSITIVE_INFINITY
    for (const hit of hits) {
      const { face, object, distance } = hit
      if (!face || distance >= nearest) continue
      // The pointer finds a door by all of its opening. The car meets only its leaves.
      if ((object as THREE.Mesh).material === openingHitMaterial) continue
      const nodeId = object.userData.nodeId as string | undefined
      if (nodeId !== undefined && !isSolid(nodeId)) continue
      if (levelness(hit) > 0.55 === floor) nearest = distance
    }
    return nearest
  }

  /** Rays at the solids that `listed` has between two corners. A box takes those that reach into it. */
  function castAmong(listed: typeof nearby, compiled?: ReadonlySet<string>): Cast {
    const cast: Cast = (from, direction, far, floor) =>
      castAt(
        listed(from, end.copy(from).addScaledVector(direction, far)),
        compiled,
        from,
        direction,
        far,
        floor,
      )
    cast.within = (box) => {
      const few = listed(box.min, box.max).filter((solid) => solid.box.intersectsBox(box))
      return castAmong(() => few, engine ? nodesInBox(engine.compiler, box, compiled) : undefined)
    }
    return cast
  }
  const cast = castAmong(nearby)

  /**
   * Under both axles and both sides. `reach` is how far above the car to look: low enough to miss a
   * canopy. A side that hangs over an edge or meets the top of a wall says nothing of the road.
   */
  function ground(pose: Drive.CarPose, reach = 1): Drive.GroundSample {
    const under = (left: number, ahead: number) => {
      const from = V(...Drive.carPoint(pose, left, ahead, reach))
      const depth = cast(from, V(0, -1, 0), reach > 1 ? 60 : 2.6, true)
      return Number.isFinite(depth) ? [from.y - depth] : []
    }
    const axle = Drive.WHEELBASE / 2
    const [front, rear = front] = [...under(0, axle), ...under(0, -axle)]
    if (front === undefined) return {}
    const groundY = (front + rear!) / 2
    const slope = Math.atan2(front - rear!, Drive.WHEELBASE)
    const rises = [-Drive.HALF_TRACK, Drive.HALF_TRACK].flatMap((left) =>
      under(left, 0)
        .filter((height) => Math.abs(height - groundY) < MAX_SIDE_STEP)
        .map((height) => (groundY - height) / left),
    )
    const rise = rises.reduce((sum, value) => sum + value, 0) / Math.max(1, rises.length)
    return { groundY, slope, groundRoll: Math.atan(rise * Math.cos(slope)) }
  }

  /**
   * Height of the ground to put the car on, near the height it is given or else below it. There it
   * has to hold the whole car: not the top of a wall. What is over it by more than a step is a roof.
   */
  function landing(pose: Drive.CarPose): number | undefined {
    const { groundY } = ground(pose)
    if (groundY !== undefined) return groundY
    const [x, y, z] = pose.position
    const axle = Drive.WHEELBASE / 2
    const wheels = [-1, 1].flatMap((side) => [-1, 1].map((end) => [side, end] as const))
    for (let top = y + 1; ; ) {
      const height = top - cast(V(x, top, z), V(0, -1, 0), top - y + 60, true)
      if (!Number.isFinite(height)) return undefined
      const at: Drive.CarPose = { ...pose, position: [x, height, z] }
      const holds = wheels.every(([side, end]) => {
        const from = V(...Drive.carPoint(at, side * Drive.HALF_TRACK, end * axle, 1))
        return cast(from, V(0, -1, 0), 2, true) <= 2
      })
      if (holds) return height
      top = height - 0.01
    }
  }

  /** Whether nothing solid is in the body of who stands there, between the middles of its two ends. */
  function capsuleClear(bottom: THREE.Vector3, top: THREE.Vector3, radius: number): boolean {
    capsule.set(bottom, top, radius)
    for (const solid of nearby(capsule.box.min, capsule.box.max))
      if (solid.mesh.material !== openingHitMaterial && counts(solid) && capsule.isIn(solid))
        return false
    const compiler = engine?.compiler
    if (!compiler?.cells) return true
    const ownId = carId()
    return !capsule.hasCompiled(compiler, ray.layers, (id) => id !== ownId && isSolid(id))
  }

  return {
    cast,
    /** Looks at a scene that stays as it is: it is gone through once for all of them. */
    batch,
    ground: (pose: Drive.CarPose, reach?: number) => batch(() => ground(pose, reach)),
    landing: (pose: Drive.CarPose) => batch(() => landing(pose)),
    clearance: (state: Drive.DrivingState, way: 1 | -1) =>
      batch(() => clearanceOf(cast, state, way)),
    capsuleClear,
  }
}
