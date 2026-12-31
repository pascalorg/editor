import type {
  DragAction,
  DragSession,
  DragSessionOptions,
  Modifiers,
  SceneApi,
} from '@pascal-app/core'
import { createGestureScene } from './gesture-scene'
import { isUnplaced } from './placement-metadata'
import { type RunningGesture, runGesture } from './run-gesture'
import { sayChanged } from './say-changed'

const EMPTY_MODIFIERS: Modifiers = { shift: false, alt: false, ctrl: false, meta: false }
type Input = { point: readonly [number, number]; modifiers: Modifiers }

/** Adapter for kinds still exposing DragAction. */
export function createDragSession<Ctx, Draft>(
  action: DragAction<Ctx, Draft>,
  scene: SceneApi,
  options: DragSessionOptions = {},
): DragSession<Ctx, Draft> {
  let staged: ReturnType<typeof createGestureScene>
  let gesture: RunningGesture<Input> | undefined
  let ctx: Ctx
  let draft: Draft | null = null
  let silent = false
  let accepted = false
  return {
    start(input) {
      const id = input.node?.id
      const stored = !!id && !!scene.get(id)
      if (gesture?.active) return
      silent = false
      accepted = false
      staged = createGestureScene(scene)
      gesture = runGesture(
        {
          begin: () => {
            ctx = action.begin({ ...input, modifiers: input.modifiers ?? EMPTY_MODIFIERS })
          },
          preview: ({ point, modifiers }) => {
            let next = action.preview(ctx, point, modifiers)
            if (action.snap) next = action.snap(next, ctx, undefined)
            draft = next
            staged.clear()
            action.apply(next, ctx, staged.api)
            return staged.preview()
          },
          commit: (tx) => {
            const theirs = !!id && staged.isTheirs(id)
            if (theirs) sayChanged()
            accepted = !theirs && (action.commit?.(draft as Draft, ctx, staged.api) ?? true)
            if (accepted) staged.commit(tx)
            else action.cancel(ctx, staged.api)
          },
          cancel: () => {
            action.cancel(ctx, staged.api)
          },
        },
        {
          kind: 'drag-action',
          gesture: id,
          holds: id && !isUnplaced(id) ? id : undefined,
          stale: stored ? () => !scene.get(id) : undefined,
          onEnd: () => {
            staged.clear()
            draft = null
            if (accepted) options.onCommit?.()
            else if (!silent) options.onCancel?.()
          },
        },
      )
    },
    move: (point, modifiers) => gesture?.preview({ point, modifiers }),
    commit: () => {
      if (!gesture?.active) return false
      gesture.commit()
      return accepted
    },
    cancel: () => gesture?.cancel(),
    getDraft: () => draft,
    isActive: () => gesture?.active ?? false,
    dispose: () => {
      silent = true
      gesture?.cancel('unmount')
    },
  }
}
