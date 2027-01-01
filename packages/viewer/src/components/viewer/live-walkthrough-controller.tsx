'use client'
import {
  type AnyNode,
  type AnyNodeId,
  type CameraPose,
  closeDoorOpenState,
  closeWindowOpenState,
  DOOR_SWING_OPEN_ANGLE,
  type DoorNode,
  defaultI18n,
  type ElevatorNode,
  emitter,
  getDisplayedDoorValue,
  getDisplayedWindowValue,
  getElevatorDoorLeafX,
  getElevatorShaftDepth,
  getElevatorShaftWidth,
  getLevelDisplayName,
  type InteractionSound,
  isNativeDoor,
  isNativeElevator,
  isNativeWindow,
  isOperableWindowType,
  isOperationDoorType,
  isScriptedNode,
  itemPrompt,
  nodeMechanism,
  openElevatorDoor,
  operateItem,
  type PascalI18n,
  requestElevatorLevel,
  resolveElevatorDispatchTarget,
  resolveElevatorLevels,
  sceneRegistry,
  toggleDoorOpenState,
  toggleNodeMechanism,
  toggleWindowOpenState,
  useInteractive,
  useNodesOfKind,
  usePascalI18n,
  useScene,
  type WindowNode,
} from '@pascal-app/core'
import {
  evaluateRecipe,
  jointReach,
  operablePartFor,
  operableParts,
  type ProceduralItemNode,
  shapeBounds,
} from '@pascal-app/core/procedural-items'
import { KeyboardControls } from '@react-three/drei'
import { useFrame, useThree } from '@react-three/fiber'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  Box3,
  Euler,
  type Group,
  type Intersection,
  Matrix4,
  Mesh,
  type Object3D,
  type PerspectiveCamera,
  Quaternion,
  Ray,
  Raycaster,
  Vector2,
  Vector3,
} from 'three'
import type { disposeBoundsTree } from 'three-mesh-bvh'
import {
  useWalkthroughInputLifecycle,
  useWalkthroughJump,
} from '../../hooks/use-walkthrough-input-lifecycle'
import { daylightRooms } from '../../lib/daylight/rooms'
import {
  createDroneInput,
  DRONE_SLOW_MULTIPLIER,
  type DroneLook,
  seedDroneLook,
  stepDroneFlight,
  turnFirstPersonLook,
} from '../../lib/drone-flight'
import { holdViewerFrames } from '../../lib/frame-demand'
import { setSurfaceRaycastLayers } from '../../lib/layers'
import { isTypingTarget } from '../../lib/typing-target'
import {
  coastalProximity,
  WalkthroughAudio,
  type WalkthroughAudioFrame,
} from '../../lib/walkthrough-audio'
import {
  endWalkthroughEvents,
  onWalkthroughEvents,
  passWalkthroughEvent,
} from '../../lib/walkthrough-events'
import {
  consumeWalkthroughClose,
  consumeWalkthroughFrame,
  consumeWalkthroughInteract,
} from '../../lib/walkthrough-input'
import { takeWalkthroughKey } from '../../lib/walkthrough-keys'
import {
  WALKTHROUGH_DEFAULT_SPEEDS,
  WALKTHROUGH_SEE_DISTANCE,
  type WalkthroughSpeeds,
} from '../../lib/walkthrough-settings'
import { useAudioSettings } from '../../sfx/audio-settings'
import { useFirstPersonHud, type WalkthroughInteract } from '../../store/use-first-person-hud'
import useViewer from '../../store/use-viewer'
import { openingSettled, proceduralSettled } from '../../systems/interactive/opening-settled'
import BVHEcctrl, { type BVHEcctrlApi, characterStatus, type MovementInput } from './bvh-ecctrl'
import { useDroneHandoff } from './drone-controller'
import {
  buildWindowColliderMesh,
  type DoorColliders,
  deriveFirstPersonSpawn,
  FIRST_PERSON_SPAWN_EYE_HEIGHT,
  type FirstPersonSpawn,
  isFirstPersonDoorColliderEligible,
  isFirstPersonWindowColliderEligible,
  syncDoorColliderMeshes,
  type WalkWorld,
  withinWalkCoverage,
} from './first-person/build-collider-world'
import {
  subscribeFirstPersonColliderInvalidation,
  walkCellDependenciesReady,
} from './first-person/collider-invalidation'
import {
  affectsFirstPersonColliderWorld,
  hasDedicatedCollider,
  isColliderVisible,
  isEffectivelyVisible,
} from './first-person/collider-nodes'
import { WalkCollisionIndex } from './first-person/collision-index'
import { drawnPartCount } from './first-person/compiled-parts'
import { isArrivalSpawn } from './first-person/driveable-car'
import { useEditGate } from './first-person/edit-gate'
import { type CabRider, carryCabRider, createCabRide } from './first-person/elevator-transit'
import {
  attendWalker,
  buildElevatorColliderMeshesForNode,
  CAB_DOORS_CLEAR,
  callElevator,
  doorwayAhead,
  type ElevatorColliderMesh,
  elevatorFloors,
  getElevatorColliderSignature,
  isInsideElevatorCab,
  landingAction,
  landingEye,
} from './first-person/elevator-walkable'
import {
  hasNativeLeaf,
  mechanismHudInteract,
  mechanismTargetIds,
  nativeOpeningIds,
  watchScriptedDoors,
} from './first-person/mechanism-targets'
import { listenToPointerLook } from './first-person/pointer-look'
import { useWalkerStatus } from './first-person/use-walker-status'
import { parkedCarColliders } from './first-person/walk-ahead'
import {
  acquireWalkColliderCells,
  advanceWalkCells,
  type WalkCells,
} from './first-person/walk-collider-cells'
import {
  hasHeadroom,
  liveCeilings,
  useSpawnPose,
  useWalkEmbodiment,
  useWalkSize,
} from './first-person/walk-embodiment'
import { WalkFloors } from './first-person/walk-floors'
import { carriedMovement, getMovementInputForKey, walkKeyboardMap } from './first-person/walk-keys'
import {
  CAMERA_EYE_OFFSET,
  CROUCH_RUN_SPEED,
  CROUCH_WALK_SPEED,
  clearanceFor,
  EYE_LERP_SPEED,
  STAND_REST,
} from './first-person/walk-scale'
import { WalkthroughDrive } from './first-person/walkthrough-drive'
import { WALKTHROUGH_FOV } from './glb-walkthrough-controller'
import { applyWalkthroughCameraClipping } from './viewer-camera'
import { useViewerEngine } from './viewer-island'
import { walkerStatus } from './walker-status'

const DOOR_INTERACTION_DISTANCE = 2.5
const DOOR_LEAF_INTERACTION_DEPTH = 0.08
const ELEVATOR_SUPPORT_TIMEOUT = 20
const ELEVATOR_VISUAL_GRACE = 2.5
const VOID_FALL_RESPAWN_DEPTH = 12
const PROXIMITY_STEP_SQ = 0.15 ** 2
const nearbyKinds = ['door', 'window', 'elevator'] as const

const inactiveMovementInput: MovementInput = {
  backward: false,
  forward: false,
  jump: false,
  leftward: false,
  rightward: false,
  run: false,
}

function isWalkthroughAudioToggle(target: EventTarget | null) {
  return !!(target as Element | null)?.closest?.('[data-walkthrough-audio-toggle]')
}

function focusFirstPersonCanvas(canvas: HTMLCanvasElement) {
  const activeElement = document.activeElement
  if (activeElement instanceof HTMLElement && !canvas.contains(activeElement)) {
    activeElement.blur()
  }

  if (!canvas.hasAttribute('tabindex')) {
    canvas.tabIndex = -1
  }
  canvas.focus({ preventScroll: true })
}

const cameraOffset = new Vector3()
const cameraEuler = new Euler(0, 0, 0, 'YXZ')
const droneInput = createDroneInput()
const centerScreenPoint = new Vector2(0, 0)
const doorInteractionRaycaster = new Raycaster()
setSurfaceRaycastLayers(doorInteractionRaycaster.layers)
doorInteractionRaycaster.firstHitOnly = true
const proceduralInteractionRaycaster = new Raycaster()
setSurfaceRaycastLayers(proceduralInteractionRaycaster.layers)
const doorLeafBox = new Box3()
const doorLeafInverseMatrix = new Matrix4()
const doorLeafLocalHit = new Vector3()
const doorLeafLocalRay = new Ray()
const doorPoseStep = new Matrix4()
const targetBounds = new WeakMap<
  AnyNode,
  { matrix: Matrix4; bounds: Box3; levels?: ReturnType<typeof useScene.getState>['nodes'] }
>()
const targetRayHit = new Vector3()
const rayHits: Intersection[] = []
const rayMeshes: Mesh[] = []
function targetHits(ray: Raycaster, object: Object3D) {
  rayHits.length = 0
  return ray.intersectObject(object, true, rayHits)
}
const interactiveRecipes = new WeakMap<ProceduralItemNode['recipe'], boolean>()
const proceduralExtents = new WeakMap<ProceduralItemNode, Box3>()

