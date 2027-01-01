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
import { growBough, LEADER_SHOOTS, treeBranching, treeStemCount } from './branching'
import { growCypressStem, growUmbrellaStem } from './evergreen-stems'
import { joinLimb, limb, onBranch, treeCircle, trunkFraction } from './limb'

/** Share of a pine's height below its lowest living whorl. */
const PINE_CLEAR = 0.09

function growStem(tree: TreeSkeleton, input: TreeParameters, stem: number, stems: number) {
  const habit = TREE_HABITS[input.form]
  const pine = input.form === 'conifer'
  const weeping = input.form === 'weeping'
  const olive = input.form === 'olive'
  const random = randomStream(hashSeed(input.seed, stem, habit.scaffolds, 23))
  const h = input.heightM,
    r = input.spreadM / 2
  const rotation = hash3(input.seed, habit.clear * 100, 1, 2) + stem / stems
  const [lx, lz] = treeCircle(rotation)
  // Olive trunks lean and wind apart from one foot.
  const lean =
    (olive
      ? 0.36 + random() * 0.16
      : stems > 1
        ? 0.32 + random() * 0.12
        : pine
          ? 0
          : 0.16 + random() * 0.14) * r
  const rootOffset = stems > 1 ? r * (olive ? 0.055 : 0.042) : 0
  const root: Rgb = [lx * rootOffset, -0.002 * h, lz * rootOffset]
  const height = habit.leader * h * (stems > 1 ? 0.88 + 0.12 * random() : 1)
  const top: Rgb = [lx * lean, height, lz * lean]
  const baseRadius =
    Math.min(r * 0.14, h * (olive ? 0.017 : stems > 1 ? 0.012 : pine ? 0.016 : 0.023)) *
    (0.9 + 0.2 * random()) *
    input.trunkThickness
  const sway = olive ? 0.72 : 0.53
  const trunk = limb(root, top, [-lz * lean * sway, 0, lx * lean * sway], baseRadius, 0.025, 9, 8)
  tree.trunks.push(trunk)
  const forks: { branch: TreeBranch; dx: number; dz: number }[] = []
  // Each pair of growth seasons produces ten boughs, distributed unevenly.
  // The shared annual height keeps real whorls while varying the gaps between them.
  let tier = -1
  let whorlStart = 0
  let whorlEnd = 0
  let whorlHeight = 0
  const scaffolds = treeBranching(input).scaffolds
  // Pine whorls come in pairs of growth seasons, ten boughs per pair.
  const pineTiers = Math.max(1, Math.ceil(scaffolds / 5))
  for (let i = 0; i < scaffolds; i++) {
    const seed = hashSeed(input.seed, stem, i, 11)
    if (pine) {
      if (i === whorlEnd) {
        tier++
        whorlStart = i
        whorlEnd = tier % 2 === 0 ? i + 3 + Math.floor(random() * 5) : (tier + 1) * 5
        // The last whorl takes every bough left, or one more would start above the leader.
        if (tier === pineTiers - 1) whorlEnd = Math.max(whorlEnd, scaffolds)
        whorlHeight = (tier + 0.12 + random() * 0.68) / pineTiers
      }
      // Stop short of the very top, where a bough would have no length.
      const t = Math.min(0.98, whorlHeight + (random() - 0.5) * 0.045)
      const turn =
        rotation + tier * 0.381966 + (i - whorlStart + random() * 0.56) / (whorlEnd - whorlStart)
      const [dx, dz] = treeCircle(turn)
      // Only the lowest whorls have died back, so the crown reaches far down the trunk.
      const y = PINE_CLEAR + (0.97 - PINE_CLEAR) * t
      const start = onBranch(trunk, trunkFraction(trunk, h * y))
      // A tall, tapering cone: each whorl is shorter than the one below it.
      const run = r * (1 - t) ** 0.95 * (0.78 + 0.34 * random())
      const drop = run * (0.03 + 0.07 * random())
      // Limbs climb away from the trunk, the young ones near the top most steeply.
      const lift = run * (0.32 + 0.55 * t) * (0.75 + 0.5 * random())
      const end: Rgb = [start[0] + dx * run, start[1] + lift - drop, start[2] + dz * run]
      const radius = baseRadius * 0.34 * (1 - 0.86 * t)
      // The limb runs nearly straight, sagging a little before its tip turns up.
      const branch = limb(
        start,
        end,
        [dz * run * 0.03, -run * 0.05, -dx * run * 0.03],
        radius,
        0.12,
        4,
        3,
      )
      tree.scaffolds.push(branch)
      growBough(
        tree,
        input,
        branch,
        turn,
        run * 0.26,
        lift * 0.3 - h * (0.004 + 0.01 * random()) * (1 - t),
        radius * 0.42,
        seed,
        1,
      )
      // Needles clothe the bough from close to the trunk out to its tip.
      tree.shoots.push({ start: onBranch(branch, 0.12), end, seed })
      continue
    }
    // Each scaffold grows toward a pocket in the crown. The first three can
    // become co-dominant limbs from which later scaffolds fork in the same sector.
    const major = stems === 1 && i < 3
    const t = major
      ? 0.28 + random() * 0.32
      : (i - (stems === 1 ? 3 : 0) + random()) / (scaffolds - (stems === 1 ? 3 : 0))
    const turn = rotation + i * 0.381966 + (random() - 0.5) * (olive ? 0.18 : 0.12)
    const [dx, dz] = treeCircle(turn)
    const base = habit.clear + habit.rise * (weeping ? 0.86 : 0.58)
    const targetY = (base + (0.92 - base) * t) * h
    const shape = 0.05 + 0.89 * t
    const width = Math.sqrt(1 - (2 * shape - 1) ** 2)
    const reach =
      r *
      (0.42 + 0.58 * width) *
      (olive ? 0.86 : stems > 1 ? 0.78 : 1) *
      (1 - 0.48 * Math.max(0, (t - 0.67) / 0.33))
    const radial = reach * (0.55 + 0.33 * random())
    const end: Rgb = [dx * radial + top[0] * 0.66, targetY, dz * radial + top[2] * 0.66]
    const startY = major
      ? h * (habit.clear + i * 0.065 + random() * 0.035)
      : Math.max((habit.clear + 0.052 * random()) * h, targetY - h * (0.16 + 0.21 * random()))
    let parentBranch = trunk
    let attachment = trunkFraction(trunk, Math.min(startY, height * 0.85))
    let radius = baseRadius * (major ? 0.64 : 0.52) * (1 - (0.86 * startY) / h)
    if (!major && targetY > h * 0.54) {
      const parent = forks.find((fork) => dx * fork.dx + dz * fork.dz > 0.54)
      if (parent) {
        const at = 0.36 + 0.38 * random()
        parentBranch = parent.branch
        attachment = at
        radius = parent.branch.radius * (1 - at * 0.84) * 0.71
      }
    }
    const start = onBranch(parentBranch, attachment)
    const arc = reach * (random() - 0.5) * (olive ? 0.42 : 0.29)
    const bend: Rgb = [-dz * arc, (end[1] - start[1]) * (weeping ? 0.15 : -0.09), dx * arc]
    const branch = limb(start, end, bend, radius, 0.13, 6, 4)
    joinLimb(branch, parentBranch, attachment)
    tree.scaffolds.push(branch)
    if (major) forks.push({ branch, dx, dz })
    const lift = h * habit.rise * (0.24 + 0.3 * random()) * (1 - 0.73 * t)
    growBough(
      tree,
      input,
      branch,
      turn,
      reach * (0.32 + 0.12 * random()),
      lift,
      radius * 0.45,
      seed,
      1,
    )
    tree.shoots.push({ start: onBranch(branch, 0.75), end, seed })
  }
  // The youngest shoots clothe the leader too, including the tip between the last whorl and the apex.
  // A conifer's leader carries only a short spire of new shoots above the top whorl.
  const leaders = LEADER_SHOOTS
  for (let i = 0; i < leaders; i++) {
    const t = (i + 1) / leaders
    const start = onBranch(
      trunk,
      trunkFraction(trunk, height * (pine ? 0.84 + t * 0.13 : 0.67 + t * 0.3)),
    )
    const [dx, dz] = treeCircle(rotation + i * 0.381966)
    const run = r * (pine ? 0.1 * (0.6 + 0.6 * random()) : 0.28) * (1 - 0.82 * t)
    const end: Rgb = [
      start[0] + dx * run,
      start[1] + height * (pine ? 0.035 : 0.07),
      start[2] + dz * run,
    ]
    const shoot = limb(
      start,
      end,
      [dz * run * 0.12, 0, -dx * run * 0.12],
      baseRadius * 0.14 * (1 - 0.85 * t),
      0.1,
      3,
      2,
    )
    tree.branches.push(shoot)
    tree.shoots.push({ start, end, seed: hashSeed(input.seed, stem, i, 71) })
  }
}

export function treeSkeleton(input: TreeParameters): TreeSkeleton {
  const tree: TreeSkeleton = { trunks: [], scaffolds: [], branches: [], shoots: [] }
  const stems = treeStemCount(input)
  for (let stem = 0; stem < stems; stem++) {
    if (input.form === 'cypress') growCypressStem(tree, input)
    else if (input.form === 'umbrella') growUmbrellaStem(tree, input)
    else growStem(tree, input, stem, stems)
  }
  return tree
}
