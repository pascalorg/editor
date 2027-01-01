import {
  type AnyNode,
  type AnyNodeId,
  defaultI18n,
  emitter,
  getDisplayedDoorValue,
  getDisplayedWindowValue,
  getElevatorShaftDepth,
  getElevatorShaftWidth,
  getLevelDisplayName,
  type InteractionSound,
  isNativeDoor,
  isNativeElevator,
  isNativeWindow,
  isOperationDoorType,
  itemPrompt,
  nodeMechanism,
  type PascalI18n,
  resolveElevatorLevels,
  useInteractive,
  useScene,
} from '@pascal-app/core'
import {
  evaluateRecipe,
  jointReach,
  operableParts,
  type ProceduralItemNode,
  shapeBounds,
} from '@pascal-app/core/procedural-items'
import { Box3, type Intersection, Matrix4, type Object3D, type Raycaster, Vector3 } from 'three'
import type { WalkthroughInteract } from '../../../store/use-first-person-hud'
import useViewer from '../../../store/use-viewer'
import { openingSettled, proceduralSettled } from '../../../systems/interactive/opening-settled'
import { mechanismHudInteract } from './mechanism-targets'

export const DOOR_INTERACTION_DISTANCE = 2.5

const targetBounds = new WeakMap<
  AnyNode,
  { matrix: Matrix4; bounds: Box3; levels?: ReturnType<typeof useScene.getState>['nodes'] }
>()
const targetRayHit = new Vector3()
const rayHits: Intersection[] = []
export function targetHits(ray: Raycaster, object: Object3D) {
  rayHits.length = 0
  return ray.intersectObject(object, true, rayHits)
}
const proceduralExtents = new WeakMap<ProceduralItemNode, Box3>()

export function targetWithinRay(object: Object3D, node: AnyNode, caster: Raycaster): boolean {
  object.updateWorldMatrix(true, false)
  // Reuse the broad phase through camera motion. Object transforms can change
  // independently of the immutable node, including while a door is in view.
  let cached = targetBounds.get(node)
  const levels = isNativeElevator(node) ? useScene.getState().nodes : undefined
  if (!cached || cached.levels !== levels || !cached.matrix.equals(object.matrixWorld)) {
    if (!cached) {
      cached = { matrix: new Matrix4(), bounds: new Box3() }
      targetBounds.set(node, cached)
    }
    cached.levels = levels
    cached.matrix.copy(object.matrixWorld)
    updateTargetBounds(node, cached.bounds)
    cached.bounds.applyMatrix4(object.matrixWorld)
  }
  const targetBox = cached.bounds
  if (targetBox.isEmpty() || targetBox.containsPoint(caster.ray.origin)) return true
  return (
    caster.ray.intersectBox(targetBox, targetRayHit) !== null &&
    targetRayHit.distanceToSquared(caster.ray.origin) <= caster.far * caster.far
  )
}

function updateTargetBounds(node: AnyNode, targetBox: Box3) {
  if (isNativeDoor(node) || isNativeWindow(node)) {
    // Include a fully swung leaf, shutters, fixed lights and frame projections.
    const width =
      node.width +
      (node.type === 'door'
        ? (node.sidelightLeft ?? 0) + (node.sidelightRight ?? 0)
        : (node.shutterWidth ?? node.width))
    const height = node.height + (node.type === 'door' ? (node.transomHeight ?? 0) : 0)
    targetBox.max.set(width + 0.3, height + 0.3, Math.max(width, height) + 0.3)
    targetBox.min.copy(targetBox.max).negate()
  } else if (isNativeElevator(node)) {
    const { shaftBaseY, shaftTopY } = resolveElevatorLevels(node, useScene.getState().nodes)
    const w = getElevatorShaftWidth(node) / 2 + 0.6
    const d = getElevatorShaftDepth(node) / 2 + 0.6
    targetBox.min.set(-w, shaftBaseY - 0.5, -d)
    targetBox.max.set(w, shaftTopY + 0.5, d)
  } else if (node.type === 'item') {
    const [w, h, d] = node.asset.dimensions
    targetBox.max.set(
      Math.abs(w * node.scale[0]),
      Math.abs(h * node.scale[1]),
      Math.abs(d * node.scale[2]),
    )
    targetBox.min.copy(targetBox.max).negate()
    targetBox.expandByScalar(0.35)
  } else if (node.type === 'procedural-item') {
    let bounds = proceduralExtents.get(node)
    if (!bounds) {
      const evaluation = evaluateRecipe(node.recipe, node.parameters)
      bounds = new Box3(new Vector3(...evaluation.min), new Vector3(...evaluation.max))
      // Include a slide at full travel and nested hinges at any pose.
      for (const joint of jointReach(evaluation.motions, evaluation.shapes, shapeBounds)) {
        bounds.expandByPoint(targetRayHit.fromArray(joint.bounds.min))
        bounds.expandByPoint(targetRayHit.fromArray(joint.bounds.max))
      }
      bounds.expandByScalar(0.3)
      proceduralExtents.set(node, bounds)
    }
    targetBox.copy(bounds)
  } else targetBox.makeEmpty()
}

