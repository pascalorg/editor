import {
  closeDoorOpenState,
  closeWindowOpenState,
  isNativeDoor,
  isNativeElevator,
  isNativeWindow,
  isOperableWindowType,
  nodeMechanism,
  openElevatorDoor,
  operateItem,
  requestElevatorLevel,
  resolveElevatorDispatchTarget,
  toggleDoorOpenState,
  toggleNodeMechanism,
  toggleWindowOpenState,
  useInteractive,
  useScene,
} from '@pascal-app/core'
import { operableParts, type ProceduralItemNode } from '@pascal-app/core/procedural-items'
import { useFirstPersonHud } from '../../../store/use-first-person-hud'
import { callElevator, elevatorFloors } from './elevator-walkable'
import { type FirstPersonInteractableTarget, playTargetSound } from './interact-targets'

/** E: the other state of what it is, with its sound. */
export function toggleTarget(target: FirstPersonInteractableTarget) {
  playTargetSound(target)
  if (target.type === 'mechanism') {
    const node = useScene.getState().nodes[target.id]
    if (node) toggleNodeMechanism(node)
    return
  }
  if (target.type === 'item') {
    const node = useScene.getState().nodes[target.id]
    if (node?.type === 'item' && node.asset.interactive)
      operateItem(target.id, node.asset.interactive)
    return
  }

  if (target.type === 'procedural') {
    const node = useScene.getState().nodes[target.id]
    if (node?.type !== 'procedural-item') return
    const parts = operableParts((node as ProceduralItemNode).recipe).map((part) => part.id)
    const state = useInteractive.getState()
    if (parts.length === 0) {
      state.toggleProceduralLights(target.id)
      return
    }
    if (target.partId) state.toggleProceduralPart(target.id, target.partId)
    else
      state.setProceduralParts(
        target.id,
        parts,
        !parts.some((id) => state.procedural[target.id]?.parts[id]),
      )
    return
  }

  if (target.type === 'elevator') {
    const { nodes } = useScene.getState()
    const node = nodes[target.id]
    const runtime = useInteractive.getState().elevators[target.id]
    if (!isNativeElevator(node)) return
    const hud = useFirstPersonHud.getState()
    if (target.action === 'choose-floor') {
      hud.openElevatorPicker(elevatorFloors(node, nodes, runtime))
      return
    }
    if (target.levelId && target.action === 'ride') {
      hud.requestElevatorTeleport(target.id, target.levelId)
      return
    }
    if (target.levelId && (target.action === 'call' || target.action === 'open')) {
      callElevator(target.id, target.levelId, runtime)
      return
    }
    if (target.action === 'open-door') {
      openElevatorDoor(target.id)
      return
    }
    if (target.levelId) {
      const targetElevatorId =
        target.buttonKind === 'landing'
          ? resolveElevatorDispatchTarget({
              elevators: useInteractive.getState().elevators,
              levelId: target.levelId,
              nodes: useScene.getState().nodes,
              requestedElevatorId: target.id,
            })
          : target.id
      requestElevatorLevel(targetElevatorId, target.levelId)
    }
    return
  }

  if (isNativeWindow(target)) {
    const node = useScene.getState().nodes[target.id]
    if (
      !isNativeWindow(node) ||
      node.openingKind === 'opening' ||
      !isOperableWindowType(node.windowType)
    ) {
      return
    }

    toggleWindowOpenState(target.id, { persist: false })
    return
  }

  const doorId = target.id

  const node = useScene.getState().nodes[doorId]
  if (!isNativeDoor(node) || node.openingKind === 'opening') return

  toggleDoorOpenState(doorId, { persist: false })
}

/** T: shut, whatever it was. */
export function closeTarget(target: FirstPersonInteractableTarget) {
  if (target.type === 'mechanism') {
    const node = useScene.getState().nodes[target.id]
    if (node) nodeMechanism(node)?.set(node, false)
    return
  }

  if (target.type === 'procedural') {
    const node = useScene.getState().nodes[target.id]
    if (node?.type !== 'procedural-item') return
    const parts = target.partId
      ? [target.partId]
      : operableParts((node as ProceduralItemNode).recipe).map((part) => part.id)
    useInteractive.getState().setProceduralParts(target.id, parts, false)
    return
  }

  if (target.type === 'elevator') return

  if (isNativeWindow(target)) {
    const node = useScene.getState().nodes[target.id]
    if (
      !isNativeWindow(node) ||
      node.openingKind === 'opening' ||
      !isOperableWindowType(node.windowType)
    ) {
      return
    }

    closeWindowOpenState(target.id, { persist: false })
    return
  }

  const node = useScene.getState().nodes[target.id]
  if (!isNativeDoor(node) || node.openingKind === 'opening') return

  closeDoorOpenState(target.id, { persist: false })
}
