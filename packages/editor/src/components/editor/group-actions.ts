import {
  type AnyNodeId,
  groupParticipants,
  hasNativeTrait,
  runSceneHistoryDraftWrite,
  useScene,
} from '@pascal-app/core'
import { commitViewportInput, markPerfAction, timeSpan, useViewer } from '@pascal-app/viewer'
import type { CarriedCopies } from '../../lib/carried-copies'
import { GROUP_MOVE_DRAG_LABEL } from '../../lib/contextual-help'
import { deleteByHand } from '../../lib/edit-consent'
import { clientToPlan } from '../../lib/floorplan/plan-coords'
import { endStandingEdits } from '../../lib/gesture-lifecycle'
import { holdPress, turnKey, viewOf } from '../../lib/held-press'
import { putAway } from '../../lib/in-hand'
import { beginInput } from '../../lib/input-marks'
import { deleteSelectedSeparator, requestRoomDeletion } from '../../lib/room-structure-commands'
import { captureElementActionOrigin, completeElementAction } from '../../lib/room-zone-routing'
import {
  clipboardSourceIds,
  copySelectedNodesToEditorClipboard,
  duplicateNodesToLevel,
  type PasteRefusal,
  pasteSystemEditorClipboardToLevel,
} from '../../lib/scene-clipboard'
import { emitDeleteSFX, sfxEmitter } from '../../lib/sfx-bus'
import useDeleteConfirmation from '../../store/use-delete-confirmation'
import useEditor, { isBrushMode } from '../../store/use-editor'
import useFloorplanMode from '../../store/use-floorplan-mode'
import useInteractionScope from '../../store/use-interaction-scope'
import { beginGroupSession } from './group-session'
import { carryPlane, levelFrame, type Vec2 } from './group-transform-shared'
import { getEditorThreeContext } from './three-context-bridge'

// Whole-selection actions behind the group action menu (Move / Duplicate / Delete), shared by
// the 2D and 3D menus.

// Matches the keyboard Delete arm's accidental-bulk-delete guard.
const BULK_DELETE_THRESHOLD = 10

// Any non-empty selection can be picked up (the menus themselves gate on a
// multi-selection; Duplicate can legitimately land on a single cloned root).
function groupParticipantIds(): string[] {
  const { selectedIds, levelId } = useViewer.getState().selection
  return groupParticipants(selectedIds, levelId, useScene.getState().nodes)
}

/** True when the current selection is a group the pick-up move can carry. */
export function canGroupPickUp(): boolean {
  return groupParticipantIds().length > 0
}

/**
 * Pick up the current selection: it follows the pointer over the plan and the 3D view until a click
 * puts it down. `grabbed` by its own body, it goes from where it stands. Escape or a right click puts it back. Returns false when
 * nothing in the selection can be carried.
 *
 * `copies` are put down with the click, or called off, taken away again.
 */
export function startGroupPickUp(
  opts: { grabbed?: boolean; copies?: CarriedCopies } = {},
): boolean {
  const { levelId } = useViewer.getState().selection
  const ids = groupParticipantIds()
  if (!ids.length) return false
  endStandingEdits()
  const { inverse } = levelFrame(levelId)
  const carriedTo = carryPlane(ids)

  /** The pointer on the level's plan, whichever view it is over; null over anything else. */
  const planPoint = (e: PointerEvent): Vec2 | null => {
    // A panel may lie over the plan.
    if (viewOf(e.target) === null) return null
    const three = getEditorThreeContext()
    if (three && e.target === three.domElement) {
      const hit = carriedTo(e.clientX, e.clientY)
      if (!hit) return null
      hit.applyMatrix4(inverse)
      return [hit.x, hit.z]
    }
    // Anywhere inside the plan counts (the scene `<g>` only covers what is painted).
    const svg = (document.querySelector('g[data-floorplan-scene]') as SVGGElement | null)
      ?.ownerSVGElement
    const rect = svg?.getBoundingClientRect()
    if (
      !rect ||
      e.clientX < rect.left ||
      e.clientX > rect.right ||
      e.clientY < rect.top ||
      e.clientY > rect.bottom
    )
      return null
    const plan = clientToPlan(e.clientX, e.clientY)
    return plan ? [plan[0], plan[1]] : null
  }

  // From a button or the keyboard it comes centred under the pointer; grabbed by its own body it
  // goes by how far that travels.
  let from: Vec2 | null = null
  const session = beginGroupSession({
    ids,
    levelId,
    label: GROUP_MOVE_DRAG_LABEL,
    copies: opts.copies,
    onEnd: (cancelled) => {
      held.end()
      if (document.body.style.cursor === 'grabbing') document.body.style.cursor = ''
      if (cancelled && opts.copies) useViewer.getState().setSelection({ selectedIds: [] })
    },
  })
  if (!session) return false
  if (!opts.grabbed) from = session.pivot
  document.body.style.cursor = 'grabbing'
  const held = holdPress({
    press: null,
    // On a panel or the toolbar it stays in hand.
    takes: (event) => !!planPoint(event),
    onMove: (event) => {
      const to = planPoint(event)
      if (!to) return
      from ??= to
      if (from !== to) session.carry([to[0] - from[0], to[1] - from[1]], to)
    },
    onRelease: () => {
      session.drop()
      if (session.active) return 'carry'
    },
    onCancel: (reason) => session.cancel(reason),
    onKey: (event) => {
      const key = event.key.toLowerCase()
      if ((event.metaKey || event.ctrlKey) && (key === 'c' || key === 'v' || key === 'x')) {
        // The clipboard takes over, and hears the same key next. Copied first: copies in hand are
        // gone once they are called off.
        if (key !== 'v') copySelectedNodesToEditorClipboard()
        held.cancel()
        return false
      }
      const turned = turnKey(event)
      if (turned) session.turnStep(turned)
      // Put back first; the key then deletes what is selected.
      else if (event.key === 'Delete' || event.key === 'Backspace') held.cancel()
      return !!turned
    },
  })
  return true
}

