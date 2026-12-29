import * as THREE from 'three'
import { LoftGeometry } from 'three/addons/geometries/LoftGeometry.js'
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js'
import * as Feet from './first-person-feet'
import { HAND_JOINTS, type HandForm, handForms, layThumb } from './first-person-hand'
import { createSurfaces } from './first-person-surface'

export type FirstPersonBodyMode = 'walk' | 'driving' | 'exiting-car'

export type FirstPersonBodyUpdate = {
  /** Camera world position (eye level) */
  eyePos: THREE.Vector3
  /** Exact floor elevation below the player (world Y), and where known under a foot beside it */
  groundY: number
  floorAt?: Feet.FloorAt
  /** Camera yaw and pitch in radians: Y-up, yaw 0 = -Z and positive to the left, pitch < 0 down */
  cameraYaw: number
  cameraPitch: number
  /** Horizontal travel speed (m/s) and the distance accumulated on foot (m), which drives the steps */
  speed: number
  stridePhase: number
  /** Height of who walks, 1 for a full-size person; a driver always is one */
  scale?: number
  dt: number
  mode: FirstPersonBodyMode
  /** Radians the yoke is turned when driving, positive to the left */
  steerAngle?: number
  /** Exit-car progress [0..1], run backwards to get in */
  exitProgress?: number
  /** World position and yaw of the yoke's centre */
  yokeWorldPos?: THREE.Vector3
  yokeYaw?: number
  /** Without it, a level seat at the eye */
  cabin?: Feet.FirstPersonCabin
  /** Travel of the accelerator and the brake [0..1]; without them, `accelLoad` [-1..1] tells */
  throttle?: number
  brake?: number
  accelLoad?: number
}

export type FirstPersonBodyRig = {
  root: THREE.Group
  /** Radians the right foot has pushed each pedal, for the car to show */
  pedals: Readonly<Feet.PedalSwing>
  update: (state: FirstPersonBodyUpdate) => void
  setVisible: (visible: boolean) => void
  dispose: () => void
}

/** The yoke the hands close on: grips `gripX` either side of its centre, its top leaning `tilt` away
 * from the driver, turned `+steerAngle`. `offset` is its centre from the eye when none is given. */
export const FIRST_PERSON_YOKE = { gripX: 0.18, tilt: 0.32, offset: [0, -0.25, -0.48] } as const

const V = (x = 0, y = 0, z = 0) => new THREE.Vector3(x, y, z)
const Q = () => new THREE.Quaternion()
const { clamp, lerp, smoothstep } = THREE.MathUtils
const { sin, cos, abs, max, min, sqrt, PI } = Math
const TAU = PI * 2
const ease = (rate: number, dt: number) => 1 - Math.exp(-rate * dt)
const wrap = (angle: number) => Math.atan2(sin(angle), cos(angle))
const power = (v: number, e: number) => Math.sign(v) * abs(v) ** e
// Metres of a 1.76 m adult, whose eye is at the 1.65 m the walkthrough spawns at.
const [THIGH, SHIN, ANKLE, UPPER, FORE] = [0.42, 0.415, Feet.SOLE.ankle, 0.29, 0.26]
const [FOOT_Y, FLOOR, WRIST] = [-THIGH - SHIN, -THIGH - SHIN - ANKLE, -UPPER - FORE]
const [HIP_X, EYE_TO_HIP, YAW_DEADBAND] = [0.092, 0.726, 0.55]
/** The body's own eye height on straight legs, and the most its back gives up for a lower one. */
const [TALL, SHORTER] = [1.65, 0.06]
/** How far the knee under the lower hand moves in at a tight lock. */
const KNEE_IN = 0.55
/** How far the back bends over the knees with the eyes down at a crouch. */
const STOOP = 0.8
/** Over the sill and clear of the yoke: what the feet swing past on their way out, from the seat. */
const OUT = [V(-0.225, -0.051, -0.184), V(-0.6, -0.1, -0.2)] as const
/** The right shoulder, from the hips, and the centre of the yoke's grip, from the right wrist. */
const [SHOULDER, GRIP] = [V(0.18, 0.452, 0.004), V(-0.031, -0.084, 0)]
// Bones of one side, after the torso's. The four fingers have three each and the thumb two.
const [THIGH_B, SHIN_B, FOOT_B, TOE_B, UPPER_B, FORE_B, HAND_B, FINGER_B] = [0, 1, 2, 3, 4, 5, 6, 7]
const [THUMB_B, SIDE_BONES, TORSO_B] = [19, 21, -1]

/** Splits a flat table into rows of `width` numbers. */
const rowsOf = (table: readonly number[], width: number) =>
  Array.from({ length: table.length / width }, (_, i) => table.slice(i * width, (i + 1) * width))

// Joints of the right side at rest: straight limbs hanging down -Y, the toes toward -Z.
const REST = [
  V(),
  V(0, -THIGH),
  V(0, FOOT_Y),
  V(0, FLOOR, -Feet.SOLE.ball),
  V(),
  V(0, -UPPER),
  V(0, WRIST),
]
for (const joints of HAND_JOINTS) for (const at of joints) REST.push(at.clone().setY(at.y + WRIST))

