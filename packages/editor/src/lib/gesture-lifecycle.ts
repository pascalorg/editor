import { type AnyNodeId, useLiveNodeOverrides, useScene } from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { useEffect } from 'react'
import useEditor, { isBrushMode } from '../store/use-editor'
import useInteractionScope from '../store/use-interaction-scope'
import { isViewVisible } from '../store/view-layout'
import { dropDraggedQuestion } from './edit-consent'
import { markGestureCancelled } from './input-marks'
import type { ActiveInteractionScope, InteractionScope } from './interaction/scope'
import { usePaintRegionMode } from './paint-region-mode'

// The one lifecycle owner for pointer gestures and multi-click drafts (handle
// drags, room pick-ups and pushes, Divide, paint regions). A gesture registers
// what it was started under; the owner cancels it synchronously the moment
// that context goes away — mode, tool, paint sub-mode, phase, level or
// selection change, its scope replaced, what it edits deleted, any history
// command, or its host unmounting — and always releases what it holds (its
// own scope only, pointer capture, live overrides) in `finally`, so a throwing
// commit or cancel can never leave a gesture half-alive.

export type GestureCancelReason =
  | 'mode'
  | 'view'
  | 'blur'
  | 'level'
  | 'selection'
  | 'scope'
  | 'stale'
  | 'history'
  | 'unmount'
  | 'cancel'

type CaptureTarget = Pick<Element, 'hasPointerCapture' | 'releasePointerCapture'> &
  Partial<Pick<Element, 'setPointerCapture'>>

export type GestureSpec = {
  /** What the gesture is, for diagnostics and tests. */
  kind: string
  /**
   * Drops the gesture's own in-flight state (draft, preview, listeners,
   * pending frames). Runs once, on cancel only. Undo and redo cancel before
   * they jump, so this must record no history: a gesture that previews
   * through scene writes under paused history reverts them here, then resumes.
   */
  onCancel: (reason: GestureCancelReason) => void
  /** A scope the owner begins for the gesture and releases only while it is still this one. */
  scope?: ActiveInteractionScope
  /**
   * Whether a scope is the gesture's own (after `update()`s); losing it
   * cancels. Defaults to the claimed scope's kind + node + handle; a gesture
   * whose host began the scope passes `scopeMatcher(thatScope)`.
   */
  ownsScope?: (scope: InteractionScope) => boolean
  /** The gesture no longer applies (its node or room is gone). */
  stale?: () => boolean
  /** Selection changes do not cancel (the gesture drives the selection itself). */
  keepSelection?: boolean
  /** The paint region sub-mode is part of the gesture's context (paint gestures only). */
  paintSubMode?: boolean
  /** The view the gesture's pointer is in: hiding it cancels. */
  view?: string
  /**
   * Nothing is started yet, the gesture only shows what a click would do: undo and redo clear it
   * and still jump.
   */
  hovering?: () => boolean
  /** It only follows the pointer of another gesture, and is not listed beside that. */
  drives?: boolean
  /**
   * The node whose editing stays open from one gesture to the next, for as long as there is that
   * node and nothing else is taken in hand. Escape and undo go to what is in hand first.
   */
  standing?: string
}

export type GestureHandle = {
  readonly kind: string
  /** Live until it ends, commits or is cancelled. */
  readonly active: boolean
  /** Captures a pointer for the gesture; released when it ends, whichever way. */
  capturePointer: (target: CaptureTarget, pointerId: number) => void
  /** Releases a pointer captured for this press (a multi-click draft between presses). */
  releasePointer: (pointerId?: number) => void
  /** Live override ids to clear when the gesture ends. */
  trackOverride: (id: string) => void
  /**
   * Commits: the gesture leaves the owner first (so reactions to the commit —
   * a selection change, a scope swap — cannot cancel it mid-write), the
   * commit runs, and the release runs in `finally`.
   */
  finish: <T>(commit: () => T) => T | undefined
  /** Normal end without a commit (nothing to paint, a refused release). */
  end: () => void
  /** Cancels (idempotent): `onCancel`, then the release in `finally`. */
  cancel: (reason?: GestureCancelReason) => void
}

