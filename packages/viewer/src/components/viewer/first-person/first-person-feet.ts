import * as THREE from 'three'
import type { DrivingInput, DrivingState } from './driving-physics'

// What feet stand on and press: a walker's floor and treads, a driver's mat and pedals.

/** From the ankle: down to the floor, back to the heel, ahead to the ball the toes hinge on. */
export const SOLE = { ankle: 0.095, heel: 0.0786, ball: 0.135, halfWidth: 0.048 } as const

/** The seat of the car, in the world: it leans with the car, and the camera may be away from it. */
export type FirstPersonCabin = {
  eye: THREE.Vector3
  turn: THREE.Quaternion
  /** Height of the floor under the heels, from the eye */
  floor: number
  /** 0 when the pedals of the car cannot move */
  pedalTravel: number
}

/** Its hinge is above it, behind the dash; `swing` is its full travel, in radians. */
type Pedal = { face: THREE.Vector3; hinge: THREE.Vector3; swing: number }
/** Where the heel stands to reach a pedal, and how far the foot turns to it, positive to the left. */
type Stance = { heel: THREE.Vector3; yaw: number }

const V = (x = 0, y = 0, z = 0) => new THREE.Vector3(x, y, z)
const { clamp, damp, lerp, smoothstep } = THREE.MathUtils
const UP = V(0, 1, 0)

/** The top of the heel plate: 0.18 m over the road, the eye at 0.98. */
export const ROADSTER_FLOOR = -0.8
/** The bare floor of the cabin that stands in for a car without one. */
export const STAND_IN_FLOOR = -0.864
/** The faces look up to the driver by this much, and stand proud of their plate by their ribs. */
const [FACE_TILT, RIBS] = [Math.atan2(0.51, 0.86), 0.0045]

/**
 * From the driver's eye, in the cabin's frame: metres, -Z ahead. The numbers are those of the pedal
 * box modelled in the Roadster.
 */
export const PEDALS = {
  accelerator: { face: V(0.125, -0.68, -0.795), hinge: V(0.125, -0.445, -0.895), swing: 0.19 },
  brake: { face: V(0.01, -0.65, -0.775), hinge: V(0.01, -0.431, -0.865), swing: 0.13 },
  rest: { face: V(-0.07, -0.688, -0.805), hinge: V(-0.07, -0.45, -0.905), swing: 0 },
} satisfies Record<string, Pedal>

const STANCES = {
  accelerator: { heel: V(0.112, 0, -0.662), yaw: -0.09 },
  brake: { heel: V(0.052, 0, -0.662), yaw: 0.13 },
  rest: { heel: V(-0.079, 0, -0.677), yaw: -0.01 },
} satisfies Record<keyof typeof PEDALS, Stance>

type Foot = { ankle: THREE.Vector3; foot: THREE.Quaternion; toe: number }
const [euler, heel, normal] = [new THREE.Euler(), V(), V()]
const LENGTH = SOLE.heel + SOLE.ball

/**
 * Stands the heel on the floor and raises the sole until its ball is `gap` off the pedal, which has
 * swung by `angle`. The toes, past the ball, bend up along the pedal instead of going through it.
 */
function layFoot(out: Foot, pedal: Pedal, { heel, yaw }: Stance, angle: number, gap: number) {
  normal.set(0, Math.sin(FACE_TILT - angle), Math.cos(FACE_TILT - angle))
  const depth =
    Math.sin(FACE_TILT) * (pedal.face.y - pedal.hinge.y) +
    Math.cos(FACE_TILT) * (pedal.face.z - pedal.hinge.z)
  // A foot that is turned meets the pedal with the edge of its sole first.
  const edge = SOLE.halfWidth * Math.abs(Math.sin(yaw)) * normal.z
  const missing = depth + RIBS + gap + edge
  const toHeel = normal.y * (heel.y - pedal.hinge.y) + normal.z * (heel.z - pedal.hinge.z)
  const ahead = Math.cos(yaw) * normal.z
  const reach = LENGTH * Math.hypot(normal.y, ahead)
  const raised = Math.atan2(ahead, normal.y) + Math.asin(clamp((missing - toHeel) / reach, -1, 1))
  out.foot.setFromEuler(euler.set(raised, yaw, 0, 'YXZ'))
  out.toe = Math.max(0, Math.PI / 2 - FACE_TILT + angle - raised)
  out.ankle.set(0, SOLE.ankle, -SOLE.heel).applyQuaternion(out.foot).add(heel)
}