/** [bone] or [bone, next bone, share of the next] at a point of the resting body. */
type Weight = (p: THREE.Vector3, i: number) => readonly [number, number?, number?]
type Parts = Record<keyof typeof LOOKS, THREE.BufferGeometry[]>
type Add = (
  to: keyof Parts,
  part: Parts['skin'][0],
  weight: number | Weight,
  tint?: number | number[],
) => void
type Fold = (y: number, a: number) => number
type SectionPoint = (row: number[], a: number) => THREE.Vector3

/**
 * Skins `n` cross-sections, smoothed out of the rows of `width` millimetres of a table. Its uvs are
 * metres from the middle of the front and from the top, so that a cloth keeps its scale where a limb
 * narrows, and meets itself at a seam behind.
 */
function loft(table: number[], width: number, n: number, cols: number, at: SectionPoint) {
  const rows = Float64Array.from({ length: table.length / width }, (_, i) => i)
  const curve = new THREE.CubicInterpolant(rows, Float64Array.from(table), width)
  const sections = Array.from({ length: n }, (_, i) => {
    const row = Array.from(curve.evaluate((i / (n - 1)) * (rows.length - 1)), (v) => v / 1000)
    return Array.from({ length: cols }, (_, j) => at(row, (j / cols) * TAU))
  })
  const geometry = new LoftGeometry(sections, { capStart: true, capEnd: true })
  const { position, uv } = geometry.attributes
  const [here, last] = [V(), V()]
  let down = 0
  for (let i = 0; i < n; i++) {
    const first = i * (cols + 1)
    let round = 0
    for (let j = 1; j <= cols; j++) {
      here.fromBufferAttribute(position!, first + j)
      round += here.distanceTo(last.fromBufferAttribute(position!, first + j - 1))
    }
    here.fromBufferAttribute(position!, first)
    if (i) down += here.distanceTo(last.fromBufferAttribute(position!, first - cols - 1))
    for (let j = 0; j <= cols; j++) uv!.setXY(first + j, (uv!.getY(first + j) - 0.5) * round, -down)
  }
  for (let i = n * (cols + 1); i < uv!.count; i++)
    uv!.setXY(i, position!.getX(i), position!.getZ(i))
  return geometry
}

/** A form down -Y through sections of: y, radius x, radius z, centre x, centre z. */
const tube = (table: number[], rows: number, cols: number, square = 1, crease = 0, fold?: Fold) =>
  loft(table, 5, rows, cols, ([y, rx, rz, cx, cz], a) => {
    const press = crease * max(0, abs(cos(a)) - 0.86) * 7 + (fold?.(y!, a) ?? 0)
    const z = cz! + power(cos(a), square) * (rz! + press)
    return V(cx! - power(sin(a), square) * (rx! + press), y, z)
  })

// The last of the right shoe, heel to toe: z, half width, centre x, height of the upper.
const LAST = [
  77, 9, 0, 60, 72, 21, 0, 78, 57, 30.5, 0, 88, 20, 33.5, 1, 90, -25, 33.5, 2, 92, -70, 38, 3, 76,
  -115, 44.5, 3, 60, -155, 44.5, 1, 52, -184, 36, -3, 47, -199, 22.5, -6, 41, -205, 9, -7, 34,
]
const shoe = (long: number, shape: (c: number, s: number, w: number, h: number) => number[]) =>
  loft(LAST, 4, 44, 32, ([z, w, cx, h], a) => {
    const [x, y] = shape(cos(a), sin(a), w!, h!)
    return V(cx! - x!, FLOOR + y!, z! * long)
  })
const ellipsoid = (at: THREE.Vector3, x: number, y: number, z: number) =>
  new THREE.SphereGeometry(1, 20, 14).scale(x, y, z).translate(at.x, at.y, at.z)

/** Bends over `band` either side of `at` on an axis, from `bone` to the one after it. */
const hinge =
  (bone: number, axis: 'y' | 'z', at: number, band: number): Weight =>
  (p) => [bone, bone + 1, smoothstep(at - p[axis], -band, band)]
/** The folds cloth gathers around a joint. */
const gather = (y: number, at: number, reach: number, side: number) =>
  0.0018 * (1 - smoothstep(abs(y - at), 0.03, reach)) * sin(y * 92 + 2 * side)

