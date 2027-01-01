import type { Rgb, TreeBranch } from '@pascal-app/core'

const TRUNK_RINGS = [0, 0.045, 0.16, 0.29, 0.44, 0.6, 0.75, 0.88, 1] as const

export function treeUnit(x: number, y: number, z: number): Rgb {
  const length = Math.sqrt(x * x + y * y + z * z)
  return length < 1e-10 ? [0, 1, 0] : [x / length, y / length, z / length]
}

/** Rational parametrisation of the unit circle keeps seeded geometry bit-reproducible. */
export function treeCircle(turn: number): [number, number] {
  const phase = (turn - Math.floor(turn)) * 4
  const quadrant = Math.floor(phase)
  const t = phase - quadrant
  const x = (1 - t * t) / (1 + t * t)
  const z = (2 * t) / (1 + t * t)
  return quadrant === 0 ? [x, z] : quadrant === 1 ? [-z, x] : quadrant === 2 ? [-x, -z] : [z, -x]
}

export function along(start: Rgb, end: Rgb, t: number): Rgb {
  return [
    start[0] + (end[0] - start[0]) * t,
    start[1] + (end[1] - start[1]) * t,
    start[2] + (end[2] - start[2]) * t,
  ]
}

export function onBranch(branch: TreeBranch, fraction: number): Rgb {
  const t = fraction * (branch.points.length - 1)
  const i = Math.min(branch.points.length - 2, Math.floor(t))
  return along(branch.points[i] as Rgb, branch.points[i + 1] as Rgb, t - i)
}

// Bend is the offset at the midpoint. Children attach to this curved centreline.
export function limb(
  start: Rgb,
  end: Rgb,
  bend: Rgb,
  radius: number,
  tip: number,
  sides: number,
  segments: number,
): TreeBranch {
  const points: Rgb[] = []
  for (let row = 0; row <= segments; row++) {
    const t = sides === 9 ? (TRUNK_RINGS[row] as number) : row / segments
    const arc = 4 * t * (1 - t)
    const p = along(start, end, t)
    const wave = sides === 9 ? arc * (1.5 - 3 * t) : arc
    const twist = arc * (1 - 2 * t) * 0.72
    points.push([
      p[0] + bend[0] * wave - bend[2] * twist,
      p[1] + bend[1] * arc,
      p[2] + bend[2] * wave + bend[0] * twist,
    ])
  }
  return { points, radius, tipRadius: radius * tip, sides }
}

export function branchRadius(branch: TreeBranch, t: number): number {
  return branch.tipRadius + (branch.radius - branch.tipRadius) * (1 - t) * (1 - 0.16 * t)
}

// Ease the new axis away from its parent. The first ring starts inside the parent
// and the collar follows the grain before turning out toward the crown.
export function joinLimb(branch: TreeBranch, parent: TreeBranch, at: number) {
  const before = onBranch(parent, Math.max(0, at - 0.04))
  const after = onBranch(parent, Math.min(1, at + 0.04))
  const axis = treeUnit(after[0] - before[0], after[1] - before[1], after[2] - before[2])
  const base = branch.points[0]!
  const next = branch.points[1]!
  const length = Math.sqrt(
    (next[0] - base[0]) ** 2 + (next[1] - base[1]) ** 2 + (next[2] - base[2]) ** 2,
  )
  // A quadratic joins the two tangents without a sharp elbow at the collar.
  const handle = Math.min(length * 0.47, branch.radius * 2.6)
  const control: Rgb = [
    base[0] + axis[0] * handle,
    base[1] + axis[1] * handle,
    base[2] + axis[2] * handle,
  ]
  const curve = (t: number) => along(along(base, control, t), along(control, next, t), t)
  const bottom = parent.points[0]![1]
  const t =
    parent.sides === 9
      ? (base[1] - bottom) / (parent.points[parent.points.length - 1]![1] - bottom)
      : at
  branch.collar = {
    axis,
    rings: [curve(0.32), curve(0.66)],
    parentRadius: branchRadius(parent, t),
  }
}

export function trunkFraction(trunk: TreeBranch, y: number): number {
  const i = trunk.points.findIndex((p) => p[1] >= y)
  if (i < 1) return i === 0 ? 0 : 1
  const a = trunk.points[i - 1]!,
    b = trunk.points[i]!
  return (i - 1 + (y - a[1]) / (b[1] - a[1])) / (trunk.points.length - 1)
}
