import {
  type AnyNodeId,
  defaultI18n,
  generateId,
  type MeasurementAnchor,
  nodeRegistry,
  placementEditChanges,
  useScene,
} from '@pascal-app/core'
import type { ComponentType } from 'react'
import useFloorplanMode from '../store/use-floorplan-mode'
import type { MeasurementSurfacePoint } from '../store/use-measurement-draft'
import { commitOrSay } from './commit-or-say'
import type { DrawingRecipeReply } from './drawing-recipe'
import type { FloorplanToolContext } from './floorplan/floorplan-extension'
import { same } from './gesture-changes'
import { runGesture } from './run-gesture'
import { triggerSFX } from './sfx-bus'

export const DRAWING_PICK_EXTENSION_KEY = 'pascal:editor/drawing-pick'
type Draft<S> = { anchors: MeasurementAnchor[]; state: S; need: 'plan' }
type Action = 'replan' | 'click' | 'back' | 'escape' | 'finish'
type Hit = MeasurementSurfacePoint | null
export type PickFrame<S> = { draft: Draft<S> | null; hover: Hit }
export type PickRecipe<S> = (
  input: PickFrame<S> & {
    action: Action
    parentId: AnyNodeId
    nodes: ReturnType<typeof useScene.getState>['nodes']
    options: Readonly<Record<string, unknown>>
    id: () => string
  },
) => DrawingRecipeReply<S, Draft<S>> & { sounds?: ('sfx:grid-snap' | 'sfx:structure-build')[] }
export type DrawingPickExtension<S> = {
  recipe: PickRecipe<S>
  Preview: ComponentType<PickFrame<S> & FloorplanToolContext>
}
export const pickExtension = (kind: string) =>
  nodeRegistry.get(kind)?.extensions?.[DRAWING_PICK_EXTENSION_KEY] as
    | DrawingPickExtension<any>
    | undefined

type Pointer = {
  source: object
  x: number
  y: number
  pick: (need: Draft<unknown>['need'], refresh: boolean) => Hit
}

/** The recipe alone interprets state. Only its accepted anchors and the live hit govern freshness. */
export function createPickSequence<S>(
  kind: string,
  parentId: AnyNodeId,
  recipe: PickRecipe<S>,
  options: Readonly<Record<string, unknown>>,
  show: (frame: PickFrame<S>) => void,
  { selectNode, finishTool }: Pick<FloorplanToolContext, 'selectNode' | 'finishTool'>,
) {
  let frame: PickFrame<S> = { draft: null, hover: null }
  let painted = frame
  let pointer: Pointer | undefined
  let pending = false
  let writing = false
  let closed = false
  let canFinishDoubleClick = false
  let id: string | undefined
  const ask = (action: Action) =>
    recipe({
      ...frame,
      action,
      parentId,
      options,
      nodes: useScene.getState().nodes,
      id: () => (id ??= generateId(kind)),
    })
  function replan() {
    pending = false
    const reply = ask('replan')
    if (reply.accepted) frame = { ...frame, draft: reply.next }
  }
  replan()
  function sample(at?: Pointer, refresh = false) {
    pointer = at
    frame = {
      draft: frame.draft,
      hover: at && frame.draft ? at.pick(frame.draft.need, refresh) : null,
    }
    show(frame)
  }
  const stop = useScene.document.subscribe(() => {
    if (pending || closed) return
    pending = true
    queueMicrotask(() => {
      if (!pending || closed) return
      if (!useScene.document.get(parentId)) return leave()
      replan()
      sample(pointer, true)
    })
  })
  function leave() {
    closed = true
    stop()
    finishTool()
  }
  function act(action: Exclude<Action, 'replan'>, at?: Pointer) {
    if (closed || writing || !useScene.document.get(parentId)) return false
    const still = at && at.source === pointer?.source && at.x === pointer.x && at.y === pointer.y
    if (pending) {
      replan()
      sample(at ?? pointer, !at)
    } else if (at) sample(at)
    canFinishDoubleClick = false
    if (action === 'click' || action === 'finish') {
      if (
        !same(painted.draft?.anchors, frame.draft?.anchors) ||
        (still && !same(painted.hover, frame.hover))
      )
        return true
      if (at && !frame.hover) return true
    }
    const reply = ask(action)
    const message = reply.accepted ? reply.notice : reply.refusal
    if (message) useFloorplanMode.getState().showNotice(message(defaultI18n))
    // Clicking the last point again may add nothing, but its double click still finishes.
    canFinishDoubleClick = action === 'click' && !(reply.accepted && reply.edit)
    if (!reply.accepted) return false
    const { edit, next, sounds } = reply
    if (edit) {
      if (useScene.getState().readOnly) return true
      writing = true
      try {
        const ok = commitOrSay(() =>
          runGesture(
            {
              begin() {},
              preview: () => ({}),
              cancel() {},
              commit: (tx) => tx.applyNodeChanges(placementEditChanges(edit)),
            },
            { kind: 'family-pick' },
          ).commit(),
        )
        if (!ok) return true
      } finally {
        writing = false
      }
      if (edit.selection?.[0]) selectNode(edit.selection[0] as AnyNodeId)
    }
    if (!next?.anchors.length || edit) id = undefined
    frame = { ...frame, draft: next }
    for (const sound of sounds ?? []) triggerSFX(sound)
    if (reply.leave) leave()
    else show(frame)
    return true
  }
  return {
    get frame() {
      return frame
    },
    painted(value: PickFrame<S>) {
      painted = value
    },
    hover(at: Pointer) {
      if (closed || writing || !useScene.document.get(parentId)) return
      if (pending) replan()
      sample(at)
    },
    clear(source: object) {
      if (source !== pointer?.source) return false
      sample()
      return true
    },
    act,
    doubleClick() {
      if (!canFinishDoubleClick) return
      canFinishDoubleClick = false
      act('finish')
    },
    dispose() {
      closed = true
      stop()
    },
  }
}
