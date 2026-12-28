import type { Ring } from './polygon-boolean'

/**
 * The corners of an opening from the same one and the same way round, however they were drawn:
 * the first of all the ways to write them. Cheap enough for every step of a drag.
 */
export function canonicalOpeningRing(polygon: Ring): Ring {
  const ring = polygon.map(([x, z]): [number, number] => [
    Math.round(x * 10_000) / 10_000,
    Math.round(z * 10_000) / 10_000,
  ])
  if (
    ring.length > 1 &&
    ring[0]![0] === ring[ring.length - 1]![0] &&
    ring[0]![1] === ring[ring.length - 1]![1]
  )
    ring.pop()
  const count = ring.length
  if (count < 3) return ring
  // Written as JSON writes them, which is the order saved openings have.
  const words = ring.map(([x, z]) => `[${x},${z}]`)
  const least = words.reduce((a, b) => (b.localeCompare(a) < 0 ? b : a))
  const at = (from: number, step: number, k: number) => (from + step * k + count) % count
  const compare = (a: readonly [number, number], b: readonly [number, number]) => {
    for (let k = 0; k < count; k++) {
      const order = words[at(...a, k)]!.localeCompare(words[at(...b, k)]!)
      if (order) return order
    }
    return 0
  }
  let best: readonly [number, number] | null = null
  for (const [from, word] of words.entries())
    if (word === least)
      for (const step of [1, -1]) if (!best || compare([from, step], best) < 0) best = [from, step]
  return ring.map((_, k) => ring[at(...best!, k)]!)
}
