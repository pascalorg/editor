import {
  hash3,
  type Rgb,
  resolveTreeParameters,
  TREE_FAR_MAX_TRIANGLES,
  TREE_MAX_TRIANGLES,
  type TreeEstimate,
  type TreeForm,
  type TreeInput,
  type TreeMesh,
  type TreeParameters,
  type TreeSkeleton,
} from '@pascal-app/core'
import { treeSkeleton } from './branches'
import { treeBranching, treeWoodTriangles } from './branching'
import { treeUnit } from './limb'
import {
  finishTreeMesh,
  treeSprigLength,
  treeWriter,
  writeTreeBranch,
  writeTreeSprigs,
} from './mesh-writer'
import { buildPalm, estimatePalm } from './palm'
import { seasonalLeafShare, seasonalPalette } from './season'

/** Conifer and cypress limbs overlap in dense layers: the far level writes every other one,
 * starting with the first, and the leaves take more cards. */
const layered = (form: TreeForm) => form === 'conifer' || form === 'cypress'

const farWoodTriangles = (form: TreeForm, stems: number, boughs: number) =>
  stems * 36 + (layered(form) ? Math.ceil(boughs / 2) : boughs) * 6

/** Counts use only numbers, never a skeleton or attribute arrays. */
export function estimateTree(rawInput: TreeInput): TreeEstimate {
  const input = resolveTreeParameters(rawInput)
  if (input.form === 'palm') return estimatePalm(input)
  const shape = treeBranching(input)
  const stems = shape.stems
  const boughs = stems * shape.scaffolds
  const woodTriangles = treeWoodTriangles(input.form, stems, shape)
  const farWood = farWoodTriangles(input.form, stems, boughs)
  // The season thins the leaves the owner's density asked for; the wood stays.
  const density = input.density * seasonalLeafShare(input)
  const wanted = Math.round(
    (2740 + input.heightM * 85) * density * (layered(input.form) ? 1.35 : 1),
  )
  const leaves = Math.max(0, Math.min(wanted, Math.floor((TREE_MAX_TRIANGLES - woodTriangles) / 2)))
  const farCards = Math.max(0, Math.round(density * (TREE_FAR_MAX_TRIANGLES - farWood)))
  return {
    triangles: woodTriangles + leaves * 2,
    farTriangles: farWood + farCards,
    woodTriangles,
    leaves,
  }
}

/** Use the same wood to size both levels, including in winter. The apical leader
 * of a conifer already marks its full height. Other shoots need room for their leaves. */
function crownScale(tree: TreeSkeleton, input: TreeParameters, requestedSpread: number) {
  const reaches: number[] = []
  let top = 0
  for (const shoot of tree.shoots)
    for (const point of [shoot.start, shoot.end]) {
      reaches.push(Math.sqrt(point[0] * point[0] + point[2] * point[2]))
      top = Math.max(top, point[1])
    }
  // Sprig cards are drawn this long times the leaf scale, so the margin follows it. A bare
  // tree draws none, so its wood stays put whatever the leaf scale.
  const length =
    (input.form === 'conifer'
      ? treeSprigLength(input)
      : 0.044 * input.heightM + 0.018 * input.spreadM) * (input.density > 0 ? input.leafScale : 1)
  // A single unusually long twig should not shrink the rest of the crown.
  reaches.sort((a, b) => a - b)
  const outer = reaches[Math.floor(0.92 * (reaches.length - 1))] as number
  // Sprig cards are written at full size after the fit, so their reach is a fixed
  // margin in metres: only the centrelines inside it scale.
  const sideMargin = length * 0.66
  const topMargin = input.form === 'conifer' ? 0 : length * 0.61
  const halfSpread = requestedSpread / 2
  // A crown narrower or shorter than its own leaves keeps some wood, and containTree trims the rest.
  const horizontal = Math.max(halfSpread - sideMargin, halfSpread / 4) / outer
  const vertical = Math.max(input.heightM - topMargin, input.heightM / 2) / top
  return { horizontal, vertical }
}

/** Fit the crown by moving branch centrelines before any mesh is written, never by
 * stretching finished geometry, so bark radii and sprig cards keep their size in metres. */
