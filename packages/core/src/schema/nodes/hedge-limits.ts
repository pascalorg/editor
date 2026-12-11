// In a file with no dependency: the agent tool contract reads the same bounds without loading the node schemas.

/** Bounds of a stored hedge. Every builder and tool reads these; nothing else bounds a hedge. */
export const HEDGE_LIMITS = {
  minPoints: 2,
  maxPoints: 64,
  /** A coordinate farther than this from the Site's origin is not a garden. */
  maxCoordinate: 10_000,
  minHeight: 0.1,
  maxHeight: 1000,
  minWidth: 0.1,
  maxWidth: 1000,
  minLeafSize: 0.03,
  maxLeafSize: 0.3,
  maxGaps: 16,
  minGapWidth: 0.1,
  maxGapWidth: 1000,
} as const

/** The sections a hedge is clipped to: what a gardener cuts it to. */
export const HEDGE_PROFILES = ['box', 'tapered', 'rounded', 'arched'] as const

/**
 * The plants a hedge is commonly grown from, as the foliage and clipped section each one sets.
 * Choosing one writes these fields and nothing else: it is not stored, so a hedge with no species
 * keeps its own values, and its size, line and clip stay as drawn.
 */
export const HEDGE_SPECIES = {
  boxwood: { leafSize: 0.04, leafColor: '#3d6b2c', profile: 'rounded' },
  yew: { leafSize: 0.04, leafColor: '#2b4a25', profile: 'box' },
  privet: { leafSize: 0.06, leafColor: '#558c36', profile: 'box' },
  laurel: { leafSize: 0.18, leafColor: '#356f2e', profile: 'rounded' },
  beech: { leafSize: 0.1, leafColor: '#6d9a3a', profile: 'tapered' },
  copperBeech: { leafSize: 0.1, leafColor: '#4a2a33', profile: 'tapered' },
  hornbeam: { leafSize: 0.1, leafColor: '#5f913c', profile: 'box' },
  leylandii: { leafSize: 0.06, leafColor: '#3a5c36', profile: 'tapered' },
} as const satisfies Record<
  string,
  { leafSize: number; leafColor: string; profile: (typeof HEDGE_PROFILES)[number] }
>

export type HedgeSpecies = keyof typeof HEDGE_SPECIES

/** The species whose foliage and section a hedge has, or null when its values are its own. */
export function hedgeSpeciesOf(hedge: {
  leafSize: number
  leafColor: string
  profile: string
}): HedgeSpecies | null {
  for (const [name, s] of Object.entries(HEDGE_SPECIES))
    if (
      Math.abs(s.leafSize - hedge.leafSize) < 1e-6 &&
      s.leafColor.toLowerCase() === hedge.leafColor.toLowerCase() &&
      s.profile === hedge.profile
    )
      return name as HedgeSpecies
  return null
}
