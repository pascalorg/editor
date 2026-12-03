import {
  type AnyNode,
  type AnyNodeId,
  beginSceneHistoryDraft,
  type CornerSnap,
  createSnapEaser,
  DEFAULT_WALL_THICKNESS,
  type DormerEvent,
  type DormerNode,
  dormerWallFacePointToDormer,
  emitter,
  evaluateCorner,
  type GridEvent,
  getEffectiveNode,
  getWallThickness,
  holdHiddenWallPointerEvents,
  isCurvedWall,
  isRailingWall,
  prefersReducedMotion,
  type RoofEvent,
  type RoofNode,
  resolveOpeningFrameDepth,
  runAsSingleSceneHistoryStep,
  sceneRegistry,
  spatialGridManager,
  useLiveNodeOverrides,
  useScene,
  type WallEvent,
  type WallNode,
  WallNode as WallNodeSchema,
  type WindowEvent,
  WindowNode,
} from '@pascal-app/core'
import { windowTakesStyle } from '@pascal-app/core/building'
import {
  calculateItemRotation,
  clearPlacementSurface,
  EDITOR_LAYER,
  getSideFromNormal,
  isMagneticSnapActive,
  isTypingTarget,
  isValidWallSideFace,
  placementAcceptsLevel,
  publishPlacementSurface,
  snapToHalf,
  triggerSFX,
  useAlignmentGuides,
  useEditor,
  useFacingPose,
  usePlacementPreview,
  useRegistryToolContext,
} from '@pascal-app/editor'
import { useEffect, useMemo, useRef, useState } from 'react'
import { BoxGeometry, EdgesGeometry, type Group, type LineSegments, Vector3 } from 'three'
import { LineBasicNodeMaterial } from 'three/webgpu'
import {
  type DormerWindowTarget,
  dormerEventFromHostedWindow,
  getDormerWindowWorldNormal,
  getDormerWindowWorldYaw,
  resolveDormerWindowTarget,
} from '../shared/dormer-wall-opening-placement'
import {
  shouldFollowOpeningGrid,
  shouldHandleOpeningHostLeave,
} from '../shared/opening-grid-follow'
import {
  clearOpeningGuides3D,
  publishOpeningGuidesForWallEvent,
  resolveSillSnap,
} from '../shared/opening-guides-runtime'
import {
  getRoofWallOpeningCursorPose,
  type RoofWallOpeningTarget,
  resolveRoofWallOpeningTarget,
  worldToSelectedBuildingLocal,
} from '../shared/roof-wall-opening-placement'
import { wallEventFromGrid } from '../shared/wall-event-from-grid'
import {
  collectWallOpeningAlignmentCandidates,
  resolveWallSlideAlignment,
} from '../shared/wall-opening-alignment'
import { showCornerCue, snappingTurnedOff } from './corner-cue'
import { fuseAtCorner } from './corner-fuse'
import { WindowFloorProjection } from './floor-projection'
import { placedWindowFields, useWindowPlacement } from './placement'
import WindowPreview from './preview'
import {
  clampToWall,
  DEFAULT_WINDOW_SILL_M,
  hasWallChildOverlap,
  wallLocalToWorld,
} from './window-math'

// Shared edge material — reuse across renders, just toggle color
const edgeMaterial = new LineBasicNodeMaterial({
  color: 0xef_44_44, // red-500 default (invalid)
  linewidth: 3,
  depthTest: false,
  depthWrite: false,
})

const FALLBACK_WIDTH = 1.5
const FALLBACK_HEIGHT = 1.5
// Off-wall ghost lift = the default sill, so the floating preview matches the
// sill the floor-cursor placement commits at.
const FALLBACK_SILL_LIFT = DEFAULT_WINDOW_SILL_M
// Default sill centre for a window snapped from the floor (the floor cursor
// carries no wall-face height): the default sill + half the default height.
const DEFAULT_SILL_CENTER_Y = DEFAULT_WINDOW_SILL_M + FALLBACK_HEIGHT / 2
const roofFallbackPoint = new Vector3()

// What currently owns the cursor frame: a wall/roof mesh hover, or null when
// the cursor is over open floor (the grid handler then free-follows).
type HostKind = 'wall' | 'roof' | 'dormer' | null

/**
 * Window tool — places WindowNodes on walls and on roof-segment wall
 * faces (the generated base walls under a roof, including coplanar gable
 * ends — a window can sit in the gable pediment).
 *
 * The ghost follows the cursor everywhere (like moving an item): over open
 * floor it floats as an invalid (unplaceable) ghost; the moment the cursor ray
 * hovers a wall (or roof-segment face) the real draft snaps onto it. Snapping
 * engages only on an actual mesh hover — no proximity magnet.
 */
