import {
  type AnyNode,
  type AnyNodeId,
  emitter,
  groupParticipants,
  isToolKey,
  type LevelNode,
  nodeAt,
  nodeRegistry,
  toggleNodeMechanism,
  useScene,
  type ZoneNode,
} from '@pascal-app/core'
import { resolveContainingZoneId } from '@pascal-app/core/agent-operations'
import { cancelPerfAction, isTypingTarget, useViewer } from '@pascal-app/viewer'
import { useEffect } from 'react'
import { duplicateNodeAndPickUp } from '../components/editor/duplicate-node'
import {
  cutSelectionToEditorClipboard,
  deleteSelection,
  duplicateSelectionAndPickUp,
  pasteSelectionAndPickUp,
} from '../components/editor/group-actions'
import { turnGroup } from '../components/editor/group-session'
import { steppedRotation } from '../components/tools/item/placement-math'
import { GROUP_ROTATE_DRAG_LABEL } from '../lib/contextual-help'
import { keyCyclableContinuationContext, nextShape } from '../lib/continuation'
import { resolveDirectManipulationNode } from '../lib/direct-manipulation'
import { placementOf } from '../lib/drawing-outline-extension'
import { DATA_VIEW, isSceneView } from '../lib/editor-views'
import { movesAsDrawing } from '../lib/gizmo-handles'
import { guideEmitter } from '../lib/guide-events'
import { isHistoryShortcut, runRedo, runUndo, shouldCancelDraftOnHistoryJump } from '../lib/history'
import { putAway, takeSelectTool } from '../lib/in-hand'
import { markGestureCancelled } from '../lib/input-marks'
import { editingHoleInfo, isActive, isCurveReshape } from '../lib/interaction/scope'
import { navigateToLevel } from '../lib/level-selection'
import { playRotationKeySFX, resolveRotationKey } from '../lib/node-rotation'
import { paintRegionModeActive } from '../lib/paint-region-mode'
import { popRoomSelection } from '../lib/room-selection-commands'
import { copySelectedNodesToEditorClipboard } from '../lib/scene-clipboard'
import { cycleSelectionAtPointer, trackSelectionCyclePointer } from '../lib/selection-cycle'
import { sfxEmitter } from '../lib/sfx-bus'
import { openSidebarPanel } from '../lib/sidebar-panel'
import { stepSubTarget } from '../lib/sub-target-step'
import { swallowReleaseClick } from '../lib/swallow-click'
import { activeSiteNode, clampBrushRadius } from '../lib/terrain-sculpt'
import { armToolShortcut, toolShortcutForKey } from '../lib/tool-shortcuts'
import { leaveUnitFocus } from '../lib/units'
import { subscribeWallKindReset } from '../lib/wall-draw-variant'
import { isWallNudgeKey, nudgeSelectedWall } from '../lib/wall-nudge'
import useDeleteConfirmation from '../store/use-delete-confirmation'
import useEditor, {
  getActiveContinuationContext,
  getActiveSnapContext,
  isBrushMode,
} from '../store/use-editor'
import useInteractionScope, {
  drawnHole,
  getIsCurveReshape,
  getMovingNode,
  isInteractionSubtreeDraft,
} from '../store/use-interaction-scope'
import { groupCurrentSelection, ungroupCurrentSelection } from '../store/use-session-groups'
import { activeViewLayout } from '../store/view-layout'

const pickKeyFields = (e: KeyboardEvent) => ({
  code: e.code,
  shiftKey: e.shiftKey,
  metaKey: e.metaKey,
  ctrlKey: e.ctrlKey,
  altKey: e.altKey,
})

export function hasSceneKeyboardFocus(historyShortcut = false): boolean {
  const layout = activeViewLayout(useEditor.getState())
  const view = layout.panes[layout.focus]
  // Data edits the same document, but ordinary scene shortcuts stay on the canvas.
  return isSceneView(view) || (historyShortcut && view === DATA_VIEW)
}

// References (guide/scan) are selected via `useEditor.selectedReferenceId`, not
// the viewer selection, so selection-based key arms (R/T rotate, Delete) need this
// separate lookup. The id is typed by hand and can outlive its scene: ask what it names.
function getSelectedReference() {
  const refId = useEditor.getState().selectedReferenceId
  const node = refId ? useScene.getState().nodes[refId as AnyNodeId] : undefined
  return node?.type === 'guide' || node?.type === 'scan' ? node : null
}

// Locked guides don't rotate, matching direct manipulation.
function getRotatableSelectedReference() {
  const node = getSelectedReference()
  return node && useEditor.getState().guideUi[node.id]?.locked !== true ? node : null
}