/** Seconds for the right foot to go from one pedal to the other. */
const TRANSFER = 0.2
/** Metres the foot hovers over a pedal it does not press, and rises between the two. */
const [HOVER, CLEARS] = [0.012, 0.03]

/** The driver's feet: the left one stays on its rest, the right one has two pedals to serve. */
export function createPedalFeet() {
  /** Where the right foot is, from the accelerator (0) to the brake (1). */
  let across = 0
  let braking = false
  /** Share of its travel that each pedal is pressed. */
  const press = { accelerator: 0, brake: 0 }
  const stance: Stance = { heel, yaw: 0 }
  const other: Foot = { ankle: V(), foot: new THREE.Quaternion(), toe: 0 }

  function step(throttle: number, brake: number, dt: number, settled = false) {
    braking = braking ? brake > 0.02 : brake > 0.05
    const way = braking ? 1 : -1
    across = clamp(settled ? way : across + (way * dt) / TRANSFER, 0, 1)
    // Lets go of one pedal before it leaves it, and presses the other once it is there.
    press.accelerator = clamp(throttle, 0, 1) * (1 - smoothstep(across, 0, 0.3))
    press.brake = clamp(brake, 0, 1) * smoothstep(across, 0.7, 1)
  }

  /** `travel` is 0 for a car whose pedals cannot move: the foot then stops at their face. */
  function pose([right, left]: readonly [Foot, Foot], floor: number, travel: number) {
    const drop = floor - ROADSTER_FLOOR
    const over = smoothstep(across, 0.12, 0.88)
    const lift = Math.sin(Math.PI * over)
    const lay = (out: Foot, name: keyof typeof PEDALS, pushed: number, at: Stance) => {
      heel.copy(at.heel).setY(ROADSTER_FLOOR)
      stance.yaw = at.yaw
      const gap = HOVER * (1 - smoothstep(pushed, 0, 0.06)) + CLEARS * lift
      const pedal = PEDALS[name]
      layFoot(out, pedal, stance, pedal.swing * pushed * travel, name === 'rest' ? 0 : gap)
      out.ankle.y += drop
    }
    lay(left, 'rest', 1, STANCES.rest)
    lay(right, 'accelerator', press.accelerator, STANCES.accelerator)
    if (!over) return
    lay(other, 'brake', press.brake, STANCES.brake)
    right.ankle.lerp(other.ankle, over).y += 0.012 * lift
    right.foot.slerp(other.foot, over)
    right.toe = lerp(right.toe, other.toe, over)
  }
  return { press, step, pose }
}

/** Height of the floor at a point of the world; null where nothing is known but the walker's own. */
export type FloorAt = (x: number, z: number) => number | null

/** Metres of a full cycle, two steps: they lengthen with speed. */
export const cycleLength = (pace: number) => clamp(0.95 + 0.33 * pace, 1.1, 2.7)
/** Ground a planted foot covers under the body: what keeps it still in the world. */
const TREAD = 0.8

/**
 * Where a foot is at `u` [0..1] of its cycle, planted then swinging: metres along the way of the
 * walk and up, how far `ahead` it lands, and radians it rolls up on its toes (`heel`), on its heel
 * (`toe`) and bends its toes. `gait` is 0 for who stands, `forward` for who does not walk ahead.
 */
export function stride(u: number, pace: number, gait: number, forward: number) {
  const [run, planted] = [smoothstep(pace, 2.3, 4.6), TREAD / cycleLength(pace)]
  const [swing, stance] = [Math.max(0, (u - planted) / (1 - planted)), Math.min(1, u / planted)]
  const travel = TREAD * gait * (swing > 0 ? smoothstep(swing, 0, 1) - 0.5 : 0.5 - stance)
  const push = swing > 0 ? 1 - smoothstep(swing, 0, 0.6) : smoothstep(stance, 0.55, 1)
  const strike = swing > 0 ? smoothstep(swing, 0.5, 1) : 1 - smoothstep(stance, 0, 0.2)
  const heel = gait * forward * lerp(0.7, 0.95, run) * push
  const landing = (1 - swing) * (cycleLength(pace) - TREAD) + TREAD / 2 - travel
  return {
    travel,
    heel,
    toe: gait * forward * 0.3 * strike,
    lift: gait * lerp(0.085, 0.17, run) * Math.sin(swing * Math.PI),
    bend: heel * (1 - smoothstep(swing, 0, 0.45)),
    ahead: swing > 0 ? landing * gait : 0,
  }
}