export type FirstPersonInteractableTarget = (
  | {
      id: AnyNodeId
      type: 'door' | 'window'
    }
  | {
      id: AnyNodeId
      type: 'item'
    }
  | {
      id: AnyNodeId
      partId?: string
      kind?: 'hinge' | 'slide' | 'spin'
      type: 'procedural'
    }
  | {
      id: AnyNodeId
      type: 'mechanism'
    }
  | {
      action: 'open-door' | 'request-level' | 'choose-floor' | 'ride' | 'call' | 'open'
      buttonKind: 'cab' | 'landing'
      id: AnyNodeId
      levelId?: AnyNodeId
      type: 'elevator'
    }
) & { distance?: number }

export function selectedInteractableItem(): FirstPersonInteractableTarget | null {
  const id = useViewer.getState().selection.selectedIds.at(-1) as AnyNodeId | undefined
  const node = id ? useScene.getState().nodes[id] : undefined
  if (
    node?.type === 'item' &&
    node.asset.interactive?.controls.some((control) => control.kind === 'toggle')
  )
    return { id: node.id, type: 'item' }
  return null
}

type ElevatorButtonTarget = {
  action: 'open-door' | 'request-level'
  buttonKind: 'cab' | 'landing'
  elevatorId: AnyNodeId
  levelId?: AnyNodeId
}

export function resolveHudInteract(
  target: FirstPersonInteractableTarget | null,
  i18n: Pick<PascalI18n, '_'> = defaultI18n,
): WalkthroughInteract {
  if (!target) return null
  if (target.type === 'elevator') {
    const floor = i18n._({ id: 'viewer.walkthroughHud.floor', message: 'floor' })
    if (target.action === 'choose-floor')
      return {
        label: floor,
        verb: 'choose',
        prompt: i18n._({ id: 'viewer.walkthroughHud.chooseFloor', message: 'Choose floor' }),
      }
    if (target.action === 'ride') {
      const level = target.levelId ? useScene.getState().nodes[target.levelId] : undefined
      const label = level?.type === 'level' ? getLevelDisplayName(level) : floor
      return {
        label,
        verb: 'go to',
        prompt: i18n._({
          id: 'viewer.walkthroughHud.goToFloor',
          message: 'Go to {floor}',
          values: { floor: label },
        }),
      }
    }
    if (target.action === 'call' || target.action === 'open')
      return {
        label: i18n._({ id: 'viewer.walkthroughHud.elevator', message: 'elevator' }),
        verb: target.action,
        prompt:
          target.action === 'call'
            ? i18n._({ id: 'viewer.walkthroughHud.callElevator', message: 'Call elevator' })
            : i18n._({ id: 'viewer.walkthroughHud.openElevator', message: 'Open elevator' }),
      }
    return {
      label: target.action === 'open-door' ? 'door button' : 'elevator button',
      verb: 'press',
    }
  }

  const node = useScene.getState().nodes[target.id]
  if (target.type === 'mechanism') return node ? mechanismHudInteract(node) : null
  if (target.type === 'item') {
    if (node?.type !== 'item' || !node.asset.interactive) return null
    const { label, verb } = itemPrompt(
      target.id,
      node.name ?? node.asset.name,
      node.asset.interactive,
    )
    return { label, verb }
  }
  if (target.type === 'procedural') {
    if (node?.type !== 'procedural-item') return null
    const procedural = node as ProceduralItemNode
    const parts = operableParts(procedural.recipe)
    if (parts.length === 0 && procedural.recipe.parts.some((part) => part.light)) {
      const state = useInteractive.getState()
      const isOn = state.procedural[target.id]?.lightsOn ?? state.lampDefault
      return { label: procedural.name ?? 'Lights', verb: isOn ? 'turn off' : 'turn on' }
    }
    const part = target.partId ? parts.find((entry) => entry.id === target.partId) : undefined
    const active = useInteractive.getState().procedural[target.id]?.parts
    const isOn = part ? Boolean(active?.[part.id]) : parts.some((entry) => active?.[entry.id])
    const kind = part?.kind ?? (parts.every((entry) => entry.kind === 'spin') ? 'spin' : 'hinge')
    return {
      label: part?.label ?? procedural.name ?? 'item',
      verb: kind === 'spin' ? (isOn ? 'turn off' : 'turn on') : isOn ? 'close' : 'open',
    }
  }
  if (isNativeWindow(target)) {
    if (!isNativeWindow(node)) return null
    const isOpen = getDisplayedWindowValue(target.id, node.operationState) > 0
    return { label: node.name || 'window', verb: isOpen ? 'close' : 'open' }
  }

  if (!isNativeDoor(node)) return null
  const isOpen = isOperationDoorType(node.doorType)
    ? getDisplayedDoorValue(target.id, 'operationState', node.operationState) > 0
    : getDisplayedDoorValue(target.id, 'swingAngle', node.swingAngle) > 0
  return { label: node.name || 'door', verb: isOpen ? 'close' : 'open' }
}

