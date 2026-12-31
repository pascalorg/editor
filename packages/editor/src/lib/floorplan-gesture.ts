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
import { sayChanged } from './say-changed'

export type FloorplanGestureSession<S> = S &
  Pick<FloorplanAffordanceSession, 'commit' | 'cancel'> & {
    /** It was called off, or let go over what someone else changed: nothing is written. */
    readonly refused: boolean
    /** A dispatcher committed through its own legacy path: close without cancelling. */
    end(): void
  }

/** Stage legacy SceneApi edits; the runner owns their single authored commit. */
export function startFloorplanGesture<
  S extends FloorplanAffordanceSession | FloorplanMoveTargetSession,
>(
  start: (scene: SceneApi) => S,
  nodeId: string,
  /** Someone else hung what is in hand elsewhere: it is let go of. */
  onRehung?: () => void,
): FloorplanGestureSession<S> {
  const staged = createGestureScene(createSceneApi(useScene))
  const session = start(staged.api)
  // A fresh draft is replaced by what its placement commits.
  const stored = !isUnplaced(nodeId as AnyNodeId)
  let refused = false
  const gesture = runGesture<Parameters<S['apply']>[0]>(
    {
      begin: () => {},
      preview: (input) => {
        session.apply(input)
        return staged.preview()
      },
      commit: (tx) => {
        const isTheirs = () => staged.isTheirs(nodeId as AnyNodeId)
        if (!isTheirs()) session.commit?.()
        // Some sessions stage what they write only by then.
        refused = isTheirs()
        if (!refused) return staged.commit(tx)
        session.cancel?.()
        sayChanged()
      },
      cancel: () => session.cancel?.(),
    },
    {
      kind: 'floorplan-session',
      gesture: nodeId,
      keepSelection: true,
      holds: stored ? (nodeId as AnyNodeId) : undefined,
      onEnd: (cancelled) => {
        refused ||= !!cancelled
        staged.clear()
        if (cancelled === 'stale' && useScene.document.get(nodeId as AnyNodeId)) onRehung?.()
      },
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
    get refused() {
      return refused
    },
    get commit() {
      // Global-store legacy sessions still require the dispatcher snapshot path.
      // SceneApi sessions commit the captured edits even without an old commit hook.
      return session.commit || staged.hasChanges() ? () => gesture.commit() : undefined
    },
    cancel: () => gesture.cancel(),
    end: () => gesture.end(),
  } as unknown as FloorplanGestureSession<S>
}
