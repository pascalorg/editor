import {
  type AnyNodeId,
  createSceneApi,
  type FloorplanAffordanceSession,
  type FloorplanMoveTargetSession,
  type SceneApi,
  useScene,
} from '@pascal-app/core'
import { createGestureScene } from './gesture-scene'
import { isUnplaced } from './placement-metadata'
import { runGesture } from './run-gesture'

export type FloorplanGestureSession<S> = S &
  Pick<FloorplanAffordanceSession, 'commit' | 'cancel'> & {
    /** A dispatcher committed through its own legacy path: close without cancelling. */
    end(): void
  }

/** Stage legacy SceneApi edits; the runner owns their single authored commit. */
export function startFloorplanGesture<
  S extends FloorplanAffordanceSession | FloorplanMoveTargetSession,
>(start: (scene: SceneApi) => S, nodeId: string): FloorplanGestureSession<S> {
  const staged = createGestureScene(createSceneApi(useScene))
  const session = start(staged.api)
  // A fresh draft is replaced by what its placement commits.
  const stored = !isUnplaced(nodeId as AnyNodeId)
  const gesture = runGesture<Parameters<S['apply']>[0]>(
    {
      begin: () => {},
      preview: (input) => {
        session.apply(input)
        return staged.preview()
      },
      commit: (tx) => {
        session.commit?.()
        staged.commit(tx)
      },
      cancel: () => session.cancel?.(),
    },
    {
      kind: 'floorplan-session',
      gesture: nodeId,
      keepSelection: true,
      stale: stored ? () => !useScene.document.get(nodeId as AnyNodeId) : undefined,
      onEnd: staged.clear,
    },
  )
  let lastInput: Parameters<S['apply']>[0] | undefined
  const flipSide = (session as FloorplanMoveTargetSession).flipSide
  return {
    ...session,
    apply: (input: Parameters<S['apply']>[0]) => {
      lastInput = input
      gesture.preview(input)
    },
    // A flip re-runs the session's last apply on its staged scene: republish it.
    ...(flipSide
      ? {
          flipSide: () => {
            flipSide.call(session)
            if (lastInput !== undefined) gesture.preview(lastInput)
          },
        }
      : {}),
    get commit() {
      // Global-store legacy sessions still require the dispatcher snapshot path.
      // SceneApi sessions commit the captured edits even without an old commit hook.
      return session.commit || staged.hasChanges() ? () => gesture.commit() : undefined
    },
    cancel: () => gesture.cancel(),
    end: () => gesture.end(),
  } as unknown as FloorplanGestureSession<S>
}