/** Rolls a walking foot up on its heel or its toes, about the edge that stays down: the sole never
 * enters the floor. */
export function rollFoot({ ankle, foot }: Foot, heel: number, toe: number, yaw: number) {
  const { cos, sin } = Math
  ankle.y += SOLE.ankle * (cos(heel) + cos(toe) - 1) + SOLE.heel * sin(toe) + SOLE.ball * sin(heel)
  ankle.z += SOLE.ankle * (sin(toe) - sin(heel))
  ankle.z += SOLE.heel * (1 - cos(toe)) - SOLE.ball * (1 - cos(heel))
  foot.setFromEuler(euler.set(toe - heel, yaw, 0, 'YXZ'))
}

/** Along the foot from its ankle: what carries it, its tip, and the room both ends keep to a riser. */
const [MIDDLE, TIP, ROOM] = [-0.06, -0.209, 0.015]
/** How far under or over the walker's own floor a foot still looks for a tread. */
const [STEP_DOWN, STEP_UP] = [-0.4, 0.45]

/**
 * The tread under each foot of a walker. A foot in the air rises to the tread it is going to land on
 * before it gets there, and stands clear of the riser of the next one.
 */
export function createFootfalls() {
  const levels = [Number.NaN, Number.NaN]
  const spot = V()
  /** Moves a foot that is to land `ahead` of its ankle from `groundY` to its tread; `up` is how far
   * it is rolled on its heel, or on its toes below 0, which leaves its other end further out. */
  return function land(
    side: number,
    ankle: THREE.Vector3,
    up: number,
    ahead: THREE.Vector3,
    body: { eyePos: THREE.Vector3; groundY: number; yaw: number; floorAt?: FloorAt; dt: number },
  ) {
    const { eyePos, groundY, yaw, floorAt, dt } = body
    if (!floorAt) {
      levels[side] = Number.NaN
      return
    }
    const treadAt = (from: THREE.Vector3, along: number) => {
      spot.set(from.x, 0, from.z + along).applyAxisAngle(UP, yaw)
      return floorAt(eyePos.x + spot.x, eyePos.z + spot.z) ?? groundY
    }
    const carries = (from: THREE.Vector3) => {
      const y = treadAt(from, MIDDLE)
      return y > groundY + STEP_DOWN && y < groundY + STEP_UP ? y : groundY
    }
    const [was, next] = [levels[side]!, carries(ahead.add(ankle))]
    const eased = Math.abs(was - next) < 1 ? damp(was, next, next > was ? 24 : 34, dt) : next
    const level = Math.max(eased, carries(ankle))
    levels[side] = level
    const [flat, out] = [Math.cos(up), SOLE.ankle * Math.sin(up)]
    const ends = [TIP * flat - Math.max(out, 0) - ROOM, SOLE.heel * flat - Math.min(out, 0) + ROOM]
    for (const end of ends) {
      if (treadAt(ankle, end) < level + 0.01) continue
      let [free, hit] = [MIDDLE, end]
      for (let i = 0; i < 6; i++) {
        const half = (free + hit) / 2
        if (treadAt(ankle, half) < level + 0.01) free = half
        else hit = half
      }
      ankle.z += free - end
      break
    }
    ankle.y += level - groundY
  }
}

/** Radians that each pedal has swung. */
export type PedalSwing = { accelerator: number; brake: number }

type PedalCommand = {
  state: DrivingState
  /** The keys held; none while the car drives itself. */
  input: Pick<DrivingInput, 'throttle' | 'brake' | 'handbrake' | 'boost'> | null
  /** Signed change of speed, m/s². */
  accel: number
  dt: number
}

/**
 * How far a driver would press each pedal for what the car does. Under the keys it follows the same
 * cases as the physics; on its own way to the door, the car's acceleration tells.
 */
