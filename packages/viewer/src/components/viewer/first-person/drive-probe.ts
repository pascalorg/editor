import { type AnyNodeId, sceneRegistry, useScene } from '@pascal-app/core'
import type { PlainMeshPart } from '@pascal-app/core/geometry'
import * as THREE from 'three'
import { ExtendedTriangle, MeshBVH } from 'three-mesh-bvh'
import { copyBounds } from '../../../engine/compiler/compiled-bounds'
import { nodesInBox } from '../../../engine/compiler/nodes-in-box'
import { CompilerStandIn } from '../../../engine/compiler/stand-in'
import type { ViewerEngine } from '../../../engine/viewer-engine'
import { setSurfaceRaycastLayers } from '../../../lib/layers'
import { heldReasons } from '../../../lib/scene-visibility'
import { isKindInstalled, viewerContributionOfKind } from '../../../lib/viewer-contribution'
import { openingHitMaterial } from '../../../systems/wall/opening-pick-volume'
import * as Drive from './driving-physics'
import { type Cast, clearanceOf } from './way-ahead'

const V = (x = 0, y = 0, z = 0) => new THREE.Vector3(x, y, z)
const isSoft = (kind = '') =>
  !isKindInstalled(kind) || viewerContributionOfKind(kind)?.drivenThrough === true
/** Metres a wheel may stand above or below the middle of the car: a kerb, not a wall or a drop. */
const MAX_SIDE_STEP = 0.3
/** Metres around the car that its rays are tested in, and that it drives before they are listed anew. */
const [NEARBY, DRIFT] = [40, 10]
/** Milliseconds a list of the scene's meshes is good for while no node and no plugin comes or goes. */
const STALE = 4000
/** Triangles past which a mesh is worth a tree, and milliseconds between two that are planted. */
const [DENSE, PLANT_EVERY] = [400, 40]

/**
 * The node that an object is the root of, or was. It outlives the registry: what a node that is gone
 * left in the scene is nobody's ground, unlike a mesh that never was part of any.
 */
const rootOf = new WeakMap<THREE.Object3D, string>()

