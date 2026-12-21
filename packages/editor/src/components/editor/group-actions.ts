import {
  type AnyNode,
  type AnyNodeId,
  bboxCornerAnchors,
  collectAlignmentAnchors,
  emitter,
  pauseSceneHistory,
  pauseSpaceDetection,
  resolveAlignment,
  resumeSceneHistory,
  resumeSpaceDetection,
  type SceneMaterialId,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
} from '@pascal-app/core'
import {
  commitViewportInput,
  isTypingTarget,
  markPerfAction,
  timeSpan,
  useViewer,
} from '@pascal-app/viewer'
import { Plane, Vector2, Vector3 } from 'three'
import { GROUP_MOVE_DRAG_LABEL } from '../../lib/contextual-help'
import { clientToPlan } from '../../lib/floorplan/plan-coords'
import { beginInput } from '../../lib/input-marks'
import { deleteSelectedSeparator, requestRoomDeletion } from '../../lib/room-structure-commands'
import { captureElementActionOrigin, completeElementAction } from '../../lib/room-zone-routing'
import {
  copySelectedNodesToEditorClipboard,
  duplicateNodesToLevel,
  getEditorClipboardSnapshot,
  type PasteRefusal,
  pasteSystemEditorClipboardToLevel,
} from '../../lib/scene-clipboard'
import { emitDeleteSFX, sfxEmitter } from '../../lib/sfx-bus'
import useAlignmentGuides from '../../store/use-alignment-guides'
import useDeleteConfirmation from '../../store/use-delete-confirmation'
import useEditor, {
  isAlignmentGuideActive,
  isBrushMode,
  isGridSnapActive,
  isMagneticSnapActive,
} from '../../store/use-editor'
import useFloorplanMode from '../../store/use-floorplan-mode'
import useInteractionScope from '../../store/use-interaction-scope'
import { useFloorplanGroupDrag } from '../editor-2d/floorplan-group-move'
import {
  beginGroupWallPush,
  classifyParticipant,
  collectParticipants,
  computeGroupBox,
  groupPlanBounds,
  levelFrame,
  planBoundsCenter,
  rotateGroupSnapshots,
  rotatePlanBounds,
  translateGroupPatches,
  type Vec2,
} from './group-transform-shared'
import { swallowNextClick } from './handles/use-handle-drag'
import { getEditorThreeContext } from './three-context-bridge'

// Whole-selection actions behind the group action menu (Move / Duplicate /
// Delete), shared by the 2D and 3D menus. The Move flow is a "pick-up": the
// selection rides the cursor (relative to where tracking starts, so nothing
// teleports) across BOTH surfaces — floor plan via the scene CTM, 3D via a
// ground-plane raycast through the bridged camera — until a click commits it
// as one undo step. Escape / right-click cancels.

const ALIGNMENT_THRESHOLD_M = 0.08
// Matches the keyboard Delete arm's accidental-bulk-delete guard.
const BULK_DELETE_THRESHOLD = 10

// Any non-empty selection can be picked up (the menus themselves gate on a
// multi-selection; Duplicate can legitimately land on a single cloned root).
function groupParticipantIds(): string[] {
  const { selectedIds, levelId } = useViewer.getState().selection
  if (selectedIds.length === 0) return []
  const nodes = useScene.getState().nodes
  return selectedIds.filter(
    (id) => classifyParticipant(nodes[id as AnyNodeId], levelId, nodes) !== null,
  )
}

/** True when the current selection is a group the pick-up move can carry. */
export function canGroupPickUp(): boolean {
  return groupParticipantIds().length > 0
}

/**
 * Pick up the current multi-selection: it follows the cursor (delta-relative)
 * until a click commits, mirroring the single-node `movingNode` flow. Returns
 * false when the selection holds no transformable participants.
 *
 * `scopeToSelection` drops the welded-neighbor endpoints, so connected walls
 * don't stretch along with the move. The
 * Duplicate flow needs this: its clones sit EXACTLY on the originals, so
 * junction coincidence would otherwise weld the originals into the pick-up
 * and drag them along with the copies.
 */
