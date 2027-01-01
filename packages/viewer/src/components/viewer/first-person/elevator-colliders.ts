import {
  type AnyNodeId,
  getElevatorDoorLeafX,
  isNativeElevator,
  sceneRegistry,
  useInteractive,
  useScene,
} from '@pascal-app/core'
import { Matrix4, type Object3D } from 'three'
import { disposeColliderMeshes, hasWorldMatrixElementsChanged } from './collider-meshes'
import { isColliderVisible, type SceneNodes } from './collider-nodes'
import {
  buildElevatorColliderMeshesForNode,
  CAB_DOORS_CLEAR,
  type ElevatorColliderMesh,
  getElevatorColliderSignature,
} from './elevator-walkable'
import type { NearbyMechanisms } from './nearby-mechanisms'

type ElevatorColliders = {
  signature: string
  root: Object3D
  worldMatrix: number[]
  initialized?: boolean
  visible?: boolean
  runtime?: ReturnType<typeof useInteractive.getState>['elevators'][AnyNodeId]
  meshes: ElevatorColliderMesh[]
}

const elevatorColliderMatrix = new Matrix4()
const elevatorColliderLocalMatrix = new Matrix4()

export function isFirstPersonElevatorColliderEligible(
  id: AnyNodeId,
  nodes: SceneNodes = useScene.getState().nodes,
): boolean {
  const node = nodes[id]
  return isNativeElevator(node) && sceneRegistry.nodes.has(id) && isColliderVisible(node, nodes)
}

/**
 * The cabs, shafts and landing doors around the walker. `publish` gets the meshes when there are
 * others, `wake` is called when one of them moved.
 */
