import { type AnyNodeId, sceneRegistry, useScene } from '@pascal-app/core'
import * as THREE from 'three'
import { MeshBVH } from 'three-mesh-bvh'
import { CompilerStandIn } from '../../../engine/compiler/stand-in'
import type { ViewerEngine } from '../../../engine/viewer-engine'
import { setSurfaceRaycastLayers } from '../../../lib/layers'
import { heldReasons } from '../../../lib/scene-visibility'
import { openingHitMaterial } from '../../../systems/wall/opening-pick-volume'
import * as Drive from './driving-physics'

const V = (x = 0, y = 0, z = 0) => new THREE.Vector3(x, y, z)
/** Kinds a car neither stands on nor stops at. */
const SOFT_KIND = /lawn|grass|\btrees?\b|\bplants?\b|flower|shrub|water|pond|zone/i
/** Metres a wheel may stand above or below the middle of the car: a kerb, not a wall or a drop. */
const MAX_SIDE_STEP = 0.3
/** Metres around the car that its rays are tested in, and that it drives before they are listed anew. */
const [NEARBY, DRIFT] = [40, 10]
/** Milliseconds a list of the scene's meshes is good for, and between two that a change asks for. */
const [STALE, CHANGED] = [4000, 750]
/** Triangles past which a mesh is worth a tree, and milliseconds between two that are planted. */
const [DENSE, PLANT_EVERY] = [400, 40]

/** A mesh with its box in the world, kept until the mesh moves or gets another geometry. */
type Solid = {
  mesh: THREE.Mesh
  geometry: THREE.BufferGeometry | null
  matrix: THREE.Matrix4
  box: THREE.Box3
}
const solids = new WeakMap<THREE.Mesh, Solid>()

function solidOf(mesh: THREE.Mesh): Solid {
  let solid = solids.get(mesh)
  if (!solid) {
    solid = { mesh, geometry: null, matrix: new THREE.Matrix4(), box: new THREE.Box3() }
    solids.set(mesh, solid)
  }
  return solid
}

function boxOf(solid: Solid) {
  const { mesh, geometry, matrix, box } = solid
  if (geometry === mesh.geometry && matrix.equals(mesh.matrixWorld)) return box
  solid.geometry = mesh.geometry
  matrix.copy(mesh.matrixWorld)
  if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox()
  // A picture on a wall is flat: a box without a thickness is easily missed by a ray.
  return box.copy(mesh.geometry.boundingBox!).applyMatrix4(matrix).expandByScalar(1e-3)
}

/**
 * The road, the sand and the seabed have a hundred thousand triangles each, and a ray would try all
 * of them. Kept beside the geometries and not on them: others take a tree there for a sign of theirs.
 */
type Tree = { bvh: MeshBVH; key: string }
const trees = new WeakMap<THREE.BufferGeometry, Tree>()
const versionOf = (attribute: THREE.BufferAttribute | THREE.InterleavedBufferAttribute) =>
  'version' in attribute ? attribute.version : attribute.data.version
let planted = Number.NEGATIVE_INFINITY