const WindowTool: React.FC = () => {
  const { activeLevelId, isCameraDragging, selectNode } = useRegistryToolContext()
  const draftRef = useRef<WindowNode | null>(null)
  const cursorGroupRef = useRef<Group>(null!)
  const edgesRef = useRef<LineSegments>(null!)

  // Off-host floating ghost: the real window geometry follows the cursor
  // over the grid (tinted invalid). Mutually exclusive with the on-host draft.
  // `floorY` feeds the floor "shadow" projection; `side` carries the R-flip so
  // the floating ghost faces the side that will be committed.
  const [fallbackPose, setFallbackPose] = useState<{
    position: [number, number, number]
    rotationY: number
    floorY: number
    side: WindowNode['side']
  } | null>(null)

  const placedType = useWindowPlacement((state) => state.type)
  const placedStyle = useWindowPlacement((state) => state.style)
  // Ghost preview node — zeroed transform + the live facing side (rebuilds on R) and the
  // chips' type and style (rebuilds on O / L).
  // biome-ignore lint/correctness/useExhaustiveDependencies: placedWindowFields reads the chips' store
  const ghostStub = useMemo(
    () =>
      WindowNode.parse({
        ...placedWindowFields(),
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
    const createDraft = (node: WindowNode, parentId: AnyNodeId) => {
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
      WindowNode.parse({
        ...placedWindowFields(),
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
      if (live?.type !== 'window') return
      draftRef.current = live
      publishPlacementPreview(getEffectiveNode(live), parentNode)
    }

    let hostKind: HostKind = null
    // timeStamp of the most recent wall/roof mesh event. A wall/roof hover and
    // the grid raycast from the SAME pointermove share the source DOM event's
    // timeStamp, so the grid handler can detect "a mesh handler already owns
    // this frame" without depending on event order or on a leave firing (node
    // events are suppressed during a camera drag, so a sticky boolean would
    // strand the draft after an orbit; a per-frame timestamp self-heals).
    let lastMeshEventTime = -1
    // R flips the window's facing side mid-placement (front ↔ back); re-applied
    // to the last wall hover so the flip shows live before commit.
    let sideFlip = false
    let lastWallEvent: WallEvent | null = null
    // Placing near a corner: inside the corner zone the ghost snaps its edge to the corner, the
    // window waiting on the other wall is outlined, and the HUD says what a click does. Alt places
    // the window plain.
    let cornerHeld: CornerSnap['end'] | null = null
    // Whether Alt is held: from the keys, and from each new pointer event, which also catches a
    // press made while the canvas did not have focus.
    let altDown = false
    // Alt, or snapping off, places the window where it is clicked.
    const cornerSnapOn = () => !altDown && !snappingTurnedOff()
    const cornerEaser = createSnapEaser()
    let cornerEaseFrame = 0
    const resetCorner = () => {
      cornerHeld = null
      cornerEaser.reset()
      if (cornerEaseFrame) cancelAnimationFrame(cornerEaseFrame)
      cornerEaseFrame = 0
      showCornerCue(null)
    }
    let lastDormerEvent: DormerEvent | null = null
    // Last open-floor cursor point (level-local X/Z) + floor Y, so an R-flip
    // while free-following can re-render the floating ghost with the new facing.
    let lastFloorPoint: { pos: [number, number, number]; floorY: number } | null = null

    // The hovered wall's level while one is hovered: Free placement takes walls on any level.
    let wallLevelId: string | null = null
    const getLevelId = () => wallLevelId ?? activeLevelId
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
      resetCorner()
      const draft = draftRef.current
      if (!draft) {
        clearPlacementPreview()
        return
      }
      const wallId = draft.parentId
      useLiveNodeOverrides.getState().clear(draft.id)
      deleteDraft(draft.id)
      draftRef.current = null
      clearPlacementPreview()
      // Rebuild wall so it removes the cutout from the deleted draft
      if (wallId) markHostDirty(wallId)
    }

    const hideCursor = () => {
      if (cursorGroupRef.current) cursorGroupRef.current.visible = false
      useAlignmentGuides.getState().clear()
      clearOpeningGuides3D()
      setFallbackPose(null)
      useFacingPose.getState().clear()
      clearPlacementSurface()
      clearPlacementPreview()
    }

    // Alignment candidates — anchors of every alignable object; refreshed
    // after each placement. A window aligns by the plan position of its centre
    // (along-wall only; the floor-plane guides don't cover sill height).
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
      // already yawed so +Z faces out of the wall, so the window's front is +Z.
      // The indicator rides at the sill (`indicatorYOffset`).
      useFacingPose.getState().set({
        position: [worldPosition[0], worldPosition[1] + indicatorYOffset, worldPosition[2]],
        rotationY: cursorRotationY,
        depth: resolveOpeningFrameDepth(
          { frameDepth: draftRef.current?.frameDepth },
          hostThickness,
        ),
      })
    }

    // Off-host fallback: hide the wireframe outline and float the real window
    // geometry (tinted invalid) at the cursor so the armed tool is visible.
    const showGhostAt = (position: [number, number, number], floorY: number) => {
      if (cursorGroupRef.current) cursorGroupRef.current.visible = false
      lastFloorPoint = { pos: position, floorY }
      // `sideFlip` (R) flips the facing — back is a π yaw on the floating ghost.
      setFallbackPose({
        position,
        rotationY: sideFlip ? Math.PI : 0,
        floorY,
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
      const ghost = WindowNode.parse({
        ...preview,
        metadata: { isTransient: true },
        parentId: wall.id,
        position: [halfWidth, FALLBACK_SILL_LIFT + preview.height / 2, 0],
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
      showGhostAt(
        [x, getLevelYOffset() + FALLBACK_HEIGHT / 2 + FALLBACK_SILL_LIFT, z],
        getLevelYOffset(),
      )
    }

    const showWallFallbackCursor = (event: WallEvent) => {
      const [x, , z] = worldToSelectedBuildingLocal(roofFallbackPoint.set(...event.position))
      showGhostAt(
        [x, getLevelYOffset() + FALLBACK_HEIGHT / 2 + FALLBACK_SILL_LIFT, z],
        getLevelYOffset(),
      )
    }

    const dormerWindowWorldPosition = (event: DormerEvent, target: DormerWindowTarget) => {
      const point = roofFallbackPoint.set(
        ...dormerWallFacePointToDormer(event.node, target.face, target.position),
      )
      event.object.localToWorld(point)
      return worldToSelectedBuildingLocal(point)
    }

    const applyDormerTarget = (event: DormerEvent, target: DormerWindowTarget) => {
      const side = sideFlip ? 'back' : 'front'
      const itemRotation = sideFlip ? Math.PI : 0

      if (draftRef.current && draftRef.current.parentId !== event.node.id) destroyDraft()
      if (draftRef.current) {
        useLiveNodeOverrides.getState().set(draftRef.current.id, {
          position: target.position,
          rotation: [0, itemRotation, 0],
          side,
          parentId: event.node.id,
          dormerId: event.node.id,
          dormerFace: target.face,
          wallId: undefined,
          roofSegmentId: undefined,
          roofFace: undefined,
        })
      } else {
        const node = WindowNode.parse({
          ...placedWindowFields(),
          position: target.position,
          rotation: [0, itemRotation, 0],
          side,
          parentId: event.node.id,
          dormerId: event.node.id,
          dormerFace: target.face,
          metadata: { isTransient: true },
        })
        createDraft(node, event.node.id as AnyNodeId)
        draftRef.current = node
      }

      publishDraftPreview(event.node)
      clearOpeningGuides3D()
      const worldPosition = dormerWindowWorldPosition(event, target)
      publishPlacementSurface(
        new Vector3(...worldPosition),
        getDormerWindowWorldNormal(event, target),
      )
      updateCursor(
        worldPosition,
        getDormerWindowWorldYaw(event, target),
        target.valid,
        0,
        DEFAULT_WALL_THICKNESS,
      )
    }

    // Sill alignment (snap + guide): a sibling sill/centre/top wins over the
    // grid when within threshold — it's the magnetic ("lines") component for the
    // vertical axis, so it runs only when magnetic snap is on; otherwise the
    // grid `snapToHalf` (itself mode-aware) decides Y. `movingId` is the draft's
    // id once it exists (so it's excluded from the sibling scan), or '' before
    // the draft is created (nothing to exclude yet).
    const resolvePlacementY = (args: {
      wall: WallNode
      movingId: string
      localX: number
      rawLocalY: number
      width: number
      height: number
    }): number => {
      const sillY = isMagneticSnapActive()
        ? resolveSillSnap({
            wall: args.wall,
            movingId: args.movingId,
            localX: args.localX,
            localY: args.rawLocalY,
            width: args.width,
            height: args.height,
            nodes: useScene.getState().nodes,
          })
        : null
      return sillY ?? snapToHalf(args.rawLocalY)
    }

    // Settle a wall target: alignment snap → sill clamp → overlap check.
    const resolveWallPlacement = (
      wall: WallNode,
      rawLocalX: number,
      rawLocalY: number,
      width: number,
      height: number,
      applySnap: boolean,
      cornerSnapOn: boolean,
      ignoreId?: string,
    ) => {
      // Along-wall alignment guides are DISPLAYED in every snapping mode; the
      // magnetic pull onto them is applied only when `applySnap` (magnetic
      // "lines" mode). The grid component lives in `snapToHalf` (mode-aware).
      const localX = resolveWallSlideAlignment({
        wallNode: wall,
        rawLocalX,
        width,
        candidates: alignmentCandidates,
        applySnap,
      })
      const localY = resolvePlacementY({
        wall,
        movingId: ignoreId ?? '',
        localX,
        rawLocalY,
        width,
        height,
      })
      const nodes = useScene.getState().nodes
      const slid = clampToWall(wall, localX, localY, width, height, nodes)
      const { clampedY } = slid
      let clampedX = slid.clampedX
      let fits = slid.fits
      // The corner zone: the edge snaps to the corner, unless a curtain wall's margin keeps it off.
      const found = cornerSnapOn
        ? evaluateCorner(nodes, {
            wallId: wall.id,
            centreX: clampedX,
            width,
            height,
            sillHeight: clampedY - height / 2,
            ignoreId,
            held: cornerHeld,
          })
        : { snap: null, block: null }
      let { snap, block } = found
      if (snap) {
        const settled = clampToWall(wall, snap.centreX, clampedY, width, height, nodes)
        if (Math.abs(settled.clampedX - snap.centreX) > 1e-6) {
          block = { reason: 'curtain', end: snap.end }
          snap = null
        } else {
          clampedX = snap.centreX
          fits = settled.fits
        }
      }
      const valid =
        fits && !hasWallChildOverlap(wall.id, nodes, clampedX, clampedY, width, height, ignoreId)
      return { clampedX, clampedY, valid, snap, block }
    }

    // Shared create/update path for the wall draft — used by the direct
    // wall-mesh hover and the floor proximity snap. Reuses the existing draft
    // (reparenting only on an actual wall change to avoid churning the host's
    // children array, which flashes 0-vertex wall geometry in WebGPU).
    const applyWallTarget = (args: {
      wall: WallNode
      rawLocalX: number
      rawLocalY: number
      side: 'front' | 'back'
      itemRotation: number
      cursorRotationY: number
      applySnap: boolean
      cornerSnapOn: boolean
    }) => {
      const {
        wall,
        rawLocalX,
        rawLocalY,
        side,
        itemRotation,
        cursorRotationY,
        applySnap,
        cornerSnapOn,
      } = args
      const width = draftRef.current?.width ?? 1.5
      const height = draftRef.current?.height ?? 1.5

      if (!draftRef.current) {
        const node = WindowNode.parse({
          ...placedWindowFields(),
          position: [0, DEFAULT_SILL_CENTER_Y, 0],
          rotation: [0, itemRotation, 0],
          side,
          wallId: wall.id,
          parentId: wall.id,
          metadata: { isTransient: true },
        })
        createDraft(node, wall.id as AnyNodeId)
        draftRef.current = node
      }

      const { clampedX, clampedY, valid, snap, block } = resolveWallPlacement(
        wall,
        rawLocalX,
        rawLocalY,
        width,
        height,
        applySnap,
        cornerSnapOn,
        draftRef.current.id,
      )
      cornerHeld = (snap ?? block)?.end ?? null
      showCornerCue(snap, block)
      // The ghost eases into and out of the snap; the click always lands on the snapped place.
      const now = performance.now()
      const shownX = cornerEaser.display(clampedX, snap !== null, now, prefersReducedMotion())
      if (cornerEaser.active(now) && !cornerEaseFrame) {
        cornerEaseFrame = requestAnimationFrame(() => {
          cornerEaseFrame = 0
          if (lastWallEvent) onWallHover(lastWallEvent)
        })
      }

      if (wall.id === draftRef.current.parentId) {
        useLiveNodeOverrides.getState().set(draftRef.current.id, {
          position: [shownX, clampedY, 0],
          rotation: [0, itemRotation, 0],
          side,
        })
        markHostDirty(wall.id)
      } else {
        useLiveNodeOverrides.getState().clear(draftRef.current.id)
        useScene.getState().updateNode(draftRef.current.id, {
          position: [shownX, clampedY, 0],
          rotation: [0, itemRotation, 0],
          side,
          parentId: wall.id,
          wallId: wall.id,
          // The draft may arrive from a roof-segment face hover.
          roofSegmentId: undefined,
          roofFace: undefined,
        })
      }
      publishDraftPreview(wall)

      updateCursor(
        wallLocalToWorld(wall, shownX, clampedY, getLevelYOffset(), getSlabElevationForWall(wall)),
        cursorRotationY,
        valid,
        -clampedY,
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
          includeVertical: true,
          levelYOffset: getLevelYOffset(),
          slabElevation: getSlabElevationForWall(wall),
        })
      }
      return { clampedX, clampedY, valid }
    }

    // Promote the draft into a permanent window. Shared by the wall-mesh click
    // and the floor proximity click.
    const commitWindowAtWall = (
      wall: WallNode,
      clampedX: number,
      clampedY: number,
      side: 'front' | 'back',
      itemRotation: number,
      snap: CornerSnap | null = null,
    ) => {
      const draft = draftRef.current
      if (!draft) return
      clearPlacementPreview()
      resetCorner()
      draftRef.current = null
      hostKind = null

      useLiveNodeOverrides.getState().clear(draft.id)
      deleteDraft(draft.id)
      useScene.temporal.getState().resume()

      const levelId = getLevelId()
      const state = useScene.getState()
      const windowCount = Object.values(state.nodes).filter((n) => {
        if (n.type !== 'window') return false
        const w = n.parentId ? state.nodes[n.parentId as AnyNodeId] : undefined
        return w?.parentId === levelId
      }).length

      const node = WindowNode.parse({
        name: `Window ${windowCount + 1}`,
        position: [clampedX, clampedY, 0],
        rotation: [0, itemRotation, 0],
        side,
        wallId: wall.id,
        parentId: wall.id,
        width: draft.width,
        height: draft.height,
        windowType: draft.windowType,
        operationState: draft.operationState,
        awningDirection: draft.awningDirection,
        casementStyle: draft.casementStyle,
        hingesSide: draft.hingesSide,
        casingFaceA: draft.casingFaceA,
        casingFaceB: draft.casingFaceB,
        casingWidth: draft.casingWidth,
        frameThickness: draft.frameThickness,
        columnRatios: draft.columnRatios,
        rowRatios: draft.rowRatios,
        columnDividerThickness: draft.columnDividerThickness,
        rowDividerThickness: draft.rowDividerThickness,
        sill: draft.sill,
        sillDepth: draft.sillDepth,
        sillThickness: draft.sillThickness,
      })

      // At a corner the window is placed already joined, as one undo step.
      runAsSingleSceneHistoryStep(useScene, () => {
        useScene.getState().createNode(node, wall.id as AnyNodeId)
        if (snap) fuseAtCorner(node.id, snap.waitingId)
      })
      selectNode(node.id)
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

    const commitWindowAtDormer = (dormer: DormerNode, target: DormerWindowTarget) => {
      const draft = draftRef.current
      if (!draft) return
      clearPlacementPreview()
      draftRef.current = null
      hostKind = null

      useLiveNodeOverrides.getState().clear(draft.id)
      deleteDraft(draft.id)
      useScene.temporal.getState().resume()

      const state = useScene.getState()
      const windowCount = Object.values(state.nodes).filter((node) => node.type === 'window').length
      const side = sideFlip ? 'back' : 'front'
      const node = WindowNode.parse({
        name: `Window ${windowCount + 1}`,
        position: target.position,
        rotation: [0, sideFlip ? Math.PI : 0, 0],
        side,
        parentId: dormer.id,
        dormerId: dormer.id,
        dormerFace: target.face,
        width: draft.width,
        height: draft.height,
        material: draft.material,
        slots: draft.slots,
        openingKind: draft.openingKind,
        windowType: draft.windowType,
        operationState: draft.operationState,
        awningDirection: draft.awningDirection,
        casementStyle: draft.casementStyle,
        hingesSide: draft.hingesSide,
        openingShape: draft.openingShape,
        openingRadiusMode: draft.openingRadiusMode,
        openingCornerRadii: draft.openingCornerRadii,
        cornerRadius: draft.cornerRadius,
        archHeight: draft.archHeight,
        casingFaceA: draft.casingFaceA,
        casingFaceB: draft.casingFaceB,
        casingWidth: draft.casingWidth,
        frameThickness: draft.frameThickness,
        columnRatios: draft.columnRatios,
        rowRatios: draft.rowRatios,
        columnDividerThickness: draft.columnDividerThickness,
        rowDividerThickness: draft.rowDividerThickness,
        sill: draft.sill,
        sillDepth: draft.sillDepth,
        sillThickness: draft.sillThickness,
      })

      state.createNode(node, dormer.id as AnyNodeId)
      state.dirtyNodes.add(dormer.id as AnyNodeId)
      selectNode(node.id)
      triggerSFX('sfx:structure-build')
      if (useEditor.getState().getContinuation('point') === 'repeat') {
        useScene.temporal.getState().pause()
      } else {
        hideCursor()
        useEditor.getState().setTool(null)
      }
    }

    // ── Direct wall-mesh hover ──────────────────────────────────────
    const onWallHover = (event: WallEvent) => {
      hostKind = 'wall'
      lastMeshEventTime = event.nativeEvent?.timeStamp ?? -1
      // A railing takes no window: its openings are gaps a door leaves in the guard.
      if (
        !isValidWallSideFace(event.normal) ||
        isCurvedWall(event.node) ||
        isRailingWall(event.node) ||
        !placementAcceptsLevel(event.node.parentId)
      ) {
        wallLevelId = null
        destroyDraft()
        showWallFallbackCursor(event)
        return
      }
      wallLevelId = event.node.parentId
      // The Alt toggle re-runs the last event: only a new one says whether Alt is held.
      if (event !== lastWallEvent) altDown = event.nativeEvent?.altKey === true
      lastWallEvent = event

      const faceSide = getSideFromNormal(event.normal)
      const side = sideFlip ? (faceSide === 'front' ? 'back' : 'front') : faceSide
      const flipOffset = sideFlip ? Math.PI : 0
      const itemRotation = calculateItemRotation(event.normal) + flipOffset
      // World yaw of a wall CHILD: the wall group is yawed -wallAngle and the
      // node carries wall-local `itemRotation` — `calculateCursorRotation` was
      // π off, pointing the facing triangle at the far side of the wall (see
      // MoveDoorTool.applyPreview, which fixed the same class for moves).
      const wallAngle = Math.atan2(
        event.node.end[1] - event.node.start[1],
        event.node.end[0] - event.node.start[0],
      )
      const cursorRotation = itemRotation - wallAngle

      applyWallTarget({
        wall: event.node,
        rawLocalX: event.localPosition[0],
        rawLocalY: event.localPosition[1],
        side,
        itemRotation,
        cursorRotationY: cursorRotation,
        applySnap: isMagneticSnapActive(),
        cornerSnapOn: cornerSnapOn(),
      })
      event.stopPropagation()
    }

    const onWallClick = (event: WallEvent) => {
      if (!draftRef.current) return
      if (
        !isValidWallSideFace(event.normal) ||
        isCurvedWall(event.node) ||
        isRailingWall(event.node) ||
        !placementAcceptsLevel(event.node.parentId)
      ) {
        return
      }
      wallLevelId = event.node.parentId

      const faceSide = getSideFromNormal(event.normal)
      const side = sideFlip ? (faceSide === 'front' ? 'back' : 'front') : faceSide
      const itemRotation = calculateItemRotation(event.normal) + (sideFlip ? Math.PI : 0)

      const { clampedX, clampedY, valid, snap } = resolveWallPlacement(
        event.node,
        event.localPosition[0],
        event.localPosition[1],
        draftRef.current.width,
        draftRef.current.height,
        isMagneticSnapActive(),
        event.nativeEvent?.altKey !== true && cornerSnapOn(),
        draftRef.current.id,
      )
      // Alt force-places over a collision (the draft stays red as a warning).
      if (!valid && event.nativeEvent?.altKey !== true) return

      commitWindowAtWall(event.node, clampedX, clampedY, side, itemRotation, snap)
      event.stopPropagation()
    }

    // XR selectend produces a grid click without replaying the wall mesh's
    // R3F pointer-up event. Use the latest valid wall hover for that release.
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
      if (isCameraDragging()) return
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
      const wallEvent = wallEventFromGrid(
        event,
        activeLevelId,
        useScene.getState().nodes,
        sceneRegistry.nodes,
      )
      if (wallEvent) {
        onWallHover(wallEvent)
        return
      }
      // Fresh floor-only frame: the cursor is off any wall/roof. Drop any draft
      // and free-follow the cursor with the invalid (unplaceable) ghost.
      hostKind = null
      lastWallEvent = null
      const [x, y, z] = event.localPosition
      destroyDraft()
      showGhostAt([x, y + FALLBACK_HEIGHT / 2 + FALLBACK_SILL_LIFT, z], y)
    }

    const onGridPointerUp = (event: GridEvent) => {
      if (isCameraDragging() || !draftRef.current) return
      const wallEvent = wallEventFromGrid(
        event,
        activeLevelId,
        useScene.getState().nodes,
        sceneRegistry.nodes,
      )
      if (wallEvent) onWallClick(wallEvent)
    }

    // ── Dormer wall faces ──────────────────────────────────────────
    // Dormer windows use the same WindowNode mesh and inspector as regular
    // windows, but their host frame is supplied by DormerRenderer.
    const resolveDormerTarget = (event: DormerEvent) =>
      resolveDormerWindowTarget({
        event,
        width: draftRef.current?.width ?? FALLBACK_WIDTH,
        height: draftRef.current?.height ?? FALLBACK_HEIGHT,
        nodes: useScene.getState().nodes,
        ignoreId: draftRef.current?.id,
        snap: snapToHalf,
      })

    const showDormerFallbackCursor = (event: DormerEvent) => {
      const [x, y, z] = worldToSelectedBuildingLocal(roofFallbackPoint.set(...event.position))
      showGhostAt([x, y, z], y)
    }

    const onDormerHover = (event: DormerEvent) => {
      hostKind = 'dormer'
      lastMeshEventTime = event.nativeEvent?.timeStamp ?? -1
      lastDormerEvent = event
      const target = resolveDormerTarget(event)
      if (!target) {
        destroyDraft()
        showDormerFallbackCursor(event)
        return
      }
      applyDormerTarget(event, target)
      event.stopPropagation()
    }

    const onDormerClick = (event: DormerEvent) => {
      if (!draftRef.current || draftRef.current.parentId !== event.node.id) return
      const target = resolveDormerTarget(event)
      if (!target) return
      if (!target.valid && event.nativeEvent?.altKey !== true) return
      commitWindowAtDormer(event.node, target)
      event.stopPropagation()
    }

    const onDormerLeave = () => {
      if (hostKind !== 'dormer') return
      lastDormerEvent = null
      destroyDraft()
      hideCursor()
      hostKind = null
    }

    // The default dormer window is a real WindowNode and therefore sits in
    // front of the dormer body for raycasting. While placing another window,
    // translate hits on that child back into a dormer-local event so the
    // placement tool does not fall through to the ground ghost.
    const dormerEventFromWindow = (event: WindowEvent): DormerEvent | null => {
      const dormerId = event.node.dormerId ?? event.node.parentId
      const dormer = dormerId
        ? (useScene.getState().nodes[dormerId as AnyNodeId] as DormerNode | undefined)
        : undefined
      const object = dormer ? sceneRegistry.nodes.get(dormer.id as AnyNodeId) : undefined
      if (!(dormer?.type === 'dormer' && object)) return null
      return dormerEventFromHostedWindow(event, dormer, object)
    }

    const onDormerWindowHover = (event: WindowEvent) => {
      const dormerEvent = dormerEventFromWindow(event)
      if (dormerEvent) onDormerHover(dormerEvent)
    }

    const onDormerWindowClick = (event: WindowEvent) => {
      const dormerEvent = dormerEventFromWindow(event)
      if (dormerEvent) onDormerClick(dormerEvent)
    }

    const onDormerWindowLeave = (event: WindowEvent) => {
      if (
        event.node.dormerId ||
        useScene.getState().nodes[event.node.parentId as AnyNodeId]?.type === 'dormer'
      ) {
        onDormerLeave()
      }
    }

    // ── Roof-segment wall faces ─────────────────────────────────────
    // The merged roof mesh emits `roof:*`; hits are resolved against the
    // segments' vertical wall faces (base walls + coplanar gable ends),
    // so a window can sit anywhere inside the face profile — including
    // the gable pediment triangle.

    const resolveRoofTarget = (event: RoofEvent) =>
      resolveRoofWallOpeningTarget({
        event,
        width: draftRef.current?.width ?? 1.5,
        height: draftRef.current?.height ?? 1.5,
        ignoreId: draftRef.current?.id,
        vertical: {
          kind: 'free',
          // `snapToHalf` is mode-aware (raw cursor when grid snap is off).
          snap: snapToHalf,
        },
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
        // or a face the window cannot fit on).
        destroyDraft()
        showRoofFallbackCursor(event)
        return
      }
      const { segment, face, position } = target

      if (draftRef.current && draftRef.current.parentId !== segment.id) destroyDraft()
      if (draftRef.current) {
        useLiveNodeOverrides.getState().set(draftRef.current.id, {
          position,
          rotation: [0, 0, 0],
          roofFace: face.id,
        })
      } else {
        const node = WindowNode.parse({
          ...placedWindowFields(),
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

      useLiveNodeOverrides.getState().clear(draft.id)
      deleteDraft(draft.id)
      useScene.temporal.getState().resume()

      const state = useScene.getState()
      const windowCount = Object.values(state.nodes).filter(
        (n) => n.type === 'window' && (n as WindowNode).roofSegmentId !== undefined,
      ).length

      const node = WindowNode.parse({
        name: `Window ${windowCount + 1}`,
        position,
        rotation: [0, 0, 0],
        side: 'front',
        roofSegmentId: segment.id,
        roofFace: face.id,
        parentId: segment.id,
        width: draft.width,
        height: draft.height,
        windowType: draft.windowType,
        operationState: draft.operationState,
        awningDirection: draft.awningDirection,
        casementStyle: draft.casementStyle,
        hingesSide: draft.hingesSide,
        casingFaceA: draft.casingFaceA,
        casingFaceB: draft.casingFaceB,
        casingWidth: draft.casingWidth,
        frameThickness: draft.frameThickness,
        columnRatios: draft.columnRatios,
        rowRatios: draft.rowRatios,
        columnDividerThickness: draft.columnDividerThickness,
        rowDividerThickness: draft.rowDividerThickness,
        sill: draft.sill,
        sillDepth: draft.sillDepth,
        sillThickness: draft.sillThickness,
      })

      useScene.getState().createNode(node, segment.id as AnyNodeId)
      // Rebuild the segment (and the merged roof) so the wall brush
      // picks up the new opening cut.
      useScene.getState().dirtyNodes.add(segment.id as AnyNodeId)
      selectNode(node.id)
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

    // R flips the window's facing side mid-placement (front ↔ back). ALWAYS
    // toggles the persistent flip intent — never a no-op (the old `!lastWallEvent`
    // guard dropped R off-wall / before the first hover). Then re-renders the
    // current preview so the flip shows live and matches commit.
    const onKeyDown = (e: KeyboardEvent) => {
      const key = e.key.toLowerCase()
      if (key !== 'r' && key !== 'o' && key !== 'l') return
      if (key === 'l' && !windowTakesStyle(useWindowPlacement.getState().type)) return
      if (e.repeat) return
      if (isTypingTarget(e.target)) return
      if (key !== 'r' && (e.metaKey || e.ctrlKey || e.altKey)) return
      e.preventDefault()
      if (key !== 'r') {
        // O / L cycle the chips; the store subscription re-previews.
        if (key === 'o') useWindowPlacement.getState().cycleType()
        else useWindowPlacement.getState().cycleStyle()
        triggerSFX('sfx:item-rotate')
        return
      }
      sideFlip = !sideFlip
      triggerSFX('sfx:item-rotate')
      if (lastWallEvent) {
        onWallHover(lastWallEvent)
      } else if (lastDormerEvent) {
        onDormerHover(lastDormerEvent)
      } else if (lastFloorPoint) {
        showGhostAt(lastFloorPoint.pos, lastFloorPoint.floorY)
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
    emitter.on('dormer:enter', onDormerHover)
    emitter.on('dormer:move', onDormerHover)
    emitter.on('dormer:click', onDormerClick)
    emitter.on('dormer:leave', onDormerLeave)
    emitter.on('window:enter', onDormerWindowHover)
    emitter.on('window:move', onDormerWindowHover)
    emitter.on('window:click', onDormerWindowClick)
    emitter.on('window:leave', onDormerWindowLeave)
    emitter.on('grid:move', onGridFreeFollow)
    emitter.on('grid:pointerup', onGridPointerUp)
    emitter.on('tool:cancel', onCancel)
    // Alt turns the corner snap off, and pressing it while hovering says so at once.
    const onAltToggle = (e: KeyboardEvent) => {
      // A field's own Alt (a typed character) is not the placement's.
      if (e.key !== 'Alt' || isTypingTarget(e.target)) return
      const held = e.type === 'keydown'
      if (held === altDown) return
      altDown = held
      if (lastWallEvent) onWallHover(lastWallEvent)
    }
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keydown', onAltToggle)
    window.addEventListener('keyup', onAltToggle)
    // A chip changed (key or click): the draft takes the new type and style, then re-previews.
    const unsubscribePlacement = useWindowPlacement.subscribe(() => {
      const draft = draftRef.current
      if (draft) {
        useScene.getState().updateNode(draft.id, placedWindowFields())
        const live = useScene.getState().nodes[draft.id as AnyNodeId]
        if (live?.type === 'window') draftRef.current = live
      }
      const parent = draft?.parentId ? useScene.getState().nodes[draft.parentId as AnyNodeId] : null
      if (lastWallEvent) onWallHover(lastWallEvent)
      else if (lastDormerEvent) onDormerHover(lastDormerEvent)
      else if (parent) publishDraftPreview(parent)
      else if (lastFloorPoint) showGhostAt(lastFloorPoint.pos, lastFloorPoint.floorY)
    })
    // Placement tracks the cursor through wall events; keep walls hidden by
    // the wall-mode pass (X-ray 'down' mode) pointer-targetable while the
    // tool is active so a new window still snaps onto them (see the wall
    // renderer's pointer transparency).
    const releaseHiddenWallHold = holdHiddenWallPointerEvents()

    return () => {
      destroyDraft()
      for (const end of draftHistoryEnds.values()) end()
      hideCursor()
      resetCorner()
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
      emitter.off('dormer:enter', onDormerHover)
      emitter.off('dormer:move', onDormerHover)
      emitter.off('dormer:click', onDormerClick)
      emitter.off('dormer:leave', onDormerLeave)
      emitter.off('window:enter', onDormerWindowHover)
      emitter.off('window:move', onDormerWindowHover)
      emitter.off('window:click', onDormerWindowClick)
      emitter.off('window:leave', onDormerWindowLeave)
      emitter.off('grid:move', onGridFreeFollow)
      emitter.off('grid:pointerup', onGridPointerUp)
      emitter.off('tool:cancel', onCancel)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keydown', onAltToggle)
      window.removeEventListener('keyup', onAltToggle)
      unsubscribePlacement()
    }
  }, [activeLevelId, isCameraDragging, selectNode])

  // Cursor geometry: window outline rectangle. Static dims, so build it once and
  // dispose on unmount rather than reallocating (and orphaning) an EdgesGeometry
  // on every re-render during placement.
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
          <WindowPreview invalid node={ghostStub} />
        </group>
      )}
      {/* Floor "shadow" projection for the off-host ghost (drop-line + footprint)
          so the elevated window's plan position is legible while placing. */}
      {fallbackPose && (
        <WindowFloorProjection
          centerX={fallbackPose.position[0]}
          centerY={fallbackPose.position[1]}
          centerZ={fallbackPose.position[2]}
          floorY={fallbackPose.floorY}
          rotationY={fallbackPose.rotationY}
          width={FALLBACK_WIDTH}
        />
      )}
    </>
  )
}

export default WindowTool
