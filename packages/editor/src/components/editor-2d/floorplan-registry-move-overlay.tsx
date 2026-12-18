'use client'

import {
  type AlignmentAnchor,
  type AnyNode,
  type AnyNodeId,
  bboxAnchors,
  bboxCornerAnchors,
  beginSceneHistoryDraft,
  beginSceneHistoryPauseSession,
  cascadeDirty,
  collectDescendants,
  createSceneApi,
  emitter,
  type FloorplanMoveTargetSession,
  type GroupMoveSnapResult,
  getEffectiveNode,
  type MovableConfig,
  nodeRegistry,
  type PlanBindingSnapResult,
  runAsSingleSceneHistoryStep,
  runSceneHistoryDraftWrite,
  sceneHistoryDraftRevertUpdates,
  settleSceneHistoryDrafts,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
} from '@pascal-app/core'
import { nodeLevelFrame } from '@pascal-app/core/procedural-items'
import { isTypingTarget, useViewer } from '@pascal-app/viewer'
import { useEffect, useMemo } from 'react'
import { startFloorplanGesture } from '../../lib/floorplan-gesture'
import { commitFreshPlacementSubtree } from '../../lib/fresh-planar-placement'
import { isHistoryShortcut } from '../../lib/history'
import {
  buildIntentPlanCommitPatch,
  publishIntentPlanSnap,
  resolveIntentPlanMoveSnap,
} from '../../lib/intent-plan-move'
import { isFreshPlacementMetadata, stripPlacementMetadataFlags } from '../../lib/placement-metadata'
import { resolvePrioritizedPlanarCursorPosition } from '../../lib/planar-cursor-placement'
import {
  resolveAttachmentPreviewRotation,
  rigidPlanSvgTransform,
} from '../../lib/rigid-plan-svg-transform'
import { movementSfxStepKey } from '../../lib/sfx/movement-tick'
import { sfxEmitter } from '../../lib/sfx-bus'
import { surfaceAttachmentId } from '../../lib/surface-attachment'
import { resolveAlignmentForFloorplanView } from '../../lib/world-grid-snap'
import useAlignmentGuides from '../../store/use-alignment-guides'
import useEditor, {
  isAlignmentGuideActive,
  isGridSnapActive,
  isMagneticSnapActive,
} from '../../store/use-editor'
import useInteractionScope, {
  isInteractionSubtreeDraft,
  useMovingNode,
} from '../../store/use-interaction-scope'
import usePlacementPreview from '../../store/use-placement-preview'
import { useWallMoveGhosts } from '../../store/use-wall-move-ghosts'

// Figma-style alignment snap threshold. Meters in world space; 8cm gives
// a comfortable "magnetic" pull at default zoom without fighting the
// grid snap. Held fixed for v1 — a future revision can scale this with
// the SVG's units-per-pixel so the feel stays constant across zoom.
const ALIGNMENT_THRESHOLD_M = 0.08

/**
 * Cursor-driven placement for registered kinds in the floor plan.
 *
 * Activates when `useEditor.movingNode` is set to a node whose kind is
 * registered with `def.floorplan`. Two dispatch paths:
 *
 *   1. **`def.floorplanMoveTarget` present** (door / window / item):
 *      kind-specific 2D move handler with wall / ceiling / slab
 *      anchor logic. Pointer events feed `session.apply` which writes
 *      directly to `useScene`; pointer-up does the single-undo dance
 *      (revert→resume→re-apply) if `canCommit()` is true.
 *   2. **Fallback — generic free-floating translate**: imperatively
 *      translates the rendered SVG entry on pointer-move, commits via
 *      `updateNode` on pointer-up. Used by shelf / spawn / fence /
 *      etc. whose move is "translate position on X/Z plane".
 *
 * Lives outside the `floorplan-panel.tsx` monolith. Coordinate
 * conversion routes through the scene `<g>`'s `getScreenCTM` so
 * cursor → meters accounts for pan / zoom / building rotation.
 */