// R/T on a multi-selection turns it by 45° about the middle of its box, in one undo step. Returns
// false when nothing in it can turn, for the single-selection arms to take the key.
function rotateGroupSelection(direction: 1 | -1): boolean {
  const { selectedIds, levelId } = useViewer.getState().selection
  if (selectedIds.length <= 1) return false
  const ids = groupParticipants(selectedIds, levelId, useScene.getState().nodes)
  return turnGroup({ ids, levelId, label: GROUP_ROTATE_DRAG_LABEL }, direction)
}

// Tools call this in their onCancel handler when they have an active mid-action to cancel,
// so that the global Escape handler knows not to also switch to select mode.
let _toolCancelConsumed = false
export const markToolCancelConsumed = () => {
  _toolCancelConsumed = true
  // A consumed cancel means the active gesture reverted — the perf ledger must
  // not measure the restore as a committed action's settle, nor telemetry time
  // its end as an edit.
  cancelPerfAction()
  markGestureCancelled()
}

// Escape's fall-through when no tool consumed the cancel: drop back to the
// select tool (keeping building/level context) and close panels. Tools like
// preset/item placement rely on this — they pass no coordinator onCancel, and
// it is the mode switch unmounting them that destroys the draft.
const exitToSelectAfterUnconsumedCancel = () => {
  const editor = useEditor.getState()
  if (
    editor.mode === 'select' &&
    useInteractionScope.getState().scope.kind === 'idle' &&
    popRoomSelection()
  )
    return
  markGestureCancelled()
  useInteractionScope
    .getState()
    .endIf((sc) => (sc.kind === 'placing' && isInteractionSubtreeDraft()) || !!editingHoleInfo(sc))

  // Back to the select tool, keeping the active building/level context.
  useEditor.getState().armToolMode({ mode: 'select' })

  useEditor.getState().setFloorplanSelectionTool('click')

  // Clear selections to close UI panels, but KEEP the active building and level context.
  useViewer.getState().setSelection({ selectedIds: [], zoneId: null })
  useEditor.getState().setSelectedReferenceId(null)
}

// Escape puts the bend of a wall or fence down, and keeps what is selected.
emitter.on('tool:cancel', () => {
  if (!getIsCurveReshape()) return
  markToolCancelConsumed()
  useInteractionScope.getState().endIf(isCurveReshape)
})

// Cancel the active editor action with the same consume-or-exit semantics as
// Escape. Spatial inputs use this instead of unconditionally selecting the
// Select tool, so multi-step tools can keep their tool active after clearing
// the current draft.
export const cancelActiveTool = () => {
  if (getMovingNode()) return putAway()
  _toolCancelConsumed = false
  emitter.emit('tool:cancel')
  if (!_toolCancelConsumed) {
    if (useViewer.getState().isolatedZoneId !== null) {
      useViewer.getState().setIsolatedZone(null)
    } else if (leaveUnitFocus()) useEditor.getState().armToolMode({ mode: 'select' })
    else exitToSelectAfterUnconsumedCancel()
  }
  return _toolCancelConsumed
}

/** Blender `/` local-view shortcut: Slash (unshifted), literal `/`, or NumpadDivide. */
export function isRoomIsolationShortcut(
  e: Pick<KeyboardEvent, 'key' | 'code' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'repeat'>,
): boolean {
  if (e.repeat || e.metaKey || e.ctrlKey || e.altKey) return false
  if (e.key === '/' || e.code === 'NumpadDivide') return true
  return e.code === 'Slash' && !e.shiftKey
}

/**
 * Resolve which room (`ZoneNode['id']`) Blender `/` local view should isolate from the current
 * selection:
 *   1. A directly selected `zone` (`selection.zoneId` or a zone in `selection.selectedIds`),
 *   2. The containing / adjacent room of the selected object (preferring `editorRoom.zoneId` on
 *      a shared wall),
 *   3. `editorRoom.zoneId` only when no conflicting node selection is active and it matches the
 *      active level.
 */
export function resolveRoomIsolationTarget({
  nodes,
  selection,
  editorRoom,
}: {
  nodes: Readonly<Record<string, AnyNode>>
  selection: {
    zoneId: ZoneNode['id'] | null
    selectedIds: readonly string[]
    levelId?: string | null
  }
  editorRoom: { zoneId?: string | null; levelId?: string | null } | null
}): ZoneNode['id'] | null {
  const isValidZone = (id: string | null | undefined): id is ZoneNode['id'] => {
    if (!id) return false
    const candidate = nodes[id]
    return candidate?.type === 'zone' && candidate.polygon.length >= 3
  }

  // 1. Directly selected zone first.
  if (isValidZone(selection.zoneId)) return selection.zoneId
  for (const id of selection.selectedIds) {
    if (isValidZone(id)) return id
  }

  // 2. Containing / adjacent room of selected object(s).
  if (selection.selectedIds.length > 0) {
    const preferred = isValidZone(editorRoom?.zoneId) ? editorRoom!.zoneId : null
    for (const id of selection.selectedIds) {
      const resolved = resolveContainingZoneId(nodes, id, preferred)
      if (resolved) return resolved
    }
    // Selected node(s) belong to no room (e.g. exterior object): do not fall back to a stale room.
    return null
  }

  // 3. Fallback to active room selection when consistent with active level.
  if (isValidZone(editorRoom?.zoneId)) {
    const zone = nodes[editorRoom!.zoneId] as ZoneNode
    if (!selection.levelId || zone.parentId === selection.levelId) {
      return zone.id
    }
  }
  return null
}

