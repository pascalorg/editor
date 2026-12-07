import type { EvaluatedMotion, EvaluatedShape, Expr, Recipe, Vec3 } from './recipe'
import {
  type Bounds,
  boundsOf,
  boxCorners,
  composePoses,
  eulerPose,
  hingePose,
  IDENTITY_POSE,
  type Pose,
  poseDirection,
  posePoint,
  rotateVector,
  sweptEllipsoidBounds,
  sweptHingeBounds,
  sweptPointsBounds,
} from './spatial'

// v2 part trees and joints (AK-04). A part may hang from a parent part (moving with it) and be
// authored in its own frame; a joint turns or slides it relative to that parent. Joints
// evaluate to the same EvaluatedMotion records as flat `part.motion`, with the joint id equal
// to the child part id, so controllers, clips and baked extras keep their contract. Nested
// groups carry `parent`; axes off the principal directions carry `direction`.

type Part = Recipe['parts'][number]
type Joint = NonNullable<Recipe['joints']>[number]
export type PartPlacement = {
  /** Rest pose of the part's frame in design space, joint included. */
  pose: Pose
  /** The motion group the part's shapes and light ride in, if any. */
  group?: string
  /** The group's motion, on the instance that owns the joint. */
  motion?: EvaluatedMotion
}
const LIMITS = { hinge: Math.PI, slide: 5, spin: 20 } as const
const KIND = { revolute: 'hinge', prismatic: 'slide', continuous: 'spin' } as const

export function usesPartTree(recipe: Recipe): boolean {
  // An explicitly present joints array, even empty, is v2 content.
  return Boolean(
    recipe.joints !== undefined || recipe.parts.some((part) => part.parent || part.frame),
  )
}

/** Structural checks that need no parameter values. */
export function validatePartTree(recipe: Recipe) {
  const parts = new Map(recipe.parts.map((part) => [part.id, part]))
  const joints = new Map<string, Joint>()
  for (const joint of recipe.joints ?? []) {
    const part = parts.get(joint.child)
    if (!part) throw new Error(`Unknown joint part ${joint.child}`)
    if (joints.has(joint.child)) throw new Error(`Part ${joint.child} has more than one joint`)
    if (part.motion) throw new Error(`Part ${joint.child} has both a motion and a joint`)
    joints.set(joint.child, joint)
    const timed = [joint.delay, joint.duration, joint.easing].some((v) => v !== undefined)
    const valued = [joint.open, joint.rest, joint.range].some((v) => v !== undefined)
    if (joint.kind === 'fixed' && (valued || timed || joint.speed !== undefined))
      throw new Error(`Fixed joint ${joint.child} takes no values, speed or timing`)
    if (
      (joint.kind === 'revolute' || joint.kind === 'prismatic') &&
      (joint.open === undefined || joint.speed !== undefined)
    )
      throw new Error(`Joint ${joint.child} needs an open value and no speed`)
    if (
      joint.kind === 'continuous' &&
      (joint.speed === undefined || joint.open !== undefined || joint.range || timed)
    )
      throw new Error(
        `Continuous joint ${joint.child} needs a speed and no open value, range or timing`,
      )
  }
  for (const part of recipe.parts) {
    if (part.motion && (part.parent || part.frame))
      throw new Error(`Part ${part.id} with a flat motion cannot sit in a part tree`)
    if (!part.parent) continue
    if (part.parent === part.id || !parts.has(part.parent))
      throw new Error(`Unknown parent ${part.parent} for ${part.id}`)
    if (parts.get(part.parent)!.motion)
      throw new Error(`Part ${part.id} cannot hang from ${part.parent}, which has a flat motion`)
    let depth = 0
    for (let at: Part | undefined = part; at?.parent; at = parts.get(at.parent))
      if (++depth > 8) throw new Error(`Part tree around ${part.id} is cyclic or deeper than 8`)
  }
  return joints
}

