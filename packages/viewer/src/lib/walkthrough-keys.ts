/** Takes a key press for itself, and says whether it did. */
type KeyTaker = (event: KeyboardEvent) => boolean

const takers = new Set<KeyTaker>()

/** Keys of what is shown over a walk or a flight. The controllers offer theirs before they act. */
export function registerWalkthroughKeys(take: KeyTaker): () => void {
  takers.add(take)
  return () => {
    takers.delete(take)
  }
}

/** Called by a controller with each key press, first. True when the press is no longer its own. */
export function takeWalkthroughKey(event: KeyboardEvent): boolean {
  for (const take of takers) {
    if (!take(event)) continue
    event.preventDefault()
    event.stopPropagation()
    return true
  }
  return false
}
