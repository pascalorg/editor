import {
  hash3,
  hashSeed,
  type Rgb,
  randomStream,
  TREE_HABITS,
  type TreeBranch,
  type TreeParameters,
  type TreeSkeleton,
} from '@pascal-app/core'
import { CYPRESS_LEADER_SHOOTS, growBough, LEADER_SHOOTS, treeBranching } from './branching'
import { joinLimb, limb, onBranch, treeCircle, trunkFraction } from './limb'

/** A straight core clothed from near the ground to a flame tip by steeply rising branchlets. */
export function growCypressStem(tree: TreeSkeleton, input: TreeParameters) {
  const habit = TREE_HABITS.cypress
  const random = randomStream(hashSeed(input.seed, 0, habit.scaffolds, 29))
  const h = input.heightM
  const r = input.spreadM / 2
  const rotation = hash3(input.seed, 64, 1, 2)
  const [lx, lz] = treeCircle(rotation)
  const lean = (0.015 + random() * 0.025) * r
  const root: Rgb = [0, -0.002 * h, 0]
  const height = habit.leader * h
  const top: Rgb = [lx * lean, height, lz * lean]
  const baseRadius = Math.min(r * 0.22, h * 0.015) * (0.92 + 0.16 * random()) * input.trunkThickness
  const trunk = limb(root, top, [-lz * lean * 0.4, 0, lx * lean * 0.4], baseRadius, 0.02, 9, 8)
  tree.trunks.push(trunk)

  const { scaffolds, twigs } = treeBranching(input)
  for (let i = 0; i < scaffolds; i++) {
    const seed = hashSeed(input.seed, 0, i, 17)
    const t = (i + 0.15 + 0.7 * random()) / scaffolds
    const turn = rotation + i * 0.381966 + (random() - 0.5) * 0.06
    const [dx, dz] = treeCircle(turn)
    const y = habit.clear + (0.94 - habit.clear) * t
    const start = onBranch(trunk, trunkFraction(trunk, h * y))
    // A spindle: full at the base, broadest below the middle, pointed at the apex.
    const u = 0.1 + 0.9 * t
    const envelope = Math.max(0.08, Math.sin(u ** 0.72 * Math.PI))
    const run = r * envelope * (0.76 + 0.32 * random())
    const rise = h * (0.048 + 0.036 * (1 - t) + 0.018 * random())
    const end: Rgb = [
      start[0] + dx * run,
      Math.min(height * 0.99, start[1] + rise),
      start[2] + dz * run,
    ]
    const radius = baseRadius * 0.24 * (1 - 0.75 * t)
    const branch = limb(
      start,
      end,
      [-dz * run * 0.04, rise * 0.18, dx * run * 0.04],
      radius,
      0.16,
      3,
      2,
    )
    tree.scaffolds.push(branch)
    tree.shoots.push({ start: onBranch(branch, 0.05), end, seed })

    for (let k = 0; k < twigs; k++) {
      const side = k % 2 === 0 ? -1 : 1
      const subT = 0.25 + (k * 0.64) / twigs + random() * 0.15
      const subStart = onBranch(branch, subT)
      const subTurn = turn + side * (0.06 + random() * 0.08)
      const [sdx, sdz] = treeCircle(subTurn)
      const subRun = run * (0.42 + random() * 0.26)
      const subRise = h * (0.038 + 0.028 * (1 - t) + 0.015 * random())
      const subEnd: Rgb = [
        subStart[0] + sdx * subRun,
        Math.min(height * 0.995, subStart[1] + subRise),
        subStart[2] + sdz * subRun,
      ]
      const subBranch = limb(
        subStart,
        subEnd,
        [-sdz * subRun * 0.04, subRise * 0.14, sdx * subRun * 0.04],
        radius * 0.48,
        0.18,
        3,
        1,
      )
      tree.branches.push(subBranch)
      tree.shoots.push({ start: subStart, end: subEnd, seed: hashSeed(seed, k, 5, 31) })
    }
  }

  const leaders = CYPRESS_LEADER_SHOOTS
  for (let i = 0; i < leaders; i++) {
    const t = (i + 0.5) / leaders
    const y = habit.clear + (0.985 - habit.clear) * t
    const start = onBranch(trunk, trunkFraction(trunk, height * y))
    const [dx, dz] = treeCircle(rotation + i * 0.381966 + 0.19)
    const u = 0.1 + 0.9 * t
    const envelope = Math.max(0.04, Math.sin(u ** 0.72 * Math.PI))
    const run = r * envelope * (0.48 + 0.24 * random())
    const rise = h * (0.045 + 0.025 * (1 - t))
    const end: Rgb = [start[0] + dx * run, Math.min(height, start[1] + rise), start[2] + dz * run]
    const shoot = limb(
      start,
      end,
      [dz * run * 0.06, rise * 0.1, -dx * run * 0.06],
      baseRadius * 0.14 * (1 - 0.8 * t),
      0.1,
      3,
      2,
    )
    tree.branches.push(shoot)
    tree.shoots.push({ start, end, seed: hashSeed(input.seed, 0, i, 79) })
  }
}