/** True when the part or an ancestor moves (so it cannot carry supports or surfaces). */
export function partMoves(recipe: Recipe, partId: string): boolean {
  const parts = new Map(recipe.parts.map((part) => [part.id, part]))
  const seen = new Set<string>()
  for (
    let at = parts.get(partId), depth = 0;
    at;
    depth++, at = at.parent ? parts.get(at.parent) : undefined
  ) {
    if (seen.has(at.id) || depth > 8) return true
    seen.add(at.id)
    if (at.motion) return true
    const joint = recipe.joints?.find((j) => j.child === at!.id)
    if (joint && joint.kind !== 'fixed') return true
  }
  return false
}

function unit(axis: Vec3, part: string): Vec3 {
  const length = Math.hypot(...axis)
  if (!(length > 1e-9)) throw new Error(`Joint ${part} needs a nonzero axis`)
  return axis.map((v) => v / length) as Vec3
}

/**
 * Rest poses, groups and motions of every part instance of a v2 part tree, keyed
 * `${part}:${index}`. A missing key means the instance is not built (its own or an
 * ancestor's `when` is zero).
 */
export function placeParts(
  recipe: Recipe,
  value: (e: Expr, index: number) => number,
  counts: ReadonlyMap<string, number>,
): Map<string, PartPlacement> {
  const parts = new Map(recipe.parts.map((part) => [part.id, part]))
  const joints = new Map((recipe.joints ?? []).map((joint) => [joint.child, joint]))
  const placed = new Map<string, PartPlacement | null>()
  const vec = (v: readonly Expr[], i: number) => v.map((e) => value(e, i)) as Vec3
  const place = (part: Part, i: number): PartPlacement | null => {
    const key = `${part.id}:${i}`
    if (placed.has(key)) return placed.get(key)!
    // A parent repeat that does not exist (count 0, or fewer repeats) carries no children.
    if (i >= counts.get(part.id)!) return null
    let parent: PartPlacement | null = { pose: IDENTITY_POSE }
    if (part.parent) {
      const host = parts.get(part.parent)!
      // A single child rides repeat 0 of its parent; equal counts bind by index.
      const single = counts.get(part.id) === 1
      if (!single && counts.get(part.id) !== counts.get(host.id))
        throw new Error(
          `Part ${part.id} must repeat once or exactly as often as its parent ${host.id}`,
        )
      parent = place(host, single ? 0 : i)
    }
    if (!parent || (part.when !== undefined && value(part.when, i) === 0)) {
      placed.set(key, null)
      return null
    }
    const frame = part.frame
      ? composePoses(
          parent.pose,
          eulerPose(vec(part.frame.position, i), vec(part.frame.rotation ?? [0, 0, 0], i)),
        )
      : parent.pose
    const joint = joints.get(part.id)
    let result: PartPlacement = { pose: frame, group: parent.group }
    if (joint) {
      const origin = vec(joint.origin, i)
      const axis = unit(vec(joint.axis, i), part.id)
      const rest = joint.rest === undefined ? 0 : value(joint.rest, i)
      if (!origin.every(Number.isFinite) || !Number.isFinite(rest))
        throw new Error(`Joint ${part.id} origin and rest value must be finite`)
      const move = (amount: number): Pose =>
        joint.kind === 'prismatic'
          ? { r: IDENTITY_POSE.r, t: axis.map((v) => v * amount) as Vec3 }
          : hingePose(origin, axis, amount)
      result = {
        pose: joint.kind === 'fixed' || rest === 0 ? frame : composePoses(frame, move(rest)),
        group: parent.group,
      }
      if (joint.kind !== 'fixed') {
        const kind = KIND[joint.kind]
        const open = joint.kind === 'continuous' ? value(joint.speed!, i) : value(joint.open!, i)
        const range = joint.range?.map((e) => value(e, i))
        if (
          range &&
          !(
            range[0]! <= range[1]! &&
            [rest, open].every((v) => v >= range[0]! - 1e-9 && v <= range[1]! + 1e-9)
          )
        )
          throw new Error(`Joint ${part.id} rest and open values must lie within its range`)
        if (
          range &&
          joint.kind !== 'continuous' &&
          range.some((end) => Math.abs(end - rest) > LIMITS[kind] + 1e-9)
        )
          throw new Error(
            `Joint ${part.id} range must lie within ${LIMITS[kind]} of its rest value`,
          )
        let amount = joint.kind === 'continuous' ? open : open - rest
        if (!(Math.abs(amount) > 0 && Math.abs(amount) <= LIMITS[kind]))
          throw new Error(
            `Invalid ${kind} amount for ${part.id}: expected 0 < absolute value <= ${LIMITS[kind]}`,
          )
        const delay = joint.kind === 'continuous' ? 0 : value(joint.delay ?? 0, i)
        const duration = joint.kind === 'continuous' ? 0 : value(joint.duration ?? 0.45, i)
        const easing = joint.kind === 'continuous' ? 'linear' : (joint.easing ?? 'smooth')
        if (
          !Number.isFinite(delay) ||
          !Number.isFinite(duration) ||
          delay < 0 ||
          delay > 1 ||
          (joint.kind !== 'continuous' && (duration < 0.1 || duration > 2))
        )
          throw new Error(`Invalid timing for ${part.id}`)
        // Design-space axis at rest; a principal axis keeps today's flat form exactly.
        let direction = unit(poseDirection(frame, axis), part.id)
        const principal = direction.findIndex((v) => Math.abs(v) > 1 - 1e-9)
        const flipped = principal >= 0 && direction[principal]! < 0
        if (flipped) amount = -amount
        const letter = (['x', 'y', 'z'] as const)[
          principal >= 0
            ? principal
            : direction.map(Math.abs).indexOf(Math.max(...direction.map(Math.abs)))
        ]!
        if (principal >= 0) direction = [0, 0, 0].map((_, k) => (k === principal ? 1 : 0)) as Vec3
        const id = i ? `${part.id}~${i}` : part.id
        result.group = id
        result.motion = {
          id,
          partId: part.id,
          kind,
          axis: letter,
          pivot: kind === 'slide' ? [0, 0, 0] : posePoint(frame, origin),
          amount,
          delay,
          duration,
          easing,
          ...(principal < 0 && { direction }),
          ...(parent.group && { parent: parent.group }),
          // Relative to rest, and about the stored (positive) axis when the joint's was negative.
          ...(range && {
            range: (flipped
              ? [rest - range[1]!, rest - range[0]!]
              : [range[0]! - rest, range[1]! - rest]) as [number, number],
          }),
        }
      }
    }
    placed.set(key, result)
    return result
  }
  const out = new Map<string, PartPlacement>()
  for (const part of recipe.parts)
    for (let i = 0; i < counts.get(part.id)!; i++) {
      const at = place(part, i)
      if (at) out.set(`${part.id}:${i}`, at)
    }
  return out
}

