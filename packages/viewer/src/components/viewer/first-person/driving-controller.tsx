'use client'

import { type AnyNodeId, sceneRegistry, useScene } from '@pascal-app/core'
import { useFrame, useThree } from '@react-three/fiber'
import { useEffect, useRef } from 'react'
import * as THREE from 'three'
import type { ViewerEngine } from '../../../engine/viewer-engine'
import { deferNewPrograms } from '../../../lib/deferred-programs'
import { holdViewerFrames } from '../../../lib/frame-demand'
import { toggleWalkthroughFullscreen } from '../../../lib/fullscreen'
import { requestShadowUpdate } from '../../../lib/shadow-cache'
import { applyShadowOnly, clearShadowOnly } from '../../../lib/shadow-only'
import { isTypingTarget } from '../../../lib/typing-target'
import { worldBounds } from '../../../lib/world-bounds'
import useViewer from '../../../store/use-viewer'
import { useDroneHandoff } from '../drone-controller'
import { WALKTHROUGH_FOV } from '../glb-walkthrough-controller'
import { applyWalkthroughCameraClipping } from '../viewer-camera'
import { useViewerEngine } from '../viewer-island'
import { doorOpenAt } from './car-door'
import { type CarInterior, isWithin, openInterior } from './car-interior'
import { createProbe } from './drive-probe'
import { claimCar, holdDriver, hud, objectOf, parkCar, settleClaim } from './driven-car'
import { createDriverPointer } from './driver-pointer'
import { createDriversHead } from './drivers-head'
import { createCockpit, createEvAudio } from './driving-cockpit'
import { createDrivingEffects } from './driving-effects'
import * as Drive from './driving-physics'
import { createExitPrewarm } from './exit-prewarm'
import { exitSide } from './exit-side'
import { createFirstPersonBodyRig } from './first-person-body'
import {
  createPedalSignals,
  createStandInPedals,
  type DrivingPedals,
  type FirstPersonCabin,
  openPedals,
  ROADSTER_FLOOR,
  STAND_IN_FLOOR,
} from './first-person-feet'
import { keepOutOfPictures } from './out-of-pictures'
import { createSelfDriving } from './self-driving'
import { prepareWalk } from './walk-ahead'
import { carryKeys } from './walk-keys'
import { WINDSHIELD } from './windshield-rain'

const { clamp, damp, smoothstep } = THREE.MathUtils
const V = (x = 0, y = 0, z = 0) => new THREE.Vector3(x, y, z)
/** Car models have their nose at +Z, half a turn from where a camera with the same yaw looks. */
const NOSE = new THREE.Quaternion().setFromAxisAngle(V(0, 1, 0), Math.PI)
const euler = new THREE.Euler()
/** Metres from the car's axis to its side windows: past them, the eyes see the real car. */
const SHELL = 0.78
/** Metres to the near plane: at the wheel, a pillar and the roof's edge pass close by the eyes. */
const NEAR = { cockpit: 0.02, chase: 0.1 } as const

/** The door the driver turns to once out: the main entrance nearest to the car, if one is near. */
function entranceNear(car: Drive.CarPose): Drive.Vec3 | null {
  const { nodes } = useScene.getState()
  let [best, nearest]: [Drive.Vec3 | null, number] = [null, 40]
  for (const id of sceneRegistry.byType.door!) {
    const object = sceneRegistry.nodes.get(id)
    if (!object || !/entr|front/i.test(nodes[id as AnyNodeId]?.name ?? '')) continue
    const center = worldBounds(object).getCenter(V())
    const distance = center.distanceTo(V(...car.position))
    if (distance < nearest) [best, nearest] = [center.toArray(), distance]
  }
  return best
}

export type DrivingControllerProps = {
  /** The driver is out and standing: `position` is the world position of the eyes, not the feet. */
  onExitToWalk: (pose: { position: Drive.Vec3; yaw: number; pitch: number }) => void
  /** Esc, or a scene without a car. The car goes back to its stored place. */
  onExitToOrbit: () => void
  /** The host has something over the scene that needs the pointer. */
  externalOverlayActive?: boolean
  /** A lost pointer lock pauses the driver instead of ending the drive. */
  suspendOnUnlock?: boolean
}