export function startGroupPickUp(
  opts: { onCancel?: () => void; positionAtCursor?: boolean; scopeToSelection?: boolean } = {},
): boolean {
  const { selectedIds, levelId } = useViewer.getState().selection
  const participantIds = groupParticipantIds()
  if (participantIds.length === 0) return false
  const nodes = useScene.getState().nodes
  const collected = collectParticipants(participantIds, nodes, levelId)
  // Mutable: mid-carry R/T rotates these snapshots in place.
  let starts = collected.starts
  let links = opts.scopeToSelection ? [] : collected.links
  if (starts.length === 0) return false
  const affectedIds: AnyNodeId[] = [...starts.map((s) => s.id), ...links.map((l) => l.id)]

  const { inverse: frameInv } = levelFrame(levelId)
  const restBox = computeGroupBox(participantIds)
  const startBounds = groupPlanBounds(starts, frameInv)
  if (!startBounds) return false
  // Mutable: mid-carry R/T re-seeds the footprint around the same pivot.
  let restBounds = startBounds
  let carriedRotation = 0
  // Rotation pivot for mid-carry R/T; stable across the whole pick-up.
  const restCenter = planBoundsCenter(restBounds)
  // Ground plane for the 3D surface: the meshes' base when available, floor
  // level otherwise. Placements live in the level frame, so both surfaces
  // resolve into it before measuring.
  const plane = new Plane(new Vector3(0, 1, 0), -(restBox?.min.y ?? 0))

  // Alignment candidates — everything outside the moving set; the group
  // aligns as one rigid footprint via its bbox corners + center.
  const movingIdSet = new Set<string>(affectedIds)
  const staticNodes: Record<string, AnyNode> = {}
  for (const [nid, n] of Object.entries(nodes)) {
    if (n && !movingIdSet.has(nid)) staticNodes[nid] = n
  }
  const candidates = collectAlignmentAnchors(staticNodes, '', levelId)
  let restAnchors = bboxCornerAnchors(
    'group-move',
    restBounds.minX,
    restBounds.minZ,
    restBounds.maxX,
    restBounds.maxZ,
  )

  // Cursor → level-frame plan point, whichever surface the pointer is over.
  const ndc = new Vector2()
  const resolvePlanPoint = (e: PointerEvent): Vec2 | null => {
    const three = getEditorThreeContext()
    if (three && e.target === three.domElement) {
      const rect = three.domElement.getBoundingClientRect()
      ndc.set(
        ((e.clientX - rect.left) / rect.width) * 2 - 1,
        -((e.clientY - rect.top) / rect.height) * 2 + 1,
      )
      three.raycaster.setFromCamera(ndc, three.camera)
      const hit = new Vector3()
      if (!three.raycaster.ray.intersectPlane(plane, hit)) return null
      const local = hit.applyMatrix4(frameInv)
      return [local.x, local.z]
    }
    // Anywhere inside the floor-plan viewport counts (the scene `<g>` only
    // covers painted elements, so bounds-test the owning SVG).
    const sceneEl = document.querySelector('g[data-floorplan-scene]') as SVGGElement | null
    const svg = sceneEl?.ownerSVGElement
    if (!svg) return null
    const rect = svg.getBoundingClientRect()
    if (
      e.clientX < rect.left ||
      e.clientX > rect.right ||
      e.clientY < rect.top ||
      e.clientY > rect.bottom
    ) {
      return null
    }
    const plan = clientToPlan(e.clientX, e.clientY)
    return plan ? [plan[0], plan[1]] : null
  }

  let startPlan: Vec2 | null = null
  let lastDelta: Vec2 | null = null

  for (const id of affectedIds) {
    useLiveTransforms.getState().clear(id)
  }
  sfxEmitter.emit('sfx:item-pick')
  pauseSceneHistory(useScene)
  useInteractionScope.getState().begin({
    kind: 'handle-drag',
    nodeId: (participantIds[0] ?? '') as AnyNodeId,
    handle: GROUP_MOVE_DRAG_LABEL,
  })
  document.body.style.cursor = 'grabbing'
  // Walls alone move as their push arrows do; copies (paste, duplicate) are
  // carried rigidly, joined to nothing yet.
  const push = opts.scopeToSelection ? null : beginGroupWallPush(starts, levelId)

  const applyMove = (e: PointerEvent) => {
    const plan = resolvePlanPoint(e)
    if (!plan) return
    // Ordinary moves are delta-relative so the group never teleports. A
    // pasted selection instead arrives centered under the cursor.
    if (!opts.positionAtCursor && !startPlan) {
      startPlan = plan
      return
    }
    const step = useEditor.getState().gridSnapStep
    const snap = isGridSnapActive() && step > 0
    const rawDx = opts.positionAtCursor ? plan[0] - restCenter[0] : plan[0] - startPlan![0]
    const rawDz = opts.positionAtCursor ? plan[1] - restCenter[1] : plan[1] - startPlan![1]
    let dx = snap ? Math.round(rawDx / step) * step : rawDx
    let dz = snap ? Math.round(rawDz / step) * step : rawDz

    // Pushed walls don't move as one footprint, so they have no box to align.
    if (!push && isAlignmentGuideActive() && candidates.length > 0 && restAnchors.length > 0) {
      const result = resolveAlignment({
        moving: restAnchors.map((a) => ({ ...a, x: a.x + dx, z: a.z + dz })),
        candidates,
        threshold: ALIGNMENT_THRESHOLD_M,
      })
      if (result.snap && isMagneticSnapActive()) {
        dx += result.snap.dx
        dz += result.snap.dz
      }
      useAlignmentGuides.getState().set(result.guides)
    } else {
      useAlignmentGuides.getState().clear()
    }

    applyDelta(dx, dz)
  }

  const applyDelta = (dx: number, dz: number) => {
    if (!lastDelta || lastDelta[0] !== dx || lastDelta[1] !== dz) {
      sfxEmitter.emit('sfx:grid-snap')
      lastDelta = [dx, dz]
    }
    if (push) {
      push.preview([dx, dz])
      return
    }

    const entries = translateGroupPatches(starts, links, dx, dz)
    const patchById = new Map(entries)
    const liveTransforms = useLiveTransforms.getState()
    for (const start of starts) {
      if (start.kind === 'scalar') {
        const patch = patchById.get(start.id)
        if (patch) {
          liveTransforms.set(start.id, {
            position: patch.position as [number, number, number],
            rotation: start.rotation,
          })
        }
      }
      useScene.getState().markDirty(start.id)
    }
    for (const l of links) {
      useScene.getState().markDirty(l.id)
    }
    useLiveNodeOverrides.getState().setMany(entries)
    useFloorplanGroupDrag.getState().set([dx, dz])
  }

  // Mid-carry R/T: rotate the SNAPSHOTS around the rest pivot and re-apply
  // the current delta — the carried group turns exactly like the idle
  // keyboard rotate, and the placement stays a single updateNodes.
  const rotateCarried = (direction: 1 | -1) => {
    // Pushed walls keep their bearing: there is nothing to turn.
    if (push) return
    const pivot = { x: restCenter[0], z: restCenter[1] }
    const delta = -direction * (Math.PI / 4)
    const rotated = rotateGroupSnapshots(starts, links, pivot, delta)
    starts = rotated.starts
    links = rotated.links
    carriedRotation += delta
    restBounds = rotatePlanBounds(startBounds, pivot, carriedRotation)
    restAnchors = bboxCornerAnchors(
      'group-move',
      restBounds.minX,
      restBounds.minZ,
      restBounds.maxX,
      restBounds.maxZ,
    )
    sfxEmitter.emit('sfx:item-rotate')
    applyDelta(lastDelta?.[0] ?? 0, lastDelta?.[1] ?? 0)
  }

  const clearLivePreviews = () => {
    push?.cancel()
    const overrides = useLiveNodeOverrides.getState()
    const liveTransforms = useLiveTransforms.getState()
    for (const id of affectedIds) {
      overrides.clear(id)
      liveTransforms.clear(id)
      useScene.getState().markDirty(id)
    }
  }

  const removeListeners = () => {
    window.removeEventListener('pointermove', onMove)
    window.removeEventListener('pointerdown', onPointerDown, true)
    window.removeEventListener('pointerup', onPointerUp, true)
    window.removeEventListener('keydown', onKeyDown, true)
    window.removeEventListener('contextmenu', onContextMenu, true)
  }

  // History resume pairs one-to-one with the pause above, on the commit and
  // cancel paths only.
  const teardown = () => {
    removeListeners()
    if (document.body.style.cursor === 'grabbing') document.body.style.cursor = ''
    useAlignmentGuides.getState().clear()
    useInteractionScope
      .getState()
      .endIf((sc) => sc.kind === 'handle-drag' && sc.handle === GROUP_MOVE_DRAG_LABEL)
    useFloorplanGroupDrag.getState().set(null)
  }

  const commit = () => {
    swallowNextClick()
    sfxEmitter.emit('sfx:item-place')
    if (push) {
      resumeSceneHistory(useScene)
      push.commit()
      teardown()
      return
    }
    const overrides = useLiveNodeOverrides.getState()
    const updates: { id: AnyNodeId; data: Partial<AnyNode> }[] = []
    for (const id of affectedIds) {
      const patch = overrides.get(id)
      if (patch) updates.push({ id, data: patch as Partial<AnyNode> })
    }
    // Group transforms move existing structure rigidly — the wall-driven room
    // auto-detection must not re-create floors/ceilings for the walls' new
    // positions (that belongs to wall building/editing). Paused around the
    // commit; the sync rolls its baseline forward for paused changes.
    pauseSpaceDetection()
    resumeSceneHistory(useScene)
    if (updates.length > 0) useScene.getState().updateNodes(updates)
    resumeSpaceDetection()
    clearLivePreviews()
    teardown()
  }

  const cancel = () => {
    clearLivePreviews()
    resumeSceneHistory(useScene)
    teardown()
    opts.onCancel?.()
  }

  const onMove = (e: PointerEvent) => {
    applyMove(e)
  }

  // Capture phase: commit before the press reaches selection / tools, so the
  // drop click can't also select whatever lands under the cursor.
  // The placement gesture: the press over a tracked surface is claimed in
  // capture phase and the commit runs on ITS pointerup, also claimed — the
  // canvas never sees either, so `use-node-events` cannot synthesize a
  // selection click from the release (which would re-select whatever sits
  // under the cursor and break the multi-selection).
  let commitPointerId: number | null = null

  const onPointerDown = (e: PointerEvent) => {
    if (e.button === 2) {
      e.preventDefault()
      e.stopPropagation()
      cancel()
      return
    }
    if (e.button !== 0) return
    // Only a press over a tracked surface commits; a click on side panels or
    // the toolbar keeps the pick-up alive.
    if (!resolvePlanPoint(e)) return
    if (opts.positionAtCursor && !lastDelta) applyMove(e)
    e.preventDefault()
    e.stopPropagation()
    commitPointerId = e.pointerId
  }

  const onPointerUp = (e: PointerEvent) => {
    if (commitPointerId === null || e.pointerId !== commitPointerId) return
    commitPointerId = null
    // Raise `inputDragging` through this event's dispatch so the canvas's
    // use-node-events suppresses the selection click it synthesizes on every
    // pointerup (stopPropagation would also break the window bubble
    // listeners that clear the box-select pointer suppression).
    useViewer.getState().setInputDragging(true)
    setTimeout(() => useViewer.getState().setInputDragging(false), 0)
    commit()
  }

  const onKeyDown = (e: KeyboardEvent) => {
    if (isTypingTarget(e.target)) return
    const key = e.key.toLowerCase()
    if ((e.metaKey || e.ctrlKey) && (key === 'c' || key === 'v' || key === 'x')) {
      // A clipboard chord replaces the current carry. Let the global keyboard
      // arm receive the same event after this cancellation. Capture C/X first:
      // pasted or duplicated carries delete their transient selection while
      // cancelling, so the global arm would otherwise see nothing.
      if (key === 'c' || key === 'x') {
        copySelectedNodesToEditorClipboard()
      }
      cancel()
      return
    }
    if ((key === 'r' || key === 't') && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
      e.preventDefault()
      e.stopPropagation()
      rotateCarried(key === 'r' ? 1 : -1)
      return
    }
    if (e.key === 'Delete' || e.key === 'Backspace') {
      // Deleting mid-carry: put the group down first (revert), then let the
      // global Delete arm remove the selection — no dangling carry. The
      // duplicate flow's onCancel already discards the clones instead.
      cancel()
      return
    }
    if (e.key !== 'Escape') return
    e.preventDefault()
    e.stopPropagation()
    cancel()
  }

  const onContextMenu = (e: Event) => {
    e.preventDefault()
    e.stopPropagation()
  }

  window.addEventListener('pointermove', onMove)
  window.addEventListener('pointerdown', onPointerDown, true)
  window.addEventListener('pointerup', onPointerUp, true)
  window.addEventListener('keydown', onKeyDown, true)
  window.addEventListener('contextmenu', onContextMenu, true)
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
  )
  if (!result || result.pastedIds.length === 0) return false
  sfxEmitter.emit('sfx:item-pick')
  startGroupPickUp({
    scopeToSelection: true,
    onCancel: () => {
      useScene.getState().deleteNodes(result.pastedIds)
      useViewer.getState().setSelection({ selectedIds: [] })
    },
  })
  return true
}

