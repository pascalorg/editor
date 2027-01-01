import * as THREE from 'three'
import { acceleratedRaycast, MeshBVH } from 'three-mesh-bvh'
import { guardedAcceleratedRaycast } from '../scene-bvh'

type Attribute = THREE.BufferAttribute | THREE.InterleavedBufferAttribute

/** What a geometry was when it was last looked at. Another one takes its place once it is edited. */
type Shape = {
  position: Attribute
  positionVersion: number
  index: THREE.BufferAttribute | null
  indexVersion: number
  start: number
  count: number
  /** Around all of its vertices. Its own bounds may be of before an edit. */
  box: THREE.Box3
  sphere: THREE.Sphere
  tree?: MeshBVH
}

/** One thing to stand on or run into: a mesh, or one of the many that an instanced mesh draws. */
export type Solid = {
  mesh: THREE.Mesh
  shape: Shape
  /** From its vertices to the world. */
  world: THREE.Matrix4
  box: THREE.Box3
  /** What it is among the many of its mesh: a box of its own, and a part of the geometry. */
  one?: { id: number; box: THREE.Box3; start: number; count: number }
}

/** A mesh of the scene with the solids it is, kept until it moves or is edited. */
export type Source = {
  mesh: THREE.Mesh
  /** The nearest node that it is a part of. */
  owner?: string
  shape: Shape | null
  matrix: THREE.Matrix4
  many: readonly unknown[] | null
  solids: Solid[]
}

/** Three has no list of the instances of a batch that are in use, and throws at a look at others. */
type Batch = THREE.BatchedMesh & {
  _matricesTexture: THREE.DataTexture
  _instanceInfo: readonly { active: boolean; visible: boolean; geometryIndex: number }[]
}

const asInstances = (mesh: THREE.Mesh) =>
  (mesh as THREE.InstancedMesh).isInstancedMesh ? (mesh as THREE.InstancedMesh) : null
const asBatch = (mesh: THREE.Mesh) =>
  (mesh as THREE.BatchedMesh).isBatchedMesh ? (mesh as Batch) : null

const versionOf = (attribute: Attribute) =>
  'version' in attribute ? attribute.version : attribute.data.version

const shapes = new WeakMap<THREE.BufferGeometry, Shape>()
const measured = new THREE.BufferGeometry()

function measure({ attributes, morphAttributes, morphTargetsRelative }: THREE.BufferGeometry) {
  measured.attributes = { position: attributes.position! }
  Object.assign(measured, { morphAttributes, morphTargetsRelative, boundingBox: null })
  measured.computeBoundingBox()
  return measured.boundingBox!
}

const isOf = (shape: Shape, { attributes, index, drawRange }: THREE.BufferGeometry) =>
  shape.position === attributes.position &&
  shape.positionVersion === versionOf(shape.position) &&
  shape.index === index &&
  shape.indexVersion === (index?.version ?? 0) &&
  shape.start === drawRange.start &&
  shape.count === drawRange.count

function shapeOf(geometry: THREE.BufferGeometry): Shape | null {
  const position = geometry.attributes.position
  if (!position) return null
  const known = shapes.get(geometry)
  if (known && isOf(known, geometry)) return known
  const positionVersion = versionOf(position)
  const sameVertices = known?.position === position && known.positionVersion === positionVersion
  const box = sameVertices ? known.box : measure(geometry)
  const { index, drawRange } = geometry
  const shape: Shape = {
    position,
    positionVersion,
    index,
    indexVersion: index?.version ?? 0,
    start: drawRange.start,
    count: drawRange.count,
    box,
    sphere: sameVertices ? known.sphere : box.getBoundingSphere(new THREE.Sphere()),
  }
  shapes.set(geometry, shape)
  return shape
}

export const sourceOf = (mesh: THREE.Mesh): Source => ({
  mesh,
  shape: null,
  // Of no mesh: the first look reads it.
  matrix: new THREE.Matrix4().set(
    ...(Array(16).fill(Number.NaN) as Parameters<THREE.Matrix4['set']>),
  ),
  many: null,
  solids: [],
})

/** All that the places of an instanced mesh depend on, and what each instance of a batch draws. */
function manyOf(mesh: THREE.Mesh): readonly unknown[] | null {
  const instances = asInstances(mesh)
  if (instances)
    return [instances.instanceMatrix, instances.instanceMatrix.version, instances.count]
  const batch = asBatch(mesh)
  if (!batch) return null
  const { _matricesTexture: matrices, _instanceInfo: info } = batch
  const drawn = info.map((one) => (one.active && one.visible ? one.geometryIndex : -1))
  return [matrices, matrices.version, ...drawn]
}

const isSame = (a: readonly unknown[] | null, b: readonly unknown[] | null) =>
  a === b || (!!a && a.length === b?.length && a.every((value, i) => value === b[i]))

const local = new THREE.Matrix4()
const point = new THREE.Vector3()

