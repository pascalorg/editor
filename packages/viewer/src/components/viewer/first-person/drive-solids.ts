import * as THREE from 'three'
import { acceleratedRaycast, MeshBVH } from 'three-mesh-bvh'
import { guardedAcceleratedRaycast } from '../scene-bvh'

type Attribute = THREE.BufferAttribute | THREE.InterleavedBufferAttribute
export type DrawRange = { start: number; count: number }
type GeometryGroup = { start: number; count: number; materialIndex?: number }

/** Material-dependent drawn ranges and private BVH for one `Shape`. */
export type ShapeView = {
  ranges: readonly DrawRange[]
  validGroups: readonly GeometryGroup[]
  triangles: number
  tree?: MeshBVH
}

/** What a geometry was when it was last looked at. Another one takes its place once it is edited. */
type Shape = {
  geometry: THREE.BufferGeometry
  position: Attribute
  positionVersion: number
  index: THREE.BufferAttribute | null
  indexVersion: number
  start: number
  count: number
  groups: readonly number[]
  /** Around all of its vertices. Its own bounds may be of before an edit. */
  box: THREE.Box3
  sphere: THREE.Sphere
  views: Map<string, ShapeView>
}

/** One thing to stand on or run into: a mesh, or one of the many that an instanced mesh draws. */
export type Solid = {
  mesh: THREE.Mesh
  shape: Shape
  view: ShapeView
  /** From its vertices to the world. */
  world: THREE.Matrix4
  box: THREE.Box3
  /** What it is among the many of its mesh: a box of its own, and a part of the geometry. */
  one?: {
    id: number
    box: THREE.Box3
    start: number
    count: number
    ranges?: readonly DrawRange[]
    validGroups?: readonly GeometryGroup[]
  }
}

/** A mesh of the scene with the solids it is, kept until it moves or is edited. */
export type Source = {
  mesh: THREE.Mesh
  /** The nearest node that it is a part of. */
  owner?: string
  onlyDrawn: boolean
  shape: Shape | null
  materialKey: string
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
  for (const group of geometry.groups) out.push(group.start, group.count, group.materialIndex ?? 0)
  return out
}

function sameNumbers(a: readonly number[], groups: THREE.BufferGeometry['groups']) {
  if (a.length !== groups.length * 3) return false
  for (let i = 0; i < groups.length; i++) {
    const group = groups[i]!
    if (
      a[i * 3] !== group.start ||
      a[i * 3 + 1] !== group.count ||
      a[i * 3 + 2] !== (group.materialIndex ?? 0)
    )
      return false
  }
  return true
}

function materialKeyOf(material: THREE.Material | THREE.Material[] | undefined): string {
  if (!material) return '0'
  if (!Array.isArray(material)) return '1'
  let mask = 'a:'
  for (let i = 0; i < material.length; i++) mask += material[i] ? '1' : '0'
  return mask
}

function clipRanges(
  geometry: THREE.BufferGeometry,
  material: THREE.Material | THREE.Material[] | undefined,
  start: number,
  count: number,
): { ranges: DrawRange[]; validGroups: GeometryGroup[]; triangles: number } {
  const total = (geometry.index ?? geometry.attributes.position)?.count ?? 0
  const lo = Math.max(0, start)
  const hi = Math.min(total, start + count)
  const ranges: DrawRange[] = []
  const validGroups: GeometryGroup[] = []
  if (hi - lo >= 3 && material) {
    if (!Array.isArray(material)) {
      // Single material: Three.js ignores geometry.groups and draws/raycasts the full drawRange.
      const triVerts = Math.floor((hi - lo) / 3) * 3
      if (triVerts >= 3) ranges.push({ start: lo, count: triVerts })
    } else if (geometry.groups.length > 0) {
      // Material array: only groups with a defined material slot that intersect drawRange are active.
      for (const group of geometry.groups) {
        const materialIndex = group.materialIndex ?? 0
        if (!material[materialIndex]) continue
        const gLo = Math.max(lo, group.start)
        const gHi = Math.min(hi, group.start + group.count)
        const triVerts = Math.floor((gHi - gLo) / 3) * 3
        if (triVerts >= 3) {
          ranges.push({ start: gLo, count: triVerts })
          validGroups.push({ start: gLo, count: triVerts, materialIndex })
        }
      }
    }
  }
  const triangles = ranges.reduce((sum, range) => sum + range.count / 3, 0)
  return { ranges, validGroups, triangles }
}