// ⌘Z pressed mid-interaction (moving a node, drawing a wall, mid-placement…)
// reads as "abort this action", not history undo — behave exactly like Escape
// and report whether anything was in flight so the undo/redo arms know to
// skip the history jump. Pointer drags that only listen for their own
// capture-phase keydown never reach here — they stopPropagation first (see
// isHistoryShortcut call sites).
const cancelInteractionForHistoryShortcut = () => {
  if (useEditor.getState().referenceScaleActiveGuideId) {
    guideEmitter.emit('guide:cancel-reference-scale')
    return true
  }
  // With something in hand ⌘Z reads as "abort", never as a jump under the pointer.
  if (putAway('history')) {
    cancelPerfAction()
    return true
  }
  const activeScope = useInteractionScope.getState().scope
  if (shouldCancelDraftOnHistoryJump()) return false
  if (activeScope.kind === 'mesh-editing' && activeScope.phase === 'selecting') return false
  _toolCancelConsumed = false
  emitter.emit('tool:cancel', { history: true })
  if (_toolCancelConsumed) return true
  // A brush mode holds its scope for as long as it is armed; between strokes nothing is in flight.
  const scope = useInteractionScope.getState().scope
  const brushAtRest =
    isBrushMode(useEditor.getState().mode) &&
    (scope.kind === 'painting' || scope.kind === 'sculpting')
  if (
    (isActive(scope) && !brushAtRest) ||
    useViewer.getState().inputDragging ||
    // Paused history means a gesture session is live (draft placement, adopted
    // move, …) even when no scope/drag flag is set — the preset/item draft
    // cycle keeps temporal paused for the whole session, and a history jump
    // against a paused store would land on a stale baseline anyway.
    !useScene.temporal.getState().isTracking
  ) {
    // A gesture is live but nothing consumed the cancel: finish it the way
    // Escape does — the mode switch is what actually cancels tools that hook
    // their teardown to unmount (preset/item placement).
    exitToSelectAfterUnconsumedCancel()
    return true
  }
  return false
}

export const runHistoryShortcut = (direction: 'undo' | 'redo', eventTimeStamp?: number) => {
  if (cancelInteractionForHistoryShortcut()) return false
  if (direction === 'redo') runRedo(eventTimeStamp)
  else runUndo(eventTimeStamp)
  return true
}

/**
 * B: the wall tool on the Rooms shape picked last (Rectangle, Polygon or Walls,
 * kept with the editor preferences; Rectangle until one is picked), with the
 * Build panel showing, so the lit tile says what is in hand. The panel opens
 * before the tool is armed: a host may drop the armed tool when the panel changes.
 */
export const armWallToolFromShortcut = () => {
  openSidebarPanel(['build'])
  useEditor.getState().armToolMode({ mode: 'build', tool: 'wall' })
}

/** 1: site, 2: the building — each back on the select tool. Returns whether `key` was one. */
export const switchPhaseFromShortcut = (key: string): boolean => {
  const phase = key === '1' ? 'site' : key === '2' ? 'building' : null
  if (!phase) return false
  useEditor.getState().setPhase(phase)
  useEditor.getState().armToolMode({ mode: 'select' })
  return true
}

/** F: the item tool with the items catalog showing, opened first as B's is. */
export const openItemCatalogFromShortcut = () => {
  openSidebarPanel(['items'])
  useEditor.getState().setActiveSidebarPanel('items')
  useEditor.getState().armToolMode({ mode: 'build', tool: 'item' })
}

/** P: paint mode, with the Paint panel showing (the Build panel where a host has no Paint tab). */
export const armPaintFromShortcut = () => {
  useEditor.getState().armMaterialPaint()
  openSidebarPanel(['paint', 'build'])
}

/** Whether an armed tool owns the rotation keys (`R` / `T`) instead of the selection. */
/**
 * R/T on the single selected node, resolved by `resolveRotationKey`. Returns
 * whether the key was consumed (a verb, a turn, or deliberately nothing).
 */
