import { DEFAULT_WALL_THICKNESS, getDoorOpeningSize } from '@pascal-app/core'
import type { PlainMeshPart } from '@pascal-app/core/geometry'
import * as THREE from 'three'
import { getEffectiveOpeningShape } from '../door/door-recipe'
import { isRectangleOnlyWindowType } from '../window/window-recipe'
import {
  buildOpeningCutoutShape,
  getOpeningCutoutProxyDepth,
  type OpeningCutoutNode,
} from './opening-cutout-geometry'

/** Pick the whole opening, even through an open leaf. No draw or registered child is needed. */
export function openingPickVolume(
  node: OpeningCutoutNode,
  thickness = DEFAULT_WALL_THICKNESS,
  hosted = !!node.wallId,
) {
  const { width, height, leafOffsetX } = getDoorOpeningSize(node)
  const depth = getOpeningCutoutProxyDepth(thickness)
  const center = new THREE.Vector3(-leafOffsetX, (height - node.height) / 2, 0)
  if (hosted && !node.roofSegmentId && node.position[2]) {
    // The visual offset is along the host normal, before the opening's own Euler rotation.
    center.add(
      new THREE.Vector3(0, 0, -node.position[2]).applyQuaternion(
        new THREE.Quaternion().setFromEuler(new THREE.Euler(...node.rotation)).invert(),
      ),
    )
  }
  const box = new THREE.Box3().setFromCenterAndSize(center, new THREE.Vector3(width, height, depth))
  const shape = node.type === 'door' ? getEffectiveOpeningShape(node) : node.openingShape
  const shaped =
    (shape === 'arch' || shape === 'rounded') &&
    !(node.type === 'window' && isRectangleOnlyWindowType(node))
  let target: THREE.Mesh | undefined
  const raycast = (
    matrix: THREE.Matrix4,
    raycaster: THREE.Raycaster,
    hits: THREE.Intersection[],
  ) => {
    if (!raycaster.ray.intersectsBox(worldBox.copy(box).applyMatrix4(matrix))) return
    if (!target) {
      const geometry = shaped
        ? new THREE.ExtrudeGeometry(
            buildOpeningCutoutShape(node, {
              left: -width / 2,
              right: width / 2,
              bottom: -height / 2,
              top: height / 2,
            }),
            { depth, bevelEnabled: false },
          ).translate(0, 0, -depth / 2)
        : new THREE.BoxGeometry(width, height, depth)
      target = new THREE.Mesh(geometry, openingHitMaterial)
      // Detached targets have no parent from which Three could reconstruct their world pose.
      target.matrixAutoUpdate = false
      target.matrixWorldAutoUpdate = false
      target.name = 'cutout'
      target.visible = false
      target.userData = { nodeId: node.id, compilerProxy: true, parentId: node.parentId }
    }
    target.matrixWorld.makeTranslation(center).premultiply(matrix)
    target.raycast(raycaster, hits)
  }
  return { box, raycast, dispose: () => target?.geometry.dispose() }
}

const worldBox = new THREE.Box3()
export const openingHitMaterial = new THREE.MeshBasicMaterial({ visible: false })

// Empty archways and railing gates still own a frame, a pick range and bounds.
// The shared plane never draws. Ray tests use the exact shaped volume above.
export function aperturePart(box: THREE.Box3): PlainMeshPart {
  const { min, max } = box
  return {
    partId: 'cutout',
    materialSlot: 'cutout',
    name: 'cutout',
    castShadow: false,
    receiveShadow: false,
    positions: new Float32Array([
      min.x,
      min.y,
      0,
      max.x,
      min.y,
      0,
      max.x,
      max.y,
      0,
      min.x,
      max.y,
      0,
    ]),
    indices: new Uint16Array([0, 1, 2, 0, 2, 3]),
    normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]),
    bounds: [min.x, min.y, min.z, max.x, max.y, max.z],
    metadata: { pascalExport: 'strip' },
  }
}
