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
  /** Leaves over the plant's own count: 1 its own, fewer below, more above. */
  minLeafDensity: 0.25,
  maxLeafDensity: 3,
  /** Leaf direction (`HedgeFoliage.tilt`, `lean`, `wander`), when a hedge sets its own. */
  maxLeafTilt: 0.9,
  minLeafLean: -1,
  maxLeafLean: 2,
  maxLeafWander: 2,
  maxGaps: 16,
  minGapWidth: 0.1,
  maxGapWidth: 1000,
  minTrunkHeight: 0.2,
  maxTrunkHeight: 20,
  minTrunkSpacing: 0.5,
  maxTrunkSpacing: 20,
  minEdgingWidth: 0.05,
  maxEdgingWidth: 3,
  maxEdgingOffset: 5,
} as const

/** What lines the foot of a hedge: nothing, a row of stones or bricks, or a strip of gravel or mulch. */
export const HEDGE_EDGINGS = ['none', 'stone', 'brick', 'gravel', 'mulch'] as const

/** The sections a hedge is clipped to: what a gardener cuts it to. */
export const HEDGE_PROFILES = ['box', 'tapered', 'rounded', 'arched'] as const

/** The plants a hedge can be grown from; `default` is the plain foliage every hedge had before, and the one a new hedge gets. */
export const HEDGE_PLANTS = [
  'default',
  'boxwood',
  'yew',
  'privet',
  'laurel',
  'beech',
  'copperBeech',
  'hornbeam',
  'leylandii',
] as const

export type HedgePlant = (typeof HEDGE_PLANTS)[number]

/** The plant a stored name stands for: `default` was saved as `none`, and an unknown name grows plain foliage. */
export function hedgePlantOf(name: unknown): HedgePlant {
  return HEDGE_PLANTS.includes(name as HedgePlant) ? (name as HedgePlant) : 'default'
}

/**
 * What choosing a plant writes besides itself: the leaf it grows, its colour and the section it is
 * usually clipped to. Each stays editable afterwards; the plant, which is stored, keeps the shape
 * and arrangement of its leaves. Its height and width stay as the hedge has them.
 */
export const HEDGE_SPECIES = {
  boxwood: { leafSize: 0.06, leafColor: '#536736', profile: 'rounded' },
  yew: { leafSize: 0.08, leafColor: '#435933', profile: 'box' },
  privet: { leafSize: 0.08, leafColor: '#607e39', profile: 'box' },
  laurel: { leafSize: 0.19, leafColor: '#466223', profile: 'rounded' },
  beech: { leafSize: 0.11, leafColor: '#5b7e28', profile: 'box' },
  copperBeech: { leafSize: 0.11, leafColor: '#6b4239', profile: 'box' },
  hornbeam: { leafSize: 0.1, leafColor: '#53722d', profile: 'box' },
  leylandii: { leafSize: 0.12, leafColor: '#47623b', profile: 'box' },
} as const satisfies Record<
  Exclude<HedgePlant, 'default'>,
  {
    leafSize: number
    leafColor: string
    profile: (typeof HEDGE_PROFILES)[number]
  }
>

export type HedgeSpecies = keyof typeof HEDGE_SPECIES

/** The seasons a hedge can be shown in: the year turns its leaves, never its shape. */
export const HEDGE_SEASONS = ['spring', 'summer', 'autumn', 'winter'] as const
export type HedgeSeason = (typeof HEDGE_SEASONS)[number]

/** The weather a hedge stands in: dry, wet with rain, or under settled snow. */
export const HEDGE_WEATHERS = ['none', 'rain', 'snow'] as const
export type HedgeWeather = (typeof HEDGE_WEATHERS)[number]

/**
 * The leaf colour each plant shows in each season; summer is its usual one. Evergreens only
 * freshen in spring and dull in winter (boxwood bronzes); beech and hornbeam hedges turn in
 * autumn and hold their dead leaves through winter, so a hedge keeps its leaves all year.
 */