function treeOf({ geometry, morphTargetInfluences }: THREE.Mesh): MeshBVH | null {
  const { index, drawRange } = geometry
  const position = geometry.attributes.position
  if (!position || morphTargetInfluences) return null
  if ((index ?? position).count / 3 < DENSE) return null
  const key = [position.count, versionOf(position), index?.count, index?.version]
    .concat(drawRange.start, drawRange.count)
    .join()
  const known = trees.get(geometry)
  if (known?.key === key) return known.bvh
  // One at a time: a frame that waits for a tree is better off with a slow ray.
  if (performance.now() - planted < PLANT_EVERY) return null
  const bvh = new MeshBVH(geometry, { indirect: true })
  planted = performance.now()
  trees.set(geometry, { bvh, key })
  return bvh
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
  const [middle, end, met] = [V(), V(), V()]
  let all: THREE.Mesh[] = []
  let near: Solid[] = []
  let around = 0
  let [refreshed, revision] = [Number.NEGATIVE_INFINITY, -1]

  function refresh() {
    refreshed = performance.now()
    revision = sceneRegistry.revision
    around = 0
    all = []
    const skip = new Set<THREE.Object3D | undefined>([
      ...own,
      sceneRegistry.nodes.get(carId() ?? ''),
    ])
    for (const kind of Object.keys(sceneRegistry.byType)) {
      if (!SOFT_KIND.test(kind)) continue
      for (const id of sceneRegistry.byType[kind]!) skip.add(sceneRegistry.nodes.get(id))
    }
    const walk = (object: THREE.Object3D) => {
      const { compilerPage, compilerProxy } = object.userData
      // What a batch draws in its place is hidden, and as solid as before.
      const shown = object.visible || heldReasons(object)?.has('batched')
      if (!shown || skip.has(object) || compilerPage || compilerProxy) return
      if (object instanceof CompilerStandIn) return
      const mesh = object as THREE.Mesh & { [kind: string]: unknown }
      const plain = !(mesh.isInstancedMesh || mesh.isBatchedMesh || mesh.isSkinnedMesh)
      if (mesh.isMesh && plain && mesh.geometry.attributes.position) all.push(mesh)
      object.children.forEach(walk)
    }
    walk(scene)
  }

  /** The solids that a ray from here can meet, however high or low they are. */
  function nearby(from: THREE.Vector3, direction: THREE.Vector3, far: number) {
    const age = performance.now() - refreshed
    if (age > STALE || (age > CHANGED && revision !== sceneRegistry.revision)) refresh()
    end.copy(from).addScaledVector(direction, far)
    const reach = Math.max(
      Math.hypot(from.x - middle.x, from.z - middle.z),
      Math.hypot(end.x - middle.x, end.z - middle.z),
    )
    if (reach <= around) return near
    middle.copy(from)
    around = Math.max(NEARBY, Math.hypot(end.x - from.x, end.z - from.z) + DRIFT)
    near = all.map(solidOf).filter((solid) => {
      const { min, max } = boxOf(solid)
      const across = Math.max(min.x - middle.x, middle.x - max.x, 0)
      return Math.hypot(across, Math.max(min.z - middle.z, middle.z - max.z, 0)) <= around
    })
    return near
  }

  /** Distance to the nearest surface that is level (`floor`) or upright. */
  function cast(from: THREE.Vector3, direction: THREE.Vector3, far: number, floor: boolean) {
    ray.set(from, direction)
    ray.far = far
    const { nodes } = useScene.getState()
    const hits: THREE.Intersection[] = []
    for (const solid of nearby(from, direction, far)) {
      const { mesh } = solid
      if (!mesh.layers.test(ray.layers)) continue
      const box = boxOf(solid)
      if (!box.containsPoint(from)) {
        const entry = ray.ray.intersectBox(box, met)
        if (!entry || entry.distanceTo(from) > far) continue
      }
      const tree = mesh.raycast === THREE.Mesh.prototype.raycast ? treeOf(mesh) : null
      if (tree) tree.raycastObject3D(mesh, ray, hits)
      else mesh.raycast(ray, hits)
    }
    if (engine) hits.push(...engine.compiler.pick(ray))
    let nearest = Number.POSITIVE_INFINITY
    for (const { face, object, distance } of hits) {
      if (!face || distance >= nearest) continue
      // The pointer finds a door by all of its opening. The car meets only its leaves.
      if ((object as THREE.Mesh).material === openingHitMaterial) continue
      if (SOFT_KIND.test(nodes[object.userData.nodeId as AnyNodeId]?.type ?? '')) continue
      const up = Math.abs(V().copy(face.normal).transformDirection(object.matrixWorld).y)
      if (up > 0.55 === floor) nearest = distance
    }
    return nearest
  }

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
   * Height of the ground to put the car on, near the height it is given. Farther off, up to 8 m over
   * it, it has to hold the whole car: not the top of a wall. A roof is passed for the floor below it.
   */
  function landing(pose: Drive.CarPose): number | undefined {
    const { groundY } = ground(pose)
    if (groundY !== undefined) return groundY
    const [x, y, z] = pose.position
    const heights: number[] = []
    for (let top = y + 8; ; top = heights.at(-1)! - 0.01) {
      const depth = cast(V(x, top, z), V(0, -1, 0), top - y + 52, true)
      if (!Number.isFinite(depth)) break
      heights.push(top - depth)
    }
    const axle = Drive.WHEELBASE / 2
    const wheels = [-1, 1].flatMap((side) => [-1, 1].map((end) => [side, end] as const))
    return heights
      .sort((a, b) => Math.abs(a - y) - Math.abs(b - y))
      .find((height) =>
        wheels.every(([side, end]) => {
          const at: Drive.CarPose = { ...pose, position: [x, height, z] }
          const from = V(...Drive.carPoint(at, side * Drive.HALF_TRACK, end * axle, 1))
          return cast(from, V(0, -1, 0), 2, true) <= 2
        }),
      )
  }

  function clearance(state: Drive.DrivingState, way: 1 | -1) {
    const [x, z] = Drive.forwardOf(state.yaw)
    const direction = V(x * way, Math.sin(state.slope) * way, z * way).normalize()
    const far = 4 + state.speed ** 2 / 22
    const free = [-0.8, 0, 0.8].map((side) =>
      cast(V(...Drive.carPoint(state, side, 2 * way, 0.6)), direction, far, false),
    )
    return Math.max(0, Math.min(...free) - 0.35)
  }
  return { cast, ground, landing, clearance }
}
