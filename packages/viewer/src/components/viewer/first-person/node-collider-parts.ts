import * as THREE from 'three'
import { CompilerStandIn } from '../../../engine/compiler/stand-in'
import {
  cloneWorldGeometry,
  isColliderMaterialVisible,
  isMesh,
  VERTICES_PER_SLICE,
} from './collider-geometry'
import { isApartObject } from './collider-nodes'
import { compiledMeshes } from './compiled-parts'
import { furnishColliderGeometry } from './furnish-proxy'

const SKIPPED_MESH_NAMES = new Set(['cutout', 'collision-mesh'])
type ExcludedMeshes = ((name: string) => boolean) | undefined
const skipsMesh = (name: string, excluded: ExcludedMeshes) =>
  SKIPPED_MESH_NAMES.has(name) || !!excluded?.(name)

// Only the split procedural tree contains static parts without the moving leaves.
function skipColliderPart(object: THREE.Object3D) {
  return (
    object.userData.pascalProceduralRest ||
    object.userData.proceduralMotion ||
    object.name === 'segments-wrapper'
  )
}

/** `boundaries` are the roots of what collides by itself. What is nobody's, or hidden, never does. */
const endsAt = (child: THREE.Object3D, boundaries: ReadonlySet<THREE.Object3D> | undefined) =>
  boundaries?.has(child) || isApartObject(child)

export function collectColliderGeometriesFromNode(
  root: THREE.Object3D,
  furnish = false,
  visitedMeshes = new WeakSet<THREE.Object3D>(),
  boundaries?: Set<THREE.Object3D>,
  excluded?: ExcludedMeshes,
): THREE.BufferGeometry[] {
  const geometries: THREE.BufferGeometry[] = []

  const visit = (object: THREE.Object3D) => {
    if (visitedMeshes.has(object)) return
    visitedMeshes.add(object)

    if (skipColliderPart(object)) return

    if (
      isMesh(object) &&
      isColliderMaterialVisible(object.material) &&
      !skipsMesh(object.name, excluded)
    ) {
      const geometry = furnish ? furnishColliderGeometry(object) : cloneWorldGeometry(object)
      if (geometry) {
        geometries.push(geometry)
      }
    }

    for (const child of object.children) {
      if (endsAt(child, boundaries)) continue
      visit(child)
    }
  }

  if (root instanceof CompilerStandIn) for (const mesh of compiledMeshes(root)) visit(mesh)
  else visit(root)

  return geometries
}

export function* sourceMeshes(root: THREE.Object3D, boundaries: Set<THREE.Object3D>) {
  root.updateWorldMatrix(true, false)
  const stack = [root]
  while (stack.length) {
    const object = stack.pop()!
    if (skipColliderPart(object)) continue
    if (object !== root) object.updateWorldMatrix(false, false)
    for (const child of object.children) if (!endsAt(child, boundaries)) stack.push(child)
    yield isMesh(object) ? object : null
  }
}

export function* colliderGeometry(mesh: THREE.Mesh | null, excluded?: ExcludedMeshes) {
  if (
    !mesh ||
    !isColliderMaterialVisible(mesh.material) ||
    skipsMesh(mesh.name, excluded) ||
    mesh.geometry.userData.placeholder
  )
    return null
  const geometry = mesh.geometry
  const position = geometry.getAttribute('position')
  if (!position || position.count < 3) return null
  if (!geometry.boundingBox) {
    const bounds = new THREE.Box3()
    const point = new THREE.Vector3()
    for (let i = 0; i < position.count; i++) {
      if (i && i % VERTICES_PER_SLICE === 0) yield
      bounds.expandByPoint(point.fromBufferAttribute(position, i))
    }
    geometry.boundingBox = bounds
  }
  if (geometry.boundingBox.isEmpty()) return null
  return geometry
}
