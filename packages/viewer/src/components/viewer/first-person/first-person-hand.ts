import * as THREE from 'three'
import { type Field, normalAt, sculpt, smin } from './sculpt'

const { smoothstep, clamp, lerp } = THREE.MathUtils
const { abs, exp, hypot, max, min, sin } = Math

/**
 * The right hand, in millimetres from the wrist: fingers down -Y, the back toward +X, the thumb's
 * side toward -Z. It is sculpted with its fingers spread and its thumb out, which keeps them apart,
 * then brought to the straight pose of the skeleton.
 */
type Digit = {
  /** Its first joint, and the distances from there to the two next ones and to the tip. */
  at: readonly [number, number, number]
  joints: readonly [number, number]
  length: number
  radii: readonly [number, number, number, number]
  nail: readonly [width: number, length: number]
  /** From the straight pose to the sculpted one. */
  turn: THREE.Quaternion
  back: THREE.Quaternion
  /** The rows of `back`, and its phalanges for `taper`. */
  axes: Float64Array
  bones: Float64Array
  thumb: boolean
}

const X = new THREE.Vector3(1, 0, 0)

/** Lays a thumb, which has its nail toward -Z when straight, along a direction. */
export function layThumb(out: THREE.Quaternion, along: THREE.Vector3, nail: THREE.Vector3) {
  const y = along.clone().normalize().negate()
  const x = nail.clone().negate()
  x.crossVectors(y, x).normalize()
  return out.setFromRotationMatrix(new THREE.Matrix4().makeBasis(x, y, x.clone().cross(y)))
}

const shape = (
  one: Pick<Digit, 'at' | 'joints' | 'length' | 'radii' | 'nail' | 'turn' | 'thumb'>,
): Digit => {
  const back = one.turn.clone().invert()
  const { elements } = new THREE.Matrix3().setFromMatrix4(
    new THREE.Matrix4().makeRotationFromQuaternion(one.turn),
  )
  const [r0, r1, r2, r3] = one.radii
  const [a, b] = one.joints
  const bones = [0, 0, 0, r0, a, 0.3, 0, r1, a, 0.3, 0, r1, b, 0, 0, r2]
  bones.push(b, 0, 0, r2, one.length - r3, -0.5, 0, r3)
  return { ...one, back, axes: Float64Array.from(elements), bones: Float64Array.from(bones) }
}
const finger = (
  at: Digit['at'],
  joints: Digit['joints'],
  length: number,
  radii: Digit['radii'],
  nail: Digit['nail'],
  spread: number,
): Digit => {
  const turn = new THREE.Quaternion().setFromAxisAngle(X, spread)
  return shape({ at, joints, length, radii, nail, turn, thumb: false })
}
const FINGERS = [
  finger([1, -86, -28], [44, 69], 91, [10.2, 8.8, 7.7, 6.8], [5.3, 6.2], 0.085),
  finger([2.6, -90, -9.5], [48, 77], 100, [10.4, 9, 7.8, 6.9], [5.6, 6.6], 0.015),
  finger([1.4, -86.5, 9], [44, 71], 94, [9.8, 8.5, 7.4, 6.6], [5.2, 6.2], -0.06),
  finger([-1.6, -78, 26], [34, 54], 75, [8.7, 7.4, 6.5, 5.7], [4.2, 5.1], -0.16),
]
const THUMB: Digit = (() => {
  const turn = layThumb(
    new THREE.Quaternion(),
    new THREE.Vector3(-0.3, -0.76, -0.58),
    new THREE.Vector3(0.3, 0.4, -0.85),
  )
  return shape({
    at: [-13, -51, -37],
    joints: [33, 33],
    length: 62,
    radii: [12.4, 10.2, 10.2, 8.8],
    nail: [7, 7.6],
    turn,
    thumb: true,
  })
})()
const DIGITS = [...FINGERS, THUMB]

/** The joints of each digit in the straight pose, in metres from the wrist: index first. */
export const HAND_JOINTS = DIGITS.map(({ at, joints, thumb }) =>
  [0, ...(thumb ? joints.slice(0, 1) : joints)].map((down) =>
    new THREE.Vector3(at[0], at[1] - down, at[2]).multiplyScalar(0.001),
  ),
)

