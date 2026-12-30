import {
  type TREE_BARKS,
  TREE_DEFAULT_BRANCH_DENSITY,
  type TREE_FORMS,
  TREE_LEAF_SCALE,
  type TREE_SEASONS,
  TREE_TRUNK_THICKNESS,
  type TREE_WEATHERS,
} from '../schema/nodes/tree-limits'
import type { Rgb } from './color-rgb'

export {
  TREE_BARKS,
  TREE_DEFAULT_BRANCH_DENSITY,
  TREE_FORMS,
  TREE_LEAF_SCALE,
  TREE_SEASONS,
  TREE_TRUNK_THICKNESS,
  TREE_WEATHERS,
} from '../schema/nodes/tree-limits'
export type TreeForm = (typeof TREE_FORMS)[number]
export type TreeBark = (typeof TREE_BARKS)[number]
export type TreeSeason = (typeof TREE_SEASONS)[number]
export type TreeWeather = (typeof TREE_WEATHERS)[number]
export const TREE_MAX_TRIANGLES = 12_000
export const TREE_FAR_MAX_TRIANGLES = 600

export type TreeParameters = {
  form: TreeForm
  heightM: number
  spreadM: number
  foliage: string
  density: number
  /** 0 sparse, 0.5 the habit's natural branching, 1 dense. */
  branchDensity: number
  /** Multiplier on leaf sprig size; 1 natural. */
  leafScale: number
  /** Multiplier on trunk and branch thickness; 1 natural. */
  trunkThickness: number
  /** Turns the leaves; summer is the owner's colour. */
  season: TreeSeason
  seed: number
  gen: 1
}

export type TreeInput = Omit<
  TreeParameters,
  'spreadM' | 'branchDensity' | 'leafScale' | 'trunkThickness' | 'season'
> & {
  season?: TreeSeason
  spreadM?: number
  branchDensity?: number
  leafScale?: number
  trunkThickness?: number
}

type Habit = {
  spread: number
  stems: number
  stemVariation: number
  scaffolds: number
  clear: number
  leader: number
  rise: number
  pendulous: number
  /** Keeps its leaves all year. */
  evergreen: boolean
}

/** Fractions of the requested height and crown diameter. */
export const TREE_HABITS: Readonly<Record<TreeForm, Habit>> = {
  round: {
    spread: 0.8,
    stems: 1,
    stemVariation: 0,
    scaffolds: 13,
    clear: 0.24,
    leader: 0.87,
    rise: 0.25,
    pendulous: 0,
    evergreen: false,
  },
  spreading: {
    spread: 1.2,
    stems: 1,
    stemVariation: 0,
    scaffolds: 13,
    clear: 0.2,
    leader: 0.82,
    rise: 0.23,
    pendulous: 0.18,
    evergreen: false,
  },
  upright: {
    spread: 0.36,
    stems: 1,
    stemVariation: 0,
    scaffolds: 16,
    clear: 0.14,
    leader: 0.94,
    rise: 0.25,
    pendulous: 0,
    evergreen: false,
  },
  conifer: {
    spread: 0.57,
    stems: 1,
    stemVariation: 0,
    scaffolds: 40,
    clear: 0.17,
    leader: 1,
    rise: 0,
    pendulous: 0.35,
    evergreen: true,
  },
  weeping: {
    spread: 1.05,
    stems: 1,
    stemVariation: 0,
    scaffolds: 12,
    clear: 0.23,
    leader: 0.9,
    rise: 0.38,
    pendulous: 1,
    evergreen: false,
  },
  multistem: {
    spread: 0.85,
    stems: 3,
    stemVariation: 2,
    scaffolds: 4,
    clear: 0.16,
    leader: 0.86,
    rise: 0.24,
    pendulous: 0,
    evergreen: false,
  },
  palm: {
    spread: 0.44,
    stems: 1,
    stemVariation: 0,
    scaffolds: 16,
    clear: 0.82,
    leader: 0.86,
    rise: 0.14,
    pendulous: 0.42,
    evergreen: true,
  },
  cypress: {
    spread: 0.18,
    stems: 1,
    stemVariation: 0,
    scaffolds: 36,
    clear: 0.06,
    leader: 1,
    rise: 0.55,
    pendulous: 0,
    evergreen: true,
  },
  umbrella: {
    spread: 1.1,
    stems: 1,
    stemVariation: 0,
    scaffolds: 14,
    clear: 0.56,
    leader: 0.88,
    rise: 0.16,
    pendulous: 0,
    evergreen: true,
  },
  olive: {
    spread: 0.95,
    stems: 2,
    stemVariation: 1,
    scaffolds: 6,
    clear: 0.18,
    leader: 0.82,
    rise: 0.22,
    pendulous: 0.1,
    evergreen: true,
  },
}

/** Scenes reach the builders without a schema pass, so a form this version does not know
 * grows as a round tree instead of failing. */
export function normalizeTreeForm(form: string): TreeForm {
  return Object.hasOwn(TREE_HABITS, form) ? (form as TreeForm) : 'round'
}

export function defaultTreeSpread(form: TreeForm, heightM: number): number {
  return heightM * TREE_HABITS[normalizeTreeForm(form)].spread
}

export function resolveTreeParameters(input: TreeInput): TreeParameters {
  const form = normalizeTreeForm(input.form)
  return {
    ...input,
    form,
    spreadM: input.spreadM ?? defaultTreeSpread(form, input.heightM),
    branchDensity: input.branchDensity ?? TREE_DEFAULT_BRANCH_DENSITY,
    leafScale: input.leafScale ?? TREE_LEAF_SCALE.default,
    trunkThickness: input.trunkThickness ?? TREE_TRUNK_THICKNESS.default,
    season: input.season ?? 'summer',
  }
}

export type TreeMesh = {
  position: Float32Array
  normal: Float32Array
  color: Float32Array
  /** Near sprigs are quads. A coarse bough fits a triangle. Both follow the wood vertices. */
  sprigCorners: 3 | 4
  sprigs: Uint8Array
  /** Local bark coordinates precede the sprigs. The renderer places them in its atlas. */
  barkUV: Float32Array
  index: Uint16Array | Uint32Array
}

export type TreeEstimate = {
  triangles: number
  farTriangles: number
  woodTriangles: number
  /** Number of two-triangle foliage primitives (sprig cards) at near detail. */
  leaves: number
}

export type TreeBranch = {
  points: Rgb[]
  radius: number
  tipRadius: number
  sides: number
  collar?: { axis: Rgb; parentRadius: number; rings: [Rgb, Rgb] }
}

export type TreeShoot = { start: Rgb; end: Rgb; seed: number }
export type TreeSkeleton = {
  branches: TreeBranch[]
  scaffolds: TreeBranch[]
  shoots: TreeShoot[]
  trunks: TreeBranch[]
}