function viewOf(
  shape: Shape,
  geometry: THREE.BufferGeometry,
  material: THREE.Material | THREE.Material[] | undefined,
  materialKey: string,
): ShapeView {
  const cached = shape.views.get(materialKey)
  if (cached) return cached
  const view: ShapeView = clipRanges(
    geometry,
    material,
    geometry.drawRange.start,
    geometry.drawRange.count,
  )
  shape.views.set(materialKey, view)
  return view
}

const isOf = (shape: Shape, geometry: THREE.BufferGeometry) => {
  const { attributes, index, drawRange, groups } = geometry
  return (
    shape.geometry === geometry &&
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
  const shape: Shape = {
    geometry,
    position,
    positionVersion,
    index,
    indexVersion: index?.version ?? 0,
    start: drawRange.start,
    count: drawRange.count,
    groups: groupsOf(geometry),
    box,
    sphere: sameVertices ? known.sphere : box.getBoundingSphere(new THREE.Sphere()),
    views: new Map(),
  }
  shapes.set(geometry, shape)
  return shape
}

export const sourceOf = (mesh: THREE.Mesh): Source => ({
  mesh,
  onlyDrawn: false,
  shape: null,
  materialKey: '',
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

function* solidsOf({ mesh, matrix }: Source, shape: Shape, view: ShapeView): Generator<Solid> {
  const place = (world: THREE.Matrix4, box: THREE.Box3): Pick<Solid, 'world' | 'box'> => ({
    world,
    // A picture on a wall is flat: a box without a thickness is easily missed by a ray.
    box: box.clone().applyMatrix4(world).expandByScalar(1e-3),
  })
  const at = () => new THREE.Matrix4().multiplyMatrices(matrix, local)
  const instances = asInstances(mesh)
  const batch = asBatch(mesh)
  if (instances) {
    if (view.triangles === 0) return
    const { box, start, count } = shape
    for (let i = 0; i < Math.min(instances.count, instances.instanceMatrix.count); i++) {
      instances.getMatrixAt(i, local)
      yield { mesh, shape, view, one: { id: i, box, start, count }, ...place(at(), box) }
    }
  } else if (batch) {
    if (!mesh.material || (Array.isArray(mesh.material) && !mesh.material.some(Boolean))) return
    const parts = new Map<number, Omit<NonNullable<Solid['one']>, 'id'> | null>()
    for (const [id, { active, visible, geometryIndex }] of batch._instanceInfo.entries()) {
      if (!active || !visible) continue
      let one = parts.get(geometryIndex)
      if (one === undefined) {
        const range = batch.getGeometryRangeAt(geometryIndex)
        const clipped = range
          ? clipRanges(mesh.geometry, mesh.material, range.start, range.count)
          : null
        if (!range || !clipped || clipped.triangles === 0) {
          one = null
        } else {
          const box = new THREE.Box3()
          for (const { start, count } of clipped.ranges) {
            for (let k = start; k < start + count; k++)
              box.expandByPoint(
                point.fromBufferAttribute(shape.position, shape.index?.getX(k) ?? k),
              )
          }
          one = box.isEmpty()
            ? null
            : {
                box,
                start: range.start,
                count: range.count,
                ranges: clipped.ranges,
                validGroups: clipped.validGroups,
              }
        }
        parts.set(geometryIndex, one)
      }
      if (!one) continue
      batch.getMatrixAt(id, local)
      yield { mesh, shape, view, one: { id, ...one }, ...place(at(), one.box) }
    }
  } else if (view.triangles > 0) {
    yield { mesh, shape, view, ...place(matrix.clone(), shape.box) }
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
  const materialKey = materialKeyOf(mesh.material)
  const many = manyOf(mesh)
  if (
    shape === source.shape &&
    materialKey === source.materialKey &&
    matrix.equals(mesh.matrixWorld) &&
    isSame(many, source.many)
  )
    return false
  matrix.copy(mesh.matrixWorld)
  Object.assign(source, { shape, materialKey, many })
  const view = shape ? viewOf(shape, mesh.geometry, mesh.material, materialKey) : null
  source.solids = shape && view ? [...solidsOf(source, shape, view)] : []
  return true
}

/** Triangles past which a mesh is worth a tree, and milliseconds between two that are planted. */
const [DENSE, PLANT_EVERY] = [400, 40]
let planted = Number.NEGATIVE_INFINITY

/**
 * The road, the sand and the seabed have a hundred thousand triangles each, and a ray would try all
 * of them. Kept beside the geometries and not on them: others take a tree there for a sign of theirs.
 */
export function treeOf({ mesh, view, one }: Solid): MeshBVH | null {
  // The tree of a batch would be of all that it can draw, even when sharing a geometry with a plain mesh.
  if (mesh.morphTargetInfluences || (one && asBatch(mesh))) return null
  if (view.tree) return view.tree
  if (view.triangles < DENSE) return null
  // three-mesh-bvh rounds primitive offsets down to multiples of 3; bypass acceleration for unaligned starts.
  if (mesh.geometry.drawRange.start % 3 !== 0 || view.ranges.some((range) => range.start % 3 !== 0))
    return null
  // One at a time: a frame that waits for a tree is better off with a slow ray.
  if (performance.now() - planted < PLANT_EVERY) return null
  const bvhGeometry = new THREE.BufferGeometry()
  bvhGeometry.index = mesh.geometry.index
  bvhGeometry.attributes = mesh.geometry.attributes
  if (!Array.isArray(mesh.material) && view.ranges.length === 1) {
    bvhGeometry.setDrawRange(view.ranges[0]!.start, view.ranges[0]!.count)
  } else {
    bvhGeometry.setDrawRange(mesh.geometry.drawRange.start, mesh.geometry.drawRange.count)
  }
  bvhGeometry.groups = view.validGroups.map((group) => ({ ...group }))
  view.tree = new MeshBVH(bvhGeometry, { indirect: true, setBoundingBox: false })
  planted = performance.now()
  return view.tree
}

/** Stands for one of many while a ray is cast at it. */
const stand = new THREE.Mesh(new THREE.BufferGeometry())
const emptyMaterial = stand.material

/** The hits of a ray with a solid, as it is now: three goes by bounds that may be of before an edit. */
export function raycastSolid(solid: Solid, ray: THREE.Raycaster, hits: THREE.Intersection[]) {
  const { mesh, shape, view } = solid
  if (solid.one) {
    const { id, box, start, count, ranges, validGroups } = solid.one
    const batch = asBatch(mesh)
    const activeRanges = batch ? ranges : view.ranges
    if (!activeRanges?.length) return
    const { index, attributes } = mesh.geometry
    const sphere = box.getBoundingSphere(new THREE.Sphere())
    Object.assign(stand.geometry, {
      index,
      attributes,
      groups: (batch ? (validGroups ?? []) : view.validGroups) as GeometryGroup[],
      boundingBox: box,
      boundingSphere: sphere,
    })
    if (!Array.isArray(mesh.material)) {
      stand.geometry.setDrawRange(activeRanges[0]!.start, activeRanges[0]!.count)
    } else {
      stand.geometry.setDrawRange(start, count)
    }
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
  if (view.triangles === 0) return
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
  const { boundingBox, boundingSphere, groups, drawRange } = geometry
  const [drawStart, drawCount] = [drawRange.start, drawRange.count]
  const filterGroups = Array.isArray(mesh.material)
  Object.assign(geometry, {
    boundingBox: shape.box,
    boundingSphere: shape.sphere,
    ...(filterGroups ? { groups: view.validGroups } : {}),
  })
  if (!filterGroups) geometry.setDrawRange(view.ranges[0]!.start, view.ranges[0]!.count)
  try {
    if (plain) THREE.Mesh.prototype.raycast.call(mesh, ray, hits)
    else mesh.raycast(ray, hits)
  } finally {
    Object.assign(geometry, { boundingBox, boundingSphere, groups })
    geometry.setDrawRange(drawStart, drawCount)
  }
}
