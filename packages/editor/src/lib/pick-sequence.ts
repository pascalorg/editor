import {
  type AnyNode,
  type AnyNodeId,
  generateId,
  type MeasurementAnchor,
  type MeasurementPoint,
  measurementAnchorFallback,
  nodeRegistry,
  type PascalI18n,
  placementEditChanges,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import type { ComponentType } from 'react'
import useFloorplanMode from '../store/use-floorplan-mode'
import { useMeasurementDraft } from '../store/use-measurement-draft'
import { commitOrSay } from './commit-or-say'
import type { DrawingRecipeReply } from './drawing-recipe'
import type { FloorplanToolContext } from './floorplan/floorplan-extension'
import { same } from './gesture-changes'
import type { HeldPress } from './held-press'
import {
  type MeasurementAxisGuide,
  type MeasurementDraft,
  type MeasurementSurfacePoint,
  measurementAnchors,
  measurementVertexSnapAnchors,
  projectPointToPlane,
} from './measurement-draft'
import { afterPickPaint, type Inspection } from './quick-measurement'
import { runGesture } from './run-gesture'
import { triggerSFX } from './sfx-bus'
import type { MeasurementSurfacePreference, MeasurementSurfaceQuerySession } from './surface-pick'

export const DRAWING_PICK_EXTENSION_KEY = 'pascal:editor/drawing-pick'
type View = '2d' | '3d'
type Surface = {
  need: 'surface'
  grips?: 'vertex' | 'ring'
  preference?: MeasurementSurfacePreference | null
}
type Pull = { need: 'pull'; point: MeasurementPoint; normal: MeasurementPoint }
type Draft<S> = { anchors: MeasurementAnchor[] } & (
  | { state: S; need: 'plan' | 'inspect' }
  | ({ state: MeasurementDraft } & (Surface | Pull))
)
type Action =
  | 'replan'
  | 'click'
  | 'back'
  | 'escape'
  | 'finish'
  | 'history'
  | 'cancel'
  | 'release'
  | { height: number }
  | { index: number; insert: boolean }
  | 'move'
type Hit = MeasurementSurfacePoint | null
export type PickFrame<S> = {
  draft: Draft<S> | null
  hover: Hit
  guide: MeasurementAxisGuide | null
  view: View
}
export type PickRecipe<S> = (
  input: PickFrame<S> & {
    action: Action
    parentId: AnyNodeId
    nodes: ReturnType<typeof useScene.getState>['nodes']
    options: Readonly<Record<string, unknown>>
    id: () => string
  },
) => DrawingRecipeReply<S, Draft<S>> & { sounds?: ('sfx:grid-snap' | 'sfx:structure-build')[] }
export type PickControls = {
  height: (height: number, finish?: boolean) => void
  inspect?: Inspection
}
export type DrawingPickExtension<S> = {
  normalize: (options: Record<string, unknown>) => Record<string, unknown>
  recipe: PickRecipe<S>
  Preview: ComponentType<PickFrame<S> & FloorplanToolContext & PickControls>
  CanvasPreview?: ComponentType<
    PickFrame<S> & PickControls & { query: MeasurementSurfaceQuerySession }
  >
}
export const pickExtension = (kind: string) =>
  nodeRegistry.get(kind)?.extensions?.[DRAWING_PICK_EXTENSION_KEY] as
    | DrawingPickExtension<any>
    | undefined

export type PickPointer = {
  source: object
  view: View
  x: number
  y: number
  pick: (
    draft: Draft<unknown>,
    refresh: boolean,
    anchors: MeasurementPoint[],
    locked: MeasurementAxisGuide | null,
  ) => { hit?: Hit; guide?: MeasurementAxisGuide | null; height?: number | null } | null
}
function materialHit({ draft, hover: hit }: PickFrame<unknown>) {
  if (draft?.need === 'pull') return draft.state.extrusionHeight
  return hit && [hit.point, hit.normal, hit.targetNodeId, hit.anchor]
}

function materialDraft(draft: Draft<unknown> | null) {
  if (draft?.need === 'pull') return [draft.anchors, draft.point, draft.normal]
  if (draft?.need === 'surface') return [draft.anchors, draft.preference]
  return draft?.anchors
}

export function createPickSequence<S>(
  kind: string,
  parentId: AnyNodeId,
  recipe: PickRecipe<S>,
  options: Readonly<Record<string, unknown>>,
  show: (frame: PickFrame<S>) => void,
  { selectNode, finishTool }: Pick<FloorplanToolContext, 'selectNode' | 'finishTool'>,
  i18n: PascalI18n,
) {
  let frame: PickFrame<S> = { draft: null, hover: null, guide: null, view: '2d' }
  let painted = frame
  let pointer: PickPointer | undefined
  let pending = false
  let sceneChanged = false
  let writing = false
  let closed = false
  let canFinishDoubleClick = false
  let id: string | undefined
  let held: HeldPress | undefined
  const gripTargets = new Map<AnyNodeId, AnyNode | undefined>()
  const ask = (action: Action) =>
    recipe({
      ...frame,
      action,
      parentId,
      options,
      nodes: useScene.getState().nodes,
      id: () => (id ??= generateId(kind)),
    })
  const surface = () =>
    frame.draft?.need === 'surface' || frame.draft?.need === 'pull' ? frame.draft : null
  function gripState() {
    const local = surface()!.state
    const shared = useMeasurementDraft.getState()
    return shared.levelId === parentId && shared.kind === local.kind ? shared : local
  }
  function publish() {
    const draft = surface()
    if (draft) {
      const state = {
        ...draft.state,
        hover: frame.hover,
        hoverOwner: frame.hover ? frame.view : null,
        axisGuide: frame.guide,
      }
      frame = { ...frame, draft: { ...draft, state } }
      published = state
      useMeasurementDraft.setState(state)
    }
    show(frame)
  }
  function replan() {
    pending = false
    const reply = ask('replan')
    if (reply.accepted) frame = { ...frame, draft: reply.next }
  }
  replan()
  let published = surface()?.state
  if (published) useMeasurementDraft.setState(published)
  function sample(at?: PickPointer, refresh = false) {
    if (refresh) sceneChanged = true
    const { draft } = frame
    const locked = at?.source === pointer?.source && !refresh ? frame.guide : null
    pointer = at
    const drag = surface()?.state.vertexDrag
    const anchors =
      drag && draft?.need === 'surface'
        ? measurementVertexSnapAnchors(draft.state.points, drag.index, draft.grips === 'ring')
        : (draft?.anchors.slice(-1).map(measurementAnchorFallback) ?? [])
    const result = at && draft ? at.pick(draft, refresh, anchors, locked) : null
    let hover = result?.hit ?? null
    if (hover && !drag && draft?.need === 'surface' && draft.preference?.kind === 'plane')
      hover = { ...hover, point: projectPointToPlane(hover.point, draft.preference) }
    frame = {
      draft,
      view: at?.view ?? frame.view,
      hover,
      guide: result?.guide ?? null,
    }
    if (result?.height != null || (drag && result?.hit)) {
      const reply = ask(result?.height != null ? { height: result.height } : 'move')
      if (reply.accepted) {
        frame = { ...frame, draft: reply.next }
        if (drag && reply.next?.need === 'surface') frame.hover = reply.next.state.hover
      }
    }
    publish()
  }
  function refresh() {
    if (pending || closed) return
    pending = true
    sceneChanged = true
    const at = pointer
    if (at) afterPickPaint(() => !closed && pointer === at && sample(at, true))
    queueMicrotask(() => {
      if (!pending || closed) return
      if (!useScene.document.get(parentId)) return leave()
      if (frame.draft?.need === 'inspect') {
        pending = false
        return show(frame)
      }
      replan()
      sample(pointer, true)
    })
  }
  const stop = useScene.document.subscribe(() => {
    // Restore a held point before resolving it against a replacement or deleted host.
    for (const [id, before] of gripTargets) {
      const now = useScene.getState().nodes[id]
      if (now !== before && (!now || !before || !same({ ...before, name: now.name }, now))) {
        held?.cancel()
        break
      }
    }
    refresh()
  })
  const unmount = sceneRegistry.onMountChange(() => {
    if (pointer?.view === '3d' || frame.draft?.need === 'inspect') refresh()
  })
  function dispose() {
    if (closed) return
    closed = true
    stop()
    unmount()
    held?.cancel('unmount')
    const draft = useMeasurementDraft.getState()
    if (draft.points === published?.points) draft.reset()
  }
  function leave() {
    dispose()
    finishTool()
  }
  function act(action: Exclude<Action, 'replan'>, at?: PickPointer) {
    if (closed || writing || !useScene.document.get(parentId)) return false
    const still = at && at.source === pointer?.source && at.x === pointer.x && at.y === pointer.y
    if (pending) {
      replan()
      sample(at ?? pointer, !at)
    } else if (at) sample(at)
    canFinishDoubleClick = false
    const changed = !same(materialDraft(painted.draft), materialDraft(frame.draft))
    if (action === 'release' && changed) action = 'cancel'
    if (action === 'click' || action === 'finish' || (action === 'escape' && surface())) {
      if (sceneChanged && (changed || (still && !same(materialHit(painted), materialHit(frame)))))
        return true
      if (at && !frame.hover && frame.draft?.need !== 'pull') return true
    }
    const reply = ask(action)
    const message = reply.accepted ? reply.notice : reply.refusal
    if (message) useFloorplanMode.getState().showNotice(message(i18n))
    canFinishDoubleClick =
      action === 'click' && !(reply.accepted && (reply.edit || reply.next?.need === 'pull'))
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
    if (next?.need !== 'plan') {
      pointer = undefined
      frame = { ...frame, hover: null, guide: null }
    }
    frame = { ...frame, draft: next }
    for (const sound of sounds ?? []) triggerSFX(sound)
    if (reply.leave) leave()
    else publish()
    return true
  }
  return {
    get closed() {
      return closed
    },
    get frame() {
      return frame
    },
    get held() {
      return held?.active ? held : undefined
    },
    hold(press: HeldPress) {
      held = press
      const nodes = useScene.getState().nodes
      for (const anchor of frame.draft?.anchors ?? []) {
        if (Array.isArray(anchor)) continue
        const id = anchor.reference.nodeId as AnyNodeId
        gripTargets.set(id, nodes[id])
      }
    },
    unhold() {
      held = undefined
      gripTargets.clear()
    },
    gripState,
    grip(view: View, index: number, insert: boolean) {
      if (frame.draft?.need !== 'surface') return false
      const state = gripState()
      frame = {
        ...frame,
        view,
        draft: { ...frame.draft, state, anchors: measurementAnchors(state) },
      }
      return act({ index, insert })
    },
    painted(value: PickFrame<S>) {
      if (!pending && value.draft === frame.draft && value.hover === frame.hover)
        sceneChanged = false
      painted = value
    },
    hover(at: PickPointer) {
      if (closed || writing || !useScene.document.get(parentId)) return
      if (pending) replan()
      sample(at)
    },
    clear(source: object) {
      if (closed || source !== pointer?.source) return false
      sample()
      return true
    },
    act,
    doubleClick() {
      if (!canFinishDoubleClick) return
      canFinishDoubleClick = false
      act('finish')
    },
    dispose,
  }
}