export function createPedalSignals() {
  const signals = { throttle: 0, brake: 0 }
  let [felt, holding, alone] = [0, false, false]

  function wanted({ state, input }: PedalCommand): [number, number] {
    const { speed, phase, gear } = state
    if (phase === 'auto-arriving') {
      alone = true
      if (felt < -0.45) return [0, clamp(0.12 + (-felt - 0.45) / 4, 0, 1)]
      // Holding a speed takes some of the pedal, more of it the faster the car goes.
      return [clamp(0.1 + Math.abs(speed) * 0.022 + felt * 0.2, 0, 1), 0]
    }
    if (alone) holding = gear === 'P'
    alone = false
    const asked = input && (input.throttle || input.brake || input.handbrake)
    if (asked) holding = false
    if (holding) return [0, 0.22]
    if (!input || !asked) return [0, 0]
    if (input.handbrake) return [0, 1]
    if (input.throttle) return speed < -0.05 ? [0, 0.8] : [input.boost ? 1 : 0.66, 0]
    return speed > 0.05 ? [0, 0.8] : [0.3, 0]
  }

  return {
    signals,
    step(command: PedalCommand) {
      const { accel, dt } = command
      felt = damp(felt, accel, 6, dt)
      const [throttle, brake] = wanted(command)
      const follow = (key: 'throttle' | 'brake', to: number) => {
        const next = damp(signals[key], to, to > signals[key] ? 8 : 12, dt)
        signals[key] = Math.abs(next - to) < 1e-3 ? to : next
      }
      follow('throttle', throttle)
      follow('brake', brake)
      return signals
    },
  }
}

export type DrivingPedals = { press: (swing: PedalSwing) => void; dispose: () => void }

/** Triangles of a mesh that make up a pedal by themselves, and what is left without them. */
type Split = { rest: THREE.BufferGeometry; pedals: Map<keyof PedalSwing, THREE.BufferGeometry> }
const splits = new WeakMap<THREE.BufferGeometry, Split | null>()

const BOXES = (['accelerator', 'brake'] as const).map((name) => {
  const { face } = PEDALS[name]
  const reach = name === 'brake' ? 0.055 : 0.036
  const box = new THREE.Box3(V(-reach, -0.09, -0.12), V(reach, 0.245, 0.06))
  return { name, box: box.translate(face) }
})

/** `toEye` takes the geometry to the frame of the driver's eye. */
function split(source: THREE.BufferGeometry, toEye: THREE.Matrix4): Split | null {
  const known = splits.get(source)
  if (known !== undefined) return known
  const { index, attributes } = source
  const at = attributes.position
  if (!index || !at || source.groups.length > 1) return null
  // 0 is out of both boxes, 1 and 2 in one of them: a part counts if all of it is in the same.
  const inside = new Uint8Array(at.count)
  const p = V()
  for (let i = 0; i < at.count; i++) {
    p.fromBufferAttribute(at, i).applyMatrix4(toEye)
    inside[i] = 1 + BOXES.findIndex(({ box }) => box.containsPoint(p))
  }
  const part = Int32Array.from({ length: at.count }, (_, i) => i)
  const rootOf = (i: number) => {
    while (part[i] !== i) i = part[i] = part[part[i]!]!
    return i
  }
  for (let i = 0; i < index.count; i++) {
    const [a, b] = [rootOf(index.getX(i)), rootOf(index.getX(i - (i % 3)))]
    if (a === b) continue
    part[a] = b
    if (inside[a] !== inside[b]) inside[b] = 0
  }
  const lists: number[][] = [[], [], []]
  for (let i = 0; i < index.count; i++) lists[inside[rootOf(index.getX(i))]!]!.push(index.getX(i))
  const cut = (list: number[]) => {
    const geometry = new THREE.BufferGeometry()
    Object.assign(geometry.attributes, attributes)
    geometry.setIndex(new THREE.BufferAttribute(new Uint32Array(list), 1))
    geometry.boundingSphere = source.boundingSphere?.clone() ?? null
    geometry.boundingBox = source.boundingBox?.clone() ?? null
    source.addEventListener('dispose', () => geometry.dispose())
    return geometry
  }
  const pedals = new Map(
    BOXES.flatMap(({ name }, i) => (lists[i + 1]!.length ? [[name, cut(lists[i + 1]!)]] : [])),
  )
  const found = pedals.size ? { rest: cut(lists[0]!), pedals } : null
  splits.set(source, found)
  return found
}

/**
 * Makes the pedals modelled in a car move: they are a part of its interior, that is taken out of it
 * until `dispose`. `eye` takes the driver's eye frame to the world. Null for a car without pedals.
 */
