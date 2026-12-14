/**
 * Seeded noise for forms stored as parameters and a seed (a hedge, later a planting): the same
 * numbers in, the same numbers out. Only `+ − × ÷`, `Math.imul`, `Math.floor` and `Math.sqrt` are
 * used, which every engine computes to the same bits; no `Math.sin`, `pow` or `hypot`, whose last
 * bit is the engine's own.
 */

/** A repeatable number in [0, 1) for a seed and three lattice integers. */
export function hash3(seed: number, x: number, y: number, z: number): number {
  return finish(
    Math.imul(x | 0, 0x27d4eb2d) ^
      Math.imul(y | 0, 0x165667b1) ^
      Math.imul(z | 0, 0x9e3779b1) ^
      Math.imul(seed | 0, 0x85ebca6b),
  )
}

/** hash3's mix of its four products, to a number in [0, 1). */
function finish(mixed: number): number {
  let h = mixed
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d)
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39)
  h ^= h >>> 15
  return (h >>> 0) / 4294967296
}

/** A 32-bit seed for a generator, from a seed and three integers. */
export function hashSeed(seed: number, x: number, y: number, z: number): number {
  return Math.floor(hash3(seed, x, y, z) * 4294967296) >>> 0
}

const fade = (t: number) => t * t * (3 - 2 * t)
const mix = (a: number, b: number, t: number) => a + (b - a) * t

/** Value noise in [-1, 1], smooth, one feature a lattice unit. */
export function valueNoise3(seed: number, x: number, y: number, z: number): number {
  const xi = Math.floor(x)
  const yi = Math.floor(y)
  const zi = Math.floor(z)
  const u = fade(x - xi)
  const v = fade(y - yi)
  const w = fade(z - zi)
  // The lattice's eight corners. Each hash3 multiplies its own coordinate and the seed alone, so
  // those products are taken once and xored per corner: the same bits, a quarter of the work.
  const s = Math.imul(seed | 0, 0x85ebca6b)
  const x0 = Math.imul(xi | 0, 0x27d4eb2d)
  const x1 = Math.imul((xi + 1) | 0, 0x27d4eb2d)
  const y0 = Math.imul(yi | 0, 0x165667b1)
  const y1 = Math.imul((yi + 1) | 0, 0x165667b1)
  const z0 = Math.imul(zi | 0, 0x9e3779b1) ^ s
  const z1 = Math.imul((zi + 1) | 0, 0x9e3779b1) ^ s
  const x00 = mix(finish(x0 ^ y0 ^ z0), finish(x1 ^ y0 ^ z0), u)
  const x10 = mix(finish(x0 ^ y1 ^ z0), finish(x1 ^ y1 ^ z0), u)
  const x01 = mix(finish(x0 ^ y0 ^ z1), finish(x1 ^ y0 ^ z1), u)
  const x11 = mix(finish(x0 ^ y1 ^ z1), finish(x1 ^ y1 ^ z1), u)
  return mix(mix(x00, x10, v), mix(x01, x11, v), w) * 2 - 1
}

/** A sum of `octaves` value noises, each half the size and half the strength of the last, in [-1, 1]. */
export function fractalNoise3(
  seed: number,
  x: number,
  y: number,
  z: number,
  octaves: number,
): number {
  let amplitude = 0.5
  let frequency = 1
  let sum = 0
  let total = 0
  for (let octave = 0; octave < octaves; octave++) {
    sum += amplitude * valueNoise3(seed + octave * 17, x * frequency, y * frequency, z * frequency)
    total += amplitude
    amplitude *= 0.5
    frequency *= 2.03
  }
  return sum / total
}

/** A stream of repeatable numbers in [0, 1) from a 32-bit seed (mulberry32, as `seededRandom`). */
export function randomStream(seed: number): () => number {
  let state = seed >>> 0 || 0x9e3779b9
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