function legParts(add: Add) {
  const leg = [50, 70, 78, 4, 5, -50, 88, 100, 3, 2, -180, 83, 94, 2, -3, -330, 70, 79, 0, -5]
  leg.push(-420, 62.5, 69, 0, -4, -500, 59.5, 67, 0, 4, -600, 57.5, 67, 0, 9, -730, 50.5, 61, 0, 4)
  leg.push(-830, 47.5, 61, 0, -4, -866, 47.5, 64, 0, -8)
  const folds: Fold = (y, a) =>
    gather(y, -THIGH, 0.11, sin(a)) + 1.2 * gather(y, FOOT_Y, 0.16, cos(a))
  add('trousers', tube(leg, 64, 44, 1, 0.0045, folds), hinge(THIGH_B, 'y', -THIGH, 0.075))
  const cuff = [-826, 44, 58, 0, -4, -826.5, 50.8, 64.8, 0, -4, -866, 50.8, 67.5, 0, -8]
  add('trousers', tube([...cuff, -866.5, 46, 62.5, 0, -8], 20, 44, 1, 0.0045), SHIN_B, 1.12)
  const ball = hinge(FOOT_B, 'z', -Feet.SOLE.ball, 0.022)
  const top = (s: number, h: number) => 0.02 + max(0, s) ** 0.72 * (h - 0.02)
  const upper = shoe(1, (c, s, w, h) => [power(c, 0.8) * w, top(s, h)])
  const slab = (s: number) => 0.0125 * (1 + power(s, 0.34))
  const sole = shoe(1.02, (c, s, w) => [power(c, 0.34) * (w + 0.0035), slab(s)])
  add('leather', upper, ball)
  add('sole', sole, ball)
  add('leather', tube([-800, 30, 36, 0, 0, -880, 28, 34, 0, 0], 8, 24), FOOT_B, 0.5)
  for (let i = 0; i < 4; i++) {
    const lace = V(0.003, FLOOR + 0.0765 - i * 0.0046, -0.07 - i * 0.0135)
    add('leather', ellipsoid(lace, 0.02 - i * 0.001, 0.0042, 0.0032), FOOT_B, 0.45)
  }
}

function armParts(add: Add) {
  const sleeve = [50, 20, 22, -12, 0, 36, 46, 50, -8, 0, -20, 61, 66, -2, 0, -120, 55, 61, 0, 0]
  sleeve.push(-230, 48.5, 53.5, 0, 0, -290, 46.5, 52, 0, 0, -360, 45, 49, 0, 0)
  sleeve.push(...[-450, 38, 42.5, 0, 0, -489, 35.5, 40.5, 0, 0, -489.5, 31, 36, 0, 0])
  const folds: Fold = (y, a) => gather(y, -UPPER, 0.1, cos(a))
  add('jacket', tube(sleeve, 56, 36, 1, 0, folds), hinge(UPPER_B, 'y', -UPPER, 0.055))
  const cuff = [-470, 30, 36, 0, 0, -506, 30.5, 36.5, 0, 0, -508, 29.5, 35.5, 0, 0]
  add('shirt', tube([...cuff, -508.2, 24, 31, 0, 0], 24, 36), FORE_B)
  const { skin, nails } = handForms()
  const hand = (to: 'skin' | 'nail', { geometry, weights, tints }: HandForm) => {
    const bone = (place: number) => HAND_B + 1 + place
    const at: Weight = (_, i) => [bone(weights[i]![0]), bone(weights[i]![1]), weights[i]![2]]
    add(to, geometry.clone().translate(0, WRIST, 0), at, tints)
  }
  hand('skin', skin)
  for (const nail of nails) hand('nail', nail)
}

/** On the back of the wrist, looking along +X, twelve o'clock toward the thumb. */
function watchParts(add: Add) {
  const y = -0.528
  const band = [-518.4, 19, 27, 0, 0, -518.8, 22.2, 30.2, 0, 0, -537.2, 22.2, 30.2, 0, 0]
  const links: Fold = (_, a) => 0.0005 * cos(a * 22)
  add('steel', tube([...band, -537.6, 19, 27, 0, 0], 16, 132, 1, 0, links), FORE_B)
  const face = (geometry: THREE.BufferGeometry, height: number) =>
    geometry.rotateZ(-PI / 2).translate(0.0195 + height, y, 0)
  const bezel = [0, 0, 17, 0, 18.8, 1.4, 19.2, 5, 18.4, 7.2, 17.2, 8.4, 16.2, 8.4, 15.8, 6.8]
  const profile = rowsOf(bezel, 2).map(([r, h]) => new THREE.Vector2(r! / 1000, h! / 1000))
  add('steel', face(new THREE.LatheGeometry(profile, 56), 0), FORE_B)
  add('dial', face(new THREE.CylinderGeometry(0.0162, 0.0162, 0.001, 48), 0.0065), FORE_B)
  const mark = (angle: number, from: number, length: number, width: number) => {
    const bar = new THREE.BoxGeometry(width, 0.0004, length).translate(0, 0, -from - length / 2)
    add('steel', face(bar.rotateY(angle), 0.0072 + from * 0.01), FORE_B, 1.3)
  }
  for (let hour = 0; hour < 12; hour++) mark((hour * TAU) / 12, 0.0118, 0.0028, 0.0008)
  mark(0.9, -0.002, 0.0098, 0.0013)
  mark(-1.02, -0.002, 0.0138, 0.0009)
}