/**
 * Duplicate the whole selection (subtrees + id remap via the clipboard
 * pipeline, without touching the clipboard), select the clones, and pick
 * them up so the next click places them. Cancelling the pick-up removes the
 * clones again.
 */
export function duplicateSelectionAndPickUp(): boolean {
  const { selectedIds, levelId } = useViewer.getState().selection
  if (selectedIds.length < 2) return false
  const result = duplicateNodesToLevel(
    selectedIds as AnyNodeId[],
    (levelId ?? undefined) as AnyNodeId | undefined,
    true,
  )
  if (!result?.carried || result.pastedIds.length === 0) return false
  sfxEmitter.emit('sfx:item-pick')
  // What no pointer can carry is put down where it is.
  if (!startGroupPickUp({ copies: result.carried })) result.carried.place()
  return true
}

const REFUSED_PASTE_REASONS: Record<PasteRefusal, [one: string, many: string]> = {
  'no-access': [
    'you no longer have access to the project it came from.',
    'you no longer have access to the project they came from.',
  ],
  'no-copies': [
    'this version is not available to copy from the source project.',
    'these versions are not available to copy from the source project.',
  ],
  failed: ["it couldn't be copied. Try again.", "they couldn't be copied. Try again."],
}

/** Why scripted objects were left out of a paste, or of a build loaded from a file. */
export function refusedObjectsNotice(
  count: number,
  refusal: PasteRefusal,
  action: 'pasted' | 'loaded' = 'pasted',
) {
  const [one, many] = REFUSED_PASTE_REASONS[refusal]
  return count === 1
    ? `1 object wasn't ${action}: ${one}`
    : `${count} objects weren't ${action}: ${many}`
}

let pastePending = false

/**
 * Paste the Pascal scene payload from the browser clipboard onto the active
 * level, then carry the clones under the cursor until click-to-place. Escape
 * removes the uncommitted clones and any scene materials imported with them.
 */
