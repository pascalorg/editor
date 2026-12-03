import type { Frame } from '@pascal-app/core/procedural-items'
import {
  linkVisuals,
  type RobotDescription,
  type RobotJoint,
  type RobotOrigin,
  type RobotShape,
  robotTopology,
  type Vec3,
} from './urdf'

type JointValues = Readonly<Record<string, number>>
/** A rigid transform in URDF coordinates: row-major rotation `r`, translation `t`. */
type Transform = { r: number[]; t: Vec3 }

const IDENTITY: Transform = { r: [1, 0, 0, 0, 1, 0, 0, 0, 1], t: [0, 0, 0] }

/** URDF (x forward, y left, z up) is the node's frame turned Y-up: (x, y, z) → (x, z, −y). */
const toNode = ([x, y, z]: readonly number[]): Vec3 => [x!, z!, -y!]

function multiply(a: number[], b: number[]): number[] {
  const out: number[] = []
  for (let row = 0; row < 3; row++)
    for (let column = 0; column < 3; column++)
      out.push(
        a[row * 3]! * b[column]! +
          a[row * 3 + 1]! * b[3 + column]! +
          a[row * 3 + 2]! * b[6 + column]!,
      )
  return out
}

function apply(r: number[], [x, y, z]: readonly number[]): Vec3 {
  return [
    r[0]! * x! + r[1]! * y! + r[2]! * z!,
    r[3]! * x! + r[4]! * y! + r[5]! * z!,
    r[6]! * x! + r[7]! * y! + r[8]! * z!,
  ]
}

function compose(a: Transform, b: Transform): Transform {
  const moved = apply(a.r, b.t)
  return { r: multiply(a.r, b.r), t: [moved[0] + a.t[0], moved[1] + a.t[1], moved[2] + a.t[2]] }
}

/** Fixed-axis roll, pitch, yaw: Rz(yaw) · Ry(pitch) · Rx(roll). */
function rpyMatrix([roll, pitch, yaw]: Vec3): number[] {
  const [cr, sr, cp, sp, cy, sy] = [
    Math.cos(roll),
    Math.sin(roll),
    Math.cos(pitch),
    Math.sin(pitch),
    Math.cos(yaw),
    Math.sin(yaw),
  ]
  return [
    cy * cp,
    cy * sp * sr - sy * cr,
    cy * sp * cr + sy * sr,
    sy * cp,
    sy * sp * sr + cy * cr,
    sy * sp * cr - cy * sr,
    -sp,
    cp * sr,
    cp * cr,
  ]
}

function originTransform({ xyz, rpy }: RobotOrigin): Transform {
  return { r: rpyMatrix(rpy), t: [...xyz] }
}

function unit(axis: Vec3): Vec3 {
  const length = Math.hypot(axis[0], axis[1], axis[2])
  return length > 0 ? [axis[0] / length, axis[1] / length, axis[2] / length] : [1, 0, 0]
}

/** A turn of `angle` about the unit `axis` (Rodrigues). */
function axisAngle([x, y, z]: Vec3, angle: number): number[] {
  const c = Math.cos(angle)
  const s = Math.sin(angle)
  const k = 1 - c
  return [
    c + x * x * k,
    x * y * k - z * s,
    x * z * k + y * s,
    y * x * k + z * s,
    c + y * y * k,
    y * z * k - x * s,
    z * x * k - y * s,
    z * y * k + x * s,
    c + z * z * k,
  ]
}

const clamp = (value: number, limits: RobotJoint['limits']) =>
  limits ? Math.min(Math.max(value, limits.lower), limits.upper) : value