function torsoParts(add: Add) {
  const jacket = [530, 45, 35, 0, 30, 517, 100, 60, 0, 26, 488, 165, 84, 0, 15, 420, 182, 104, 0, 0]
  jacket.push(300, 172, 107, 0, -2, 160, 152, 101, 0, 0, 40, 166, 118, 0, 0, -90, 194, 142, 0, 0)
  add('jacket', tube([...jacket, -90.5, 184, 131, 0, 0], 60, 48, 0.88), TORSO_B)
  // The shirt in the opening of the jacket, narrowing down to the first button.
  const front = [490, 50, 30, 0, -45, 420, 41, 30, 0, -77, 300, 21, 28, 0, -83, 190, 3, 20, 0, -82]
  add('shirt', tube(front, 24, 28), TORSO_B)
  add('trousers', ellipsoid(V(0, -0.01, 0.01), 0.158, 0.11, 0.11), TORSO_B)
}

/** Writes the bones and tint of a part into its geometry; the left side is the right's mirror. */
function bind(
  geometry: THREE.BufferGeometry,
  weight: Weight,
  tint: number | number[],
  left: boolean,
) {
  const { position } = geometry.attributes
  const [bones, shares, tints] = [[] as number[], [] as number[], [] as number[]]
  const first = left ? 1 + SIDE_BONES : 1
  for (let i = 0; i < position!.count; i++) {
    const [bone, next = bone, share = 0] = weight(scratch.fromBufferAttribute(position!, i), i)
    bones.push(first + bone, first + next, 0, 0)
    shares.push(1 - share, share, 0, 0)
    for (const c of [0, 1, 2]) tints.push(typeof tint === 'number' ? tint : tint[i * 3 + c]!)
  }
  geometry.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(bones, 4))
  geometry.setAttribute('skinWeight', new THREE.Float32BufferAttribute(shares, 4))
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(tints, 3))
  if (left) geometry.scale(-1, 1, 1).index!.array.reverse()
  return geometry
}

const [X, Y, Z] = [V(1, 0, 0), V(0, 1, 0), V(0, 0, 1)]
const [ax, ay, az, reach, bend, mid, end] = [V(), V(), V(), V(), V(), V(), V()]
const [from, behind, offset, shoulder, scratch] = [V(), V(), V(), V(), V()]
const [turn, facing, yokeTurn] = [Q(), Q(), Q()]
const [euler, basis] = [new THREE.Euler(), new THREE.Matrix4()]

/** The rotation that lays a limb's -Y along `along`, its +Z as near `back` as it goes. */
function lay(out: THREE.Quaternion, along: THREE.Vector3, back: THREE.Vector3) {
  ay.copy(along).normalize().negate()
  ax.crossVectors(ay, back).normalize()
  az.crossVectors(ax, ay)
  return out.setFromRotationMatrix(basis.makeBasis(ax, ay, az))
}

/** Two-bone reach: `mid` takes the joint, bent toward `pole`, and `end` what the limb attains. */
function solve(from: THREE.Vector3, to: THREE.Vector3, a: number, b: number, pole: THREE.Vector3) {
  reach.subVectors(to, from)
  const distance = clamp(reach.length(), abs(a - b) + 0.02, (a + b) * 0.9995)
  reach.normalize()
  bend.copy(pole).addScaledVector(reach, -pole.dot(reach)).normalize()
  const along = (a * a - b * b + distance * distance) / (2 * distance)
  mid.copy(from).addScaledVector(reach, along)
  mid.addScaledVector(bend, sqrt(max(0, a * a - along * along)))
  end.copy(from).addScaledVector(reach, distance)
}

/** Joints in the root's frame, or the seat's. The right side is first, here and everywhere below. */
const createPose = () => {
  const limbs = [createLimbs(), createLimbs()] as const
  return { hip: V(), spine: Q(), tall: 1, limbs }
}
const createLimbs = () => ({ ...createLeg(), wrist: V(), hand: Q(), curl: 0, elbow: V() })
const createLeg = () => ({ ankle: V(), foot: Q(), toe: 0, knee: V() })
/** Colour, roughness, metalness and clear coat. */
const LOOKS = {
  trousers: ['#3A3D43', 0.86, 0, 0],
  jacket: ['#454850', 0.82, 0, 0],
  leather: ['#2C2826', 0.42, 0, 0.22],
  sole: ['#E2DFD7', 0.78, 0, 0],
  shirt: ['#E6E3DC', 0.72, 0, 0],
  skin: ['#CC9A7E', 0.56, 0, 0],
  nail: ['#CF9583', 0.3, 0, 0.35],
  steel: ['#C9CCD1', 0.22, 0.92, 0],
  dial: ['#12305E', 0.18, 0, 1],
} as const

