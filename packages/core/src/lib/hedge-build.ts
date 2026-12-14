import type { HedgeNode } from '../schema'
import { HEDGE_FOLIAGE, hedgeLeafDirectionOf, hedgePlantOf } from '../schema/nodes/hedge-limits'
import type { GroundRead } from './ground-read'
import { HEDGE_MAX_TRIANGLES, type HedgeEstimate, type HedgeFormInput } from './hedge-form'
import { type HedgeFootRun, standHedgeLine } from './hedge-ground'
import { type HedgeLine, hedgeLine } from './hedge-line'

/** About 3,800 triangles a metre including the body at the 0.7 m by 1.2 m reference section. */
const LEAVES_PER_M = 1800
const REFERENCE_GIRTH = 3.1
const LEAF_SCALE = 0.65
const LEAF_COVER = 1.5
const SHOOTS_PER_M = 3
const SPRIG_LEAVES = 7
const SHOOT_LEAVES = 3 * SPRIG_LEAVES
/** Station steps a mesh: a chunk a camera can cull, about 7 m of a hedge 0.7 m wide. */
export const HEDGE_CHUNK_ROWS = 48

const mix = (a: number, b: number, t: number) => a + (b - a) * t
const cellRowsOf = (run: HedgeFootRun) => (run.ring ? run.stations.length : run.stations.length - 1)
const lengthOf = (run: HedgeFootRun) => run.to - run.from
const leavesOf = (run: HedgeFootRun, perM: number) =>
  cellRowsOf(run) > 0 ? Math.floor(perM * lengthOf(run)) : 0
const shootsOf = (run: HedgeFootRun, perM: number) =>
  cellRowsOf(run) > 0 ? Math.floor(perM * lengthOf(run)) : 0

/** Sides round a trunk under a hedge on stilts, and its rings from the ground into the body. */
export const HEDGE_TRUNK_SIDES = 8
export const HEDGE_TRUNK_RINGS = 9
/** The limbs a trunk forks into on its way up into the body, and their sides and rings. */
export const HEDGE_TRUNK_BRANCHES = 5
export const HEDGE_BRANCH_SIDES = 5
export const HEDGE_BRANCH_RINGS = 4
/** One trunk and its limbs: each ring has a seam vertex twice, so the bark wraps round it. */
export const HEDGE_TRUNK_VERTICES =
  (HEDGE_TRUNK_SIDES + 1) * HEDGE_TRUNK_RINGS +
  HEDGE_TRUNK_BRANCHES * (HEDGE_BRANCH_SIDES + 1) * HEDGE_BRANCH_RINGS
export const HEDGE_TRUNK_TRIANGLES =
  HEDGE_TRUNK_SIDES * 2 * (HEDGE_TRUNK_RINGS - 1) +
  HEDGE_TRUNK_BRANCHES * HEDGE_BRANCH_SIDES * 2 * (HEDGE_BRANCH_RINGS - 1)

/** How many trunks a run on stilts stands on: one a spacing, at least one. None without stilts. */
export function hedgeTrunksOf(
  run: HedgeFootRun,
  input: Pick<HedgeFormInput, 'stilts' | 'trunkSpacing'>,
): number {
  if (!input.stilts || cellRowsOf(run) <= 0) return 0
  return Math.max(1, Math.round(lengthOf(run) / input.trunkSpacing))
}

/** Where a run's trunk `k` stands, in metres along the line: evenly, centred in the run. */
export function hedgeTrunkAt(run: HedgeFootRun, trunks: number, k: number): number {
  return run.from + ((k + 0.5) * lengthOf(run)) / trunks
}

/** The length of one piece of each edging along its band: a stone, a brick, a strip's step. */
export const HEDGE_EDGING_STEP = { stone: 0.45, brick: 0.23, gravel: 0.12, mulch: 0.12 } as const
/** A strip of gravel or mulch is this many cells across its band. */
export const HEDGE_EDGING_ACROSS = 3
const MAX_EDGING_PIECES = 2000

/** How far out from the centreline the middle of a hedge's edging band runs. */
export function hedgeEdgingMiddle(
  input: Pick<HedgeFormInput, 'width' | 'edgingWidth' | 'edgingOffset'>,
) {
  return input.width / 2 + input.edgingOffset + input.edgingWidth / 2
}

/**
 * The loops of edging round a run, as the pieces each is cut into. An open run is ringed by one
 * loop, its two sides joined round both ends; a ring hedge has a loop on each side. Counted from
 * the run's length alone, so the estimate needs no outline: pieces stretch a little to fit.
 */
export function hedgeEdgingLoops(run: HedgeFootRun, input: HedgeFormInput): number[] {
  if (input.edging === 'none' || cellRowsOf(run) <= 0) return []
  const step = HEDGE_EDGING_STEP[input.edging]
  const pieces = (length: number) =>
    Math.min(MAX_EDGING_PIECES, Math.max(8, Math.ceil(length / step)))
  if (run.ring) return [pieces(lengthOf(run)), pieces(lengthOf(run))]
  return [pieces(2 * lengthOf(run) + 2 * Math.PI * hedgeEdgingMiddle(input))]
}

/** What one loop of edging cut into `pieces` emits: a block a piece, or a strip a step. */
export function hedgeEdgingCost(edging: HedgeFormInput['edging'], pieces: number) {
  if (edging === 'stone' || edging === 'brick')
    return { vertices: pieces * 20, triangles: pieces * 10 }
  const across = HEDGE_EDGING_ACROSS
  return { vertices: pieces * (across + 1), triangles: pieces * across * 2 }
}

