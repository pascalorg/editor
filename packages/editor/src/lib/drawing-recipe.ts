import {
  type AnyNode,
  type AnyNodeId,
  generateId,
  nodeRegistry,
  type PascalI18n,
  type PlacementEditPlan,
  placementEditChanges,
  placementEditPreview,
  useScene,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import useEditor from '../store/use-editor'
import useFenceCurveDraft from '../store/use-fence-curve-draft'
import usePlacementPreview from '../store/use-placement-preview'
import type { BrushConsumer, BrushPress } from './brush-gesture'
import type { DrawingPoint } from './drawing-family'
import type { RunConnection, RunSurfaceTarget } from './run/distribution-public'
import type { RunSection } from './run/run-pick'
import { triggerSFX } from './sfx-bus'

type Point = [number, number]

/** What one input makes of the scene. An edit of stored nodes alone places none of its own. */
export type DrawingEdit = Omit<PlacementEditPlan, 'node'> & { node?: AnyNode }

export type DrawingRecipeInput<S> = {
  /**
   * `press`, `sample` and `release` are the pointer's, `finish` is Enter, and `replan` asks for the
   * same stroke again after someone's edit or another preset.
   */
  action: 'press' | 'sample' | 'release' | 'finish' | 'replan'
  /** The camera moved under the held brush since the last sample: this one does not join it. */
  interrupted: boolean
  /** In the frame of the parent the kind is drawn in; the last one heard, where none comes along. */
  point: Point
  parentId: string | null
  nodes: Readonly<Record<string, AnyNode>>
  /** The kind's own tool options, as they were at the press. */
  options: Readonly<Record<string, string>>
  /** What was held at the press; empty after it. */
  modifiers: Pick<BrushPress, 'shiftKey' | 'ctrlKey' | 'metaKey'>
  /** What the last accepted reply handed on; null at the press. */
  state: S | null
  /** The id of a new node of this kind, the same one through the whole stroke. */
  id: (kind: string) => string
}

export function clearDrawingContinuation(kind: string) {
  const { continuation, ...settings } = useEditor.getState().toolDefaults[kind] ?? {}
  if (continuation) useEditor.getState().setToolDefaults(kind, settings)
}

type Message = (i18n: PascalI18n) => string
type StrokeNext<S> = { state: S; points?: readonly Point[] }

export type Anchor = {
  point: DrawingPoint
  connection?: RunConnection
  surface?: RunSurfaceTarget | null
}
export type LegSample = Anchor & {
  raw: DrawingPoint
  /** No pointer view for a riser aimed solely by its target elevation. */
  view?: '2d' | '3d'
  host?: { id: AnyNodeId; local: DrawingPoint; normal?: DrawingPoint }
}

export type LegInput<S> = Pick<DrawingRecipeInput<S>, 'parentId' | 'nodes' | 'state'> & {
  action: 'arm' | 'hover' | 'click' | 'finish' | 'replan'
  start: Anchor | null
  points: readonly DrawingPoint[]
  sample: LegSample | null
  length?: number | null
  options: Readonly<Record<string, unknown>>
  modifiers: DrawingRecipeInput<S>['modifiers'] & { altKey: boolean }
  /** Stable for this proposal, even when a change adds or removes another part. */
  id: (kind: string, role: string) => string
}
export type LegNext<S> = { state: S; start: Anchor; points: readonly DrawingPoint[] }
export type LegRecipe<S> = {
  takesLength: boolean
  section?: RunSection
  plan: (input: LegInput<S>) => DrawingRecipeReply<S, LegNext<S>> & {
    /** Settings inherited once, when this start or leg is accepted. */
    defaults?: Record<string, unknown>
    /** Only the current proposal can paint. It can be accepted even before its first frame. */
    preview?: () => DrawingEdit
  }
}

export type DrawingRecipeReply<S, Next = StrokeNext<S>> =
  /** Nothing changes. A full stroke keeps what it has. */
  | { accepted: false; refusal?: Message; full?: boolean }
  | {
      accepted: true
      /** Shown while drawing, and written by a release or a finish; without one those drop it. */
      edit?: DrawingEdit
      /** What the next input goes on from, with the points drawn so far where others may see them. */
      next: Next | null
      /** Said beside the cursor until the next accepted input. */
      notice?: Message
      /** Written, it ends the tool. */
      leave?: boolean
    }

/** A pure answer to each input. The drawing family owns the gesture. */
export type DrawingRecipe<S = unknown> = (input: DrawingRecipeInput<S>) => DrawingRecipeReply<S>

/** Drawn by one held stroke, while the kind's `toolReady` says no to an outline. */
export type DrawingStrokeExtension = {
  recipe: DrawingRecipe<any>
  /** The recipe paints what is stored under this brush; without one it draws a new node. */
  brush?: { radius: () => number; color: () => string }
}
export const DRAWING_STROKE_EXTENSION_KEY = 'pascal:editor/drawing-stroke'

export const strokeExtension = (kind: string) =>
  nodeRegistry.get(kind)?.extensions?.[DRAWING_STROKE_EXTENSION_KEY] as
    | DrawingStrokeExtension
    | undefined

type Accepted = Extract<DrawingRecipeReply<unknown>, { accepted: true }>
type Stroke = {
  point: Point
  reply: Accepted
  state: unknown
  /** The scene and the preset the reply was planned from. */
  nodes: Readonly<Record<string, AnyNode>>
  preset: unknown
  options: Record<string, string>
  interrupted: boolean
  ids: Map<string, string>
  written: boolean
}

/** One stroke of a recipe on the shared brush gesture. */
export function recipeStroke({
  kind,
  recipe,
  parentId,
  paints = false,
  options = () => ({}),
  say = () => {},
}: {
  kind: string
  recipe: DrawingRecipe<any>
  parentId: string | null
  /** It paints what is stored under a brush of its own; else it draws a new node, shown as drawn. */
  paints?: boolean
  options?: () => Record<string, string>
  say?: (message: Message | null) => void
}): BrushConsumer<Stroke, Point> {
  const preset = () => useEditor.getState().toolDefaults[kind]
  const ask = (
    stroke: Stroke,
    action: DrawingRecipeInput<unknown>['action'],
    point = stroke.point,
    { shiftKey, ctrlKey, metaKey }: DrawingRecipeInput<unknown>['modifiers'] = {},
  ) => {
    const { nodes } = useScene.getState()
    const reply = recipe({
      action,
      interrupted: stroke.interrupted,
      point,
      parentId,
      nodes,
      state: stroke.state,
      options: stroke.options,
      modifiers: { shiftKey, ctrlKey, metaKey },
      id: (of) => {
        if (!stroke.ids.has(of)) stroke.ids.set(of, generateId(of))
        return stroke.ids.get(of)!
      },
    })
    if (reply.accepted) {
      const state = reply.next?.state ?? stroke.state
      Object.assign(stroke, { point, reply, nodes, preset: preset(), state })
      if (action === 'sample') stroke.interrupted = false
    } else if (reply.refusal) say(reply.refusal)
    return reply
  }
  return {
    kind: `draw-${kind}`,
    scope: paints ? 'painting' : undefined,
    modified: true,
    start(point, press) {
      const stroke = { point, ids: new Map(), state: null, options: options() } as unknown as Stroke
      stroke.interrupted = stroke.written = false
      const reply = ask(stroke, 'press', point, press)
      if (!reply.accepted) return null
      say(reply.notice ?? null)
      return stroke
    },
    sample(stroke, point) {
      const [x, z] = stroke.point
      if (x === point[0] && z === point[1] && !stroke.interrupted) return 'skip'
      const reply = ask(stroke, 'sample', point)
      if (!reply.accepted) return reply.full ? 'full' : 'skip'
      say(reply.notice ?? null)
      return 'apply'
    },
    preview(stroke) {
      const { edit, next } = stroke.reply
      if (!paints) {
        useFenceCurveDraft.getState().setDraft(next?.points ?? [], stroke.point)
        usePlacementPreview.getState().set(edit?.node ?? null)
      }
      return { overrides: edit ? placementEditPreview(edit).overrides : {} }
    },
    cameraMoved(stroke) {
      stroke.interrupted = true
    },
    stale(stroke, show) {
      const { nodes } = useScene.getState()
      if (parentId && !nodes[parentId as AnyNodeId]) return true
      if (stroke.nodes === nodes && stroke.preset === preset()) return false
      if (!ask(stroke, 'replan').accepted) return true
      // At once, so that a release never writes what was not shown.
      show()
      return false
    },
    settle(stroke, how, point) {
      const reply = ask(stroke, how, point ?? undefined)
      if (reply.accepted) return reply.edit ? 'commit' : 'drop'
      return how === 'release' ? 'drop' : 'ignore'
    },
    commit(stroke, tx) {
      tx.applyNodeChanges(placementEditChanges(stroke.reply.edit!))
      stroke.written = true
    },
    committed({ reply: { edit, leave }, written }) {
      if (!written) return
      if (edit?.node) {
        triggerSFX('sfx:structure-build')
        triggerSFX('sfx:item-place')
        useViewer.getState().setSelection({ selectedIds: [edit.node.id] })
      }
      if (!leave) return
      useEditor.getState().setTool(null)
      useEditor.getState().setMode('select')
    },
    end() {
      if (paints) return
      useFenceCurveDraft.getState().reset()
      usePlacementPreview.getState().clear()
    },
  }
}