function createBody(root: THREE.Group) {
  const surfaces = createSurfaces()
  const bones = Array.from({ length: 1 + SIDE_BONES * 2 }, () => new THREE.Bone())
  const rest = [V(), ...REST, ...REST.map((at) => at.clone().setX(-at.x))]
  bones.forEach((bone, i) => {
    const local = (i - 1) % SIDE_BONES
    const chained = i > 0 && (local === TOE_B || local >= FINGER_B)
    const first = local === THUMB_B || (local < THUMB_B && (local - FINGER_B) % 3 === 0)
    const parent = i - local + (local === TOE_B ? FOOT_B : first ? HAND_B : local - 1)
    ;(chained ? bones[parent]! : root).add(bone)
    if (chained) bone.position.subVectors(rest[i]!, rest[parent]!)
  })
  const inverses = rest.map((at) => new THREE.Matrix4().makeTranslation(at.clone().negate()))
  const skeleton = new THREE.Skeleton(bones, inverses)
  const parts = new Map(Object.keys(LOOKS).map((name) => [name, [] as THREE.BufferGeometry[]]))
  for (const left of [false, true]) {
    const add: Add = (to, geometry, weight, tint = 1) => {
      const at: Weight = typeof weight === 'number' ? () => [weight] : weight
      parts.get(to)!.push(bind(geometry, at, tint, left))
    }
    legParts(add)
    armParts(add)
    ;(left ? watchParts : torsoParts)(add)
  }
  const meshes = Object.entries(LOOKS).map(([name, [color, roughness, metalness, clearcoat]]) => {
    const coat = { clearcoat, clearcoatRoughness: 0.2 }
    const material = surfaces.make(name, { color, roughness, metalness, ...coat })
    const mesh = new THREE.SkinnedMesh(mergeGeometries(parts.get(name)!), material)
    // No headless shadow on the floor, and never what a pointer or a ground probe finds.
    const flags = { castShadow: false, receiveShadow: true, frustumCulled: false }
    Object.assign(mesh, flags, { name: `first-person-body-${name}`, raycast: () => {} })
    mesh.bind(skeleton, new THREE.Matrix4())
    root.add(mesh)
    return mesh
  })
  return { bones, meshes, skeleton, surfaces }
}