export function openPedals(car: THREE.Object3D, eye: THREE.Matrix4): DrivingPedals | null {
  const toEye = eye.clone().invert()
  const meshes: THREE.Mesh[] = []
  car.updateWorldMatrix(true, true)
  car.traverse((object) => {
    if ((object as THREE.Mesh).isMesh && object.parent) meshes.push(object as THREE.Mesh)
  })
  const moved = meshes.flatMap((mesh) => {
    const place = toEye.clone().multiply(mesh.matrixWorld)
    const { geometry } = mesh
    const found = split(geometry, place)
    if (!found) return []
    mesh.geometry = found.rest
    const parts = [...found.pedals].map(([name, shape]) => {
      const part = new THREE.Mesh(shape, mesh.material)
      Object.assign(part, { name: `driving-pedal-${name}`, matrixAutoUpdate: false })
      Object.assign(part, { castShadow: mesh.castShadow, receiveShadow: mesh.receiveShadow })
      part.raycast = () => {}
      mesh.parent!.add(part)
      return { name, part }
    })
    return [{ mesh, geometry, rest: found.rest, parts, place, back: place.clone().invert() }]
  })
  if (!moved.length) return null
  const [turn, shift] = [new THREE.Matrix4(), new THREE.Matrix4()]
  const press = (swing: PedalSwing) => {
    for (const { mesh, parts, place, back } of moved)
      for (const { name, part } of parts) {
        const { hinge } = PEDALS[name]
        turn.makeRotationX(swing[name]).setPosition(hinge)
        turn.multiply(shift.makeTranslation(-hinge.x, -hinge.y, -hinge.z))
        part.material = mesh.material
        // Not once: the car is on the shadows' layer alone until its cabin is open.
        part.layers.mask = mesh.layers.mask
        part.matrix.copy(mesh.matrix).multiply(back).multiply(turn).multiply(place)
        part.updateMatrixWorld(true)
      }
  }
  press({ accelerator: 0, brake: 0 })
  return {
    press,
    dispose() {
      for (const { mesh, geometry, rest, parts } of moved) {
        for (const { part } of parts) part.removeFromParent()
        if (mesh.geometry === rest) mesh.geometry = geometry
      }
    },
  }
}

/** Pedals for the cabin that stands in for a car without one; `root` has the driver's eye at 0. */
export function createStandInPedals() {
  const root = new THREE.Group()
  root.name = 'driving-pedals'
  const metal = new THREE.MeshPhysicalMaterial({ color: 0xa9acb0, metalness: 0.95, roughness: 0.3 })
  const rubber = new THREE.MeshPhysicalMaterial({ color: 0x141416, roughness: 0.8 })
  const sizes = { accelerator: [0.052, 0.15], brake: [0.092, 0.088], rest: [0.05, 0.155] } as const
  const hung = Object.entries(PEDALS).map(([name, { face, hinge }]) => {
    const [width, height] = sizes[name as keyof typeof PEDALS]
    const arm = new THREE.Group()
    arm.position.copy(hinge)
    arm.position.y += STAND_IN_FLOOR - ROADSTER_FLOOR
    const plate = new THREE.Group()
    plate.position.subVectors(face, hinge)
    plate.rotation.x = -FACE_TILT
    const add = (to: THREE.Group, size: [number, number, number], at: THREE.Vector3) => {
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(...size), at.z > 0 ? rubber : metal)
      mesh.position.copy(at)
      mesh.receiveShadow = true
      mesh.raycast = () => {}
      to.add(mesh)
      return mesh
    }
    add(plate, [width, height, 0.008], V(0, 0, -0.004))
    for (let y = 0.015 - height / 2; y < height / 2 - 0.006; y += 0.021)
      add(plate, [width * 0.72, 0.009, 0.003], V(0, y, 0.0015))
    const rod = V(0, face.y - hinge.y, face.z - hinge.z - 0.012)
    const bar = add(arm, [0.014, rod.length(), 0.01], rod.clone().multiplyScalar(0.5).setX(0))
    bar.quaternion.setFromUnitVectors(V(0, -1, 0), rod.normalize())
    root.add(arm.add(plate))
    return { name, arm }
  })
  return {
    root,
    press(swing: PedalSwing) {
      for (const { name, arm } of hung)
        if (name !== 'rest') arm.rotation.x = swing[name as keyof PedalSwing]
    },
    dispose() {
      root.removeFromParent()
      root.traverse((object) => (object as Partial<THREE.Mesh>).geometry?.dispose())
      for (const material of [metal, rubber]) material.dispose()
    },
  }
}