/** Distance to a capsule that tapers, the `i`th of a table: x, y, z and radius of either end. */
function taper(x: number, y: number, z: number, table: Float64Array, i: number) {
  const at = i * 8
  const ax = table[at]!
  const ay = table[at + 1]!
  const az = table[at + 2]!
  const ar = table[at + 3]!
  const dx = table[at + 4]! - ax
  const dy = table[at + 5]! - ay
  const dz = table[at + 6]! - az
  const px = x - ax
  const py = y - ay
  const pz = z - az
  let t = (px * dx + py * dy + pz * dz) / (dx * dx + dy * dy + dz * dz)
  t = max(0, min(1, t))
  const [ex, ey, ez] = [px - t * dx, py - t * dy, pz - t * dz]
  return Math.sqrt(ex * ex + ey * ey + ez * ez) - ar - t * (table[at + 7]! - ar)
}
const ball = (x: number, y: number, z: number, cx: number, cy: number, cz: number, r: number) =>
  hypot(x - cx, y - cy, z - cz) - r

// Flesh and bone of the palm, each blended into the ones before it.
const PALM = Float64Array.from(
  [
    ...FINGERS.map(({ at: [x, y, z], radii }) => [2, -10, z * 0.5, 13.2, x, y, z, radii[0] + 0.4]),
    // The heel of the thumb, the edge of the hand, and the pads under the fingers.
    [-3, -12, -11, 12.4, -11, -46, -33, 14],
    [-2.5, -10, 12.5, 12, -5, -70, 26, 9.4],
    [-3.2, -91, -25, 7.4, -3.6, -95, 4, 7.4],
    [-3.6, -95, 4, 7.4, -3.8, -85, 25, 6.4],
    // The web between the thumb and the index.
    [-7, -40, -27, 8.4, -2.5, -74, -29, 7.2],
  ].flat(),
)
const TENDONS = Float64Array.from(
  FINGERS.flatMap(({ at: [x, y, z], radii }) => {
    return [13.6, -20, z * 0.4, 1.8, x + radii[0] - 1.4, y + 13, z, 1.9]
  }),
)
// Veins of the back of the hand.
const VEINS = Float64Array.from(
  [
    [13.7, -24, 14, 1.2, 12.8, -50, 9, 1.2],
    [12.8, -50, 9, 1.2, 10, -71, 17.5, 1],
    [13.7, -28, -8, 1, 12.4, -56, -18, 1.1],
  ].flat(),
)
/** Where two forms meet, rounded over `k`. */
const smax = (a: number, b: number, k: number) => -smin(-a, -b, k)

function palm(x: number, y: number, z: number) {
  // The fingers alone go this far down.
  if (y < -125) return -y - 104
  // The forearm is an oval that flares toward the elbow.
  const up = clamp(y / 90, 0, 1)
  const [rx, rz] = [lerp(18.6, 23, up), lerp(26.4, 30, up)]
  const oval = (hypot(x / rx, z / rz) - 1) * rx
  let d = smin(smax(max(oval, y - 68), -y - 36, 26), ball(x, y, z, 8.6, 14, 17, 8.4), 13)
  for (let i = 0; i < PALM.length / 8; i++) d = smin(d, taper(x, y, z, PALM, i), 13)
  if (d > 5) return d
  for (const { at, radii } of FINGERS)
    d = smin(d, ball(x, y, z, at[0] + 2.7, at[1], at[2], radii[0] * 0.93), 5)
  for (let i = 0; i < 4; i++) d = smin(d, taper(x, y, z, TENDONS, i), 6)
  for (let i = 0; i < 3; i++) d = smin(d, taper(x, y, z, VEINS, i), 5)
  return d
}

