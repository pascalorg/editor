type PresentationFrame = {
  released: boolean
  unwind: () => void
}

const presentationStack: PresentationFrame[] = []

/** True while any `presentLevelsForCapture` override is active or awaiting LIFO unwinding. */
export function hasActiveCapturePresentation(): boolean {
  return presentationStack.length > 0
}

/**
 * Registers a capture presentation on a LIFO stack so out-of-order restores still unwind strictly
 * from newest to oldest, keeping `hasActiveCapturePresentation()` true until restoration completes.
 */
export function pushCapturePresentation(unwind: () => void): () => void {
  const frame: PresentationFrame = { released: false, unwind }
  presentationStack.push(frame)
  return () => {
    if (frame.released) return
    frame.released = true
    let firstError: unknown
    let hasError = false
    while (presentationStack.length > 0 && presentationStack.at(-1)!.released) {
      const top = presentationStack.at(-1)!
      try {
        top.unwind()
      } catch (error) {
        if (!hasError) {
          firstError = error
          hasError = true
        }
      } finally {
        presentationStack.pop()
      }
    }
    if (hasError) throw firstError
  }
}
