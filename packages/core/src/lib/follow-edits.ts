import {
  getSceneHistoryPauseDepth,
  isApplyingRemoteSceneChange,
  isRestoringSceneHistory,
  type SceneCommit,
  subscribeSceneCommits,
} from '../store/history-control'
import useScene from '../store/use-scene'

/** How often it looks whether a scene that could not be written can be again, ms. */
const WAIT = 50

export const sceneIsOpen = () =>
  !(
    useScene.getState().readOnly ||
    isRestoringSceneHistory() ||
    isApplyingRemoteSceneChange() ||
    getSceneHistoryPauseDepth(useScene) > 0
  )

/**
 * Automatic work that comes a moment after a person's edit and belongs to it. `run` gets the
 * edit's token; anything it awaits must compare that with `useScene.editToken()` before it writes,
 * with `amendHistory(write, true)`. A newer edit, an undo or a load ends it. Other people's
 * changes do not: it waits while they are brought in, and looks again when its edit had to be done
 * again on top of them. Its end stops it.
 */
export function followEdits(input: {
  delay: number
  follows(commit: SceneCommit): boolean
  run(token: object): void
}): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null
  let followed: object | undefined
  const schedule = (token: object, delay: number) => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      if (token !== useScene.editToken()) return
      if (sceneIsOpen()) input.run(token)
      else schedule(token, WAIT)
    }, delay)
  }
  const stopCommits = subscribeSceneCommits((commit) => {
    if (
      commit.origin !== 'local' ||
      commit.replay ||
      commit.patch.automatic ||
      !input.follows(commit)
    )
      return
    followed = useScene.editToken()
    schedule(followed, input.delay)
  })
  const stopRepeats = useScene.onEditRepeated((token) => {
    if (token === followed) schedule(token, input.delay)
  })
  return () => {
    stopCommits()
    stopRepeats()
    if (timer) clearTimeout(timer)
  }
}
