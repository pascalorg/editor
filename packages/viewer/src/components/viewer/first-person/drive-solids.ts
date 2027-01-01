import * as THREE from 'three'
import { acceleratedRaycast, MeshBVH } from 'three-mesh-bvh'
import { guardedAcceleratedRaycast } from '../scene-bvh'

type Attribute = THREE.BufferAttribute | THREE.InterleavedBufferAttribute
export type DrawRange = { start: number; count: number }

/** What a geometry was when it was last looked at. Another one takes its place once it is edited. */
type Shape = {
  position: Attribute
  positionVersion: number
  index: THREE.BufferAttribute | null
  indexVersion: number
  start: number
  count: number
  groups: readonly number[]
  ranges: readonly DrawRange[]
  triangles: number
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
  onlyDrawn: boolean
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
export const asBatch = (mesh: THREE.Mesh) =>
  (mesh as THREE.BatchedMesh).isBatchedMesh ? (mesh as Batch) : null

const versionOf = (attribute: Attribute) =>
  'version' in attribute ? attribute.version : attribute.data.version

const shapes = new WeakMap<THREE.BufferGeometry, Shape>()
const measured = new THREE.BufferGeometry()

function measure({ attributes, morphAttributes, morphTargetsRelative }: THREE.BufferGeometry) {
  measured.attributes = { position: attributes.position! }
  Object.assign(measured, { morphAttributes, morphTargetsRelative, boundingBox: null })
  try {
    measured.computeBoundingBox()
    return measured.boundingBox!
  } finally {
    measured.attributes = {}
    Object.assign(measured, {
      morphAttributes: {},
      morphTargetsRelative: false,
      boundingBox: null,
    })
  }
}

function groupsOf(geometry: THREE.BufferGeometry): number[] {
  const out: number[] = []
  for (const group of geometry.groups) out.push(group.start, group.count)
  return out
}

function sameNumbers(a: readonly number[], groups: THREE.BufferGeometry['groups']) {
  if (a.length !== groups.length * 2) return false
  for (let i = 0; i < groups.length; i++) {
    if (a[i * 2] !== groups[i]!.start || a[i * 2 + 1] !== groups[i]!.count) return false
  }
  return true
}

function effectiveRanges(geometry: THREE.BufferGeometry): DrawRange[] {
  const total = (geometry.index ?? geometry.attributes.position)?.count ?? 0
  const lo = Math.max(0, geometry.drawRange.start)
  const hi = Math.min(total, geometry.drawRange.start + geometry.drawRange.count)
  if (hi - lo < 3) return []
  if (!geometry.groups.length) return [{ start: lo, count: hi - lo }]
  const out: DrawRange[] = []
  for (const group of geometry.groups) {
    const gLo = Math.max(lo, group.start)
    const gHi = Math.min(hi, group.start + group.count)
    if (gHi - gLo >= 3) out.push({ start: gLo, count: gHi - gLo })
  }
  return out
}

const isOf = (shape: Shape, geometry: THREE.BufferGeometry) => {
  const { attributes, index, drawRange, groups } = geometry
  return (
    shape.position === attributes.position &&
    shape.positionVersion === versionOf(shape.position) &&
    shape.index === index &&
    shape.indexVersion === (index?.version ?? 0) &&
    shape.start === drawRange.start &&
    shape.count === drawRange.count &&
    sameNumbers(shape.groups, groups)
  )
}

function shapeOf(geometry: THREE.BufferGeometry): Shape | null {
  const position = geometry.attributes.position
  if (!position) return null
  const known = shapes.get(geometry)
  if (known && isOf(known, geometry)) return known
  const positionVersion = versionOf(position)
  const sameVertices = known?.position === position && known.positionVersion === positionVersion
  const box = sameVertices ? known.box : measure(geometry)
  const { index, drawRange } = geometry
  const ranges = effectiveRanges(geometry)
  const triangles = ranges.reduce((sum, range) => sum + Math.floor(range.count / 3), 0)
  const shape: Shape = {
    position,
    positionVersion,
    index,
    indexVersion: index?.version ?? 0,
    start: drawRange.start,
    count: drawRange.count,
    groups: groupsOf(geometry),
    ranges,
    triangles,
    box,
    sphere: sameVertices ? known.sphere : box.getBoundingSphere(new THREE.Sphere()),
  }
  shapes.set(geometry, shape)
  return shape
}

export const sourceOf = (mesh: THREE.Mesh): Source => ({
  mesh,
  onlyDrawn: false,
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

/**
 * Drawn in the place of others that are in the scene too, and no solid of its own: the batch of the
 * items of a level, the trees of a tile. Nor are many of something that no ray is to meet: rain, dust.
 */
export function isOnlyDrawnMesh(mesh: THREE.Mesh) {
  return (
    mesh.raycast.length === 0 &&
    (!!asInstances(mesh) || !!asBatch(mesh) || mesh.userData.pascalExport === 'strip')
  )
}

export function isOnlyDrawn(mesh: THREE.Mesh, { one }: Solid) {
  return mesh.raycast.length === 0 && (!!one || mesh.userData.pascalExport === 'strip')
}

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
    if (shape.triangles === 0) return
    const { box, start, count } = shape
    for (let i = 0; i < Math.min(instances.count, instances.instanceMatrix.count); i++) {
      instances.getMatrixAt(i, local)
      yield { mesh, shape, one: { id: i, box, start, count }, ...place(at(), box) }
    }
  } else if (batch) {
    const parts = new Map<number, Omit<NonNullable<Solid['one']>, 'id'> | null>()
    for (const [id, { active, visible, geometryIndex }] of batch._instanceInfo.entries()) {
      if (!active || !visible) continue
      let one = parts.get(geometryIndex)
      if (one === undefined) {
        const range = batch.getGeometryRangeAt(geometryIndex)
        if (!range || range.count < 3) {
          one = null
        } else {
          const { start, count } = range
          const box = new THREE.Box3()
          for (let k = start; k < start + count; k++)
            box.expandByPoint(point.fromBufferAttribute(shape.position, shape.index?.getX(k) ?? k))
          one = box.isEmpty() ? null : { box, start, count }
        }
        parts.set(geometryIndex, one)
      }
      if (!one) continue
      batch.getMatrixAt(id, local)
      yield { mesh, shape, one: { id, ...one }, ...place(at(), one.box) }
    }
  } else if (shape.triangles > 0) {
    yield { mesh, shape, ...place(matrix.clone(), shape.box) }
  }
}

/** Reads a mesh again if it is not as it was. Returns whether its solids are others now. */
export function readSource(source: Source): boolean {
  const { mesh, matrix } = source
  if (isOnlyDrawnMesh(mesh)) {
    const changed = !source.onlyDrawn || source.solids.length > 0
    source.onlyDrawn = true
    source.solids = []
    return changed
  }
  if (source.onlyDrawn) {
    source.onlyDrawn = false
    source.shape = null
    source.many = null
  }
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
  if (shape.triangles < DENSE) return null
  // One at a time: a frame that waits for a tree is better off with a slow ray.
  if (performance.now() - planted < PLANT_EVERY) return null
  shape.tree = new MeshBVH(mesh.geometry, { indirect: true })
  planted = performance.now()
  return shape.tree
}

/** Stands for one of many while a ray is cast at it. */
const stand = new THREE.Mesh(new THREE.BufferGeometry())
const emptyMaterial = stand.material

/** The hits of a ray with a solid, as it is now: three goes by bounds that may be of before an edit. */
export function raycastSolid(solid: Solid, ray: THREE.Raycaster, hits: THREE.Intersection[]) {
  const { mesh, shape } = solid
  if (solid.one) {
    const { id, box, start, count } = solid.one
    const batch = asBatch(mesh)
    if (batch ? count < 3 : shape.triangles === 0) return
    const { index, attributes, groups } = mesh.geometry
    const sphere = box.getBoundingSphere(new THREE.Sphere())
    Object.assign(stand.geometry, {
      index,
      attributes,
      groups: batch ? [] : groups,
      boundingBox: box,
      boundingSphere: sphere,
    })
    stand.geometry.setDrawRange(start, count)
    stand.material = mesh.material
    stand.matrixWorld.copy(solid.world)
    const from = hits.length
    try {
      const tree = treeOf(solid)
      if (tree) tree.raycastObject3D(stand, ray, hits)
      else stand.raycast(ray, hits)
    } finally {
      Object.assign(stand.geometry, {
        index: null,
        attributes: {},
        groups: [],
        boundingBox: null,
        boundingSphere: null,
      })
      stand.geometry.setDrawRange(0, Number.POSITIVE_INFINITY)
      stand.material = emptyMaterial
    }
    const name = batch ? 'batchId' : 'instanceId'
    for (let i = from; i < hits.length; i++) Object.assign(hits[i]!, { object: mesh, [name]: id })
    return
  }
  if (shape.triangles === 0) return
  const { raycast, geometry } = mesh
  const byTree = raycast === guardedAcceleratedRaycast || raycast === acceleratedRaycast
  // External BVH provenance (drawRange, groups, attribute versions) is unknown; always use our
  // validated private tree or native Three raycast instead of trusting `geometry.boundsTree`.
  const plain = raycast === THREE.Mesh.prototype.raycast || byTree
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