/** A stored value for a joint: an own, finite number, else none. */
function storedValue(values: JointValues, name: string): number | undefined {
  if (!(values && typeof values === 'object' && Object.hasOwn(values, name))) return undefined
  const value = values[name]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/**
 * What each joint shows for these values: a missing value is 0; revolute and prismatic clamp to
 * their limits, continuous do not; a mimic joint follows its leader's applied value × multiplier +
 * offset, then its own limits, and a value stored for it is ignored. Fixed, floating and planar
 * joints rest at their origin. Leaders are evaluated before the joints that follow them.
 */
function appliedJointValues(
  description: RobotDescription,
  values: JointValues,
): Map<string, number> {
  const applied = new Map<string, number>()
  for (const joint of robotTopology(description).joints) {
    let value = 0
    if (joint.type === 'revolute' || joint.type === 'prismatic' || joint.type === 'continuous') {
      const raw = joint.mimic
        ? applied.get(joint.mimic.joint)! * joint.mimic.multiplier + joint.mimic.offset
        : (storedValue(values, joint.name) ?? 0)
      value = joint.type === 'continuous' ? raw : clamp(raw, joint.limits)
    }
    applied.set(joint.name, value)
  }
  return applied
}

function jointTransform(joint: RobotJoint, value: number): Transform {
  const origin = originTransform(joint.origin)
  if (value === 0) return origin
  const axis = unit(joint.axis)
  const motion: Transform =
    joint.type === 'prismatic'
      ? { r: IDENTITY.r, t: [axis[0] * value, axis[1] * value, axis[2] * value] }
      : { r: axisAngle(axis, value), t: [0, 0, 0] }
  return compose(origin, motion)
}

/** Every link's pose in URDF coordinates, the root link at the identity, parents first. */
function linkTransforms(
  description: RobotDescription,
  values: JointValues,
): Map<string, Transform> {
  const applied = appliedJointValues(description, values)
  const transforms = new Map<string, Transform>()
  for (const { link, joint } of robotTopology(description).links)
    transforms.set(
      link,
      joint
        ? compose(transforms.get(joint.parent)!, jointTransform(joint, applied.get(joint.name)!))
        : IDENTITY,
    )
  return transforms
}

function nodeFrame({ r, t }: Transform): Frame {
  return {
    position: toNode(t),
    axes: [
      toNode([r[0]!, r[3]!, r[6]!]),
      toNode([r[1]!, r[4]!, r[7]!]),
      toNode([r[2]!, r[5]!, r[8]!]),
    ],
  }
}

/**
 * Every link's frame in the robot node's frame (Y up) for these joint values, as the applied values
 * place it (`appliedJointValues`). A joint's origin (xyz, then rpy) comes first, then its turn
 * about or slide along its unit axis.
 */
export function robotLinkFrames(
  description: RobotDescription,
  jointValues: JointValues,
): Record<string, Frame> {
  const frames = Object.create(null) as Record<string, Frame>
  for (const [link, transform] of linkTransforms(description, jointValues))
    frames[link] = nodeFrame(transform)
  return frames
}

/** A primitive's bounds in its own frame; null for a mesh (unknown until its file is read). */
function shapeBounds({ geometry }: RobotShape): { min: Vec3; max: Vec3 } | null {
  switch (geometry.kind) {
    case 'box': {
      const [x, y, z] = geometry.size.map((size) => size / 2) as Vec3
      return { min: [-x, -y, -z], max: [x, y, z] }
    }
    case 'cylinder': {
      const { radius, length } = geometry
      return { min: [-radius, -radius, -length / 2], max: [radius, radius, length / 2] }
    }
    case 'sphere': {
      const { radius } = geometry
      return { min: [-radius, -radius, -radius], max: [radius, radius, radius] }
    }
    case 'mesh':
      return null
  }
}

/**
 * The axis-aligned bounds, in the node frame, of every visual at these joint values: each
 * primitive's own box turned into the node frame. Null when a visual is a mesh or there is none.
 */
export function robotExtent(
  description: RobotDescription,
  jointValues: JointValues,
): { min: Vec3; max: Vec3 } | null {
  const transforms = linkTransforms(description, jointValues)
  const min: Vec3 = [Infinity, Infinity, Infinity]
  const max: Vec3 = [-Infinity, -Infinity, -Infinity]
  for (const [link, linkTransform] of transforms) {
    for (const visual of linkVisuals(description, link)) {
      const bounds = shapeBounds(visual)
      if (!bounds) return null
      const transform = compose(linkTransform, originTransform(visual.origin))
      for (const x of [bounds.min[0], bounds.max[0]])
        for (const y of [bounds.min[1], bounds.max[1]])
          for (const z of [bounds.min[2], bounds.max[2]]) {
            const moved = apply(transform.r, [x, y, z])
            const point = toNode([
              moved[0] + transform.t[0],
              moved[1] + transform.t[1],
              moved[2] + transform.t[2],
            ])
            for (const axis of [0, 1, 2] as const) {
              min[axis] = Math.min(min[axis], point[axis])
              max[axis] = Math.max(max[axis], point[axis])
            }
          }
    }
  }
  return min.every(Number.isFinite) ? { min, max } : null
}