function clipPlanHalfPlane(
  poly: readonly [number, number][],
  nx: number,
  nz: number,
  c: number,
): [number, number][] {
  if (poly.length === 0) return []
  const out: [number, number][] = []
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i]!
    const b = poly[(i + 1) % poly.length]!
    const da = nx * a[0] + nz * a[1] - c
    const db = nx * b[0] + nz * b[1] - c
    if (da >= 0 && db >= 0) {
      out.push(b)
    } else if (da >= 0 && db < 0) {
      const denom = da - db
      const t = denom > 0 ? Math.min(1, Math.max(0, da / denom)) : 0
      out.push([a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])])
    } else if (da < 0 && db >= 0) {
      const denom = db - da
      const t = denom > 0 ? Math.min(1, Math.max(0, -da / denom)) : 0
      out.push([a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])])
      out.push(b)
    }
  }
  return out
}

/**
 * Where each root joint group can reach: its shapes' box, grown by every nested group's
 * reach, swept over its own travel (and range) interval. Intervals compose per joint, so
 * nesting never multiplies samples.
 */
export function jointReach(
  motions: readonly EvaluatedMotion[],
  shapes: readonly EvaluatedShape[],
  shapeBounds: (shape: EvaluatedShape) => Bounds,
  options?: {
    yaw?: number
    shapePoints?: (shape: EvaluatedShape) => readonly Vec3[]
    smoothRoundCaps?: boolean
  },
): { motion: EvaluatedMotion; bounds: Bounds }[] {
  const targetYaw = options?.yaw ?? 0
  const useExactSweep = Boolean(options?.shapePoints) || targetYaw !== 0
  const smoothRoundCaps = options?.smoothRoundCaps !== false
  type EllipsoidalTarget = { position: Vec3; rotation: Vec3; size: Vec3 }
  const ownDesign = new Map<string, Vec3[]>()
  const ownEllipsoids = new Map<string, EllipsoidalTarget[]>()
  const appendEllipsoids = (groupId: string, items: readonly EllipsoidalTarget[]) => {
    let list = ownEllipsoids.get(groupId)
    if (!list) {
      list = []
      ownEllipsoids.set(groupId, list)
    }
    for (const item of items) list.push(item)
  }
  const appendPoints = (groupId: string, pts: readonly Vec3[]) => {
    let list = ownDesign.get(groupId)
    if (!list) {
      list = []
      ownDesign.set(groupId, list)
    }
    for (const pt of pts) list.push(pt)
  }
  for (const shape of shapes) {
    if (!shape.motionGroup) continue
    if (shape.primitive === 'ellipsoid') {
      appendEllipsoids(shape.motionGroup, [
        { position: shape.position, rotation: shape.rotation, size: shape.size },
      ])
      continue
    }
    if (
      smoothRoundCaps &&
      shape.primitive === 'cylinder' &&
      Math.abs(shape.arc ?? 2 * Math.PI) >= 2 * Math.PI - 1e-9
    ) {
      const p = eulerPose(shape.position, shape.rotation)
      const topScale = shape.topScale ?? 1
      appendEllipsoids(shape.motionGroup, [
        {
          position: posePoint(p, [0, -0.5 * shape.size[1], 0]),
          rotation: shape.rotation,
          size: [shape.size[0], 0, shape.size[2]],
        },
        {
          position: posePoint(p, [0, 0.5 * shape.size[1], 0]),
          rotation: shape.rotation,
          size: [topScale * shape.size[0], 0, topScale * shape.size[2]],
        },
      ])
      continue
    }
    if (
      smoothRoundCaps &&
      shape.primitive === 'revolve' &&
      shape.profile?.length &&
      Math.abs(shape.arc ?? 2 * Math.PI) >= 2 * Math.PI - 1e-9
    ) {
      const p = eulerPose(shape.position, shape.rotation)
      appendEllipsoids(
        shape.motionGroup,
        shape.profile.map(([rawR, y]) => {
          const d = 2 * Math.abs(rawR)
          return {
            position: posePoint(p, [0, y, 0]),
            rotation: shape.rotation,
            size: [d, 0, d] as Vec3,
          }
        }),
      )
      continue
    }
    const pts = options?.shapePoints
      ? options.shapePoints(shape)
      : (() => {
          const b = shapeBounds(shape)
          return boxCorners(b.min, b.max)
        })()
    appendPoints(shape.motionGroup, pts)
  }

  const sweepGroupAtYaw = (
    designPoints: readonly Vec3[],
    ellipsoids: readonly EllipsoidalTarget[],
    motion: EvaluatedMotion,
    yaw: number,
    exactPoints = false,
  ): Bounds => {
    const yawVec = (v: Vec3): Vec3 => (yaw === 0 ? v : rotateVector(v, [0, yaw, 0]))
    const points = designPoints.map(yawVec)
    const pivot = yawVec(motion.pivot)
    const axis = yawVec(motionAxis(motion))
    const travel = [0, motion.amount, ...(motion.range ?? [])]
    const [from, to] = [Math.min(...travel), Math.max(...travel)]
    if (useExactSweep || exactPoints || yaw !== 0 || ellipsoids.length > 0) {
      const boundPoints: Vec3[] = []
      if (points.length) {
        const ptBounds =
          motion.kind === 'slide'
            ? boundsOf(
                [from, to].flatMap((d) =>
                  points.map((c) => c.map((v, k) => v + axis[k]! * d) as Vec3),
                ),
              )
            : motion.kind === 'spin'
              ? sweptPointsBounds(points, pivot, axis, 0, 2 * Math.PI)
              : sweptPointsBounds(points, pivot, axis, from, to)
        boundPoints.push(ptBounds.min, ptBounds.max)
      }
      for (const el of ellipsoids) {
        const center = yawVec(el.position)
        const semiAxes: [Vec3, Vec3, Vec3] = [
          yawVec(rotateVector([el.size[0] / 2, 0, 0], el.rotation)),
          yawVec(rotateVector([0, el.size[1] / 2, 0], el.rotation)),
          yawVec(rotateVector([0, 0, el.size[2] / 2], el.rotation)),
        ]
        const elBounds = sweptEllipsoidBounds(center, semiAxes, motion.kind, pivot, axis, from, to)
        boundPoints.push(elBounds.min, elBounds.max)
      }
      return boundsOf(boundPoints)
    }
    const box = boundsOf(points)
    if (motion.kind === 'slide') {
      const corners = boxCorners(box.min, box.max)
      return boundsOf(
        [from, to].flatMap((d) => corners.map((c) => c.map((v, k) => v + axis[k]! * d) as Vec3)),
      )
    }
    return motion.kind === 'spin'
      ? sweptHingeBounds(box, pivot, axis, 0, 2 * Math.PI)
      : sweptHingeBounds(box, pivot, axis, from, to)
  }

  // Child motion envelopes are intersected across horizontal yaw strips (including `targetYaw`
  // and 8 uniform 11.25° orientations -> a <=36-gon prism in design space) so nested round/swept
  // parts keep exact item-yaw bounds and avoid √2 square-corner inflation without exponential
  // sample multiplication across deep joint chains.
  const childDesignEnvelopeCache = new Map<string, { pts: Vec3[]; exact: boolean } | null>()
  const childDesignPoints = (
    motion: EvaluatedMotion,
    active: Set<string>,
  ): { pts: Vec3[]; exact: boolean } | null => {
    if (active.has(motion.id)) return null
    if (childDesignEnvelopeCache.has(motion.id)) return childDesignEnvelopeCache.get(motion.id)!
    active.add(motion.id)
    try {
      const designPoints = [...(ownDesign.get(motion.id) ?? [])]
      const ellipsoids = ownEllipsoids.get(motion.id) ?? []
      let hasExactSubtree = useExactSweep || ellipsoids.length > 0
      for (const grandChild of motions) {
        if (grandChild.parent === motion.id) {
          const sub = childDesignPoints(grandChild, active)
          if (sub) {
            if (sub.exact) hasExactSubtree = true
            for (const pt of sub.pts) designPoints.push(pt)
          }
        }
      }
      if (!designPoints.length && !ellipsoids.length) {
        childDesignEnvelopeCache.set(motion.id, null)
        return null
      }
      const b0 = sweepGroupAtYaw(designPoints, ellipsoids, motion, 0, hasExactSubtree)
      if (![...b0.min, ...b0.max].every(Number.isFinite)) {
        const nanEntry = { pts: boxCorners(b0.min, b0.max), exact: hasExactSubtree }
        childDesignEnvelopeCache.set(motion.id, nanEntry)
        return nanEntry
      }
      if (!hasExactSubtree && targetYaw === 0) {
        const entry = { pts: boxCorners(b0.min, b0.max), exact: false }
        childDesignEnvelopeCache.set(motion.id, entry)
        return entry
      }
      const scale = Math.max(
        1,
        Math.hypot(...motion.pivot),
        Math.abs(b0.min[0]),
        Math.abs(b0.max[0]),
        Math.abs(b0.min[1]),
        Math.abs(b0.max[1]),
        Math.abs(b0.min[2]),
        Math.abs(b0.max[2]),
      )
      const eps = 1e-12 * scale
      let poly: [number, number][] = [
        [b0.min[0], b0.min[2]],
        [b0.max[0], b0.min[2]],
        [b0.max[0], b0.max[2]],
        [b0.min[0], b0.max[2]],
      ]
      const stripAngles = [
        ...(targetYaw !== 0 ? [targetYaw] : []),
        ...Array.from({ length: 7 }, (_, idx) => ((idx + 1) * Math.PI) / 16),
      ]
      for (const psi of stripAngles) {
        const bPsi = sweepGroupAtYaw(designPoints, ellipsoids, motion, psi, true)
        if (![...bPsi.min, ...bPsi.max].every(Number.isFinite)) {
          const nanEntry = { pts: boxCorners(bPsi.min, bPsi.max), exact: true }
          childDesignEnvelopeCache.set(motion.id, nanEntry)
          return nanEntry
        }
        const c = Math.cos(psi)
        const s = Math.sin(psi)
        poly = clipPlanHalfPlane(poly, c, s, bPsi.min[0] - eps)
        poly = clipPlanHalfPlane(poly, -c, -s, -(bPsi.max[0] + eps))
        poly = clipPlanHalfPlane(poly, -s, c, bPsi.min[2] - eps)
        poly = clipPlanHalfPlane(poly, s, -c, -(bPsi.max[2] + eps))
      }
      const pts =
        poly.length > 0
          ? poly.flatMap(([x, z]) => [[x, b0.min[1], z] as Vec3, [x, b0.max[1], z] as Vec3])
          : boxCorners(b0.min, b0.max)
      const entry = { pts, exact: true }
      childDesignEnvelopeCache.set(motion.id, entry)
      return entry
    } finally {
      active.delete(motion.id)
    }
  }

  const reachRoot = (motion: EvaluatedMotion): Bounds | null => {
    const active = new Set<string>([motion.id])
    const designPoints = [...(ownDesign.get(motion.id) ?? [])]
    const ellipsoids = ownEllipsoids.get(motion.id) ?? []
    let hasExactSubtree = useExactSweep || ellipsoids.length > 0
    for (const child of motions) {
      if (child.parent === motion.id) {
        const childEntry = childDesignPoints(child, active)
        if (childEntry) {
          if (childEntry.exact) hasExactSubtree = true
          for (const pt of childEntry.pts) designPoints.push(pt)
        }
      }
    }
    if (!designPoints.length && !ellipsoids.length) return null
    return sweepGroupAtYaw(designPoints, ellipsoids, motion, targetYaw, hasExactSubtree)
  }

  return motions
    .filter((motion) => !motion.parent)
    .flatMap((motion) => {
      const bounds = reachRoot(motion)
      return bounds ? [{ motion, bounds }] : []
    })
}