export function FloorplanRegistryMoveOverlay() {
  const source = useMovingNode()
  const movingNode = useMemo(
    () =>
      source && isInteractionSubtreeDraft(source.id)
        ? (useScene.getState().nodes[source.id] ?? source)
        : source,
    [source],
  )
  const setMovingNode = useEditor((s) => s.setMovingNode)
  const setMovingNodeOrigin = useEditor((s) => s.setMovingNodeOrigin)

  const def = movingNode ? nodeRegistry.get(movingNode.type) : null
  const isActive = !!movingNode && !!def?.floorplan && !def.placement
  const hasMoveTarget = !!def?.floorplanMoveTarget

  useEffect(() => {
    if (!isActive || !movingNode) return

    const scene = document.querySelector('[data-floorplan-scene]') as SVGGElement | null
    if (!scene) return

    const toMeters = (clientX: number, clientY: number): [number, number] | null => {
      const svg = scene.ownerSVGElement
      if (!svg) return null
      const ctm = scene.getScreenCTM()
      if (!ctm) return null
      const pt = svg.createSVGPoint()
      pt.x = clientX
      pt.y = clientY
      const m = pt.matrixTransform(ctm.inverse())
      return [m.x, m.y]
    }

    const isPointerOverFloorplanScene = (event: PointerEvent): boolean => {
      // View controls overlap the SVG viewport; clicking one must not place the draft.
      if (
        (event.target as Element | null)?.closest?.(
          'button, input, select, textarea, [role="button"]',
        )
      )
        return false
      const { clientX, clientY } = event
      // The scene's `<g>` only covers painted SVG elements, so hovers over
      // empty grid background often target the parent SVG. Bounds keep the
      // cursor active anywhere inside the floor-plan viewport.
      const svg = scene.ownerSVGElement
      if (!svg) return false
      const rect = svg.getBoundingClientRect()
      return (
        clientX >= rect.left &&
        clientX <= rect.right &&
        clientY >= rect.top &&
        clientY <= rect.bottom
      )
    }

    const ownsSubtree = useInteractionScope.getState().adoptSubtree(movingNode.id)

    // ── Path 1 — kind-owned `floorplanMoveTarget` ───────────────────
    if (hasMoveTarget && def?.floorplanMoveTarget) {
      const sceneNodes = useScene.getState().nodes
      const session = startFloorplanGesture(
        (sceneApi) =>
          (
            def.floorplanMoveTarget as (a: {
              node: AnyNode
              nodes: Record<AnyNodeId, AnyNode>
              sceneApi: ReturnType<typeof createSceneApi>
            }) => FloorplanMoveTargetSession
          )({ node: movingNode, nodes: sceneNodes, sceneApi }),
        movingNode.id,
      )

      const initialAffectedIds = session.affectedIds.filter((id) => sceneNodes[id])

      // History is paused only around this overlay's own writes (`ownWrite`): every affected
      // node is a carried draft (core's history-drafts), so writes others make mid-move record
      // as their own steps and space detection reconciles them. The drop writes through a
      // session keyed by the moving node, which the 3D mover shares in split view.
      const draftEnds = initialAffectedIds.map((id) =>
        beginSceneHistoryDraft(
          id,
          isFreshPlacementMetadata(sceneNodes[id]!.metadata) ? null : sceneNodes[id]!,
        ),
      )
      let historyPaused = true
      const endDrafts = () => {
        for (const end of draftEnds) end()
        historyPaused = false
      }
      const ownWrite = runSceneHistoryDraftWrite
      // Puts back only the fields this move wrote and still holds; a rename or any other write
      // someone made mid-move stays.
      // The drop ends the carry: a transient marker (the 3D mover's, in split view) goes even
      // when someone else edited the metadata meanwhile and the move no longer holds it.
      const endTransientMarkers = () => {
        const nodes = useScene.getState().nodes
        const updates = session.affectedIds.flatMap((id) => {
          const metadata = nodes[id]?.metadata as Record<string, unknown> | undefined
          if (!metadata?.isTransient) return []
          const { isTransient: _transient, ...rest } = metadata
          return [{ id, data: { metadata: rest } }]
        })
        if (updates.length > 0) useScene.getState().updateNodes(updates)
      }
      const revertOwnWrites = () =>
        ownWrite(() => {
          const updates = sceneHistoryDraftRevertUpdates(session.affectedIds)
          if (updates.length > 0) useScene.getState().updateNodes(updates)
        })
      const recordDrop = (write: () => void) => {
        const drop = beginSceneHistoryPauseSession(useScene, { gesture: movingNode.id })
        try {
          // The move's write and its transient cleanup are one undo entry and one commit.
          drop.commitStep(() => runAsSingleSceneHistoryStep(useScene, write))
          // Only a successful drop ends ownership; a rejected write can still be retried.
          settleSceneHistoryDrafts(session.affectedIds)
          endDrafts()
        } finally {
          drop.end()
        }
      }

      const clearLivePreviews = () => {
        const liveTransforms = useLiveTransforms.getState()
        const liveOverrides = useLiveNodeOverrides.getState()
        const scene = useScene.getState()
        for (const id of session.affectedIds) {
          liveTransforms.clear(id)
          liveOverrides.clear(id)
          const api = createSceneApi(useScene)
          for (const dirtyId of new Set([
            ...cascadeDirty(id, { scene: api }),
            ...collectDescendants(id, { scene: api }),
          ]))
            scene.markDirty(dirtyId)
        }
      }

      // The registry action menu's Move button portals to `document.body`,
      // so the trigger click's pointer-up happens OUTSIDE the floor-plan
      // scene and never reaches `onPointerUp` here. That means: the very
      // first window-pointer-up the overlay sees is the user's intended
      // commit click. No "click-to-enter" gesture to detect — the older
      // flow used an orange "Move" dot rendered inside the slab itself,
      // where the trigger click DID hit the overlay's listener and had
      // to be consumed. That legacy flow is gone in the registry layer;
      // all entries use the action menu now.
      let hasMovedSinceStart = false
      // Last resolved position of the moved node — drives the move "tick" SFX.
      // Parity with the 3D move, which emits on any change of the resolved
      // position (every snapping mode, not only grid).
      let lastSnapKey: string | null = null
      // Live cursor location — updated on EVERY pointermove (even over the 3D
      // canvas) so R-key ownership can follow the pointer's CURRENT pane rather
      // than the sticky `hasMovedSinceStart`. Without this, once the user touched
      // the 2D pane the overlay claimed R forever and the 3D flip went dead.
      let pointerOverFloorplan = false
      const onPointerTrack = (event: PointerEvent) => {
        pointerOverFloorplan = isPointerOverFloorplanScene(event)
      }

      let rejectionIndicator: SVGCircleElement | null = null
      let lastPlanPoint: [number, number] | null = null
      const clearRejection = () => {
        rejectionIndicator?.remove()
        rejectionIndicator = null
      }
      const showRejection = () => {
        if (!lastPlanPoint) return
        clearRejection()
        rejectionIndicator = document.createElementNS('http://www.w3.org/2000/svg', 'circle')
        rejectionIndicator.setAttribute('cx', String(lastPlanPoint[0]))
        rejectionIndicator.setAttribute('cy', String(lastPlanPoint[1]))
        rejectionIndicator.setAttribute('r', '0.15')
        rejectionIndicator.setAttribute('fill', 'none')
        rejectionIndicator.setAttribute('stroke', '#ef4444')
        rejectionIndicator.setAttribute('stroke-width', '1.5')
        rejectionIndicator.setAttribute('vector-effect', 'non-scaling-stroke')
        rejectionIndicator.setAttribute('pointer-events', 'none')
        scene.appendChild(rejectionIndicator)
      }
      const onMove = (event: PointerEvent) => {
        // Skip 3D-canvas / other-UI cursor moves so the overlay only
        // tracks pointer events that actually correspond to a floor-plan
        // location. The bounding-rect check (vs the legacy
        // `target.closest('[data-floorplan-scene]')`) also picks up
        // hovers over empty grid background — without it, the cursor
        // only updated the shelf when it happened to brush over an
        // existing SVG entry, leaving the move feeling "stuck" elsewhere.
        if (!isPointerOverFloorplanScene(event)) return
        const planPoint = toMeters(event.clientX, event.clientY)
        if (!planPoint) return
        hasMovedSinceStart = true
        lastPlanPoint = planPoint
        clearRejection()
        ownWrite(() =>
          session.apply({
            planPoint,
            modifiers: {
              shiftKey: event.shiftKey,
              altKey: event.altKey,
              ctrlKey: event.ctrlKey,
              metaKey: event.metaKey,
            },
          }),
        )
        // Move "tick" — same feedback the 3D move gives, which fires whenever the
        // resolved position changes (any snapping mode, not just grid), so it
        // ticks as the item lands on each new snapped/free position.
        const movedId = session.affectedIds[0]
        const moved = movedId ? useScene.getState().nodes[movedId] : undefined
        const effective = moved ? getEffectiveNode(moved) : undefined
        const pos =
          effective?.type === 'item' || effective?.type === 'procedural-item'
            ? nodeLevelFrame(effective.id, {
                ...useScene.getState().nodes,
                [effective.id]: effective,
              }).position
            : (effective as { position?: [number, number, number] } | undefined)?.position
        if (pos) {
          const key = movementSfxStepKey({
            coords: [pos[0], pos[2]],
            gridSnapActive: isGridSnapActive(),
            gridStep: useEditor.getState().gridSnapStep,
          })
          if (key !== lastSnapKey) {
            lastSnapKey = key
            sfxEmitter.emit('sfx:grid-snap')
          }
        }
      }

      const commitFinalStateOrRevert = () => {
        if (!useScene.getState().nodes[movingNode.id]) {
          revertOwnWrites()
          endDrafts()
          clearLivePreviews()
          return
        }
        // Some registered sessions stage their final polygon from canCommit.
        const commitValid = ownWrite(() => session.canCommit())
        const freshPlacement = isFreshPlacementMetadata(
          (useScene.getState().nodes[movingNode.id] as { metadata?: unknown } | undefined)
            ?.metadata,
        )

        const atomicPreview =
          freshPlacement &&
          (ownsSubtree ||
            ('children' in movingNode && movingNode.children.length > 0) ||
            surfaceAttachmentId(useScene.getState().nodes[movingNode.id] ?? movingNode) !== null)
        if (freshPlacement && !commitValid) {
          showRejection()
          return false
        }

        // Keep ordinary teardown order. Validated replacements can refuse, so they
        // claim teardown only after success, before clearing the moving node.
        if (!freshPlacement) setMovingNodeOrigin('2d')

        // Sessions with a `commit` hook own their atomic write (e.g.
        // wall move emits creates + deletes + updates via the junction
        // planner). For those we still do Phase 1 (revert to baseline)
        // and Phase 2's resume — but Phase 2's write is delegated, and
        // we skip the snapshot-diff finalUpdates path.
        if (commitValid && freshPlacement) {
          // Subtrees finalize from the preview. Staging a session commit would publish
          // an unvalidated graph, including for presets created outside our factory.
          if (!atomicPreview) ownWrite(() => session.commit?.())
          const stagedNode = useScene.getState().nodes[movingNode.id]
          const preview = usePlacementPreview.getState().node
          const effective = stagedNode ? getEffectiveNode(stagedNode) : null
          const candidate =
            effective?.visible === false && preview?.id === movingNode.id ? preview : effective
          const committedId = stagedNode
            ? commitFreshPlacementSubtree(
                movingNode.id as AnyNodeId,
                {
                  ...(atomicPreview ? candidate : {}),
                  metadata: stripPlacementMetadataFlags(stagedNode.metadata),
                  visible: true,
                } as Partial<AnyNode>,
                showRejection,
              )
            : null
          if (!committedId) return false
          // The placement is committed: close the gesture so teardown's cancel is a no-op.
          session.end()
          setMovingNodeOrigin('2d')
          if (atomicPreview) {
            for (const id of session.affectedIds) {
              useLiveTransforms.getState().clear(id)
              useLiveNodeOverrides.getState().clear(id)
            }
          }
          if (committedId) {
            settleSceneHistoryDrafts(session.affectedIds)
            sfxEmitter.emit('sfx:item-place')
            useViewer.getState().setSelection({ selectedIds: [committedId] })
          }
          endDrafts()
          return
        }

        if (commitValid && session.commit) {
          revertOwnWrites()
          recordDrop(() => {
            session.commit?.()
            endTransientMarkers()
          })
          sfxEmitter.emit('sfx:item-place')
          // The moved node stays selected, as after a 3D move: the joined walls and
          // rooms a wall move reshapes are part of its write, not a pick.
          useViewer.getState().setSelection({
            selectedIds: useScene.getState().nodes[movingNode.id]
              ? [movingNode.id]
              : initialAffectedIds,
          })
          return
        }

        const sceneState = useScene.getState().nodes
        const finalUpdates: Array<{ id: AnyNodeId; data: Record<string, unknown> }> = []
        // Reapply everything the revert removes, including newly introduced fields and
        // attachment entries held on hosts outside affectedIds. Foreign writes stay recorded.
        for (const update of sceneHistoryDraftRevertUpdates(session.affectedIds)) {
          const current = sceneState[update.id]
          if (!current) continue
          const data: Record<string, unknown> = {}
          let changed = false
          for (const [key, before] of Object.entries(update.data)) {
            const after = (current as unknown as Record<string, unknown>)[key]
            if (!deepEqual(before, after)) {
              data[key] = Array.isArray(after) ? [...(after as unknown[])] : after
              changed = true
            }
          }
          if (changed) finalUpdates.push({ id: update.id, data })
        }

        for (const id of initialAffectedIds) {
          const current = sceneState[id]
          if (!current || !isFreshPlacementMetadata((current as { metadata?: unknown }).metadata)) {
            continue
          }
          const existing = finalUpdates.find((update) => update.id === id)
          const metadata = stripPlacementMetadataFlags((current as { metadata?: unknown }).metadata)
          if (existing) {
            existing.data.metadata = metadata
            existing.data.visible = true
          } else {
            finalUpdates.push({
              id,
              data: { metadata, visible: true },
            })
          }
        }

        if (commitValid && finalUpdates.length > 0) {
          // Single-undo dance:
          //   1. Revert to baseline while history is still paused.
          //   2. Resume history.
          //   3. Re-apply the final state — recorded as one tracked change.
          revertOwnWrites()
          recordDrop(() => {
            useScene.getState().updateNodes(finalUpdates)
            endTransientMarkers()
          })
          // Committed outside the runner: close it so teardown's cancel is a no-op.
          session.end()
          sfxEmitter.emit('sfx:item-place')
          // Re-select the moved node(s) — mirrors the legacy 3D move
          // tool. The action menu cleared selection on Move click so
          // selection-gated affordances (slab/ceiling boundary editor,
          // etc.) would unmount during the drag; restoring it here
          // brings them back at the new position.
          useViewer.getState().setSelection({ selectedIds: initialAffectedIds })
        } else {
          revertOwnWrites()
          endDrafts()
        }
      }

      const onPointerUp = (event: PointerEvent) => {
        if (event.button !== 0) return
        // Bounding-rect check (see `isPointerOverFloorplanScene`) — same
        // reason as `onMove`: commits should land for any pointer-up
        // inside the SVG viewport, including empty grid background.
        if (!isPointerOverFloorplanScene(event)) return
        if (!hasMovedSinceStart) return

        // Commit using the LAST pointermove's state — no re-apply at
        // pointer-up coords. A previous version re-applied here to
        // close a sub-pixel "drift" window when pointer-up fires
        // without a preceding pointermove, but that re-apply also
        // re-snaps: if the pointer-up coord crosses a grid boundary
        // relative to the last pointermove, the snapped result flips
        // to a different grid cell and the wall (or other moved node)
        // visibly jumps from where it was painted during the drag to
        // a different commit position. Trusting the last pointermove
        // means "what you saw is what gets committed", which is the
        // UX users expect — at the cost of a sub-pixel drift in the
        // rare case where the OS fires pointerup with no preceding
        // pointermove. Modern browsers reliably emit a final
        // pointermove right before pointerup, so the trade-off lands
        // on the side of WYSIWYG.

        if (commitFinalStateOrRevert() === false) return
        setMovingNode(null)

        // Swallow the click event that follows this pointer-up — the
        // floor-plan SVG's `handleBackgroundClick` would otherwise route
        // it through `resolveFloorplanBackgroundSelection`, which clears
        // the selection if the click resolved to empty space. We already
        // set selection back to the moved node in `commitFinalStateOrRevert`;
        // letting the background-click handler run would undo that for
        // any commit click that doesn't happen to land directly on the
        // node's hit-test geometry.
        //
        // The 3D mover doesn't need this because its grid-click fires
        // via the emitter inside the R3F pointer event and can call
        // `event.nativeEvent.stopPropagation()`; the 2D pointerup and
        // the following click are separate DOM events, so we listen on
        // window in the capture phase to intercept the click before any
        // bubble-phase handler (the floor-plan SVG) sees it.
        swallowNextClick()
      }

      const onKey = (event: KeyboardEvent) => {
        if (isTypingTarget(event.target)) return
        // R flips a directional kind's facing mid-placement (door / window:
        // front ↔ back). The session records the flip and re-runs its last
        // apply so the 2D symbol updates immediately; kinds without a facing
        // leave `flipSide` unset and R falls through to the global handler.
        //
        // Ownership follows the CURRENT pointer pane, not a sticky flag: the 3D
        // move tool ALSO listens for R on `window`. We own R only while the
        // cursor is over the 2D floor-plan pane (`pointerOverFloorplan`) AND the
        // 2D mover has actually engaged (`hasMovedSinceStart`); then we
        // `stopImmediatePropagation` (this handler is CAPTURE-phase, so it runs
        // first) so the 3D tool can't also flip. When the cursor is over the 3D
        // pane we yield — the 3D tool owns R there. (The old sticky
        // `hasMovedSinceStart`-only gate made the overlay claim R forever after
        // the first 2D move, killing the 3D flip.)
        if (event.key === 'r' || event.key === 'R') {
          // Yield Cmd/Ctrl+R to the browser reload instead of flipping the side.
          if (event.metaKey || event.ctrlKey) return
          if (!(session.flipSide && hasMovedSinceStart && pointerOverFloorplan)) return
          if (event.repeat) return
          event.preventDefault()
          event.stopImmediatePropagation()
          ownWrite(() => session.flipSide?.())
          sfxEmitter.emit('sfx:item-rotate')
          return
        }
        if (event.key !== 'Escape' && !isHistoryShortcut(event)) return
        if (isHistoryShortcut(event)) {
          // ⌘Z mid-move cancels like Escape — keep it from reaching the
          // global undo arm (this handler is capture-phase, that one bubbles).
          event.preventDefault()
          event.stopImmediatePropagation()
        }
        // Claim teardown ownership so the 3D move tool's cleanup skips
        // its own restore — without this, both sides would race to
        // write the same baseline, harmless but wasteful.
        setMovingNodeOrigin('2d')
        if (isFreshPlacementMetadata((movingNode as { metadata?: unknown }).metadata)) {
          emitter.emit('tool:cancel')
          if (!ownsSubtree && !isInteractionSubtreeDraft(movingNode.id))
            ownWrite(() => useScene.getState().deleteNode(movingNode.id))
          endDrafts()
          clearLivePreviews()
          useAlignmentGuides.getState().clear()
          setMovingNode(null)
          return
        }
        // Revert as the overlay's own write: no history entry.
        revertOwnWrites()
        endDrafts()
        // Clear any live previews the session wrote. Slab / ceiling
        // 2D move stages a translation delta in `useLiveTransforms`;
        // wall move publishes `{ start, end, ... }` to
        // `useLiveNodeOverrides`. Either way, leaving them in place
        // after Esc would freeze the 2D / 3D view at the cancelled
        // position.
        clearLivePreviews()
        // Restore selection cleared by the action menu's Move click.
        useViewer.getState().setSelection({ selectedIds: initialAffectedIds })
        setMovingNode(null)
      }

      window.addEventListener('pointermove', onPointerTrack)
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onPointerUp)
      // Capture phase so this runs BEFORE the 3D move tool's bubble-phase R
      // listener — when the cursor is over the 2D pane, `stopImmediatePropagation`
      // then pre-empts it so only one handler flips.
      window.addEventListener('keydown', onKey, true)
      return () => {
        clearRejection()
        window.removeEventListener('pointermove', onPointerTrack)
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onPointerUp)
        window.removeEventListener('keydown', onKey, true)
        // Unmount cleanup. `historyPaused === true` here means none of
        // our terminal paths (commit, Esc) ran in this overlay — they
        // each end the drafts and flip the flag.
        //
        // If `movingNodeOrigin === '3d'`, a 3D move tool finalised
        // while our overlay was still mounted (split view); the live
        // scene IS the committed state and reverting would stomp it.
        // Otherwise (origin is `null` or `'2d'`) we own the teardown
        // and revert any untracked apply() writes back to baseline.
        //
        // The two prior scenarios this block guarded against:
        //   - mid-drag unmount with apply() writes still present
        //   - 3D mover committing via `draftNode.commit` just before
        //     our unmount
        // are now distinguished by the origin flag — no scene-state
        // diff heuristic required.
        const freshPlacement = ownsSubtree
        if (historyPaused) {
          const finalisedBy3D = useEditor.getState().movingNodeOrigin === '3d'
          if (!finalisedBy3D && !freshPlacement) {
            if (hasMovedSinceStart) {
              revertOwnWrites()
            }
          }
          endDrafts()
        }
        // Belt-and-suspenders: clear any live previews on abnormal
        // unmount paths too. Slab / ceiling sessions write to
        // `useLiveTransforms`; wall sessions write to
        // `useLiveNodeOverrides`. In pure 2D view the corresponding 3D
        // tool's cleanup isn't there to clear them for us.
        if (!freshPlacement) clearLivePreviews()
        // Sessions that publish Figma-style alignment guides during `apply`
        // (item / shelf / column) leave them in the store; this cleanup runs
        // after every terminal path (commit + Esc both unmount via
        // `setMovingNode(null)`), so clearing here drops any lingering guide.
        useAlignmentGuides.getState().clear()
        // Same belt-and-suspenders pattern for the wall bridge ghost
        // previews — clear unconditionally so Esc / mid-drag unmount /
        // 3D-takeover paths all end up with no stale ghosts left over.
        // The wall session's `commit()` already clears them on the
        // happy path; this just covers the rest.
        useWallMoveGhosts.getState().clear()
        session.cancel?.()
      }
    }

    // ── Path 2 — generic free-floating translate ────────────────────
    const entry = scene.querySelector(`[data-node-id="${movingNode.id}"]`) as SVGGElement | null
    if (!entry) return
    const sceneNodes = useScene.getState().nodes as Record<string, AnyNode>
    const relatedEntryIds = collectFloorplanMoveEntryIds(movingNode.id as AnyNodeId, sceneNodes)
    const relatedEntries = Array.from(relatedEntryIds)
      .map((id) => scene.querySelector(`[data-node-id="${id}"]`) as SVGGElement | null)
      .filter((value): value is SVGGElement => value != null)

    // Polyline kinds (duct / pipe / lineset) carry a `path`, not a
    // `position` — translating a `position` here would write a field their
    // schema ignores and snap the run back. For those we move every path
    // point by the cursor delta and commit the translated `path` instead.
    // The reference origin is the path centre so the SVG `translate` delta
    // matches the geometry's actual location (which isn't at [0,0,0]).
    // Only 3D `[x, y, z]` polyline kinds (duct / pipe / lineset) are handled
    // here. A spline fence also carries a `path`, but it is 2D (`[x, y]`) and
    // moves through its own `floorplanMoveTarget`, so exclude shorter tuples.
    const rawPath = (movingNode as { path?: unknown }).path
    const originalPath =
      Array.isArray(rawPath) && Array.isArray(rawPath[0]) && rawPath[0].length >= 3
        ? (rawPath as [number, number, number][]).map((p) => [...p] as [number, number, number])
        : null
    const originalPosition: [number, number, number] = originalPath
      ? (() => {
          let cx = 0
          let cz = 0
          for (const p of originalPath) {
            cx += p[0]
            cz += p[2]
          }
          const n = originalPath.length || 1
          return [cx / n, originalPath[0]?.[1] ?? 0, cz / n]
        })()
      : (((movingNode as unknown as { position?: [number, number, number] }).position ?? [
          0, 0, 0,
        ]) as [number, number, number])
    const isFreshPlacement = isFreshPlacementMetadata(
      (movingNode as { metadata?: unknown }).metadata,
    )

    // SVG units in this floorplan map 1:1 to world meters, and the
    // `<g data-node-id>` entry has no transform of its own when at rest,
    // so its untransformed bbox IS the world-space footprint. Cache the
    // moving entry's local bbox once (relative to originalPosition) and
    // derive anchors at any proposed (sx, sz) by translating it.
    const movingLocalBBox = unionFloorplanEntryBBox(relatedEntries)
    const candidateAnchors: AlignmentAnchor[] = []
    const allEntries = scene.querySelectorAll('[data-node-id]')
    for (const el of Array.from(allEntries)) {
      const otherId = el.getAttribute('data-node-id')
      if (!otherId || relatedEntryIds.has(otherId as AnyNodeId)) continue
      const b = (el as SVGGraphicsElement).getBBox()
      // Skip only fully-degenerate (point) entries. A thin run (duct / pipe /
      // lineset drawn as a line) has one zero dimension but is still a valid
      // alignment target — its endpoints become line anchors.
      if (b.width <= 0 && b.height <= 0) continue
      candidateAnchors.push(...bboxAnchors(otherId, b.x, b.y, b.x + b.width, b.y + b.height))
    }

    const storedRotation = (movingNode as { rotation?: unknown }).rotation
    const originalRotation =
      typeof storedRotation === 'number'
        ? storedRotation
        : Array.isArray(storedRotation)
          ? ((storedRotation as [number?, number?, number?])[1] ?? 0)
          : 0
    let currentRotation = originalRotation
    let lastSnapped: { point: [number, number]; rotation: number } | null = null
    let lastPlanSnap: PlanBindingSnapResult | null = null
    let dragAnchor: [number, number] | null = null
    let lastPositionValid = true
    let forcePlace = false
    const movableValidityConfig = (def?.capabilities?.movable as MovableConfig | undefined) ?? null

    // Footprint bounding box drawn around the dragged entry — the 2D
    // counterpart of the 3D `DragBoundingBox`, so a moved / duplicated node
    // reads the same in both views. Green wireframe rect over the entry's
    // own bbox, translated in lockstep with it. The entry stays visible the
    // whole drag (no hide-until-move) so it never appears to vanish.
    const SVG_NS = 'http://www.w3.org/2000/svg'
    const boxEl = document.createElementNS(SVG_NS, 'rect')
    boxEl.setAttribute('x', String(movingLocalBBox.x))
    boxEl.setAttribute('y', String(movingLocalBBox.y))
    boxEl.setAttribute('width', String(movingLocalBBox.width))
    boxEl.setAttribute('height', String(movingLocalBBox.height))
    boxEl.setAttribute('fill', 'none')
    boxEl.setAttribute('stroke', '#22c55e')
    boxEl.setAttribute('stroke-width', '1.5')
    boxEl.setAttribute('vector-effect', 'non-scaling-stroke')
    boxEl.setAttribute('pointer-events', 'none')
    scene.appendChild(boxEl)

    const onMove = (event: PointerEvent) => {
      // Same target guard as Path 1 — pointer must be over the floor
      // plan scene; otherwise we'd react to 3D-canvas moves with garbage
      // plan coords.
      if (!isPointerOverFloorplanScene(event)) return
      const m = toMeters(event.clientX, event.clientY)
      if (!m) return
      forcePlace = event.altKey

      // 1) Wall attachment gets the raw proposal before grid/alignment. If no
      // attachment is available, fresh placement is absolute under the cursor
      // and existing moves preserve the cursor's grab offset before grid snap.
      const gridStep = useEditor.getState().gridSnapStep
      const snap = (value: number) =>
        isGridSnapActive() ? Math.round(value / gridStep) * gridStep : value
      const groupMoveSnap = def?.capabilities?.movable?.groupMoveSnap
      const groupMoveSnapPose = def?.capabilities?.movable?.groupMoveSnapPose
      const gridSnapPosition = def?.capabilities?.movable?.gridSnapPosition
      const attachmentEnabled = isGridSnapActive() || isMagneticSnapActive()
      const activeLevelId =
        (useViewer.getState().selection.levelId as AnyNodeId | null) ??
        (movingNode.parentId as AnyNodeId | null) ??
        null
      const liveMoveNode = useScene.getState().nodes[movingNode.id] ?? movingNode
      const hasIntentPlan = Boolean(nodeRegistry.get(liveMoveNode.type)?.intent?.plan)
      let attachmentRotation: number | null = null
      let kindAttachmentSnapped = false
      const planSnapState: { current: PlanBindingSnapResult | null } = { current: null }
      const resolved = resolvePrioritizedPlanarCursorPosition({
        cursor: [m[0], m[1]],
        original: [originalPosition[0], originalPosition[2]],
        anchor: dragAnchor,
        mode: isFreshPlacement ? 'absolute' : 'relative',
        snap: gridSnapPosition ? undefined : snap,
        snapPoint:
          isGridSnapActive() && gridSnapPosition
            ? ([planX, planZ]) => {
                const snappedPosition = gridSnapPosition({
                  node: movingNode,
                  candidatePosition: [planX, originalPosition[1], planZ],
                  candidateRotation: originalRotation,
                  movingIds: [movingNode.id as AnyNodeId],
                  nodes: useScene.getState().nodes as Record<string, AnyNode>,
                  levelId: activeLevelId,
                  gridStep,
                })
                return [snappedPosition[0], snappedPosition[2]]
              }
            : undefined,
        resolveAttachment:
          (attachmentEnabled && (groupMoveSnapPose || groupMoveSnap)) || hasIntentPlan
            ? ([planX, planZ]) => {
                if (attachmentEnabled && (groupMoveSnapPose || groupMoveSnap)) {
                  const snapArgs: Parameters<NonNullable<typeof groupMoveSnapPose>>[0] = {
                    node: movingNode,
                    candidatePosition: [planX, originalPosition[1], planZ],
                    candidateRotation: currentRotation,
                    movingIds: [movingNode.id as AnyNodeId],
                    nodes: useScene.getState().nodes as Record<string, AnyNode>,
                    levelId: activeLevelId,
                  }
                  const snappedPosition: GroupMoveSnapResult | null = groupMoveSnapPose
                    ? groupMoveSnapPose(snapArgs)
                    : (() => {
                        const position = groupMoveSnap?.(snapArgs)
                        return position ? { position } : null
                      })()
                  if (snappedPosition) {
                    kindAttachmentSnapped = true
                    attachmentRotation = snappedPosition.rotation ?? null
                    return [snappedPosition.position[0], snappedPosition.position[2]]
                  }
                }
                if (hasIntentPlan) {
                  const resolvedPlan = resolveIntentPlanMoveSnap({
                    node: liveMoveNode,
                    nodes: useScene.getState().nodes,
                    point: [planX, planZ],
                    levelId: activeLevelId,
                    enabled: attachmentEnabled,
                  })
                  planSnapState.current = resolvedPlan
                  if (resolvedPlan && !resolvedPlan.willUnbind) {
                    return resolvedPlan.point
                  }
                }
                return null
              }
            : undefined,
      })
      dragAnchor = resolved.anchor
      currentRotation = resolveAttachmentPreviewRotation(
        originalRotation,
        kindAttachmentSnapped ? attachmentRotation : null,
      )
      const [gridX, gridZ] = resolved.point

      // 2) Alignment snap layered on top. Treat the grid-snapped point
      // as the "proposed" position so alignment competes from a stable
      // base rather than the raw cursor jitter. Alignment "lines" are
      // DISPLAYED in every mode except Off (isAlignmentGuideActive); the
      // magnetic pull toward them applies only in 'lines' mode. Alt is
      // force-place, not a snap bypass.
      let finalX = gridX
      let finalZ = gridZ
      const planSnap = planSnapState.current
      lastPlanSnap = planSnap
      if (planSnap && !planSnap.willUnbind) {
        useAlignmentGuides.getState().set([])
        publishIntentPlanSnap(planSnap)
      } else {
        publishIntentPlanSnap(planSnap)
        if (
          !resolved.attachmentSnapped &&
          isAlignmentGuideActive() &&
          candidateAnchors.length > 0
        ) {
          // Translate the cached local bbox to the proposed pos to get the
          // moving anchors at that location. The entry's untransformed
          // bbox is in world meters relative to the node's origin, so a
          // simple translate suffices.
          const dxProposed = gridX - originalPosition[0]
          const dzProposed = gridZ - originalPosition[2]
          // Corner-only for the moving node so it aligns by its edges, never
          // its centreline — matching the placement tools and Path 1 move
          // sessions. Candidates keep their full 9-point set (we DO want to
          // align to a neighbour's centre / edge-midpoints).
          const movingAnchors = bboxCornerAnchors(
            movingNode.id,
            movingLocalBBox.x + dxProposed,
            movingLocalBBox.y + dzProposed,
            movingLocalBBox.x + movingLocalBBox.width + dxProposed,
            movingLocalBBox.y + movingLocalBBox.height + dzProposed,
          )
          // Local-frame resolve (anchors come from the building-local
          // SVG `getBBox()`). Guides land in the editor-local alignment
          // store, which the 2D FloorplanAlignmentGuideLayer renders
          // inside the rotated scene <g>. The 3D pipeline uses a
          // separate store, so frames stay isolated per surface.
          const result = resolveAlignmentForFloorplanView({
            moving: movingAnchors,
            candidates: candidateAnchors,
            threshold: ALIGNMENT_THRESHOLD_M,
          })
          if (result.snap && isMagneticSnapActive()) {
            finalX += result.snap.dx
            finalZ += result.snap.dz
          }
          useAlignmentGuides.getState().set(result.guides)
        } else {
          useAlignmentGuides.getState().set([])
        }
      }

      const transform = rigidPlanSvgTransform({
        from: [originalPosition[0], originalPosition[2]],
        fromRotation: originalRotation,
        to: [finalX, finalZ],
        toRotation: currentRotation,
      })
      for (const relatedEntry of relatedEntries) {
        relatedEntry.setAttribute('transform', transform)
      }
      boxEl.setAttribute('transform', transform)
      const oldY = originalPosition[1]
      const position = nodeRegistry.get(movingNode.type)?.capabilities?.movable?.resolvePosition?.({
        node: useScene.getState().nodes[movingNode.id] ?? movingNode,
        position: [finalX, oldY, finalZ],
        nodes: useScene.getState().nodes,
      }) ?? [finalX, oldY, finalZ]
      if (def?.capabilities?.movable?.resolvePosition) {
        useLiveTransforms.getState().set(movingNode.id, {
          position: position as [number, number, number],
          rotation: currentRotation,
        })
      }
      lastPositionValid = movableValidityConfig?.isValidPosition
        ? movableValidityConfig.isValidPosition({
            node: {
              ...movingNode,
              position,
              rotation: currentRotation,
            } as AnyNode,
            position: position as [number, number, number],
            rotation: currentRotation,
            levelId:
              (useViewer.getState().selection.levelId as AnyNodeId | null) ??
              (movingNode.parentId as AnyNodeId | null) ??
              null,
            nodes: useScene.getState().nodes as Record<string, AnyNode>,
          })
        : true
      boxEl.setAttribute('stroke', lastPositionValid || forcePlace ? '#22c55e' : '#ef4444')
      lastSnapped = { point: [finalX, finalZ], rotation: currentRotation }
    }

    const onPointerUp = (event: PointerEvent) => {
      if (event.button !== 0) return
      if (!isPointerOverFloorplanScene(event)) return

      const snapped = lastSnapped
      if (!snapped) return
      const [sx, sz] = snapped.point
      const [, oldY] = originalPosition
      const rotation = Array.isArray(storedRotation)
        ? [
            (storedRotation as [number?, number?, number?])[0] ?? 0,
            snapped.rotation,
            (storedRotation as [number?, number?, number?])[2] ?? 0,
          ]
        : snapped.rotation
      const position = nodeRegistry.get(movingNode.type)?.capabilities?.movable?.resolvePosition?.({
        node: useScene.getState().nodes[movingNode.id] ?? movingNode,
        position: [sx, oldY, sz],
        nodes: useScene.getState().nodes,
      }) ?? [sx, oldY, sz]
      const rotationPatch = 'rotation' in movingNode ? { rotation } : {}
      const atomicPreview =
        isFreshPlacement &&
        (ownsSubtree ||
          ('children' in movingNode && movingNode.children.length > 0) ||
          surfaceAttachmentId(useScene.getState().nodes[movingNode.id] ?? movingNode) !== null)
      if (!atomicPreview) setMovingNodeOrigin('2d')
      if (!lastPositionValid && !forcePlace) {
        if (atomicPreview) setMovingNodeOrigin('2d')
        for (const relatedEntry of relatedEntries) {
          relatedEntry.removeAttribute('transform')
        }
        useAlignmentGuides.getState().clear()
        setMovingNode(null)
        swallowNextClick()
        return
      }
      let selectedId = movingNode.id as AnyNodeId
      if (originalPath) {
        if (atomicPreview) setMovingNodeOrigin('2d')
        // Polyline kinds: shift every point by the committed delta and
        // write `path`. Strip the fresh-placement flags on first drop.
        const dx = sx - originalPosition[0]
        const dz = sz - originalPosition[2]
        const nextPath = originalPath.map(
          ([x, y, z]) => [x + dx, y, z + dz] as [number, number, number],
        )
        useScene.getState().updateNode(
          movingNode.id as AnyNodeId,
          (isFreshPlacement
            ? {
                path: nextPath,
                metadata: stripPlacementMetadataFlags(
                  (movingNode as { metadata?: unknown }).metadata,
                ),
                visible: true,
              }
            : { path: nextPath }) as Partial<AnyNode>,
        )
        useViewer.getState().setSelection({ selectedIds: [movingNode.id as AnyNodeId] })
        for (const relatedEntry of relatedEntries) {
          relatedEntry.removeAttribute('transform')
        }
        useAlignmentGuides.getState().clear()
        setMovingNode(null)
        swallowNextClick()
        return
      }
      const liveTargetNode = useScene.getState().nodes[movingNode.id] ?? movingNode
      const planBindingPatch = buildIntentPlanCommitPatch(liveTargetNode, lastPlanSnap)
      if (isFreshPlacement) {
        const committedId = commitFreshPlacementSubtree(
          movingNode.id as AnyNodeId,
          {
            position,
            ...rotationPatch,
            ...planBindingPatch,
            metadata: stripPlacementMetadataFlags((movingNode as { metadata?: unknown }).metadata),
            visible: true,
          } as Partial<AnyNode>,
        )
        if (!committedId && atomicPreview) {
          boxEl.setAttribute('stroke', '#ef4444')
          return
        }
        if (atomicPreview) setMovingNodeOrigin('2d')
        selectedId = committedId ?? selectedId
      } else {
        useScene.getState().updateNode(
          movingNode.id as AnyNodeId,
          {
            position,
            ...rotationPatch,
            ...planBindingPatch,
          } as Partial<AnyNode>,
        )
      }
      useViewer.getState().setSelection({ selectedIds: [selectedId] })
      for (const relatedEntry of relatedEntries) {
        relatedEntry.removeAttribute('transform')
      }
      useAlignmentGuides.getState().clear()
      setMovingNode(null)
      swallowNextClick()
    }

    const onKey = (event: KeyboardEvent) => {
      if (isTypingTarget(event.target)) return
      if (event.key !== 'Escape' && !isHistoryShortcut(event)) return
      if (isHistoryShortcut(event)) {
        // ⌘Z mid-move cancels like Escape — keep it from reaching the
        // global undo arm (this handler is capture-phase, that one bubbles).
        event.preventDefault()
        event.stopImmediatePropagation()
      }
      setMovingNodeOrigin('2d')
      if (isFreshPlacement) {
        emitter.emit('tool:cancel')
        if (!ownsSubtree && !isInteractionSubtreeDraft(movingNode.id)) {
          runSceneHistoryDraftWrite(() => useScene.getState().deleteNode(movingNode.id))
        }
      }
      for (const relatedEntry of relatedEntries) {
        relatedEntry.removeAttribute('transform')
      }
      useAlignmentGuides.getState().clear()
      setMovingNode(null)
    }

    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onPointerUp)
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onPointerUp)
      window.removeEventListener('keydown', onKey, true)
      for (const relatedEntry of relatedEntries) {
        relatedEntry.removeAttribute('transform')
      }
      // Always un-hide on teardown so a committed copy shows and a
      // never-revealed entry doesn't leak a hidden style onto a reused node.
      for (const relatedEntry of relatedEntries) {
        relatedEntry.style.visibility = ''
      }
      if (def?.capabilities?.movable?.resolvePosition)
        useLiveTransforms.getState().clear(movingNode.id)
      boxEl.remove()
      useAlignmentGuides.getState().clear()
    }
  }, [isActive, movingNode, setMovingNode, setMovingNodeOrigin, hasMoveTarget, def])

  return null
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false
    }
    return true
  }
  if (typeof a === 'object' && typeof b === 'object' && a !== null && b !== null) {
    const aKeys = Object.keys(a as Record<string, unknown>)
    const bKeys = Object.keys(b as Record<string, unknown>)
    if (aKeys.length !== bKeys.length) return false
    for (const key of aKeys) {
      if (!deepEqual((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])) {
        return false
      }
    }
    return true
  }
  return false
}