function targetWithinRay(object: Object3D, node: AnyNode, caster: Raycaster): boolean {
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

const doorLeafMatrix = new Matrix4()
const doorLeafWorldHit = new Vector3()
const doorOpeningBox = new Box3()
const doorOpeningInverseMatrix = new Matrix4()
const doorOpeningLocalHit = new Vector3()
const doorOpeningLocalRay = new Ray()
const doorOpeningMatrix = new Matrix4()
const doorOpeningWorldHit = new Vector3()
const elevatorInteractionRaycaster = new Raycaster()
const elevatorColliderMatrix = new Matrix4()
const elevatorColliderLocalMatrix = new Matrix4()
const elevatorLocalEyePosition = new Vector3()
const elevatorGaze = new Vector3()
const elevatorToLocal = new Matrix4()
const spawnWorldPosition = new Vector3()
const spawnWorldEuler = new Euler(0, 0, 0, 'YXZ')
const windowInteractionRaycaster = new Raycaster()
setSurfaceRaycastLayers(windowInteractionRaycaster.layers)
const hudWorldEyePosition = new Vector3()

type FirstPersonInteractableTarget = (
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

function selectedInteractableItem(): FirstPersonInteractableTarget | null {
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

function resolveHudInteract(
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

function resolveElevatorButtonTarget(object: Object3D): ElevatorButtonTarget | null {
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

function sameInteractable(
  a: FirstPersonInteractableTarget | null,
  b: FirstPersonInteractableTarget | null,
) {
  if (a === b) return true
  if (!a || !b || a.id !== b.id || a.type !== b.type) return false
  if (a.type === 'elevator' && b.type === 'elevator')
    return a.action === b.action && a.buttonKind === b.buttonKind && a.levelId === b.levelId
  return a.type !== 'procedural' || (b.type === 'procedural' && a.partId === b.partId)
}

function isFirstPersonElevatorColliderEligible(
  id: AnyNodeId,
  nodes = useScene.getState().nodes,
): boolean {
  const node = nodes[id]
  return isNativeElevator(node) && sceneRegistry.nodes.has(id) && isColliderVisible(node, nodes)
}

function hasWorldMatrixElementsChanged(
  recorded: readonly number[] | undefined,
  current: ArrayLike<number>,
): boolean {
  if (!Array.isArray(recorded) || recorded.length !== 16) return true
  for (let i = 0; i < 16; i += 1) {
    if (Math.abs((recorded[i] ?? 0) - (current[i] ?? 0)) > 1e-5) return true
  }
  return false
}

function hasWindowWorldMatrixChanged(collider: Mesh, root: Object3D | undefined): boolean {
  if (!root) return true
  const recorded = collider.userData.windowWorldMatrix as number[] | undefined
  if (!Array.isArray(recorded) || recorded.length !== 16) return true
  root.updateWorldMatrix(true, false)
  return hasWorldMatrixElementsChanged(recorded, root.matrixWorld.elements)
}

function hasDoorWorldMatrixChanged(collider: Mesh, root: Object3D | undefined): boolean {
  if (!root) return true
  const recorded = collider.userData.doorWorldMatrix as number[] | undefined
  if (!Array.isArray(recorded) || recorded.length !== 16) return true
  root.updateWorldMatrix(true, false)
  return hasWorldMatrixElementsChanged(recorded, root.matrixWorld.elements)
}

function disposeColliderMeshes(meshes: Iterable<Mesh>) {
  for (const mesh of meshes) {
    const geometry = mesh.geometry as typeof mesh.geometry & {
      disposeBoundsTree?: typeof disposeBoundsTree
    }
    geometry.disposeBoundsTree?.()
    geometry.dispose()
  }
}

export type LiveWalkthroughControllerProps = {
  /** Host-owned mix. Explicit walkthrough mute temporarily silences its chosen gain. */
  walkthroughAudio?: WalkthroughAudio
  /** Length of a cab ride in ms, doors included, before any wait for its floor. By distance, 2 to 4 s. */
  transitMinMs?: number
  speeds?: WalkthroughSpeeds
  /** Identification range in metres, independent of the existing 2.5 m activation reach. */
  seeDistance?: number
  /** Freeze movement and look while a host renders a still. */
  paused?: boolean
  /**
   * Release pointer lock and freeze walkthrough input while a host overlay (e.g. Point and ask /
   * comments) owns mouse, click, and Escape interactions.
   */
  externalOverlayActive?: boolean
  /**
   * Whether the host owns camera FOV right now (e.g. a capture rig). Read when walkthrough
   * starts and when it ends, so the answer at teardown decides whether the orbit FOV returns.
   */
  externalFov?: () => boolean
  /** Allow locked-pointer clicks to operate the targeted object (E/R still work). */
  pointerInteraction?: boolean
  /** Keep walkthrough active when pointer lock is lost; Escape with a free cursor exits. */
  suspendOnUnlock?: boolean
  /** The walker has a body, and can get into the scene's parked car. Off for a host's stills. */
  embodied?: boolean
  /** Called after walkthroughMode is cleared, including on Escape or pointer unlock. */
  onExit?: () => void
}

/** The one place where a walkthrough listens to the page. From the walk to the car it goes on. */
export function listenToWalkthroughPage() {
  const listeners = new AbortController()
  const { signal } = listeners
  const first = { capture: true, signal }
  document.addEventListener('keydown', passWalkthroughEvent('keydown'), first)
  document.addEventListener('keyup', passWalkthroughEvent('keyup'), first)
  document.addEventListener('mousedown', passWalkthroughEvent('mousedown'), first)
  document.addEventListener('click', passWalkthroughEvent('click'), first)
  document.addEventListener('mousemove', passWalkthroughEvent('mousemove'), { signal })
  document.addEventListener('pointerlockchange', passWalkthroughEvent('pointerlockchange'), {
    signal,
  })
  return () => {
    listeners.abort()
    endWalkthroughEvents()
  }
}

/** Live scene walking, collision and interaction. Mount inside Viewer; useViewer owns activation. */
const noExternalFov = () => false

export function LiveWalkthroughController(props: LiveWalkthroughControllerProps) {
  const active = useViewer((state) => state.walkthroughMode)
  const driving = useViewer((state) => state.walkthroughMovement === 'drive')
  // Before the effects of what it holds: one of them takes the pointer.
  useLayoutEffect(() => (active ? listenToWalkthroughPage() : undefined), [active])
  if (!active) return null
  // One owner of the camera at a time: at the wheel the walk is unmounted.
  return driving ? <WalkthroughDrive {...props} /> : <LiveWalkthroughSession {...props} />
}

function LiveWalkthroughSession({
  walkthroughAudio,
  transitMinMs,
  speeds,
  seeDistance = WALKTHROUGH_SEE_DISTANCE,
  paused = false,
  externalOverlayActive = false,
  externalFov = noExternalFov,
  pointerInteraction = true,
  suspendOnUnlock = false,
  embodied = true,
  onExit,
}: LiveWalkthroughControllerProps) {
  // Moves every frame on its own: an on-demand loop keeps drawing while it is mounted.
  useEffect(() => holdViewerFrames('walkthrough'), [])
  const elevatorPickerOpen = useFirstPersonHud((state) => state.elevatorPicker !== null)
  const pendingElevatorTeleport = useFirstPersonHud((state) => state.pendingElevatorTeleport)
  const overlayActive = externalOverlayActive || elevatorPickerOpen
  const hostRef = useRef({
    paused,
    overlayActive,
    externalFov,
    pointerInteraction,
    suspendOnUnlock,
    onExit,
  })
  hostRef.current = {
    paused,
    overlayActive,
    externalFov,
    pointerInteraction,
    suspendOnUnlock,
    onExit,
  }
  const exit = useCallback(() => {
    if (!useViewer.getState().walkthroughMode) return
    useViewer.getState().setWalkthroughMode(false)
    hostRef.current.onExit?.()
  }, [])
  const { camera, gl, invalidate } = useThree()
  const i18n = usePascalI18n()
  const engine = useViewerEngine()
  const touch = useViewer((state) => state.walkthroughInputMode === 'touch')
  useWalkthroughInputLifecycle()
  const resolveJump = useWalkthroughJump()
  const spawns = useNodesOfKind('spawn')
  const placedSpawnNode = useMemo(
    () =>
      spawns
        .filter((spawn): boolean => !isArrivalSpawn(spawn))
        .sort((a, b) => a.id.localeCompare(b.id))[0] ?? null,
    [spawns],
  )
  const mix = useRef<WalkthroughAudio | undefined>(undefined)
  const isDroneMode = useViewer((state) => state.walkthroughMovement === 'drone')
  useEffect(() => {
    return engine?.paceWalkFrames?.()
  }, [engine])
  const controllerRef = useRef<BVHEcctrlApi | null>(null)
  const movementInputRef = useRef<MovementInput>({ ...inactiveMovementInput })
  const hadPointerLockRef = useRef(false)
  const lookRef = useRef<DroneLook>({ yaw: 0, pitch: 0 })
  const spawnPose = useSpawnPose()
  const interactableTargetRef = useRef<FirstPersonInteractableTarget | null>(null)
  const distantScan = useRef({
    frames: 0,
    distance: -1,
    nodes: useScene.getState().nodes,
    eye: new Vector3(),
    rotation: new Quaternion(),
    target: null as FirstPersonInteractableTarget | null,
    targetMatrix: new Matrix4(),
  })
  const previousPrompt = useRef({
    interactive: useInteractive.getState(),
    nodes: useScene.getState().nodes,
  })
  const floors = useMemo(() => new WalkFloors(engine), [engine])
  useEffect(() => {
    if (!isDroneMode) return () => floors.dispose()
  }, [floors, isDroneMode])
  const crouchKeyRef = useRef(false)
  const droneAscendKeyRef = useRef(false)
  const droneSlowKeyRef = useRef(false)
  const droneDescendKeyRef = useRef(false)
  const droneVelocityRef = useRef(new Vector3())
  const suspendRef = useRef(false)
  const eyeOffsetRef = useRef(CAMERA_EYE_OFFSET)
  const [isElevatorRideLocked, setIsElevatorRideLocked] = useState(false)
  /** The cab the walker is in, and where in it while it carries them. */
  const ridingElevatorRef = useRef<CabRider | null>(null)
  /** Where the floor is that a rider leaves or arrives at: collision streams there, not in the shaft. */
  const rideFocus = useRef<Vector3 | null>(null)
  const rideLockedRef = useRef(false)
  const worldRef = useRef<WalkWorld | null>(null)
  const worldLeaseRef = useRef<WalkCells | null>(null)
  const installedLease = useRef<WalkCells | null>(null)
  const editGate = useEditGate()
  /** The ground under the walker is of a scene that was edited since: no step, and nothing to use. */
  const isStale = useCallback(() => {
    if (!editGate.isCurrent()) return true
    const installed = installedLease.current
    if (!installed) return true
    if (installed.revision === useScene.document.revision()) return false
    // Once the cells of the edited scene have answered, what there is stands, ground or none.
    const next = worldLeaseRef.current
    return !next || next === installed || next.stream.building
  }, [editGate])
  const destination = useRef<((delta: number) => void) | null>(null)
  const safePosition = useRef(new Vector3())
  const nearby = useRef({
    door: new Set<string>(),
    window: new Set<string>(),
    elevator: new Set<string>(),
  })
  const nearbyRevision = useRef(-1)
  const lastNearbyPosition = useRef(new Vector3(Infinity, Infinity, Infinity))
  const focus = useRef(new Vector3())
  const nearbyScratch = useRef({
    door: new Set<string>(),
    window: new Set<string>(),
    elevator: new Set<string>(),
  })
  const refreshNearby = useCallback((position: Vector3) => {
    const next = nearbyScratch.current
    for (const kind of nearbyKinds) {
      next[kind].clear()
      for (const id of sceneRegistry.byType[kind] ?? []) {
        const root = sceneRegistry.nodes.get(id)
        if (!root) continue
        root.updateWorldMatrix(true, false)
        const e = root.matrixWorld.elements
        const dx = position.x - e[12]!,
          dz = position.z - e[14]!
        // A shaft spans multiple storeys; its registered origin is at one landing.
        if (
          dx * dx + dz * dz <= 15 ** 2 &&
          (kind === 'elevator' || Math.abs(position.y - e[13]!) <= 4)
        )
          next[kind].add(id)
      }
    }
    let changed = false
    for (const kind of nearbyKinds) {
      if (next[kind].size !== nearby.current[kind].size) changed = true
      if (changed) break
      for (const id of next[kind])
        if (!nearby.current[kind].has(id)) {
          changed = true
          break
        }
    }
    nearbyScratch.current = nearby.current
    nearby.current = next
    lastNearbyPosition.current.copy(position)
    nearbyRevision.current = sceneRegistry.revision
    return changed
  }, [])
  const lastWorldNodesRef = useRef(useScene.getState().nodes)
  const colliderRefreshRef = useRef({
    staticDirty: false,
    openingsDirty: false,
  })
  const dirtyWindowCollidersRef = useRef(new Set<AnyNodeId>())
  /** The leaves are drawn at rest by the build that follows a motion. */
  const isRebuilding = useCallback(
    (id: AnyNodeId) => !!engine?.documentCompiler?.isPending(id),
    [engine],
  )
  const emptyWindowRootsRef = useRef(
    new Map<AnyNodeId, { root: Object3D | undefined; parts: number }>(),
  )
  const elevatorColliderMeshesRef = useRef<ElevatorColliderMesh[]>([])
  const lastElevatorNodes = useRef(useScene.getState().nodes)
  const elevatorsRef = useRef(
    new Map<
      AnyNodeId,
      {
        signature: string
        root: Object3D
        worldMatrix: number[]
        initialized?: boolean
        visible?: boolean
        runtime?: ReturnType<typeof useInteractive.getState>['elevators'][AnyNodeId]
        meshes: ElevatorColliderMesh[]
      }
    >(),
  )
  const doorsRef = useRef<DoorColliders>(new Map())
  const windowsRef = useRef(new Map<AnyNodeId, Mesh>())
  const pendingWindows = useRef(new Set<AnyNodeId>())
  const [openingMeshes, setOpeningMeshes] = useState<Mesh[]>([])
  const refreshOpeningMeshes = useCallback(() => {
    setOpeningMeshes([
      ...Array.from(doorsRef.current.values()).flat(),
      ...windowsRef.current.values(),
    ])
  }, [])
  const colliders = () => {
    rayMeshes.length = 0
    if (worldRef.current?.meshes) rayMeshes.push(...worldRef.current.meshes)
    else if (worldRef.current) rayMeshes.push(worldRef.current.mesh)
    for (const mesh of openingMeshes) if (mesh.visible) rayMeshes.push(mesh)
    for (const mesh of elevatorColliderMeshesRef.current) if (mesh.visible) rayMeshes.push(mesh)
    return rayMeshes
  }
  const [crouched, setCrouched] = useState(false)
  const { size, stance } = useWalkSize({
    body: controllerRef,
    eyeOffset: eyeOffsetRef,
    crouched,
    // The cab holds its rider by the feet, and a host its view.
    free: () =>
      !(hostRef.current.paused || hostRef.current.overlayActive || destination.current) &&
      !rideLockedRef.current,
    colliders,
    shells: liveCeilings,
  })
  const syncDoor = useCallback(
    (id: DoorNode['id']) => {
      if (!nearby.current.door.has(id)) return
      if (syncDoorColliderMeshes(doorsRef.current, id)) refreshOpeningMeshes()
      controllerRef.current?.wake()
    },
    [refreshOpeningMeshes],
  )
  const [world, setWorld] = useState<WalkWorld | null>(null)
  const [elevatorColliderMeshes, setElevatorColliderMeshes] = useState<ElevatorColliderMesh[]>([])
  const refreshElevatorColliderMeshes = useCallback(() => {
    const next: ElevatorColliderMesh[] = []
    for (const entry of elevatorsRef.current.values()) {
      next.push(...entry.meshes)
    }
    elevatorColliderMeshesRef.current = next
    setElevatorColliderMeshes(next)
  }, [])
  const syncElevatorColliderMeshes = useCallback(() => {
    const nodes = useScene.getState().nodes
    const interactive = useInteractive.getState()
    for (const [elevatorId, entry] of elevatorsRef.current) {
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
      if (moved) controllerRef.current?.wake()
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
  }, [])
  const reconcileElevatorColliders = useCallback(() => {
    const nodes = useScene.getState().nodes
    const activeElevatorIds = nearby.current.elevator
    let changed = false
    let matrixChanged = false

    for (const existingId of elevatorsRef.current.keys()) {
      if (
        activeElevatorIds.has(existingId) &&
        isFirstPersonElevatorColliderEligible(existingId, nodes)
      ) {
        continue
      }
      const old = elevatorsRef.current.get(existingId)
      if (old) disposeColliderMeshes(old.meshes)
      elevatorsRef.current.delete(existingId)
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
      const existing = elevatorsRef.current.get(id)
      if (!existing || existing.signature !== signature) {
        if (existing) disposeColliderMeshes(existing.meshes)
        const meshes = buildElevatorColliderMeshesForNode(id, node, nodes)
        elevatorsRef.current.set(id, {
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

    lastElevatorNodes.current = nodes
    if (changed || matrixChanged) {
      refreshElevatorColliderMeshes()
      syncElevatorColliderMeshes()
      controllerRef.current?.wake()
    }
    return changed || matrixChanged
  }, [refreshElevatorColliderMeshes, syncElevatorColliderMeshes])
  const [controllerStart, setControllerStart] = useState<{
    position: [number, number, number]
    yaw: number
  } | null>(null)

  useEffect(() => {
    if (!(camera as PerspectiveCamera).isPerspectiveCamera) return
    return applyWalkthroughCameraClipping(camera as PerspectiveCamera)
  }, [camera])

  useEffect(() => {
    const previousCameraMode = useViewer.getState().cameraMode
    if (previousCameraMode === 'orthographic') {
      useViewer.getState().setCameraMode('perspective')
    }
    return () => {
      if (previousCameraMode === 'orthographic') {
        useViewer.getState().setCameraMode('orthographic')
      }
    }
  }, [])

  // Opening up the orbit lens before a placed walk is ready would stream a
  // second, short-lived set of visible surfaces and pipelines.
  const applyWalkLens =
    !engine || !placedSpawnNode || isDroneMode || !!controllerStart || !!spawnPose.current
  // Read the host's current FOV ownership at entry and teardown: changing it
  // mid-session must not restore the orbit FOV underneath a host's framing rig.
  useEffect(() => {
    if (!applyWalkLens) return
    const perspectiveCamera = camera as PerspectiveCamera
    if (!perspectiveCamera.isPerspectiveCamera) return
    if (hostRef.current.externalFov()) return
    const previousFov = perspectiveCamera.fov
    perspectiveCamera.fov = WALKTHROUGH_FOV
    perspectiveCamera.updateProjectionMatrix()
    return () => {
      if (hostRef.current.externalFov()) return
      perspectiveCamera.fov = previousFov
      perspectiveCamera.updateProjectionMatrix()
    }
  }, [applyWalkLens, camera])

  useEffect(() => {
    useFirstPersonHud.getState().reset()
    return () => useFirstPersonHud.getState().reset()
  }, [])

  const setElevatorRideLocked = useCallback((locked: boolean) => {
    if (rideLockedRef.current === locked) return
    rideLockedRef.current = locked
    setIsElevatorRideLocked(locked)
  }, [])

  const setControllerApi = useCallback((api: BVHEcctrlApi | null) => {
    controllerRef.current = api
    if (api) {
      api.setMovement(movementInputRef.current)
    }
  }, [])

  const interactionIds = useCallback(
    (kind: (typeof nearbyKinds)[number], distance: number) => {
      // The local set has a generous margin for movement. A registry edit or
      // external pose can precede its refresh later in the same frame.
      return distance <= DOOR_INTERACTION_DISTANCE &&
        nearbyRevision.current === sceneRegistry.revision &&
        lastNearbyPosition.current.distanceToSquared(camera.position) < 4
        ? nearby.current[kind]
        : sceneRegistry.byType[kind]!
    },
    [camera],
  )
  const resolveInteractableDoorId = useCallback(
    (distance = DOOR_INTERACTION_DISTANCE): FirstPersonInteractableTarget | null => {
      const nodes = useScene.getState().nodes
      doorInteractionRaycaster.far = distance
      doorInteractionRaycaster.setFromCamera(centerScreenPoint, camera)

      let closestDoorId: AnyNodeId | null = null
      let closestDistance = distance

      for (const doorId of interactionIds('door', distance)) {
        const node = nodes[doorId as AnyNodeId]
        if (!isNativeDoor(node)) continue
        if (node.openingKind === 'opening') continue
        if (!hasNativeLeaf(node)) continue
        if (node.segments.every((segment) => segment.type === 'empty')) continue

        const object = sceneRegistry.nodes.get(doorId)
        if (!object || !targetWithinRay(object, node, doorInteractionRaycaster)) continue

        const placementHit = targetHits(doorInteractionRaycaster, object)[0]
        if (placementHit && placementHit.distance < closestDistance) {
          closestDoorId = doorId as AnyNodeId
          closestDistance = placementHit.distance
        }

        const leafW = node.width - 2 * node.frameThickness
        const leafH = node.height - node.frameThickness
        if (leafW <= 0 || leafH <= 0) continue

        const leafCenterY = -node.frameThickness / 2

        if (isOperationDoorType(node.doorType)) {
          doorOpeningMatrix
            .copy(object.matrixWorld)
            .multiply(doorPoseStep.makeTranslation(0, leafCenterY, 0))
          doorOpeningInverseMatrix.copy(doorOpeningMatrix).invert()
          doorOpeningBox.min.set(-leafW / 2, -leafH / 2, -DOOR_LEAF_INTERACTION_DEPTH / 2)
          doorOpeningBox.max.set(leafW / 2, leafH / 2, DOOR_LEAF_INTERACTION_DEPTH / 2)
          doorOpeningLocalRay
            .copy(doorInteractionRaycaster.ray)
            .applyMatrix4(doorOpeningInverseMatrix)

          const localOpeningHit = doorOpeningLocalRay.intersectBox(
            doorOpeningBox,
            doorOpeningLocalHit,
          )
          if (!localOpeningHit) continue

          doorOpeningWorldHit.copy(localOpeningHit).applyMatrix4(doorOpeningMatrix)
          const openingHitDistance = doorOpeningWorldHit.distanceTo(
            doorInteractionRaycaster.ray.origin,
          )

          if (openingHitDistance <= distance && openingHitDistance < closestDistance) {
            closestDoorId = doorId as AnyNodeId
            closestDistance = openingHitDistance
          }
          continue
        }

        const hingeX = node.hingesSide === 'right' ? leafW / 2 : -leafW / 2
        const swingDirectionSign = node.swingDirection === 'inward' ? 1 : -1
        const hingeDirectionSign = node.hingesSide === 'right' ? 1 : -1
        const currentSwingAngle =
          useInteractive.getState().doors[doorId as AnyNodeId]?.swingAngle ?? node.swingAngle ?? 0
        const clampedSwingAngle = Math.max(0, Math.min(DOOR_SWING_OPEN_ANGLE, currentSwingAngle))
        const leafSwingRotation = clampedSwingAngle * swingDirectionSign * hingeDirectionSign

        doorLeafMatrix
          .copy(object.matrixWorld)
          .multiply(doorPoseStep.makeTranslation(hingeX, 0, 0))
          .multiply(doorPoseStep.makeRotationY(leafSwingRotation))
          .multiply(doorPoseStep.makeTranslation(-hingeX, leafCenterY, 0))
        doorLeafInverseMatrix.copy(doorLeafMatrix).invert()
        doorLeafBox.min.set(-leafW / 2, -leafH / 2, -DOOR_LEAF_INTERACTION_DEPTH / 2)
        doorLeafBox.max.set(leafW / 2, leafH / 2, DOOR_LEAF_INTERACTION_DEPTH / 2)
        doorLeafLocalRay.copy(doorInteractionRaycaster.ray).applyMatrix4(doorLeafInverseMatrix)

        const localHit = doorLeafLocalRay.intersectBox(doorLeafBox, doorLeafLocalHit)
        if (!localHit) continue

        doorLeafWorldHit.copy(localHit).applyMatrix4(doorLeafMatrix)
        const hitDistance = doorLeafWorldHit.distanceTo(doorInteractionRaycaster.ray.origin)

        if (hitDistance <= distance && hitDistance < closestDistance) {
          closestDoorId = doorId as AnyNodeId
          closestDistance = hitDistance
        }
      }

      return closestDoorId ? { id: closestDoorId, type: 'door', distance: closestDistance } : null
    },
    [camera, interactionIds],
  )

  const resolveInteractableWindowId = useCallback(
    (distance = DOOR_INTERACTION_DISTANCE): FirstPersonInteractableTarget | null => {
      const nodes = useScene.getState().nodes
      windowInteractionRaycaster.far = distance
      windowInteractionRaycaster.setFromCamera(centerScreenPoint, camera)

      let closestWindowId: AnyNodeId | null = null
      let closestDistance = distance

      for (const windowId of interactionIds('window', distance)) {
        const node = nodes[windowId as AnyNodeId]
        if (!isNativeWindow(node)) continue
        if (node.openingKind === 'opening') continue
        if (!hasNativeLeaf(node)) continue
        if (!isOperableWindowType(node.windowType)) continue

        const object = sceneRegistry.nodes.get(windowId)
        if (!object || !targetWithinRay(object, node, windowInteractionRaycaster)) continue

        const hit = targetHits(windowInteractionRaycaster, object)[0]
        if (!(hit && hit.distance < closestDistance)) continue

        closestWindowId = windowId as AnyNodeId
        closestDistance = hit.distance
      }

      return closestWindowId
        ? { id: closestWindowId, type: 'window', distance: closestDistance }
        : null
    },
    [camera, interactionIds],
  )

  const resolveInteractableElevatorTarget = useCallback(
    (distance = DOOR_INTERACTION_DISTANCE): FirstPersonInteractableTarget | null => {
      const nodes = useScene.getState().nodes
      elevatorInteractionRaycaster.far = distance
      elevatorInteractionRaycaster.setFromCamera(centerScreenPoint, camera)

      let closestTarget: FirstPersonInteractableTarget | null = null
      let closestDistance = distance

      for (const elevatorId of interactionIds('elevator', distance)) {
        const typedElevatorId = elevatorId as AnyNodeId
        if (!isFirstPersonElevatorColliderEligible(typedElevatorId, nodes)) continue
        const node = nodes[typedElevatorId]
        const object = sceneRegistry.nodes.get(typedElevatorId)
        if (
          !isNativeElevator(node) ||
          !object ||
          !targetWithinRay(object, node, elevatorInteractionRaycaster)
        ) {
          continue
        }

        const runtime = useInteractive.getState().elevators[typedElevatorId]
        object.worldToLocal(elevatorLocalEyePosition.copy(camera.position))
        const canUseCabButtons =
          runtime && isInsideElevatorCab(node, runtime, elevatorLocalEyePosition)

        const { entries } = resolveElevatorLevels(node, nodes)
        let enabledCount = 0
        for (const entry of entries) {
          if (!node.disabledLevelIds.includes(entry.id) && ++enabledCount >= 2) break
        }
        const chooseFloor = enabledCount >= 2
        // In the cab the menu is at hand wherever the walker looks.
        const base = { id: typedElevatorId, type: 'elevator' } as const
        if (canUseCabButtons && chooseFloor) {
          closestTarget = { ...base, action: 'choose-floor', buttonKind: 'cab', distance: 0 }
          closestDistance = distance
        }
        const landing =
          chooseFloor && !canUseCabButtons
            ? landingAction(node, entries, runtime, elevatorLocalEyePosition)
            : null
        if (landing) {
          elevatorGaze
            .copy(elevatorInteractionRaycaster.ray.direction)
            .transformDirection(elevatorToLocal.copy(object.matrixWorld).invert())
          const ahead = doorwayAhead(node, entries, elevatorLocalEyePosition, elevatorGaze)
          if (ahead !== null && ahead <= closestDistance) {
            closestTarget = { ...base, ...landing, buttonKind: 'landing', distance: ahead }
            closestDistance = ahead
          }
        }
        for (const hit of targetHits(elevatorInteractionRaycaster, object)) {
          if (hit.distance > closestDistance) break
          if (!isEffectivelyVisible(hit.object) || hit.object.userData.type === 'ELEVATOR_COLLIDER')
            continue
          if (hit.object instanceof Mesh) {
            const material = Array.isArray(hit.object.material)
              ? hit.object.material[hit.face?.materialIndex ?? 0]
              : hit.object.material
            if (material?.visible === false) continue
          }
          const target = resolveElevatorButtonTarget(hit.object)
          if (target) {
            if (
              target.elevatorId !== elevatorId ||
              (target.buttonKind === 'cab' && !canUseCabButtons)
            )
              continue
            if (
              target.action === 'request-level' &&
              (!target.levelId ||
                nodes[target.levelId]?.type !== 'level' ||
                (chooseFloor &&
                  (!entries.some((entry) => entry.id === target.levelId) ||
                    node.disabledLevelIds.includes(target.levelId))))
            )
              continue
          } else if (!chooseFloor) continue

          if (target?.buttonKind === 'cab' && chooseFloor) {
            const action = target.action === 'open-door' ? 'open-door' : 'ride'
            const { levelId } = target
            closestTarget = { ...base, action, buttonKind: 'cab', levelId, distance: hit.distance }
          } else if (canUseCabButtons && chooseFloor) break
          else if (chooseFloor) {
            closestTarget = landing && {
              ...base,
              ...landing,
              buttonKind: 'landing',
              distance: hit.distance,
            }
          } else
            closestTarget = target && {
              ...base,
              action: target.action,
              buttonKind: target.buttonKind,
              levelId: target.levelId,
              distance: hit.distance,
            }
          closestDistance = hit.distance
          break
        }
      }

      return closestTarget
    },
    [camera, interactionIds],
  )

  const targets = useRef({
    nodes: useScene.getState().nodes,
    revision: -1,
    procedural: [] as AnyNodeId[],
    items: [] as AnyNodeId[],
    mechanisms: [] as AnyNodeId[],
  })
  const resolveInteractableTarget = useCallback(
    (distance = DOOR_INTERACTION_DISTANCE): FirstPersonInteractableTarget | null => {
      camera.updateWorldMatrix(true, false)
      const elevatorTarget = resolveInteractableElevatorTarget(distance)
      if (elevatorTarget && elevatorTarget.distance! <= DOOR_INTERACTION_DISTANCE)
        return elevatorTarget

      const door = resolveInteractableDoorId(distance)
      if (door && door.distance! <= DOOR_INTERACTION_DISTANCE) return door

      const window = resolveInteractableWindowId(distance)
      if (window && window.distance! <= DOOR_INTERACTION_DISTANCE) return window

      proceduralInteractionRaycaster.setFromCamera(centerScreenPoint, camera)
      proceduralInteractionRaycaster.far = distance
      let closest = elevatorTarget
      if (door && (!closest || door.distance! < closest.distance!)) closest = door
      if (window && (!closest || window.distance! < closest.distance!)) closest = window
      let closestDistance = closest?.distance ?? distance
      const nodes = useScene.getState().nodes
      const cache = targets.current
      if (cache.nodes !== nodes || cache.revision !== sceneRegistry.revision) {
        cache.nodes = nodes
        cache.revision = sceneRegistry.revision
        cache.procedural.length = cache.items.length = 0
        const covered = new Set<string>(nativeOpeningIds())
        for (const rawId of sceneRegistry.byType['procedural-item'] ?? []) {
          covered.add(rawId)
          const id = rawId as AnyNodeId
          const node = nodes[id]
          if (node?.type !== 'procedural-item') continue
          const { recipe } = node as ProceduralItemNode
          let operable = interactiveRecipes.get(recipe)
          if (operable === undefined) {
            operable = operableParts(recipe).length > 0 || recipe.parts.some((part) => part.light)
            interactiveRecipes.set(recipe, operable)
          }
          if (operable) cache.procedural.push(id)
        }
        for (const rawId of sceneRegistry.byType.item ?? []) {
          covered.add(rawId)
          const id = rawId as AnyNodeId
          const node = nodes[id]
          if (
            node?.type === 'item' &&
            node.asset.interactive?.controls.some((control) => control.kind === 'toggle')
          )
            cache.items.push(id)
        }
        cache.mechanisms = mechanismTargetIds(covered)
      }
      for (const id of cache.procedural) {
        const node = nodes[id]
        if (node?.type !== 'procedural-item') continue
        const procedural = node as ProceduralItemNode
        const object = sceneRegistry.nodes.get(id)
        if (!object || !targetWithinRay(object, node, proceduralInteractionRaycaster)) continue
        for (const hit of targetHits(proceduralInteractionRaycaster, object)) {
          if (hit.distance >= closestDistance) break
          // Skip what is not drawn: a joint tree's inactive rest or joint meshes.
          let drawn = true
          for (let at: Object3D | null = hit.object; at && at !== object; at = at.parent)
            if (!at.visible) drawn = false
          if (!drawn) continue
          let ancestor: Object3D | null = hit.object
          while (ancestor && ancestor !== object && !ancestor.userData.proceduralMotion)
            ancestor = ancestor.parent
          let motion = ancestor?.userData.proceduralMotion as
            | { nodeId?: string; partId?: string; kind?: 'hinge' | 'slide' | 'spin' }
            | undefined
          // An idle joint tree draws one merged mesh per slot; its face ranges name the part.
          const ranges = hit.object.userData.proceduralRanges as
            | { end: number; partId: string }[]
            | undefined
          if (!motion && ranges && hit.faceIndex != null) {
            const face = hit.faceIndex
            const partId = ranges.find((range) => face < range.end)?.partId
            const part = partId ? operablePartFor(procedural.recipe, partId) : undefined
            if (part) motion = { nodeId: id, partId: part.id, kind: part.kind }
          }
          closest =
            motion?.nodeId === id && motion.partId
              ? { id, partId: motion.partId, kind: motion.kind, type: 'procedural' }
              : { id, type: 'procedural' }
          closest.distance = hit.distance
          closestDistance = hit.distance
          break
        }
      }
      for (const id of cache.items) {
        const node = nodes[id]
        if (!node) continue
        const object = sceneRegistry.nodes.get(id)
        if (!object || !targetWithinRay(object, node, proceduralInteractionRaycaster)) continue
        const hit = targetHits(proceduralInteractionRaycaster, object)[0]
        if (hit && hit.distance < closestDistance) {
          closest = { id, type: 'item' }
          closest.distance = hit.distance
          closestDistance = hit.distance
        }
      }
      for (const id of cache.mechanisms) {
        const object = sceneRegistry.nodes.get(id)
        const node = nodes[id]
        if (!object || !node || !targetWithinRay(object, node, proceduralInteractionRaycaster))
          continue
        const hit = targetHits(proceduralInteractionRaycaster, object)[0]
        if (hit && hit.distance < closestDistance) {
          closest = { id, type: 'mechanism' }
          closest.distance = hit.distance
          closestDistance = hit.distance
        }
      }
      if (!closest && distance === DOOR_INTERACTION_DISTANCE) return selectedInteractableItem()
      if (closest) return closest

      return null
    },
    [
      camera,
      resolveInteractableDoorId,
      resolveInteractableElevatorTarget,
      resolveInteractableWindowId,
    ],
  )

  const toggleInteractableTarget = useCallback(() => {
    if (isDroneMode || destination.current || isStale()) return

    const target = interactableTargetRef.current ?? resolveInteractableTarget()
    if (!target) return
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
  }, [isDroneMode, isStale, resolveInteractableTarget])

  const closeInteractableTarget = useCallback(() => {
    if (isDroneMode || isStale()) return

    const target = interactableTargetRef.current ?? resolveInteractableTarget()
    if (!target) return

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
  }, [isDroneMode, isStale, resolveInteractableTarget])

  const placedSpawn = useMemo<FirstPersonSpawn | null>(() => {
    if (!(placedSpawnNode && placedSpawnNode.type === 'spawn')) return null

    const spawnObject = sceneRegistry.nodes.get(placedSpawnNode.id)
    if (spawnObject) {
      spawnObject.updateWorldMatrix(true, false)
      spawnObject.getWorldPosition(spawnWorldPosition)
      spawnWorldEuler.setFromRotationMatrix(spawnObject.matrixWorld, 'YXZ')

      return {
        position: [
          spawnWorldPosition.x,
          spawnWorldPosition.y + FIRST_PERSON_SPAWN_EYE_HEIGHT,
          spawnWorldPosition.z,
        ],
        yaw: spawnWorldEuler.y,
      }
    }

    return {
      position: [
        placedSpawnNode.position[0],
        placedSpawnNode.position[1] + FIRST_PERSON_SPAWN_EYE_HEIGHT,
        placedSpawnNode.position[2],
      ],
      yaw: placedSpawnNode.rotation,
    }
  }, [placedSpawnNode])

  const sessionInputs = useRef({ camera, placedSpawn, engine })
  sessionInputs.current = { camera, placedSpawn, engine }
  const collisionFocus = useCallback(() => {
    if (rideFocus.current) return focus.current.copy(rideFocus.current)
    const group = controllerRef.current?.group
    if (group) return focus.current.copy(group.position)
    const inputs = sessionInputs.current
    if (spawnPose.current) return focus.current.fromArray(spawnPose.current.position)
    return inputs.placedSpawn
      ? focus.current.fromArray(inputs.placedSpawn.position)
      : focus.current.copy(inputs.camera.position)
  }, [])
  const advanceWorld = useCallback(() => {
    const lease = worldLeaseRef.current
    if (!lease) return
    const host = sessionInputs.current.engine
    if (host && !host.frameBudget) {
      invalidate()
      return
    }
    const { lease: source, world: next } = advanceWalkCells(
      lease,
      installedLease.current,
      collisionFocus(),
      !(controllerRef.current?.group || spawnPose.current || sessionInputs.current.placedSpawn),
      host?.frameBudget,
      !!host && !controllerRef.current?.group,
    )
    if (next && !walkCellDependenciesReady(source.stream.entryFocus)) {
      colliderRefreshRef.current.staticDirty = true
      if (source !== installedLease.current) {
        worldLeaseRef.current = null
        source.discard()
      }
      invalidate()
      return
    }
    if (next || (!lease.stream.pending && !installedLease.current)) {
      if (installedLease.current !== source) {
        installedLease.current?.release()
        installedLease.current = source
      }
      if (next !== worldRef.current) {
        worldRef.current = next
        setWorld(next)
        controllerRef.current?.wake()
      }
    }
    if (lease.stream.pending) invalidate()
  }, [collisionFocus, invalidate])
  const refreshWorld = useCallback(() => {
    if (!editGate.isCurrent() || !walkCellDependenciesReady(collisionFocus())) {
      colliderRefreshRef.current.staticDirty = true
      invalidate()
      return
    }
    colliderRefreshRef.current.staticDirty = false
    const { engine } = sessionInputs.current
    const lease = acquireWalkColliderCells(engine?.compiler.workers, !!worldRef.current)
    if (worldLeaseRef.current !== installedLease.current) worldLeaseRef.current?.release()
    worldLeaseRef.current = lease
    lastWorldNodesRef.current = useScene.getState().nodes
  }, [collisionFocus, editGate, invalidate])

  useEffect(() => {
    if (isDroneMode) return
    editGate.settle()
    refreshWorld()
    advanceWorld()
    refreshNearby(collisionFocus())
    colliderRefreshRef.current.openingsDirty = true

    const unsubscribeColliderInvalidation = subscribeFirstPersonColliderInvalidation(
      (nodeId, kind, poseOnly = false) => {
        const nodes = useScene.getState().nodes
        const node = nodeId ? nodes[nodeId as AnyNodeId] : undefined
        if (kind === 'node' && nodeId && poseOnly) {
          const interactive = useInteractive.getState()
          if (
            (isNativeWindow(node) && nodeId in interactive.windowAnimations) ||
            (isNativeDoor(node) && nodeId in interactive.doorAnimations)
          ) {
            return
          }
        }

        const refresh = colliderRefreshRef.current
        if (
          (kind === 'node' || kind === 'registry') &&
          node &&
          !affectsFirstPersonColliderWorld(node)
        ) {
          return
        }
        const dedicatedOnly =
          kind === 'node' &&
          !!node &&
          hasDedicatedCollider(node) &&
          nodes === lastWorldNodesRef.current
        if (!dedicatedOnly) {
          refresh.staticDirty = true
        }
        refresh.openingsDirty = true

        if (isNativeWindow(node)) {
          dirtyWindowCollidersRef.current.add(node.id)
          emptyWindowRootsRef.current.delete(node.id)
        } else if (kind === 'registry') {
          if (nodeId) {
            const id = nodeId as AnyNodeId
            if (windowsRef.current.has(id) || emptyWindowRootsRef.current.has(id)) {
              dirtyWindowCollidersRef.current.add(id)
              emptyWindowRootsRef.current.delete(id)
            }
          } else {
            emptyWindowRootsRef.current.clear()
            for (const id of windowsRef.current.keys()) {
              dirtyWindowCollidersRef.current.add(id)
            }
          }
        }
      },
    )

    const settleEdit = () => {
      editGate.settle()
      colliderRefreshRef.current.openingsDirty = true
      refreshWorld()
      advanceWorld()
    }
    const stopWatchingEdits = editGate.watch(settleEdit, exit, hasDedicatedCollider)

    return () => {
      stopWatchingEdits()
      editGate.close()
      unsubscribeColliderInvalidation()
      colliderRefreshRef.current.staticDirty = false
      colliderRefreshRef.current.openingsDirty = false
      dirtyWindowCollidersRef.current.clear()
      emptyWindowRootsRef.current.clear()
      if (installedLease.current !== worldLeaseRef.current) installedLease.current?.release()
      installedLease.current = null
      worldLeaseRef.current?.release()
      worldLeaseRef.current = null
      worldRef.current = null
      for (const entry of elevatorsRef.current.values()) disposeColliderMeshes(entry.meshes)
      elevatorsRef.current.clear()
      elevatorColliderMeshesRef.current = []
      setElevatorColliderMeshes([])
      for (const leaves of doorsRef.current.values()) disposeColliderMeshes(leaves)
      doorsRef.current.clear()
      disposeColliderMeshes(windowsRef.current.values())
      windowsRef.current.clear()
      pendingWindows.current.clear()
      setOpeningMeshes([])
      setWorld(null)
    }
  }, [isDroneMode, editGate, exit, refreshWorld, advanceWorld, refreshNearby, collisionFocus])

  useEffect(() => {
    if (isDroneMode || !engine?.residency) return
    return engine.residency.register({
      acquireSupport(bounds, epoch) {
        const stream = worldLeaseRef.current?.stream
        if (!stream) throw new Error('Walk collision index is not available')
        invalidate()
        return stream.acquireSupport(bounds, epoch)
      },
    })
  }, [engine, isDroneMode, invalidate])

  useEffect(() => {
    if (isDroneMode) return
    const settledDoor = ({ doorId }: { doorId: DoorNode['id'] }) => syncDoor(doorId)
    const settledWindow = ({ windowId }: { windowId: WindowNode['id'] }) =>
      pendingWindows.current.add(windowId)
    emitter.on('door:animation-completed', settledDoor)
    emitter.on('window:animation-completed', settledWindow)
    const stopWatching = watchScriptedDoors(() => {
      for (const id of sceneRegistry.byType.door!) {
        const node = useScene.getState().nodes[id as AnyNodeId]
        if (!isScriptedNode(node)) continue
        // One that is no native door has no leaf of its own among the colliders.
        if (isNativeDoor(node)) syncDoor(node.id)
        else colliderRefreshRef.current.staticDirty = true
      }
    })
    return () => {
      emitter.off('door:animation-completed', settledDoor)
      emitter.off('window:animation-completed', settledWindow)
      stopWatching()
    }
  }, [isDroneMode, syncDoor])

  // A busy geometry pass can consume the whole work window before priority 3.6.
  // Give an already requested cell its turn early. New invalidations are still
  // reconciled after the geometry systems, under the same engine budget.
  useEffect(() => {
    if (isDroneMode) return
    return engine?.onFrame?.('pre', () => {
      if (!colliderRefreshRef.current.staticDirty && worldLeaseRef.current?.stream.pending)
        advanceWorld()
    })
  }, [advanceWorld, engine, isDroneMode])

  useFrame(() => {
    if (!pendingWindows.current.size) return
    const activeWindowAnimations = useInteractive.getState().windowAnimations
    let changed = false
    for (const id of pendingWindows.current) {
      if (isRebuilding(id) || id in activeWindowAnimations) continue
      pendingWindows.current.delete(id)
      if (!nearby.current.window.has(id)) continue
      dirtyWindowCollidersRef.current.delete(id)
      const old = windowsRef.current.get(id)
      const next = buildWindowColliderMesh(id)
      if (old) disposeColliderMeshes([old])
      if (next) windowsRef.current.set(id, next)
      else windowsRef.current.delete(id)
      changed = true
    }
    if (changed) {
      refreshOpeningMeshes()
      controllerRef.current?.wake()
    }
  }, 3.5)

  // Refresh the merged static BVH and dynamic opening colliders once queued wall/geometry
  // rebuilds settle.
  useFrame(() => {
    const refresh = colliderRefreshRef.current
    if (isDroneMode) return
    const position = collisionFocus()
    if (
      refresh.openingsDirty ||
      nearbyRevision.current !== sceneRegistry.revision ||
      lastNearbyPosition.current.distanceToSquared(position) >= 1
    ) {
      if (refreshNearby(position)) refresh.openingsDirty = true
    }
    if (!refresh.openingsDirty) {
      const interactive = useInteractive.getState()
      const currentNodes = useScene.getState().nodes
      let openingDrift = false
      for (const existingId of windowsRef.current.keys()) {
        if (!nearby.current.window.has(existingId)) {
          dirtyWindowCollidersRef.current.add(existingId)
          openingDrift = true
          break
        }
      }
      if (!openingDrift) {
        for (const rawId of nearby.current.window) {
          const id = rawId as AnyNodeId
          if (isRebuilding(id)) continue
          if (dirtyWindowCollidersRef.current.has(id)) {
            openingDrift = true
            break
          }
          const existing = windowsRef.current.get(id)
          const root = sceneRegistry.nodes.get(id)
          const eligible = isFirstPersonWindowColliderEligible(id)
          if (existing) {
            if (
              !eligible ||
              existing.userData.windowRoot !== root ||
              hasWindowWorldMatrixChanged(existing, root)
            ) {
              dirtyWindowCollidersRef.current.add(id)
              emptyWindowRootsRef.current.delete(id)
              openingDrift = true
            }
          } else if (eligible) {
            if (id in interactive.windowAnimations) continue
            const empty = emptyWindowRootsRef.current.get(id)
            if (!empty || empty.root !== root || empty.parts !== drawnPartCount(root)) {
              dirtyWindowCollidersRef.current.add(id)
              emptyWindowRootsRef.current.delete(id)
              openingDrift = true
            }
          } else {
            emptyWindowRootsRef.current.delete(id)
          }
        }
      }
      if (!openingDrift) {
        for (const existingId of doorsRef.current.keys()) {
          if (!nearby.current.door.has(existingId)) {
            openingDrift = true
            break
          }
        }
      }
      if (!openingDrift) {
        for (const rawId of nearby.current.door) {
          const id = rawId as DoorNode['id']
          const existing = doorsRef.current.get(id)
          const root = sceneRegistry.nodes.get(id)
          const eligible = isFirstPersonDoorColliderEligible(id)
          if (
            Boolean(existing) !== eligible ||
            (existing?.[0] &&
              (existing[0].userData.doorRoot !== root ||
                hasDoorWorldMatrixChanged(existing[0], root)))
          ) {
            openingDrift = true
            break
          }
        }
      }
      if (!openingDrift) {
        const activeElevators = nearby.current.elevator
        for (const existingId of elevatorsRef.current.keys()) {
          if (
            !activeElevators?.has(existingId) ||
            !isFirstPersonElevatorColliderEligible(existingId, currentNodes)
          ) {
            openingDrift = true
            break
          }
        }
        if (!openingDrift && activeElevators) {
          for (const rawId of activeElevators) {
            const id = rawId as AnyNodeId
            if (!isFirstPersonElevatorColliderEligible(id, currentNodes)) continue
            const node = currentNodes[id]
            const root = sceneRegistry.nodes.get(id)
            const existing = elevatorsRef.current.get(id)
            if (!isNativeElevator(node) || !root || !existing) {
              openingDrift = true
              break
            }
            root.updateWorldMatrix(true, false)
            if (
              existing.root !== root ||
              hasWorldMatrixElementsChanged(existing.worldMatrix, root.matrixWorld.elements) ||
              (currentNodes !== lastElevatorNodes.current &&
                existing.signature !== getElevatorColliderSignature(node, currentNodes))
            ) {
              openingDrift = true
              break
            }
          }
        }
      }
      if (openingDrift) refresh.openingsDirty = true
      else lastElevatorNodes.current = currentNodes
    }

    // Ground that was behind when it came is only good until there is some that is not.
    const behind =
      installedLease.current?.behind && installedLease.current === worldLeaseRef.current
    if (refresh.staticDirty || (behind && walkCellDependenciesReady(position))) refreshWorld()
    if (
      worldLeaseRef.current &&
      (worldLeaseRef.current !== installedLease.current ||
        worldLeaseRef.current.stream.pending ||
        worldLeaseRef.current.stream.needsUpdate(position))
    )
      advanceWorld()
    if (!refresh.openingsDirty) return
    refresh.openingsDirty = false

    let openingsChanged = false
    const activeDoorIds = nearby.current.door
    for (const existingId of doorsRef.current.keys()) {
      if (activeDoorIds.has(existingId)) continue
      const old = doorsRef.current.get(existingId)
      if (old) disposeColliderMeshes(old)
      doorsRef.current.delete(existingId)
      openingsChanged = true
    }
    for (const id of activeDoorIds) {
      if (syncDoorColliderMeshes(doorsRef.current, id as DoorNode['id'])) {
        openingsChanged = true
      }
    }

    const activeWindowAnimations = useInteractive.getState().windowAnimations
    const activeWindowIds = nearby.current.window
    for (const existingId of windowsRef.current.keys()) {
      if (activeWindowIds.has(existingId)) continue
      const old = windowsRef.current.get(existingId)
      if (old) disposeColliderMeshes([old])
      windowsRef.current.delete(existingId)
      dirtyWindowCollidersRef.current.delete(existingId)
      emptyWindowRootsRef.current.delete(existingId)
      openingsChanged = true
    }
    for (const rawId of activeWindowIds) {
      const id = rawId as AnyNodeId
      const hasDirtyCollider = dirtyWindowCollidersRef.current.has(id)
      if (isRebuilding(id) || (id in activeWindowAnimations && !hasDirtyCollider)) {
        continue
      }
      const existing = windowsRef.current.get(id)
      const root = sceneRegistry.nodes.get(id)
      const eligible = isFirstPersonWindowColliderEligible(id)
      if (!existing && !eligible) {
        dirtyWindowCollidersRef.current.delete(id)
        emptyWindowRootsRef.current.delete(id)
        continue
      }
      if (
        existing &&
        eligible &&
        existing.userData.windowRoot === root &&
        !hasDirtyCollider &&
        !hasWindowWorldMatrixChanged(existing, root)
      ) {
        continue
      }
      dirtyWindowCollidersRef.current.delete(id)
      const next = eligible ? buildWindowColliderMesh(id) : null
      if (eligible && !next) {
        emptyWindowRootsRef.current.set(id, { root, parts: drawnPartCount(root) })
      } else {
        emptyWindowRootsRef.current.delete(id)
      }
      if (existing) {
        disposeColliderMeshes([existing])
        openingsChanged = true
      }
      if (next) {
        windowsRef.current.set(id, next)
        openingsChanged = true
      } else {
        windowsRef.current.delete(id)
      }
    }
    if (openingsChanged) refreshOpeningMeshes()
    const elevatorsChanged = reconcileElevatorColliders()
    if (openingsChanged || elevatorsChanged || activeDoorIds.size > 0) controllerRef.current?.wake()
  }, 3.6)

  // A walk session started before a drone detour would otherwise resume at its
  // original spawn; drop it so the next walk re-derives one.
  useEffect(() => {
    if (isDroneMode) setControllerStart(null)
  }, [isDroneMode])

  // Drone picks up wherever the camera currently is — orbit pose or walk eye.
  useEffect(() => {
    if (!isDroneMode) return
    seedDroneLook(lookRef.current, camera.quaternion)
    droneVelocityRef.current.set(0, 0, 0)

    // Interaction prompts belong to walk; drop whatever its frame left behind.
    if (useViewer.getState().hoveredId === interactableTargetRef.current?.id) {
      useViewer.getState().setHoveredId(null)
    }
    interactableTargetRef.current = null
    useFirstPersonHud.getState().reset()
  }, [camera, isDroneMode])

  useEffect(() => {
    if (!world) return
    if (controllerStart) return

    // Out of the car the eye is there already: the walk takes it over without moving it.
    const handed = spawnPose.current
    const spawn = handed ?? placedSpawn ?? deriveFirstPersonSpawn(camera, world)
    const [x, y, z] = spawn.position
    lookRef.current.yaw = spawn.yaw
    lookRef.current.pitch = handed?.pitch ?? 0
    // The driver stands as tall as anyone, and who is shorter comes down from there.
    const eyes = handed ? CAMERA_EYE_OFFSET + (STAND_REST - size.stand.rest) : size.belowSpawn
    eyeOffsetRef.current = handed ? eyes : size.stand.eye
    setControllerStart({ position: [x, y - eyes, z], yaw: spawn.yaw })
  }, [camera, controllerStart, placedSpawn, size, world])

  useEffect(() => {
    const canvas = gl.domElement
    focusFirstPersonCanvas(canvas)

    const frame = window.requestAnimationFrame(() => focusFirstPersonCanvas(canvas))
    return () => window.cancelAnimationFrame(frame)
  }, [gl])

  // The pointer-lock effect below must be mount-stable. Its cleanup exits
  // pointer lock, and `toggleInteractableTarget` is recreated whenever the
  // camera object changes — which happens right after entry when the
  // persisted orthographic mode swaps to perspective. If the async lock
  // grant lands before that re-run, the cleanup's exitPointerLock fires an
  // unlock the handler reads as "user left walkthrough", instantly
  // cancelling a fresh entry (and arming the browser's ~1.25s re-lock
  // cooldown, so the next presses fail too). Route the callback through a
  // ref so the effect deps stay `[gl]`.
  const toggleInteractableTargetRef = useRef(toggleInteractableTarget)
  useEffect(() => {
    toggleInteractableTargetRef.current = toggleInteractableTarget
  }, [toggleInteractableTarget])

  useEffect(() => {
    const handleApplyPose = (pose: CameraPose) => {
      if (destination.current) return
      const dx = pose.target[0] - pose.position[0]
      const dy = pose.target[1] - pose.position[1]
      const dz = pose.target[2] - pose.position[2]
      const dist = Math.hypot(dx, dy, dz)
      if (dist <= 1e-4) return

      const setLookToward = (
        from: readonly [number, number, number],
        to: readonly [number, number, number],
      ) => {
        const lx = to[0] - from[0]
        const ly = to[1] - from[1]
        const lz = to[2] - from[2]
        const lDist = Math.hypot(lx, ly, lz)
        if (lDist <= 1e-4) return
        const horiz = Math.hypot(lx, lz)
        lookRef.current.yaw = Math.atan2(-lx, -lz)
        lookRef.current.pitch = Math.max(
          -(Math.PI / 2 - 0.05),
          Math.min(Math.PI / 2 - 0.05, Math.atan2(ly, horiz)),
        )
      }

      if (isDroneMode) {
        camera.position.set(pose.position[0], pose.position[1], pose.position[2])
        droneVelocityRef.current.set(0, 0, 0)
        setLookToward(pose.position, pose.target)
      } else if (
        pose.projection === 'perspective' &&
        Math.abs(dy / dist) < 0.92 &&
        controllerRef.current?.group
      ) {
        const proposed = new Vector3(
          pose.position[0],
          pose.position[1] - eyeOffsetRef.current,
          pose.position[2],
        )
        if (
          engine &&
          (!worldRef.current ||
            !withinWalkCoverage(worldRef.current, proposed) ||
            !walkCellDependenciesReady(proposed))
        )
          return
        controllerRef.current.group.position.copy(proposed)
        safePosition.current.copy(proposed)
        ridingElevatorRef.current = null
        controllerRef.current.resetLinVel()
        controllerRef.current.wake()
        setLookToward(pose.position, pose.target)
        camera.position.set(pose.position[0], pose.position[1], pose.position[2])
      } else {
        setLookToward([camera.position.x, camera.position.y, camera.position.z], pose.target)
      }

      cameraEuler.set(lookRef.current.pitch, lookRef.current.yaw, 0, 'YXZ')
      camera.quaternion.setFromEuler(cameraEuler)
      camera.updateMatrixWorld(true)
    }

    emitter.on('camera-controls:apply-pose', handleApplyPose)
    return () => emitter.off('camera-controls:apply-pose', handleApplyPose)
  }, [camera, engine, isDroneMode])

  const pickerWasOpen = useRef(false)
  useEffect(() => {
    const closedPicker = pickerWasOpen.current && !elevatorPickerOpen
    pickerWasOpen.current = elevatorPickerOpen
    if (!overlayActive) {
      if (closedPicker && (touch || document.pointerLockElement === gl.domElement)) {
        suspendRef.current = false
        useViewer.getState().setWalkthroughSuspended(false)
      }
      return
    }
    suspendRef.current = true
    useViewer.getState().setWalkthroughSuspended(true)
    Object.assign(movementInputRef.current, inactiveMovementInput)
    controllerRef.current?.setMovement({ ...inactiveMovementInput, joystick: { x: 0, y: 0 } })
    crouchKeyRef.current = false
    droneAscendKeyRef.current = false
    droneDescendKeyRef.current = false
    droneSlowKeyRef.current = false
    droneVelocityRef.current.set(0, 0, 0)
    if (document.pointerLockElement === gl.domElement) {
      if (elevatorPickerOpen) hadPointerLockRef.current = false
      document.exitPointerLock()
    }
  }, [elevatorPickerOpen, overlayActive, gl, touch])

  useEffect(() => {
    if (!pendingElevatorTeleport || isDroneMode) return
    const hud = useFirstPersonHud.getState()
    const { nodes } = useScene.getState()
    const elevator = nodes[pendingElevatorTeleport.elevatorId]
    if (!isNativeElevator(elevator)) return hud.clearElevatorTeleport()
    const { entries } = resolveElevatorLevels(elevator, nodes)
    const entry = entries.find((floor) => floor.id === pendingElevatorTeleport.levelId)
    const cab = useInteractive.getState().elevators[elevator.id]
    const from = entries.find((floor) => floor.id === cab?.currentLevelId)
    const root = sceneRegistry.nodes.get(elevator.id)
    const body = controllerRef.current?.group
    // Only who stands in the cab can go anywhere with it.
    if (
      !(entry && from && root && body) ||
      elevator.disabledLevelIds?.includes(entry.id) ||
      ridingElevatorRef.current?.elevatorId !== elevator.id
    )
      return hud.clearElevatorTeleport()

    // Keep pointer lock in the initiating gesture. Destination work may span frames.
    if (!touch && !hostRef.current.overlayActive)
      gl.domElement.requestPointerLock?.()?.catch?.(() => {})
    if (!hostRef.current.overlayActive) {
      suspendRef.current = false
      useViewer.getState().setWalkthroughSuspended(false)
    }
    if (entry === from) {
      openElevatorDoor(elevator.id)
      return hud.clearElevatorTeleport()
    }

    root.updateWorldMatrix(true, false)
    // The floor is made ready where the rider will step out, looking out of the doors.
    const eye = landingEye(elevator, entry.baseY, new Vector3()).applyMatrix4(root.matrixWorld)
    const outward = new Vector3(0, 0, -1).transformDirection(root.matrixWorld)
    const yaw = Math.atan2(-outward.x, -outward.z)
    const pages = floors.prewarm(entry.id)
    const view = engine?.viewRequest
    const preparation =
      view &&
      engine?.residency.prepareWalkDestination({
        ...view,
        viewMatrix: new Matrix4().makeRotationY(yaw).setPosition(eye).invert().toArray(),
      })
    const ride = createCabRide(elevator, from, entry, transitMinMs)
    const position = eye.clone().setY(eye.y - CAMERA_EYE_OFFSET)
    rideFocus.current = body.position.clone()
    interactableTargetRef.current = null
    distantScan.current.target = null
    if (useViewer.getState().hoveredId === elevator.id) useViewer.getState().setHoveredId(null)
    hud.setHud({ interact: null, seenInteract: null })

    const arrive = (next: WalkWorld) => {
      worldRef.current = next
      setWorld(next)
      rideFocus.current = position
      floors.update(eye, true)
      refreshNearby(eye)
      colliderRefreshRef.current.openingsDirty = true
      emitter.emit('interaction:sound', 'panel-open')
    }
    let stream = worldLeaseRef.current?.stream
    const epoch = engine?.residency.epoch ?? { ...useScene.document.revision(), generation: 0 }
    let ticket: ReturnType<NonNullable<typeof stream>['acquireSupport']> | undefined
    let elapsed = 0
    let supportedAt: number | undefined
    let visualsReady = false
    let queued = false
    const cancel = () => {
      ticket?.cancel()
      destination.current = null
      if (useFirstPersonHud.getState().pendingElevatorTeleport === pendingElevatorTeleport)
        hud.clearElevatorTeleport()
    }
    const finish = (delta: number) => {
      // The new floor is in place: only the doors are left to open.
      if (ride.arrived) {
        if (ride.step(delta, true) === 'open') cancel()
        return
      }
      elapsed += delta
      if (
        useFirstPersonHud.getState().pendingElevatorTeleport !== pendingElevatorTeleport ||
        (engine && engine.residency.epoch !== epoch) ||
        useScene.getState().nodes !== nodes
      )
        return cancel()
      if (stream !== worldLeaseRef.current?.stream) {
        ticket?.cancel()
        ticket = undefined
        queued = false
        supportedAt = undefined
        stream = worldLeaseRef.current?.stream
      }
      const stable =
        !!controllerRef.current?.group &&
        worldLeaseRef.current === installedLease.current &&
        !colliderRefreshRef.current.staticDirty &&
        walkCellDependenciesReady(position)
      if (stable && stream && !ticket) {
        ticket = stream.acquireSupport(position, epoch)
      }
      // Budget jobs are one-shot. Keep one landing slice outstanding across worker waits.
      if (ticket && !ticket.isReady && !queued) {
        const pending = ticket
        if (engine) {
          queued = true
          engine.workBudget.enqueue(epoch, 0, 0, 0, pending.signal, (budget) => {
            queued = false
            pending.prepare(budget)
          })
        } else pending.prepare()
      }
      if (ticket?.signal.aborted) return cancel()
      const supported = stable && !!ticket?.isReady
      if (!supported && elapsed >= ELEVATOR_SUPPORT_TIMEOUT) return cancel()
      supportedAt = supported ? (supportedAt ?? elapsed) : undefined
      // An expired or stalled visual lease must never veto a supported landing.
      visualsReady ||= (!pages || pages.isReady) && (!preparation || preparation.isReady)
      const ready =
        supportedAt !== undefined &&
        (visualsReady || elapsed - supportedAt >= ELEVATOR_VISUAL_GRACE)
      const stage = ride.step(delta, ready)
      // At the stop, still behind closed doors, the building's floors are already seen from there.
      if (stage === 'waiting') floors.update(eye)
      if (stage !== 'arrived') return
      const next = ticket?.activate()
      if (!next) return cancel()
      arrive(next)
      ticket?.release()
    }
    destination.current = finish
    finish(0)
    invalidate()
    return () => {
      ticket?.release()
      preparation?.release()
      if (destination.current === finish) destination.current = null
      rideFocus.current = null
      const open = useInteractive.getState().elevators[elevator.id]?.phase === 'open'
      if (!(ride.arrived && open)) ride.stop()
      if (!ride.arrived) floors.dispose()
      controllerRef.current?.resetLinVel()
      controllerRef.current?.wake()
    }
  }, [
    transitMinMs,
    floors,
    engine,
    gl,
    invalidate,
    isDroneMode,
    pendingElevatorTeleport,
    refreshNearby,
    touch,
  ])

  const enterCar = useWalkEmbodiment({
    enabled: embodied && !isDroneMode,
    free: () => !(hostRef.current.paused || hostRef.current.overlayActive || destination.current),
    body: controllerRef,
    pending: spawnPose,
    look: lookRef,
    riding: ridingElevatorRef,
    stance,
    scale: size.scale,
    target: interactableTargetRef,
  })

  useEffect(() => {
    if (touch) return
    const canvas = gl.domElement
    const stopLooking = listenToPointerLook({
      canvas,
      // A still render or active host overlay must retain the exact framed pose.
      still: () => !!(hostRef.current.paused || hostRef.current.overlayActive),
      covered: () => !!hostRef.current.overlayActive,
      turn: (dx, dy) => {
        const slow = useViewer.getState().walkthroughMovement === 'drone' && droneSlowKeyRef.current
        turnFirstPersonLook(lookRef.current, dx, dy, slow ? DRONE_SLOW_MULTIPLIER : 1)
      },
      press: (event) => {
        if (!hostRef.current.pointerInteraction || isWalkthroughAudioToggle(event.target))
          return false
        toggleInteractableTargetRef.current()
        return true
      },
    })

    const handlePointerLockChange = () => {
      const isLocked = document.pointerLockElement === canvas
      if (isLocked) {
        hadPointerLockRef.current = true
        suspendRef.current = false
        useViewer.getState().setWalkthroughSuspended(false)
        return
      }

      // Deliberately released (screenshot pause) — stay in first person;
      // clicking the canvas re-locks.
      if (suspendRef.current) return

      if (
        hadPointerLockRef.current &&
        hostRef.current.suspendOnUnlock &&
        useViewer.getState().walkthroughMode
      ) {
        suspendRef.current = true
        useViewer.getState().setWalkthroughSuspended(true)
        return
      }

      if (hadPointerLockRef.current && useViewer.getState().walkthroughMode) {
        exit()
      }
    }

    handlePointerLockChange()
    const stopWatching = onWalkthroughEvents({ pointerlockchange: handlePointerLockChange })

    return () => {
      stopLooking()
      stopWatching()
      const { setWalkthroughSuspended, walkthroughMovement } = useViewer.getState()
      setWalkthroughSuspended(false)
      // The drive that takes over keeps the pointer.
      if (document.pointerLockElement === canvas && walkthroughMovement !== 'drive')
        document.exitPointerLock()
    }
  }, [exit, gl, touch])

  useEffect(() => {
    const canvas = gl.domElement

    const applyMovementKey = (event: KeyboardEvent, active: boolean) => {
      if (useViewer.getState().walkthroughInputMode === 'touch') return false
      if (active && isTypingTarget(event.target)) return false

      const movement = getMovementInputForKey(event.code, active)
      if (!movement) return false

      if (active || !isTypingTarget(event.target)) event.preventDefault()
      Object.assign(movementInputRef.current, movement)
      controllerRef.current?.setMovement(movement)
      return true
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (takeWalkthroughKey(event)) return
      if (destination.current && event.code === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        useFirstPersonHud.getState().clearElevatorTeleport()
        return
      }
      if (event.code === 'Escape' && useFirstPersonHud.getState().elevatorPicker) {
        event.preventDefault()
        event.stopPropagation()
        useFirstPersonHud.getState().closeElevatorPicker()
        if (!externalOverlayActive) {
          suspendRef.current = false
          useViewer.getState().setWalkthroughSuspended(false)
          if (useViewer.getState().walkthroughInputMode !== 'touch') {
            canvas.requestPointerLock?.()?.catch?.(() => {})
          }
        }
        return
      }
      if (hostRef.current.overlayActive) return
      if (useViewer.getState().walkthroughInputMode === 'touch') {
        if (event.code === 'Escape') exit()
        return
      }
      const handledMovement = applyMovementKey(event, true)
      if (handledMovement) return

      if (isTypingTarget(event.target)) return

      if (event.code === 'KeyM') {
        if (
          isDroneMode ||
          hostRef.current.paused ||
          event.repeat ||
          event.isComposing ||
          event.metaKey ||
          event.ctrlKey ||
          event.altKey ||
          event.shiftKey
        )
          return
        event.preventDefault()
        event.stopPropagation()
        const { muted, setMuted } = useAudioSettings.getState()
        setMuted(!muted)
        if (muted && event.isTrusted) void mix.current?.setEnabled(true)
      } else if (event.code === 'ControlLeft' || event.code === 'ControlRight') {
        // While paused (P), crouch is frozen as-is — ⌃⇧⌘4 (clipboard
        // screenshot) must not toggle it under the user.
        if (!suspendRef.current) crouchKeyRef.current = true
      } else if (event.code === 'KeyQ') {
        // Drone descend. Space (already bound to jump) and E are the matching ascend.
        event.preventDefault()
        event.stopPropagation()
        if (!suspendRef.current) droneDescendKeyRef.current = true
      } else if (event.code === 'KeyE' && isDroneMode) {
        event.preventDefault()
        event.stopPropagation()
        if (!suspendRef.current) droneAscendKeyRef.current = true
      } else if ((event.code === 'AltLeft' || event.code === 'AltRight') && isDroneMode) {
        event.preventDefault()
        event.stopPropagation()
        if (!suspendRef.current) droneSlowKeyRef.current = true
      } else if (event.code === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        if (hostRef.current.suspendOnUnlock) {
          if (document.pointerLockElement === canvas) {
            suspendRef.current = true
            useViewer.getState().setWalkthroughSuspended(true)
            document.exitPointerLock()
          } else {
            exit()
          }
          return
        }
        if (document.pointerLockElement === canvas) {
          document.exitPointerLock()
        }
        exit()
      } else if (event.code === 'KeyE' || event.code === 'KeyR') {
        event.preventDefault()
        event.stopPropagation()
        if (event.code === 'KeyE' && !event.repeat && enterCar()) return
        toggleInteractableTarget()
      } else if (event.code === 'KeyT') {
        event.preventDefault()
        event.stopPropagation()
        closeInteractableTarget()
      } else if (event.code === 'KeyP') {
        // P toggles a cursor pause (advertised in the HUD): frees the pointer
        // without leaving first person — e.g. for an OS screenshot, which
        // needs a movable cursor — and click or P resumes.
        event.preventDefault()
        event.stopPropagation()
        if (document.pointerLockElement === canvas) {
          suspendRef.current = true
          useViewer.getState().setWalkthroughSuspended(true)
          document.exitPointerLock()
        } else if (suspendRef.current) {
          const result = canvas.requestPointerLock?.() as Promise<void> | undefined
          if (result && typeof result.catch === 'function') result.catch(() => {})
        }
      }
    }

    const handleKeyUp = (event: KeyboardEvent) => {
      if (event.code === 'ControlLeft' || event.code === 'ControlRight') {
        crouchKeyRef.current = false
      }
      if (event.code === 'KeyQ') {
        droneDescendKeyRef.current = false
      }
      if (event.code === 'KeyE') {
        droneAscendKeyRef.current = false
      }
      if (event.code === 'AltLeft' || event.code === 'AltRight') {
        droneSlowKeyRef.current = false
      }
      applyMovementKey(event, false)
    }

    const handleBlur = () => {
      crouchKeyRef.current = false
      droneAscendKeyRef.current = false
      droneDescendKeyRef.current = false
      droneSlowKeyRef.current = false
      Object.assign(movementInputRef.current, inactiveMovementInput)
    }

    const stopKeys = onWalkthroughEvents({ keydown: handleKeyDown, keyup: handleKeyUp })
    window.addEventListener('blur', handleBlur)
    return () => {
      stopKeys()
      window.removeEventListener('blur', handleBlur)
    }
  }, [
    closeInteractableTarget,
    enterCar,
    exit,
    externalOverlayActive,
    gl,
    isDroneMode,
    toggleInteractableTarget,
  ])

  useEffect(() => {
    Object.assign(movementInputRef.current, inactiveMovementInput, touch ? {} : carriedMovement())
    controllerRef.current?.setMovement({ ...movementInputRef.current, joystick: { x: 0, y: 0 } })
    crouchKeyRef.current = false
    suspendRef.current = false
  }, [touch])

  useFrame(() => {
    if (!touch || isDroneMode || !controllerRef.current) return
    const input = consumeWalkthroughFrame()
    if (hostRef.current.paused || hostRef.current.overlayActive) return
    crouchKeyRef.current = input.crouch
    input.jump = resolveJump(input.jump, characterStatus.isOnGround, characterStatus.linvel.y)
    controllerRef.current.setMovement(input)
    movementInputRef.current.joystick = input.joystick
    turnFirstPersonLook(lookRef.current, input.dx, input.dy)
    if (consumeWalkthroughInteract()) toggleInteractableTargetRef.current()
    if (consumeWalkthroughClose()) closeInteractableTarget()
  }, -1)

  useFrame(() => {
    if (isDroneMode) return
    for (const id in useInteractive.getState().doorAnimations) syncDoor(id as DoorNode['id'])
    if (elevatorsRef.current.size) syncElevatorColliderMeshes()
  }, -1)

  const attendElevators = useCallback(
    (body: Group, delta: number, now: number) => {
      const nodes = useScene.getState().nodes
      const interactive = useInteractive.getState()
      const rider = ridingElevatorRef.current
      let aboard: CabRider | null = null
      let locked = false
      for (const id of nearby.current.elevator as Set<ElevatorNode['id']>) {
        if (!isFirstPersonElevatorColliderEligible(id, nodes)) continue
        const node = nodes[id]
        const root = sceneRegistry.nodes.get(id)
        let runtime = interactive.elevators[id]
        if (!isNativeElevator(node) || !(runtime && root)) continue
        const eye = root.worldToLocal(elevatorLocalEyePosition.copy(camera.position))
        const onRide = destination.current && rider?.elevatorId === id
        if (!onRide) {
          const { entries } = resolveElevatorLevels(node, nodes)
          const change = attendWalker(node, entries, runtime, eye, now)
          if (change) {
            interactive.setElevatorState(id, change)
            runtime = { ...runtime, ...change }
          }
        }
        // Whoever is being carried stays with the cab, wherever it went since the last frame.
        const carried = rider?.elevatorId === id && rider.at
        if (aboard || !(onRide || carried || isInsideElevatorCab(node, runtime, eye))) continue
        aboard =
          rider?.elevatorId === id ? rider : { elevatorId: id, at: null, pace: new Vector3() }
        locked =
          !!onRide ||
          runtime.phase === 'closing' ||
          runtime.phase === 'moving' ||
          (runtime.phase === 'opening' && runtime.doorOpen < CAB_DOORS_CLEAR)
        if (locked) {
          carryCabRider(aboard, node, root, runtime.carY, body, {
            input: movementInputRef.current,
            yaw: lookRef.current.yaw,
            rest: stance.rest,
            delta,
          })
          controllerRef.current?.resetLinVel()
        } else if (aboard.at) {
          aboard.at = null
          controllerRef.current?.wake()
        }
        // Over the shaft there is no floor to be on: it is the one in front of the doors.
        root.localToWorld(landingEye(node, runtime.carY, hudWorldEyePosition))
      }
      ridingElevatorRef.current = aboard
      setElevatorRideLocked(locked)
    },
    [camera, stance, setElevatorRideLocked],
  )

  // Snapshot before physics, then reject a step outside the world actually
  // committed to the controller. A queued React publication is not support.
  useFrame(() => {
    const group = controllerRef.current?.group
    if (group && !isDroneMode) safePosition.current.copy(group.position)
  }, -1)
  useFrame(() => {
    const api = controllerRef.current
    if (isDroneMode || !api?.group || !world || rideLockedRef.current || destination.current) return
    if (
      !withinWalkCoverage(world, api.group.position) ||
      (colliderRefreshRef.current.staticDirty && !walkCellDependenciesReady(api.group.position))
    ) {
      api.group.position.copy(safePosition.current)
      api.resetLinVel()
      invalidate()
    }
  }, 0.5)

  const flightReady = useDroneHandoff(isDroneMode)

  // Drone: the viewer's free flight (`stepDroneFlight`, also behind the viewer's
  // `DroneController`) fed from this controller's keys — WASD along the view
  // axes, Space or E rises, Q (or Ctrl) sinks, Shift boosts, Alt slows.
  useFrame((_, delta) => {
    if (!isDroneMode || !flightReady.current) return
    if (hostRef.current.paused || hostRef.current.overlayActive) return

    const movement = movementInputRef.current
    droneInput.forward = movement.forward === true
    droneInput.backward = movement.backward === true
    droneInput.leftward = movement.leftward === true
    droneInput.rightward = movement.rightward === true
    droneInput.up = movement.jump === true || droneAscendKeyRef.current
    droneInput.down = droneDescendKeyRef.current || crouchKeyRef.current
    droneInput.boost = movement.run === true
    droneInput.slow = droneSlowKeyRef.current
    stepDroneFlight(camera, lookRef.current, droneInput, droneVelocityRef.current, delta)
  }, 2.5)

  useFrame(({ clock }, delta) => {
    if (isDroneMode) return
    if (!hostRef.current.paused) destination.current?.(delta)
    if (!controllerRef.current?.group) return
    const group = controllerRef.current.group

    // Crouch follows the held key; standing back up waits for headroom.
    // Frozen while the cursor pause or an active host overlay is active, and while the ground
    // waits for an edit: the camera and its cab still go on.
    const stale = isStale()
    if (
      !(stale || suspendRef.current || hostRef.current.overlayActive || destination.current) &&
      crouchKeyRef.current !== crouched
    ) {
      if (crouchKeyRef.current) setCrouched(true)
      else if (hasHeadroom(group.position, clearanceFor(size.crouch, size.stand), colliders()))
        setCrouched(false)
    }
    eyeOffsetRef.current +=
      (stance.eye - eyeOffsetRef.current) * Math.min(1, delta * EYE_LERP_SPEED)
    cameraOffset.set(0, eyeOffsetRef.current, 0)

    // The site ground collider is effectively unbounded, but scenes without a
    // site node only have finite fallback floors — if the controller still ends
    // up below every collider it can never land, so put it back at the spawn.
    // Prefer the live spawn node over the mount-time start position so a spawn
    // moved mid-walkthrough doesn't respawn the player at stale coordinates.
    const worldBounds = stale ? null : worldRef.current?.bounds
    if (worldBounds && group.position.y < worldBounds.min.y - VOID_FALL_RESPAWN_DEPTH) {
      const respawnPosition = placedSpawn
        ? [
            placedSpawn.position[0],
            placedSpawn.position[1] - size.belowSpawn,
            placedSpawn.position[2],
          ]
        : controllerStart?.position
      if (respawnPosition) {
        group.position.set(respawnPosition[0]!, respawnPosition[1]!, respawnPosition[2]!)
        controllerRef.current.resetLinVel()
        ridingElevatorRef.current = null
        setElevatorRideLocked(false)
      }
    }

    group.rotation.y = 0
    camera.position.copy(group.position).add(cameraOffset)
    cameraEuler.set(lookRef.current.pitch, lookRef.current.yaw, 0, 'YXZ')
    camera.quaternion.setFromEuler(cameraEuler)
    attendElevators(group, delta, clock.elapsedTime * 1000)
    camera.position.copy(group.position).add(cameraOffset)
    camera.updateMatrixWorld(true)

    if (destination.current) return
    if (stale || hostRef.current.overlayActive) {
      if (interactableTargetRef.current) {
        if (useViewer.getState().hoveredId === interactableTargetRef.current.id)
          useViewer.getState().setHoveredId(null)
        interactableTargetRef.current = null
        useFirstPersonHud.getState().setHud({
          seenInteract: null,
          interact: null,
          canClose: false,
          shuttersInView: false,
        })
      }
      return
    }

    const scan = distantScan.current
    const previousObject = scan.target && sceneRegistry.nodes.get(scan.target.id)
    previousObject?.updateWorldMatrix(true, false)
    const nodes = useScene.getState().nodes
    const scanFar =
      seeDistance > DOOR_INTERACTION_DISTANCE &&
      (++scan.frames >= 4 ||
        scan.distance !== seeDistance ||
        scan.nodes !== nodes ||
        scan.eye.distanceToSquared(camera.position) > PROXIMITY_STEP_SQ ||
        Math.abs(scan.rotation.dot(camera.quaternion)) < 0.9999 ||
        (scan.target && !previousObject?.matrixWorld.equals(scan.targetMatrix)))
    const hit = resolveInteractableTarget(
      scanFar ? Math.max(DOOR_INTERACTION_DISTANCE, seeDistance) : DOOR_INTERACTION_DISTANCE,
    )
    const near = hit && (hit.distance === undefined || hit.distance <= DOOR_INTERACTION_DISTANCE)
    const nextInteractableTarget = near ? hit : scanFar ? selectedInteractableItem() : null
    if (scanFar) {
      scan.frames = 0
      scan.eye.copy(camera.position)
      scan.rotation.copy(camera.quaternion)
      scan.distance = seeDistance
      scan.nodes = nodes
      scan.target = near ? null : hit
      const object = hit && sceneRegistry.nodes.get(hit.id)
      if (object) scan.targetMatrix.copy(object.matrixWorld)
      if (scan.target?.distance != null && worldRef.current) {
        doorInteractionRaycaster.far = scan.target.distance
        rayMeshes.length = rayHits.length = 0
        if (worldRef.current.meshes) rayMeshes.push(...worldRef.current.meshes)
        else rayMeshes.push(worldRef.current.mesh)
        for (const mesh of openingMeshes)
          if (mesh.userData.openingNodeId !== scan.target.id) rayMeshes.push(mesh)
        const blocker = doorInteractionRaycaster.intersectObjects(rayMeshes, false, rayHits)[0]
        if (blocker && blocker.distance < scan.target.distance - 0.01) scan.target = null
      }
    }
    if (nextInteractableTarget || seeDistance <= DOOR_INTERACTION_DISTANCE) scan.target = null
    const previousInteractableTarget = interactableTargetRef.current
    const targetChanged = !sameInteractable(previousInteractableTarget, nextInteractableTarget)
    if (targetChanged) {
      interactableTargetRef.current = nextInteractableTarget
      useViewer.getState().setHoveredId(nextInteractableTarget?.id ?? null)
    }

    const seen = scan.target
    const hud = useFirstPersonHud.getState()
    if (
      targetChanged ||
      (seen && scanFar) ||
      ((seen || nextInteractableTarget) &&
        (previousPrompt.current.interactive !== useInteractive.getState() ||
          previousPrompt.current.nodes !== nodes)) ||
      !!nextInteractableTarget !== !!hud.interact ||
      !!seen !== !!hud.seenInteract ||
      hud.shuttersInView
    ) {
      previousPrompt.current.interactive = useInteractive.getState()
      previousPrompt.current.nodes = nodes
      const seenPrompt = seen && resolveHudInteract(seen, i18n)
      hud.setHud({
        seenInteract:
          seen && seenPrompt
            ? {
                ...seenPrompt,
                kind: nodes[seen.id]?.type ?? seen.type,
                distance: seen.distance!,
              }
            : null,
        interact: resolveHudInteract(nextInteractableTarget, i18n),
        canClose:
          !!nextInteractableTarget &&
          ['mechanism', 'procedural', 'window', 'door'].includes(nextInteractableTarget.type),
        shuttersInView: false,
      })
    }
    if (!ridingElevatorRef.current) hudWorldEyePosition.setFromMatrixPosition(camera.matrixWorld)
    walkerStatus.levelId = floors.update(hudWorldEyePosition)
  }, 2.5)

  useWalkerStatus({
    drone: isDroneMode,
    crouched,
    floors,
    present: () => controllerRef.current !== null,
    frozen: () =>
      hostRef.current.paused || hostRef.current.overlayActive || (!isDroneMode && isStale()),
    carried: () => rideLockedRef.current || destination.current !== null,
  })

  const sites = useNodesOfKind('site')
  const coast = useMemo(() => coastalProximity(sites.find((site) => site.type === 'site')), [sites])
  useEffect(() => {
    if (
      typeof document === 'undefined' ||
      (!walkthroughAudio && (typeof window === 'undefined' || !window.AudioContext))
    )
      return
    const audio = walkthroughAudio ?? new WalkthroughAudio()
    mix.current = audio
    let hostGain: number | undefined
    const syncGain = () => {
      const { muted, masterVolume, sfxVolume } = useAudioSettings.getState()
      if (!walkthroughAudio) audio.masterVolume = muted ? 0 : (masterVolume * sfxVolume) / 10_000
      else if (muted) {
        hostGain ??= audio.masterVolume
        audio.masterVolume = 0
      } else if (hostGain !== undefined) {
        audio.masterVolume = hostGain
        hostGain = undefined
      }
    }
    syncGain()
    const unsubscribe = useAudioSettings.subscribe(syncGain)
    const activate = (event: Event) => {
      if (
        !event.isTrusted ||
        isTypingTarget(event.target) ||
        hostRef.current.paused ||
        hostRef.current.overlayActive ||
        useViewer.getState().walkthroughMovement === 'drone'
      )
        return
      // Capture runs before the HUD flips the store and stops propagation. A click
      // also covers keyboard activation of the button, without relocking the canvas.
      if (isWalkthroughAudioToggle(event.target)) {
        if (event.type === 'click' && useAudioSettings.getState().muted) void audio.setEnabled(true)
        return
      }
      if (walkthroughAudio || audio.enabled || !audio.masterVolume) return
      if (event.type === 'keydown') {
        const key = event as KeyboardEvent
        if (
          key.repeat ||
          key.metaKey ||
          key.ctrlKey ||
          key.altKey ||
          key.code === 'Escape' ||
          key.code === 'KeyM'
        )
          return
      }
      void audio.setEnabled(true)
    }
    const stopGestures = onWalkthroughEvents({ click: activate, keydown: activate })
    document.addEventListener('touchend', activate, true)
    return () => {
      mix.current = undefined
      unsubscribe()
      stopGestures()
      document.removeEventListener('touchend', activate, true)
      if (walkthroughAudio) {
        void audio.setEnabled(false)
        if (hostGain !== undefined) audio.masterVolume = hostGain
      } else audio.dispose()
    }
  }, [walkthroughAudio])

  const ear = useMemo(() => {
    const position = new Vector3()
    const forward = new Vector3()
    const frame: WalkthroughAudioFrame = {
      mode: 'orbit',
      position,
      forward,
      enclosed: false,
    }
    return { position, forward, frame }
  }, [])

  useFrame(() => {
    const audio = mix.current
    if (!audio?.enabled) return
    const { position, forward, frame } = ear
    const transit = destination.current && pendingElevatorTeleport
    if (isDroneMode || paused || overlayActive || (!transit && suspendRef.current)) {
      frame.mode = isDroneMode ? 'drone' : 'orbit'
      audio.update(frame)
      return
    }
    camera.getWorldDirection(forward)
    position.setFromMatrixPosition(camera.matrixWorld)
    // Same test as isEnclosedAt without allocating a result object for every tick.
    const room = daylightRooms.rooms[daylightRooms.roomAt(position)]
    const space = room && daylightRooms.levelShown[room.levelIndex] !== false ? room : undefined
    const cab = transit?.elevatorId ?? ridingElevatorRef.current?.elevatorId
    const runtime = cab ? useInteractive.getState().elevators[cab] : undefined
    frame.mode = 'walk'
    frame.enclosed = !!space?.enclosed && position.y < space.ceilingY
    frame.coastalProximity = coast(position)
    frame.inElevator = !!cab
    frame.elevatorMoving = runtime?.phase === 'moving' || (runtime?.transitPrivacy ?? 0) > 0
    audio.update(frame)
  }, 2.6)

  useEffect(() => {
    return () => {
      if (useViewer.getState().hoveredId === interactableTargetRef.current?.id) {
        useViewer.getState().setHoveredId(null)
      }
    }
  }, [])

  const walkIndex = useMemo(
    () =>
      new WalkCollisionIndex(
        world
          ? [
              ...(world.meshes ?? [world.mesh]),
              ...openingMeshes,
              ...elevatorColliderMeshes,
              ...parkedCarColliders(),
            ]
          : elevatorColliderMeshes,
      ),
    [world, openingMeshes, elevatorColliderMeshes],
  )
  // Run after moving doors and the cab, before BVHEcctrl's priority-zero tick.
  useFrame(() => {
    const group = controllerRef.current?.group
    if (!group || isDroneMode) return
    const speed = Math.max(speeds?.walk ?? 0, speeds?.run ?? 0)
    walkIndex.select(group.position, eyeOffsetRef.current, Math.max(2, 1 + speed / 45))
  }, -1)

  if (isDroneMode || !world) {
    return null
  }

  return (
    <>
      {controllerStart && (
        <KeyboardControls map={touch ? [] : walkKeyboardMap}>
          <BVHEcctrl
            acceleration={26}
            airDragFactor={0.3}
            colliderCapsuleArgs={stance.capsule}
            colliderMeshes={walkIndex.meshes}
            collisionCheckIteration={3}
            collidersCurrent={() => !isStale()}
            collisionPushBackDamping={0.1}
            collisionPushBackThreshold={0.001}
            debug={false}
            deceleration={30}
            delay={0}
            fallGravityFactor={4}
            floatCheckType="BOTH"
            floatDampingC={36}
            floatHeight={stance.float}
            floatPullBackHeight={0.35}
            floatSensorRadius={0.15}
            floatSpringK={1200}
            gravity={9.81}
            jumpVel={size.jump}
            key="first-person-controller"
            maxRunSpeed={
              size.pace *
              (crouched ? CROUCH_RUN_SPEED : (speeds?.run ?? WALKTHROUGH_DEFAULT_SPEEDS.run))
            }
            maxSlope={1.2}
            maxWalkSpeed={
              size.pace *
              (crouched ? CROUCH_WALK_SPEED : (speeds?.walk ?? WALKTHROUGH_DEFAULT_SPEEDS.walk))
            }
            paused={
              isElevatorRideLocked || paused || overlayActive || Boolean(pendingElevatorTeleport)
            }
            position={controllerStart.position}
            ref={setControllerApi}
          />
        </KeyboardControls>
      )}
    </>
  )
}
