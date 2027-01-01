import { hash3, linearColor, type Rgb, TREE_HABITS, type TreeParameters } from '@pascal-app/core'
import { type FoliagePalette, foliagePaletteOf } from '../shared/foliage'

/**
 * The year turns the leaves, never the wood: the skeleton, its fit and its seed are the summer
 * tree's, so a tree changes season in place. Leaf tiles are painted grey and take their colour
 * from the vertices, so a season is a share of leaves and the tones they are drawn in.
 */

/** Share of the summer leaves a broadleaf carries. Winter keeps a few dead ones hanging on. */
const BROADLEAF_SHARE = { spring: 0.72, summer: 1, autumn: 0.82, winter: 0.012 } as const

/** Evergreen leaves stay all year; new growth in spring only lightens their tips. */
export function seasonalLeafShare(input: Pick<TreeParameters, 'form' | 'season'>): number {
  return TREE_HABITS[input.form].evergreen ? 1 : BROADLEAF_SHARE[input.season]
}

/**
 * The foliage colour a season starts from, by form. Changing the season sets the tree's foliage
 * to this, and the picker then tunes it like any other colour.
 */
const SEASON_FOLIAGE = {
  broadleaf: { spring: '#86b84a', summer: '#609343', autumn: '#c8742a', winter: '#6e4a2c' },
  evergreen: { spring: '#5f9a4a', summer: '#609343', autumn: '#4f7f3c', winter: '#3f6545' },
} as const

export function seasonFoliage(
  form: TreeParameters['form'],
  season: TreeParameters['season'],
): string {
  return SEASON_FOLIAGE[TREE_HABITS[form].evergreen ? 'evergreen' : 'broadleaf'][season]
}

/**
 * The colour a tree's leaves are drawn around. A tree still in the default summer green follows
 * its season, so one given a season outside the inspector turns too; any other colour is kept.
 */
export function treeFoliage(
  input: Pick<TreeParameters, 'form' | 'foliage'> & { season?: TreeParameters['season'] },
): string {
  return input.foliage.toLowerCase() === SEASON_FOLIAGE.broadleaf.summer
    ? seasonFoliage(input.form, input.season ?? 'summer')
    : input.foliage
}

const SUMMER_GREEN = linearColor(SEASON_FOLIAGE.broadleaf.summer)

const blend = (a: Rgb, b: Rgb, t: number): Rgb => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
  a[2] + (b[2] - a[2]) * t,
]

const tint = (c: Rgb, r: number, g: number, b: number): Rgb => [c[0] * r, c[1] * g, c[2] * b]

/**
 * The palette one shoot's leaves are drawn in, always around the tree's own foliage colour. In
 * autumn each tree leans a little redder or yellower from its seed, and its shoots turn unevenly
 * around it, a few still green.
 */
export function seasonalPalette(
  input: Pick<TreeParameters, 'form' | 'season' | 'foliage' | 'seed'>,
  shootSeed: number,
): FoliagePalette {
  const own = linearColor(treeFoliage(input))
  const draw = hash3(shootSeed, 41, 17, 5)
  if (TREE_HABITS[input.form].evergreen) {
    // New growth lightens the tips of some shoots in spring.
    if (input.season === 'spring' && draw < 0.4) return foliagePaletteOf(tint(own, 1.45, 1.4, 0.75))
    return foliagePaletteOf(own)
  }
  if (input.season !== 'autumn') return foliagePaletteOf(own)
  const lean = tint(own, 1, 0.8 + 0.4 * hash3(input.seed, 23, 7, 11), 1)
  if (draw < 0.62) return foliagePaletteOf(lean)
  if (draw < 0.86)
    return foliagePaletteOf(
      hash3(shootSeed, 3, 9, 2) < 0.5 ? tint(lean, 0.95, 0.68, 0.9) : tint(lean, 1, 1.3, 1),
    )
  return foliagePaletteOf(blend(lean, SUMMER_GREEN, 0.35 + 0.4 * hash3(shootSeed, 5, 1, 8)))
}