export function runRotationKey(key: 'r' | 't'): boolean {
  const selectedNodeIds = useViewer.getState().selection.selectedIds as AnyNodeId[]
  if (selectedNodeIds.length !== 1) return false
  const sceneNodes = useScene.getState().nodes
  const selectedNode = sceneNodes[selectedNodeIds[0]!]
  if (!selectedNode) return false
  const node = resolveDirectManipulationNode(selectedNode, sceneNodes)
  const command = resolveRotationKey(node, key, sceneNodes)
  if (!command) return false
  if (command.kind === 'action') command.run()
  else if (command.kind === 'rotate') useScene.getState().updateNode(node.id, command.patch)
  if (command.kind !== 'none') playRotationKeySFX()
  return true
}

export const isToolOwnedRotation = () => {
  const editor = useEditor.getState()
  const moving = getMovingNode()
  const movingDef = moving ? nodeRegistry.forNode(moving) : undefined
  if (
    placementOf(movingDef) ||
    (moving && movesAsDrawing(moving)) ||
    (editor.mode === 'build' && editor.tool && placementOf(nodeRegistry.get(editor.tool)))
  )
    return true
  return false
}

export function isToolChoice(key: string) {
  const { mode, tool } = useEditor.getState()
  const kind = getMovingNode()?.type ?? (mode === 'build' ? tool : null)
  return (
    !!kind &&
    !!nodeRegistry
      .get(kind)
      ?.toolChoices?.some((choice) => choice.key.toLowerCase() === key.toLowerCase())
  )
}

export const canRunGlobalRotationShortcut = () =>
  useInteractionScope.getState().scope.kind !== 'mesh-editing'

export const canCycleSnappingModeShortcut = (hasActiveContext = getActiveSnapContext() != null) =>
  hasActiveContext

export function blocksSnappingShortcut(
  target: Pick<HTMLElement, 'tagName' | 'isContentEditable' | 'hasAttribute'> | null,
): boolean {
  if (!target) return false
  return (
    target.tagName === 'INPUT' ||
    target.tagName === 'TEXTAREA' ||
    target.tagName === 'SELECT' ||
    target.isContentEditable ||
    isTypingTarget(target as HTMLElement)
  )
}

/** E on one selected node: the kind's own E action, else its mechanism. False when neither applies. */
export function runNodeInteraction(node: AnyNode): boolean {
  const action = nodeRegistry.forNode(node)?.keyboardActions?.e
  if (action?.appliesTo(node)) {
    action.run(node)
    return true
  }
  return toggleNodeMechanism(node)
}