const ACTIONS = ['exit', 'camera', 'arrival', 'lights', 'wipers'] as const
type Action = Drive.DrivingRequest
const REQUESTS = {
  KeyE: 'requestExitCar',
  KeyC: 'requestToggleCamera',
  KeyG: 'requestToggleAutoArrival',
  KeyL: 'requestToggleHeadlights',
  KeyR: 'requestToggleWipers',
} as const
const PEDALS = ['KeyW', 'ArrowUp', 'KeyS', 'ArrowDown', 'KeyA', 'ArrowLeft', 'KeyD', 'ArrowRight']
const HELD = new Set([...PEDALS, 'ShiftLeft', 'ShiftRight', 'Space'])
/** Seconds given to the scene to hand the car over before the drive starts without its body. */
const HAND_OVER = 6
/** Seconds between two looks for a cabin in a car that has shown none. */
const LOOK_EVERY = 0.4
const BLEND = 0.35
/** Seconds between two shadows of the moving car. */
const SHADOW_EVERY = { cockpit: 0.25, chase: 0.08 } as const
/** Metres about a car that hold it whatever its heading, doors open. */
const AROUND = new THREE.Vector3(6, 4, 6)
const around = new THREE.Box3()

type SessionOptions = {
  scene: THREE.Scene
  engine: ViewerEngine | null
  camera: THREE.Camera
  canvas: HTMLCanvasElement
  webgpu: boolean
  props: { readonly current: DrivingControllerProps }
}