export const HEDGE_SEASON_COLORS = {
  default: { spring: '#6aa83c', summer: '#4c8a32', autumn: '#5a7e30', winter: '#3f6a3a' },
  boxwood: { spring: '#6f8a3e', summer: '#536736', autumn: '#5f6634', winter: '#6e6236' },
  yew: { spring: '#5f7d38', summer: '#435933', autumn: '#43572f', winter: '#3b4c30' },
  privet: { spring: '#78a040', summer: '#607e39', autumn: '#5e7535', winter: '#556a36' },
  laurel: { spring: '#5f8430', summer: '#466223', autumn: '#465e25', winter: '#3f5626' },
  beech: { spring: '#84ac3a', summer: '#5b7e28', autumn: '#b8732a', winter: '#8c5a2e' },
  copperBeech: { spring: '#8a4b3a', summer: '#6b4239', autumn: '#8f4a28', winter: '#7c5232' },
  hornbeam: { spring: '#7aa23c', summer: '#53722d', autumn: '#b49a3a', winter: '#8b6a3c' },
  leylandii: { spring: '#58783f', summer: '#47623b', autumn: '#47603a', winter: '#42583c' },
} as const satisfies Record<HedgePlant, Record<HedgeSeason, string>>

/** The leaf colour a plant shows in a season: what picking either writes to the hedge. */
export function hedgeSeasonLeafColor(plant: HedgePlant, season: HedgeSeason): string {
  return HEDGE_SEASON_COLORS[plant][season]
}

/**
 * How a plant carries its leaves, read off close photographs of each: the shape of one leaf, how
 * many grow along one shoot and at what angle, how flat and level those shoots lie, and the
 * colour and finish of the whole. `default` is the plain foliage, leaf by leaf, as before.
 */
export type HedgeFoliage = {
  /** A leaf's width over its length: a needle is narrow, a beech leaf broad. */
  aspect: number
  /** Where along its length a leaf is widest, from 0 at the stalk to 1 at the tip. */
  widest: number
  /** Leaves along one shoot, in one plane, alternately either side; 1 is each leaf on its own. */
  spray: number
  /** How far a leaf turns off its shoot, as the tangent of half that angle. */
  splay: number
  /** How level a shoot lies: 0 along the face of the hedge, 1 flat, facing the sky. */
  layer: number
  /**
   * How level a card lies, as `layer` is for a shoot. Cards are whole sprays, so most lie close to
   * the face; a plant carrying level sprays (beech, hornbeam, laurel) stands them out of it, and
   * tucks their feet deeper in so the face does not cut a line across their leaves.
   */
  tilt: number
  /**
   * How strongly a shoot turns up: privet's shoot straight up. A tilted card's plane slopes its
   * outward shoot down, so a level spray (beech, laurel) needs some lean just to droop only a little.
   */
  lean: number
  /** How far a shoot strays from outward and up, at random: box twigs go every way, beech's do not. */
  wander: number
  /** More or fewer leaves than plain foliage, for the same size of leaf (or card, cut out). */
  cover: number
  /** The spread of leaf tones about the leaf colour: 1 as plain foliage. */
  contrast: number
  /** How far the shade between the leaves is lifted toward the leaf colour, 0 to 1. */
  velvet: number
  /** Knobbles a clipped face keeps, in metres, and how many to a metre. */
  coarse: number
  lumps: number
  /** The colour of new growth at the tip of a shoot, and the share of shoots that carry it. */
  fresh: string
  freshShare: number
  /**
   * A card's side in leaf sizes, or 0. A plant with cards grows each of its sprays as one square
   * card bearing a picture of a real sprig of it, cut out round its leaves; plain foliage, at 0,
   * stands leaf by leaf. A card counts as one leaf: four vertices and two triangles.
   */
  card: number
  /** How rough the leaves are to light: a glossy laurel catches highlights, a yew does not. */
  roughness: number
}

/** The leaf direction a hedge's own fields set, where it sets them; the rest its plant's. */
export type HedgeLeafDirection = { leafTilt?: number; leafLean?: number; leafWander?: number }

/** Which way a hedge's leaves point: its own `leafTilt`, `leafLean` and `leafWander`, else its plant's. */
export function hedgeLeafDirectionOf(plant: HedgePlant, own: HedgeLeafDirection) {
  const foliage = HEDGE_FOLIAGE[plant]
  return {
    leafTilt: own.leafTilt ?? foliage.tilt,
    leafLean: own.leafLean ?? foliage.lean,
    leafWander: own.leafWander ?? foliage.wander,
  }
}

