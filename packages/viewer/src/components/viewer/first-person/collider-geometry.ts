import * as THREE from 'three'
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js'
import { computeBoundsTree, disposeBoundsTree, MeshBVH, type SerializedBVH } from 'three-mesh-bvh'
import { walkColliderRaycast } from './collision-index'

export const COLLIDER_MATERIAL = new THREE.MeshBasicMaterial()
const COLLIDER_USER_DATA = {
  type: 'STATIC',
  friction: 0.8,
  restitution: 0.05,
  excludeFloatHit: false,
  excludeCollisionCheck: false,
}

export function isMesh(object: THREE.Object3D): object is THREE.Mesh {
  return 'isMesh' in object && (object as THREE.Mesh).isMesh
}

export function isColliderMaterialVisible(material: THREE.Material | THREE.Material[]) {
  return Array.isArray(material) ? material.some((entry) => entry.visible) : material.visible
}

export function createBoxColliderGeometry(width: number, height: number, depth: number) {
  const sourceGeometry = new THREE.BoxGeometry(width, height, depth).toNonIndexed()
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', sourceGeometry.getAttribute('position').clone())
  geometry.setAttribute('normal', sourceGeometry.getAttribute('normal').clone())
  sourceGeometry.dispose()
  return geometry
}

// Decode any attribute (interleaved, quantized/normalized integer, Float64…) into a
// plain, non-normalized Float32Array BufferAttribute. mergeGeometries() requires every
// merged geometry to share the same typed-array constructor for matching attributes, so
// imported item GLBs using KHR_mesh_quantization or interleaved buffers must be coerced
// to Float32 to match wall/slab geometry.
function toFloat32Attribute(source: THREE.BufferAttribute | THREE.InterleavedBufferAttribute) {
  const itemSize = source.itemSize
  const array = new Float32Array(source.count * itemSize)
  for (let i = 0; i < source.count; i++) {
    const offset = i * itemSize
    array[offset] = source.getX(i)
    if (itemSize > 1) array[offset + 1] = source.getY(i)
    if (itemSize > 2) array[offset + 2] = source.getZ(i)
    if (itemSize > 3) array[offset + 3] = source.getW(i)
  }
  return new THREE.BufferAttribute(array, itemSize)
}

export function applyWorldMatrixPreservingWinding(
  geometry: THREE.BufferGeometry,
  matrix: THREE.Matrix4,
) {
  geometry.applyMatrix4(matrix)
  if (matrix.determinant() < 0) {
    const index = geometry.getIndex()
    if (index) {
      for (let i = 0; i + 2 < index.count; i += 3) {
        const b = index.getX(i + 1)
        index.setX(i + 1, index.getX(i + 2))
        index.setX(i + 2, b)
      }
      index.needsUpdate = true
    } else {
      const pos = geometry.getAttribute('position')
      if (pos) {
        for (let i = 0; i + 2 < pos.count; i += 3) {
          const bx = pos.getX(i + 1)
          const by = pos.getY(i + 1)
          const bz = pos.getZ(i + 1)
          pos.setXYZ(i + 1, pos.getX(i + 2), pos.getY(i + 2), pos.getZ(i + 2))
          pos.setXYZ(i + 2, bx, by, bz)
        }
        pos.needsUpdate = true
      }
    }
    geometry.computeVertexNormals()
  }
}

export function cloneWorldGeometry(mesh: THREE.Mesh) {
  const sourceGeometry = mesh.geometry
  if (sourceGeometry.userData?.placeholder) return null
  const position = sourceGeometry.getAttribute('position')
  if (!position || position.count < 3) return null

  const workingGeometry = sourceGeometry.index
    ? sourceGeometry.toNonIndexed()
    : sourceGeometry.clone()
  const cleanGeometry = new THREE.BufferGeometry()
  cleanGeometry.setAttribute(
    'position',
    toFloat32Attribute(workingGeometry.getAttribute('position')),
  )

  const normal = workingGeometry.getAttribute('normal')
  if (normal) {
    cleanGeometry.setAttribute('normal', toFloat32Attribute(normal))
  } else {
    cleanGeometry.computeVertexNormals()
  }

  applyWorldMatrixPreservingWinding(cleanGeometry, mesh.matrixWorld)
  workingGeometry.dispose()

  const worldPosition = cleanGeometry.getAttribute('position')
  if (!worldPosition || worldPosition.count < 3) {
    cleanGeometry.dispose()
    return null
  }

  cleanGeometry.computeBoundingBox()
  const bounds = cleanGeometry.boundingBox
  if (!bounds || bounds.isEmpty() || bounds.min.distanceToSquared(bounds.max) <= 1e-12) {
    cleanGeometry.dispose()
    return null
  }

  return cleanGeometry
}

