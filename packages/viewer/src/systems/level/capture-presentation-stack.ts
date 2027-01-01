type PresentationFrame = {
  released: boolean
  unwind: () => void
}

const presentationStack: PresentationFrame[] = []
let draining = false

/** True while any `presentLevelsForCapture` override is active or awaiting LIFO unwinding. */
export function hasActiveCapturePresentation(): boolean {
  return draining || presentationStack.length > 0
}

/**
 * Registers a capture presentation on a LIFO stack so out-of-order and reentrant restores unwind
 * strictly from newest to oldest, keeping `hasActiveCapturePresentation()` true until restoration
 * completes.
 */
export function pushCapturePresentation(unwind: () => void): () => void {
  const frame: PresentationFrame = { released: false, unwind }
  presentationStack.push(frame)
  return () => {
    if (frame.released) return
    frame.released = true
    if (draining) return
    draining = true
    let firstError: unknown
    let hasError = false
    try {
      while (presentationStack.length > 0 && presentationStack.at(-1)!.released) {
        const top = presentationStack.pop()!
        try {
          top.unwind()
        } catch (error) {
          if (!hasError) {
            firstError = error
            hasError = true
          }
        }
      }
    } finally {
      draining = false
    }
    if (hasError) throw firstError
  }
}