/** The latest close of each mechanism whose latch waits for its parts to land. */
const pendingMechanismLatches = new Map<string, object>()

/** E plays what the viewer's callout plays for the same door, window or switch. */
export function playTargetSound(target: FirstPersonInteractableTarget) {
  const verb = resolveHudInteract(target)?.verb
  if (target.type === 'elevator') {
    emitter.emit('interaction:sound', target.action === 'open' ? 'panel-open' : 'switch-on')
    return
  }
  if (!verb) return
  const node = useScene.getState().nodes[target.id]
  // A recipe's door or lid swings and claps shut, its drawer slides; both land on the motion's end.
  if (target.type === 'procedural' && (verb === 'open' || verb === 'close')) {
    if (verb === 'open') {
      emitter.emit('interaction:sound', 'panel-open')
      return
    }
    if (target.kind !== 'slide') emitter.emit('interaction:sound', 'panel-swing')
    void proceduralSettled(target.id).then(() => emitter.emit('interaction:sound', 'panel-close'))
    return
  }
  let sound: InteractionSound
  if (verb !== 'open' && verb !== 'close')
    sound = verb === 'turn on' || verb === 'play' ? 'switch-on' : 'switch-off'
  else if (isNativeDoor(node) && node.doorType?.startsWith('garage-')) sound = 'garage'
  else if (isNativeWindow(node)) sound = verb === 'open' ? 'window-open' : 'window-close'
  else sound = verb === 'open' ? 'door-open' : 'door-close'
  // A built-in leaf or sash swings shut, then latches on the frame it lands.
  if (
    (sound === 'door-close' || sound === 'window-close') &&
    (isNativeDoor(target) || isNativeWindow(target)) &&
    node
  ) {
    emitter.emit('interaction:sound', sound === 'door-close' ? 'door-swing' : 'window-swing')
    void openingSettled(node).then(() => emitter.emit('interaction:sound', sound))
    return
  }
  // So does a mechanism that reports when its parts land (a gate's leaves), unless another E
  // has sent them elsewhere before they land: only the latest close, still closed, latches.
  const mechanism = node && target.type === 'mechanism' ? nodeMechanism(node) : undefined
  if (sound === 'door-close' && node && mechanism?.settles === true) {
    const close = {}
    pendingMechanismLatches.set(node.id, close)
    emitter.emit('interaction:sound', 'door-swing')
    void openingSettled(node).then(() => {
      if (pendingMechanismLatches.get(node.id) !== close) return
      pendingMechanismLatches.delete(node.id)
      const current = useScene.getState().nodes[node.id as AnyNodeId]
      if (current && !mechanism.isOn(current, useInteractive.getState()))
        emitter.emit('interaction:sound', sound)
    })
    return
  }
  // Any other press supersedes a close still waiting for its parts.
  if (node) pendingMechanismLatches.delete(node.id)
  emitter.emit('interaction:sound', sound)
}

export function resolveElevatorButtonTarget(object: Object3D): ElevatorButtonTarget | null {
  let current: Object3D | null = object

  while (current) {
    const candidate = (
      current.userData as {
        elevatorButton?: {
          action?: unknown
          disabled?: unknown
          elevatorId?: unknown
          kind?: unknown
          levelId?: unknown
        }
      }
    ).elevatorButton

    if (candidate?.disabled === true) {
      return null
    }

    if (typeof candidate?.elevatorId === 'string' && candidate.kind === 'cab') {
      const action = candidate.action === 'open-door' ? 'open-door' : 'request-level'
      if (action === 'open-door') {
        return {
          action,
          buttonKind: candidate.kind,
          elevatorId: candidate.elevatorId as AnyNodeId,
        }
      }
    }

    if (
      typeof candidate?.elevatorId === 'string' &&
      typeof candidate.levelId === 'string' &&
      (candidate.kind === 'cab' || candidate.kind === 'landing')
    ) {
      return {
        action: 'request-level',
        buttonKind: candidate.kind,
        elevatorId: candidate.elevatorId as AnyNodeId,
        levelId: candidate.levelId as AnyNodeId,
      }
    }

    current = current.parent
  }

  return null
}

export function sameInteractable(
  a: FirstPersonInteractableTarget | null,
  b: FirstPersonInteractableTarget | null,
) {
  if (a === b) return true
  if (!a || !b || a.id !== b.id || a.type !== b.type) return false
  if (a.type === 'elevator' && b.type === 'elevator')
    return a.action === b.action && a.buttonKind === b.buttonKind && a.levelId === b.levelId
  return a.type !== 'procedural' || (b.type === 'procedural' && a.partId === b.partId)
}