export const useKeyboard = ({
  isVersionPreviewMode = false,
  disabled = false,
}: {
  isVersionPreviewMode?: boolean
  disabled?: boolean
} = {}) => {
  useEffect(() => {
    if (disabled) {
      return
    }
    trackSelectionCyclePointer()

    // True while an active placement tool owns R/T. Door/window tools flip the
    // draft, item / lean-to placement rotates its draft, and the roof tool turns
    // its draft axes. The global selection handler must stand down to avoid double-firing.
    // Shift cycles the snapping mode (and a clean-tap Ctrl the grid step)
    // whenever there's an active snapping context — i.e. exactly when the HUD
    // shows a snapping chip. That single source covers wall/fence/item drafting,
    // every node move (including wall-hosted items + door/window openings, which
    // now declare `snapProfile`), and endpoint/polygon reshaping, so the keys
    // never silently stop working. Force-place lives on Alt where a tool supports it.
    // A "clean tap" of Ctrl/Meta (pressed and released with NO other key in
    // between) cycles the grid step — same context as the Shift snapping-mode
    // cycle. `ctrlTapClean` starts true the moment Ctrl/Meta goes down alone
    // and is cleared the instant any other key fires, so chords like Ctrl+Z /
    // Ctrl+C never cycle.
    let ctrlTapClean = false
    let shiftTapClean = false

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || !hasSceneKeyboardFocus(isHistoryShortcut(e))) {
        ctrlTapClean = false
        shiftTapClean = false
        return
      }
      if (e.key === 'Shift') {
        shiftTapClean = !e.repeat && !e.metaKey && !e.ctrlKey && !e.altKey
      } else {
        shiftTapClean = false
      }

      if (e.key === 'Control' || e.key === 'Meta') {
        // Only a fresh, modifier-free press starts a clean-tap candidate;
        // ignore key-repeat and presses already part of a combo.
        ctrlTapClean = !e.repeat && !e.shiftKey && !e.altKey
      } else {
        // Any non-modifier key (or a modifier combined with Ctrl/Meta) breaks
        // the clean tap.
        ctrlTapClean = false
      }

      // Editable controls own their keyboard events.
      if (isTypingTarget(e.target)) {
        return
      }

      if (useDeleteConfirmation.getState().request) {
        return
      }

      const activeEditor = useEditor.getState()
      const drawingNode = useScene.document.get(drawnHole(useInteractionScope.getState()) ?? '')
      const family = (
        drawingNode ? nodeRegistry.forNode(drawingNode) : nodeRegistry.get(activeEditor.tool ?? '')
      )?.placement
      if (
        family &&
        (family.family === 'draw-area' || family.family === 'draw-along-path') &&
        !e.metaKey &&
        !e.ctrlKey
      ) {
        if (
          ['Backspace', 'Delete', 'Enter', 'Tab'].includes(e.key) ||
          (e.key.toLowerCase() === 'v' &&
            family.family === 'draw-along-path' &&
            family.options.vertical)
        )
          return
      }

      if (isRoomIsolationShortcut(e)) {
        const viewer = useViewer.getState()
        if (viewer.isolatedZoneId !== null) {
          e.preventDefault()
          viewer.setIsolatedZone(null)
          return
        }
        const targetZoneId = resolveRoomIsolationTarget({
          nodes: useScene.getState().nodes,
          selection: viewer.selection,
          editorRoom: useEditor.getState().room,
        })
        if (targetZoneId) {
          e.preventDefault()
          viewer.setIsolatedZone(targetZoneId)
          return
        }
      }

      if (
        e.key === 'Shift' &&
        !e.repeat &&
        useEditor.getState().mode === 'material-paint' &&
        !paintRegionModeActive('material-paint')
      ) {
        // In paint mode Shift cycles the application scope (this surface →
        // whole item / all matching / room) — the paint-mode analogue of the
        // snapping-mode cycle below. The scope chip mirrors this key.
        e.preventDefault()
        useEditor.getState().cyclePaintScope()
        sfxEmitter.emit('sfx:grid-snap')
        return
      }

      // Brush size, on the keys every sculpting tool in the industry uses. Gated
      // on sculpt mode so `[`/`]` stay free everywhere else. Key-repeat is
      // allowed (unlike the cycles above) because holding to resize is the
      // expected feel, and the step is multiplicative so one press is a
      // proportional change at both the floor and 20 m rather than 40× coarser at
      // the bottom of the range. The range comes from `brushRadiusRange` so this
      // and the panel's slider cannot disagree about it — and so the low end
      // tracks the field's sample spacing, below which a dab paints nothing.
      if (
        (e.key === '[' || e.key === ']') &&
        !e.metaKey &&
        !e.ctrlKey &&
        useEditor.getState().mode === 'terrain-sculpt'
      ) {
        e.preventDefault()
        const { terrainBrush, setTerrainBrush } = useEditor.getState()
        const factor = e.key === ']' ? 1.25 : 1 / 1.25
        const radius = clampBrushRadius(
          activeSiteNode(),
          Math.round(terrainBrush.radius * factor * 10) / 10,
        )
        if (radius !== terrainBrush.radius) {
          setTerrainBrush({ radius })
          sfxEmitter.emit('sfx:grid-snap')
        }
        return
      }

      if (
        (e.key === 't' || e.key === 'T') &&
        !e.repeat &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.shiftKey &&
        !e.altKey
      ) {
        const context = getActiveContinuationContext()
        const { getContinuation, setContinuation } = useEditor.getState()
        const shape = context && nextShape(context, getContinuation(context))
        if (context && shape) {
          e.preventDefault()
          setContinuation(context, shape)
          sfxEmitter.emit('sfx:grid-snap')
          return
        }
      }

      if (
        (e.key === 'c' || e.key === 'C') &&
        !e.repeat &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.shiftKey &&
        !e.altKey
      ) {
        // The wall's drawing mode is picked in the Build panel, not cycled here.
        const context = keyCyclableContinuationContext(getActiveContinuationContext())
        if (context) {
          e.preventDefault()
          const { cycleContinuation, getContinuation } = useEditor.getState()
          const before = getContinuation(context)
          cycleContinuation(context)
          if (useEditor.getState().getContinuation(context) !== before)
            sfxEmitter.emit('sfx:grid-snap')
          return
        }
      }

      // Drafting tools on Shift with D / W / S / R, where the bare key pans or
      // rotates (lib/tool-shortcuts). An armed placement keeps Shift+R as its own R.
      const toolShortcut = isVersionPreviewMode
        ? null
        : toolShortcutForKey({ ...pickKeyFields(e), repeat: false })
      if (toolShortcut && !(toolShortcut === 'roof' && isToolOwnedRotation())) {
        e.preventDefault()
        // A held chord repeats: arm once, and never let a repeat fall through to bare R.
        if (!e.repeat) armToolShortcut(toolShortcut)
        return
      }

      if (e.key === 'Escape') {
        e.preventDefault()

        // An in-flight reference-scale measurement swallows Escape whole:
        // cancel the flow but keep the reference selected and its panel open.
        if (useEditor.getState().referenceScaleActiveGuideId) {
          guideEmitter.emit('guide:cancel-reference-scale')
          return
        }

        // Only switch to select mode if no tool had an active mid-action to cancel.
        // (e.g. mid-wall draw or mid-slab polygon should only cancel the action, not exit the tool)
        cancelActiveTool()
        swallowReleaseClick()
      } else if (!e.metaKey && !e.ctrlKey && switchPhaseFromShortcut(e.key)) {
        e.preventDefault()
      } else if (e.key === 'f' && !e.metaKey && !e.ctrlKey) {
        if (isVersionPreviewMode) return
        if (isToolChoice('f')) return
        e.preventDefault()
        openItemCatalogFromShortcut()
      } else if (e.key === 'z' && !e.metaKey && !e.ctrlKey) {
        if (isVersionPreviewMode) return
        e.preventDefault()
        useEditor.getState().armToolMode({ mode: 'build', tool: 'zone' })
      } else if (e.key === 'm' && !e.metaKey && !e.ctrlKey) {
        if (isVersionPreviewMode) return
        e.preventDefault()
        const editor = useEditor.getState()
        editor.setToolDefaults('measurement', { kind: editor.lastMeasurementKind })
        editor.armToolMode({ mode: 'build', tool: 'measurement' })
      }
      if (e.key === 'v' && !e.metaKey && !e.ctrlKey) {
        e.preventDefault()
        takeSelectTool()
      } else if (e.key === 'b' && !e.metaKey && !e.ctrlKey) {
        if (isVersionPreviewMode) return
        e.preventDefault()
        armWallToolFromShortcut()
      } else if (e.key === 'x' && !e.metaKey && !e.ctrlKey) {
        if (isVersionPreviewMode) return
        e.preventDefault()
        useEditor.getState().armToolMode({ mode: 'delete' })
      } else if (e.key === 'p' && !e.metaKey && !e.ctrlKey) {
        if (isVersionPreviewMode) return
        e.preventDefault()
        armPaintFromShortcut()
      } else if (e.key === 'g' && !e.metaKey && !e.ctrlKey) {
        if (isVersionPreviewMode) return
        e.preventDefault()
        // G for ground. The ToolMode transition moves to the site phase itself.
        useEditor.getState().armToolMode({ mode: 'terrain-sculpt' })
      } else if (e.key === 'c' && (e.metaKey || e.ctrlKey) && !e.shiftKey) {
        if (isVersionPreviewMode) return
        e.preventDefault()
        copySelectedNodesToEditorClipboard()
      } else if (e.key === 'x' && (e.metaKey || e.ctrlKey) && !e.shiftKey) {
        if (isVersionPreviewMode) return
        e.preventDefault()
        cutSelectionToEditorClipboard()
      } else if (e.key === 'v' && (e.metaKey || e.ctrlKey) && !e.shiftKey) {
        if (isVersionPreviewMode) return
        e.preventDefault()
        void pasteSelectionAndPickUp()
      } else if (e.key === 'd' && (e.metaKey || e.ctrlKey) && !e.shiftKey) {
        if (isVersionPreviewMode) return
        e.preventDefault()
        const { nodes, readOnly } = useScene.getState()
        const { selectedIds } = useViewer.getState().selection
        const only = selectedIds.length === 1 ? nodes[selectedIds[0] as AnyNodeId] : undefined
        if (e.repeat || readOnly) return
        if (only) duplicateNodeAndPickUp(only)
        else duplicateSelectionAndPickUp()
      } else if (e.key.toLowerCase() === 'z' && e.shiftKey && (e.metaKey || e.ctrlKey)) {
        if (isVersionPreviewMode) return
        e.preventDefault()
        runHistoryShortcut('redo', e.timeStamp)
      } else if (e.key.toLowerCase() === 'z' && !e.shiftKey && (e.metaKey || e.ctrlKey)) {
        if (isVersionPreviewMode) return
        e.preventDefault()
        runHistoryShortcut('undo', e.timeStamp)
      } else if (e.key === 'ArrowUp' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault()
        const { buildingId, levelId } = useViewer.getState().selection
        if (buildingId) {
          const building = nodeAt(useScene.getState().nodes, buildingId, 'building')
          const levels = building
            ? building.children.filter((childId) =>
                nodeAt(useScene.getState().nodes, childId, 'level'),
              )
            : []
          if (levels.length > 0) {
            const currentIdx = levelId ? levels.indexOf(levelId as any) : -1
            const nextIdx = currentIdx < levels.length - 1 ? currentIdx + 1 : currentIdx
            if (nextIdx !== -1 && nextIdx !== currentIdx) {
              navigateToLevel(levels[nextIdx] as LevelNode['id'], { timeStamp: e.timeStamp })
            } else if (currentIdx === -1) {
              navigateToLevel(levels[0] as LevelNode['id'], { timeStamp: e.timeStamp })
            }
          }
        }
      } else if (e.key === 'ArrowDown' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault()
        const { buildingId, levelId } = useViewer.getState().selection
        if (buildingId) {
          const building = nodeAt(useScene.getState().nodes, buildingId, 'building')
          const levels = building
            ? building.children.filter((childId) =>
                nodeAt(useScene.getState().nodes, childId, 'level'),
              )
            : []
          if (levels.length > 0) {
            const currentIdx = levelId ? levels.indexOf(levelId as any) : -1
            const prevIdx = currentIdx > 0 ? currentIdx - 1 : currentIdx
            if (prevIdx !== -1 && prevIdx !== currentIdx) {
              navigateToLevel(levels[prevIdx] as LevelNode['id'], { timeStamp: e.timeStamp })
            } else if (currentIdx === -1) {
              navigateToLevel(levels[levels.length - 1] as LevelNode['id'], {
                timeStamp: e.timeStamp,
              })
            }
          }
        }
      } else if (isWallNudgeKey(e.key) && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        // Bare arrows go to the next part picked on a node, else nudge a selected wall an inch
        // in the floor plan.
        const editor = useEditor.getState()
        if (
          isVersionPreviewMode ||
          editor.mode !== 'select' ||
          useInteractionScope.getState().scope.kind !== 'idle' ||
          editor.isFirstPersonMode
        ) {
          return
        }
        if (stepSubTarget(e.key) || nudgeSelectedWall(e.key)) e.preventDefault()
      } else if (e.key === 'Tab' && !e.metaKey && !e.ctrlKey && !e.altKey) {
        // Tab steps the selection to the next object under the pointer in the
        // floor plan (Shift+Tab back): a wall hidden under another is reachable.
        const editor = useEditor.getState()
        if (
          isVersionPreviewMode ||
          editor.mode !== 'select' ||
          useInteractionScope.getState().scope.kind !== 'idle' ||
          editor.isFirstPersonMode
        ) {
          return
        }
        if (cycleSelectionAtPointer(e.shiftKey)) e.preventDefault()
      } else if (
        e.key === 'Alt' &&
        !e.repeat &&
        !isVersionPreviewMode &&
        !useViewer.getState().inputDragging &&
        !getMovingNode() &&
        useEditor.getState().mode === 'select'
      ) {
        const selectedIds = useViewer.getState().selection.selectedIds
        if (selectedIds.length === 1) {
          const selected = useScene.getState().nodes[selectedIds[0] as AnyNodeId]
          if (selected && nodeRegistry.forNode(selected)?.keyboardActions?.axisCycling === true) {
            e.preventDefault()
            useEditor.getState().cycleRotationAxis()
          }
        }
      } else if (
        isToolKey(e.key, 'turn') &&
        !e.metaKey &&
        !e.ctrlKey &&
        !isVersionPreviewMode &&
        !isToolOwnedRotation() &&
        canRunGlobalRotationShortcut()
      ) {
        // `!metaKey && !ctrlKey` lets Cmd/Ctrl+R reach the browser reload instead
        // of rotating/flipping the selected node.
        // R runs the kind's verb (flip a door, window, gate or wall-mounted
        // object; open a skylight) or turns a free node; see `resolveRotationKey`.
        //
        // Skipped while a placement tool (item, door, window, roof, stair…) owns rotation.
        // The user can still have a node selected during placement; without this
        // guard both the draft and the selection would rotate.
        //
        // References (guide/scan) live in `selectedReferenceId`, not the viewer
        // selection — check them first, like the Delete arm below.
        //
        // Multi-selection branches to the group rotate before any of the
        // single-selection arms (reference, then `resolveRotationKey`) — those
        // stay single-selection-only.
        if (rotateGroupSelection(1)) {
          e.preventDefault()
          return
        }
        const rotatableReference = getRotatableSelectedReference()
        if (rotatableReference) {
          e.preventDefault()
          useScene.getState().updateNode(rotatableReference.id, {
            rotation: [
              rotatableReference.rotation[0],
              steppedRotation(rotatableReference.rotation[1], 1),
              rotatableReference.rotation[2],
            ],
          })
          playRotationKeySFX()
          return
        }
        if (runRotationKey('r')) e.preventDefault()
      } else if (
        isToolKey(e.key, 'turnBack') &&
        !isVersionPreviewMode &&
        !isToolOwnedRotation() &&
        canRunGlobalRotationShortcut()
      ) {
        // Rotate selected node counter-clockwise
        // Multi-selection → group rotate, mirroring the R arm above.
        if (rotateGroupSelection(-1)) {
          e.preventDefault()
          return
        }
        const rotatableReference = getRotatableSelectedReference()
        if (rotatableReference) {
          e.preventDefault()
          useScene.getState().updateNode(rotatableReference.id, {
            rotation: [
              rotatableReference.rotation[0],
              steppedRotation(rotatableReference.rotation[1], -1),
              rotatableReference.rotation[2],
            ],
          })
          playRotationKeySFX()
          return
        }
        if (runRotationKey('t')) e.preventDefault()
      } else if ((e.key === 'e' || e.key === 'E') && !isVersionPreviewMode) {
        // E runs the kind's interaction or mechanism (doors and windows open and
        // close). Moved off R, which now flips the opening (side + π rotation).
        const selectedNodeIds = useViewer.getState().selection.selectedIds as AnyNodeId[]
        if (selectedNodeIds.length === 1) {
          const node = useScene.getState().nodes[selectedNodeIds[0]!]
          if (node && runNodeInteraction(node)) {
            // Registry-driven E interaction. Same shape as the R/T arms.
            e.preventDefault()
            sfxEmitter.emit('sfx:item-rotate')
          }
        }
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && !isVersionPreviewMode) {
        e.preventDefault()

        // Check for a selected reference (guide/scan) first
        const reference = getSelectedReference()
        if (reference) {
          sfxEmitter.emit('sfx:structure-delete')
          useScene.getState().deleteNode(reference.id)
          useEditor.getState().setSelectedReferenceId(null)
          return
        }

        if (deleteSelection(e.timeStamp)) {
          return
        }

        // Delete selected zone when no explicit element selection is active.
        const selectedZoneId = useViewer.getState().selection.zoneId
        if (selectedZoneId) {
          sfxEmitter.emit('sfx:structure-delete')
          useScene.getState().deleteNode(selectedZoneId as AnyNodeId)
          useViewer.getState().setSelection({ zoneId: null })
        }
      }
    }
    const handleKeyUp = (e: KeyboardEvent) => {
      if (e.defaultPrevented || !hasSceneKeyboardFocus()) {
        ctrlTapClean = false
        shiftTapClean = false
        return
      }
      if (e.key === 'Shift') {
        const wasClean = shiftTapClean
        shiftTapClean = false
        if (!wasClean) return
        if (blocksSnappingShortcut(e.target instanceof HTMLElement ? e.target : null)) {
          return
        }
        if (!canCycleSnappingModeShortcut()) return
        e.preventDefault()
        useEditor.getState().cycleSnappingMode()
        sfxEmitter.emit('sfx:grid-snap')
        return
      }
      if (e.key === 'Control' || e.key === 'Meta') {
        const wasClean = ctrlTapClean
        ctrlTapClean = false
        if (!wasClean) return
        if (blocksSnappingShortcut(e.target instanceof HTMLElement ? e.target : null)) {
          return
        }
        if (!canCycleSnappingModeShortcut()) return
        // Cycle the grid / measurement step (0.5 → 0.25 → 0.1 → 0.05).
        useEditor.getState().cycleGridSnapStep()
        sfxEmitter.emit('sfx:grid-snap')
        return
      }
    }

    // Capture-phase Ctrl/Cmd+G so browser "Find next" cannot steal the shortcut
    // before the editor bubble listener runs. `stopPropagation` here silences the
    // chord for every other capture listener (floorplan hotkeys, group move,
    // registry move overlay) — safe only because none of them claim Ctrl/Cmd+G.
    // `e.code` keeps it on the physical G key across keyboard layouts.
    const handleSessionGroupKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || !hasSceneKeyboardFocus()) return
      if (e.key !== 'Shift') shiftTapClean = false
      if (e.key !== 'Control' && e.key !== 'Meta') ctrlTapClean = false
      if (isTypingTarget(e.target)) {
        return
      }
      if (useDeleteConfirmation.getState().request) return
      if (isVersionPreviewMode) return
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return
      if (e.code !== 'KeyG') return

      e.preventDefault()
      e.stopPropagation()
      if (e.shiftKey) {
        ungroupCurrentSelection()
      } else {
        groupCurrentSelection()
      }
    }

    window.addEventListener('keydown', handleSessionGroupKeyDown, true)
    window.addEventListener('keydown', handleKeyDown)
    window.addEventListener('keyup', handleKeyUp)
    const unsubscribeWallKind = subscribeWallKindReset()
    return () => {
      unsubscribeWallKind()
      window.removeEventListener('keydown', handleSessionGroupKeyDown, true)
      window.removeEventListener('keydown', handleKeyDown)
      window.removeEventListener('keyup', handleKeyUp)
    }
  }, [disabled, isVersionPreviewMode])

  return null
}