function collectFloorplanMoveEntryIds(
  rootId: AnyNodeId,
  nodes: Record<string, AnyNode>,
): Set<AnyNodeId> {
  const root = nodes[rootId]
  if (root?.type !== 'cabinet' && root?.type !== 'cabinet-module') {
    return new Set([rootId])
  }

  const ids = new Set<AnyNodeId>()
  const queue: AnyNodeId[] = [rootId]
  while (queue.length > 0) {
    const id = queue.pop()!
    if (ids.has(id)) continue
    const node = nodes[id]
    if (node?.type !== 'cabinet' && node?.type !== 'cabinet-module') continue
    ids.add(id)
    for (const childId of node.children ?? []) {
      const child = nodes[childId as AnyNodeId]
      if (child?.type === 'cabinet' || child?.type === 'cabinet-module') {
        queue.push(childId as AnyNodeId)
      }
    }
  }
  return ids
}

function unionFloorplanEntryBBox(entries: readonly SVGGraphicsElement[]): DOMRect {
  const first = entries[0]?.getBBox()
  if (!first) return new DOMRect(0, 0, 0, 0)

  let minX = first.x
  let minY = first.y
  let maxX = first.x + first.width
  let maxY = first.y + first.height
  for (const entry of entries.slice(1)) {
    const box = entry.getBBox()
    minX = Math.min(minX, box.x)
    minY = Math.min(minY, box.y)
    maxX = Math.max(maxX, box.x + box.width)
    maxY = Math.max(maxY, box.y + box.height)
  }
  return new DOMRect(minX, minY, Math.max(0, maxX - minX), Math.max(0, maxY - minY))
}

function swallowNextClick() {
  const swallowClick = (e: MouseEvent) => {
    e.stopPropagation()
    e.preventDefault()
    window.removeEventListener('click', swallowClick, true)
  }
  window.addEventListener('click', swallowClick, true)
  // Safety net: if no click fires (e.g. user dragged enough to suppress it),
  // drop the listener on the next tick.
  setTimeout(() => {
    window.removeEventListener('click', swallowClick, true)
  }, 0)
}
