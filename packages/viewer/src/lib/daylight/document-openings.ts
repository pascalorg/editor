import {
  type AnyNode,
  type AnyNodeId,
  DEFAULT_WALL_THICKNESS,
  type DoorNode,
  getDoorOpeningSize,
  getLevelElevations,
  getOpeningWallPlacement,
  getWallThickness,
  isNativeDoor,
  isNativeWall,
  isNativeWindow,
  nodeRegistry,
  resolveOpeningFrameDepth,
  type WindowNode,
  wallSupportForNodes,
} from '@pascal-app/core'
import type { JsonValue, PlainGeometryResult } from '@pascal-app/core/geometry'
import {
  Box3,
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  Euler,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  Object3D,
  Quaternion,
  Vector3,
} from 'three'
import {
  buildPlainDoorGeometry,
  resolveDoorGeometryDependencies,
} from '../../systems/door/door-recipe'
import {
  buildPlainWindowGeometry,
  resolveWindowGeometryDependencies,
} from '../../systems/window/window-recipe'

const shapes = new Map<string, Object3D>()
const localShapes = new WeakMap<object, string>()

// The builders work in local space. Host-facing, depth and casing decisions
// are resolved before lookup. Placement is applied to every clone separately. Which storey holds
// an opening and what it is called shape nothing: the same door on thirty storeys is one shape.
function openingShape(node: DoorNode | WindowNode) {
  const previous = localShapes.get(node)
  if (previous) return previous
  const { id, parentId, wallId, containedIn, hostedBy, name, position, rotation, ...local } = node
  const key = JSON.stringify(local)
  if (Object.isFrozen(node)) localShapes.set(node, key)
  return key
}
const material = new MeshBasicMaterial()

/** Matches the snapshot's bounds-only opening representation, using the render builders at rest. */
function boundsObject(result: PlainGeometryResult, hitbox?: Box3): Object3D {
  const root = new Object3D()
  const solid = hitbox?.clone() ?? new Box3()
  for (const part of result.parts) {
    if (part.visible === false) continue
    const box = new Box3(
      new Vector3(...part.bounds.slice(0, 3)),
      new Vector3(...part.bounds.slice(3)),
    )
    const matrix = part.localMatrix ? new Matrix4().fromArray(part.localMatrix) : new Matrix4()
    if (part.materialSlot !== 'glass') {
      solid.union(box.applyMatrix4(matrix))
      continue
    }
    const mesh = boxMesh(box)
    mesh.userData.slotId = 'glass'
    mesh.matrixAutoUpdate = false
    mesh.matrix.copy(matrix)
    root.add(mesh)
  }
  if (!solid.isEmpty()) root.add(boxMesh(solid))
  return root
}

function doorHitbox(node: DoorNode, nodes: Readonly<Record<string, AnyNode>>): Box3 {
  const parent = node.parentId ? nodes[node.parentId] : undefined
  const depth = resolveOpeningFrameDepth(
    node,
    isNativeWall(parent) ? getWallThickness(parent) : DEFAULT_WALL_THICKNESS,
  )
  const size = getDoorOpeningSize(node)
  // BoxGeometry rounds the translation as well as its vertices to Float32.
  const geometry = new BoxGeometry(size.width, size.height, depth)
  geometry.translate(-size.leafOffsetX, (size.height - node.height) / 2, 0)
  geometry.computeBoundingBox()
  const box = geometry.boundingBox!.clone()
  geometry.dispose()
  return box
}

function boxMesh(box: Box3): Mesh {
  const geometry = new BufferGeometry()
  geometry.setAttribute(
    'position',
    new BufferAttribute(new Float32Array([...box.min.toArray(), ...box.max.toArray()]), 3),
  )
  geometry.boundingBox = box
  return new Mesh(geometry, material)
}

/** Assembled graph pose, independent of live wall meshes and exploded level presentation. */
export function documentRoomMatrix(
  node: AnyNode,
  nodes: Readonly<Record<string, AnyNode>>,
): Matrix4 {
  const level =
    node.type === 'level'
      ? getLevelElevations(nodes as Record<AnyNodeId, AnyNode>).get(node.id)
      : undefined
  const parentId = level?.buildingId ?? node.parentId
  const parent = parentId ? nodes[parentId] : undefined
  const matrix = parent ? documentRoomMatrix(parent, nodes) : new Matrix4()
  let position: readonly number[] = 'position' in node ? (node.position as number[]) : [0, 0, 0]
  let rotation: readonly number[] =
    'rotation' in node
      ? typeof node.rotation === 'number'
        ? [0, node.rotation, 0]
        : (node.rotation as number[])
      : [0, 0, 0]
  if (node.type === 'level')
    position = [
      0,
      getLevelElevations(nodes as Record<AnyNodeId, AnyNode>).get(node.id)?.baseY ?? 0,
      0,
    ]
  if (isNativeWall(node)) {
    position = [node.start[0], wallSupportForNodes(node, nodes).elevation, node.start[1]]
    rotation = [0, -Math.atan2(node.end[1] - node.start[1], node.end[0] - node.start[0]), 0]
  }
  if ((isNativeDoor(node) || isNativeWindow(node)) && isNativeWall(parent) && !node.roofSegmentId) {
    const placement = getOpeningWallPlacement(parent, node, nodes)
    position = placement.position
    rotation = placement.rotation
  }
  return matrix.multiply(
    new Matrix4().compose(
      new Vector3(...position),
      new Quaternion().setFromEuler(new Euler(...rotation)),
      new Vector3(1, 1, 1),
    ),
  )
}

export function documentRoomOpening(
  node: DoorNode | WindowNode,
  nodes: Readonly<Record<string, AnyNode>>,
): Object3D {
  const deps = isNativeDoor(node)
    ? resolveDoorGeometryDependencies(node, nodes, {
        swingAngle: 0,
        operationState: 0,
        renderOpeningContent: (parent) =>
          nodeRegistry.forNode(parent)?.capabilities.surfaces?.renderOpeningContent?.(parent),
      })
    : resolveWindowGeometryDependencies(node, nodes, { operationState: 0 })
  const key = openingShape(node) + JSON.stringify(deps)
  let shape = shapes.get(key)
  if (!shape) {
    const request = {
      detail: 'high' as const,
      deps: deps as unknown as JsonValue,
      depsVersion: 'daylight',
    }
    const result = isNativeDoor(node)
      ? buildPlainDoorGeometry({ ...request, node })
      : buildPlainWindowGeometry({ ...request, node })
    const hitbox = isNativeDoor(node) ? doorHitbox(node, nodes) : undefined
    shape = boundsObject(result, hitbox)
    shapes.set(key, shape)
    if (shapes.size > 512) {
      // Clones share CPU-only bounds buffers. Let their last owner release them.
      shapes.delete(shapes.keys().next().value!)
    }
  }
  const root = shape.clone(true)
  root.matrixAutoUpdate = false
  root.matrix.copy(documentRoomMatrix(node, nodes))
  root.updateMatrixWorld(true)
  return root
}