function createDrivingSession({
  scene,
  engine,
  camera: entry,
  canvas,
  webgpu,
  props,
}: SessionOptions) {
  const car = claimCar(engine)
  const parked = hud().parkedCar
  const firstDrive = !car?.home
  const seen = { ...hud().requests }
  const keys = new Set<string>()
  const glance = { yaw: 0, pitch: 0, idle: 0 }
  const [cockpit, body, audio] = [createCockpit(), createFirstPersonBodyRig(), createEvAudio()]
  const effects = createDrivingEffects(scene)
  const [feet, standIn] = [createPedalSignals(), createStandInPedals()]
  const driver = createDriversHead()
  const probe = createProbe(
    scene,
    engine,
    [cockpit.root, body.root, effects.root],
    () => car?.node.id,
  )
  const prewarm = createExitPrewarm(engine)
  const start = parked ?? car?.pose ?? { position: [0, 0, 0] as Drive.Vec3, yaw: 0 }
  euler.setFromQuaternion(entry.quaternion, 'YXZ')
  const from = { position: entry.position.toArray(), yaw: euler.y, pitch: euler.x }

  let state = Drive.createDrivingState(start, parked ? 'entering' : 'driving')
  let itself: ReturnType<typeof createSelfDriving> | null = null
  let exit: Drive.ExitCarOptions = {}
  let interior: CarInterior | null = null
  let pedals: DrivingPedals | null = null
  let [untilLook, untilShadow, door] = [0, 0, 0]
  let walk: ReturnType<typeof prepareWalk> | null = null
  let trailYaw: number | null = null
  let blend = { t: 1, position: V(), quaternion: new THREE.Quaternion() }
  let [started, waited, leaving, landing, finished, still] = [false, 0, false, false, false, false]
  cockpit.root.add(effects.glass)
  cockpit.shell.add(standIn.root)
  standIn.root.position.set(-Drive.SEAT_LEFT, Drive.SEATED_EYE_HEIGHT, -Drive.SEAT_AHEAD)
  scene.add(cockpit.root, body.root)
  cockpit.root.visible = false
  body.setVisible(false)

  function toGates(pose: Drive.CarPose, route = Drive.buildArrivalWaypoints(pose)) {
    const { x, z, yaw } = route[0]!
    // The ground is looked for from the gates' own height: the car may be parked a storey away.
    const position: Drive.Vec3 = [x, (pose.arrival ?? pose).position[1], z]
    const { cameraView, seatAhead } = state
    state = { ...Drive.createDrivingState({ position, yaw, seatAhead }), cameraView }
    trailYaw = null
    landing = true
  }

  function act(action: Action) {
    if (action === 'lights' || action === 'wipers') return effects.toggle(action)
    if (state.phase === 'exiting' || state.phase === 'entering') return
    if (action === 'exit') leaving = true
    if (action === 'camera') {
      state.cameraView = state.cameraView === 'cockpit' ? 'chase' : 'cockpit'
      trailYaw = null
      blend.t = 0
    }
    if (action === 'exit' && state.phase === 'auto-arriving') state.phase = 'driving'
    if (action !== 'arrival' || !car || leaving) return
    if (state.phase === 'auto-arriving') {
      state.phase = 'driving'
      return
    }
    const route = Drive.buildArrivalWaypoints(car.pose, state)
    const [x, , z] = state.position
    if (Math.hypot(route[0]!.x - x, route[0]!.z - z) > 0.5) toGates(car.pose, route)
    itself = createSelfDriving(route, probe)
    Object.assign(state, { phase: 'auto-arriving', arrivalDistance: 0 })
  }

  const seatAhead = () => state.seatAhead ?? Drive.SEAT_AHEAD
  const yoke = () => interior?.yoke ?? cockpit.yoke
  /** Where the driver's eyes are in the cabin, whatever the camera does. */
  const seatEye = () => V(-Drive.SEAT_LEFT, Drive.SEATED_EYE_HEIGHT, -seatAhead())
  const cabin = (): FirstPersonCabin => ({
    eye: cockpit.root.localToWorld(seatEye()),
    turn: cockpit.root.quaternion,
    floor: interior ? ROADSTER_FLOOR : STAND_IN_FLOOR,
    pedalTravel: interior && !pedals ? 0 : 1,
  })

  function getOut() {
    const lookAt = entranceNear(state)
    const side = exitSide(state, { lookAt }, probe)
    const stand = probe.ground({ position: Drive.besideCar(state, 0, side), yaw: state.yaw })
    exit = { lookAt, side, standGroundY: stand.groundY }
    blend.t = 0
    const eye = Drive.besideCar(state, Drive.STANDING_EYE_HEIGHT, side)
    if (stand.groundY !== undefined) eye[1] = stand.groundY + Drive.STANDING_EYE_HEIGHT
    walk = prepareWalk(engine, eye)
    prewarm.prepareExitDestination(state, exit)
    Object.assign(state, { phase: 'exiting', sequence: 0, cameraView: 'cockpit', speed: 0 })
    audio.latch()
  }

  function drive(dt: number) {
    const held = (...codes: string[]) => (codes.some((code) => keys.has(code)) ? 1 : 0)
    // A car whose driver let go of it stops, unless it drives itself.
    const stopping = leaving || (pointer.paused && state.phase !== 'auto-arriving')
    const throttle = stopping ? 0 : held('KeyW', 'ArrowUp')
    const brake = stopping ? 0 : held('KeyS', 'ArrowDown')
    const steer = held('KeyA', 'ArrowLeft') - held('KeyD', 'ArrowRight')
    const handbrake = stopping || keys.has('Space')
    if (state.phase === 'auto-arriving' && (throttle || brake || steer || handbrake)) {
      state.phase = 'driving'
    }
    const before = state.speed
    const byItself = state.phase === 'auto-arriving'
    const boost = !!held('ShiftLeft', 'ShiftRight')
    const moving = Math.abs(before) > 0.01 || state.phase === 'auto-arriving'
    if (landing) {
      state.position[1] = probe.landing(state) ?? state.position[1]
      // At the gates only: on the way, the nearest floor can be the top of a wall.
      landing = false
    }
    const ground = car && (moving || throttle || brake) ? probe.ground(state) : {}
    if (state.phase === 'auto-arriving' && itself) state = itself.step(state, dt, ground)
    else {
      const input: Drive.DrivingInput = {
        throttle,
        brake,
        steer,
        handbrake: !!handbrake,
        ...ground,
      }
      input.boost = boost
      if (before > 0.01 || throttle) input.clearAhead = probe.clearance(state, 1)
      if (before < -0.01 || brake) input.clearBehind = probe.clearance(state, -1)
      state = Drive.stepDrivingPhysics(state, input, dt)
    }
    if (leaving && state.speed === 0) getOut()
    const accel = dt > 0 ? (Math.abs(state.speed) - Math.abs(before)) / dt : 0
    const input = byItself ? null : { throttle, brake, handbrake: !!handbrake, boost }
    feet.step({ state, input, accel, dt })
    return clamp(accel / 9.5, -1, 1)
  }

  /** The glance holds while the car is parked, and comes back to the road once it rolls. */
  function settleGlance(dt: number) {
    glance.idle += dt
    const rate = glance.idle < 0.7 ? 0 : Math.min(3.2, Math.abs(state.speed) * 0.6)
    glance.yaw = damp(glance.yaw, 0, rate, dt)
    glance.pitch = damp(glance.pitch, 0, rate, dt)
  }

  function place(object: THREE.Object3D | null) {
    const { position, pitch, slope, yaw, roll } = state
    cockpit.root.position.set(...position)
    cockpit.root.rotation.set(pitch + slope, yaw, roll, 'YXZ')
    cockpit.yoke.rotation.z = state.steerAngle
    cockpit.root.updateMatrixWorld(true)
    if (!object?.parent) return
    object.parent.updateWorldMatrix(true, false)
    object.parent.worldToLocal(object.position.set(...position))
    object.parent.getWorldQuaternion(object.quaternion).invert()
    object.quaternion.multiply(cockpit.root.quaternion).multiply(NOSE)
    object.updateMatrix()
    interior?.steer(state.steerAngle)
  }

  /**
   * Seats the driver in the cabin of the car's model. Seen from afar the car is a lighter model that
   * has none, and the full one replaces it once the camera is near: it may come at any time.
   */
  function board(object: THREE.Object3D, dt: number) {
    if (interior && isWithin(object, interior.yoke)) return
    untilLook -= dt
    if (!interior && untilLook > 0) return
    untilLook = LOOK_EVERY
    const found = openInterior(object, cockpit.root, webgpu)
    if (found === interior) return
    pedals?.dispose()
    interior?.dispose()
    interior = found
    cockpit.shell.visible = !found
    if (found) cockpit.root.add(found.screens)
    effects.glaze(found?.windshield ?? WINDSHIELD)
    state.seatAhead = found?.seatAhead
    const eyes = new THREE.Matrix4().setPosition(seatEye()).premultiply(cockpit.root.matrixWorld)
    pedals = found && openPedals(object, eyes)
    found?.steer(state.steerAngle)
  }

  /** The chase camera comes closer rather than look at the car through a wall. */
  function clearOfWalls(pose: Drive.CameraPose) {
    const target = V(...Drive.carPoint(state, 0, 0, 1.3))
    const back = V(...pose.position).sub(target)
    const far = back.length()
    const free = probe.cast(target, back.normalize(), far, false)
    if (free < far) pose.position = target.addScaledVector(back, Math.max(1, free - 0.3)).toArray()
    return pose
  }

  function view(dt: number, sequence: Drive.CarSequencePose | null): Drive.CameraPose {
    if (sequence) return { ...sequence, position: sequence.eyePos, roll: 0 }
    if (state.cameraView === 'cockpit') {
      const pose = Drive.computeCockpitCamera(state, glance)
      const { offset, pitch, roll } = driver.head
      // Seated: on a slope the eyes stay where the cabin has them.
      const position = cockpit.root.localToWorld(seatEye().add(offset)).toArray()
      return { ...pose, position, pitch: pose.pitch + pitch, roll: pose.roll + roll }
    }
    const pose = Drive.computeChaseCamera(state, trailYaw, dt, glance)
    trailYaw = pose.trailYaw
    return clearOfWalls(pose)
  }

  function aim(camera: THREE.Camera, pose: Drive.CameraPose, dt: number) {
    if (blend.t === 0) {
      const { position, quaternion } = camera
      blend = { t: 1e-6, position: position.clone(), quaternion: quaternion.clone() }
    }
    camera.position.set(...pose.position)
    camera.quaternion.setFromEuler(euler.set(pose.pitch, pose.yaw, pose.roll, 'YXZ'))
    if (blend.t < 1) {
      blend.t = Math.min(1, blend.t + dt / BLEND)
      const left = 1 - smoothstep(blend.t, 0, 1)
      camera.position.lerp(blend.position, left)
      camera.quaternion.slerp(blend.quaternion, left)
    }
    camera.updateMatrixWorld()
  }

  function stepSequence(dt: number) {
    const { phase } = state
    if (phase !== 'exiting' && phase !== 'entering') return null
    const [out, duration] = [
      phase === 'exiting',
      phase === 'exiting' ? Drive.EXIT_DURATION : Drive.ENTER_DURATION,
    ]
    if (!out && state.sequence === 0) audio.latch()
    state.sequence = Math.min(1, state.sequence + dt / duration)
    if (out) {
      walk?.step()
      return Drive.sampleExitCarPose(state.sequence, state, exit)
    }
    const pose = Drive.sampleEnterCarPose(state.sequence, state, from)
    if (state.sequence === 1) {
      Object.assign(state, { phase: 'driving', sequence: 0 })
      Object.assign(glance, { yaw: 0, pitch: 0 })
      blend.t = 0
    }
    return pose
  }

  function step(camera: THREE.Camera, delta: number) {
    if (!car || finished) return
    const dt = Math.min(delta, 0.1)
    const object = objectOf(car.node.id)
    if (object?.userData.itemModelSettled !== true && waited < HAND_OVER) {
      waited += dt
      return
    }
    if (object) settleClaim(object)
    if (!started) {
      started = true
      if (object) cockpit.paintLike(object)
      // The published pose of a car that was never driven is only an estimate.
      if (!parked) toGates(car.pose)
      else if (firstDrive) Object.assign(state, structuredClone(car.pose))
      place(object)
      if (object) effects.fitTo(object, cockpit.root)
    }
    const { requests } = hud()
    for (const action of ACTIONS) {
      if (requests[action] !== seen[action]) act(action)
      seen[action] = requests[action]
    }
    const [x, , z] = state.position
    const sequence = stepSequence(dt)
    const load = sequence ? 0 : drive(dt)
    prewarm.lookAhead(state, dt)
    driver.step(state, load, dt)
    settleGlance(dt)
    place(object)
    if (object) board(object, dt)
    const shown = door
    // The driver's own door stays shut when they get out on the other side: it is up against a wall.
    door = exit.side === -1 ? 0 : doorOpenAt(state)
    interior?.setDoorOpen(door)
    effects.openDoor(interior ? door : 0)

    const outside = sequence?.exitProgress ?? 0
    const eye = sequence && cockpit.root.worldToLocal(V(...sequence.eyePos))
    const inside = state.cameraView === 'cockpit' && (!eye || Math.abs(eye.x) < SHELL)
    if (object) (inside && !interior ? applyShadowOnly : clearShadowOnly)(object)
    cockpit.root.visible = inside
    if (inside) (interior ?? cockpit).draw(state, load)
    const switches = effects.update({ state, pose: cockpit.root, load, dt })
    const near = NEAR[state.cameraView]
    if (camera instanceof THREE.PerspectiveCamera && camera.near !== near) {
      camera.near = near
      camera.updateProjectionMatrix()
    }
    aim(camera, view(dt, sequence), dt)
    // Drawing the shadows costs as much as the rest of the frame: the car's follows it in steps, the
    // smaller the more of it is seen, and catches up when it stops.
    const moved = door !== shown || state.position[0] !== x || state.position[2] !== z
    untilShadow -= dt
    if (moved ? untilShadow <= 0 && (!inside || interior) : !still) {
      untilShadow = SHADOW_EVERY[state.cameraView]
      around.setFromCenterAndSize(V(...state.position), AROUND)
      requestShadowUpdate('pose', moved ? 'near' : 'authoring', around)
    }
    still = !moved

    body.setVisible(state.cameraView === 'cockpit')
    const stand = (exit.standGroundY ?? state.position[1]) - state.position[1]
    body.update({
      eyePos: camera.position,
      groundY: state.position[1] + stand * smoothstep(outside, 0.22, 0.72),
      cameraYaw: euler.y,
      cameraPitch: euler.x,
      speed: 0,
      stridePhase: 0,
      dt,
      mode: sequence?.bodyMode ?? 'driving',
      steerAngle: state.steerAngle,
      exitProgress: outside,
      yokeWorldPos: yoke().getWorldPosition(V()),
      yokeYaw: state.yaw,
      cabin: cabin(),
      ...feet.signals,
      accelLoad: load,
    })
    ;(pedals ?? standIn).press(body.pedals)
    audio.update(state.speed, Math.abs(load), state.phase !== 'exiting')
    hud().setSnapshot({
      active: true,
      phase: state.phase,
      cameraView: state.cameraView,
      speedKmh: Math.round(Math.abs(state.speed) * 3.6),
      gear: state.gear,
      steerAngle: Math.round(state.steerAngle * 100) / 100,
      autoArriving: state.phase === 'auto-arriving',
      canExit: !sequence && !leaving,
      nearCar: false,
      carName: car.name,
      ...switches,
    })
    if (state.phase !== 'exiting' || state.sequence < 1 || !sequence) return
    finished = true
    prewarm.handOver()
    parkCar(object, state)
    carryKeys(keys)
    const { eyePos: position, yaw, pitch } = sequence
    props.current.onExitToWalk({ position, yaw: Drive.wrapAngle(yaw), pitch })
  }

  const onKeyDown = (event: KeyboardEvent) => {
    if (isTypingTarget(event.target) || event.metaKey || event.ctrlKey) return
    const request = REQUESTS[event.code as keyof typeof REQUESTS]
    const own = ['Escape', 'KeyF', 'KeyP'].includes(event.code)
    if (!request && !HELD.has(event.code) && !own) return
    event.preventDefault()
    event.stopPropagation()
    audio.resume()
    if (!own && !event.repeat) pointer.take()
    if (event.code === 'Escape') props.current.onExitToOrbit()
    else if (event.code === 'KeyF') event.repeat || toggleWalkthroughFullscreen()
    else if (event.code === 'KeyP') event.repeat || pointer.toggle()
    else if (!request) pointer.paused || keys.add(event.code)
    // Counted like the HUD's buttons, so that a press during the hand-over is not lost.
    else if (!event.repeat) hud()[request]()
  }
  const listeners = new AbortController()
  const { signal } = listeners
  document.addEventListener('keydown', onKeyDown, { capture: true, signal })
  document.addEventListener('keyup', ({ code }) => keys.delete(code), { capture: true, signal })
  window.addEventListener('blur', () => keys.clear(), { signal })
  document.addEventListener('visibilitychange', () => document.hidden && audio.hush(), { signal })
  const pointer = createDriverPointer({
    canvas,
    covered: () => !!props.current.externalOverlayActive,
    staysOnUnlock: () => !!props.current.suspendOnUnlock,
    turn(dx, dy) {
      glance.yaw = clamp(glance.yaw - dx * 0.0024, -2.1, 2.1)
      glance.pitch = clamp(glance.pitch - dy * 0.002, -0.8, 0.6)
      glance.idle = 0
    },
    onPause: () => keys.clear(),
    onLeave: () => props.current.onExitToOrbit(),
  })
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
  audio.resume()
  const release = holdDriver()
  // A picture shows the car, which the view from its seat may have hidden.
  const releasePictures = keepOutOfPictures([cockpit.root, body.root, effects.root], () => {
    const object = car && objectOf(car.node.id)
    if (object) clearShadowOnly(object)
  })

  function dispose() {
    release(finished)
    releasePictures()
    walk?.release()
    prewarm.release()
    pointer.dispose()
    listeners.abort()
    const object = car && objectOf(car.node.id)
    if (object) clearShadowOnly(object)
    pedals?.dispose()
    interior?.dispose()
    for (const part of [effects, standIn, cockpit, body, audio]) part.dispose()
    hud().setSnapshot(Drive.IDLE_DRIVING_HUD)
  }
  return { car, step, dispose, yieldPointer: pointer.yield }
}

