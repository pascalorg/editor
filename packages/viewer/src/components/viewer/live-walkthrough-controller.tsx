'use client'
import {
  type CameraPose,
  type ElevatorNode,
  emitter,
  isNativeElevator,
  openElevatorDoor,
  resolveElevatorLevels,
  sceneRegistry,
  useInteractive,
  useNodesOfKind,
  usePascalI18n,
  useScene,
} from '@pascal-app/core'
import { KeyboardControls } from '@react-three/drei'
import { useFrame, useThree } from '@react-three/fiber'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  Euler,
  type Group,
  type Intersection,
  Matrix4,
  type Mesh,
  type PerspectiveCamera,
  Quaternion,
  Vector3,
} from 'three'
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
import { isLiveFrameHeld } from '../../lib/live-frame-hold'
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
import { useFirstPersonHud } from '../../store/use-first-person-hud'
import useViewer from '../../store/use-viewer'
import BVHEcctrl, { type BVHEcctrlApi, characterStatus, type MovementInput } from './bvh-ecctrl'
import { useDroneHandoff } from './drone-controller'
import {
  deriveFirstPersonSpawn,
  FIRST_PERSON_SPAWN_EYE_HEIGHT,
  type FirstPersonSpawn,
  type WalkWorld,
  withinWalkCoverage,
} from './first-person/build-collider-world'
import { walkCellDependenciesReady } from './first-person/collider-invalidation'
import { WalkCollisionIndex } from './first-person/collision-index'
import { arrivalOf } from './first-person/driveable-car'
import { isFirstPersonElevatorColliderEligible } from './first-person/elevator-colliders'
import { type CabRider, carryCabRider, createCabRide } from './first-person/elevator-transit'
import {
  attendWalker,
  CAB_DOORS_CLEAR,
  isInsideElevatorCab,
  landingEye,
} from './first-person/elevator-walkable'
import {
  DOOR_INTERACTION_DISTANCE,
  type FirstPersonInteractableTarget,
  resolveHudInteract,
  sameInteractable,
  selectedInteractableItem,
} from './first-person/interact-targets'
import { createNearbyMechanisms } from './first-person/nearby-mechanisms'
import { closeTarget, toggleTarget } from './first-person/operate-target'
import { listenToPointerLook } from './first-person/pointer-look'
import { doorInteractionRaycaster, useInteractResolver } from './first-person/use-interact-resolver'
import { useMechanismColliders } from './first-person/use-mechanism-colliders'
import { useStreamedColliderWorld } from './first-person/use-streamed-collider-world'
import { useWalkerStatus } from './first-person/use-walker-status'
import { parkedCarColliders } from './first-person/walk-ahead'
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

const ELEVATOR_SUPPORT_TIMEOUT = 20
const ELEVATOR_VISUAL_GRACE = 2.5
const VOID_FALL_RESPAWN_DEPTH = 12
const PROXIMITY_STEP_SQ = 0.15 ** 2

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
const elevatorLocalEyePosition = new Vector3()
const spawnWorldPosition = new Vector3()
const spawnWorldEuler = new Euler(0, 0, 0, 'YXZ')
const hudWorldEyePosition = new Vector3()
const rayHits: Intersection[] = []
const rayMeshes: Mesh[] = []

export { playTargetSound } from './first-person/interact-targets'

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

const noExternalFov = () => false

