/**
 * The 4 x 4 plant atlases in `/material/planting/`: column, row from the top, then the opaque crop
 * of the cell as left, right, bottom, top. Leaf cells average 0.5 linear luminance and flower
 * cells 0.76, so a leaf tint divided by that average comes out as the colour the owner picked.
 *
 * Rows 4 to 7 are the `seasons` atlas, fetched only by a bed outside summer. Its spring sprig and
 * bud spike take a tint like the leaf cells; the rest keep the colours they dried or turned to.
 */
export type Sprite = readonly [number, number, number, number, number, number]

export const SPRITES = {
  shrubA: [0, 0, 0.207, 0.797, 0.012, 0.986],
  shrubB: [1, 0, 0.105, 0.939, 0.012, 0.986],
  perennial: [2, 0, 0.141, 0.863, 0.014, 0.984],
  boxwood: [3, 0, 0.158, 0.842, 0.012, 0.986],
  salvia: [0, 1, 0.113, 0.893, 0.012, 0.984],
  spikeA: [1, 1, 0.406, 0.594, 0.012, 0.984],
  spikeB: [2, 1, 0.393, 0.611, 0.012, 0.986],
  plume: [3, 1, 0.291, 0.697, 0.012, 0.982],
  daisy: [0, 2, 0.016, 0.984, 0.014, 0.986],
  cluster: [1, 2, 0.014, 0.986, 0.018, 0.982],
  fivePetal: [2, 2, 0.014, 0.986, 0.02, 0.982],
  /** One flower of the five-petal spray. */
  floret: [2, 2, 0.512, 0.858, 0.56, 0.908],
  allium: [3, 2, 0.014, 0.986, 0.018, 0.984],
  carpetA: [0, 3, 0.016, 0.986, 0.031, 0.969],
  carpetB: [1, 3, 0.014, 0.986, 0.021, 0.979],
  grass: [2, 3, 0.016, 0.965, 0.012, 0.963],
  litter: [3, 3, 0.014, 0.986, 0.033, 0.967],
  springSprig: [0, 4, 0.332, 0.672, 0.012, 0.986],
  autumnSprig: [1, 4, 0.141, 0.861, 0.016, 0.984],
  bareTwig: [2, 4, 0.053, 0.949, 0.012, 0.986],
  witheredSprig: [3, 4, 0.148, 0.838, 0.012, 0.986],
  budSpike: [0, 5, 0.43, 0.566, 0.012, 0.986],
  seedSpikeA: [1, 5, 0.422, 0.584, 0.012, 0.984],
  seedSpikeB: [2, 5, 0.391, 0.607, 0.012, 0.986],
  dryPlume: [3, 5, 0.24, 0.742, 0.012, 0.982],
  driedHead: [0, 6, 0.014, 0.986, 0.02, 0.982],
  driedBract: [1, 6, 0.016, 0.986, 0.018, 0.982],
  alliumSeed: [2, 6, 0.021, 0.982, 0.016, 0.984],
  budTwig: [3, 6, 0.074, 0.928, 0.012, 0.984],
  dormantMat: [0, 7, 0.014, 0.986, 0.035, 0.955],
  bronzeSprig: [1, 7, 0.158, 0.842, 0.012, 0.986],
  dryGrass: [2, 7, 0.018, 0.969, 0.012, 0.963],
  fallen: [3, 7, 0.014, 0.984, 0.037, 0.963],
} as const satisfies Record<string, Sprite>

export const LEAF_GAIN = 1 / 0.5
/** Below the cells' own average: a white petal at full albedo burns out in sunlight. */
export const FLOWER_GAIN = 0.86

/** Width over length of a sprite's opaque crop. */
export const spriteAspect = ([, , left, right, bottom, top]: Sprite) =>
  (right - left) / (top - bottom)

/** Whether a sprite is drawn from the `seasons` atlas, so in a mesh of its own. */
export const isSeasonal = (sprite: Sprite) => sprite[1] >= 4

export function spriteUV([column, row, left, right, bottom, top]: Sprite, u: number, v: number) {
  return [
    (column + left + (right - left) * u) / 4,
    (3 - (row % 4) + bottom + (top - bottom) * v) / 4,
  ] as const
}

/** An opaque texel for solid parts (stems, blades, the crown's dark interior): a thick leaf. */
export const SOLID_UV = spriteUV(SPRITES.carpetB, 0.5, 0.3)