/**
 * Drives the scene's own car: from the gates, or from where it was parked when the walkthrough
 * comes back to it. Mount it in the canvas instead of the walkthrough's controller.
 */
export function DrivingController(props: DrivingControllerProps) {
  const camera = useThree((state) => state.camera)
  const scene = useThree((state) => state.scene)
  const gl = useThree((state) => state.gl)
  const canvas = gl.domElement
  const webgpu = Boolean(
    (gl as unknown as { backend?: { isWebGPUBackend?: boolean } }).backend?.isWebGPUBackend,
  )
  const engine = useViewerEngine()
  const latest = useRef(props)
  latest.current = props
  const session = useRef<ReturnType<typeof createDrivingSession> | null>(null)
  const entry = useRef(camera)
  const ready = useDroneHandoff(true)

  useEffect(() => holdViewerFrames('driving'), [])
  useEffect(() => deferNewPrograms(), [])
  useEffect(() => {
    const options = { scene, engine, canvas, webgpu, camera: entry.current, props: latest }
    const current = createDrivingSession(options)
    session.current = current
    if (!current.car) latest.current.onExitToOrbit()
    return () => {
      session.current = null
      current.dispose()
    }
  }, [scene, engine, canvas, webgpu])
  useEffect(() => {
    if (props.externalOverlayActive) session.current?.yieldPointer()
  }, [props.externalOverlayActive])

  useEffect(() => {
    if (useViewer.getState().cameraMode !== 'orthographic') return
    useViewer.getState().setCameraMode('perspective')
    return () => useViewer.getState().setCameraMode('orthographic')
  }, [])
  useEffect(() => {
    const perspective = camera as THREE.PerspectiveCamera
    if (!perspective.isPerspectiveCamera) return
    const { fov } = perspective
    perspective.fov = WALKTHROUGH_FOV
    const restoreClipping = applyWalkthroughCameraClipping(perspective)
    return () => {
      perspective.fov = fov
      restoreClipping()
    }
  }, [camera])

  // After the floor system, which writes the height of every item with a live transform.
  useFrame((frame, delta) => {
    if (ready.current) session.current?.step(frame.camera, delta)
  }, 2.5)
  return null
}
