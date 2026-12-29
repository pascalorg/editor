import type { Vec3 } from '../procedural-items/recipe'
import { eulerMatrix, matrixEuler } from '../procedural-items/spatial'
import type { DoorNode } from '../schema/nodes/door'
import type { AnyNode } from '../schema/types'

type Axis = 'x' | 'y' | 'z'
const AXES = ['x', 'y', 'z'] as const

export const cleanZero = (value: number) => (Math.abs(value) < 1e-12 ? 0 : value)

/** Normalize a radian angle into (-π, π]. */
export function normalizeAngleRad(rad: number): number {
  let a = ((((rad + Math.PI) % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2)) - Math.PI
  if (a <= -Math.PI + 1e-12) a = Math.PI
  return cleanZero(a)
}

export const flipLeftRight = (side: 'left' | 'right'): 'left' | 'right' =>
  side === 'left' ? 'right' : 'left'

export const flipHandleSide = (side: DoorNode['handleSide']): DoorNode['handleSide'] =>
  side === 'center' ? side : flipLeftRight(side)

/** Of the two XYZ readings of a turn, the one that keeps a level body's turn in its yaw. */
function uprightEuler(matrix: number[]): Vec3 {
  const read = matrixEuler(matrix)
  const other: Vec3 = [
    read[0] > 0 ? read[0] - Math.PI : read[0] + Math.PI,
    (read[1] < 0 ? -Math.PI : Math.PI) - read[1],
    read[2] > 0 ? read[2] - Math.PI : read[2] + Math.PI,
  ]
  const tilt = ([x, , z]: Vec3) => Math.abs(x) + Math.abs(z)
  return (tilt(other) < tilt(read) - 1e-9 ? other : read).map(cleanZero) as Vec3
}

const isUpright = ([x, , z]: Vec3) => Math.abs(x) < 1e-12 && Math.abs(z) < 1e-12

/** An XYZ turn, turned again about the vertical. */
export function turnedRotation(rotation: Vec3, yaw: number): Vec3 {
  if (isUpright(rotation)) return [0, normalizeAngleRad(rotation[1] + yaw), 0]
  const cos = Math.cos(yaw)
  const sin = Math.sin(yaw)
  const m = eulerMatrix(rotation)
  return uprightEuler([
    ...[0, 1, 2].map((j) => cos * m[j]! + sin * m[6 + j]!),
    ...m.slice(3, 6),
    ...[0, 1, 2].map((j) => cos * m[6 + j]! - sin * m[j]!),
  ])
}

/**
 * The turn of a body seen in a mirror square to `across`. No turn alone mirrors a body: it is also
 * turned over along `body`, an axis of its own.
 */
export function mirroredRotation(rotation: Vec3, across: 'x' | 'z', body: Axis = 'x'): Vec3 {
  if (isUpright(rotation) && body !== 'y') {
    const yaw = across === body ? -rotation[1] : Math.PI - rotation[1]
    return [0, normalizeAngleRad(yaw), 0]
  }
  return uprightEuler(
    eulerMatrix(rotation).map(
      (value, i) =>
        value * (AXES[Math.floor(i / 3)] === across ? -1 : 1) * (AXES[i % 3] === body ? -1 : 1),
    ),
  )
}

const STRAIGHT_FITTINGS = new Set(['coupling', 'cleanout', 'reducer', 'transition', 'end-cap'])

/**
 * The axis of its own a kind is turned over along when it is mirrored: one that leaves every port
 * it has where the mirror shows it, so that what is joined to it stays joined.
 */
export function mirroredBodyAxis(node: AnyNode): Axis {
  if (node.type === 'pipe-trap' || node.type === 'hvac-equipment') return 'z'
  if (node.type !== 'pipe-fitting' && node.type !== 'duct-fitting') return 'x'
  const { fittingType } = node as { fittingType?: string }
  return STRAIGHT_FITTINGS.has(fittingType ?? '') ? 'z' : 'y'
}