type Context = {
  /** What is worked with and where: phase, tool, workspace, preview, first person, capture. */
  work: string
  paintMode: string
  levelId: string | null
  selection: string
  viewVisible: boolean
}

type Entry = {
  spec: GestureSpec
  handle: GestureHandle
  context: Context
  ownsScope: ((scope: InteractionScope) => boolean) | null
  /** The node of a standing edit was there when it began. */
  stood: boolean
}

const isStored = (id = '') => !!useScene.document.get(id)

const live: Entry[] = []
let stopWatching: (() => void) | null = null

function readContext(view?: string): Context {
  const editor = useEditor.getState()
  const selection = useViewer.getState().selection
  return {
    work: [
      editor.phase,
      editor.mode,
      editor.tool,
      editor.workspaceMode,
      editor.isPreviewMode,
      editor.isFirstPersonMode,
      editor.isCaptureMode,
    ].join('|'),
    paintMode: usePaintRegionMode.getState().mode,
    levelId: selection.levelId ?? null,
    selection: selection.selectedIds.join('|'),
    viewVisible: !view || isViewVisible(editor, view),
  }
}

/** Matches `claimed` by kind, node and handle, so `update()`s of its payload still match. */
export function scopeMatcher(claimed: ActiveInteractionScope) {
  const nodeId = 'nodeId' in claimed ? claimed.nodeId : undefined
  const handle = 'handle' in claimed ? claimed.handle : undefined
  return (scope: InteractionScope) =>
    scope.kind === claimed.kind &&
    ('nodeId' in scope ? scope.nodeId : undefined) === nodeId &&
    ('handle' in scope ? scope.handle : undefined) === handle
}

/** Why `entry` must end now, or null while its context holds. */
function cancelReason(entry: Entry): GestureCancelReason | null {
  const now = readContext(entry.spec.view)
  const was = entry.context
  if (now.work !== was.work || (entry.spec.paintSubMode && now.paintMode !== was.paintMode))
    return 'mode'
  if (was.viewVisible && !now.viewVisible) return 'view'
  if (now.levelId !== was.levelId) return 'level'
  if (!entry.spec.keepSelection && now.selection !== was.selection) return 'selection'
  if (entry.ownsScope && !entry.ownsScope(useInteractionScope.getState().scope)) return 'scope'
  if (entry.spec.stale?.() || (entry.stood && !isStored(entry.spec.standing))) return 'stale'
  return null
}

function check() {
  for (const entry of [...live]) {
    if (!entry.handle.active) continue
    const reason = cancelReason(entry)
    if (reason) entry.handle.cancel(reason)
  }
}

function watch() {
  if (stopWatching) return
  const stops = [
    useEditor.subscribe(check),
    usePaintRegionMode.subscribe(check),
    useViewer.subscribe(check),
    useScene.subscribe(check),
    useInteractionScope.subscribe(check),
  ]
  stopWatching = () => {
    for (const stop of stops) stop()
  }
}

function unwatchIfIdle() {
  if (live.length || !stopWatching) return
  stopWatching()
  stopWatching = null
}