/** A point in the frame of a digit: distance down it, toward its nail, and across. */
const place = { s: 0, up: 0, across: 0 }
function along({ at, axes, thumb }: Digit, x: number, y: number, z: number) {
  const [px, py, pz] = [x - at[0], y - at[1], z - at[2]]
  const a = axes[0]! * px + axes[1]! * py + axes[2]! * pz
  const c = axes[6]! * px + axes[7]! * py + axes[8]! * pz
  place.s = -(axes[3]! * px + axes[4]! * py + axes[5]! * pz)
  place.up = thumb ? -c : a
  place.across = thumb ? a : c
  return place
}

const fold = (s: number, at: number, width: number) => exp(-(((s - at) / width) ** 2))
/** Depth of the lines of a digit: under its joints, over them, and around its nail. */
function lines({ joints, length, nail, thumb }: Digit, s: number, up: number, across: number) {
  const [under, over] = [smoothstep(-up, 0, 5), smoothstep(up, 2, 6)]
  let depth = under * 0.75 * fold(s, joints[0], 1.5)
  if (!thumb) {
    depth += under * 0.6 * (fold(s, joints[1], 1.4) + fold(s, joints[0] * 0.5, 1.4))
    depth += over * 0.22 * (fold(s, joints[1] - 1.7, 1.2) + fold(s, joints[1] + 1.9, 1.2))
  }
  // They bow around the knuckle.
  const bow = 0.004 * across * across
  for (const side of [-1, 0, 1])
    depth += over * 0.32 * fold(s + side * bow, joints[0] + side * 3.6, 1.35)
  const [half, reach] = nail
  const edge = (abs(across / half) ** 3 + abs((s - (length - reach - 0.6)) / reach) ** 3) ** (1 / 3)
  return { depth, bed: over * (1 - smoothstep(edge, 0.86, 1.22)) }
}

function digit(one: Digit, x: number, y: number, z: number, detail: boolean) {
  const { s, up, across } = along(one, x, y, z)
  const { joints, length, radii, thumb, bones } = one
  const [r0, r1, , r3] = radii
  // Too far to matter to what it blends with.
  const beyond = s < 0 ? -s : s > length ? s - length : 0
  const bound = Math.sqrt(beyond * beyond + up * up + across * across) - r0 - 3
  if (bound > 12) return bound
  const tip = length - r3
  // The last phalanx is wider than it is thick.
  const a = across * (1 - 0.1 * smoothstep(s, joints[1] - 6, joints[1] + 8))
  let d = taper(s, up, a, bones, 0)
  if (!thumb) d = smin(d, taper(s, up, a, bones, 1), 3)
  d = smin(d, taper(s, up, a, bones, 2), 3)
  if (d > 6) return d
  d = smin(d, ball(s, up, a, joints[0], 1.1, 0, r1 * 0.95), 6)
  d = smin(d, ball(s, up, a, joints[0] * 0.52, -2.3, 0, lerp(r0, r1, 0.5) * 0.92), 6)
  if (!thumb) d = smin(d, ball(s, up, a, (joints[0] + joints[1]) / 2, -1.9, 0, r1 * 0.88), 5)
  d = smin(d, ball(s, up, a, tip - r3 * 0.75, -1.5, 0, r3 * 1.04), 5)
  if (!detail || d > 3 || d < -3) return d
  const { depth, bed } = lines(one, s, up, across)
  return d + depth + bed * 0.5
}

const hand =
  (detail: boolean): Field =>
  (x, y, z) => {
    let fingers = Number.POSITIVE_INFINITY
    if (y < -60)
      for (const one of FINGERS) fingers = smin(fingers, digit(one, x, y, z, detail), 2.4)
    const d = smin(palm(x, y, z), fingers, 7)
    return y < -30 && z < 0 ? smin(d, digit(THUMB, x, y, z, detail), 9) : d
  }

/** Up to two bones of a point, as places in the hand: -2 the forearm, -1 the hand, then digits. */
export type HandWeight = readonly [bone: number, next: number, share: number]
const BONES_PER_FINGER = 3

