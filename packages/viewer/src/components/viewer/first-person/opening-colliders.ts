import {
  type AnyNode,
  type AnyNodeId,
  type DoorNode,
  getGarageVisibleOpeningRatio,
  isNativeDoor,
  isNativeWindow,
  isOperationDoorType,
  nodeMechanism,
  sceneRegistry,
  useInteractive,
  useScene,
} from '@pascal-app/core'
import * as THREE from 'three'
import { isOpening, openingIds } from '../../../lib/opening-nodes'
import { installedContribution } from '../../../lib/viewer-contribution'
import {
  createBoxColliderGeometry,
  createColliderMesh,
  disposeColliderMesh,
  mergeColliderGeometries,
} from './collider-geometry'
import {
  affectsFirstPersonColliderWorld,
  hasDedicatedCollider,
  isColliderVisible,
} from './collider-nodes'
import { collectColliderGeometriesFromNode } from './node-collider-parts'

const DOOR_LEAF_COLLIDER_DEPTH = 0.06
const OPERATION_DOOR_COLLIDER_OPEN_THRESHOLD = 0.85

/** A bare hole in the wall: nothing of it blocks anyone. */
export function hasNoSolid(node: AnyNode) {
  if (isNativeWindow(node)) {
    return node.openingKind === 'opening'
  }

  if (!isNativeDoor(node)) return false

  if (!node.segments.length) return true

  if (node.openingKind === 'opening') return true

  return node.segments.every((segment: { type: string }) => segment.type === 'empty')
}

type DoorLeaves = {
  node: DoorNode
  root: THREE.Object3D
  count: number
  width: number
  height: number
}

/** The leaves that stand in for a door, or null where it blocks nobody however it is posed. */
function doorLeaves(id: AnyNodeId): DoorLeaves | null {
  const { nodes } = useScene.getState()
  const node = nodes[id]
  const root = sceneRegistry.nodes.get(id)
  if (!isNativeDoor(node) || !root || !isColliderVisible(node, nodes) || hasNoSolid(node))
    return null
  const width = node.width - 2 * node.frameThickness
  const height = node.height - node.frameThickness
  if (width <= 0 || height <= 0) return null
  const count = !node.source && (node.doorType === 'double' || node.doorType === 'french') ? 2 : 1
  return { node, root, count, width, height }
}

/** How a door stands now, or null while it is open wide enough to stop nobody. */
function doorPose({ node, height }: DoorLeaves) {
  const interactive = useInteractive.getState()
  // A door built from a script opens by its model's `open` clip, which the mechanism runs through
  // its own control: the native `operationState` never moves for it, so open is read there.
  if (node.source && nodeMechanism(node)?.isOn(node, interactive)) return null
  const runtime = interactive.doors[node.id]
  const operation = runtime?.operationState ?? node.operationState ?? 0
  const garage = node.doorType === 'garage-sectional' || node.doorType === 'garage-rollup'
  const scaleY = garage ? 1 - getGarageVisibleOpeningRatio(node.doorType, operation) : 1
  if (
    garage
      ? height * scaleY <= 0.12
      : isOperationDoorType(node.doorType) && operation >= OPERATION_DOOR_COLLIDER_OPEN_THRESHOLD
  )
    return null
  const swing = Math.max(0, Math.min(Math.PI / 2, runtime?.swingAngle ?? node.swingAngle ?? 0))
  return { swing: garage ? 0 : swing, scaleY }
}

const leafTransform = new THREE.Matrix4()

/** Where the leaf at `index` stands. The root's world matrix has to be up to date. */
function poseDoorLeaf(
  { node, root, count, width, height }: DoorLeaves,
  { swing, scaleY }: NonNullable<ReturnType<typeof doorPose>>,
  index: number,
  target: THREE.Matrix4,
) {
  const side = (count === 2 ? index === 1 : node.hingesSide === 'right') ? 1 : -1
  const hingeX = (side * width) / 2
  const angle = swing * side * (node.swingDirection === 'inward' ? 1 : -1)
  const centerY = -node.frameThickness / 2 - (height * (1 - scaleY)) / 2
  return target
    .copy(root.matrixWorld)
    .multiply(leafTransform.makeTranslation(hingeX, 0, 0))
    .multiply(leafTransform.makeRotationY(angle))
    .multiply(leafTransform.makeTranslation(-hingeX / count, centerY, 0))
    .multiply(leafTransform.makeScale(1, scaleY, 1))
}

export type DoorColliders = Map<DoorNode['id'], THREE.Mesh[]>

export function buildDoorColliderMeshes(): DoorColliders {
  const colliders: DoorColliders = new Map()
  for (const id of sceneRegistry.byType.door ?? []) {
    syncDoorColliderMeshes(colliders, id as DoorNode['id'])
  }
  return colliders
}

