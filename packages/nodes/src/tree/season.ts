import { hash3, linearColor, type Rgb, type TreeParameters } from '@pascal-app/core'
import { type FoliagePalette, foliagePaletteOf } from '../shared/foliage'

/**
 * The year turns the leaves, never the wood: the skeleton, its fit and its seed are the summer
 * tree's, so a tree changes season in place. Leaf tiles are painted grey and take their colour
 * from the vertices, so a season is a share of leaves and the tones they are drawn in.
 */

/** Share of the summer leaves a broadleaf carries. Winter keeps a few dead ones hanging on. */
const BROADLEAF_SHARE = { spring: 0.72, summer: 1, autumn: 0.82, winter: 0.012 } as const

/** Needles stay all year; new growth in spring only lightens their tips. */
export function seasonalLeafShare(input: Pick<TreeParameters, 'form' | 'season'>): number {
  return input.form === 'conifer' ? 1 : BROADLEAF_SHARE[input.season]
}

/** Autumn hues in linear RGB, from butter yellow to deep red. */
const AUTUMN: readonly Rgb[] = [
  [0.62, 0.42, 0.035],
  [0.66, 0.27, 0.025],
  [0.55, 0.12, 0.02],
  [0.36, 0.045, 0.03],
]
const DEAD_LEAF: Rgb = [0.2, 0.105, 0.045]

const blend = (a: Rgb, b: Rgb, t: number): Rgb => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
  a[2] + (b[2] - a[2]) * t,
]

/**
 * The palette one shoot's leaves are drawn in. Each tree leans to one autumn hue, from its seed,
 * and its shoots turn unevenly around it, some still green.
 */
export function seasonalPalette(
  input: Pick<TreeParameters, 'form' | 'season' | 'foliage' | 'seed'>,
  shootSeed: number,
): FoliagePalette {
  const own = linearColor(input.foliage)
  const draw = hash3(shootSeed, 41, 17, 5)
  if (input.season === 'summer') return foliagePaletteOf(own)
  if (input.form === 'conifer') {
    if (input.season === 'spring' && draw < 0.4)
      return foliagePaletteOf([own[0] * 1.45, own[1] * 1.4, own[2] * 0.75])
    if (input.season === 'winter')
      return foliagePaletteOf([own[0] * 0.78, own[1] * 0.8, own[2] * 1.05])
    return foliagePaletteOf(own)
  }
  if (input.season === 'spring')
    return foliagePaletteOf([own[0] * 1.3, own[1] * 1.28, own[2] * 0.78])
  if (input.season === 'winter') return foliagePaletteOf(DEAD_LEAF)
  // Autumn: the tree's own hue, a neighbour for a third of its shoots, and a few still turning.
  const lean = Math.floor(hash3(input.seed, 23, 7, 11) * AUTUMN.length)
  const step = draw < 0.62 ? 0 : draw < 0.86 ? (hash3(shootSeed, 3, 9, 2) < 0.5 ? -1 : 1) : 0
  const hue = AUTUMN[Math.min(AUTUMN.length - 1, Math.max(0, lean + step))] as Rgb
  const turning = draw >= 0.86 ? 0.35 + 0.4 * hash3(shootSeed, 5, 1, 8) : 0
  return foliagePaletteOf(blend(hue, own, turning))
}
