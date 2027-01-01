import { type AnyNode, type AnyNodeId, sceneRegistry } from '@pascal-app/core'
import { Box3, Color, type Mesh, type Object3D, Vector3 } from 'three'
import { CompilerStandIn } from '../../engine/compiler/stand-in'
import { SCENE_LAYER } from '../layers'
import { viewerContribution } from '../viewer-contribution'
import { type NodePart, visitNodeParts } from './node-parts'
import { meshAlbedo } from './surface-albedo'
import { BOX_CATEGORY_PROP } from './ultra-sdf-extract'
import { isPublishedFoliage, isSparseFoliage, mayBeFoliage } from './ultra-sdf-foliage'
import type { SdfBox } from './ultra-sdf-scene'

export function boxColor(albedo: Color | null, solid: boolean): Color {
  return (
    albedo?.multiplyScalar(0.8) ??
    (solid ? new Color(0.58, 0.55, 0.49) : new Color(0.36, 0.29, 0.22))
  )
}

/**
 * Tells of a mesh whether it belongs to a plant: to the closest node above it, since a plant can
 * stand on a shelf that holds it, and a lamp in a planter. In a published scene the export says so.
 */
function foliageMeshes(nodes: Record<string, AnyNode>): (mesh: Mesh) => boolean {
  let owners: Map<Object3D, boolean> | undefined
  const readOwners = () => {
    const read = new Map<Object3D, boolean>()
    for (const node of Object.values(nodes)) {
      if (!mayBeFoliage(node)) continue
      const object = sceneRegistry.nodes.get(node.id)
      if (object) read.set(object, isSparseFoliage(node))
    }
    return read
  }
  return (mesh) => {
    owners ??= readOwners()
    for (let object: Object3D | null = mesh; object; object = object.parent) {
      const known = owners.get(object)
      if (known !== undefined) return known
      const { pascalId, kind } = object.userData
      if (typeof pascalId !== 'string' || typeof kind !== 'string') continue
      const plant = isPublishedFoliage(object.userData)
      owners.set(object, plant)
      return plant
    }
    return false
  }
}

/**
 * Boxes for what the worker has no shape of: the meshes of kinds that are their own solid
 * (`solidMeshes`) where a node's body is missing, and all of `scene`, for a published one without document nodes. Those of a plant are not missing:
 * it has none, see `isSparseFoliage`.
 */
export function appendMissingBoxes(
  boxes: SdfBox[],
  nodes: Record<AnyNodeId, AnyNode>,
  shaped: ReadonlySet<string>,
  scene: Object3D | undefined,
): void {
  const isFoliage = foliageMeshes(nodes)
  const bounds = new Box3()
  const add = (part: NodePart, id: string) => {
    const { geometry, matrixWorld, mesh } = part
    if (
      mesh &&
      ('isBatchedMesh' in mesh ||
        'isInstancedMesh' in mesh ||
        mesh.userData.compilerPage ||
        !mesh.layers.isEnabled(SCENE_LAYER) ||
        isFoliage(mesh))
    )
      return
    if (!geometry.boundingBox) geometry.computeBoundingBox()
    if (!geometry.boundingBox) return
    bounds.copy(geometry.boundingBox).applyMatrix4(matrixWorld)
    const extent = bounds.getSize(new Vector3()).multiplyScalar(0.5)
    if (extent.x * extent.y * extent.z < 0.001 || extent.length() > 22) return
    boxes.push({
      id,
      center: bounds.getCenter(new Vector3()),
      extent,
      cos: 1,
      sin: 0,
      solid: false,
      category: BOX_CATEGORY_PROP,
      color: boxColor(meshAlbedo(part), false),
    })
  }

  if (scene) visitNodeParts(scene, (part) => add(part, part.mesh!.uuid), true)
  for (const node of Object.values(nodes)) {
    if (node.visible === false || shaped.has(node.id)) continue
    if (!viewerContribution(node)?.solidMeshes || isSparseFoliage(node)) continue
    const object = sceneRegistry.nodes.get(node.id)
    // The walk of the scene has met every one but the compiled, whose frames hang nowhere.
    if (object && (!scene || object instanceof CompilerStandIn))
      visitNodeParts(object, (part) => add(part, node.id), true)
  }
}