export function mergeColliderGeometries(
  geometries: THREE.BufferGeometry[],
): THREE.BufferGeometry | null {
  const normalized: THREE.BufferGeometry[] = []
  let totalVertices = 0
  for (const geometry of geometries) {
    const part = geometry.index ? geometry.toNonIndexed() : geometry
    const pos = part.getAttribute('position')
    if (!pos || pos.count < 3) {
      if (part !== geometry) part.dispose()
      continue
    }
    normalized.push(part)
    totalVertices += pos.count
  }

  if (normalized.length === 0) {
    for (const geometry of geometries) geometry.dispose()
    return null
  }

  const vertexSourceGroups = new Int32Array(totalVertices)
  let vertexOffset = 0
  for (let groupIndex = 0; groupIndex < normalized.length; groupIndex += 1) {
    const count = normalized[groupIndex]!.getAttribute('position').count
    vertexSourceGroups.fill(groupIndex, vertexOffset, vertexOffset + count)
    vertexOffset += count
  }

  const mergedGeometry = mergeGeometries(normalized, false)
  for (const geometry of new Set([...normalized, ...geometries])) geometry.dispose()

  if (!mergedGeometry || mergedGeometry.getAttribute('position') == null) {
    mergedGeometry?.dispose()
    return null
  }

  mergedGeometry.userData.colliderVertexSourceGroups = vertexSourceGroups
  return mergedGeometry
}

export const VERTICES_PER_SLICE = 1536

/** Read only collision attributes. Expanding one dense indexed mesh with
 * toNonIndexed() also copies all of its UV, tangent, skin and color channels. */
export function* extractTriangles(source: THREE.BufferGeometry, matrix: THREE.Matrix4) {
  const position = source.getAttribute('position')
  const index = source.index
  const count = index?.count ?? position.count
  const points = new Float32Array(count * 3)
  const normals = new Float32Array(count * 3)
  const bounds = new THREE.Box3()
  const a = new THREE.Vector3()
  const b = new THREE.Vector3()
  const c = new THREE.Vector3()
  const normal = new THREE.Vector3()
  const reverse = matrix.determinant() < 0
  const read = (point: THREE.Vector3, i: number) => {
    point.fromBufferAttribute(position, index ? index.getX(i) : i).applyMatrix4(matrix)
    bounds.expandByPoint(point)
  }
  for (let i = 0; i + 2 < count; i += 3) {
    if (i % VERTICES_PER_SLICE === 0) yield true
    read(a, i)
    read(b, i + (reverse ? 2 : 1))
    read(c, i + (reverse ? 1 : 2))
    a.toArray(points, i * 3)
    b.toArray(points, i * 3 + 3)
    c.toArray(points, i * 3 + 6)
    THREE.Triangle.getNormal(a, b, c, normal)
    normal.toArray(normals, i * 3)
    normal.toArray(normals, i * 3 + 3)
    normal.toArray(normals, i * 3 + 6)
  }
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.BufferAttribute(points, 3))
  geometry.setAttribute('normal', new THREE.BufferAttribute(normals, 3))
  geometry.boundingBox = bounds
  geometry.boundingSphere = bounds.getBoundingSphere(new THREE.Sphere())
  return geometry
}

export function createColliderMesh(geometry: THREE.BufferGeometry, serialized?: SerializedBVH) {
  const bvhGeometry = geometry as THREE.BufferGeometry & {
    computeBoundsTree?: typeof computeBoundsTree
    disposeBoundsTree?: typeof disposeBoundsTree
  }

  ;(bvhGeometry as any).computeBoundsTree = computeBoundsTree
  ;(bvhGeometry as any).disposeBoundsTree = disposeBoundsTree
  if (serialized)
    bvhGeometry.boundsTree = MeshBVH.deserialize(serialized, geometry, { setIndex: false })
  else
    bvhGeometry.computeBoundsTree?.({
      targetLeafSize: 12,
      strategy: 0,
    } as never)
  if (!bvhGeometry.boundingBox) bvhGeometry.computeBoundingBox()

  const mesh = new THREE.Mesh(bvhGeometry, COLLIDER_MATERIAL)
  mesh.raycast = walkColliderRaycast
  mesh.visible = true
  mesh.userData = { ...COLLIDER_USER_DATA }
  mesh.updateMatrixWorld(true)

  return mesh
}

export function disposeColliderMesh(mesh: THREE.Mesh) {
  disposeBoundsTree.call(mesh.geometry)
  mesh.geometry.dispose()
}

/** A collider that stands for nothing until it is filled. */
export function createEmptyColliderMesh() {
  const mesh = new THREE.Mesh(new THREE.BufferGeometry(), COLLIDER_MATERIAL)
  mesh.raycast = walkColliderRaycast
  mesh.userData = { ...COLLIDER_USER_DATA }
  mesh.visible = false
  return mesh
}

/** Has `mesh` stand for `geometries` (and disposes them), or for nothing. */
export function fillColliderMesh(mesh: THREE.Mesh, geometries: THREE.BufferGeometry[]) {
  disposeColliderMesh(mesh)
  const merged = geometries.length > 0 ? mergeColliderGeometries(geometries) : null
  const solid = merged && createColliderMesh(merged)
  mesh.geometry = solid?.geometry ?? new THREE.BufferGeometry()
  mesh.visible = solid !== null
}