function weigh(
  x: number,
  y: number,
  z: number,
): { digit: Digit | null; share: number; weight: HandWeight } {
  if (y > -16) return { digit: null, share: 0, weight: [-2, -1, smoothstep(-y, -14, 14)] }
  let [best, nearest] = [0, Number.POSITIVE_INFINITY]
  DIGITS.forEach((one, i) => {
    const d = digit(one, x, y, z, false)
    if (d < nearest) [best, nearest] = [i, d]
  })
  const one = DIGITS[best]!
  const { s } = along(one, x, y, z)
  const [band, reach] = one.thumb ? [13, 15] : [9, 9]
  const share = smoothstep(s, -band, band) * (1 - smoothstep(nearest, 0.5, reach))
  const first = best * BONES_PER_FINGER
  const joints = one.thumb ? one.joints.slice(0, 1) : one.joints
  for (let i = joints.length - 1; i >= 0; i--) {
    const bend = smoothstep(s, joints[i]! - 6, joints[i]! + 6)
    if (bend > 0) return { digit: one, share: 1, weight: [first + i, first + i + 1, bend] }
  }
  return { digit: one, share, weight: [-1, first, share] }
}

const straight = new THREE.Matrix3()
const [turned, offset] = [new THREE.Matrix4(), new THREE.Vector3()]
/** Takes a sculpted point or normal to the straight pose, so that its bones bring it back. */
function straighten(one: Digit, share: number, at: THREE.Vector3, normal: THREE.Vector3) {
  straight.setFromMatrix4(turned.makeRotationFromQuaternion(one.turn)).multiplyScalar(share)
  for (const i of [0, 4, 8]) straight.elements[i]! += 1 - share
  straight.invert()
  offset.fromArray(one.at)
  at.sub(offset).applyMatrix3(straight).add(offset)
  normal.applyMatrix3(straight).normalize()
}

export type HandForm = {
  geometry: THREE.BufferGeometry
  weights: HandWeight[]
  /** Linear multipliers of the colour of the skin. */
  tints: number[]
}

function finish(position: number[], normals: number[], index: number[]) {
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute(
    'position',
    new THREE.Float32BufferAttribute(position, 3).applyMatrix4(METRES),
  )
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3))
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute((position.length / 3) * 2, 2))
  return geometry.setIndex(index)
}
const METRES = new THREE.Matrix4().makeScale(0.001, 0.001, 0.001)

function createSkin(): HandForm {
  const field = hand(true)
  const { position, index } = sculpt(field, [-62, -196, -98], [32, 72, 48], 1.9)
  const [normals, weights, tints] = [[] as number[], [] as HandWeight[], [] as number[]]
  const [at, normal, facing] = [new THREE.Vector3(), new THREE.Vector3(), [0, 0, 0]]
  for (let i = 0; i < position.length; i += 3) {
    const [x, y, z] = [position[i]!, position[i + 1]!, position[i + 2]!]
    normalAt(facing, field, x, y, z, 0.4)
    const [nx, ny, nz] = facing as [number, number, number]
    const { digit: one, share, weight } = weigh(x, y, z)
    weights.push(weight)

    // Blood shows at the knuckles, the tips and the palm; light is lost in folds and between fingers.
    let blush = 0.4 * smoothstep(-nx, 0.1, 0.8)
    let crease = 0
    if (one) {
      const { s, up, across } = along(one, x, y, z)
      const { depth } = lines(one, s, up, across)
      crease = min(1, depth)
      const top = smoothstep(up, 0, 5)
      blush += 0.5 * top * fold(s, one.joints[0], 7) + 0.35 * top * fold(s, 0, 9)
      blush += 0.65 * smoothstep(s, one.length - 17, one.length - 2)
    }
    const open = clamp(field(x + nx * 7, y + ny * 7, z + nz * 7) / 7, 0, 1)
    const patchy = 0.02 * (sin(x * 0.31 + z * 0.17) + sin(y * 0.23 - z * 0.29))
    const shade = (1 - 0.16 * crease) * lerp(0.6, 1, open) + patchy
    const warm = blush + 0.55 * crease + 0.5 * (1 - open)
    tints.push(shade * (1 + 0.03 * warm), shade * (1 - 0.15 * warm), shade * (1 - 0.19 * warm))

    at.set(x, y, z)
    normal.set(nx, ny, nz)
    if (one && share > 0) straighten(one, share, at, normal)
    at.toArray(position, i)
    normals.push(normal.x, normal.y, normal.z)
  }
  return { geometry: finish(position, normals, index), weights, tints }
}

