export const TREE_FORMS = [
  'round',
  'spreading',
  'upright',
  'conifer',
  'weeping',
  'multistem',
  'palm',
  'cypress',
  'umbrella',
  'olive',
] as const

/** Trunk and branch material. Pear is the original painted bark (the default); the rest are bark photos. */
export const TREE_BARKS = ['pear', 'birch', 'oak', 'pine', 'willow'] as const

/** The time of year turns the leaves; it does not move the wood. */
export const TREE_SEASONS = ['spring', 'summer', 'autumn', 'winter'] as const

/** What lies on the tree in any season: rain wets it, snow settles on what faces the sky. */
export const TREE_WEATHERS = ['none', 'rain', 'snow'] as const

export const TREE_LIMITS = {
  minHeight: 0.2,
  maxHeight: 1000,
  minSpread: 0.1,
  maxSpread: 1000,
  maxCoordinate: 10_000,
  maxTrees: 40,
} as const

/** Branch density at which every habit grows its natural number of limbs. */
export const TREE_DEFAULT_BRANCH_DENSITY = 0.5

/** Multiplier on leaf sprig size; 1 is the natural size. */
export const TREE_LEAF_SCALE = { min: 0.25, max: 3, default: 1 } as const

/** Multiplier on trunk and branch thickness together; 1 is the natural size. */
export const TREE_TRUNK_THICKNESS = { min: 0.25, max: 3, default: 1 } as const
