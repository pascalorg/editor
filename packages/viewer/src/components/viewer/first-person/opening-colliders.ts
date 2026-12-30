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
} from '@pascal-app/core'
import * as THREE from 'three'
import type { CompilerStandIn } from '../../../engine/compiler/stand-in'
import {
  collectColliderGeometriesFromNode,
  collectCompiledColliderGeometries,
  createBoxColliderGeometry,
  isEffectivelyVisible,
} from './collider-geometry'

const DOOR_LEAF_COLLIDER_DEPTH = 0.06
const OPERATION_DOOR_COLLIDER_OPEN_THRESHOLD = 0.85

/** Doors and windows: what a visitor opens and closes, so its solid changes while the house stands. */
export const isOpening = (node: AnyNode) => isNativeDoor(node) || isNativeWindow(node)

export function hasNoSolid(node: AnyNode) {
  if (isNativeWindow(node)) {
    return node.openingKind === 'opening'
  }

  if (!isNativeDoor(node)) return false

  if (!node.segments.length) return true

  if (node.openingKind === 'opening') return true

  return node.segments.every((segment: { type: string }) => segment.type === 'empty')
}

function createDoorLeafColliderGeometry(root: THREE.Object3D, node: DoorNode) {
  const hasLeafContent = node.segments.some((segment) => segment.type !== 'empty')
  if (!hasLeafContent) return null

  // A door built from a script opens by its model's `open` clip, which the mechanism runs through
  // its own control: the native `operationState` below never moves for it, so open is read there.
  if (node.source && nodeMechanism(node)?.isOn(node, useInteractive.getState())) return null

  const leafW = node.width - 2 * node.frameThickness
  const leafH = node.height - node.frameThickness
  if (leafW <= 0 || leafH <= 0) return null

  const leafCenterY = -node.frameThickness / 2
  const runtimeDoorState = useInteractive.getState().doors[node.id]
  const operationState = runtimeDoorState?.operationState ?? node.operationState
  const swingAngle = runtimeDoorState?.swingAngle ?? node.swingAngle

  root.updateWorldMatrix(true, false)

  if (node.doorType === 'garage-sectional' || node.doorType === 'garage-rollup') {
    const openAmount = getGarageVisibleOpeningRatio(node.doorType, operationState)
    const visibleHeight = leafH * (1 - openAmount)
    if (visibleHeight <= 0.12) return null

    const geometry = createBoxColliderGeometry(leafW, visibleHeight, DOOR_LEAF_COLLIDER_DEPTH)
    const visibleCenterY = leafCenterY - leafH / 2 + visibleHeight / 2
    geometry.applyMatrix4(
      root.matrixWorld.clone().multiply(new THREE.Matrix4().makeTranslation(0, visibleCenterY, 0)),
    )
    return geometry
  }

  if (
    isOperationDoorType(node.doorType) &&
    (operationState ?? 0) >= OPERATION_DOOR_COLLIDER_OPEN_THRESHOLD
  ) {
    return null
  }

  const hingeX = node.hingesSide === 'right' ? leafW / 2 : -leafW / 2
  const swingDirectionSign = node.swingDirection === 'inward' ? 1 : -1
  const hingeDirectionSign = node.hingesSide === 'right' ? 1 : -1
  const clampedSwingAngle = Math.max(0, Math.min(Math.PI / 2, swingAngle ?? 0))
  const leafSwingRotation = clampedSwingAngle * swingDirectionSign * hingeDirectionSign

  const geometry = createBoxColliderGeometry(leafW, leafH, DOOR_LEAF_COLLIDER_DEPTH)
  const matrix = root.matrixWorld
    .clone()
    .multiply(new THREE.Matrix4().makeTranslation(hingeX, 0, 0))
    .multiply(new THREE.Matrix4().makeRotationY(leafSwingRotation))
    .multiply(new THREE.Matrix4().makeTranslation(-hingeX, leafCenterY, 0))

  geometry.applyMatrix4(matrix)
  return geometry
}

/** What blocks the player at one opening, in the pose it has now. */
export function collectOpeningColliderGeometries(node: AnyNode): THREE.BufferGeometry[] {
  const root = sceneRegistry.nodes.get(node.id as AnyNodeId)
  if (!root || !isEffectivelyVisible(root)) return []
  if (isNativeDoor(node)) {
    const leaf = createDoorLeafColliderGeometry(root, node)
    return leaf ? [leaf] : []
  }
  if (root.userData.compilerStandIn)
    return collectCompiledColliderGeometries(root as CompilerStandIn, node.id)
  root.updateMatrixWorld(true)
  return collectColliderGeometriesFromNode(root, node.id, new WeakSet(), new Map(), new Set())
}