/** A plate seated in the bed that the skin leaves for it, paler at its free edge and its moon. */
function createNail(one: Digit, bone: number): HandForm {
  const field = hand(false)
  const [half, reach] = one.nail
  const middle = one.length - reach - 0.6
  const point = new THREE.Vector3()
  const spot = (s: number, up: number, across: number) => {
    if (one.thumb) point.set(across, -s, -up)
    else point.set(up, -s, across)
    return point.applyQuaternion(one.turn).add(offset.fromArray(one.at))
  }
  const height = (s: number) => {
    let [low, high] = [0, 16]
    for (let i = 0; i < 18; i++) {
      const up = (low + high) / 2
      const { x, y, z } = spot(s, up, 0)
      if (field(x, y, z) < 0) low = up
      else high = up
    }
    return low
  }
  const [root, edge] = [height(middle - reach * 0.7), height(middle + reach * 0.55)]
  const [rows, cols] = [14, 18]
  const [position, index, weights, tints] = [
    [] as number[],
    [] as number[],
    [] as HandWeight[],
    [] as number[],
  ]
  for (const under of [0, 1])
    for (let i = 0; i <= rows; i++)
      for (let j = 0; j <= cols; j++) {
        const [v, u] = [(i / rows) * 2 - 1, (j / cols) * 2 - 1]
        const width = half * (1 - abs(v) ** 3.4 * (v < 0 ? 0.62 : 0.3))
        const s = middle + reach * v - (v > 0 ? 0.9 : -1.1) * u * u * abs(v)
        const slope = lerp(root, edge, (v + 0.7) / 1.25)
        const curve = half * 0.62 * (1 - Math.sqrt(1 - (0.86 * u) ** 2)) * (width / half)
        const { x, y, z } = spot(s, slope - 0.12 - curve - under * 0.7, u * width)
        position.push(
          ...new THREE.Vector3(x, y, z)
            .sub(offset.fromArray(one.at))
            .applyQuaternion(one.back)
            .add(offset)
            .toArray(),
        )
        weights.push([bone, bone, 0])
        const pale =
          smoothstep(v, 0.74, 0.86) * 0.8 +
          0.4 * (1 - smoothstep(hypot(u * 0.9, v + 1.05), 0.36, 0.46))
        tints.push(1 + 0.06 * pale, 1 + 0.26 * pale, 1 + 0.3 * pale)
      }
  const stride = cols + 1
  const layer = stride * (rows + 1)
  const quad = (a: number, b: number, c: number, d: number) => index.push(a, b, c, a, c, d)
  for (let i = 0; i < rows; i++)
    for (let j = 0; j < cols; j++) {
      const a = i * stride + j
      quad(a, a + 1, a + stride + 1, a + stride)
      quad(layer + a, layer + a + stride, layer + a + stride + 1, layer + a + 1)
    }
  for (let i = 0; i < rows; i++) {
    const [a, b] = [i * stride, i * stride + cols]
    quad(a, a + stride, layer + a + stride, layer + a)
    quad(b, layer + b, layer + b + stride, b + stride)
  }
  for (let j = 0; j < cols; j++) {
    const [a, b] = [j, rows * stride + j]
    quad(a, layer + a, layer + a + 1, a + 1)
    quad(b, b + 1, layer + b + 1, layer + b)
  }
  if (one.thumb) index.reverse()
  const geometry = finish(
    position,
    position.map(() => 0),
    index,
  )
  geometry.computeVertexNormals()
  return { geometry, weights, tints }
}

let sculpted: { skin: HandForm; nails: HandForm[] } | null = null
/** Made once: the rigs that come and go with a walk or a drive copy it. */
export function handForms() {
  sculpted ??= {
    skin: createSkin(),
    nails: DIGITS.map((one, i) => createNail(one, i * BONES_PER_FINGER + (one.thumb ? 1 : 2))),
  }
  return sculpted
}
