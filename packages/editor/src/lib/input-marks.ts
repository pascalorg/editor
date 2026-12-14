// Edits noted in two places at once: the `?perf` action ledger (one receipt
// per edit, lab sessions only) and the viewer's field telemetry (the delay
// from an input to the frame that shows its change, and which frames show a
// preview moving). Completed edits also release the viewer's batch quiet window.
//
// Telemetry is told of each input explicitly: begun at the handler's entry,
// committed once its change is applied, discarded when it turns out to be none.

import { useScene } from '@pascal-app/core'
import {
  beginPerfAction,
  beginViewportInput,
  commitPerfAction,
  commitViewportInput,
  discardPerfAction,
  discardViewportInput,
  getActivePerfActionId,
  hasActivePerfAction,
  isViewportTelemetryActive,
  markPerfAction,
  noteViewportInput,
  notifyUserEditCommitted,
  notifyViewportActivity,
  PERF_OVERLAY_ENABLED,
  useViewer,
  type ViewportBuildBaseline,
  viewportBuildBaseline,
} from '@pascal-app/viewer'

/** What the editor calls its inputs in the viewer's telemetry, which only counts the words. */
export type EditorInputKind =
  | 'select'
  | 'move'
  | 'undo'
  | 'redo'
  | 'paint'
  | 'level-switch'
  | 'place'
  | 'delete'
  | 'other'

// A selection or a level switch builds no geometry: it is on screen at the next frame.
const ON_SCREEN_NEXT_FRAME = { awaitBuilds: false } as const

/**
 * An input begins, before its edit: returns the token to hand to
 * `commitViewportInput` once the edit is applied, or to `discardViewportInput`.
 * Pass the event's `timeStamp` wherever the event is at hand.
 */
export function beginInput(kind: EditorInputKind, eventTimeStamp?: number): number {
  return beginViewportInput(kind, eventTimeStamp)
}

/** A level switch applied in this task. Call it only when the level actually changes. */
export function markLevelSwitch(levelId: string, eventTimeStamp?: number): void {
  markPerfAction('level-switch', levelId)
  noteViewportInput('level-switch' satisfies EditorInputKind, eventTimeStamp, ON_SCREEN_NEXT_FRAME)
}

// ── Paint ───────────────────────────────────────────────────────────────────

const lastUndoStep = () => {
  const past = useScene.temporal.getState().pastStates
  return past[past.length - 1]
}

export type PaintMark = { input: number; undoStep: unknown }

/** Before a paint is written: retain its history baseline even without telemetry. */
export function beginPaintMark(detail: string, eventTimeStamp?: number): PaintMark {
  markPerfAction('paint', detail)
  const input = beginInput('paint', eventTimeStamp)
  return { input, undoStep: lastUndoStep() }
}

/**
 * After the write. A paint that recorded an undo step changed the scene; the
 * same finish painted again recorded none and is left as a no-op.
 */
export function endPaintMark(mark: PaintMark | null): void {
  if (mark !== null && lastUndoStep() !== mark.undoStep) {
    notifyUserEditCommitted()
    commitViewportInput(mark.input)
  }
}

// ── Selection ───────────────────────────────────────────────────────────────

type Selection = ReturnType<typeof useViewer.getState>['selection']

function sameSelection(a: Selection, b: Selection): boolean {
  if (a === b) return true
  if (a.buildingId !== b.buildingId || a.levelId !== b.levelId || a.zoneId !== b.zoneId)
    return false
  if (a.selectedIds.length !== b.selectedIds.length) return false
  for (let i = 0; i < a.selectedIds.length; i++) {
    if (a.selectedIds[i] !== b.selectedIds[i]) return false
  }
  return true
}

export type SelectionMark = { before: Selection; receipt: number | null; input: number }

/**
 * Before a canvas click writes the selection. Null, at the cost of this one
 * check, when neither `?perf` nor a viewer's telemetry is on. The receipt never
 * interrupts another action: a click that lands while an edit is still settling
 * leaves that edit its receipt.
 */
export function beginSelectionMark(detail = '', eventTimeStamp?: number): SelectionMark | null {
  if (!(PERF_OVERLAY_ENABLED || isViewportTelemetryActive())) return null
  return {
    before: useViewer.getState().selection,
    receipt: hasActivePerfAction() ? null : beginPerfAction('select', detail),
    input: beginViewportInput(
      'select' satisfies EditorInputKind,
      eventTimeStamp,
      ON_SCREEN_NEXT_FRAME,
    ),
  }
}

/** After the write. A click on what already was selected leaves no receipt and is no input. */
export function endSelectionMark(mark: SelectionMark | null): void {
  if (mark === null) return
  if (sameSelection(mark.before, useViewer.getState().selection)) {
    discardPerfAction(mark.receipt)
    discardViewportInput(mark.input)
    return
  }
  if (mark.receipt !== null && getActivePerfActionId() === mark.receipt) commitPerfAction()
  commitViewportInput(mark.input)
}

// ── Gestures ────────────────────────────────────────────────────────────────
//
// The interaction scope brackets every 3D gesture. While one is open, pointer
// moves are its preview moving. Its end is the input whose change the gesture's
// commit is: noted there, after the fact, since the scope is what every tool
// shares and its end is where a move, a reshape or a handle drag lands. A scope
// cannot tell a commit from a release in place, so both are noted; an end the
// tool reported as a cancel is not.

let gestureOpen = false
let gestureCancelled = false
let gestureBaseline: ViewportBuildBaseline | null = null

let gestureNodes: ReturnType<typeof useScene.getState>['nodes'] | null = null

/** A scope began. `moves` is false for a long-lived mode (drafting, mesh editing), which is no gesture. */
export function markGestureBegin(moves: boolean): void {
  gestureNodes = useScene.getState().nodes
  gestureOpen = moves
  gestureCancelled = false
  // What the scene already owed before the gesture: its end waits only for what it added.
  gestureBaseline = moves ? viewportBuildBaseline() : null
}

/** The pointer moved over the canvas: inside a gesture, its preview moved with it. */
export function markGesturePointerMove(): void {
  if (gestureOpen) notifyViewportActivity()
}

/** The gesture in flight was reverted (Escape, a tool's cancel, an unmount): its end is not an input. */
export function markGestureCancelled(): void {
  gestureCancelled = true
}

/** The scope ended. `kind` is null for a scope whose end is not where its edit lands. */
export function markGestureEnd(kind: EditorInputKind | null): void {
  if (kind !== null && !gestureCancelled) {
    if (gestureNodes !== null && gestureNodes !== useScene.getState().nodes)
      notifyUserEditCommitted()
    noteViewportInput(
      kind,
      undefined,
      gestureBaseline === null ? undefined : { baseline: gestureBaseline },
    )
  }
  gestureOpen = false
  gestureCancelled = false
  gestureBaseline = null
  gestureNodes = null
}
