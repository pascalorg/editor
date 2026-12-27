import type { Vec3 } from './recipe'

export type Frame = { position: Vec3; axes: [Vec3, Vec3, Vec3] }
export type Bounds = { min: Vec3; max: Vec3; dimensions: Vec3 }
export const IDENTITY_FRAME: Frame = {
  position: [0, 0, 0],
  axes: [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ],
}
export function rotateVector([x, y, z]: Vec3, [rx, ry, rz]: Vec3): Vec3 {
  const x1 = x * Math.cos(rz) - y * Math.sin(rz),
    y1 = x * Math.sin(rz) + y * Math.cos(rz)
  const x2 = x1 * Math.cos(ry) + z * Math.sin(ry),
    z2 = -x1 * Math.sin(ry) + z * Math.cos(ry)
  return [x2, y1 * Math.cos(rx) - z2 * Math.sin(rx), y1 * Math.sin(rx) + z2 * Math.cos(rx)]
}
export function frame(position: Vec3, rotation: Vec3 = [0, 0, 0]): Frame {
  return {
    position,
    axes: IDENTITY_FRAME.axes.map((v) => rotateVector(v, rotation)) as Frame['axes'],
  }
}
export function direction(f: Frame, p: Vec3): Vec3 {
  return [0, 1, 2].map(
    (i) => f.axes[0][i]! * p[0] + f.axes[1][i]! * p[1] + f.axes[2][i]! * p[2],
  ) as Vec3
}
export function transformPoint(f: Frame, p: Vec3): Vec3 {
  return direction(f, p).map((v, i) => v + f.position[i]!) as Vec3
}
export function composeFrames(a: Frame, b: Frame): Frame {
  return {
    position: transformPoint(a, b.position),
    axes: b.axes.map((v) => direction(a, v)) as Frame['axes'],
  }
}
export function boundsOf(points: Vec3[]): Bounds {
  const min: Vec3 = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY]
  const max: Vec3 = [Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY]
  for (const p of points) {
    for (let i = 0; i < 3; i++) {
      min[i] = Math.min(min[i]!, p[i]!)
      max[i] = Math.max(max[i]!, p[i]!)
    }
  }
  return { min, max, dimensions: [max[0] - min[0], max[1] - min[1], max[2] - min[2]] }
}
export function boxCorners(min: Vec3, max: Vec3): Vec3[] {
  return [min[0], max[0]].flatMap((x) =>
    [min[1], max[1]].flatMap((y) => [min[2], max[2]].map((z) => [x, y, z] as Vec3)),
  )
}