export function createElevatorColliders(
  nearby: NearbyMechanisms,
  publish: (meshes: ElevatorColliderMesh[]) => void,
  wake: () => void,
) {
  const entries = new Map<AnyNodeId, ElevatorColliders>()
  let meshes: ElevatorColliderMesh[] = []
  let lastNodes = useScene.getState().nodes

  const publishMeshes = () => {
    meshes = Array.from(entries.values()).flatMap((entry) => entry.meshes)
    publish(meshes)
  }

  /** Puts them where the cab and its doors are now. */
  const sync = () => {
    if (!entries.size) return
    const nodes = useScene.getState().nodes
    const interactive = useInteractive.getState()
    for (const [elevatorId, entry] of entries) {
      const node = nodes[elevatorId]
      const runtime = interactive.elevators[elevatorId]
      const object = sceneRegistry.nodes.get(elevatorId)
      if (!object || !isNativeElevator(node) || !isColliderVisible(node, nodes)) {
        if (entry.visible !== false)
          for (const mesh of entry.meshes) {
            mesh.visible = false
            mesh.layers.disableAll()
          }
        entry.visible = false
        continue
      }
      object.updateWorldMatrix(true, false)
      const moved =
        entry.root !== object ||
        hasWorldMatrixElementsChanged(entry.worldMatrix, object.matrixWorld.elements)
      const full = !entry.initialized || moved || !entry.visible
      const previous = entry.runtime
      if (!full && previous === runtime) continue
      entry.visible = true
      entry.initialized = true
      entry.runtime = runtime
      if (moved) wake()
      for (const mesh of entry.meshes) {
        const { doorWidth, dynamic, kind, levelId, localPosition, side } = mesh.userData
        if (
          !full &&
          (!dynamic ||
            (levelId &&
              levelId !== previous?.currentLevelId &&
              levelId !== runtime?.currentLevelId))
        )
          continue

        let [localX, localY, localZ] = localPosition
        const isCabCollider = kind.startsWith('cab-')
        const isDoorCollider = kind === 'landing-door-left' || kind === 'landing-door-right'
        const isCabDoorGate = kind === 'cab-door-gate'
        const isLandingDoorGate = kind === 'landing-door-gate'

        if (isCabCollider) {
          localY += runtime?.carY ?? 0
        }

        if (kind === 'cab-door-left' || kind === 'cab-door-right') {
          if (!runtime) {
            mesh.visible = false
            mesh.layers.disableAll()
            continue
          }
          localX = getElevatorDoorLeafX(
            side ?? 'left',
            doorWidth ?? node.doorWidth,
            runtime.doorOpen,
            node.doorStyle,
          )
          mesh.visible = runtime.doorOpen < CAB_DOORS_CLEAR
        } else if (isCabDoorGate) {
          if (!runtime) {
            mesh.visible = false
            mesh.layers.disableAll()
            continue
          }
          mesh.visible = runtime.doorOpen < CAB_DOORS_CLEAR
        } else if (isDoorCollider) {
          const doorOpen = runtime?.currentLevelId === levelId ? (runtime?.doorOpen ?? 0) : 0
          localX = getElevatorDoorLeafX(
            side ?? 'left',
            doorWidth ?? node.doorWidth,
            doorOpen,
            node.doorStyle,
          )
          mesh.visible = doorOpen < CAB_DOORS_CLEAR
        } else if (isLandingDoorGate) {
          const doorOpen = runtime?.currentLevelId === levelId ? (runtime?.doorOpen ?? 0) : 0
          mesh.visible = doorOpen < CAB_DOORS_CLEAR
        } else {
          mesh.visible = true
        }

        elevatorColliderMatrix.copy(object.matrixWorld)
        elevatorColliderMatrix.multiply(
          elevatorColliderLocalMatrix.makeTranslation(localX, localY, localZ),
        )
        mesh.matrix.copy(elevatorColliderMatrix)
        mesh.matrixWorld.copy(elevatorColliderMatrix)
        // The fallback ground ray observes layers even for invisible gates.
        if (mesh.visible) mesh.layers.set(0)
        else mesh.layers.disableAll()
      }
    }
  }

  /** Makes those that are missing or out of date, and drops the ones left behind. */
  const reconcile = () => {
    const nodes = useScene.getState().nodes
    const activeElevatorIds = nearby.ids.elevator
    let changed = false
    let matrixChanged = false

    for (const existingId of entries.keys()) {
      if (
        activeElevatorIds.has(existingId) &&
        isFirstPersonElevatorColliderEligible(existingId, nodes)
      ) {
        continue
      }
      const old = entries.get(existingId)
      if (old) disposeColliderMeshes(old.meshes)
      entries.delete(existingId)
      changed = true
    }

    for (const rawId of activeElevatorIds) {
      const id = rawId as AnyNodeId
      if (!isFirstPersonElevatorColliderEligible(id, nodes)) continue
      const node = nodes[id]
      const root = sceneRegistry.nodes.get(id)
      if (!isNativeElevator(node) || !root) continue

      root.updateWorldMatrix(true, false)
      const signature = getElevatorColliderSignature(node, nodes)
      const existing = entries.get(id)
      if (!existing || existing.signature !== signature) {
        if (existing) disposeColliderMeshes(existing.meshes)
        const meshes = buildElevatorColliderMeshesForNode(id, node, nodes)
        entries.set(id, {
          signature,
          root,
          worldMatrix: root.matrixWorld.toArray(),
          meshes,
        })
        changed = true
      } else if (
        existing.root !== root ||
        hasWorldMatrixElementsChanged(existing.worldMatrix, root.matrixWorld.elements)
      ) {
        existing.root = root
        root.matrixWorld.toArray(existing.worldMatrix)
        existing.initialized = false
        matrixChanged = true
      }
    }

    lastNodes = nodes
    if (changed || matrixChanged) {
      publishMeshes()
      sync()
      wake()
    }
    return changed || matrixChanged
  }

  const hasDrifted = () => {
    const nodes = useScene.getState().nodes
    const active = nearby.ids.elevator
    for (const id of entries.keys())
      if (!active.has(id) || !isFirstPersonElevatorColliderEligible(id, nodes)) return true
    for (const rawId of active) {
      const id = rawId as AnyNodeId
      if (!isFirstPersonElevatorColliderEligible(id, nodes)) continue
      const node = nodes[id]
      const root = sceneRegistry.nodes.get(id)
      const existing = entries.get(id)
      if (!isNativeElevator(node) || !root || !existing) return true
      root.updateWorldMatrix(true, false)
      if (
        existing.root !== root ||
        hasWorldMatrixElementsChanged(existing.worldMatrix, root.matrixWorld.elements) ||
        (nodes !== lastNodes && existing.signature !== getElevatorColliderSignature(node, nodes))
      )
        return true
    }
    return false
  }

  return {
    meshes: () => meshes,
    sync,
    reconcile,
    hasDrifted,
    /** They are right for the scene as it is now. */
    settle() {
      lastNodes = useScene.getState().nodes
    },
    clear() {
      for (const entry of entries.values()) disposeColliderMeshes(entry.meshes)
      entries.clear()
      meshes = []
      publish(meshes)
    },
  }
}

export type ElevatorColliderSet = ReturnType<typeof createElevatorColliders>
