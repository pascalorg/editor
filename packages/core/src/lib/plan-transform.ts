import { cleanZero, normalizeAngleRad } from './plan-node-rotation'

export type PlanTransformOp =
  | { kind: 'translate'; dx: number; dz: number }
  | { kind: 'rotate'; angleDeg: number; center: readonly [number, number] }
  | { kind: 'mirror'; axis: 'x' | 'z'; axisCoord: number }

/** Transform a 2D plan point `[x, z]` by a single plan transform operation. */
export function transformPlanPoint(
  point: readonly [number, number],
  op: PlanTransformOp,
): [number, number] {
  const [x, z] = point
  if (op.kind === 'translate') {
    return [cleanZero(x + op.dx), cleanZero(z + op.dz)]
  }
  if (op.kind === 'mirror') {
    return op.axis === 'x'
      ? [cleanZero(2 * op.axisCoord - x), cleanZero(z)]
      : [cleanZero(x), cleanZero(2 * op.axisCoord - z)]
  }
  const rad = (op.angleDeg * Math.PI) / 180
  const c = Math.cos(rad)
  const s = Math.sin(rad)
  const rx = x - op.center[0]
  const rz = z - op.center[1]
  return [cleanZero(op.center[0] + rx * c + rz * s), cleanZero(op.center[1] - rx * s + rz * c)]
}

/** Transform a 2D relative vector `[dx, dz]` (ignores translation / center offsets). */
export function transformPlanVector(
  vec: readonly [number, number],
  op: PlanTransformOp,
): [number, number] {
  const [dx, dz] = vec
  if (op.kind === 'translate') return [cleanZero(dx), cleanZero(dz)]
  if (op.kind === 'mirror') {
    return op.axis === 'x' ? [cleanZero(-dx), cleanZero(dz)] : [cleanZero(dx), cleanZero(-dz)]
  }
  const rad = (op.angleDeg * Math.PI) / 180
  const c = Math.cos(rad)
  const s = Math.sin(rad)
  return [cleanZero(dx * c + dz * s), cleanZero(-dx * s + dz * c)]
}

/**
 * Transform a Y-axis yaw angle (radians, Three.js right-handed Y-up where local forward is +Z
 * and world forward is `(sin(yaw), 0, cos(yaw))`):
 * - `translate`: unchanged
 * - `rotate`: `yaw + degToRad(angleDeg)`
 * - `mirror` across X (`x' = 2c - x`): `yaw -> -yaw`
 * - `mirror` across Z (`z' = 2c - z`): `yaw -> Math.PI - yaw`
 */
export function transformPlanYaw(yaw: number, op: PlanTransformOp): number {
  if (op.kind === 'translate') return yaw
  if (op.kind === 'rotate') return normalizeAngleRad(yaw + (op.angleDeg * Math.PI) / 180)
  return op.axis === 'x' ? normalizeAngleRad(-yaw) : normalizeAngleRad(Math.PI - yaw)
}

export function transformRing(
  ring: ReadonlyArray<readonly [number, number]>,
  op: PlanTransformOp,
): [number, number][] {
  const next = ring.map((pt) => transformPlanPoint(pt, op))
  // Single-axis reflection flips orientation (det = -1); reverse ring to keep CCW winding.
  return op.kind === 'mirror' ? next.reverse() : next
}
