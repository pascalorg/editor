/**
 * The 4 x 4 plant atlas in `/material/planting/`: column, row from the top, then the opaque crop
 * of the cell as left, right, bottom, top. Leaf cells average 0.5 linear luminance and flower
 * cells 0.76, so a leaf tint divided by that average comes out as the colour the owner picked.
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
} as const satisfies Record<string, Sprite>

export const LEAF_GAIN = 1 / 0.5
/** Below the cells' own average: a white petal at full albedo burns out in sunlight. */
export const FLOWER_GAIN = 0.86

/** Width over length of a sprite's opaque crop. */
export const spriteAspect = ([, , left, right, bottom, top]: Sprite) =>
  (right - left) / (top - bottom)

export function spriteUV([column, row, left, right, bottom, top]: Sprite, u: number, v: number) {
  return [
    (column + left + (right - left) * u) / 4,
    (3 - row + bottom + (top - bottom) * v) / 4,
  ] as const
}

/** An opaque texel for solid parts (stems, blades, the crown's dark interior): a thick leaf. */
export const SOLID_UV = spriteUV(SPRITES.carpetB, 0.5, 0.3)