/** Starts a gesture under the owner. Claims `spec.scope` when given. */
export function beginGesture(spec: GestureSpec): GestureHandle {
  const scopes = useInteractionScope.getState()
  const previous = scopes.scope
  if (spec.scope) scopes.begin(spec.scope)
  const ownsScope = spec.ownsScope ?? (spec.scope ? scopeMatcher(spec.scope) : null)

  let active = true
  const captures: { target: CaptureTarget; pointerId: number }[] = []
  const overrides = new Set<string>()

  const releasePointer = (pointerId?: number) => {
    for (let i = captures.length - 1; i >= 0; i--) {
      const capture = captures[i]!
      if (pointerId !== undefined && capture.pointerId !== pointerId) continue
      captures.splice(i, 1)
      try {
        if (capture.target.hasPointerCapture(capture.pointerId))
          capture.target.releasePointerCapture(capture.pointerId)
      } catch {
        // The pointer is already gone.
      }
    }
  }

  // Everything the gesture holds, released whatever happened before.
  const release = () => {
    releasePointer()
    if (overrides.size) {
      const store = useLiveNodeOverrides.getState()
      for (const id of overrides) store.clear(id)
      const scene = useScene.getState()
      for (const id of overrides) if (scene.nodes[id as AnyNodeId]) scene.markDirty(id as AnyNodeId)
      overrides.clear()
    }
    if (spec.scope && ownsScope) {
      const scope = useInteractionScope.getState()
      if (ownsScope(scope.scope)) {
        // A brush mode holds its scope for its whole lifetime; hand it back.
        if (
          (previous.kind === 'painting' || previous.kind === 'sculpting') &&
          isBrushMode(useEditor.getState().mode)
        )
          scope.begin(previous)
        else scope.end()
      }
    }
  }

  const leave = () => {
    const index = live.indexOf(entry)
    if (index >= 0) live.splice(index, 1)
    unwatchIfIdle()
  }

  const handle: GestureHandle = {
    kind: spec.kind,
    get active() {
      return active
    },
    capturePointer: (target, pointerId) => {
      if (!active) return
      try {
        target.setPointerCapture?.(pointerId)
      } catch {
        // A synthetic or already-released pointer cannot be captured; window listeners still end it.
      }
      captures.push({ target, pointerId })
    },
    releasePointer,
    trackOverride: (id) => {
      if (active) overrides.add(id)
    },
    finish: (commit) => {
      if (!active) return undefined
      active = false
      leave()
      try {
        return commit()
      } finally {
        release()
      }
    },
    end: () => {
      if (!active) return
      active = false
      leave()
      release()
    },
    cancel: (reason = 'cancel') => {
      if (!active) return
      active = false
      leave()
      // Telemetry must not time the release of a reverted gesture as an edit.
      markGestureCancelled()
      dropDraggedQuestion()
      try {
        spec.onCancel(reason)
      } finally {
        release()
      }
    },
  }
  const entry: Entry = {
    ...{ spec, handle, ownsScope },
    context: readContext(spec.view),
    stood: isStored(spec.standing),
  }
  live.push(entry)
  watch()
  return handle
}

/**
 * Cancels every live gesture, and what stands open but for undo and redo. Returns whether any
 * gesture had started more than a hover.
 */
export function cancelGestures(reason: GestureCancelReason): boolean {
  let held = false
  for (const entry of [...live]) {
    if (entry.spec.standing && reason === 'history') continue
    held ||= !entry.spec.standing && !entry.spec.hovering?.()
    entry.handle.cancel(reason)
  }
  return held
}

/** Something is taken in hand, or grabbed where it stands: nothing stays open beside it. */
export function endStandingEdits() {
  for (const { spec, handle } of [...live]) if (spec.standing) handle.cancel('scope')
}

export function hasLiveGestures(): boolean {
  return live.some(({ spec }) => !spec.standing)
}

/** The kinds of the live gestures, oldest first (tests, diagnostics). */
export function liveGestureKinds(): string[] {
  return live.flatMap(({ spec }) => (spec.drives || spec.standing ? [] : [spec.kind]))
}

/** The points of a node being edited, which lasts from one press to the next. */
let points: GestureHandle | null = null
useInteractionScope.subscribe(({ scope, gesture }, was) => {
  if (gesture === was.gesture) return
  points?.end()
  points = null
  if (scope.kind === 'moving' || scope.kind === 'placing') endStandingEdits()
  if (scope.kind !== 'reshaping' && scope.kind !== 'mesh-editing') return
  const { nodeId } = scope
  let from: string | null = readContext().selection
  points = beginGesture({
    kind: scope.kind,
    standing: nodeId,
    keepSelection: true,
    stale: () => {
      const { selection } = readContext()
      const selected = selection.split('|').includes(nodeId)
      // Some begin before their node is selected, and end with that selection all the same.
      if (selected) from = null
      return !selected && selection !== from
    },
    onCancel: () =>
      useInteractionScope.getState().endIf((now) => 'nodeId' in now && now.nodeId === nodeId),
  })
})

/** Mounted once by the editor: its unmount cancels whatever is still live. */
export function useGestureLifecycleOwner() {
  useEffect(() => () => void cancelGestures('unmount'), [])
}
