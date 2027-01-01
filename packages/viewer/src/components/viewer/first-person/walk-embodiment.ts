import { sceneRegistry } from '@pascal-app/core'
import { useFrame, useThree } from '@react-three/fiber'
import {
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import {
  Box3,
  type Camera,
  MathUtils,
  Mesh,
  type Object3D,
  type PerspectiveCamera,
  Raycaster,
  Vector3,
} from 'three'
import { CompilerStandIn } from '../../../engine/compiler/stand-in'
import { setSurfaceRaycastLayers } from '../../../lib/layers'
import { isTypingTarget } from '../../../lib/typing-target'
import { registerWalkthroughKeys } from '../../../lib/walkthrough-keys'
import useViewer, { type WalkthroughSpawnPose } from '../../../store/use-viewer'
import { characterStatus } from '../bvh-ecctrl'
import { isEffectivelyVisible } from './collider-nodes'
import { compiledMeshes, ownBounds } from './compiled-parts'
import { publishParkedCar } from './driven-car'
import { NEAR_CAR_DISTANCE, STANDING_EYE_HEIGHT, useDrivingHudStore } from './driving-physics'
import { createFirstPersonBodyRig } from './first-person-body'
import { cycleLength, type FloorAt } from './first-person-feet'
import { keepOutOfPictures } from './out-of-pictures'
import {
  CROUCH_REST,
  clearanceFor,
  EYE_LERP_SPEED,
  STAND_REST,
  type WalkStance,
  walkSize,
} from './walk-scale'

export * from './walk-scale'

const { clamp, damp, lerp, smoothstep } = MathUtils

/** Past this the walker did not climb a step but was put somewhere else. */
const TELEPORT = 0.8
/** How fast the feet and the eyes catch up with a step, per second. */
const CLIMB = 12
/** Seconds off the floor that are still a stair and not a fall, and the m/s up of more than a step. */
const [STAIR, HOP] = [0.15, 2.5]
/** Seconds the capsule may take to settle at its new height after a crouch. */
const SETTLE = 0.5

type GaitSample = {
  /** Middle of the walker's capsule, in the world. */
  position: { x: number; y: number; z: number }
  rest: number
  /** The walker's height, 1 for a full-size person. */
  scale?: number
  grounded: boolean
  /** The floor moves with the walker: a lift's cab. */
  carried: boolean
  dt: number
}

/**
 * The floor under the feet, the metres walked, and what the eyes add to the capsule's own movement.
 * A stair lifts the feet and the eyes together, like a ramp and not a riser at a time. In a jump the
 * floor stays below, and in a fall it goes along.
 */
export function createGait() {
  const last = { x: 0, y: 0, z: 0, rest: 0, scale: 1 }
  /** `eye` is metres up; `bob` and `sway` are the steps, up and to the right, `nod` and `roll` what
   * they turn the head by, in radians. */
  const gait = { groundY: 0, stridePhase: 0, speed: 0, eye: 0, bob: 0, sway: 0, nod: 0, roll: 0 }
  let started = false
  let [airborne, settling, pace, cycle, gaiting] = [0, 0, 0, 0, 0]
  /** The knees giving way to a landing: metres, m/s, and how fast the fall was. */
  let [dip, sinking, fall] = [0, 0, 0]

  function takeSteps(travel: number, low: boolean, scale: number, dt: number) {
    // In time with the legs of the body, which counts its steps the same way: by its own size.
    const speed = gait.speed / scale
    pace = damp(pace, speed, 8, dt)
    cycle += travel / scale / cycleLength(pace)
    gaiting = damp(gaiting, smoothstep(speed, 0.02, 0.9), 9, dt)
    if (speed < 0.02 && gaiting < 0.004) gaiting = 0
    const run = smoothstep(pace, 2.3, 4.6)
    const much = gaiting * (low ? 0.5 : 1)
    // Lowest with both feet down, highest over the leg that carries, and the head leans over it.
    const [down, over] = [Math.cos(cycle * Math.PI * 4), Math.cos(cycle * Math.PI * 2 - 0.9)]
    gait.bob = scale * (dip - much * lerp(0.01, 0.019, run) * down)
    gait.nod = dip * 0.25 - much * lerp(0.0014, 0.0026, run) * down
    gait.sway = scale * much * lerp(0.007, 0.01, run) * over
    gait.roll = -much * lerp(0.003, 0.005, run) * over
  }

  /** A spring that does not swing back up. */
  function bendKnees(landed: boolean, dt: number) {
    if (landed) sinking -= 0.1 * clamp(fall - 1.5, 0, 6)
    sinking = (sinking - 144 * dip * dt) / (1 + 12 * dt) ** 2
    dip += sinking * dt
    if (Math.abs(dip) < 1e-4 && Math.abs(sinking) < 1e-3) [dip, sinking] = [0, 0]
  }

  return {
    step({ position, rest, scale = 1, grounded, carried, dt }: GaitSample) {
      // Who grows was moved by it with their soles in place (`useWalkSize`): no step, and no crouch.
      if (started && scale !== last.scale) {
        last.y += rest - last.rest
        last.rest = rest
      }
      const feet = position.y - rest
      const rise = position.y - last.y
      const moved = Math.hypot(position.x - last.x, position.z - last.z)
      const jumped = moved > TELEPORT || Math.abs(rise) > TELEPORT
      const placed = !started || jumped
      if (placed) settling = 0
      else if (rest !== last.rest) settling = SETTLE
      started = true
      Object.assign(last, { x: position.x, y: position.y, z: position.z, rest, scale })
      const climb = dt > 0 ? rise / dt : 0
      const landed = grounded && airborne >= STAIR
      if (placed) [dip, sinking] = [0, 0]
      bendKnees(landed && !placed && !carried, dt)
      fall = grounded ? 0 : Math.max(fall, -climb)
      airborne = grounded ? 0 : airborne + dt
      const stepping = grounded || (airborne < STAIR && climb < HOP && climb > -2 * HOP)
      const caught = 1 - Math.exp(-CLIMB * dt)

      // The capsule changes height around its middle: the floor is where it was until that is over.
      const shifting = settling > 0
      if (shifting) {
        settling -= dt
        if (grounded && Math.abs(feet - gait.groundY) < 0.01) settling = 0
      }
      if (placed || carried || (landed && !shifting)) gait.groundY = feet
      else if (settling <= 0)
        gait.groundY = stepping ? lerp(gait.groundY, feet, caught) : Math.min(gait.groundY, feet)

      if (placed || carried) gait.eye = 0
      else {
        if (stepping || shifting) gait.eye -= rise
        gait.eye = clamp(gait.eye * (1 - caught), -0.6, 0.6)
        if (Math.abs(gait.eye) < 1e-5) gait.eye = 0
      }

      const travel = placed || !grounded ? 0 : moved
      gait.speed = dt > 0 ? travel / dt : 0
      gait.stridePhase += travel
      takeSteps(travel, rest / scale < (STAND_REST + CROUCH_REST) / 2, scale, dt)
      return gait
    },
  }
}

/** Metres to the near plane, level and looking down at one's own knees and shoes. */
const [NEAR_AHEAD, NEAR_DOWN] = [0.1, 0.05]
export const walkNear = (pitch: number) => lerp(NEAR_AHEAD, NEAR_DOWN, smoothstep(-pitch, 0.5, 1))

/** 0 for who asked their system for less motion: then the eyes only travel. */
export const headMotion = () => {
  calmer ??= globalThis.window?.matchMedia?.('(prefers-reduced-motion: reduce)')
  return calmer?.matches ? 0 : 1
}
let calmer: MediaQueryList | undefined

/** Moves a camera that rides the capsule by what `createGait` found, and clears its near plane. */
export function carryEyes(
  camera: Camera,
  { eye, bob, sway, nod, roll }: ReturnType<ReturnType<typeof createGait>['step']>,
  { yaw, pitch }: { yaw: number; pitch: number },
  scale = 1,
) {
  const much = headMotion()
  camera.position.y += eye + bob * much
  camera.position.x += Math.cos(yaw) * sway * much
  camera.position.z -= Math.sin(yaw) * sway * much
  // Far up or down, a roll would swirl the view and a nod tip it over: the aim stays the looker's.
  const level = much * (1 - smoothstep(Math.abs(pitch), 0.6, 1.3))
  if (level && (nod || roll)) camera.rotateX(nod * level).rotateZ(roll * level)
  // One's own knees and shoes are nearer to who is small.
  setNear(camera, walkNear(pitch) * Math.min(1, scale))
  camera.updateMatrixWorld(true)
}

function setNear(camera: Camera, near: number) {
  const lens = camera as PerspectiveCamera
  if (!lens.isPerspectiveCamera || Math.abs(lens.near - near) <= 1e-3) return
  if (!lenses.has(lens)) lenses.set(lens, lens.near)
  lens.near = near
  lens.updateProjectionMatrix()
}
/** The near plane each camera had before it was a walker's. */
const lenses = new WeakMap<Camera, number>()

/** Hands a camera back after the walk, with the near plane it came with. */
export function releaseEyes(camera: Camera) {
  const near = lenses.get(camera)
  if (near !== undefined) setNear(camera, near)
  lenses.delete(camera)
}

/** Corners of a triangle that can be stood on, in the world. */
type Tread = readonly [Vector3, Vector3, Vector3]

/** The treads of a stair or the top of a slab, within `reach` metres of a point. */
function treadsOf(object: Object3D, at: Vector3, reach: number): Tread[] {
  const treads: Tread[] = []
  const [side, normal, bounds] = [new Vector3(), new Vector3(), new Box3()]
  const add = ({ geometry: { index, attributes }, matrixWorld }: Mesh) => {
    const { position } = attributes
    if (!position) return
    const corner = (i: number) =>
      new Vector3()
        .fromBufferAttribute(position, index ? index.getX(i) : i)
        .applyMatrix4(matrixWorld)
    for (let i = 0; i + 2 < (index ?? position).count; i += 3) {
      const tread = [corner(i), corner(i + 1), corner(i + 2)] as const
      normal.subVectors(tread[1], tread[0]).cross(side.subVectors(tread[2], tread[0]))
      if (normal.y < 1e-7 || normal.y < 0.8 * normal.length()) continue
      if (bounds.setFromPoints([...tread]).distanceToPoint(at) < reach) treads.push(tread)
    }
  }
  const visit = (child: Object3D) => {
    if (!child.visible || child.name === 'stair-railing') return
    if (child instanceof Mesh) add(child)
    for (const next of child.children) visit(next)
  }
  if (object instanceof CompilerStandIn) for (const mesh of compiledMeshes(object)) add(mesh)
  else visit(object)
  return treads
}

/** Above this from the walker's floor, a surface is a rail or a landing and not the next step. */
const REACH = 0.45
/** Metres and seconds a list of treads is good for: a run does not outpace it. */
const [NEARBY, STALE] = [2.5, 0.25]

/**
 * What is under each foot on a stair, where the walker's own floor is not enough: the treads, and the
 * slabs they lead to. Away from stairs there is nothing to look up.
 */
export function createFooting() {
  const [box, at] = [new Box3(), new Vector3()]
  let treads: Tread[] = []
  let [wait, floor] = [0, 0]

  const near = (type: 'stair' | 'slab') =>
    Array.from(sceneRegistry.byType[type] ?? []).flatMap((id) => {
      const object = sceneRegistry.nodes.get(id)
      return object && ownBounds(object, box).distanceToPoint(at) < NEARBY ? [object] : []
    })

  const floorAt: FloorAt = (x, z) => {
    let top: number | null = null
    for (const [a, b, c] of treads) {
      const area = (b.z - c.z) * (a.x - c.x) + (c.x - b.x) * (a.z - c.z)
      const u = ((b.z - c.z) * (x - c.x) + (c.x - b.x) * (z - c.z)) / area
      const v = ((c.z - a.z) * (x - c.x) + (a.x - c.x) * (z - c.z)) / area
      if (u < -1e-6 || v < -1e-6 || u + v > 1 + 1e-6) continue
      const y = u * a.y + v * b.y + (1 - u - v) * c.y
      if (Math.abs(y - floor) < REACH && (top === null || y > top)) top = y
    }
    return top
  }

  /** Once a frame; undefined away from stairs. */
  return (position: Vector3, groundY: number, dt: number) => {
    floor = groundY
    wait -= dt
    if (wait <= 0) {
      wait = STALE
      at.copy(position).setY(groundY)
      const stairs = near('stair')
      const around = stairs.length ? [...stairs, ...near('slab')] : stairs
      treads = around.flatMap((object) => treadsOf(object, at, NEARBY))
    }
    return treads.length ? floorAt : undefined
  }
}

/** On the same floor as the car, and near enough to reach for its door. */
export const isNearCar = (
  car: { position: readonly [number, number, number] },
  { x, z }: { x: number; z: number },
  groundY: number,
) =>
  Math.hypot(car.position[0] - x, car.position[2] - z) < NEAR_CAR_DISTANCE &&
  Math.abs(car.position[1] - groundY) < 1.5

/**
 * The pose that the driver left for this walk. It is the walk's alone: the store forgets it, and
 * `useWalkEmbodiment` drops it once the walker stands there.
 */
export function useSpawnPose() {
  const [pose] = useState(() => useViewer.getState().walkthroughSpawnPose)
  const pending = useRef<WalkthroughSpawnPose | null>(pose)
  useEffect(() => {
    if (pose) useViewer.getState().setWalkthroughSpawnPose(null)
  }, [pose])
  return pending
}

const [feeler, overhead] = [new Raycaster(), new Raycaster()]
setSurfaceRaycastLayers(overhead.layers)
const [UP, shell] = [new Vector3(0, 1, 0), new Box3()]
const SIDES = [0, 0.25, 0.5, 0.75].map((turn) => {
  const angle = turn * Math.PI
  return new Vector3(Math.cos(angle), 0, Math.sin(angle))
})

/** Nothing the walker collides with within `clearance` metres over the middle of the capsule. */
export function hasHeadroom(at: Vector3, clearance: number, meshes: Mesh[]) {
  feeler.set(at, UP)
  feeler.far = clearance
  return feeler.intersectObjects(meshes, false).length === 0
}

/** Between two walls that a capsule of this radius does not pass. */
function isTight(at: Vector3, radius: number, meshes: Mesh[]) {
  feeler.far = 2 * radius
  const reach = (side: Vector3) => {
    feeler.ray.direction.copy(side)
    return feeler.intersectObjects(meshes, false)[0]?.distance ?? Number.POSITIVE_INFINITY
  }
  feeler.ray.origin.copy(at)
  return SIDES.some((side) => reach(side) + reach(back.copy(side).negate()) < 2 * radius)
}
const back = new Vector3()

/** A model built for a ceiling (a vault, coffers), drawn in its level beside the ceiling it is of. */
const isCeilingModel = ({ name }: Object3D) => name === 'ceiling-script'

/** The ceilings of the live scene. They hold no walker back, and are in no collider. */
export const liveCeilings = () => [
  ...Array.from(sceneRegistry.byType.ceiling ?? []).flatMap((id) => {
    const object = sceneRegistry.nodes.get(id)
    return object ? [object] : []
  }),
  ...Array.from(sceneRegistry.byType.level ?? []).flatMap(
    (id) => sceneRegistry.mounted.get(id)?.children.filter(isCeilingModel) ?? [],
  ),
]

/** Under a shell that is seen but not collided with: a head would go through it. */
function isUnderShell(at: Vector3, clearance: number, shells: Object3D[]) {
  overhead.set(at, UP)
  overhead.far = clearance
  return shells.some((object) => {
    if (!isEffectivelyVisible(object)) return false
    if (object instanceof CompilerStandIn && !overhead.ray.intersectsBox(ownBounds(object, shell)))
      return false
    // The children of a ceiling are the lamps that hang from it.
    return overhead.intersectObject(object, isCeilingModel(object)).length > 0
  })
}

type SizeOptions = {
  body: RefObject<{ group: Object3D | null; wake: () => void } | null>
  /** From the middle of the capsule up to the eyes, on its way to where the stance has them. */
  eyeOffset: RefObject<number>
  crouched: boolean
  /** Neither a lift nor a host holds the walker. */
  free: () => boolean
  /** What the walker collides with, and what is only seen overhead. */
  colliders: () => Mesh[]
  shells: () => Object3D[]
}

/**
 * The walker's size: `walkthroughScale`, once there is room for it. Shrinking always is possible, and
 * growing waits under a ceiling. The soles stay where they are and the eyes take a moment to follow.
 * H goes through the presets.
 */
export function useWalkSize(options: SizeOptions) {
  // A spawn is where a person fits: who is taller grows from there.
  const [scale, setScale] = useState(() => Math.min(1, useViewer.getState().walkthroughScale))
  const size = useMemo(() => walkSize(scale), [scale])
  const stance = options.crouched ? size.crouch : size.stand
  const latest = useRef(options)
  latest.current = options
  const had = useRef({ size, stance })

  useLayoutEffect(() => {
    const before = had.current
    had.current = { size, stance }
    const { body, eyeOffset } = latest.current
    if (before.size === size || !body.current?.group) return
    const rise = stance.rest - before.stance.rest
    body.current.group.position.y += rise
    eyeOffset.current -= rise
    body.current.wake()
  }, [size, stance])

  useFrame(() => {
    const { body, crouched, free, colliders, shells } = latest.current
    const viewer = useViewer.getState()
    const wanted = viewer.walkthroughScale
    const group = body.current?.group
    let waiting = !!group && wanted !== scale
    if (group && waiting && free()) {
      const next = walkSize(wanted)[crouched ? 'crouch' : 'stand']
      const clearance = clearanceFor(stance, next)
      const fits = () => {
        const meshes = colliders()
        return (
          hasHeadroom(group.position, clearance, meshes) &&
          !isTight(group.position, next.capsule[0], meshes) &&
          !isUnderShell(group.position, clearance, shells())
        )
      }
      if (wanted < scale || fits()) {
        waiting = false
        setScale(wanted)
      }
    }
    if (viewer.walkthroughScaleWaiting !== waiting) viewer.setWalkthroughScaleWaiting(waiting)
  }, 2.4)

  useEffect(() => {
    const stop = registerWalkthroughKeys((event) => {
      if (event.code !== 'KeyH' || event.repeat || event.isComposing) return false
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return false
      const viewer = useViewer.getState()
      if (viewer.walkthroughMovement !== 'walk' || viewer.walkthroughInputMode === 'touch')
        return false
      if (isTypingTarget(event.target) || !latest.current.free()) return false
      viewer.cycleWalkthroughScale()
      return true
    })
    return () => {
      stop()
      useViewer.getState().setWalkthroughScaleWaiting(false)
    }
  }, [])

  return { size, stance }
}

type Options = {
  /** On foot, and not framed by a host that takes pictures. */
  enabled: boolean
  /** The walker is there, and may reach for the car. */
  free: () => boolean
  body: RefObject<{ group: Object3D | null } | null>
  pending: RefObject<WalkthroughSpawnPose | null>
  look: RefObject<{ yaw: number; pitch: number }>
  riding: RefObject<unknown>
  stance: WalkStance
  scale: number
  /** What E would operate already. */
  target: RefObject<{ id: string } | null>
}

/** The walker's own body, and the parked car that can be got into. */
export function useWalkEmbodiment(options: Options) {
  const { enabled } = options
  const scene = useThree((state) => state.scene)
  const lens = useThree((state) => state.camera)
  const latest = useRef(options)
  latest.current = options
  const rig = useRef<ReturnType<typeof createFirstPersonBodyRig> | null>(null)
  const gait = useRef(createGait())
  const footing = useRef(createFooting())
  const head = useRef(new Vector3())
  /** The size the body is drawn at: it goes with the eyes, which take a moment. */
  const drawn = useRef(options.pending.current ? 1 : options.scale)
  const looked = useRef({ revision: -1, wait: 0 })

  useEffect(() => {
    if (!enabled) return
    const created = createFirstPersonBodyRig()
    created.setVisible(false)
    scene.add(created.root)
    const releasePictures = keepOutOfPictures([created.root])
    rig.current = created
    gait.current = createGait()
    looked.current = { revision: -1, wait: 0 }
    return () => {
      rig.current = null
      releasePictures()
      created.dispose()
      const hud = useDrivingHudStore.getState()
      hud.setSnapshot({ nearCar: false })
      // Or the next drive would get in there from wherever the orbit is, and not start at the gates.
      if (!useViewer.getState().walkthroughMode) hud.setParkedCar(null)
    }
  }, [enabled, scene])
  useEffect(() => (enabled ? () => releaseEyes(lens) : undefined), [enabled, lens])

  // After the walk has placed the camera.
  useFrame(({ camera }, delta) => {
    const { free, body, pending, look, riding, stance, scale, target } = latest.current
    const group = body.current?.group
    if (group) pending.current = null
    if (!rig.current) return
    const dt = Math.min(delta, 0.1)
    // Out of the car, he stands there until the floor under him can be walked on.
    const standing = !group && pending.current
    rig.current.setVisible(!!group || !!standing)
    if (!group && !standing) return
    const eyes = standing || look.current
    if (group) drawn.current += (scale - drawn.current) * Math.min(1, delta * EYE_LERP_SPEED)
    if (Math.abs(scale - drawn.current) < 1e-4) drawn.current = scale
    const taken = group
      ? gait.current.step({
          position: group.position,
          rest: stance.rest,
          scale,
          grounded: characterStatus.isOnGround,
          carried: !!riding.current,
          dt,
        })
      : null
    // The body stands under the head and takes no part in its sway.
    const eyePos = head.current.copy(camera.position)
    if (taken) {
      carryEyes(camera, taken, eyes, scale)
      eyePos.y = camera.position.y
    }
    const { groundY, stridePhase, speed } = taken ?? {
      groundY: camera.position.y - STANDING_EYE_HEIGHT,
      stridePhase: 0,
      speed: 0,
    }
    rig.current.update({
      eyePos,
      groundY,
      floorAt: footing.current(eyePos, groundY, dt),
      cameraYaw: eyes.yaw,
      cameraPitch: eyes.pitch,
      speed,
      stridePhase,
      scale: drawn.current,
      dt,
      mode: 'walk',
    })

    const hud = useDrivingHudStore.getState()
    if (useViewer.getState().walkthroughMovement !== 'walk') return
    looked.current.wait -= dt
    // The car may load after the walk has begun.
    if (
      !hud.parkedCar &&
      looked.current.wait <= 0 &&
      looked.current.revision !== sceneRegistry.revision
    ) {
      looked.current = { revision: sceneRegistry.revision, wait: 1 }
      publishParkedCar()
    }
    const car = useDrivingHudStore.getState().parkedCar
    // A door in the reticle keeps E for itself.
    const claimed = target.current && target.current.id !== car?.nodeId
    const near = !!car && !claimed && free() && isNearCar(car, camera.position, groundY)
    hud.setSnapshot({ nearCar: near })
  }, 2.55)

  /** E: gets into the car if it is offered and the walker is free to act. */
  return useCallback(() => {
    if (!latest.current.free() || !useDrivingHudStore.getState().nearCar) return false
    useViewer.getState().enterWalkthrough('drive')
    return true
  }, [])
}