function sceneReferencesMaterial(materialId: string) {
  const reference = `scene:${materialId}`
  const containsReference = (value: unknown): boolean => {
    if (value === reference) return true
    if (Array.isArray(value)) return value.some(containsReference)
    if (value && typeof value === 'object') {
      return Object.values(value).some(containsReference)
    }
    return false
  }
  return Object.values(useScene.getState().nodes).some(containsReference)
}

function removeUnusedPasteMaterials(materialIds: SceneMaterialId[]) {
  for (const materialId of materialIds) {
    if (!sceneReferencesMaterial(materialId)) {
      useScene.getState().removeSceneMaterial(materialId)
    }
  }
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
  const activeScope = useInteractionScope.getState().scope
  if (activeScope.kind === 'placing' || activeScope.kind === 'moving') {
    emitter.emit('tool:cancel')
  }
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
    result = await pasteSystemEditorClipboardToLevel(targetLevelId)
  } finally {
    pastePending = false
  }
  if (result?.refusal) {
    useFloorplanMode
      .getState()
      .showNotice(refusedObjectsNotice(result.refusedIds.length, result.refusal))
  }
  if (!result || result.pastedIds.length === 0) return false

  const discardPaste = () => {
    useScene.getState().deleteNodes(result.pastedIds)
    removeUnusedPasteMaterials(result.createdMaterialIds)
    useViewer.getState().setSelection({ selectedIds: [] })
  }
  if (result.pastedIds.length === 1) {
    const rootId = result.pastedIds[0]!
    const root = useScene.getState().nodes[rootId]
    if (root?.type === 'door' || root?.type === 'window') {
      const metadata =
        root.metadata && typeof root.metadata === 'object' && !Array.isArray(root.metadata)
          ? (root.metadata as Record<string, unknown>)
          : {}
      const draft = { ...root, metadata: { ...metadata, isNew: true } }
      useScene.getState().updateNode(rootId, { metadata: draft.metadata })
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
        removeUnusedPasteMaterials(result.createdMaterialIds)
      })
      useEditor.getState().setMovingNode(draft)
      sfxEmitter.emit('sfx:item-pick')
      return true
    }
  }

  const started = startGroupPickUp({
    positionAtCursor: true,
    scopeToSelection: true,
    onCancel: discardPaste,
  })
  if (!started) sfxEmitter.emit('sfx:item-place')
  return true
}

/**
 * Cut uses the same cross-tab clipboard payload as Copy, then removes exactly
 * the copied roots. Promoted subtree selections (such as all modules in one
 * cabinet run) therefore remove the same root that Paste will recreate.
 */
export function cutSelectionToEditorClipboard(): boolean {
  if (!copySelectedNodesToEditorClipboard()) return false
  const payload = getEditorClipboardSnapshot()
  if (!payload || payload.rootIds.length === 0) return false

  if (payload.rootIds.length === 1) {
    emitDeleteSFX(useScene.getState().nodes[payload.rootIds[0]!]?.type)
  } else {
    sfxEmitter.emit('sfx:structure-delete')
  }
  useScene.getState().deleteNodes(payload.rootIds)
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
    timeSpan('store-commit', () => useScene.getState().deleteNodes(selectedIds))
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
