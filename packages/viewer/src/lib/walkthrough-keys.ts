/** Takes a key press for itself, and says whether it did. */
type KeyTaker = (event: KeyboardEvent) => boolean

function createKeyTakers() {
  const takers = new Set<KeyTaker>()
  return {
    register(take: KeyTaker): () => void {
      takers.add(take)
      return () => {
        takers.delete(take)
      }
    },
    /** True when the press was taken, and is nobody else's. */
    take(event: KeyboardEvent): boolean {
      for (const take of takers) {
        if (!take(event)) continue
        event.preventDefault()
        event.stopPropagation()
        return true
      }
      return false
    },
  }
}

const walkthrough = createKeyTakers()
const viewer = createKeyTakers()

/** Keys of what is shown over a walk or a flight. The controllers offer theirs before they act. */
export const registerWalkthroughKeys = walkthrough.register

/** Called by a controller with each key press, first. True when the press is no longer its own. */
export const takeWalkthroughKey = walkthrough.take

/** Keys of what is shown around the scene, in or out of a walkthrough. The engine offers each press. */
export const registerViewerKeys = viewer.register

let offered: KeyboardEvent | undefined

/** Called by the engine with each key press of the page. Several viewers offer the same one. */
export function offerViewerKey(event: KeyboardEvent) {
  if (event === offered) return
  offered = event
  viewer.take(event)
}
