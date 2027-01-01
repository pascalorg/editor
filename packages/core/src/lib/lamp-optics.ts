/**
 * How a lamp's light leaves it, read from what the lamp is called. Artificial light is drawn with a
 * few measured distributions; a lamp whose words name one takes its beam and its colour temperature
 * in place of what its author gave. The renderer and the lighting facts both read this rule.
 */

/** A lobe of intensity round the fixture's axis: degrees from it, 1 up to `inner`, 0 past `outer`. */
export type LampLobe = readonly [center: number, inner: number, outer: number, intensity: number]

export const LAMP_OPTICS = {
  recessed_downlight: {
    kelvin: 3000,
    beam: 'a narrow cone, 76° across',
    words: ['downlight', 'recessed light', 'fountain', 'pool', 'underwater'],
    lobes: [
      [0, 12, 38, 1],
      [29, 0, 7, 0.14],
    ],
  },
  wall_washer_sconce: {
    kelvin: 2700,
    beam: 'two narrow cones, 66° down and 58° up',
    words: ['sconce', 'wall washer', 'cove', 'strip', 'uplight', 'reception desk'],
    lobes: [
      [0, 9, 33, 1],
      [180, 7, 29, 0.86],
    ],
  },
  crystal_chandelier: {
    kelvin: 2700,
    beam: 'a narrow core, 42° across, with a faint wide spill',
    words: [
      'chandelier',
      'pendant',
      'suspension',
      'lantern',
      'table lamp',
      'floor lamp',
      'bedside',
    ],
    lobes: [
      [0, 3, 21, 1],
      [23, 0, 8, 0.38],
      [37, 0, 10, 0.26],
      [80, 0, 46, 0.17],
    ],
  },
} as const satisfies Record<
  string,
  {
    kelvin: number
    /** For a reader: what the lobes amount to, and the words that choose them. */
    beam: string
    words: readonly string[]
    lobes: readonly LampLobe[]
  }
>

export type LampOptic = keyof typeof LAMP_OPTICS

export type LampWords = {
  name?: string
  asset?: { name?: string; tags?: readonly string[]; recessed?: boolean }
  /** What the lamp's drawn object is called, where a renderer knows it. */
  drawnName?: string
  /** The light was authored as a spot. */
  spot?: boolean
}

/** The distribution a lamp is drawn with, or none: it then keeps its authored beam and colour. */
export function lampOpticOf({ name, asset, drawnName, spot }: LampWords): LampOptic | undefined {
  const words =
    `${name ?? ''} ${asset?.name ?? ''} ${asset?.tags?.join(' ') ?? ''} ${drawnName ?? ''}`.replace(
      /[_-]/g,
      ' ',
    )
  // Explicit fixture names go before location words such as “reading pool”.
  if (/sconce|wall ?washer|illuminated bottle wall/i.test(words)) return 'wall_washer_sconce'
  if (asset?.recessed || /down ?light|recessed ?(light|spot)/i.test(words))
    return 'recessed_downlight'
  if (
    /chandelier|pendant|suspension|mushroom|bedside|lantern|(?:table|desk|reading|floor|arc|standing) ?lamp/i.test(
      words,
    )
  )
    return 'crystal_chandelier'
  if (/\b(?:cove|strip|up ?light|reception desk)\b/i.test(words)) return 'wall_washer_sconce'
  if (/fountain|\bpool\b|under ?water/i.test(words) || (spot && /canopy/i.test(words)))
    return 'recessed_downlight'
}

/** What an optic sends at `degrees` from the fixture's axis, 0 to 1. */
export function lampIntensityAt(optic: LampOptic, degrees: number): number {
  let value = 0
  for (const [center, inner, outer, intensity] of LAMP_OPTICS[optic].lobes) {
    const t = Math.min(1, Math.max(0, (Math.abs(degrees - center) - inner) / (outer - inner)))
    value += intensity * (1 - t * t * (3 - 2 * t))
  }
  return Math.min(1, value)
}

/**
 * Unit-luminance linear sRGB for a blackbody, clamped to 1800–9000 K. Least-squares fit in
 * reciprocal temperature to Planck spectra integrated with CIE 1931 2° functions (360–830 nm,
 * 1 nm). HDR channels may exceed 1.
 */
export function kelvinToLinear(kelvin: number): [number, number, number] {
  const clamped = Math.min(9000, Math.max(1800, Number.isFinite(kelvin) ? kelvin : 6500))
  const x = 3600 / clamped - 1.2
  const red =
    1.771047 + x * (1.221625 + x * (0.079626 + x * (-0.071127 + x * (0.038567 - 0.022752 * x))))
  const blue = Math.max(
    0,
    0.272242 +
      x *
        (-0.671498 +
          x * (0.559582 + x * (-0.307532 + x * (0.132982 + x * (0.040086 - 0.088291 * x))))),
  )
  // Preserve photometric intensity even at the warm end outside the sRGB gamut.
  return [red, (1 - 0.2126 * red - 0.0722 * blue) / 0.7152, blue]
}
