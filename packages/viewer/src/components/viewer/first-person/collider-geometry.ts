import * as THREE from 'three'
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js'
import { acceleratedRaycast, computeBoundsTree, disposeBoundsTree } from 'three-mesh-bvh'
import type { CompilerStandIn } from '../../../engine/compiler/stand-in'

const SKIPPED_MESH_NAMES = new Set(['cutout', 'collision-mesh'])
const COLLIDER_MATERIAL = new THREE.MeshBasicMaterial()

function isMesh(object: THREE.Object3D): object is THREE.Mesh {
  return 'isMesh' in object && (object as THREE.Mesh).isMesh
}

// Renderer-effective visibility: an invisible ancestor hides the whole
// subtree at render time even when the object's own flag is true. The
// collider world must match what's rendered — the roof keeps stale,
// UNCUT per-segment CSG inside its hidden `segments-wrapper` (full-edit
// exit hides the wrapper without stripping geometry), and cloning those
// meshes would block the walkthrough player at openings the visible
// merged shell has cut through.
export function isEffectivelyVisible(object: THREE.Object3D) {
  let current: THREE.Object3D | null = object
  while (current) {
    if (!current.visible) return false
    current = current.parent
  }
  return true
}

function isColliderMaterialVisible(material: THREE.Material | THREE.Material[]) {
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

function cloneWorldGeometry(mesh: Pick<THREE.Mesh, 'geometry' | 'matrixWorld'>) {
  const sourceGeometry = mesh.geometry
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

  cleanGeometry.applyMatrix4(mesh.matrixWorld)
  workingGeometry.dispose()

  const worldPosition = cleanGeometry.getAttribute('position')
  if (!worldPosition || worldPosition.count < 3) {
    cleanGeometry.dispose()
    return null
  }

  return cleanGeometry
}

export function collectColliderGeometriesFromNode(
  root: THREE.Object3D,
  rootNodeId: string,
  visitedMeshes: WeakSet<THREE.Object3D>,
  registeredObjectIds: Map<THREE.Object3D, string>,
  registeredColliderNodeIds: Set<string>,
): THREE.BufferGeometry[] {
  const geometries: THREE.BufferGeometry[] = []

  const visit = (object: THREE.Object3D) => {
    if (visitedMeshes.has(object)) return
    visitedMeshes.add(object)

    // Prune hidden subtrees — children of an invisible group never render,
    // so they must not collide either (see isEffectivelyVisible). An idle joint
    // tree draws a merged rest pose that includes its moving parts; its hidden
    // split group holds the same static parts apart from them.
    if (object.userData.pascalProceduralRest) return
    if (!object.visible && !object.userData.pascalProceduralSplit) return
    if (object.userData.proceduralMotion) return

    if (
      isMesh(object) &&
      isColliderMaterialVisible(object.material) &&
      !SKIPPED_MESH_NAMES.has(object.name)
    ) {
      const geometry = cloneWorldGeometry(object)
      if (geometry) {
        geometries.push(geometry)
      }
    }

    for (const child of object.children) {
      const childNodeId = registeredObjectIds.get(child)
      if (childNodeId && childNodeId !== rootNodeId && registeredColliderNodeIds.has(childNodeId)) {
        continue
      }

      visit(child)
    }
  }

  visit(root)

  return geometries
}

/** The solid parts of a node the compiler draws, where it draws them now. */
export function collectCompiledColliderGeometries(
  frame: CompilerStandIn,
  nodeId: string,
): THREE.BufferGeometry[] {
  const geometries: THREE.BufferGeometry[] = []
  frame.compiler.forEachGeometry(nodeId, (geometry, matrixWorld, part, material) => {
    if (
      !material.visible ||
      SKIPPED_MESH_NAMES.has(part.name ?? '') ||
      part.metadata?.proceduralMotion
    )
      return
    const clone = cloneWorldGeometry({ geometry, matrixWorld })
    if (clone) geometries.push(clone)
  })
  return geometries
}

/** Merges `geometries` (and disposes them) into one with a BVH; null when nothing is left of them. */
function mergeSolid(geometries: THREE.BufferGeometry[]): THREE.BufferGeometry | null {
  if (geometries.length === 0) return null
  const merged = mergeGeometries(geometries, false)
  for (const geometry of geometries) geometry.dispose()
  if (!merged?.getAttribute('position')) {
    merged?.dispose()
    return null
  }
  computeBoundsTree.call(merged, { targetLeafSize: 12, strategy: 0 } as never)
  merged.computeBoundingBox()
  return merged
}

function disposeSolid(geometry: THREE.BufferGeometry): void {
  disposeBoundsTree.call(geometry)
  geometry.dispose()
}

/** Has `mesh` stand for `geometries`, or for nothing. */
export function fillColliderMesh(mesh: THREE.Mesh, geometries: THREE.BufferGeometry[]): void {
  disposeSolid(mesh.geometry)
  const solid = mergeSolid(geometries)
  mesh.geometry = solid ?? new THREE.BufferGeometry()
  mesh.visible = solid !== null
}

export function createColliderMesh(): THREE.Mesh {
  const mesh = new THREE.Mesh(new THREE.BufferGeometry(), COLLIDER_MATERIAL)
  mesh.raycast = acceleratedRaycast
  mesh.visible = false
  mesh.userData = {
    type: 'STATIC',
    friction: 0.8,
    restitution: 0.05,
    excludeFloatHit: false,
    excludeCollisionCheck: false,
  }
  return mesh
}

export function disposeColliderMesh(mesh: THREE.Mesh): void {
  disposeSolid(mesh.geometry)
}