/** Row-major 3 × 3 rotation and a translation: p' = r · p + t. */
export type Pose = { r: number[]; t: Vec3 }
export const IDENTITY_POSE: Pose = { r: [1, 0, 0, 0, 1, 0, 0, 0, 1], t: [0, 0, 0] }
function multiply(a: number[], b: number[]) {
  const m: number[] = []
  for (let i = 0; i < 3; i++)
    for (let j = 0; j < 3; j++)
      m.push(a[3 * i]! * b[j]! + a[3 * i + 1]! * b[3 + j]! + a[3 * i + 2]! * b[6 + j]!)
  return m
}
function apply(r: number[], [x, y, z]: Vec3): Vec3 {
  return [
    r[0]! * x + r[1]! * y + r[2]! * z,
    r[3]! * x + r[4]! * y + r[5]! * z,
    r[6]! * x + r[7]! * y + r[8]! * z,
  ]
}
/** The matrix of an XYZ Euler rotation, as `rotateVector` and three's Euler apply it. */
export function eulerMatrix(rotation: Vec3): number[] {
  return [0, 1, 2].flatMap((i) =>
    [0, 1, 2].map(
      (j) => rotateVector([0, 1, 2].map((k) => (k === j ? 1 : 0)) as Vec3, rotation)[i]!,
    ),
  )
}
/** XYZ Euler angles of a rotation matrix (three's Euler.setFromRotationMatrix, order XYZ). */
export function matrixEuler(r: number[]): Vec3 {
  const y = Math.asin(Math.max(-1, Math.min(1, r[2]!)))
  return Math.abs(r[2]!) < 0.9999999
    ? [Math.atan2(-r[5]!, r[8]!), y, Math.atan2(-r[1]!, r[0]!)]
    : [Math.atan2(r[7]!, r[4]!), y, 0]
}
/** Rotation by `angle` about the unit `axis` (Rodrigues). */
export function axisAngleMatrix([x, y, z]: Vec3, angle: number): number[] {
  const c = Math.cos(angle),
    s = Math.sin(angle),
    k = 1 - c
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
export function composePoses(a: Pose, b: Pose): Pose {
  return { r: multiply(a.r, b.r), t: apply(a.r, b.t).map((v, i) => v + a.t[i]!) as Vec3 }
}
export function posePoint(pose: Pose, point: Vec3): Vec3 {
  return apply(pose.r, point).map((v, i) => v + pose.t[i]!) as Vec3
}
export function poseDirection(pose: Pose, direction: Vec3): Vec3 {
  return apply(pose.r, direction)
}
/** A pose placed at `position` and turned by the XYZ Euler `rotation`. */
export function eulerPose(position: Vec3, rotation: Vec3 = [0, 0, 0]): Pose {
  return { r: eulerMatrix(rotation), t: position }
}
/** Rotation by `angle` about the line through `origin` along the unit `axis`. */
export function hingePose(origin: Vec3, axis: Vec3, angle: number): Pose {
  const r = axisAngleMatrix(axis, angle)
  return { r, t: origin.map((v, i) => v - apply(r, origin)[i]!) as Vec3 }
}

/**
 * The box a point sweeps while rotating by [from, to] about the line through `origin` along
 * the unit `axis`: each coordinate of the circle is c + u·cos θ + w·sin θ, extreme at its
 * endpoints or where tan θ = w/u.
 */
function sweptArc(point: Vec3, origin: Vec3, rawAxis: Vec3, from: number, to: number) {
  if (
    !point.every(Number.isFinite) ||
    !origin.every(Number.isFinite) ||
    !rawAxis.every(Number.isFinite) ||
    !Number.isFinite(from) ||
    !Number.isFinite(to)
  ) {
    return [[Number.NaN, Number.NaN, Number.NaN] as Vec3]
  }
  const axisMax = Math.max(Math.abs(rawAxis[0]), Math.abs(rawAxis[1]), Math.abs(rawAxis[2]))
  if (!(axisMax > 0)) return [point]
  const sx = rawAxis[0] / axisMax
  const sy = rawAxis[1] / axisMax
  const sz = rawAxis[2] / axisMax
  const axisNorm = Math.hypot(sx, sy, sz)
  if (!(axisMax > 1e-12 || axisMax * axisNorm > 1e-12)) return [point]
  const axis: Vec3 = [sx / axisNorm, sy / axisNorm, sz / axisNorm]
  const d = point.map((v, i) => v - origin[i]!) as Vec3
  const along = d[0] * axis[0] + d[1] * axis[1] + d[2] * axis[2]
  const c = axis.map((v, i) => origin[i]! + v * along) as Vec3
  const u = d.map((v, i) => v - axis[i]! * along) as Vec3
  const w: Vec3 = [
    axis[1] * u[2] - axis[2] * u[1],
    axis[2] * u[0] - axis[0] * u[2],
    axis[0] * u[1] - axis[1] * u[0],
  ]
  let [lo, hi] = from <= to ? [from, to] : [to, from]
  if (hi - lo >= 2 * Math.PI) {
    lo = 0
    hi = 2 * Math.PI
  }
  const angles = [lo, hi]
  for (let k = 0; k < 3; k++) {
    const base = Math.atan2(w[k]!, u[k]!)
    const startTurn = Math.ceil((lo - base) / Math.PI)
    const endTurn = Math.floor((hi - base) / Math.PI)
    for (let turn = startTurn; turn <= endTurn; turn++) {
      const theta = base + turn * Math.PI
      if (theta > lo && theta < hi) angles.push(theta)
    }
  }
  return angles.map(
    (theta) => c.map((v, i) => v + u[i]! * Math.cos(theta) + w[i]! * Math.sin(theta)) as Vec3,
  )
}
/** Axis-aligned bounds of a point set swept by a hinge over [from, to] radians. */
export function sweptPointsBounds(
  points: readonly Vec3[],
  origin: Vec3,
  axis: Vec3,
  from: number,
  to: number,
) {
  return boundsOf(points.flatMap((point) => sweptArc(point, origin, axis, from, to)))
}
/**
 * Certified conservative axis-aligned bounds (tight to ~1e-12 relative tolerance) of an ellipsoid
 * centered at `center` with semi-axis vectors `axes`, swept by a slide along `axis` or a
 * hinge/spin about `(origin, axis)` over `[from, to]`.
 *
 * For rotational sweeps, each coordinate's support function `ck(θ) ± ||g(θ)||_2` is enclosed on
 * every sub-interval `[m - h, m + h]` by its exact convex/concave first-order norm envelope plus a
 * closed-form trigonometric Taylor remainder (`½ h² (|c̃| + ||g̃||) + ⅙ h³ (|c'| + ||g'||)`),
 * refined via best-first branch-and-bound so narrow peaks and endpoint-adjacent extrema are never
 * under-approximated.
 */
export function sweptEllipsoidBounds(
  center: Vec3,
  axes: readonly [Vec3, Vec3, Vec3],
  kind: 'slide' | 'hinge' | 'spin',
  origin: Vec3,
  axis: Vec3,
  from: number,
  to: number,
): Bounds {
  const finite3 = (v: readonly number[]) => v.length === 3 && v.every(Number.isFinite)
  if (
    !finite3(center) ||
    axes.length !== 3 ||
    !axes.every(finite3) ||
    !finite3(origin) ||
    !finite3(axis) ||
    !Number.isFinite(from) ||
    !Number.isFinite(to)
  ) {
    const nanVec: Vec3 = [Number.NaN, Number.NaN, Number.NaN]
    return { min: [...nanVec] as Vec3, max: [...nanVec] as Vec3, dimensions: nanVec }
  }
  if (kind === 'slide') {
    const [loD, hiD] = from <= to ? [from, to] : [to, from]
    const min = [0, 1, 2].map((k) => {
      const r = Math.hypot(axes[0][k]!, axes[1][k]!, axes[2][k]!)
      return center[k]! + Math.min(loD * axis[k]!, hiD * axis[k]!) - r
    }) as Vec3
    const max = [0, 1, 2].map((k) => {
      const r = Math.hypot(axes[0][k]!, axes[1][k]!, axes[2][k]!)
      return center[k]! + Math.max(loD * axis[k]!, hiD * axis[k]!) + r
    }) as Vec3
    return boundsOf([min, max])
  }
  const axisMax = Math.max(Math.abs(axis[0]), Math.abs(axis[1]), Math.abs(axis[2]))
  const ax = axisMax > 0 ? axis[0] / axisMax : 0
  const ay = axisMax > 0 ? axis[1] / axisMax : 0
  const az = axisMax > 0 ? axis[2] / axisMax : 0
  const axisNorm = axisMax > 0 ? Math.hypot(ax, ay, az) : 0
  if (!(axisMax > 1e-12 || axisMax * axisNorm > 1e-12)) {
    const min = [0, 1, 2].map(
      (k) => center[k]! - Math.hypot(axes[0][k]!, axes[1][k]!, axes[2][k]!),
    ) as Vec3
    const max = [0, 1, 2].map(
      (k) => center[k]! + Math.hypot(axes[0][k]!, axes[1][k]!, axes[2][k]!),
    ) as Vec3
    return boundsOf([min, max])
  }
  const u: Vec3 = [ax / axisNorm, ay / axisNorm, az / axisNorm]
  let [lo, hi] = kind === 'spin' ? [0, 2 * Math.PI] : from <= to ? [from, to] : [to, from]
  if (hi - lo >= 2 * Math.PI || Math.abs(lo) > 1e8 || Math.abs(hi) > 1e8) {
    lo = 0
    hi = 2 * Math.PI
  } else if (Math.abs(lo) > 4 * Math.PI || Math.abs(hi) > 4 * Math.PI) {
    const shift = 2 * Math.PI * Math.floor((lo + Math.PI) / (2 * Math.PI))
    lo -= shift
    hi -= shift
  }
  const rel: Vec3 = [center[0] - origin[0], center[1] - origin[1], center[2] - origin[2]]
  const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
  const min: Vec3 = [0, 0, 0]
  const max: Vec3 = [0, 0, 0]

  for (let k = 0; k < 3; k++) {
    const ek: Vec3 = [k === 0 ? 1 : 0, k === 1 ? 1 : 0, k === 2 ? 1 : 0]
    const uk = u[k]!
    const p: Vec3 = [uk * u[0], uk * u[1], uk * u[2]]
    const q: Vec3 = [ek[0] - p[0], ek[1] - p[1], ek[2] - p[2]]
    const s: Vec3 = [
      ek[1] * u[2] - ek[2] * u[1],
      ek[2] * u[0] - ek[0] * u[2],
      ek[0] * u[1] - ek[1] * u[0],
    ]
    const c0 = origin[k]! + dot(p, rel)
    const c1 = dot(q, rel)
    const c2 = dot(s, rel)
    const g0: Vec3 = [dot(p, axes[0]), dot(p, axes[1]), dot(p, axes[2])]
    const g1: Vec3 = [dot(q, axes[0]), dot(q, axes[1]), dot(q, axes[2])]
    const g2: Vec3 = [dot(s, axes[0]), dot(s, axes[1]), dot(s, axes[2])]
    const d1 = 2 * dot(g0, g1)
    const d2 = 2 * dot(g0, g2)
    const d3 = 0.5 * (dot(g1, g1) - dot(g2, g2))
    const d4 = dot(g1, g2)

    const evalPoint = (theta: number) => {
      const ct = Math.cos(theta)
      const st = Math.sin(theta)
      const ck = c0 + c1 * ct + c2 * st
      const rad = Math.hypot(
        g0[0] + g1[0] * ct + g2[0] * st,
        g0[1] + g1[1] * ct + g2[1] * st,
        g0[2] + g1[2] * ct + g2[2] * st,
      )
      return { lower: ck - rad, upper: ck + rad }
    }

    const scale = Math.max(
      1,
      Math.abs(c0) + Math.hypot(c1, c2) + Math.hypot(...g0) + Math.hypot(...g1) + Math.hypot(...g2),
    )
    const pad = 16 * Number.EPSILON * scale

    if (!(hi > lo)) {
      const pt = evalPoint(lo)
      min[k] = pt.lower - pad
      max[k] = pt.upper + pad
      continue
    }

    const tol = 1e-12 * scale
    const boundInterval = (a: number, b: number) => {
      const m = 0.5 * (a + b)
      const h = 0.5 * (b - a)
      const cm = Math.cos(m)
      const sm = Math.sin(m)
      const cOsc = c1 * cm + c2 * sm
      const ckM = c0 + cOsc
      const ckD = -c1 * sm + c2 * cm
      const ec = 0.5 * h * h * Math.abs(cOsc) + ((h * h * h) / 6) * Math.abs(ckD)
      const gOsc0 = g1[0] * cm + g2[0] * sm
      const gOsc1 = g1[1] * cm + g2[1] * sm
      const gOsc2 = g1[2] * cm + g2[2] * sm
      const gm0 = g0[0] + gOsc0
      const gm1 = g0[1] + gOsc1
      const gm2 = g0[2] + gOsc2
      const gd0 = -g1[0] * sm + g2[0] * cm
      const gd1 = -g1[1] * sm + g2[1] * cm
      const gd2 = -g1[2] * sm + g2[2] * cm
      const pMinus = Math.hypot(gm0 - h * gd0, gm1 - h * gd1, gm2 - h * gd2)
      const pPlus = Math.hypot(gm0 + h * gd0, gm1 + h * gd1, gm2 + h * gd2)
      const eg =
        0.5 * h * h * Math.hypot(gOsc0, gOsc1, gOsc2) +
        ((h * h * h) / 6) * Math.hypot(gd0, gd1, gd2)
      const radM = Math.hypot(gm0, gm1, gm2)
      let ub = Math.max(ckM - h * ckD + pMinus, ckM + h * ckD + pPlus) + ec + eg
      let lb = Math.min(ckM - h * ckD - pMinus, ckM + h * ckD - pPlus) - ec - eg
      if (radM > 1e-15 * scale) {
        const c2m = cm * cm - sm * sm
        const s2m = 2 * cm * sm
        const a1 = d1 * cm + d2 * sm
        const b1 = -d1 * sm + d2 * cm
        const a2 = d3 * c2m + d4 * s2m
        const b2 = -d3 * s2m + d4 * c2m
        const qD = b1 + 2 * b2
        const eq =
          0.5 * h * h * (Math.abs(a1) + 4 * Math.abs(a2)) +
          ((h * h * h) / 6) * (Math.abs(b1) + 8 * Math.abs(b2))
        const rSlope = qD / (2 * radM)
        const rRem = eq / (2 * radM)
        const ubScalar = ckM + radM + h * Math.abs(ckD + rSlope) + ec + rRem
        const lbScalar = ckM - radM - h * Math.abs(ckD - rSlope) - ec - rRem
        if (ubScalar < ub) ub = ubScalar
        if (lbScalar > lb) lb = lbScalar
      }
      return {
        sampleUpper: ckM + radM,
        sampleLower: ckM - radM,
        ub,
        lb,
      }
    }

    const INIT = 8
    let bestUpper = Number.NEGATIVE_INFINITY
    let bestLower = Number.POSITIVE_INFINITY
    for (let i = 0; i <= INIT; i++) {
      const pt = evalPoint(lo + ((hi - lo) * i) / INIT)
      if (pt.upper > bestUpper) bestUpper = pt.upper
      if (pt.lower < bestLower) bestLower = pt.lower
    }

    type UpperNode = { a: number; b: number; ub: number }
    type LowerNode = { a: number; b: number; lb: number }
    const upHeap: UpperNode[] = []
    const loHeap: LowerNode[] = []
    const pushUp = (node: UpperNode) => {
      let i = upHeap.push(node) - 1
      while (i > 0) {
        const p = (i - 1) >> 1
        if (upHeap[p]!.ub >= node.ub) break
        upHeap[i] = upHeap[p]!
        i = p
      }
      upHeap[i] = node
    }
    const popUp = (): UpperNode => {
      const top = upHeap[0]!
      const last = upHeap.pop()!
      if (upHeap.length > 0) {
        let i = 0
        for (;;) {
          const l = (i << 1) + 1
          const r = l + 1
          let best = i
          if (l < upHeap.length && upHeap[l]!.ub > last.ub) best = l
          if (r < upHeap.length && upHeap[r]!.ub > (best === i ? last.ub : upHeap[best]!.ub))
            best = r
          if (best === i) break
          upHeap[i] = upHeap[best]!
          i = best
        }
        upHeap[i] = last
      }
      return top
    }
    const pushLo = (node: LowerNode) => {
      let i = loHeap.push(node) - 1
      while (i > 0) {
        const p = (i - 1) >> 1
        if (loHeap[p]!.lb <= node.lb) break
        loHeap[i] = loHeap[p]!
        i = p
      }
      loHeap[i] = node
    }
    const popLo = (): LowerNode => {
      const top = loHeap[0]!
      const last = loHeap.pop()!
      if (loHeap.length > 0) {
        let i = 0
        for (;;) {
          const l = (i << 1) + 1
          const r = l + 1
          let best = i
          if (l < loHeap.length && loHeap[l]!.lb < last.lb) best = l
          if (r < loHeap.length && loHeap[r]!.lb < (best === i ? last.lb : loHeap[best]!.lb))
            best = r
          if (best === i) break
          loHeap[i] = loHeap[best]!
          i = best
        }
        loHeap[i] = last
      }
      return top
    }

    let maxPrunedUb = bestUpper
    let minPrunedLb = bestLower
    for (let i = 0; i < INIT; i++) {
      const a = lo + ((hi - lo) * i) / INIT
      const b = lo + ((hi - lo) * (i + 1)) / INIT
      const info = boundInterval(a, b)
      if (info.sampleUpper > bestUpper) bestUpper = info.sampleUpper
      if (info.sampleLower < bestLower) bestLower = info.sampleLower
      if (info.ub > bestUpper + tol) pushUp({ a, b, ub: info.ub })
      else if (info.ub > maxPrunedUb) maxPrunedUb = info.ub
      if (info.lb < bestLower - tol) pushLo({ a, b, lb: info.lb })
      else if (info.lb < minPrunedLb) minPrunedLb = info.lb
    }

    for (let iter = 0; upHeap.length > 0 && iter < 512; iter++) {
      const cur = popUp()
      if (cur.ub <= bestUpper + tol) {
        if (cur.ub > maxPrunedUb) maxPrunedUb = cur.ub
        continue
      }
      const mid = 0.5 * (cur.a + cur.b)
      if (!(mid > cur.a && mid < cur.b)) {
        if (cur.ub > maxPrunedUb) maxPrunedUb = cur.ub
        continue
      }
      for (const [sa, sb] of [
        [cur.a, mid],
        [mid, cur.b],
      ] as const) {
        const info = boundInterval(sa, sb)
        if (info.sampleUpper > bestUpper) bestUpper = info.sampleUpper
        if (info.ub > bestUpper + tol) pushUp({ a: sa, b: sb, ub: info.ub })
        else if (info.ub > maxPrunedUb) maxPrunedUb = info.ub
      }
    }
    let certUpper = Math.max(bestUpper, maxPrunedUb)
    for (const item of upHeap) if (item.ub > certUpper) certUpper = item.ub

    for (let iter = 0; loHeap.length > 0 && iter < 512; iter++) {
      const cur = popLo()
      if (cur.lb >= bestLower - tol) {
        if (cur.lb < minPrunedLb) minPrunedLb = cur.lb
        continue
      }
      const mid = 0.5 * (cur.a + cur.b)
      if (!(mid > cur.a && mid < cur.b)) {
        if (cur.lb < minPrunedLb) minPrunedLb = cur.lb
        continue
      }
      for (const [sa, sb] of [
        [cur.a, mid],
        [mid, cur.b],
      ] as const) {
        const info = boundInterval(sa, sb)
        if (info.sampleLower < bestLower) bestLower = info.sampleLower
        if (info.lb < bestLower - tol) pushLo({ a: sa, b: sb, lb: info.lb })
        else if (info.lb < minPrunedLb) minPrunedLb = info.lb
      }
    }
    let certLower = Math.min(bestLower, minPrunedLb)
    for (const item of loHeap) if (item.lb < certLower) certLower = item.lb

    min[k] = certLower - pad
    max[k] = certUpper + pad
  }
  return boundsOf([min, max])
}
/** Axis-aligned bounds of a box swept by a hinge over [from, to] radians. */
export function sweptHingeBounds(box: Bounds, origin: Vec3, axis: Vec3, from: number, to: number) {
  return sweptPointsBounds(boxCorners(box.min, box.max), origin, axis, from, to)
}