export const HEDGE_FOLIAGE: Record<HedgePlant, HedgeFoliage> = {
  default: {
    aspect: 0.6,
    widest: 0.5,
    spray: 1,
    splay: 0,
    layer: 0,
    tilt: 0,
    lean: 0.5,
    wander: 1.6,
    cover: 1,
    contrast: 1,
    velvet: 0,
    coarse: 0,
    lumps: 1,
    fresh: '#000000',
    freshShare: 0,
    card: 0,
    roughness: 0.88,
  },
  // Small rounded leaves packed into a tight, fine, slightly glossy face. Too small to draw one by
  // one within a hedge's triangles, they are drawn a sprig at a time: a rounded cluster.
  boxwood: {
    aspect: 0.75,
    widest: 0.5,
    spray: 2,
    splay: 0.6,
    layer: 0.1,
    tilt: 0.04,
    lean: 0.6,
    wander: 1.6,
    cover: 3.2,
    contrast: 0.85,
    velvet: 0.8,
    coarse: 0.008,
    lumps: 9,
    fresh: '#9cc24a',
    freshShare: 0.18,
    card: 5.6,
    roughness: 0.6,
  },
  // Flat needles in two ranks along each shoot, drawn a sprig at a time as a narrow feather, over a
  // dark, matte velvet, with lime new growth.
  yew: {
    aspect: 0.4,
    widest: 0.42,
    spray: 3,
    splay: 0.5,
    layer: 0.3,
    tilt: 0.2,
    lean: 0.45,
    wander: 1.2,
    cover: 7,
    contrast: 0.75,
    velvet: 0.8,
    coarse: 0.01,
    lumps: 7,
    fresh: '#8aa83c',
    freshShare: 0.16,
    card: 5.8,
    roughness: 0.82,
  },
  // Oval leaves in pairs, semi-glossy, a little looser than box, on shoots that grow straight up.
  privet: {
    aspect: 0.5,
    widest: 0.45,
    spray: 3,
    splay: 0.5,
    layer: 0.15,
    tilt: 0.06,
    lean: 1,
    wander: 1,
    cover: 5.2,
    contrast: 1,
    velvet: 0.45,
    coarse: 0.018,
    lumps: 5,
    fresh: '#93c450',
    freshShare: 0.12,
    card: 5.4,
    roughness: 0.65,
  },
  // Long leathery leaves held level, pointing outward and a little down along stout shoots:
  // coarse and knobbly even clipped, and glossy.
  laurel: {
    aspect: 0.34,
    widest: 0.5,
    spray: 4,
    splay: 0.4,
    layer: 0.25,
    tilt: 0.5,
    lean: 0.35,
    wander: 1,
    cover: 2.6,
    contrast: 1.25,
    velvet: 0,
    coarse: 0.06,
    lumps: 2.2,
    fresh: '#7fb83c',
    freshShare: 0.1,
    card: 3.6,
    roughness: 0.42,
  },
  // Oval leaves alternating along flat, level sprays that point outward and overlap like shingles.
  beech: {
    aspect: 0.6,
    widest: 0.45,
    spray: 6,
    splay: 0.45,
    layer: 0.5,
    tilt: 0.65,
    lean: 0.5,
    wander: 0.9,
    cover: 2.5,
    contrast: 1.1,
    velvet: 0.3,
    coarse: 0.025,
    lumps: 3.5,
    fresh: '#a8cc58',
    freshShare: 0.15,
    card: 4.9,
    roughness: 0.8,
  },
  // The same sprays in burgundy, with red, translucent new leaves.
  copperBeech: {
    aspect: 0.6,
    widest: 0.45,
    spray: 6,
    splay: 0.45,
    layer: 0.5,
    tilt: 0.65,
    lean: 0.5,
    wander: 0.9,
    cover: 2.5,
    contrast: 1.2,
    velvet: 0.35,
    coarse: 0.025,
    lumps: 3.5,
    fresh: '#a3443c',
    freshShare: 0.25,
    card: 4.9,
    roughness: 0.8,
  },
  // Narrower, ribbed, matte leaves in the same level sprays.
  hornbeam: {
    aspect: 0.5,
    widest: 0.4,
    spray: 6,
    splay: 0.45,
    layer: 0.5,
    tilt: 0.6,
    lean: 0.8,
    wander: 1,
    cover: 2.6,
    contrast: 1,
    velvet: 0.3,
    coarse: 0.02,
    lumps: 4,
    fresh: '#8fbf50',
    freshShare: 0.1,
    card: 5.4,
    roughness: 0.85,
  },
  // Flat feathery fronds fanning from each shoot, drawn a frond at a time: dense, grey-green, low
  // in contrast.
  leylandii: {
    aspect: 0.45,
    widest: 0.35,
    spray: 3,
    splay: 0.35,
    layer: 0.45,
    tilt: 0.18,
    lean: 0.6,
    wander: 1.4,
    cover: 10,
    contrast: 0.7,
    velvet: 0.75,
    coarse: 0.012,
    lumps: 6,
    fresh: '#7f9e48',
    freshShare: 0.12,
    card: 5.1,
    roughness: 0.85,
  },
}