function disposeDoorLeaves(leaves: THREE.Mesh[]) {
  for (const mesh of leaves) {
    mesh.visible = false
    mesh.layers.disableAll()
    disposeColliderMesh(mesh)
  }
}

export const isFirstPersonDoorColliderEligible = (id: DoorNode['id']) => doorLeaves(id) !== null

/** Poses the leaves of one door in place. True when it got other meshes, or lost those it had. */
export function syncDoorColliderMeshes(colliders: DoorColliders, id: DoorNode['id']) {
  const door = doorLeaves(id)
  const existing = colliders.get(id)
  if (!door) {
    if (!existing) return false
    disposeDoorLeaves(existing)
    colliders.delete(id)
    return true
  }

  const { root, count, width, height } = door
  const signature = `${count}|${width}|${height}`
  const keeps = existing?.length === count && existing[0]?.userData.doorLeafSignature === signature
  if (existing && !keeps) disposeDoorLeaves(existing)
  const leaves = keeps
    ? existing
    : Array.from({ length: count }, () => {
        const mesh = createColliderMesh(
          new THREE.BoxGeometry(width / count, height, DOOR_LEAF_COLLIDER_DEPTH),
        )
        mesh.matrixAutoUpdate = false
        mesh.userData.doorLeafSignature = signature
        mesh.userData.openingNodeId = id
        return mesh
      })
  if (!keeps) colliders.set(id, leaves)

  root.updateWorldMatrix(true, false)
  const first = leaves[0]
  if (first) {
    first.userData.doorRoot = root
    first.userData.doorWorldMatrix = root.matrixWorld.toArray(first.userData.doorWorldMatrix)
  }
  const pose = doorPose(door)
  for (const [index, mesh] of leaves.entries()) {
    mesh.visible = pose !== null
    // BVHEcctrl checks visibility for shapecasts, but its float ray uses Three layers.
    if (!pose) {
      mesh.layers.disableAll()
      continue
    }
    mesh.layers.set(0)
    mesh.matrixWorld.copy(poseDoorLeaf(door, pose, index, mesh.matrix))
  }
  return !keeps
}

export function isFirstPersonWindowColliderEligible(id: AnyNodeId): boolean {
  const { nodes } = useScene.getState()
  const node = nodes[id]
  return Boolean(
    node &&
      hasDedicatedCollider(node) &&
      isColliderVisible(node, nodes) &&
      !hasNoSolid(node) &&
      sceneRegistry.nodes.get(id),
  )
}

// A window may extend down to the floor. Keep its exact settled collision surface
// and replace only that window after a sash or shutter finishes moving.
export function buildWindowColliderMesh(id: AnyNodeId) {
  if (!isFirstPersonWindowColliderEligible(id)) return null
  const root = sceneRegistry.nodes.get(id)
  if (!root) return null
  root.updateWorldMatrix(true, true)
  const parts = collectColliderGeometriesFromNode(root)
  if (!parts.length) return null
  const geometry = mergeColliderGeometries(parts)
  if (!geometry) return null
  const mesh = createColliderMesh(geometry)
  mesh.userData.openingNodeId = id
  mesh.userData.windowRoot = root
  mesh.userData.windowWorldMatrix = root.matrixWorld.toArray()
  return mesh
}

function openingGeometries(id: AnyNodeId): THREE.BufferGeometry[] {
  const { nodes } = useScene.getState()
  const node = nodes[id]
  if (!node || !isOpening(node) || !affectsFirstPersonColliderWorld(node) || hasNoSolid(node))
    return []
  if (isNativeDoor(node)) {
    const door = doorLeaves(id)
    const pose = door && doorPose(door)
    if (!door || !pose) return []
    door.root.updateWorldMatrix(true, false)
    return Array.from({ length: door.count }, (_, index) =>
      createBoxColliderGeometry(
        door.width / door.count,
        door.height,
        DOOR_LEAF_COLLIDER_DEPTH,
      ).applyMatrix4(poseDoorLeaf(door, pose, index, new THREE.Matrix4())),
    )
  }
  const root = sceneRegistry.nodes.get(id)
  if (!root || !isColliderVisible(node, nodes)) return []
  root.updateWorldMatrix(true, true)
  const excluded = installedContribution(node)?.excludedColliderMeshes
  return collectColliderGeometriesFromNode(root, false, undefined, undefined, excluded)
}

/** What blocks the player at every opening, of whatever kind, in the pose each has now. */
export const collectOpeningColliderGeometries = () =>
  [...openingIds].flatMap((id) => openingGeometries(id as AnyNodeId))