/** Columns across the section, bottom of one side over the top to the bottom of the other. */
export function hedgeColumnsOf(input: HedgeFormInput): number {
  const columns = 2 * Math.round((2 * input.height + input.width) / 0.52) + 1
  return Math.min(19, Math.max(11, columns))
}

/** What a hedge of these numbers is given: its columns, and leaves and shoots a metre of run. */
export function hedgeBudgetOf(input: HedgeFormInput) {
  const columns = hedgeColumnsOf(input)
  let [bodyTriangles, planted] = [0, 0]
  for (const run of input.runs) {
    bodyTriangles += Math.max(0, cellRowsOf(run)) * (columns - 1) * 2
    // An open run closes both end sections: columns - 2 triangles each, the columns being odd.
    if (!run.ring && cellRowsOf(run) > 0) bodyTriangles += 2 * (columns - 2)
    // On stilts the underside shows: closed a row at a time, and trunks under it.
    if (input.stilts) bodyTriangles += Math.max(0, cellRowsOf(run)) * 2
    bodyTriangles += hedgeTrunksOf(run, input) * HEDGE_TRUNK_TRIANGLES
    for (const pieces of hedgeEdgingLoops(run, input))
      bodyTriangles += hedgeEdgingCost(input.edging, pieces).triangles
    planted += lengthOf(run)
  }
  const girth = 2 * input.height + input.width
  const size = input.leafSize * LEAF_SCALE * mix(1.4, 1, input.clip)
  // A plant's leaf is narrower or broader than plain foliage's, and grows more or fewer of them.
  const foliage = HEDGE_FOLIAGE[input.species]
  // A card is a square of `card` leaves a side, counted as a leaf: far fewer of them cover the body.
  const side = foliage.card > 0 ? size * foliage.card : size
  const leafArea = (side * side * (foliage.card > 0 ? 1 : foliage.aspect)) / 2
  // The hedge's own density scales its plant's count, within the same cap as the rest.
  const cover = foliage.cover * input.leafDensity
  const wanted = Math.min(
    LEAVES_PER_M * Math.min(2.2, Math.max(0.6, girth / REFERENCE_GIRTH)) * cover,
    (LEAF_COVER * cover * girth) / leafArea,
  )
  const loose = (1 - input.clip) * (1 - input.clip)
  const shoots = SHOOTS_PER_M * loose
  const room = Math.max(0, (HEDGE_MAX_TRIANGLES - bodyTriangles) / 2)
  const asked = (wanted + shoots * SHOOT_LEAVES) * planted
  const share = asked > room ? room / asked : 1
  return { columns, bodyTriangles, leavesPerM: wanted * share, shootsPerM: shoots * share }
}

/** Numeric estimate over a planned hedge: allocates only constant storage. */
export function estimateHedge(input: HedgeFormInput): HedgeEstimate {
  const { columns, bodyTriangles, leavesPerM, shootsPerM } = hedgeBudgetOf(input)
  let [leaves, vertices, meshes] = [0, 0, 0]
  for (const run of input.runs) {
    const cellRows = cellRowsOf(run)
    if (cellRows <= 0) continue
    const chunks = Math.ceil(cellRows / HEDGE_CHUNK_ROWS)
    meshes += chunks
    vertices += (cellRows + chunks) * columns
    // A run's trunks are one mesh of their own, drawn in bark.
    const trunks = hedgeTrunksOf(run, input)
    if (trunks > 0) {
      meshes++
      vertices += trunks * HEDGE_TRUNK_VERTICES
    }
    for (const pieces of hedgeEdgingLoops(run, input)) {
      meshes++
      vertices += hedgeEdgingCost(input.edging, pieces).vertices
    }
    leaves += leavesOf(run, leavesPerM) + shootsOf(run, shootsPerM) * SHOOT_LEAVES
  }
  return {
    triangles: bodyTriangles + leaves * 2,
    vertices: vertices + leaves * 4,
    bodyTriangles,
    leaves,
    meshes,
  }
}

export type HedgePlan = {
  line: HedgeLine
  runs: HedgeFootRun[]
  input: HedgeFormInput
  estimate: HedgeEstimate
  /** False when the estimate is over the cap: nothing is built. */
  withinBudget: boolean
}

/**
 * What a hedge would be built as, on a ground: its line, its runs standing on that ground, and
 * the count of what it would emit. Allocates only the stations (bounded by `HEDGE_MAX_STATIONS`); no mesh.
 */
export function planHedge(node: HedgeNode, ground: GroundRead): HedgePlan {
  const line = hedgeLine(node)
  const runs = standHedgeLine(line, node.width, ground)
  const species = hedgePlantOf(node.species)
  const input: HedgeFormInput = {
    height: node.height,
    width: node.width,
    clip: node.clip,
    profile: node.profile,
    species,
    leafSize: node.leafSize,
    leafColor: node.leafColor,
    bodyColor: node.bodyColor,
    colorVariation: node.colorVariation,
    leafDensity: node.leafDensity,
    ...hedgeLeafDirectionOf(species, node),
    stilts: node.stilts,
    trunkHeight: node.trunkHeight,
    trunkSpacing: node.trunkSpacing,
    edging: node.edging,
    edgingWidth: node.edgingWidth,
    edgingOffset: node.edgingOffset,
    seed: node.seed,
    runs,
    endRadius: line.endRadius,
  }
  const estimate = estimateHedge(input)
  return {
    line,
    runs,
    input,
    estimate,
    withinBudget: estimate.triangles <= HEDGE_MAX_TRIANGLES,
  }
}