export type OperablePart = { id: string; label: string; kind: EvaluatedMotion['kind'] }
/** Parts a person can operate (Play, E, controls): a flat motion or a non-fixed joint. */
export function operableParts(recipe: Pick<Recipe, 'parts' | 'joints'>): OperablePart[] {
  return recipe.parts.flatMap((part) => {
    const joint = recipe.joints?.find((entry) => entry.child === part.id)
    const kind =
      part.motion?.kind ?? (joint && joint.kind !== 'fixed' ? KIND[joint.kind] : undefined)
    return kind ? [{ id: part.id, label: part.label, kind }] : []
  })
}
/** Where a motion group sits in its parent group at rest: its pivot less the parent's. */
export function motionRestOffset(
  motion: EvaluatedMotion,
  motions: readonly EvaluatedMotion[],
): Vec3 {
  const parent = motion.parent ? motions.find((entry) => entry.id === motion.parent) : undefined
  return motion.pivot.map((v, i) => v - (parent?.pivot[i] ?? 0)) as Vec3
}
/** A motion's unit axis in its parent group's frame, which has design axes at rest. */
export function motionAxis(motion: EvaluatedMotion): Vec3 {
  return (
    motion.direction ?? ([0, 1, 2].map((k) => (['x', 'y', 'z'][k] === motion.axis ? 1 : 0)) as Vec3)
  )
}
/** The operable part that moves `partId`: itself, or its nearest operable ancestor. */
export function operablePartFor(
  recipe: Pick<Recipe, 'parts' | 'joints'>,
  partId: string,
): OperablePart | undefined {
  const operable = new Map(operableParts(recipe).map((part) => [part.id, part]))
  const parts = new Map(recipe.parts.map((part) => [part.id, part]))
  for (let id: string | undefined = partId, depth = 0; id && depth <= 8; depth++) {
    if (operable.has(id)) return operable.get(id)
    id = parts.get(id)?.parent
  }
  return undefined
}