function* solidsOf({ mesh, matrix }: Source, shape: Shape): Generator<Solid> {
  const place = (world: THREE.Matrix4, box: THREE.Box3): Pick<Solid, 'world' | 'box'> => ({
    world,
    // A picture on a wall is flat: a box without a thickness is easily missed by a ray.
    box: box.clone().applyMatrix4(world).expandByScalar(1e-3),
  })
  const at = () => new THREE.Matrix4().multiplyMatrices(matrix, local)
  const instances = asInstances(mesh)
  const batch = asBatch(mesh)
  if (instances) {
    const { box, start, count } = shape
    for (let i = 0; i < Math.min(instances.count, instances.instanceMatrix.count); i++) {
      instances.getMatrixAt(i, local)
      yield { mesh, shape, one: { id: i, box, start, count }, ...place(at(), box) }
    }
  } else if (batch) {
    const parts = new Map<number, Omit<NonNullable<Solid['one']>, 'id'>>()
    for (const [id, { active, visible, geometryIndex }] of batch._instanceInfo.entries()) {
      if (!active || !visible) continue
      let one = parts.get(geometryIndex)
      if (!one) {
        const { start, count } = batch.getGeometryRangeAt(geometryIndex)!
        const box = new THREE.Box3()
        for (let k = start; k < start + count; k++)
          box.expandByPoint(point.fromBufferAttribute(shape.position, shape.index?.getX(k) ?? k))
        one = { box, start, count }
        parts.set(geometryIndex, one)
      }
      batch.getMatrixAt(id, local)
      yield { mesh, shape, one: { id, ...one }, ...place(at(), one.box) }
    }
  } else yield { mesh, shape, ...place(matrix.clone(), shape.box) }
}

/** Reads a mesh again if it is not as it was. Returns whether its solids are others now. */
export function readSource(source: Source): boolean {
  const { mesh, matrix } = source
  const shape =
    source.shape && isOf(source.shape, mesh.geometry) ? source.shape : shapeOf(mesh.geometry)
  const many = manyOf(mesh)
  if (shape === source.shape && matrix.equals(mesh.matrixWorld) && isSame(many, source.many))
    return false
  matrix.copy(mesh.matrixWorld)
  Object.assign(source, { shape, many })
  source.solids = shape ? [...solidsOf(source, shape)] : []
  return true
}

/**
 * Drawn in the place of others that are in the scene too, and no solid of its own: the batch of the
 * items of a level, the trees of a tile. Nor are many of something that no ray is to meet: rain, dust.
 */
export function isOnlyDrawn({ raycast, userData }: THREE.Mesh, { one }: Solid) {
  return raycast.length === 0 && (!!one || userData.pascalExport === 'strip')
}

/** Triangles past which a mesh is worth a tree, and milliseconds between two that are planted. */
const [DENSE, PLANT_EVERY] = [400, 40]
let planted = Number.NEGATIVE_INFINITY

/**
 * The road, the sand and the seabed have a hundred thousand triangles each, and a ray would try all
 * of them. Kept beside the geometries and not on them: others take a tree there for a sign of theirs.
 */
export function treeOf({ mesh, shape, one }: Solid): MeshBVH | null {
  if (shape.tree) return mesh.morphTargetInfluences ? null : shape.tree
  // The tree of a batch would be of all that it can draw.
  if (mesh.morphTargetInfluences || (one && asBatch(mesh))) return null
  if ((shape.index ?? shape.position).count / 3 < DENSE) return null
  // One at a time: a frame that waits for a tree is better off with a slow ray.
  if (performance.now() - planted < PLANT_EVERY) return null
  shape.tree = new MeshBVH(mesh.geometry, { indirect: true })
  planted = performance.now()
  return shape.tree
}

/** What a tree that others keep on a geometry was made of, or null where it is of before an edit. */
const madeOf = new WeakMap<object, Shape | null>()
const treeBox = new THREE.Box3()

function isUpToDate({ mesh, shape }: Solid) {
  const tree = mesh.geometry.boundsTree
  if (!tree) return true
  if (!madeOf.has(tree)) {
    const { min, max } = tree.getBoundingBox(treeBox)
    const off = Math.max(min.distanceTo(shape.box.min), max.distanceTo(shape.box.max))
    madeOf.set(tree, off < 1e-4 * (1 + shape.sphere.radius) ? shape : null)
  }
  return madeOf.get(tree) === shape
}

/** Stands for one of many while a ray is cast at it. */
const stand = new THREE.Mesh(new THREE.BufferGeometry())

/** The hits of a ray with a solid, as it is now: three goes by bounds that may be of before an edit. */
export function raycastSolid(solid: Solid, ray: THREE.Raycaster, hits: THREE.Intersection[]) {
  const { mesh, shape } = solid
  if (solid.one) {
    const { id, box, start, count } = solid.one
    const { index, attributes, groups } = mesh.geometry
    const sphere = box.getBoundingSphere(new THREE.Sphere())
    Object.assign(stand.geometry, {
      index,
      attributes,
      groups,
      boundingBox: box,
      boundingSphere: sphere,
    })
    stand.geometry.setDrawRange(start, count)
    stand.material = mesh.material
    stand.matrixWorld.copy(solid.world)
    const from = hits.length
    const tree = treeOf(solid)
    if (tree) tree.raycastObject3D(stand, ray, hits)
    else stand.raycast(ray, hits)
    const name = asBatch(mesh) ? 'batchId' : 'instanceId'
    for (let i = from; i < hits.length; i++) Object.assign(hits[i]!, { object: mesh, [name]: id })
    return
  }
  const { raycast, geometry } = mesh
  const byTree = raycast === guardedAcceleratedRaycast || raycast === acceleratedRaycast
  const plain = raycast === THREE.Mesh.prototype.raycast || (byTree && !isUpToDate(solid))
  const tree = plain ? treeOf(solid) : null
  if (tree) {
    tree.raycastObject3D(mesh, ray, hits)
    return
  }
  const { boundingBox, boundingSphere } = geometry
  Object.assign(geometry, { boundingBox: shape.box, boundingSphere: shape.sphere })
  try {
    if (plain) THREE.Mesh.prototype.raycast.call(mesh, ray, hits)
    else mesh.raycast(ray, hits)
  } finally {
    Object.assign(geometry, { boundingBox, boundingSphere })
  }
}
