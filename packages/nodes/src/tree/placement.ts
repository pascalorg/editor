import { hashSeed } from '@pascal-app/core'

/** The seed of the tree a placement draft plants: stable for one id, different for the next. */
export function treeSeedOf(id: string): number {
  let seed = 0
  for (let i = 0; i < id.length; i++) seed = hashSeed(seed, id.charCodeAt(i), i, 5)
  return seed >>> 1
}
