import { useScene } from '@pascal-app/core'

/** How long a picture or a file waits for what is in hand to be put down. */
const IN_HAND_MS = 3_000

/**
 * Runs `capture` with the scene drawn as it is committed. It waits for what is in hand to be put
 * down; if that takes too long, the thing is drawn where it is stored and the hand keeps it, until
 * `capture` calls `taken`: once it has its frame, or its copy of the scene. What was asked of one
 * scene is refused once another is open. What takes long comes before, in `ready`: until then the
 * thing in hand is drawn where the hand is.
 */
export async function whileCommitted<T>(
  capture: (taken: () => void) => Promise<T>,
  ready?: () => Promise<unknown>,
): Promise<T> {
  const { transient } = useScene.document
  const { epoch } = useScene.document.revision()
  const sameScene = () => {
    if (useScene.document.revision().epoch !== epoch)
      throw new Error('The scene changed before capture. Try again.')
  }
  const proposed = () => Object.keys(transient.shown()).length > 0
  if (proposed())
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer)
        stop()
        resolve()
      }
      const timer = setTimeout(done, IN_HAND_MS)
      const stop = transient.subscribe(() => proposed() || done())
    })
  if (ready) await ready()
  sameScene()
  const release = transient.hold()
  try {
    return await capture(() => {
      release()
      sameScene()
    })
  } finally {
    release()
  }
}
