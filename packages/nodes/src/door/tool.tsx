import {
  type AnyNode,
  type AnyNodeId,
  beginSceneHistoryDraft,
  DEFAULT_WALL_THICKNESS,
  DoorNode,
  doorPositionForFacing,
  emitter,
  type GridEvent,
  getDoorOpeningSize,
  getWallThickness,
  holdHiddenWallPointerEvents,
  isCurvedWall,
  isRailingWall,
  openingHostFacing,
  type RoofEvent,
  type RoofNode,
  railingOpeningFields,
  resolveOpeningFrameDepth,
  sceneRegistry,
  spatialGridManager,
  useScene,
  type WallEvent,
  type WallNode,
  WallNode as WallNodeSchema,
} from '@pascal-app/core'
import { placedDoorFace } from '@pascal-app/core/building'
import {
  EDITOR_LAYER,
  getSideFromNormal,
  isMagneticSnapActive,
  isValidWallSideFace,
  placementAcceptsLevel,
  triggerSFX,
  useAlignmentGuides,
  useEditor,
  useFacingPose,
  usePlacementPreview,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { useEffect, useMemo, useRef, useState } from 'react'
import { BoxGeometry, EdgesGeometry, type Group, type LineSegments, Vector3 } from 'three'
import { LineBasicNodeMaterial } from 'three/webgpu'
import {
  shouldFollowOpeningGrid,
  shouldHandleOpeningHostLeave,
} from '../shared/opening-grid-follow'
import {
  clearOpeningGuides3D,
  publishOpeningGuidesForWallEvent,
} from '../shared/opening-guides-runtime'
import {
  getRoofWallOpeningCursorPose,
  type RoofWallOpeningTarget,
  resolveRoofWallOpeningTarget,
  worldToSelectedBuildingLocal,
} from '../shared/roof-wall-opening-placement'
import {
  collectWallOpeningAlignmentCandidates,
  resolveWallSlideAlignment,
} from '../shared/wall-opening-alignment'
import { clampToWall, hasWallChildOverlap, wallLocalToWorld } from './door-math'
import { placedDoorFields, useDoorPlacement } from './placement'
import DoorPreview from './preview'
import { placementSwing } from './swing'

const edgeMaterial = new LineBasicNodeMaterial({
  color: 0xef_44_44,
  linewidth: 3,
  depthTest: false,
  depthWrite: false,
})

const FALLBACK_WIDTH = 0.9
const FALLBACK_HEIGHT = 2.1
const roofFallbackPoint = new Vector3()

// What currently owns the cursor frame: a wall/roof mesh hover, or null when
// the cursor is over open floor (the grid handler then free-follows).
type HostKind = 'wall' | 'roof' | null

/**
 * Door tool — places DoorNodes on walls and on roof-segment wall faces
 * (the generated base walls under a roof, including coplanar gable ends).
 * Doors always sit at floor level (clampedY = height/2 — segment base for
 * roof-hosted doors).
 *
 * The ghost follows the cursor everywhere (like moving an item): over open
 * floor it floats as an invalid (unplaceable) ghost; the moment the cursor
 * ray hovers a wall (or roof-segment face) the real draft snaps onto it.
 * Snapping engages only on an actual mesh hover — no proximity magnet — since
 * the wall side faces are big raycast targets.
 */
const DoorTool: React.FC = () => {
  const draftRef = useRef<DoorNode | null>(null)
  const cursorGroupRef = useRef<Group>(null!)
  const edgesRef = useRef<LineSegments>(null!)

  // Off-host floating ghost: the real door geometry follows the cursor over
  // the grid (tinted invalid). Mutually exclusive with the on-host draft —
  // when a draft + wireframe is shown this is null and vice-versa. `side`
  // carries the R-flip so the floating ghost faces the side that will be
  // committed (its swing/hinge geometry depends on `side`).
  const [fallbackPose, setFallbackPose] = useState<{
    position: [number, number, number]
    rotationY: number
    side: DoorNode['side']
  } | null>(null)

  const placedType = useDoorPlacement((state) => state.type)
  const placedStyle = useDoorPlacement((state) => state.style)
  // Ghost preview node — zeroed transform + the live facing side (rebuilds on R) and the
  // chips' type and style (rebuilds on O / L).
  // biome-ignore lint/correctness/useExhaustiveDependencies: placedDoorFields reads the chips' store
  const ghostStub = useMemo(
    () =>
      DoorNode.parse({
        ...placedDoorFields(),
        position: [0, 0, 0],
        rotation: [0, 0, 0],
        side: fallbackPose?.side ?? 'front',
      }),
    [fallbackPose?.side, placedType, placedStyle],
  )
  useEffect(() => {
    useScene.temporal.getState().pause()

    // The draft is a created carry draft: undo history and every save leave it out
    // (core `getSceneDocument`), so a reload mid-placement never finds it in the scene.
    const draftHistoryEnds = new Map<string, () => void>()
    const createDraft = (node: DoorNode, parentId: AnyNodeId) => {
      const end = beginSceneHistoryDraft(node.id as AnyNodeId, null)
      draftHistoryEnds.set(node.id, end)
      try {
        useScene.getState().createNode(node, parentId)
      } catch (error) {
        end()
        draftHistoryEnds.delete(node.id)
        throw error
      }
    }
    const deleteDraft = (id: string) => {
      try {
        useScene.getState().deleteNode(id as AnyNodeId)
      } finally {
        draftHistoryEnds.get(id)?.()
        draftHistoryEnds.delete(id)
      }
    }

    const ownedPreviewIds = new Set<string>()
    const fallbackPreview = () =>
      DoorNode.parse({
        ...placedDoorFields(),
        position: [0, 0, 0],
        rotation: [0, 0, 0],
        side: 'front',
      })
    const fallbackWallId = WallNodeSchema.parse({
      end: [1, 0],
      start: [0, 0],
      thickness: 0.1,
    }).id
    const publishPlacementPreview = (node: AnyNode, parentNode: AnyNode | null) => {
      ownedPreviewIds.add(node.id)
      usePlacementPreview.getState().set(node, parentNode)
    }
    const clearPlacementPreview = () => {
      const current = usePlacementPreview.getState().node
      if (current && ownedPreviewIds.has(current.id)) usePlacementPreview.getState().clear()
    }
    const publishDraftPreview = (parentNode: AnyNode) => {
      const draft = draftRef.current
      if (!draft) return
      const live = useScene.getState().nodes[draft.id as AnyNodeId]
      if (live?.type !== 'door') return
      draftRef.current = live
      publishPlacementPreview(live, parentNode)
    }

    let hostKind: HostKind = null
    // timeStamp of the most recent wall/roof mesh event. A wall/roof hover and
    // the grid raycast from the SAME pointermove share the source DOM event's
    // timeStamp, so the grid handler can detect "a mesh handler already owns
    // this frame" without depending on event order or on a leave firing (node
    // events are suppressed during a camera drag, so a sticky boolean would
    // strand the draft after an orbit; a per-frame timestamp self-heals).
    let lastMeshEventTime = -1
    // R flips the door's facing side mid-placement (front ↔ back). On a wall
    // the chosen side is `getSideFromNormal(normal)` flipped by `sideFlip`;
    // re-applied to the last wall hover so the flip shows live before commit.
    let sideFlip = false
    let lastWallEvent: WallEvent | null = null
    // Last open-floor cursor point (level-local X/Z) so an R-flip while
    // free-following can re-render the floating ghost with the new facing.
    let lastFloorPoint: [number, number, number] | null = null

    // The hovered wall's level while one is hovered: Free placement takes walls on any level.
    let wallLevelId: string | null = null
    const getLevelId = () => wallLevelId ?? useViewer.getState().selection.levelId
    const getLevelYOffset = () => {
      const id = getLevelId()
      return id ? (sceneRegistry.nodes.get(id as AnyNodeId)?.position.y ?? 0) : 0
    }
    const getSlabElevationForWall = (wall: WallNode) =>
      spatialGridManager.getSlabElevationForWall(
        wall.parentId ?? '',
        wall.start,
        wall.end,
        wall.curveOffset ?? 0,
        wall.thickness,
        wall.supportSlabId,
        wall.justification,
      )

    const markHostDirty = (hostId: string) => {
      useScene.getState().dirtyNodes.add(hostId as AnyNodeId)
    }

    const destroyDraft = () => {
      const draft = draftRef.current
      if (!draft) {
        clearPlacementPreview()
        return
      }
      const wallId = draft.parentId
      deleteDraft(draft.id)
      draftRef.current = null
      clearPlacementPreview()
      if (wallId) markHostDirty(wallId)
    }

    const hideCursor = () => {
      if (cursorGroupRef.current) cursorGroupRef.current.visible = false
      useAlignmentGuides.getState().clear()
      clearOpeningGuides3D()
      setFallbackPose(null)
      useFacingPose.getState().clear()
      clearPlacementPreview()
    }

    // Alignment candidates — anchors of every alignable object; refreshed
    // after each placement. A door aligns by the plan position of its centre.
    let alignmentCandidates = collectWallOpeningAlignmentCandidates(useScene.getState().nodes, '')

    // On-host cursor: the green/red wireframe outline tracks a live draft.
    // Showing it always clears the off-host floating ghost (they never
    // coexist — a draft means the cursor is on a valid host).
    const updateCursor = (
      worldPosition: [number, number, number],
      cursorRotationY: number,
      valid: boolean,
      indicatorYOffset: number,
      hostThickness: number,
    ) => {
      setFallbackPose(null)
      const group = cursorGroupRef.current
      if (!group) return
      group.visible = true
      group.position.set(...worldPosition)
      group.rotation.y = cursorRotationY
      edgeMaterial.color.setHex(valid ? 0x22_c5_5e : 0xef_44_44)
      // Forward-facing triangle (editor-side overlay). The cursor group is
      // already yawed so +Z faces out of the wall, so the door's front is +Z.
      // The indicator rides at the sill (`indicatorYOffset`, the door's base).
      useFacingPose.getState().set({
        position: [worldPosition[0], worldPosition[1] + indicatorYOffset, worldPosition[2]],
        rotationY: cursorRotationY,
        depth: resolveOpeningFrameDepth(
          { frameDepth: draftRef.current?.frameDepth },
          hostThickness,
        ),
      })
    }

    // Off-host fallback: hide the wireframe outline and float the real door
    // geometry (tinted invalid) at the cursor so the armed tool is visible.
    // `sideFlip` (R) flips the facing: a back facing is a π yaw on the floating
    // ghost, and the door swing/hinge geometry reads `side`.
    const showGhostAt = (position: [number, number, number]) => {
      if (cursorGroupRef.current) cursorGroupRef.current.visible = false
      setFallbackPose({
        position,
        rotationY: sideFlip ? Math.PI : 0,
        side: sideFlip ? 'back' : 'front',
      })
      const preview = fallbackPreview()
      const halfWidth = preview.width / 2 + 0.5
      const wall = WallNodeSchema.parse({
        end: [position[0] + halfWidth, position[2]],
        id: fallbackWallId,
        start: [position[0] - halfWidth, position[2]],
        thickness: 0.1,
      })
      const ghost = DoorNode.parse({
        ...preview,
        metadata: { isTransient: true },
        parentId: wall.id,
        position: [halfWidth, preview.height / 2, 0],
        rotation: [0, sideFlip ? Math.PI : 0, 0],
        side: sideFlip ? 'back' : 'front',
        wallId: wall.id,
      })
      publishPlacementPreview(ghost, wall)
      useAlignmentGuides.getState().clear()
      clearOpeningGuides3D()
      // Off-host (invalid) floating ghost — no direction triangle.
      useFacingPose.getState().clear()
    }

    const showRoofFallbackCursor = (event: RoofEvent) => {
      const [x, , z] = worldToSelectedBuildingLocal(roofFallbackPoint.set(...event.position))
      showGhostAt([x, getLevelYOffset() + FALLBACK_HEIGHT / 2, z])
    }

    const showWallFallbackCursor = (event: WallEvent) => {
      const [x, , z] = worldToSelectedBuildingLocal(roofFallbackPoint.set(...event.position))
      showGhostAt([x, getLevelYOffset() + FALLBACK_HEIGHT / 2, z])
    }

    // Settle a wall target: alignment snap → clamp → overlap check. Pure read.
    const resolveWallPlacement = (
      wall: WallNode,
      rawLocalX: number,
      width: number,
      height: number,
      applySnap: boolean,
      ignoreId?: string,
      rotationY = 0,
    ) => {
      // Along-wall alignment guides are DISPLAYED in every snapping mode; the
      // magnetic pull onto them is applied only when `applySnap` (magnetic
      // "lines" mode). The grid component lives in `snapToHalf`, which is itself
      // mode-aware (raw cursor when grid is off).
      const draft = draftRef.current
      const size = getDoorOpeningSize({ ...draft, width, height })
      const offset = size.leafOffsetX * openingHostFacing({ rotation: [0, rotationY, 0] })
      const facingX = doorPositionForFacing(
        {
          ...draft,
          width,
          height,
          rotation: [0, 0, 0],
          position: [rawLocalX + size.leafOffsetX, height / 2, 0],
        },
        [0, rotationY, 0],
      )[0]
      const localX = resolveWallSlideAlignment({
        wallNode: wall,
        rawLocalX: facingX - offset,
        width: size.width,
        candidates: alignmentCandidates,
        applySnap,
      })
      const cut = clampToWall(
        wall,
        localX + offset,
        width,
        height,
        { ...draft, rotation: [0, rotationY, 0] },
        useScene.getState().nodes,
      )
      const fittedSize = getDoorOpeningSize({
        ...draft,
        width,
        height,
        transomHeight: cut.transomHeight ?? draft?.transomHeight,
      })
      const clampedX = cut.clampedX
      const clampedY = cut.clampedY
      const valid =
        cut.fits &&
        !hasWallChildOverlap(
          wall.id,
          useScene.getState().nodes,
          cut.clampedX - offset,
          cut.clampedY + (fittedSize.height - height) / 2,
          fittedSize.width,
          fittedSize.height,
          ignoreId,
        )
      return { clampedX, clampedY, valid, transomHeight: cut.transomHeight }
    }

    // Shared create/update path for the wall draft — used by the direct
    // wall-mesh hover and the floor proximity snap. Reuses the existing draft
    // (reparenting only on an actual wall change to avoid churning the host's
    // children array, which flashes 0-vertex wall geometry in WebGPU).
    const applyWallTarget = (args: {
      wall: WallNode
      rawLocalX: number
      side: 'front' | 'back'
      itemRotation: number
      swingSide: 'front' | 'back'
      cursorRotationY: number
      applySnap: boolean
    }) => {
      const { wall, rawLocalX, side, itemRotation, swingSide, cursorRotationY, applySnap } = args
      const placed = placedDoorFields()
      const width = draftRef.current?.width ?? placed.width ?? 0.9
      const height = draftRef.current?.height ?? placed.height ?? 2.1

      if (!draftRef.current) {
        const node = DoorNode.parse({
          ...placed,
          position: [0, height / 2, 0],
          rotation: [0, itemRotation, 0],
          side,
          wallId: wall.id,
          parentId: wall.id,
          metadata: { isTransient: true },
        })
        createDraft(node, wall.id as AnyNodeId)
        draftRef.current = node
      }

      const { clampedX, clampedY, valid, transomHeight } = resolveWallPlacement(
        wall,
        rawLocalX,
        width,
        height,
        applySnap,
        draftRef.current.id,
        itemRotation,
      )
      // The leaf swings into the side the cursor is on (R sends it to the other side).
      const swingDirection = placementSwing(draftRef.current, itemRotation, swingSide)

      if (wall.id === draftRef.current.parentId) {
        useScene.getState().updateNode(draftRef.current.id, {
          position: [clampedX, clampedY, 0],
          ...(transomHeight === undefined ? {} : { transomHeight }),
          rotation: [0, itemRotation, 0],
          side,
          swingDirection,
        })
        markHostDirty(wall.id)
      } else {
        useScene.getState().updateNode(draftRef.current.id, {
          position: [clampedX, clampedY, 0],
          ...(transomHeight === undefined ? {} : { transomHeight }),
          rotation: [0, itemRotation, 0],
          side,
          swingDirection,
          parentId: wall.id,
          wallId: wall.id,
          // The draft may arrive from a roof-segment face hover.
          roofSegmentId: undefined,
          roofFace: undefined,
        })
      }
      publishDraftPreview(wall)

      updateCursor(
        wallLocalToWorld(
          wall,
          clampedX,
          clampedY,
          getLevelYOffset(),
          getSlabElevationForWall(wall),
        ),
        cursorRotationY,
        valid,
        -height / 2,
        getWallThickness(wall),
      )

      if (draftRef.current) {
        publishOpeningGuidesForWallEvent({
          wall,
          movingId: draftRef.current.id,
          centerS: clampedX,
          centerY: clampedY,
          width,
          height,
          includeVertical: false,
          levelYOffset: getLevelYOffset(),
          slabElevation: getSlabElevationForWall(wall),
        })
      }
      return { clampedX, clampedY, valid }
    }

    // Promote the draft into a permanent door. Shared by the wall-mesh click
    // and the floor proximity click.
    const commitDoorAtWall = (
      wall: WallNode,
      clampedX: number,
      clampedY: number,
      side: 'front' | 'back',
      itemRotation: number,
      swingSide: 'front' | 'back',
    ) => {
      const draft = draftRef.current
      if (!draft) return
      clearPlacementPreview()
      draftRef.current = null
      hostKind = null

      deleteDraft(draft.id)
      useScene.temporal.getState().resume()

      const levelId = getLevelId()
      const state = useScene.getState()
      const doorCount = Object.values(state.nodes).filter((n) => {
        if (n.type !== 'door') return false
        const w = n.parentId ? state.nodes[n.parentId as AnyNodeId] : undefined
        return w?.parentId === levelId
      }).length

      // On a railing the door becomes a gap in the guard, as tall as the guard.
      const railingGap = isRailingWall(wall) ? railingOpeningFields(wall) : null
      const node = DoorNode.parse({
        name: `${railingGap ? 'Opening' : 'Door'} ${doorCount + 1}`,
        position: [
          clampedX,
          railingGap ? clampedY + (railingGap.height - draft.height) / 2 : clampedY,
          0,
        ],
        rotation: [0, itemRotation, 0],
        side,
        wallId: wall.id,
        parentId: wall.id,
        width: draft.width,
        height: draft.height,
        sidelightLeft: draft.sidelightLeft,
        sidelightRight: draft.sidelightRight,
        transomHeight: draft.transomHeight,
        slidingStyle: draft.slidingStyle,
        doorCategory: draft.doorCategory,
        doorType: draft.doorType,
        leafCount: draft.leafCount,
        operationState: draft.operationState,
        slideDirection: draft.slideDirection,
        trackStyle: draft.trackStyle,
        garagePanelCount: draft.garagePanelCount,
        casingFaceA: draft.casingFaceA,
        casingFaceB: draft.casingFaceB,
        casingWidth: draft.casingWidth,
        frameThickness: draft.frameThickness,
        threshold: draft.threshold,
        thresholdHeight: draft.thresholdHeight,
        hingesSide: draft.hingesSide,
        swingDirection: placementSwing(draft, itemRotation, swingSide),
        segments: draft.segments,
        contentPadding: draft.contentPadding,
        handle: draft.handle,
        handleHeight: draft.handleHeight,
        handleSide: draft.handleSide,
        doorCloser: draft.doorCloser,
        panicBar: draft.panicBar,
        panicBarHeight: draft.panicBarHeight,
        ...railingGap,
      })

      useScene.getState().createNode(node, wall.id as AnyNodeId)
      useViewer.getState().setSelection({ selectedIds: [node.id] })
      triggerSFX('sfx:structure-build')
      useAlignmentGuides.getState().clear()
      clearOpeningGuides3D()
      if (useEditor.getState().getContinuation('point') === 'repeat') {
        useScene.temporal.getState().pause()
        alignmentCandidates = collectWallOpeningAlignmentCandidates(useScene.getState().nodes, '')
      } else {
        hideCursor()
        useEditor.getState().setTool(null)
      }
    }

    // ── Direct wall-mesh hover ──────────────────────────────────────
    const onWallHover = (event: WallEvent) => {
      hostKind = 'wall'
      lastMeshEventTime = event.nativeEvent?.timeStamp ?? -1
      if (
        !isValidWallSideFace(event.normal) ||
        isCurvedWall(event.node) ||
        !placementAcceptsLevel(event.node.parentId)
      ) {
        wallLevelId = null
        destroyDraft()
        showWallFallbackCursor(event)
        return
      }
      wallLevelId = event.node.parentId
      lastWallEvent = event

      // An outside wall's door faces out whichever face is hovered, as add_door places it; the
      // leaf still swings into the hovered side (R flips facing and swing together).
      const hovered = getSideFromNormal(event.normal)
      const swingSide = sideFlip ? (hovered === 'front' ? 'back' : 'front') : hovered
      const faceSide = placedDoorFace(event.node, hovered)
      const side = sideFlip ? (faceSide === 'front' ? 'back' : 'front') : faceSide
      const flipOffset = sideFlip ? Math.PI : 0
      const itemRotation = (faceSide === 'back' ? Math.PI : 0) + flipOffset
      const cursorRotation =
        // World yaw of a wall CHILD (-wallAngle + itemRotation, which already
        // carries the flip) — `calculateCursorRotation` was π off, pointing
        // the facing triangle at the far side of the wall (see
        // MoveDoorTool.applyPreview).
        itemRotation -
        Math.atan2(event.node.end[1] - event.node.start[1], event.node.end[0] - event.node.start[0])
      applyWallTarget({
        wall: event.node,
        rawLocalX: event.localPosition[0],
        side,
        itemRotation,
        swingSide,
        cursorRotationY: cursorRotation,
        applySnap: isMagneticSnapActive(),
      })
      event.stopPropagation()
    }

    const onWallClick = (event: WallEvent) => {
      if (!draftRef.current) return
      if (
        !isValidWallSideFace(event.normal) ||
        isCurvedWall(event.node) ||
        !placementAcceptsLevel(event.node.parentId)
      ) {
        return
      }
      wallLevelId = event.node.parentId

      const hovered = getSideFromNormal(event.normal)
      const swingSide = sideFlip ? (hovered === 'front' ? 'back' : 'front') : hovered
      const faceSide = placedDoorFace(event.node, hovered)
      const side = sideFlip ? (faceSide === 'front' ? 'back' : 'front') : faceSide
      const itemRotation = (faceSide === 'back' ? Math.PI : 0) + (sideFlip ? Math.PI : 0)
      const { clampedX, clampedY, valid } = resolveWallPlacement(
        event.node,
        event.localPosition[0],
        draftRef.current.width,
        draftRef.current.height,
        isMagneticSnapActive(),
        draftRef.current.id,
        itemRotation,
      )
      // Alt force-places over a collision (the draft stays red as a warning).
      if (!valid && event.nativeEvent?.altKey !== true) return

      commitDoorAtWall(event.node, clampedX, clampedY, side, itemRotation, swingSide)
      event.stopPropagation()
    }

    // XR runtimes deliver selectend as a grid click, but do not replay the
    // R3F wall pointer-up event. Commit the latest valid wall hover so a
    // controller/hand release places the opening on the wall it visibly hit.
    const onXRGridClick = (event: GridEvent) => {
      if (event.nativeEvent?.pointerType !== 'xr' || !lastWallEvent) return
      onWallClick(lastWallEvent)
    }

    const onWallLeave = (event: WallEvent) => {
      if (!shouldHandleOpeningHostLeave(event.nativeEvent)) return
      if (hostKind !== 'wall') return
      lastWallEvent = null
      wallLevelId = null
      destroyDraft()
      hideCursor()
      hostKind = null
    }

    // ── Floor free-follow ───────────────────────────────────────────
    // Over open floor the ghost follows the cursor like a moving item. It does
    // NOT snap from proximity — snapping engages only when the cursor ray
    // actually hovers a wall (onWallHover) or roof face (onRoofHover).
    const onGridFreeFollow = (event: GridEvent) => {
      if (useViewer.getState().cameraDragging) return
      // A wall/roof mesh handler processed this pointermove (shared DOM
      // timeStamp) — it owns the frame and has snapped the draft, so skip the
      // floor follow this tick.
      const ts = event.nativeEvent?.timeStamp ?? -1
      if (
        !shouldFollowOpeningGrid({
          eventTime: ts,
          hasActiveHost: hostKind !== null,
          lastHostEventTime: lastMeshEventTime,
          pointerType: event.nativeEvent?.pointerType,
        })
      )
        return
      // Fresh floor-only frame: the cursor is off any wall/roof. Drop any draft
      // and free-follow the cursor with the invalid (unplaceable) ghost.
      hostKind = null
      lastWallEvent = null
      const [x, y, z] = event.localPosition
      lastFloorPoint = [x, y + FALLBACK_HEIGHT / 2, z]
      destroyDraft()
      showGhostAt(lastFloorPoint)
    }

    // ── Roof-segment wall faces ─────────────────────────────────────
    // The merged roof mesh emits `roof:*`; hits are resolved against the
    // segments' vertical wall faces (base walls + coplanar gable ends).

    const resolveRoofTarget = (event: RoofEvent) =>
      resolveRoofWallOpeningTarget({
        event,
        width: draftRef.current?.width ?? 0.9,
        height: draftRef.current?.height ?? 2.1,
        ignoreId: draftRef.current?.id,
        opening: draftRef.current ?? undefined,
        vertical: { kind: 'bottom-locked' },
      })

    const updateRoofCursor = (target: RoofWallOpeningTarget, roof: RoofNode) => {
      const pose = getRoofWallOpeningCursorPose(target, roof)
      if (pose)
        updateCursor(
          pose.position,
          pose.rotationY,
          target.valid,
          -target.position[1],
          DEFAULT_WALL_THICKNESS,
        )
    }

    const onRoofHover = (event: RoofEvent) => {
      hostKind = 'roof'
      lastMeshEventTime = event.nativeEvent?.timeStamp ?? -1
      const target = resolveRoofTarget(event)
      if (!target) {
        // On the roof but not over a placeable wall face (slope, soffit,
        // or a face the door cannot fit on).
        destroyDraft()
        showRoofFallbackCursor(event)
        return
      }
      const { segment, face, position } = target

      if (draftRef.current && draftRef.current.parentId !== segment.id) destroyDraft()
      if (draftRef.current) {
        useScene.getState().updateNode(draftRef.current.id, {
          position,
          rotation: [0, 0, 0],
          roofFace: face.id,
        })
      } else {
        const node = DoorNode.parse({
          ...placedDoorFields(),
          position,
          rotation: [0, 0, 0],
          side: 'front',
          roofSegmentId: segment.id,
          roofFace: face.id,
          parentId: segment.id,
          metadata: { isTransient: true },
        })
        createDraft(node, segment.id as AnyNodeId)
        draftRef.current = node
      }
      publishDraftPreview(segment)
      // Opening guides are wall-specific; clear them while over a roof face.
      clearOpeningGuides3D()
      updateRoofCursor(target, event.node as RoofNode)
      event.stopPropagation()
    }

    const onRoofClick = (event: RoofEvent) => {
      if (!draftRef.current?.roofSegmentId) return
      const target = resolveRoofTarget(event)
      // Alt force-places over a colliding roof-face target (see onWallClick).
      if (!target) return
      if (!target.valid && event.nativeEvent?.altKey !== true) return
      const { segment, face, position } = target

      const draft = draftRef.current
      clearPlacementPreview()
      draftRef.current = null
      hostKind = null

      deleteDraft(draft.id)
      useScene.temporal.getState().resume()

      const state = useScene.getState()
      const doorCount = Object.values(state.nodes).filter(
        (n) => n.type === 'door' && (n as DoorNode).roofSegmentId !== undefined,
      ).length

      const node = DoorNode.parse({
        name: `Door ${doorCount + 1}`,
        position,
        rotation: [0, 0, 0],
        side: 'front',
        roofSegmentId: segment.id,
        roofFace: face.id,
        parentId: segment.id,
        width: draft.width,
        height: draft.height,
        sidelightLeft: draft.sidelightLeft,
        sidelightRight: draft.sidelightRight,
        transomHeight: draft.transomHeight,
        slidingStyle: draft.slidingStyle,
        doorCategory: draft.doorCategory,
        doorType: draft.doorType,
        leafCount: draft.leafCount,
        operationState: draft.operationState,
        slideDirection: draft.slideDirection,
        trackStyle: draft.trackStyle,
        garagePanelCount: draft.garagePanelCount,
        casingFaceA: draft.casingFaceA,
        casingFaceB: draft.casingFaceB,
        casingWidth: draft.casingWidth,
        frameThickness: draft.frameThickness,
        threshold: draft.threshold,
        thresholdHeight: draft.thresholdHeight,
        hingesSide: draft.hingesSide,
        swingDirection: draft.swingDirection,
        segments: draft.segments,
        contentPadding: draft.contentPadding,
        handle: draft.handle,
        handleHeight: draft.handleHeight,
        handleSide: draft.handleSide,
        doorCloser: draft.doorCloser,
        panicBar: draft.panicBar,
        panicBarHeight: draft.panicBarHeight,
      })

      useScene.getState().createNode(node, segment.id as AnyNodeId)
      // Rebuild the segment (and the merged roof) so the wall brush
      // picks up the new opening cut.
      useScene.getState().dirtyNodes.add(segment.id as AnyNodeId)
      useViewer.getState().setSelection({ selectedIds: [node.id] })
      triggerSFX('sfx:structure-build')
      if (useEditor.getState().getContinuation('point') === 'repeat') {
        useScene.temporal.getState().pause()
      } else {
        hideCursor()
        useEditor.getState().setTool(null)
      }
      event.stopPropagation()
    }

    const onRoofLeave = () => {
      if (hostKind !== 'roof') return
      destroyDraft()
      hideCursor()
      hostKind = null
    }

    const onCancel = () => {
      destroyDraft()
      hideCursor()
      hostKind = null
    }

    // R flips the door's facing side mid-placement (front ↔ back), like the
    // committed-selected R flip. ALWAYS toggles the persistent flip intent —
    // never a no-op (the old `!lastWallEvent` guard dropped R off-wall and before
    // the first wall hover, so it "needed two presses"). Then re-renders whatever
    // preview is current so the flip shows live and matches commit.
    const onKeyDown = (e: KeyboardEvent) => {
      const key = e.key.toLowerCase()
      if (key !== 'r' && key !== 'o' && key !== 'l') return
      if (e.repeat) return
      const t = e.target as HTMLElement | null
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return
      if (key !== 'r' && (e.metaKey || e.ctrlKey || e.altKey)) return
      e.preventDefault()
      if (key !== 'r') {
        // O / L cycle the chips; the store subscription re-previews.
        if (key === 'o') useDoorPlacement.getState().cycleType()
        else useDoorPlacement.getState().cycleStyle()
        triggerSFX('sfx:item-rotate')
        return
      }
      sideFlip = !sideFlip
      triggerSFX('sfx:item-rotate')
      if (lastWallEvent) {
        // On a wall: re-resolve + re-preview with the flipped side.
        onWallHover(lastWallEvent)
      } else if (lastFloorPoint) {
        // Off-wall: re-render the floating ghost (showGhostAt reads `sideFlip`).
        showGhostAt(lastFloorPoint)
      }
      // else: no preview yet — `sideFlip` is set, so the first hover/follow uses it.
    }

    emitter.on('wall:enter', onWallHover)
    emitter.on('wall:move', onWallHover)
    emitter.on('wall:click', onWallClick)
    emitter.on('grid:click', onXRGridClick)
    emitter.on('wall:leave', onWallLeave)
    emitter.on('roof:enter', onRoofHover)
    emitter.on('roof:move', onRoofHover)
    emitter.on('roof:click', onRoofClick)
    emitter.on('roof:leave', onRoofLeave)
    emitter.on('grid:move', onGridFreeFollow)
    emitter.on('tool:cancel', onCancel)
    window.addEventListener('keydown', onKeyDown)
    // A chip changed (key or click): the draft takes the new type and style, then re-previews.
    const unsubscribePlacement = useDoorPlacement.subscribe(() => {
      const draft = draftRef.current
      if (draft) {
        useScene.getState().updateNode(draft.id, placedDoorFields())
        const live = useScene.getState().nodes[draft.id as AnyNodeId]
        if (live?.type === 'door') draftRef.current = live
      }
      const parent = draft?.parentId ? useScene.getState().nodes[draft.parentId as AnyNodeId] : null
      if (lastWallEvent) onWallHover(lastWallEvent)
      else if (parent) publishDraftPreview(parent)
      else if (lastFloorPoint) showGhostAt(lastFloorPoint)
    })
    // Placement tracks the cursor through wall events; keep walls hidden by
    // the wall-mode pass (X-ray 'down' mode) pointer-targetable while the
    // tool is active so a new door still snaps onto them (see the wall
    // renderer's pointer transparency).
    const releaseHiddenWallHold = holdHiddenWallPointerEvents()

    return () => {
      destroyDraft()
      for (const end of draftHistoryEnds.values()) end()
      hideCursor()
      clearPlacementPreview()
      useAlignmentGuides.getState().clear()
      clearOpeningGuides3D()
      releaseHiddenWallHold()
      useScene.temporal.getState().resume()
      emitter.off('wall:enter', onWallHover)
      emitter.off('wall:move', onWallHover)
      emitter.off('wall:click', onWallClick)
      emitter.off('grid:click', onXRGridClick)
      emitter.off('wall:leave', onWallLeave)
      emitter.off('roof:enter', onRoofHover)
      emitter.off('roof:move', onRoofHover)
      emitter.off('roof:click', onRoofClick)
      emitter.off('roof:leave', onRoofLeave)
      emitter.off('grid:move', onGridFreeFollow)
      emitter.off('tool:cancel', onCancel)
      window.removeEventListener('keydown', onKeyDown)
      unsubscribePlacement()
    }
  }, [])

  // Cursor geometry: door outline. Static dims, so build it once and dispose on
  // unmount rather than reallocating (and orphaning) an EdgesGeometry on every
  // re-render during placement.
  const edgesGeo = useMemo(() => {
    const boxGeo = new BoxGeometry(
      FALLBACK_WIDTH,
      FALLBACK_HEIGHT,
      resolveOpeningFrameDepth({}, DEFAULT_WALL_THICKNESS),
    )
    const geo = new EdgesGeometry(boxGeo)
    boxGeo.dispose()
    return geo
  }, [])
  useEffect(() => () => edgesGeo.dispose(), [edgesGeo])

  return (
    <>
      <group ref={cursorGroupRef} visible={false}>
        <lineSegments
          geometry={edgesGeo}
          layers={EDITOR_LAYER}
          material={edgeMaterial}
          ref={edgesRef}
        />
      </group>
      {fallbackPose && (
        <group position={fallbackPose.position} rotation-y={fallbackPose.rotationY}>
          <DoorPreview invalid node={ghostStub} />
        </group>
      )}
    </>
  )
}

export default DoorTool