/** A stone pine: a bare, gently curving trunk that forks into a broad flat parasol. */
export function growUmbrellaStem(tree: TreeSkeleton, input: TreeParameters) {
  const habit = TREE_HABITS.umbrella
  const random = randomStream(hashSeed(input.seed, 0, habit.scaffolds, 37))
  const h = input.heightM
  const r = input.spreadM / 2
  const rotation = hash3(input.seed, 56, 1, 2)
  const [lx, lz] = treeCircle(rotation)
  const lean = (0.08 + random() * 0.07) * r
  const root: Rgb = [0, -0.002 * h, 0]
  const height = habit.leader * h
  const top: Rgb = [lx * lean, height, lz * lean]
  const baseRadius = Math.min(r * 0.11, h * 0.025) * (0.9 + 0.2 * random()) * input.trunkThickness
  const trunk = limb(root, top, [-lz * lean * 0.45, 0, lx * lean * 0.45], baseRadius, 0.04, 9, 8)
  tree.trunks.push(trunk)

  const { scaffolds } = treeBranching(input)
  const forks: { branch: TreeBranch; dx: number; dz: number }[] = []
  for (let i = 0; i < scaffolds; i++) {
    const seed = hashSeed(input.seed, 0, i, 19)
    const major = i < 4
    const t = major
      ? 0.08 + (i / 4) * 0.35 + random() * 0.08
      : (i - 4 + random() * 0.8) / Math.max(1, scaffolds - 4)
    const turn = rotation + i * 0.381966 + (random() - 0.5) * 0.09
    const [dx, dz] = treeCircle(turn)
    // The parasol is a flat dome in the upper third of the tree.
    const radialFraction = major ? 0.82 + 0.16 * random() : 0.35 + 0.65 * (1 - 0.58 * t)
    const domeHeight = Math.sqrt(Math.max(0.08, 1 - radialFraction * radialFraction * 0.72))
    const targetY = h * (0.66 + 0.28 * domeHeight + (random() - 0.5) * 0.03)
    const radial = r * radialFraction * (0.82 + 0.24 * random())
    const end: Rgb = [dx * radial + top[0] * 0.7, targetY, dz * radial + top[2] * 0.7]
    const startY = major
      ? h * (habit.clear + i * 0.032 + random() * 0.025)
      : h * (habit.clear + 0.06 + 0.22 * t + random() * 0.03)
    let parentBranch = trunk
    let attachment = trunkFraction(trunk, Math.min(startY, height * 0.94))
    let radius = baseRadius * (major ? 0.62 : 0.46) * (1 - (0.75 * startY) / h)
    if (!major && radialFraction > 0.55) {
      const parent = forks.find((fork) => dx * fork.dx + dz * fork.dz > 0.5)
      if (parent) {
        const at = 0.38 + 0.34 * random()
        parentBranch = parent.branch
        attachment = at
        radius = parent.branch.radius * (1 - at * 0.8) * 0.7
      }
    }
    const start = onBranch(parentBranch, attachment)
    const arc = radial * (random() - 0.5) * 0.18
    // Limbs arch up toward the edge of the parasol.
    const bend: Rgb = [-dz * arc, Math.max(0.02 * h, (end[1] - start[1]) * 0.18), dx * arc]
    const branch = limb(start, end, bend, radius, 0.16, 6, 4)
    joinLimb(branch, parentBranch, attachment)
    tree.scaffolds.push(branch)
    if (major) forks.push({ branch, dx, dz })
    const lift = h * habit.rise * (0.18 + 0.22 * random()) * (1 - 0.5 * t)
    growBough(
      tree,
      input,
      branch,
      turn,
      radial * (0.28 + 0.12 * random()),
      lift,
      radius * 0.46,
      seed,
      1,
    )
    tree.shoots.push({ start: onBranch(branch, 0.65), end, seed })
  }

  // Shoots off the leader close the top of the parasol over the trunk.
  const leaders = LEADER_SHOOTS
  for (let i = 0; i < leaders; i++) {
    const t = (i + 1) / leaders
    const start = onBranch(trunk, trunkFraction(trunk, height * (0.82 + t * 0.16)))
    const [dx, dz] = treeCircle(rotation + i * 0.381966)
    const run = r * (0.42 - 0.24 * t) * (0.8 + 0.35 * random())
    const end: Rgb = [
      start[0] + dx * run,
      start[1] + h * (0.06 + 0.04 * (1 - t)),
      start[2] + dz * run,
    ]
    const shoot = limb(
      start,
      end,
      [dz * run * 0.08, h * 0.02, -dx * run * 0.08],
      baseRadius * 0.18 * (1 - 0.65 * t),
      0.12,
      3,
      2,
    )
    tree.branches.push(shoot)
    tree.shoots.push({ start, end, seed: hashSeed(input.seed, 0, i, 83) })
  }
}