export async function pasteSelectionAndPickUp(targetLevelId?: AnyNodeId): Promise<boolean> {
  if (pastePending) return false
  putAway()
  // Paint and sculpt hold their scope for the whole *mode*, so a pick-up would
  // `begin({kind: 'handle-drag'})` over it — scopes are single-owner, so the brush
  // would stay armed and painting while the editor believed a group move was
  // running, and the mode's own release would then end someone else's scope.
  // ⌘V is reachable from either mode (it reads the clipboard, not the selection,
  // which is why clearing the selection on mode entry does not cover it), so drop
  // the brush first: carrying clones is the newer intent, and unlike the cancels
  // above there is nothing to abandon.
  if (isBrushMode(useEditor.getState().mode)) useEditor.getState().setMode('select')

  pastePending = true
  let result: Awaited<ReturnType<typeof pasteSystemEditorClipboardToLevel>>
  try {
    result = await pasteSystemEditorClipboardToLevel(targetLevelId, true)
  } finally {
    pastePending = false
  }
  if (result?.refusal) {
    useFloorplanMode
      .getState()
      .showNotice(refusedObjectsNotice(result.refusedIds.length, result.refusal))
  }
  if (!result?.carried || result.pastedIds.length === 0) return false

  if (result.pastedIds.length === 1) {
    const rootId = result.pastedIds[0]!
    const root = useScene.getState().nodes[rootId]
    if (hasNativeTrait(root, 'wallCut')) {
      const metadata =
        root.metadata && typeof root.metadata === 'object' && !Array.isArray(root.metadata)
          ? (root.metadata as Record<string, unknown>)
          : {}
      const draft = { ...root, metadata: { ...metadata, isNew: true, keepsHeight: true } }
      runSceneHistoryDraftWrite(() =>
        useScene.getState().updateNode(rootId, { metadata: draft.metadata }),
      )
      useViewer.getState().setSelection({ selectedIds: [] })
      const unsubscribe = useInteractionScope.subscribe((state, previous) => {
        const previousOwnsDraft =
          (previous.scope.kind === 'placing' || previous.scope.kind === 'moving') &&
          previous.scope.nodeId === rootId
        const currentOwnsDraft =
          (state.scope.kind === 'placing' || state.scope.kind === 'moving') &&
          state.scope.nodeId === rootId
        if (!previousOwnsDraft || currentOwnsDraft) return
        unsubscribe()
        const left = useScene.getState().nodes[rootId]?.metadata as { isNew?: boolean } | undefined
        if (left?.isNew) result.carried?.discard()
        else result.carried?.release()
      })
      useEditor.getState().setMovingNode(draft)
      const { scope } = useInteractionScope.getState()
      if (!('nodeId' in scope) || scope.nodeId !== rootId) {
        unsubscribe()
        result.carried.discard()
        return false
      }
      sfxEmitter.emit('sfx:item-pick')
      return true
    }
  }

  if (!startGroupPickUp({ copies: result.carried })) {
    result.carried.place()
    sfxEmitter.emit('sfx:item-place')
  }
  return true
}

/**
 * Cut uses the same cross-tab clipboard payload as Copy, then removes exactly
 * the copied roots. Promoted subtree selections (such as all modules in one
 * cabinet run) therefore remove the same root that Paste will recreate.
 */
export function cutSelectionToEditorClipboard(): boolean {
  if (!copySelectedNodesToEditorClipboard()) return false
  const sourceIds = clipboardSourceIds()
  if (sourceIds.length === 0) return false

  if (sourceIds.length === 1) {
    emitDeleteSFX(useScene.getState().nodes[sourceIds[0]!]?.type)
  } else {
    sfxEmitter.emit('sfx:structure-delete')
  }
  deleteByHand(sourceIds)
  useViewer.getState().setSelection({ selectedIds: [] })
  return true
}

/**
 * Delete every selected node — same semantics as the keyboard Delete arm,
 * including the accidental-bulk-delete confirm.
 */
export function deleteSelection(eventTimeStamp?: number): boolean {
  const selectedIds = useViewer.getState().selection.selectedIds as AnyNodeId[]
  if (selectedIds.length === 0) {
    const room = useEditor.getState().room
    if (!room) return false
    requestRoomDeletion(room.zoneId)
    return true
  }
  // A drilled piece of a room (a wall, a separator, its ceiling) deleted: back to the room.
  const origin = captureElementActionOrigin(selectedIds)
  if (selectedIds.length === 1 && useScene.getState().nodes[selectedIds[0]!]?.type === 'separator')
    return deleteSelectedSeparator(selectedIds[0]!, origin)

  // `stamp` is the event that asked for the delete, when it is the one committing it: a
  // confirmed bulk delete is timed from the confirming click, not from the key before it.
  const commitDelete = (stamp?: number) => {
    const detail =
      selectedIds.length === 1
        ? (useScene.getState().nodes[selectedIds[0]!]?.type ?? selectedIds[0]!)
        : String(selectedIds.length)
    markPerfAction('delete', detail)
    const input = beginInput('delete', stamp)
    if (selectedIds.length === 1) {
      emitDeleteSFX(useScene.getState().nodes[selectedIds[0]!]?.type)
    } else {
      sfxEmitter.emit('sfx:structure-delete')
    }
    timeSpan('store-commit', () => deleteByHand(selectedIds))
    commitViewportInput(input)
    useViewer.getState().setSelection({ selectedIds: [] })
    completeElementAction(origin)
  }

  if (selectedIds.length >= BULK_DELETE_THRESHOLD) {
    useDeleteConfirmation.getState().requestConfirmation({
      count: selectedIds.length,
      onConfirm: () => commitDelete(),
    })
    return true
  }

  commitDelete(eventTimeStamp)
  return true
}