/** A mesh with its box in the world, kept until the mesh moves or gets another geometry. */
type Solid = {
  mesh: THREE.Mesh
  /** The nearest node that it is a part of. */
  owner?: string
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
  let all: Solid[] = []
  let near: Solid[] = []
  let around = -1
  let [refreshed, revision] = [Number.NEGATIVE_INFINITY, -1]
  let plugins: unknown

  function refresh() {
    refreshed = performance.now()
    revision = sceneRegistry.revision
    plugins = useScene.getState().installedPlugins
    around = -1
    near = []
    all = []
    const skip = new Set<THREE.Object3D | undefined>([
      ...own,
      sceneRegistry.nodes.get(carId() ?? ''),
    ])
    for (const kind of Object.keys(sceneRegistry.byType)) {
      if (!isSoft(kind)) continue
      for (const id of sceneRegistry.byType[kind]!) skip.add(sceneRegistry.nodes.get(id))
    }
    for (const [id, root] of sceneRegistry.nodes) rootOf.set(root, id)
    const walk = (object: THREE.Object3D, above?: string, aboveIsGone = false) => {
      const { compilerPage, compilerProxy } = object.userData
      // What a batch draws in its place is hidden, and as solid as before.
      const shown = object.visible || heldReasons(object)?.has('batched')
      if (!shown || skip.has(object) || compilerPage || compilerProxy) return
      if (object instanceof CompilerStandIn) return
      const own = rootOf.get(object)
      const owner = own ?? above
      const gone = own === undefined ? aboveIsGone : sceneRegistry.nodes.get(own) !== object
      const mesh = object as THREE.Mesh & { [kind: string]: unknown }
      const plain = !(mesh.isInstancedMesh || mesh.isBatchedMesh || mesh.isSkinnedMesh)
      if (!gone && mesh.isMesh && plain && mesh.geometry.attributes.position)
        all.push(Object.assign(solidOf(mesh), { owner }))
      for (const child of object.children) walk(child, owner, gone)
    }
    walk(scene)
  }

  /** The solids between two corners and about them, however high or low they are. */
  function nearby(a: THREE.Vector3, b: THREE.Vector3): readonly Solid[] {
    const changed =
      revision !== sceneRegistry.revision || plugins !== useScene.getState().installedPlugins
    if (changed || performance.now() - refreshed > STALE) refresh()
    let moved = false
    if (around >= 0) {
      for (const solid of all) {
        if (
          solid.geometry !== solid.mesh.geometry ||
          !solid.matrix.equals(solid.mesh.matrixWorld)
        ) {
          moved = true
          break
        }
      }
    }
    const reach = Math.hypot(
      Math.max(Math.abs(a.x - middle.x), Math.abs(b.x - middle.x)),
      Math.max(Math.abs(a.z - middle.z), Math.abs(b.z - middle.z)),
    )
    if (!moved && reach <= around) return near
    middle.set((a.x + b.x) / 2, 0, (a.z + b.z) / 2)
    around = Math.max(NEARBY, Math.hypot(b.x - a.x, b.z - a.z) / 2 + DRIFT)
    near = all.filter((solid) => {
      const { min, max } = boxOf(solid)
      const across = Math.max(min.x - middle.x, middle.x - max.x, 0)
      return Math.hypot(across, Math.max(min.z - middle.z, middle.z - max.z, 0)) <= around
    })
    return near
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
    const { nodes } = useScene.getState()
    const kindOf = (id?: string) => nodes[id as AnyNodeId]?.type
    const hits: THREE.Intersection[] = []
    for (const solid of solids) {
      const { mesh } = solid
      if (!mesh.layers.test(ray.layers)) continue
      const box = boxOf(solid)
      if (!box.containsPoint(from)) {
        const entry = ray.ray.intersectBox(box, met)
        if (!entry || entry.distanceTo(from) > far) continue
      }
      // Deleted or uninstalled, and still mounted for a frame.
      if (solid.owner && (!kindOf(solid.owner) || isSoft(kindOf(solid.owner)))) continue
      const tree = mesh.raycast === THREE.Mesh.prototype.raycast ? treeOf(mesh) : null
      if (tree) tree.raycastObject3D(mesh, ray, hits)
      else mesh.raycast(ray, hits)
    }
    if (engine && compiled?.size !== 0) hits.push(...engine.compiler.pick(ray, undefined, compiled))
    let nearest = Number.POSITIVE_INFINITY
    for (const { face, object, distance } of hits) {
      if (!face || distance >= nearest) continue
      // The pointer finds a door by all of its opening. The car meets only its leaves.
      if ((object as THREE.Mesh).material === openingHitMaterial) continue
      const nodeId = object.userData.nodeId as string | undefined
      // Reject compiled/owned proxies whose document node was deleted or uninstalled; keep anonymous live geometry.
      if (nodeId !== undefined && (!kindOf(nodeId) || isSoft(kindOf(nodeId)))) continue
      const up = Math.abs(V().copy(face.normal).transformDirection(object.matrixWorld).y)
      if (up > 0.55 === floor) nearest = distance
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
      const few = listed(box.min, box.max).filter((solid) => boxOf(solid).intersectsBox(box))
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

  const tri = new ExtendedTriangle()
  const seg = new THREE.Line3()
  const capBox = new THREE.Box3()
  const partBox = new THREE.Box3()
  const partMat = new THREE.Matrix4()
  const [pTri, pSeg] = [V(), V()]

  function geometryHitsCapsule(
    geometry: THREE.BufferGeometry,
    matrix: THREE.Matrix4,
    radius: number,
  ): boolean {
    const pos = geometry.attributes.position
    if (!pos) return false
    const idx = geometry.index
    const start = geometry.drawRange.start
    const total = idx ? idx.count : pos.count
    const endIdx = Math.min(total, start + geometry.drawRange.count)
    for (let i = start; i + 2 < endIdx; i += 3) {
      const a = idx ? idx.getX(i) : i
      const b = idx ? idx.getX(i + 1) : i + 1
      const c = idx ? idx.getX(i + 2) : i + 2
      tri.a.fromBufferAttribute(pos, a).applyMatrix4(matrix)
      tri.b.fromBufferAttribute(pos, b).applyMatrix4(matrix)
      tri.c.fromBufferAttribute(pos, c).applyMatrix4(matrix)
      tri.needsUpdate = true
      if (tri.closestPointToSegment(seg, pTri, pSeg) < radius) return true
    }
    return false
  }

  function plainPartHitsCapsule(
    part: PlainMeshPart,
    matrix: THREE.Matrix4,
    radius: number,
  ): boolean {
    const { positions, indices } = part
    const count = indices ? indices.length : positions.length / 3
    for (let i = 0; i + 2 < count; i += 3) {
      const a = (indices ? indices[i]! : i) * 3
      const b = (indices ? indices[i + 1]! : i + 1) * 3
      const c = (indices ? indices[i + 2]! : i + 2) * 3
      tri.a.set(positions[a]!, positions[a + 1]!, positions[a + 2]!).applyMatrix4(matrix)
      tri.b.set(positions[b]!, positions[b + 1]!, positions[b + 2]!).applyMatrix4(matrix)
      tri.c.set(positions[c]!, positions[c + 1]!, positions[c + 2]!).applyMatrix4(matrix)
      tri.needsUpdate = true
      if (tri.closestPointToSegment(seg, pTri, pSeg) < radius) return true
    }
    return false
  }

  /** Whether a vertical standing capsule `[bottom, top]` with `radius` overlaps no solid obstacle. */
  function capsuleClear(bottom: THREE.Vector3, top: THREE.Vector3, radius: number): boolean {
    seg.set(bottom, top)
    capBox.makeEmpty().expandByPoint(bottom).expandByPoint(top).expandByScalar(radius)
    const { nodes } = useScene.getState()
    const kindOf = (id?: string) => nodes[id as AnyNodeId]?.type
    const ownCarId = carId()
    for (const solid of nearby(capBox.min, capBox.max)) {
      const { mesh } = solid
      if (!mesh.layers.test(ray.layers)) continue
      if (!boxOf(solid).intersectsBox(capBox)) continue
      if (solid.owner && (!kindOf(solid.owner) || isSoft(kindOf(solid.owner)))) continue
      const nodeId = mesh.userData.nodeId as string | undefined
      if (nodeId !== undefined && (!kindOf(nodeId) || isSoft(kindOf(nodeId)))) continue
      if (mesh.material === openingHitMaterial) continue
      if (geometryHitsCapsule(mesh.geometry, mesh.matrixWorld, radius)) return false
    }
    const compiler = engine?.compiler
    if (compiler?.cells) {
      compiler.root.updateWorldMatrix(true, false, true)
      for (const storey of compiler.storeys.values()) storey.updateWorldMatrix(false, false, true)
      for (const cell of compiler.cells.values()) {
        const storey = cell.group.parent
        if (!storey?.visible) continue
        const { matrixWorld } = storey
        if (!partBox.copy(cell.bounds).applyMatrix4(matrixWorld).intersectsBox(capBox)) continue
        for (const pageId of cell.pages) {
          const page = compiler.pages.get(pageId)!
          if (!partBox.copy(page.bounds).applyMatrix4(matrixWorld).intersectsBox(capBox)) continue
          for (const entry of page.entries.values()) {
            if (
              entry.pickOnly ||
              entry.swingOpen ||
              entry.part.pickable === false ||
              entry.part.visible === false ||
              entry.nodeId === ownCarId ||
              compiler.shown.nodeVisibility.get(entry.nodeId)?.visible === false ||
              !(compiler.shown.mask(entry) & ray.layers.mask)
            )
              continue
            const kind = kindOf(entry.nodeId)
            if (!kind || isSoft(kind)) continue
            partMat.multiplyMatrices(matrixWorld, compiler.shown.pose(entry))
            if (!copyBounds(partBox, entry.part, partMat).intersectsBox(capBox)) continue
            if (plainPartHitsCapsule(entry.part, partMat, radius)) return false
          }
        }
      }
    }
    return true
  }

  const clearance = (state: Drive.DrivingState, way: 1 | -1) => clearanceOf(cast, state, way)
  return { cast, ground, landing, clearance, capsuleClear }
}
