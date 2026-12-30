import {
  hash3,
  hashSeed,
  normalizeTreeForm,
  type Rgb,
  randomStream,
  TREE_HABITS,
  type TreeBranch,
  type TreeParameters,
  type TreeSkeleton,
} from '@pascal-app/core'
import { limb, onBranch, treeCircle } from './limb'

export const LEADER_SHOOTS = 6
/** A cypress is clothed along its whole core, not only at the tip. */
export const CYPRESS_LEADER_SHOOTS = 16

export function treeStemCount(input: Pick<TreeParameters, 'form' | 'seed'>): number {
  const habit = TREE_HABITS[normalizeTreeForm(input.form)]
  return habit.stems + Math.floor(hash3(input.seed, 1, 2, 3) * (habit.stemVariation + 1))
}

/** Above the habit's natural branching, extra wood may grow only this far, so the
 * rest of the triangle budget still clothes the crown in leaves. */
const TREE_DENSE_WOOD_BUDGET = 7000

/** Height up to which a pine's natural whorls stay this close together. */
const PINE_WHORL_HEIGHT = 10

/** Spread up to which a pine's limbs carry their natural number of twigs. */
const PINE_TWIG_SPREAD = 5.7

type BranchSize = Pick<TreeParameters, 'heightM' | 'spreadM'>

/** Growth against the habit's own at a branch density: 1 at the default. */
export function branchingFactor(density: number): number {
  return density <= 0.5 ? 0.4 + 1.2 * density : 1 + 0.8 * (density - 0.5)
}

function branchCounts(form: TreeParameters['form'], factor: number, size: BranchSize) {
  const pine = form === 'conifer'
  const natural = pine ? 6 : form === 'cypress' ? 2 : 4
  // A pine adds a whorl with each year's growth, so a taller pine carries more limbs at the
  // same spacing. Each limb carries fewer twigs in turn, so its wood stays the same.
  const whorls = pine ? Math.min(2.5, Math.max(1, size.heightM / PINE_WHORL_HEIGHT)) : 1
  // A wider pine has longer limbs, and side shoots keep their spacing along them.
  const reach = pine ? Math.min(3, Math.max(1, size.spreadM / PINE_TWIG_SPREAD)) : 1
  return {
    /** Primary limbs per stem. A single broadleaf stem needs its three majors plus one. */
    scaffolds: Math.max(pine ? 5 : 4, Math.round(TREE_HABITS[form].scaffolds * factor * whorls)),
    /** Twigs along each limb. */
    twigs: Math.max(pine && whorls > 1 ? 2 : 1, Math.round((natural * factor * reach) / whorls)),
    /** Sprays along each broadleaf twig. */
    sprays: Math.max(1, Math.min(3, Math.round(3 * factor))),
  }
}

/** Near-level wood triangles: leader shoots per stem plus each limb with its twigs. */
export function treeWoodTriangles(
  form: TreeParameters['form'],
  stems: number,
  counts: { scaffolds: number; twigs: number; sprays: number },
): number {
  const cypress = form === 'cypress'
  const perLimb = cypress
    ? 12 + counts.twigs * 6
    : form === 'conifer'
      ? 24 + counts.twigs * 12
      : 72 + counts.twigs * (24 + counts.sprays * 12)
  const leaders = cypress ? CYPRESS_LEADER_SHOOTS : LEADER_SHOOTS
  return stems * (144 + leaders * 12) + stems * counts.scaffolds * perLimb
}

/** Limb counts for the requested branch density. At the default density every habit
 * keeps its natural counts, so existing trees grow exactly as before. */
export function treeBranching(
  input: Pick<TreeParameters, 'form' | 'seed' | 'branchDensity' | 'heightM' | 'spreadM'>,
) {
  const form = normalizeTreeForm(input.form)
  const stems = treeStemCount(input)
  let factor = branchingFactor(input.branchDensity)
  let counts = branchCounts(form, factor, input)
  // Denser than natural backs off toward the natural counts until the wood fits.
  const natural = treeWoodTriangles(form, stems, branchCounts(form, 1, input))
  const budget = Math.max(TREE_DENSE_WOOD_BUDGET, natural)
  while (factor > 1 && treeWoodTriangles(form, stems, counts) > budget) {
    factor = Math.max(1, factor - 0.05)
    counts = branchCounts(form, factor, input)
  }
  // A wide pine sheds twigs per limb until its wood leaves room for the needles.
  if (form === 'conifer')
    while (counts.twigs > 2 && treeWoodTriangles(form, stems, counts) > TREE_DENSE_WOOD_BUDGET)
      counts = { ...counts, twigs: counts.twigs - 1 }
  return { ...counts, stems }
}

export function growBough(
  tree: TreeSkeleton,
  input: TreeParameters,
  parent: TreeBranch,
  heading: number,
  reach: number,
  lift: number,
  radius: number,
  seed: number,
  depth: number,
) {
  const random = randomStream(seed)
  const pine = input.form === 'conifer'
  const umbrella = input.form === 'umbrella'
  const droop = TREE_HABITS[input.form].pendulous
  const shape = treeBranching(input)
  const count = depth === 1 || pine ? shape.twigs : shape.sprays
  for (let i = 0; i < count; i++) {
    // Pine side shoots line the limb from near the trunk to its tip, like a frond.
    const base = pine ? 0.16 : 0.34
    const t = base + ((1 - base) * (i + random() * 0.7)) / count
    const side = i % 2 === 0 ? -1 : 1
    const turn = heading + side * (0.07 + random() * 0.17) * (1.15 - t * 0.45)
    const [dx, dz] = treeCircle(turn)
    const start = onBranch(parent, t)
    const run = reach * (0.7 + random() * 0.55) * (pine ? 1.2 - t * 0.6 : 1)
    // An umbrella's twigs level off under its flat top.
    const rise = umbrella
      ? lift * (0.32 + random() * 0.68) + (random() - 0.32) * input.heightM * 0.028
      : lift * (0.36 + random() * 1.27) +
        (random() - 0.47) * input.heightM * (pine ? 0.025 : 0.065) -
        (depth === 2 ? droop * input.heightM * (0.1 + random() * 0.19) : 0)
    // Pine side shoots fan out around the limb and turn their needle tufts upward.
    const up = pine ? run * (0.12 + 0.4 * random()) : 0
    const end: Rgb = [start[0] + dx * run, start[1] + rise + up, start[2] + dz * run]
    const branch = limb(
      start,
      end,
      [-dz * run * 0.08, Math.abs(rise) * (droop > 0.7 ? 0.3 : 0.13), dx * run * 0.08],
      radius * (1.08 - t * 0.43),
      0.18,
      depth === 1 && !pine ? 4 : 3,
      depth === 1 && !pine ? 3 : 2,
    )
    tree.branches.push(branch)
    const childSeed = hashSeed(seed, i, depth, 33)
    if (depth === 2 || pine)
      tree.shoots.push({ start: onBranch(branch, pine ? 0.18 : 0.47), end, seed: childSeed })
    else {
      tree.shoots.push({ start: onBranch(branch, 0.67), end, seed: hashSeed(childSeed, 9, 1, 3) })
      growBough(
        tree,
        input,
        branch,
        turn,
        reach * (0.58 + random() * 0.32),
        lift * 0.64,
        radius * 0.42,
        childSeed,
        2,
      )
    }
  }
}