function fitSkeleton(tree: TreeSkeleton, horizontal: number, vertical: number) {
  const seen = new Set<Rgb>()
  const fit = (point: Rgb) => {
    if (seen.has(point)) return
    seen.add(point)
    point[0] *= horizontal
    point[1] *= vertical
    point[2] *= horizontal
  }
  for (const branch of [...tree.trunks, ...tree.scaffolds, ...tree.branches]) {
    const base = branch.points[0]
    const before: Rgb | undefined = base && [base[0], base[1], base[2]]
    for (const point of branch.points) fit(point)
    if (branch.collar && base && before) {
      // The collar spans a few bark radii, so it stays in metres like parentRadius
      // and only travels with the fitted base.
      for (const ring of branch.collar.rings) {
        if (seen.has(ring)) continue
        seen.add(ring)
        for (let axis = 0; axis < 3; axis++)
          ring[axis] = (base[axis] as number) + (ring[axis] as number) - (before[axis] as number)
      }
      const [x, y, z] = branch.collar.axis
      branch.collar.axis = treeUnit(x * horizontal, y * vertical, z * horizontal)
    }
  }
  for (const shoot of tree.shoots) {
    fit(shoot.start)
    fit(shoot.end)
  }
}

/** Ease long twigs into the nominal ground-plan disc and keep leaves inside the height. */
function containTree(mesh: TreeMesh, input: TreeParameters) {
  const radius = input.spreadM / 2
  const wood = mesh.barkUV.length / 2
  for (let i = 0; i < mesh.position.length; i += 3) {
    let x = mesh.position[i] as number
    let z = mesh.position[i + 2] as number
    const r = Math.sqrt(x * x + z * z)
    const shoulder = 0.84 * radius
    if (r > shoulder) {
      const tail = radius - shoulder
      const scale = (shoulder + (tail * (r - shoulder)) / (tail + r - shoulder)) / r
      x *= scale
      z *= scale
    }
    mesh.position[i] = x
    mesh.position[i + 2] = z
    if (i >= wood * 3) {
      const y = mesh.position[i + 1] as number
      mesh.position[i + 1] = Math.max(0.015 * input.heightM, Math.min(input.heightM, y))
    }
  }
  return mesh
}

/** Root-local metres and linear RGB. Both levels sample the same terminal wood. */
export function buildTree(rawInput: TreeInput) {
  const input = resolveTreeParameters(rawInput)
  if (input.form === 'palm') return buildPalm(input)
  const estimate = estimateTree(input)
  // Grow at the requested height and spread, then fit the centrelines to the crown.
  const skeleton = treeSkeleton(input)
  const { horizontal, vertical } = crownScale(skeleton, input, input.spreadM)
  fitSkeleton(skeleton, horizontal, vertical)
  const pine = input.form === 'conifer'
  const boughs = skeleton.scaffolds.length
  const farWood = farWoodTriangles(input.form, skeleton.trunks.length, boughs)
  const farCards = estimate.farTriangles - farWood
  const near = treeWriter(estimate.triangles, estimate.leaves, 4)
  const far = treeWriter(estimate.farTriangles, farCards, 3)
  for (const trunk of skeleton.trunks) {
    writeTreeBranch(near, trunk)
    writeTreeBranch(far, trunk, true)
  }
  for (const [i, bough] of skeleton.scaffolds.entries()) {
    writeTreeBranch(near, bough)
    if (!layered(input.form) || i % 2 === 0) writeTreeBranch(far, bough, true)
  }
  for (const branch of skeleton.branches) writeTreeBranch(near, branch)
  // Vigorous terminal shoots carry more growth. The same weights preserve gaps
  // at the far level, and cumulative integer quotas spend exactly the estimate.
  const buds = skeleton.shoots.map((shoot) => {
    const vigor = hash3(shoot.seed, 7, 3, 1)
    // Even shares close the column of a cypress and the flat top of an umbrella.
    if (input.form === 'cypress') return 10 + 6 * vigor
    if (input.form === 'umbrella') return 6 + 14 * vigor
    if (!pine) return 1 + Math.floor(60 * vigor ** 3)
    // Long lower boughs carry far more needles than the short shoots near the top.
    const run = Math.hypot(
      shoot.end[0] - shoot.start[0],
      shoot.end[1] - shoot.start[1],
      shoot.end[2] - shoot.start[2],
    )
    return run * (0.7 + 0.6 * vigor)
  })
  const total = buds.reduce((sum, count) => sum + count, 0)
  let cumulative = 0
  const last = skeleton.shoots.length - 1
  for (const [i, shoot] of skeleton.shoots.entries()) {
    cumulative += buds[i] as number
    // Fractional pine weights can round the final quota down, so the last shoot takes
    // the remainder and every card the writer reserved is written.
    const nearCount =
      (i === last ? estimate.leaves : Math.floor((cumulative * estimate.leaves) / total)) -
      near.cards
    const farCount =
      (i === last ? farCards : Math.floor((cumulative * farCards) / total)) - far.cards
    const palette = seasonalPalette(input, shoot.seed)
    writeTreeSprigs(near, shoot, input, palette, nearCount)
    writeTreeSprigs(far, shoot, input, palette, farCount)
  }
  return {
    near: containTree(finishTreeMesh(near), input),
    far: containTree(finishTreeMesh(far), input),
    estimate,
  }
}