export function createFirstPersonBodyRig(): FirstPersonBodyRig {
  const root = Object.assign(new THREE.Group(), { name: 'first-person-body' })
  const { bones, meshes, skeleton, surfaces } = createBody(root)
  const [stand, seat, pose] = [createPose(), createPose(), createPose()]
  let [started, seated] = [false, false]
  let [bodyYaw, seatYaw, steer, gait, pace, cycle, stride, time] = [0, 0, 0, 0, 0, 0, 0, 0]
  /** The driver's eye and the yoke from it, kept from driving for the way out of the car. */
  const [seatEye, yokeFromEye, seatTurn] = [V(), V(...FIRST_PERSON_YOKE.offset), Q()]
  let [feet, land, size] = [Feet.createPedalFeet(), Feet.createFootfalls(), 1]
  const pedals: Feet.PedalSwing = { accelerator: 0, brake: 0 }
  let [floor, pedalTravel] = [Feet.STAND_IN_FLOOR, 1]
  const [lastEye, heading, bodyEye] = [V(), V(0, 0, -1), V()]
  /** The world in lengths of a body of another size, which then poses like any other. */
  function inBodyLengths(state: FirstPersonBodyUpdate, s: number): FirstPersonBodyUpdate {
    const at: Feet.FloorAt = (x, z) => (state.floorAt!(x * s, z * s) ?? state.groundY) / s
    const eyePos = bodyEye.copy(state.eyePos).divideScalar(s)
    return { ...state, eyePos, groundY: state.groundY / s, floorAt: state.floorAt && at }
  }
  /** Standing and walking, in the root's frame: the floor under the eye, -Z ahead. */
  function poseStand(state: FirstPersonBodyUpdate, dt: number) {
    const eyeHeight = state.eyePos.y - state.groundY
    const look = smoothstep(-state.cameraPitch, 0.4, 1.3)
    const under = { ...state, yaw: bodyYaw, dt }
    const run = smoothstep(pace, 2.3, 4.6)
    const [airborne, forward] = [max(0, eyeHeight - 1.74), max(0, -heading.z)]
    const breath = 0.0035 * sin(time * 1.6) * (1 - gait)
    // Crouched, the legs alone cannot fold that far: the back leans over them, about the eye.
    const low = 1 - smoothstep(eyeHeight, 0.72, 1.35)
    const [stoop, back] = [STOOP * low, 0.1 + 0.07 * look]
    stand.hip.set(0.018 * gait * cos(cycle * TAU - 0.9), eyeHeight, 0)
    // A walkthrough's eye is a little low for these legs: the back is shorter, and they stay straight.
    const less = clamp(TALL - eyeHeight, 0, SHORTER) * (1 - low)
    stand.tall = 1 - less / 0.53
    stand.hip.y += less - EYE_TO_HIP * cos(stoop) + back * sin(stoop)
    stand.hip.z += EYE_TO_HIP * sin(stoop) + back * cos(stoop)
    euler.set(-stoop - gait * (0.05 + 0.04 * run), 0.07 * gait * cos(cycle * TAU), 0, 'YXZ')
    stand.spine.setFromEuler(euler)
    shoulder.set(0, SHOULDER.y * stand.tall + breath, SHOULDER.z)
    if (low) shoulder.applyAxisAngle(X, -stoop)
    stand.limbs.forEach((limb, i) => {
      const [side, u] = [i ? -1 : 1, (cycle + i * 0.5) % 1]
      const step = Feet.stride(u, pace, gait, forward)
      const ankle = limb.ankle.set(side * 0.098, airborne + step.lift, 0.065 + 0.14 * low)
      ankle.addScaledVector(heading, step.travel)
      Feet.rollFoot(limb, step.heel, step.toe, -side * 0.1)
      land(i, ankle, step.toe - step.heel, scratch.copy(heading).multiplyScalar(step.ahead), under)
      limb.toe = step.bend
      limb.knee.set(side * (0.1 + 0.9 * low), 0, -1)
      // The arm swings against the leg of its side.
      const counter = -cos(u * TAU) * forward
      const arm = 0.04 + 0.5 * low + gait * (lerp(0.4, 0.5, run) * counter + 0.05 * run)
      const fore = arm + 0.24 + 0.7 * low + gait * (lerp(0.42, 0.8, run) + 0.16 * counter)
      limb.wrist.copy(shoulder).add(stand.hip).x += side * 0.23
      limb.wrist.y -= UPPER * cos(arm) + FORE * cos(fore)
      limb.wrist.z -= UPPER * sin(arm) + FORE * sin(fore)
      scratch.set(-side * 0.06, -cos(fore), -sin(fore))
      lay(limb.hand, scratch, az.set(side * 0.35, -sin(fore), cos(fore)))
      limb.curl = lerp(0.32, 0.85, run * gait)
      limb.elbow.set(side * 0.3, -0.25, 1)
    })
  }

  /** At the wheel, in the seat's frame: the eye at the origin, the car ahead on -Z. */
  function poseSeat() {
    seat.hip.set(0, -0.62, 0.02)
    // Laid back in a bucket seat, and shorter than standing: the roof is low.
    seat.spine.setFromAxisAngle(X, 0.2)
    seat.tall = 0.9
    feet.pose(seat.limbs, floor, pedalTravel)
    yokeTurn.setFromAxisAngle(X, -FIRST_PERSON_YOKE.tilt).multiply(turn.setFromAxisAngle(Z, steer))
    seat.limbs.forEach((limb, i) => {
      const side = i ? -1 : 1
      // At a tight lock the lower hand comes down where the knee was: it moves in under the yoke.
      const dodge = smoothstep(-side * steer, 0.12, 0.5)
      limb.knee.set(side * (0.12 - KNEE_IN * dodge), 1, -0.3)
      // Palms on the outside of the grips, thumbs up them, fingers closing round the far side.
      limb.hand.copy(yokeTurn).multiply(turn.setFromAxisAngle(X, PI / 2))
      limb.wrist.set(side * FIRST_PERSON_YOKE.gripX, 0, 0).applyQuaternion(yokeTurn)
      scratch.set(side * GRIP.x, GRIP.y, GRIP.z).applyQuaternion(limb.hand)
      limb.wrist.add(yokeFromEye).sub(scratch)
      limb.curl = 0.78
      limb.elbow.set(side * 0.4, -1, 0.2)
    })
  }

  /** From the seat (`out` 0) to standing (1). Hands and feet stay with the car until they leave. */
  function blend(out: number, eyeHeight: number, eyePos: THREE.Vector3) {
    facing.setFromAxisAngle(Y, -bodyYaw).multiply(seatTurn)
    offset.subVectors(seatEye, eyePos).applyAxisAngle(Y, -bodyYaw).y += eyeHeight
    const toRoot = (at: THREE.Vector3) => at.applyQuaternion(facing).add(offset)
    const during = (start: number, stop: number) => smoothstep(out, start, stop)
    // The hips are in the seat, then under the eye that leaves it.
    pose.hip.copy(seat.hip).applyQuaternion(facing).y += eyeHeight
    pose.hip
      .lerp(toRoot(scratch.copy(seat.hip)), 1 - during(0, 0.2))
      .lerp(stand.hip, during(0.3, 1))
    pose.spine.multiplyQuaternions(facing, seat.spine).slerp(stand.spine, during(0.3, 1))
    pose.tall = lerp(seat.tall, stand.tall, during(0.3, 1))
    let drop = 0
    pose.limbs.forEach((limb, i) => {
      const [sit, up, side] = [seat.limbs[i]!, stand.limbs[i]!, i ? -1 : 1]
      const step = i ? during(0.25, 0.53) : during(0.322, 0.595)
      toRoot(limb.ankle.copy(sit.ankle)).lerp(toRoot(scratch.copy(OUT[i]!)), step)
      limb.ankle.lerp(scratch.lerp(up.ankle, step), step)
      limb.foot.multiplyQuaternions(facing, sit.foot).slerp(up.foot, step)
      limb.toe = lerp(sit.toe, up.toe, step)
      limb.knee.copy(sit.knee).applyQuaternion(facing).lerp(up.knee, step)
      // The hand lets go of the yoke, presses on the sill or the seat, then falls to its side.
      const release = i ? during(0, 0.22) : during(0.1, 0.35)
      const free = i ? during(0.3, 0.7) : during(0.42, 0.75)
      toRoot(i ? scratch.set(-0.45, -0.46, -0.2) : scratch.set(0.26, -0.56, -0.12))
      toRoot(limb.wrist.copy(sit.wrist)).lerp(scratch, release).lerp(up.wrist, free)
      lay(turn, az.set(0, 0, -1), reach.set(side, 0, 0)).premultiply(facing)
      limb.hand.multiplyQuaternions(facing, sit.hand).slerp(turn, release).slerp(up.hand, free)
      limb.curl = lerp(lerp(sit.curl, 0.2, release), up.curl, free)
      limb.elbow.copy(sit.elbow).applyQuaternion(facing).lerp(up.elbow, free)
      // The pelvis sinks as far as a planted leg needs to reach its foot.
      const away = Math.hypot(limb.ankle.x - pose.hip.x - side * HIP_X, limb.ankle.z - pose.hip.z)
      const tall = sqrt(max(0, ((THIGH + SHIN) * 0.995) ** 2 - away * away))
      drop = max(drop, step ** 4 * (pose.hip.y - limb.ankle.y - tall))
    })
    pose.hip.y -= drop
    for (const limb of pose.limbs) limb.wrist.y -= drop * during(0.42, 0.75)
  }

  /** Bones from `pose`. A shoulder leans out as far as `slack` to a hand beyond its reach. */
  function applyPose(slack: number) {
    const onSpine = (at: THREE.Vector3) => at.applyQuaternion(pose.spine).add(pose.hip)
    const put = (bone: THREE.Bone, at: THREE.Vector3, turned: THREE.Quaternion) =>
      bone.quaternion.copy(turned) && bone.position.copy(at)
    put(bones[0]!, pose.hip, pose.spine)
    bones[0]!.scale.y = pose.tall
    pose.limbs.forEach((limb, i) => {
      const side = i ? -1 : 1
      const bone = (index: number) => bones[1 + i * SIDE_BONES + index]!
      const place = (index: number, at: THREE.Vector3, to: THREE.Vector3, back: THREE.Vector3) =>
        lay(bone(index).quaternion, scratch.subVectors(to, bone(index).position.copy(at)), back)
      solve(onSpine(from.set(side * HIP_X, 0, 0)), limb.ankle, THIGH, SHIN, limb.knee)
      place(THIGH_B, from, mid, behind.copy(limb.knee).negate())
      place(SHIN_B, mid, end, behind)
      put(bone(FOOT_B), end, limb.foot)
      bone(TOE_B).rotation.x = limb.toe
      onSpine(from.set(side * SHOULDER.x, SHOULDER.y * pose.tall, SHOULDER.z))
      const short = clamp(from.distanceTo(limb.wrist) - (UPPER + FORE) * 0.94, 0, slack)
      from.addScaledVector(scratch.subVectors(limb.wrist, from).normalize(), short)
      solve(from, limb.wrist, UPPER, FORE, limb.elbow)
      place(UPPER_B, from, mid, limb.elbow)
      place(FORE_B, mid, end, behind.set(0, 0, 1).applyQuaternion(limb.hand))
      put(bone(HAND_B), end, limb.hand)
      for (let f = 0; f < 4; f++) {
        const bent = -side * limb.curl * (0.75 + f * 0.06)
        bone(FINGER_B + f * 3).rotation.set((1.2 - f) * 0.05 * max(0, 1 - limb.curl), 0, bent)
        bone(FINGER_B + f * 3 + 1).rotation.z = bent * 1.12
        bone(FINGER_B + f * 3 + 2).rotation.z = bent * 0.48
      }
      // Beside the index when at rest, and up the near side of what the hand holds.
      const grip = smoothstep(limb.curl, 0.3, 0.8)
      scratch.set(-side * 0.22, -0.86, -0.46).lerp(offset.set(-side * 0.34, -0.14, -0.86), grip)
      layThumb(bone(THUMB_B).quaternion, scratch, az.set(side * lerp(0.45, 0.1, grip), grip, -0.8))
      bone(THUMB_B + 1).rotation.x = -lerp(0.2, 0.35, grip)
    })
  }

  function sit(cabin: Feet.FirstPersonCabin | undefined, eyePos: THREE.Vector3) {
    seatEye.copy(cabin?.eye ?? eyePos)
    if (cabin) seatTurn.copy(cabin.turn)
    else seatTurn.setFromAxisAngle(Y, seatYaw)
    ;[floor, pedalTravel] = [cabin?.floor ?? Feet.STAND_IN_FLOOR, cabin?.pedalTravel ?? 1]
  }
  const reachFor = (yoke: THREE.Vector3) =>
    yokeFromEye.subVectors(yoke, seatEye).applyQuaternion(turn.copy(seatTurn).invert())

  /** Turns the body, and keeps the car's seat while driving and on the way out. */
  function follow(state: FirstPersonBodyUpdate, out: number, dt: number) {
    const { eyePos, cameraYaw, yokeWorldPos, cabin } = state
    const driving = state.mode === 'driving'
    steer = state.steerAngle ?? (driving ? 0 : steer)
    if (state.mode === 'exiting-car') {
      if (!seated) {
        seatYaw = state.yokeYaw ?? seatYaw
        sit(cabin, eyePos)
        if (yokeWorldPos && !cabin)
          seatEye.copy(yokeWorldPos).sub(scratch.copy(yokeFromEye).applyQuaternion(seatTurn))
        else if (yokeWorldPos) reachFor(yokeWorldPos)
        seated = !!yokeWorldPos
      }
      bodyYaw = seatYaw + wrap(cameraYaw - seatYaw) * smoothstep(out, 0.3, 0.95)
      return
    }
    if (state.speed > 0.05) bodyYaw += wrap(cameraYaw - bodyYaw) * ease(7, dt)
    const lag = wrap(cameraYaw - bodyYaw)
    bodyYaw += lag - clamp(lag, -YAW_DEADBAND, YAW_DEADBAND)
    if (driving) bodyYaw = state.yokeYaw ?? bodyYaw
    seatYaw = bodyYaw
    seated = driving
    if (!driving) return
    sit(cabin, eyePos)
    if (yokeWorldPos) reachFor(yokeWorldPos)
    else yokeFromEye.set(...FIRST_PERSON_YOKE.offset)
  }

  function update(state: FirstPersonBodyUpdate) {
    const { eyePos, groundY, mode, stridePhase, scale = 1 } = state
    const dt = clamp(state.dt || 0, 0, 0.1)
    const speed = mode === 'walk' ? max(0, state.speed) / scale : 0
    if (!started) {
      ;[bodyYaw, pace, stride] = [state.cameraYaw, speed, stridePhase]
      lastEye.copy(eyePos)
      started = true
    }
    if (scale !== size) land = Feet.createFootfalls()
    pace = lerp(pace, speed, ease(8, dt))
    const walked = (stridePhase - stride) / scale
    ;[stride, size, time] = [stridePhase, scale, time + dt]
    if (walked > 0 && walked < 1.5) cycle += walked / Feet.cycleLength(pace)
    gait = lerp(gait, smoothstep(speed, 0.02, 0.9), ease(9, dt))
    const out = mode === 'walk' ? 1 : mode === 'driving' ? 0 : clamp(state.exitProgress ?? 0, 0, 1)
    const load = mode === 'driving' ? (state.accelLoad ?? 0) : 0
    const [throttle, brake] = mode === 'driving' ? [state.throttle, state.brake] : [0, 0]
    feet.step(throttle ?? max(0, load), brake ?? max(0, -load), dt, !seated)
    follow(state, out, dt)
    // The feet go the way the eye went, or forward when it did not move like a walker's.
    scratch.subVectors(eyePos, lastEye).setY(0).applyAxisAngle(Y, -bodyYaw)
    const seen = scratch.length() / max(dt, 1e-3)
    if (speed < 0.05 || seen < 0.2 || seen > 15) scratch.set(0, 0, -1)
    heading.lerp(scratch.normalize(), ease(9, dt))
    lastEye.copy(eyePos)
    poseStand(scale === 1 ? state : inBodyLengths(state, scale), dt)
    poseSeat()
    pedals.accelerator = Feet.PEDALS.accelerator.swing * feet.press.accelerator * pedalTravel
    pedals.brake = Feet.PEDALS.brake.swing * feet.press.brake * pedalTravel
    blend(out, (eyePos.y - groundY) / scale, eyePos)
    applyPose(0.05 + 0.25 * (1 - smoothstep(out, 0, 0.3)))
    basis.makeRotationY(bodyYaw).scale(scratch.setScalar(scale))
    basis.setPosition(eyePos.x, groundY, eyePos.z)
    basis.decompose(root.position, root.quaternion, root.scale)
    root.parent?.updateWorldMatrix(true, false)
    if (root.parent) root.applyMatrix4(basis.copy(root.parent.matrixWorld).invert())
    // Three poses a skeleton at the first draw of a frame, which may come before the scene's matrices:
    // the body would trail a moving car by a frame, hands off the yoke.
    root.updateMatrixWorld(true)
    skeleton.update()
  }

  function dispose() {
    root.removeFromParent()
    for (const mesh of meshes) for (const part of [mesh.geometry, mesh.material]) part.dispose()
    for (const part of [surfaces, skeleton]) part.dispose()
  }
  const setVisible = (visible: boolean) => void Object.assign(root, { visible })
  return { root, pedals, update, setVisible, dispose }
}