/** Live scene walking, collision and interaction. Mount inside Viewer; useViewer owns activation. */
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
      spawns.filter((spawn) => !arrivalOf(spawn)).sort((a, b) => a.id.localeCompare(b.id))[0] ??
      null,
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
  const destination = useRef<((delta: number) => void) | null>(null)
  const safePosition = useRef(new Vector3())
  const [nearby] = useState(createNearbyMechanisms)
  const focus = useRef(new Vector3())
  const colliders = () => {
    rayMeshes.length = 0
    const standing = ground.world()
    if (standing) rayMeshes.push(...(standing.meshes ?? [standing.mesh]))
    for (const mesh of openingMeshes) if (mesh.visible) rayMeshes.push(mesh)
    for (const mesh of mechanisms.elevators.meshes()) if (mesh.visible) rayMeshes.push(mesh)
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
      !rideLockedRef.current &&
      !isLiveFrameHeld(),
    colliders,
    shells: liveCeilings,
  })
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
  const hasWalked = useRef(false)
  hasWalked.current ||= !!controllerStart
  const applyWalkLens =
    !engine || !placedSpawnNode || isDroneMode || hasWalked.current || !!spawnPose.current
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

  const resolveInteractableTarget = useInteractResolver(camera, nearby)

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

  const sessionInputs = useRef({ camera, placedSpawn })
  sessionInputs.current = { camera, placedSpawn }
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
  const {
    colliders: mechanisms,
    openingMeshes,
    elevatorMeshes,
  } = useMechanismColliders({
    active: !isDroneMode,
    engine,
    nearby,
    body: controllerRef,
    focus: collisionFocus,
  })
  const { world, ground } = useStreamedColliderWorld({
    active: !isDroneMode,
    engine,
    body: controllerRef,
    focus: collisionFocus,
    isUnplaced: () => !(controllerRef.current?.group || spawnPose.current || placedSpawn),
    mechanisms,
    onTimeout: exit,
  })

  const toggleInteractableTarget = useCallback(() => {
    if (isDroneMode || destination.current || ground.isStale()) return
    const target = interactableTargetRef.current ?? resolveInteractableTarget()
    if (target) toggleTarget(target)
  }, [ground, isDroneMode, resolveInteractableTarget])
  const closeInteractableTarget = useCallback(() => {
    if (isDroneMode || ground.isStale()) return
    const target = interactableTargetRef.current ?? resolveInteractableTarget()
    if (target) closeTarget(target)
  }, [ground, isDroneMode, resolveInteractableTarget])

  // A walk session started before a drone detour would otherwise resume at its
  // original spawn; drop it so the next walk re-derives one.
  useEffect(() => {
    if (isDroneMode) setControllerStart(null)
  }, [isDroneMode])

  /** Prompts belong to who walks: drops whatever the walk's last frame left behind. */
  const dropPrompts = useCallback(() => {
    if (useViewer.getState().hoveredId === interactableTargetRef.current?.id) {
      useViewer.getState().setHoveredId(null)
    }
    interactableTargetRef.current = null
    useFirstPersonHud.getState().reset()
  }, [])

  // Drone picks up wherever the camera currently is — orbit pose or walk eye.
  useEffect(() => {
    if (!isDroneMode) return
    seedDroneLook(lookRef.current, camera.quaternion)
    droneVelocityRef.current.set(0, 0, 0)

    dropPrompts()
  }, [camera, dropPrompts, isDroneMode])

  // The ground was taken away from under the walker. Where there is some again they start anew.
  useEffect(() => {
    if (world || !controllerStart) return
    setControllerStart(null)
    ridingElevatorRef.current = null
    setElevatorRideLocked(false)
    dropPrompts()
  }, [controllerStart, dropPrompts, setElevatorRideLocked, world])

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
        const standing = ground.world()
        if (
          engine &&
          !(
            standing &&
            withinWalkCoverage(standing, proposed) &&
            walkCellDependenciesReady(proposed)
          )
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
  }, [camera, engine, ground, isDroneMode])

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
      ground.install(next)
      rideFocus.current = position
      floors.update(eye, true)
      mechanisms.moveTo(eye)
      emitter.emit('interaction:sound', 'panel-open')
    }
    let stream = ground.stream()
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
      if (stream !== ground.stream()) {
        ticket?.cancel()
        ticket = undefined
        queued = false
        supportedAt = undefined
        stream = ground.stream()
      }
      const stable =
        !!controllerRef.current?.group &&
        ground.isInstalled() &&
        !ground.isDirty() &&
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
    ground,
    mechanisms,
    touch,
  ])

  const enterCar = useWalkEmbodiment({
    enabled: embodied && !isDroneMode,
    free: () =>
      !(hostRef.current.paused || hostRef.current.overlayActive || destination.current) &&
      !isLiveFrameHeld(),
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

  const attendElevators = useCallback(
    (body: Group, delta: number, now: number) => {
      const nodes = useScene.getState().nodes
      const interactive = useInteractive.getState()
      const rider = ridingElevatorRef.current
      let aboard: CabRider | null = null
      let locked = false
      for (const id of nearby.ids.elevator as Set<ElevatorNode['id']>) {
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
    [camera, nearby, stance, setElevatorRideLocked],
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
      (ground.isDirty() &&
        !ground.isClear(api.group.position, stance.capsule[0]) &&
        !walkCellDependenciesReady(api.group.position))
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
    const stale = ground.isStale()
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
    const worldBounds = stale ? null : ground.world()?.bounds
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
      const standing = ground.world()
      if (scan.target?.distance != null && standing) {
        doorInteractionRaycaster.far = scan.target.distance
        rayMeshes.length = rayHits.length = 0
        rayMeshes.push(...(standing.meshes ?? [standing.mesh]))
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
      hostRef.current.paused ||
      hostRef.current.overlayActive ||
      (!isDroneMode && !ground.canStep(stance.capsule[0])),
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

  // Made from the ground that is there, not from the last render: a step can come before the next.
  const indexed = useRef<{ of: unknown[]; index: WalkCollisionIndex } | null>(null)
  const walkIndex = () => {
    const standing = ground.world()
    const of = [standing, openingMeshes, elevatorMeshes]
    if (!indexed.current || of.some((part, i) => part !== indexed.current!.of[i])) {
      const solids = standing
        ? [
            ...(standing.meshes ?? [standing.mesh]),
            ...openingMeshes,
            ...elevatorMeshes,
            ...parkedCarColliders(),
          ]
        : elevatorMeshes
      indexed.current = { of, index: new WalkCollisionIndex(solids) }
    }
    return indexed.current.index
  }
  // Run after moving doors and the cab, before BVHEcctrl's priority-zero tick.
  useFrame(() => {
    const group = controllerRef.current?.group
    if (!group || isDroneMode) return
    const speed = Math.max(speeds?.walk ?? 0, speeds?.run ?? 0)
    walkIndex().select(group.position, eyeOffsetRef.current, Math.max(2, 1 + speed / 45))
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
            colliderMeshes={() => walkIndex().meshes}
            supportMeshes={() => walkIndex().source}
            collisionCheckIteration={3}
            collidersCurrent={ground.canStep}
            constrainStep={ground.constrain}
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
