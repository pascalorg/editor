'use client'

import {
  type AnyNode,
  type AnyNodeDefinition,
  type AnyNodeId,
  buildFloorplanContext,
  createFloorplanContextExtensions,
  createSceneApi,
  emitter,
  type FloorplanAffordanceSession,
  type FloorplanAnnotationRole,
  type FloorplanGeometry,
  type FloorplanPalette,
  type FloorplanPoint,
  type FloorplanScope,
  type FloorplanWallDimensionFaces,
  floorplanAnnotationObstacleMode,
  floorplanLayerRank,
  floorplanLevelContext,
  floorplanLevelNodes,
  type GeometryContext,
  hidesDescendants,
  isFloorplanAnnotationObstacleGeometry,
  isNodeKindEnabled,
  isRegistryMovable,
  kindsWithFloorplanScope,
  type LiveNodeOverrides,
  type LiveTransform,
  nodeRegistry,
  pauseSceneHistory,
  queryNodes,
  readFloorplanGeometryMetadata,
  resolveBuildingForLevel,
  resolveSelectionProxyId,
  resumeSceneHistory,
  type SlabNode,
  useInteractive,
  useLiveNodeOverrides,
  useLiveTransforms,
  useRegistryVersion,
  useScene,
  WALL_PULL_AFFORDANCE,
  WALL_PUSH_AFFORDANCE,
  type WallPullGripPayload,
  withFloorplanGeometryMetadata,
  withHostLocalTransform,
} from '@pascal-app/core'
import {
  beginPerfAction,
  cancelPerfAction,
  commitPerfAction,
  isTypingTarget,
  useRevealPlanActive,
  useRevealWaiting,
  useViewer,
} from '@pascal-app/viewer'
import {
  FloorplanDimensionRenderer,
  FloorplanGeometryRenderer,
  resolveFloorplanAnnotationUpdate,
  resolveFloorplanLabelAngle,
  selectionModifiersFromEvent,
  updateSvgFloorplanLabelOrientations,
} from '@pascal-app/viewer/ui'
import {
  type ComponentProps,
  memo,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { useShallow } from 'zustand/react/shallow'
import { markToolCancelConsumed } from '../../../hooks/use-keyboard'
import {
  hoverRoomFromHit,
  resolvePlanRoomHit,
  roomPickingEnabled,
  useRoomRecords,
} from '../../../hooks/use-selected-room'
import { useCeilingEditSession } from '../../../lib/ceiling-edit-session'
import {
  AXIS_MOVE_DRAG_LABEL,
  PATH_POINT_DRAG_LABEL,
  ROTATE_HANDLE_DRAG_LABEL,
} from '../../../lib/contextual-help'
import {
  canDirectMoveNode,
  canDirectRotateNode,
  resolveDirectManipulationNode,
  resolveDirectRotationDragDelta,
  resolveDirectRotationPatch,
  resolveMoveActionNode,
  shouldStartDirectMoveDrag,
  snapDirectRotationDelta,
} from '../../../lib/direct-manipulation'
import { translateDrawing } from '../../../lib/drawing-translation'
import { createEditorApi } from '../../../lib/editor-api'
import { isRoomOwnedPlate, roomOwnedPlateDrillTarget } from '../../../lib/floor-footprints'
import {
  type FloorplanAnnotationVisibility,
  filterFloorplanAnnotationGeometry,
} from '../../../lib/floorplan/annotation-visibility'
import { resolveNodeForDrawingType } from '../../../lib/floorplan/drawing-coordination'
import { getFloorplanNodeExtension } from '../../../lib/floorplan/floorplan-extension'
import {
  type FloorplanMode,
  resolveFloorplanAnnotationVisibility,
} from '../../../lib/floorplan/floorplan-mode'
import { clientToPlan } from '../../../lib/floorplan/plan-coords'
import { type FloorplanGestureSession, startFloorplanGesture } from '../../../lib/floorplan-gesture'
import {
  type ActiveInteractionScope,
  boundaryReshapeScope,
  controlPointReshapeScope,
  curveReshapeScope,
  endpointReshapeScope,
  holeEditScope,
  isIdle,
  tangentReshapeScope,
} from '../../../lib/interaction/scope'
import { registryMoveDisabled } from '../../../lib/node-action-movement'
import { runFloorplanWallPush } from '../../../lib/room-handle-drag'
import { selectRoom, selectRoomFromHit } from '../../../lib/room-selection-commands'
import { clickZoneArea, hoverZoneArea } from '../../../lib/room-zone-routing'
import {
  emitCanvasNodeSelection,
  enterBuildingFromPlanHit,
  resolveCanvasBuildingId,
} from '../../../lib/selection-routing'
import { createSessionWrites, type SessionWrites } from '../../../lib/session-writes'
import { sfxEmitter } from '../../../lib/sfx-bus'
import { clearSurfacePlanSnapFeedback } from '../../../lib/surface-plan-snap'
import { paintZoneMembership } from '../../../lib/units'
import { startWallPull } from '../../../lib/wall-pull'
import useDirectManipulationFeedback from '../../../store/use-direct-manipulation-feedback'
import useDrawingView from '../../../store/use-drawing-view'
import useEditor, { isAngleSnapActive, type Mode } from '../../../store/use-editor'
import useFloorplanAnnotationVisibility from '../../../store/use-floorplan-annotation-visibility'
import useFloorplanMode from '../../../store/use-floorplan-mode'
import useInteractionScope, {
  getMovingNode,
  useEndpointReshape,
  useMovingNode,
} from '../../../store/use-interaction-scope'
import { expandSessionSelectionForNode } from '../../../store/use-session-groups'
import { isViewVisible, VIEW_2D } from '../../../store/view-layout'
import { FloorRegionControls2D } from '../../editor/floor-region-controls'
import { startGroupPickUp } from '../../editor/group-actions'
import { classifyParticipant } from '../../editor/group-transform-shared'
import {
  RoomHandleDragPreview2D,
  RoomHandles2D,
  SelectedWallDimensions2D,
  useSelectionDimensionNodes,
} from '../../editor/room-handles-2d'
import { RoomHighlight2D } from '../../editor/room-highlight'
import { RoomLabels2D } from '../../editor/room-labels'
import { suppressBoxSelectForPointer } from '../../tools/select/box-select-state'
import {
  FloorplanGroupSelectionBox,
  startFloorplanGroupMove,
  startFloorplanGroupRotate,
} from '../floorplan-group-move'
import {
  useFloorplanSceneRotation,
  useFloorplanStaticRender,
  useFloorplanStaticUnitsPerPixel,
} from '../floorplan-render-context'
import { resolveSvgAnnotationCollisions, svgAnnotationLabelId } from './floorplan-annotation-layout'
import {
  FloorplanDimensionEditOverlay,
  typeableDimensionAt,
} from './floorplan-dimension-edit-overlay'
import {
  moveArrowPath,
  PLAN_HANDLE_FILL,
  PLAN_HANDLE_HOVER_FILL,
  rotateArrowPaths,
} from './floorplan-handle-glyphs'
import { useFloorplanReveal } from './floorplan-reveal'
import {
  affectedFloorplanSiblingIds,
  useFloorplanEntryNodes,
  useFloorplanTopology,
} from './floorplan-scene'

export { computeAffectedSiblingIds } from './floorplan-invalidation'

/**
 * Registry-driven floor-plan layer.
 *
 * For every node in the active level whose definition exposes
 * `def.floorplan`, builds a `GeometryContext` (with `viewState` so the
 * kind can theme its output), calls the builder, and walks the resulting
 * tree. Static primitives (polygon / line / circle / etc.) defer to
 * `<FloorplanGeometryRenderer>`. Interactive primitives — `hatch`,
 * `hit-line`, `endpoint-handle`, `dimension-label` — render here so they
 * can access the SVG context for pointer events + units-per-pixel.
 *
 * Selection: clicking the entry's `<g>` selects the node. The wall
 * `def.floorplan` also emits a `hit-line` along the centerline so the
 * user can grab the wall body even at zoom levels where the polygon is
 * skinny.
 *
 * 2D endpoint drag: when an `endpoint-handle` is pointer-downed and its
 * `affordance === 'move-endpoint'`, this layer drives the legacy wall
 * endpoint flow inline — snap pointer to walls/grid, run linked-wall
 * cascade, live-update positions with history paused, single undo on
 * commit. The kind-generic abstraction lands once fence + slab + ceiling
 * pick up their 2D drags too (next iteration).
 */
// Handle / hit-area sizes mirror the legacy `FLOORPLAN_ENDPOINT_HANDLE_*`
// constants in floorplan-panel.tsx. Sizes are in screen pixels — the
// dispatcher multiplies by `unitsPerPixel` so handles stay screen-sized
// until the world-space ceiling takes over at extreme zoom-out.
const ENDPOINT_HANDLE_SELECTED_RADIUS_PX = 8
const ENDPOINT_HANDLE_ACTIVE_RADIUS_PX = 9
const ENDPOINT_HANDLE_DOT_RADIUS_PX = 3
const ENDPOINT_HANDLE_ACTIVE_DOT_RADIUS_PX = 4
const ENDPOINT_HIT_STROKE_WIDTH_PX = 18
const ENDPOINT_HOVER_GLOW_STROKE_WIDTH_PX = 16
const ENDPOINT_HOVER_RING_STROKE_WIDTH_PX = 7
const HOVER_TRANSITION = 'opacity 180ms cubic-bezier(0.2, 0, 0, 1)'
const DIRECT_DRAG_THRESHOLD_PX = 4
const DIRECT_ROTATE_EPSILON = 1e-6
const DIRECT_ROTATE_RADIANS_PER_PIXEL = Math.PI / 180
const MAX_HANDLE_UNITS_PER_PIXEL = 0.015
// A wall end's pull grip, in screen pixels out from the end along the wall:
// clear of the end's move grip (its hit ring reaches ~17 px), a short dashed
// leader, then a round button with an outward arrow.
const PULL_GRIP_LEADER_START_PX = 9
const PULL_GRIP_CENTER_PX = 30
const PULL_GRIP_RADIUS_PX = 10
const PULL_GRIP_HIT_RADIUS_PX = 13
const PULL_GRIP_FILL = '#10b981' // emerald-500
const PULL_GRIP_HOVER_FILL = '#059669' // emerald-600

export function resolveFloorplanHandleUnitsPerPixel(unitsPerPixel: number): number {
  return Math.min(unitsPerPixel, MAX_HANDLE_UNITS_PER_PIXEL)
}

const ScaleAwareFloorplanGroupSelectionBox = memo(function ScaleAwareFloorplanGroupSelectionBox(
  props: Omit<ComponentProps<typeof FloorplanGroupSelectionBox>, 'unitsPerPixel'>,
) {
  const unitsPerPixel = useFloorplanStaticUnitsPerPixel()
  return <FloorplanGroupSelectionBox {...props} unitsPerPixel={unitsPerPixel} />
})

type ActiveDrag = {
  pointerId: number
  captureTarget: Element
  /** Key for the visual `active` flag — e.g. `${nodeId}:${endpoint}`. */
  handleId: string
  session: FloorplanGestureSession<FloorplanAffordanceSession>
  /**
   * What the session itself wrote to the scene during `apply()` (legacy
   * sessions only; override-only sessions write nothing). Cancel and commit
   * take back exactly these writes, so a collaborator's edit to the same node
   * mid-drag survives.
   */
  writes: SessionWrites
  historyPaused: boolean
  /**
   * Last plan point handed to `session.apply` (the grab point until the first
   * move). Lets the modifier-key listeners re-run the session immediately on
   * an Alt/Shift flip instead of waiting for the next pointer move.
   */
  lastPlanPoint: FloorplanPoint
  /**
   * Set only for rotate-arrow drags (handles that carry a `pivot`). Drives
   * the live angle wedge + degree readout — the 2D twin of the 3D rotate
   * gizmo's readout. The bearing sweep is measured the same way every
   * rotate affordance measures it: `atan2(pointer − pivot)`.
   */
  rotation?: { pivot: FloorplanPoint; initialAngle: number; radius: number }
  /**
   * Node id of the reshaping scope this drag began (boundary / curve / endpoint
   * edits), so the matching `endIf` on release/cancel tears down exactly this
   * scope. Unset for affordances that drive no snapping scope (resize / rotate).
   */
  reshapeScopeNodeId?: string
}

type FloorplanAffordanceCancelEffects = {
  resumeHistory: () => void
  clearPreview: (id: AnyNodeId) => void
  clearSnapFeedback: () => void
  endReshapeScope: (drag: ActiveDrag) => void
  clearDragFeedback?: () => void
}

export function cancelFloorplanAffordanceDrag(
  dragRef: { current: ActiveDrag | null },
  effects: FloorplanAffordanceCancelEffects,
  pointerId?: number,
): boolean {
  const drag = dragRef.current
  if (!drag || (pointerId !== undefined && pointerId !== drag.pointerId)) return false

  // Clear ownership before cleanup so a queued pointer-up cannot commit the
  // session while cancellation side effects are still running.
  dragRef.current = null

  if (drag.captureTarget.hasPointerCapture?.(drag.pointerId)) {
    drag.captureTarget.releasePointerCapture?.(drag.pointerId)
  }

  drag.writes.revert()
  if (drag.historyPaused) {
    effects.resumeHistory()
    drag.historyPaused = false
  }
  effects.clearSnapFeedback()
  drag.session.cancel?.()
  for (const id of drag.session.affectedIds) effects.clearPreview(id)
  effects.endReshapeScope(drag)
  effects.clearDragFeedback?.()
  cancelPerfAction()
  return true
}

export function subscribeFloorplanAffordanceToolCancel(
  cancelActiveDrag: () => boolean,
  consumeToolCancel: () => void,
): () => void {
  const onToolCancel = () => {
    if (cancelActiveDrag()) consumeToolCancel()
  }
  emitter.on('tool:cancel', onToolCancel)
  return () => emitter.off('tool:cancel', onToolCancel)
}

// Map a floor-plan affordance to the reshaping scope it represents, so the
// dispatcher can drive the contextual snapping HUD (the chip) AND make
// `getActiveSnapContext()` resolve the right mode-set during the edit. Geometry
// edits that set a direction/shape map to a scope; resize / rotate / body-move
// affordances return `null` (no polygon/wall snapping chip). Keyed off the
// affordance name the kinds register (`move-vertex` / `move-edge` / `add-vertex`
// / `curve` / `move-endpoint` / `move-path-point` / `move-segment`).
export function floorplanAffordanceReshapeScope(
  affordance: string,
  nodeId: string,
  payload: unknown,
): ActiveInteractionScope | null {
  if (affordance.includes('vertex') || affordance.includes('edge')) {
    const holeIndex = (payload as { holeIndex?: number } | undefined)?.holeIndex
    return holeIndex !== undefined
      ? holeEditScope({ nodeId, holeIndex, driver: 'floorplan' })
      : boundaryReshapeScope(nodeId, 'floorplan')
  }
  if (affordance.includes('curve')) {
    return curveReshapeScope(nodeId, 'floorplan')
  }
  if (affordance.includes('control-point')) {
    const index = (payload as { index?: number } | undefined)?.index ?? 0
    return controlPointReshapeScope(nodeId, index, 'floorplan')
  }
  if (affordance.includes('tangent')) {
    const target = payload as { index?: number; side?: 'in' | 'out' } | undefined
    return tangentReshapeScope(nodeId, target?.index ?? 0, target?.side ?? 'out', 'floorplan')
  }
  if (affordance.includes('endpoint')) {
    const endpoint = (payload as { endpoint?: 'start' | 'end' } | undefined)?.endpoint ?? 'end'
    return endpointReshapeScope(nodeId, endpoint, 'floorplan')
  }
  // Roof-segment width/depth resize — a no-angle dimension edit, so the
  // no-angle 'polygon' snap set (grid / lines / off) via a boundary scope.
  // Matched exactly so a still-legacy `*-resize` affordance on another kind
  // doesn't get a chip its snap math can't honour yet.
  if (affordance === 'roof-segment-resize') {
    return boundaryReshapeScope(nodeId, 'floorplan')
  }
  // 2D corner rotate-arrow (column / elevator / roof-segment / shelf / spawn /
  // stair). Begin the same handle-drag scope the 3D rotate gizmo uses, label-
  // matched, so the contextual HUD shows the "Shift = rotate freely" hint over
  // the drag. The affordance applies the 15° angle step itself.
  if (affordance.includes('rotate')) {
    return { kind: 'handle-drag', nodeId, handle: ROTATE_HANDLE_DRAG_LABEL }
  }
  // MEP run point and run segment drags: the same handle-drag scopes as their
  // 3D arrows, so they snap in the kind's own context (polygon for runs).
  if (affordance === 'move-path-point') {
    return { kind: 'handle-drag', nodeId, handle: PATH_POINT_DRAG_LABEL }
  }
  if (affordance === 'move-segment') {
    return { kind: 'handle-drag', nodeId, handle: AXIS_MOVE_DRAG_LABEL }
  }
  return null
}

function floorplanAffordancePerfAction(node: AnyNode, affordance: string): string {
  if (affordance.includes('endpoint')) return `drag:${node.type}-endpoint`
  if (affordance.includes('resize')) return 'drag:resize'
  if (affordance.includes('rotate')) return 'drag:rotate'
  if (affordance.includes('move')) return 'drag:move'
  return 'drag:reshape'
}

/**
 * Transient live-rotation readout state. Rebuilt each pointer-move while a
 * rotate-arrow is dragged and cleared on release. World-plan coords.
 */
type RotationOverlayState = {
  pivot: FloorplanPoint
  startAngle: number
  endAngle: number
  radius: number
  /** Swept magnitude in radians, for the degree chip. */
  sweep: number
}

type FloorplanEntryDescriptor = {
  id: AnyNodeId
  node: AnyNode
  dependsOnSiblingInputs: boolean
  ctxOverrides?: FloorplanContextOverrides
  scopeRank?: number
  visibilityRootId?: AnyNodeId
}

/** The focused unit and its members; one stable object per focus change so
 * cached zone geometry invalidates exactly when the focus does. */
export type FloorplanUnitFocus = {
  focusedUnitId: string
  focusedUnitMemberIds: readonly string[]
}

type NodeDeps = {
  automaticDimensions: boolean
  node: AnyNode
  live: LiveTransform | undefined
  unit: 'metric' | 'imperial'
  metricNotation: 'meters' | 'millimeters'
  wallDimensionFaces?: FloorplanWallDimensionFaces
  selected: boolean
  selectedSubId: string | null
  highlighted: boolean
  hovered: boolean
  moving: boolean
  liveOverride: LiveNodeOverrides | undefined
  palette: FloorplanPalette | undefined
  unitFocus: FloorplanUnitFocus | undefined
  siblingEpoch: number
  committedNodes: Record<string, AnyNode> | null
  dependencyNodes: AnyNode[]
  interactiveElevators: unknown
  planLevelId?: string
  ctxOverrides: FloorplanContextOverrides | undefined
}

type CacheEntry = {
  deps: NodeDeps
  base: FloorplanGeometry | null
  overlay: FloorplanGeometry | null
  handles: FloorplanGeometry | null
  node: AnyNode
}

type LevelDataCacheEntry = {
  levelId?: string
  nodes: Record<string, AnyNode>
  liveOverrides: Map<string, LiveNodeOverrides>
  ids: readonly AnyNodeId[]
  value: unknown
}

type FloorplanContextOverrides = {
  children: AnyNode[]
  siblings: AnyNode[]
  parent: AnyNode | null
  outputTransform?: { translate?: FloorplanPoint; rotate?: number }
  trackAllNodes?: boolean
}

export function collectDirectFloorplanScopeNodes(
  nodes: Record<string, AnyNode>,
  parent: AnyNode,
  scope: FloorplanScope,
): AnyNode[] {
  const scopedKinds = new Set(kindsWithFloorplanScope(scope))
  const declaredChildren = new Set(
    Array.isArray((parent as { children?: AnyNodeId[] }).children)
      ? (parent as { children: AnyNodeId[] }).children
      : [],
  )
  return queryNodes(nodes, { type: [...scopedKinds] }).filter(
    (node) =>
      scopedKinds.has(node.type) && (node.parentId === parent.id || declaredChildren.has(node.id)),
  )
}

export function siteToFloorplanTransform(
  buildingPosition: readonly [number, number, number],
  buildingRotationY: number,
): { translate: FloorplanPoint; rotate: number } {
  const cos = Math.cos(buildingRotationY)
  const sin = Math.sin(buildingRotationY)
  return {
    translate: [
      -buildingPosition[0] * cos + buildingPosition[2] * sin,
      -buildingPosition[0] * sin - buildingPosition[2] * cos,
    ],
    rotate: buildingRotationY,
  }
}

type FloorplanLevelDataHook = (args: {
  levelId?: string
  siblings: ReadonlyArray<AnyNode>
  nodes: Record<string, AnyNode>
}) => unknown

type FloorplanRenderPass = 'base' | 'overlay' | 'handles'

const POINTER_CURSOR_STYLE = { cursor: 'pointer' } as const
// Group members advertise the drag-to-move-the-selection gesture.
const MOVE_CURSOR_STYLE = { cursor: 'move' } as const
const NO_POINTER_EVENTS_STYLE = { pointerEvents: 'none' } as const

export function isFloorplanOpeningPlacementState({
  mode,
  tool,
  movingNodeHasWallOpeningPlacement,
}: {
  mode: string
  tool: string | null
  movingNodeHasWallOpeningPlacement: boolean
}): boolean {
  return (
    (mode === 'build' && (tool === 'door' || tool === 'window')) ||
    movingNodeHasWallOpeningPlacement
  )
}

/**
 * Whether a press on an entry belongs to the active tool instead of selecting
 * the entry. Build tools own the plan the way their 3D tools own the canvas,
 * where selection only runs in select mode: a wall drawn onto another wall
 * must place its point (T-junction), not select the wall under the cursor.
 */
export function floorplanEntryYieldsToTool(state: {
  mode: Mode
  openingPlacement: boolean
}): boolean {
  return state.mode === 'build' || state.openingPlacement
}

/**
 * Whether an entry draws its node without edit handles or dimension chrome: a member of a
 * multi-selection, a ceiling outside its edit session, or anything while a build tool is armed (a
 * selected roof keeps its selection for a new plane to join it, but a press near its eave must
 * draw, not resize it).
 */
export function floorplanEntryStripsHandles(state: {
  mode: Mode
  multiSelected: boolean
  ceilingWithoutSession: boolean
}): boolean {
  return state.multiSelected || state.ceilingWithoutSession || state.mode === 'build'
}

function floorplanEntryYieldsToToolNow(): boolean {
  const { mode, tool } = useEditor.getState()
  const movingNode = getMovingNode()
  return floorplanEntryYieldsToTool({
    mode,
    openingPlacement: isFloorplanOpeningPlacementState({
      mode,
      tool,
      movingNodeHasWallOpeningPlacement:
        movingNode != null &&
        !!nodeRegistry.get(movingNode.type)?.capabilities?.wallOpeningPlacement,
    }),
  })
}

// Stable empty sentinel used by per-entry builders while the floor plan is
// hidden; committed scene edits still flow through `useScene`.
const EMPTY_LIVE_OVERRIDES: Map<string, LiveNodeOverrides> = new Map()
const NO_MEMBER_IDS: readonly string[] = []

/** The sub-target address of the clicked primitive's `group.subId`, if it sits in one. */
export function floorplanSubIdFromEvent(event: { target: EventTarget | null }): string | null {
  const target = event.target as Element | null
  return target?.closest?.('[data-sub-id]')?.getAttribute('data-sub-id') ?? null
}

export const FloorplanRegistryLayer = memo(function FloorplanRegistryLayer() {
  const selectedLevelId = useViewer((s) => s.selection.levelId)
  const selectedBuildingId = useViewer((s) => s.selection.buildingId)
  const unit = useViewer((s) => s.unit)
  const metricNotation = useViewer((s) => s.metricNotation)
  const setSelection = useViewer((s) => s.setSelection)
  const nodes = useFloorplanTopology()
  const registryVersion = useRegistryVersion()
  const focusedUnitId = useViewer((s) => s.focusedUnitId)
  const focusedUnitMemberIds = useScene(
    useShallow((s) => {
      const focusedUnit = focusedUnitId ? s.nodes[focusedUnitId] : undefined
      return focusedUnit?.type === 'unit' ? focusedUnit.members : NO_MEMBER_IDS
    }),
  )
  const unitFocus = useMemo<FloorplanUnitFocus | undefined>(
    () => (focusedUnitId ? { focusedUnitId, focusedUnitMemberIds } : undefined),
    [focusedUnitId, focusedUnitMemberIds],
  )
  const installedPlugins = useScene((s) => s.installedPlugins)
  const movingNode = useMovingNode()
  // When a building is being moved, its explicit selection may be
  // cleared as part of the move handoff. Fall back to the
  // mid-drag building id so the dimmed floor keeps rendering
  // throughout the gesture.
  const movingBuildingId =
    movingNode && nodeRegistry.get(movingNode.type)?.capabilities?.floorplanLevelContainer
      ? movingNode.id
      : null
  const ambientBuildingSourceId = selectedBuildingId ?? movingBuildingId

  // When only a building is in scope (no specific level), fall back to
  // its level 0 (or the lowest-indexed level) so the floor still
  // renders as context — dimmed and non-interactive — instead of
  // disappearing entirely.
  const ambientLevelId = useMemo<AnyNodeId | null>(() => {
    if (selectedLevelId || !ambientBuildingSourceId) return null
    const building = nodes[ambientBuildingSourceId]
    if (building?.type !== 'building') return null
    let zero: AnyNodeId | null = null
    let lowestId: AnyNodeId | null = null
    let lowestIdx = Number.POSITIVE_INFINITY
    const childIds = (building as unknown as { children?: AnyNodeId[] }).children ?? []
    for (const childId of childIds) {
      const child = nodes[childId]
      if (child?.type !== 'level') continue
      if (child.level === 0) {
        zero = child.id
        break
      }
      if (child.level < lowestIdx) {
        lowestIdx = child.level
        lowestId = child.id
      }
    }
    return zero ?? lowestId
  }, [selectedLevelId, ambientBuildingSourceId, nodes])

  const levelId = selectedLevelId ?? ambientLevelId
  useRoomRecords(levelId)
  const isAmbient = !selectedLevelId && !!ambientLevelId
  const activeBuildingId = useMemo(
    () => (levelId ? resolveBuildingForLevel(levelId as AnyNodeId, nodes) : null),
    [levelId, nodes],
  )
  const activeBuildingLiveTransform = useLiveTransforms((state) =>
    activeBuildingId ? state.transforms.get(activeBuildingId) : undefined,
  )
  const renderCtx = useFloorplanStaticRender()
  const sceneRotationDeg = renderCtx?.getSceneRotationDeg() ?? 0
  const setMovingNode = useEditor((s) => s.setMovingNode)
  const setMovingNodeOrigin = useEditor((s) => s.setMovingNodeOrigin)
  // Build tools and door / window placement (both build and move) need the
  // SVG's background handlers to run — wall drafting places its point there,
  // and opening placement finds the closest wall via `findClosestWallPoint`
  // and emits `wall:click`. When the user clicks *on top of* a wall, the
  // wall's registry entry would otherwise swallow the click via
  // `handleClickStop` / `handleSelect`, so the tool never sees it. Pass
  // clicks through in that case (`floorplanEntryYieldsToToolNow`).
  const editorMode = useEditor((s) => s.mode)
  const selectionDimensionNodes = useSelectionDimensionNodes()
  const selectionDimensionIds = useMemo(
    () => new Set(selectionDimensionNodes.map((node) => node.id)),
    [selectionDimensionNodes],
  )
  const floorplanSelectionTool = useEditor((s) => s.floorplanSelectionTool)
  const endpointReshape = useEndpointReshape()
  const isMarqueeSelectionActive =
    editorMode === 'select' &&
    floorplanSelectionTool === 'marquee' &&
    !movingNode &&
    !endpointReshape
  // While the floor plan is not on screen (pure 3D view), per-entry live
  // selectors freeze to `undefined` so drag publishes do not re-render the
  // hidden floor-plan tree.
  const floorplanVisible = useEditor((s) => isViewVisible(s, VIEW_2D))
  const drawingType = useDrawingView((s) => s.drawingType)
  const annotationVisibility = useFloorplanAnnotationVisibility((s) => s.visibility)
  const showDimensions = useFloorplanAnnotationVisibility((s) => s.showDimensions)
  const wallDimensionFaces = useFloorplanAnnotationVisibility((s) => s.wallDimensionFaces)
  const floorplanMode = useFloorplanMode((s) => s.mode)
  // Elevator builders read runtime state imperatively, so entries include this
  // rare-changing ref in their cache deps.
  const interactiveElevators = useInteractive((s) => s.elevators)

  // Interactive state lives in refs; only the visible feedback bits go
  // into React state to keep re-renders cheap during drag.
  const dragRef = useRef<ActiveDrag | null>(null)
  const [hoveredHandleId, setHoveredHandleId] = useState<string | null>(null)
  const [activeDragId, setActiveDragId] = useState<string | null>(null)
  const [rotationOverlay, setRotationOverlay] = useState<RotationOverlayState | null>(null)
  const geometryCacheRef = useRef<Map<string, CacheEntry>>(new Map())
  const levelDataCacheRef = useRef<Map<string, LevelDataCacheEntry>>(new Map())
  const [siblingEpochs, setSiblingEpochs] = useState<Map<AnyNodeId, number>>(() => new Map())
  // Per-node sibling epoch (replaces a single global epoch). Bumped only for the
  // nodes affected by this frame's live drags, so an unaffected wall/opening
  // keeps its epoch and stays cached. `prevLiveFlaggedIdsRef` remembers which
  // sibling-dependent nodes were live last frame, so a node that just STOPPED
  // being dragged (override cleared, no commit) still gets one final rebuild to
  // revert — its dependents (host wall, junction neighbours) don't carry its
  // override in their own deps.
  const nodeSiblingEpochRef = useRef<Map<AnyNodeId, number>>(new Map())
  const prevLiveFlaggedIdsRef = useRef<AnyNodeId[]>([])

  const bumpAffectedSiblingEpochs = useCallback(() => {
    if (!floorplanVisible) return

    const sceneNodes = useScene.document.retainedView().nodes
    const liveTransforms = useLiveTransforms.getState().transforms
    const liveOverrides = useLiveNodeOverrides.getState().overrides
    const liveFlaggedIds: AnyNodeId[] = []

    for (const [id] of liveTransforms) {
      const node = sceneNodes[id as AnyNodeId]
      const def = node ? nodeRegistry.get(node.type) : null
      if (
        node &&
        (def?.floorplanDependsOnSiblings ||
          def?.floorplanSiblingOverrides ||
          def?.floorplanAffectedIds)
      ) {
        liveFlaggedIds.push(id as AnyNodeId)
      }
    }
    for (const [id] of liveOverrides) {
      const node = sceneNodes[id as AnyNodeId]
      const def = node ? nodeRegistry.get(node.type) : null
      if (
        node &&
        (def?.floorplanDependsOnSiblings ||
          def?.floorplanSiblingOverrides ||
          def?.floorplanAffectedIds)
      ) {
        liveFlaggedIds.push(id as AnyNodeId)
      }
    }

    const expandFrom = Array.from(new Set([...liveFlaggedIds, ...prevLiveFlaggedIdsRef.current]))
    const affectedSiblingIds = affectedFloorplanSiblingIds(expandFrom, sceneNodes, liveOverrides)
    const nodeSiblingEpochs = nodeSiblingEpochRef.current
    for (const id of affectedSiblingIds) {
      nodeSiblingEpochs.set(id, (nodeSiblingEpochs.get(id) ?? 0) + 1)
    }
    prevLiveFlaggedIdsRef.current = liveFlaggedIds
    if (affectedSiblingIds.size > 0) {
      setSiblingEpochs(new Map(nodeSiblingEpochs))
    }
  }, [floorplanVisible])

  useEffect(() => {
    bumpAffectedSiblingEpochs()
    const unsubscribeTransforms = useLiveTransforms.subscribe(bumpAffectedSiblingEpochs)
    const unsubscribeOverrides = useLiveNodeOverrides.subscribe(bumpAffectedSiblingEpochs)
    return () => {
      unsubscribeTransforms()
      unsubscribeOverrides()
    }
  }, [bumpAffectedSiblingEpochs])

  const pickupGesture = useRef<{
    pointerId: number
    clientX: number
    clientY: number
    id: AnyNodeId
    subId: string | null
    wasSoleSelected: boolean
  } | null>(null)

  useEffect(() => {
    let releaseTimer: ReturnType<typeof setTimeout> | undefined
    const clear = () => {
      clearTimeout(releaseTimer)
      pickupGesture.current = null
    }
    const release = (event: PointerEvent) => {
      const gesture = pickupGesture.current
      if (!gesture || gesture.pointerId !== event.pointerId) return
      // Touch compatibility clicks can arrive in a later task after release.
      clearTimeout(releaseTimer)
      releaseTimer = setTimeout(() => {
        if (pickupGesture.current === gesture) clear()
      }, 500)
    }
    const onEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') clear()
    }
    const stopSelection = useViewer.subscribe((state, previous) => {
      if (state.selection !== previous.selection || state.selectedSubId !== previous.selectedSubId)
        clear()
    })
    const stopMode = useEditor.subscribe((state, previous) => {
      if (
        state.mode !== previous.mode ||
        state.tool !== previous.tool ||
        state.floorplanSelectionTool !== previous.floorplanSelectionTool
      )
        clear()
    })
    window.addEventListener('pointerdown', clear, true)
    window.addEventListener('pointerup', release, true)
    window.addEventListener('pointercancel', clear, true)
    window.addEventListener('keydown', onEscape, true)
    return () => {
      clear()
      stopSelection()
      stopMode()
      window.removeEventListener('pointerdown', clear, true)
      window.removeEventListener('pointerup', release, true)
      window.removeEventListener('pointercancel', clear, true)
      window.removeEventListener('keydown', onEscape, true)
    }
  }, [])
  const applyEntrySelection = useCallback(
    (
      id: AnyNodeId,
      options: {
        shouldToggle: boolean
        isolateMember: boolean
        subId?: string | null
      },
    ) => {
      const focusedUnitId = useViewer.getState().focusedUnitId
      const clickedNode = useScene.getState().nodes[id]
      if (focusedUnitId && clickedNode?.type === 'zone') {
        paintZoneMembership(focusedUnitId, clickedNode.id)
        swallowNextClick(200)
        return
      }
      // A zone's fill or label takes the same rule as its pill (`clickZoneArea`).
      if (clickedNode?.type === 'zone') {
        clickZoneArea(clickedNode.id, {
          meta: false,
          ctrl: false,
          shift: options.shouldToggle,
          alt: options.isolateMember,
        })
        swallowNextClick(200)
        return
      }
      const currentSelectedIds = useViewer.getState().selection.selectedIds
      if (
        !options.shouldToggle &&
        !options.isolateMember &&
        resolveEntryPickupTarget(id, options.subId)
      )
        return
      let nextSelectedIds: string[]
      if (options.shouldToggle) {
        if (currentSelectedIds.includes(id)) {
          // A room's slab and ceiling overlap in the plan and only the slab
          // takes the click, so removing one removes the other too (a marquee
          // picks both). 3D keeps single toggles: each is clickable there.
          const nodes = useScene.getState().nodes
          const node = nodes[id as AnyNodeId]
          const counterparts = node
            ? (getFloorplanNodeExtension(nodeRegistry.get(node.type))?.selectionCounterparts?.({
                node,
                nodes,
              }) ?? [])
            : []
          const removed = new Set<string>([id, ...counterparts])
          nextSelectedIds = currentSelectedIds.filter((selectedId) => !removed.has(selectedId))
        } else {
          nextSelectedIds = [...currentSelectedIds, id]
        }
      } else if (options.isolateMember) {
        nextSelectedIds = [id]
      } else {
        const expanded = expandSessionSelectionForNode(id)
        nextSelectedIds = expanded && expanded.length > 1 ? expanded : [id]
      }
      const single = nextSelectedIds.length === 1 && nextSelectedIds[0] === id
      setSelection({
        selectedIds: nextSelectedIds,
        ...(single && options.subId ? { selectedSubId: options.subId } : {}),
      })
      if (single) {
        const node = useScene.getState().nodes[id]
        if (node) emitCanvasNodeSelection(node)
      }
      // Setting selection re-renders the entry — the overlay pass mounts
      // (endpoint handles, etc.), reshuffling DOM under the cursor between
      // pointerdown and click. If the click target ends up on the SVG
      // background, `<g floorplan-registry-layer onClick=handleClickStop>`
      // never sees it, and the SVG's `handleBackgroundClick` clears the
      // selection we just set. Swallow the next click globally to break
      // that race; the listener removes itself after firing (or after a
      // safety timeout if no click follows).
      swallowNextClick(200)
    },
    [setSelection],
  )

  const handleSelect = useCallback(
    (id: AnyNodeId, event: React.PointerEvent<SVGGElement>) => {
      if (event.button !== 0) return
      event.stopPropagation()
      applyEntrySelection(id, {
        shouldToggle: event.metaKey || event.ctrlKey || event.shiftKey,
        isolateMember: event.altKey && !(event.metaKey || event.ctrlKey || event.shiftKey),
        subId: floorplanSubIdFromEvent(event),
      })
    },
    [applyEntrySelection],
  )

  const handleClickStop = useCallback(
    (event: React.MouseEvent<SVGGElement>) => {
      const gesture = pickupGesture.current
      pickupGesture.current = null
      if (floorplanEntryYieldsToToolNow() || !isIdle(useInteractionScope.getState().scope)) return
      event.stopPropagation()
      const clickPointerId = (event.nativeEvent as PointerEvent).pointerId
      if (
        !gesture?.wasSoleSelected ||
        (typeof clickPointerId === 'number' && clickPointerId !== gesture.pointerId) ||
        (event.target as Element).closest('[data-node-id]')?.getAttribute('data-node-id') !==
          gesture.id ||
        floorplanSubIdFromEvent(event) !== gesture.subId ||
        event.detail !== 1 ||
        Math.hypot(event.clientX - gesture.clientX, event.clientY - gesture.clientY) >
          DIRECT_DRAG_THRESHOLD_PX ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      )
        return
      const moveTarget = resolveEntryPickupTarget(gesture.id, gesture.subId)
      if (!moveTarget) return
      const active = document.activeElement as HTMLElement | null
      if (isTypingTarget(active)) active?.blur()
      sfxEmitter.emit('sfx:item-pick')
      setMovingNode(moveTarget)
      setMovingNodeOrigin('2d')
      setSelection({ selectedIds: [] })
    },
    [setSelection, setMovingNode, setMovingNodeOrigin],
  )

  const startDirectMoveDrag = useCallback(
    (id: AnyNodeId, event: ReactPointerEvent<SVGGElement>): boolean => {
      if (event.button !== 0 || event.altKey) return false

      const node = useScene.getState().nodes[id]
      if (!node || !isRegistryMovable(node.type)) return false
      const currentSelectedIds = useViewer.getState().selection.selectedIds
      const definition = nodeRegistry.get(node.type)
      const allowPlainDrag =
        getFloorplanNodeExtension(definition)?.directDrag === true ||
        definition?.capabilities?.movable?.directDrag === true
      const commandModifier = event.metaKey || event.ctrlKey
      if (
        !shouldStartDirectMoveDrag({
          allowPlainDrag,
          commandModifier,
          handleOwnsPointer: false,
          nodeId: id,
          selectedIds: currentSelectedIds,
        })
      ) {
        return false
      }

      event.preventDefault()
      event.stopPropagation()

      const startX = event.clientX
      const startY = event.clientY
      const pointerId = event.pointerId
      const shouldToggle = commandModifier || event.shiftKey
      const subId = floorplanSubIdFromEvent(event)
      if (!shouldToggle)
        applyEntrySelection(id, { shouldToggle: false, isolateMember: false, subId })
      let engaged = false

      const cleanup = () => {
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onEnd)
        window.removeEventListener('pointercancel', onEnd)
        emitter.off('tool:cancel', onCancel)
        if (engaged) {
          useViewer.getState().setInputDragging(false)
        }
      }

      const onCancel = () => {
        if (!engaged) markToolCancelConsumed()
        cleanup()
      }

      const onMove = (moveEvent: PointerEvent) => {
        if (moveEvent.pointerId !== pointerId) return
        if (engaged) return
        const distance = Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY)
        if (distance < DIRECT_DRAG_THRESHOLD_PX) return

        engaged = true
        useViewer.getState().setInputDragging(true)
        swallowNextClick(300)
        createEditorApi().engageMoveDrag(node)

        requestAnimationFrame(() => {
          window.dispatchEvent(
            new PointerEvent('pointermove', {
              altKey: moveEvent.altKey,
              bubbles: true,
              buttons: moveEvent.buttons,
              clientX: moveEvent.clientX,
              clientY: moveEvent.clientY,
              ctrlKey: moveEvent.ctrlKey,
              metaKey: moveEvent.metaKey,
              pointerId,
              pointerType: moveEvent.pointerType,
              shiftKey: moveEvent.shiftKey,
            }),
          )
        })
      }

      const onEnd = (endEvent: PointerEvent) => {
        if (endEvent.pointerId !== pointerId) return
        cleanup()
        if (!engaged && shouldToggle && endEvent.type === 'pointerup') {
          applyEntrySelection(id, { shouldToggle, isolateMember: false, subId })
        }
      }

      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onEnd)
      window.addEventListener('pointercancel', onEnd)
      emitter.on('tool:cancel', onCancel)
      return true
    },
    [applyEntrySelection],
  )

  const startDirectRotateDrag = useCallback(
    (id: AnyNodeId, event: ReactPointerEvent<SVGGElement>): boolean => {
      if (event.button !== 2 || !(event.metaKey || event.ctrlKey)) return false

      const sceneNodes = useScene.getState().nodes
      const selectedNode = sceneNodes[id]
      const node = selectedNode ? resolveDirectManipulationNode(selectedNode, sceneNodes) : null
      if (!node || !canDirectRotateNode(node)) return false
      // Sole selection only — same stand-down as the direct move above.
      const selectedIds = useViewer.getState().selection.selectedIds
      if (selectedIds.length !== 1 || selectedIds[0] !== id) return false
      event.preventDefault()
      event.stopPropagation()

      const nodeId = node.id as AnyNodeId
      const pointerId = event.pointerId
      const startX = event.clientX
      const sceneApi = createSceneApi(useScene)
      let lastPatch: Partial<AnyNode> | null = null

      const applyDelta = (pointerEvent: PointerEvent | ReactPointerEvent<SVGGElement>) => {
        const delta = resolveDirectRotationDragDelta(
          startX,
          pointerEvent.clientX,
          DIRECT_ROTATE_RADIANS_PER_PIXEL,
          !isAngleSnapActive(),
        )
        if (Math.abs(delta) < DIRECT_ROTATE_EPSILON) {
          lastPatch = null
          useLiveNodeOverrides.getState().clear(nodeId)
          useScene.getState().markDirty(nodeId)
          return
        }
        const patch = resolveDirectRotationPatch(node, delta, sceneApi)
        if (!patch) return
        lastPatch = patch
        useLiveNodeOverrides.getState().set(nodeId, patch as Record<string, unknown>)
        useScene.getState().markDirty(nodeId)
      }

      const cleanup = () => {
        window.removeEventListener('pointermove', onMove, true)
        window.removeEventListener('pointerup', onUp, true)
        window.removeEventListener('pointercancel', onCancel, true)
        window.removeEventListener('contextmenu', preventContextMenu, true)
        useLiveNodeOverrides.getState().clear(nodeId)
        useScene.getState().markDirty(nodeId)
        resumeSceneHistory(useScene)
        useDirectManipulationFeedback.getState().clearActiveRotateNodeId(nodeId)
        useViewer.getState().setInputDragging(false)
        if (document.body.style.cursor === 'ew-resize') {
          document.body.style.cursor = ''
        }
      }

      const onMove = (moveEvent: PointerEvent) => {
        if (moveEvent.pointerId !== pointerId) return
        moveEvent.preventDefault()
        moveEvent.stopPropagation()
        applyDelta(moveEvent)
      }

      const onUp = (upEvent: PointerEvent) => {
        if (upEvent.pointerId !== pointerId) return
        upEvent.preventDefault()
        upEvent.stopPropagation()
        swallowNextClick(300)
        if (lastPatch) {
          sceneApi.update(nodeId, lastPatch)
          sfxEmitter.emit('sfx:item-place')
        }
        cleanup()
      }

      const onCancel = (cancelEvent: PointerEvent) => {
        if (cancelEvent.pointerId !== pointerId) return
        cleanup()
      }

      const preventContextMenu = (contextEvent: Event) => {
        contextEvent.preventDefault()
        contextEvent.stopPropagation()
      }

      pauseSceneHistory(useScene)
      useViewer.getState().setInputDragging(true)
      useDirectManipulationFeedback.getState().setActiveRotateNodeId(nodeId)
      document.body.style.cursor = 'ew-resize'
      sfxEmitter.emit('sfx:item-pick')
      applyDelta(event)

      window.addEventListener('pointermove', onMove, true)
      window.addEventListener('pointerup', onUp, true)
      window.addEventListener('pointercancel', onCancel, true)
      window.addEventListener('contextmenu', preventContextMenu, true)
      return true
    },
    [],
  )

  // Photoshop-style group drag: plain pointer-down on a transformable member
  // of a multi-selection slides the whole selection rigidly; a plain click
  // (no drag) enters the group pick-up instead — parity with the single-item
  // click-to-move (clicking outside still deselects). Modified clicks
  // (selection toggle) and Cmd-drag / direct-rotate keep their existing
  // paths. `immediate` engages without the drag threshold — the move-handle
  // dot's pick-up semantics.
  const startGroupMoveDrag = useCallback(
    (id: AnyNodeId, event: ReactPointerEvent<SVGGElement>, immediate = false): boolean => {
      if (event.button !== 0) return false
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return false
      if (movingNode) return false
      if (useEditor.getState().mode === 'delete') return false
      // A press on a member's dimension value is the type-a-value box's: its click opens it.
      if (!immediate && typeableDimensionAt(event.target, event.clientX, event.clientY)) {
        event.stopPropagation()
        suppressBoxSelectForPointer(event)
        return true
      }
      const started = startFloorplanGroupMove(id, event, {
        immediate,
        onClickFallthrough: immediate ? undefined : () => startGroupPickUp(),
      })
      if (!started) return false
      event.preventDefault()
      event.stopPropagation()
      suppressBoxSelectForPointer(event)
      return true
    },
    [movingNode],
  )

  // Move-handle dot variant — routes the dot through the group session when
  // the owning node is part of a multi-selection.
  const handleGroupMoveHandlePointerDown = useCallback(
    (id: AnyNodeId, event: ReactPointerEvent<SVGGElement>) => startGroupMoveDrag(id, event, true),
    [startGroupMoveDrag],
  )

  // The dashed selection box is itself the group's drag handle: a press
  // anywhere inside it slides the group (or picks it up on a plain click),
  // anchored on the first transformable member.
  const handleGroupBoxPointerDown = useCallback(
    (event: ReactPointerEvent<SVGGElement>) => {
      const { selectedIds: currentIds, levelId: currentLevelId } = useViewer.getState().selection
      const sceneNodes = useScene.getState().nodes
      const anchor = currentIds.find(
        (id) =>
          classifyParticipant(sceneNodes[id as AnyNodeId], currentLevelId, sceneNodes) !== null,
      )
      if (!anchor) return
      startGroupMoveDrag(anchor as AnyNodeId, event)
    },
    [startGroupMoveDrag],
  )

  // Corner rotate handles on the dashed selection box — 15° steps, Shift
  // free, mirroring the 3D group rotate gizmo.
  const handleGroupBoxRotatePointerDown = useCallback((event: ReactPointerEvent<SVGGElement>) => {
    if (event.button !== 0) return
    if (event.metaKey || event.ctrlKey || event.altKey) return
    if (useEditor.getState().mode === 'delete') return
    if (startFloorplanGroupRotate(event)) {
      event.preventDefault()
      suppressBoxSelectForPointer(event)
    }
  }, [])

  const handleEntryPointerDown = useCallback(
    (id: AnyNodeId, event: ReactPointerEvent<SVGGElement>) => {
      pickupGesture.current = null
      // Keep this handler mounted during opening placement and arbitrate from
      // the stores at event time. Commit clears the interaction scope before
      // React paints the next frame; a render-time `undefined` handler leaves
      // a short dead zone where the first post-placement selection is lost.
      if (floorplanEntryYieldsToToolNow() || !isIdle(useInteractionScope.getState().scope)) return
      if (event.button === 0 && enterBuildingFromPlanHit(id)) {
        event.stopPropagation()
        swallowNextClick(200)
        return
      }
      const point = clientToPlan(event.clientX, event.clientY)
      if (
        event.button === 0 &&
        point &&
        roomPickingEnabled() &&
        selectRoomFromHit(resolvePlanRoomHit(id, point), selectionModifiersFromEvent(event), id)
      ) {
        event.stopPropagation()
        swallowNextClick(200)
        return
      }
      // A room-owned plate past its room: the same routing as the 3D click.
      const plate = useScene.getState().nodes[id]
      if (event.button === 0 && point && roomPickingEnabled() && isRoomOwnedPlate(plate)) {
        const footprint = roomOwnedPlateDrillTarget(useScene.getState().nodes, plate as SlabNode)
        if (footprint) handleSelect(footprint.id as AnyNodeId, event)
        else {
          const hit = resolvePlanRoomHit(id, point)
          if (hit) selectRoom(hit)
          event.stopPropagation()
        }
        return
      }
      const subId = floorplanSubIdFromEvent(event)
      pickupGesture.current = {
        pointerId: event.pointerId,
        clientX: event.clientX,
        clientY: event.clientY,
        id,
        subId,
        wasSoleSelected:
          event.button === 0 &&
          !event.metaKey &&
          !event.ctrlKey &&
          !event.shiftKey &&
          !event.altKey &&
          !!resolveEntryPickupTarget(id, subId),
      }
      if (startDirectMoveDrag(id, event)) return
      if (startDirectRotateDrag(id, event)) return
      if (startGroupMoveDrag(id, event)) return
      handleSelect(id, event)
    },
    [handleSelect, startDirectMoveDrag, startDirectRotateDrag, startGroupMoveDrag],
  )

  const floorplanData = useMemo(() => {
    void registryVersion
    if (!levelId) {
      geometryCacheRef.current.clear()
      levelDataCacheRef.current.clear()
      return {
        entries: [] as FloorplanEntryDescriptor[],
        levelNodeIdsByType: new Map<string, AnyNodeId[]>(),
      }
    }

    const out: FloorplanEntryDescriptor[] = []
    const levelNodeIdsByType = new Map<string, AnyNodeId[]>()

    const collectLevelDataKind = (id: AnyNodeId) => {
      const node = nodes[id]
      if (!node) return
      if (!isNodeKindEnabled(node.type, installedPlugins)) return
      const def = nodeRegistry.get(node.type)
      if (def?.computeFloorplanLevelData) {
        const ids = levelNodeIdsByType.get(node.type)
        if (ids) ids.push(id)
        else levelNodeIdsByType.set(node.type, [id])
      }
    }

    const planNodes = floorplanLevelNodes(nodes, levelId)
    for (const node of planNodes) collectLevelDataKind(node.id)

    const pushEntry = (
      id: AnyNodeId,
      node: AnyNode,
      ctxOverrides?: FloorplanContextOverrides,
      options?: { scopeRank?: number; visibilityRootId?: AnyNodeId },
    ) => {
      if (!isNodeKindEnabled(node.type, installedPlugins)) return
      const drawingNode = resolveNodeForDrawingType(node, nodes, drawingType)
      if (!drawingNode) return
      const def = nodeRegistry.get(drawingNode.type)
      if (!def?.floorplan) return
      const dependsOnSiblingInputs = !!(
        def.floorplanDependsOnSiblings ||
        def.floorplanSiblingOverrides ||
        def.floorplanAffectedIds
      )
      const descriptor: FloorplanEntryDescriptor = { id, node: drawingNode, dependsOnSiblingInputs }
      if (ctxOverrides) descriptor.ctxOverrides = ctxOverrides
      if (options?.scopeRank !== undefined) descriptor.scopeRank = options.scopeRank
      if (options?.visibilityRootId) descriptor.visibilityRootId = options.visibilityRootId
      out.push(descriptor)
    }

    const visit = (id: AnyNodeId) => {
      const node = nodes[id]
      if (!node) return
      pushEntry(id, node)
    }

    for (const node of planNodes) visit(node.id)

    const activeLevelNode = nodes[levelId as AnyNodeId] as AnyNode | undefined
    if (activeLevelNode) {
      const collectedIds = new Set(out.map((entry) => entry.id))
      for (const linked of collectFloorplanLinkedLevelNodes(
        nodes,
        levelId as AnyNodeId,
        collectedIds,
      )) {
        pushEntry(linked.id, linked.node, {
          children: linked.children,
          siblings: [],
          parent: activeLevelNode,
        })
      }
    }

    // Building-scoped kinds (`def.floorplanScope === 'building'`) live
    // as siblings of the level, not under it — the `visit(levelId)` DFS
    // above doesn't reach them. Walk every node of those kinds whose
    // parent matches the active level's building, and synthesise a
    // `GeometryContext` whose `parent` is the active level.
    if (activeLevelNode && activeBuildingId) {
      const buildingScopedKinds = kindsWithFloorplanScope('building')
      for (const node of queryNodes(nodes, {
        type: buildingScopedKinds,
        parentId: activeBuildingId,
      })) {
        const parentId = (node as { parentId?: AnyNodeId | null }).parentId
        if (parentId !== activeBuildingId) continue
        pushEntry(node.id, node, {
          children: [],
          siblings: [],
          parent: activeLevelNode,
        })
      }
    }

    // Site-scoped kinds are semantic children of the Site and therefore
    // outside both the active-level DFS and the building sibling scan.
    // Their builders stay site-local; wrap their output in the inverse active
    // building transform so it aligns with this building-local plan.
    const activeBuildingNode = activeBuildingId ? nodes[activeBuildingId] : undefined
    const activeSiteNode =
      activeBuildingNode?.type === 'building' && activeBuildingNode.parentId
        ? nodes[activeBuildingNode.parentId as AnyNodeId]
        : undefined
    if (activeSiteNode?.type === 'site' && activeBuildingNode?.type === 'building') {
      const siteScopedNodes = collectDirectFloorplanScopeNodes(nodes, activeSiteNode, 'site')
      const siteProjection = siteToFloorplanTransform(
        activeBuildingLiveTransform?.position ?? activeBuildingNode.position,
        activeBuildingLiveTransform?.rotation ?? activeBuildingNode.rotation[1],
      )
      for (const node of siteScopedNodes) {
        const children = Array.isArray((node as { children?: AnyNodeId[] }).children)
          ? (node as { children: AnyNodeId[] }).children
              .map((id) => nodes[id])
              .filter((child): child is AnyNode => child !== undefined)
          : []
        const siblings = siteScopedNodes.filter(
          (candidate) => candidate.id !== node.id && candidate.type === node.type,
        )
        pushEntry(
          node.id,
          node,
          {
            children,
            siblings,
            parent: activeSiteNode,
            outputTransform: siteProjection,
            trackAllNodes: true,
          },
          { scopeRank: -1, visibilityRootId: activeSiteNode.id },
        )
      }
    }

    // Stable z-order sort. SVG renders in document order — later siblings
    // paint on top of earlier ones — so anything that should sit *under*
    // other floor-plan geometry has to come first in the entries array.
    // Zones are conceptual room/area regions; walls / slabs / furniture
    // all belong on top of them. Within a layer bucket we preserve the
    // DFS visit order (stable sort) so siblings keep their relative
    // priority.
    out.sort(
      (a, b) =>
        (a.scopeRank ?? 0) - (b.scopeRank ?? 0) ||
        floorplanLayerRank(a.node.type) - floorplanLayerRank(b.node.type),
    )
    const entryIds = new Set(out.map((entry) => entry.id))
    for (const id of geometryCacheRef.current.keys()) {
      if (!entryIds.has(id as AnyNodeId)) geometryCacheRef.current.delete(id)
    }
    for (const type of levelDataCacheRef.current.keys()) {
      if (!levelNodeIdsByType.has(type)) levelDataCacheRef.current.delete(type)
    }
    return { entries: out, levelNodeIdsByType }
  }, [
    activeBuildingId,
    activeBuildingLiveTransform,
    drawingType,
    installedPlugins,
    levelId,
    nodes,
    registryVersion,
  ])

  // ── Generic 2D affordance dispatch ─────────────────────────────────
  //
  // Pointer-down on an interactive handle resolves the kind's
  // `def.floorplanAffordances?.[affordance]` and starts a session. The
  // dispatcher then owns: history pause/resume, snapshot capture,
  // pointer-move/up/cancel routing, and the single-undo dance on
  // commit. Each kind owns the actual mutation logic inside `apply`.
  const commitAffordanceAction = useCallback(
    (
      nodeId: AnyNodeId,
      affordance: string,
      payload: unknown,
      event: ReactMouseEvent<SVGElement>,
    ) => {
      if (event.button !== 0 || movingNode || dragRef.current) return

      const sceneNodes = useScene.getState().nodes
      const node = sceneNodes[nodeId]
      if (!node) return
      const handler = nodeRegistry.get(node.type)?.floorplanAffordances?.[affordance]
      if (!handler) return
      const initialPlanPoint = clientToPlan(event.clientX, event.clientY)
      if (!initialPlanPoint) return

      const session = startFloorplanGesture(
        (sceneApi) =>
          handler.start({
            node,
            payload,
            nodes: sceneNodes,
            initialPlanPoint,
            gridSnapStep: useEditor.getState().gridSnapStep,
            sceneApi,
          }),
        nodeId,
      )
      if (!(session.commit && session.canCommit())) {
        session.cancel?.()
        return
      }
      session.commit()
      sfxEmitter.emit('sfx:structure-build')
    },
    [movingNode],
  )

  const startAffordanceDrag = useCallback(
    (
      nodeId: AnyNodeId,
      handleId: string,
      affordance: string,
      payload: unknown,
      event: ReactPointerEvent<SVGGElement>,
      // Present only for rotate-arrow handles — the pivot the node turns
      // around, used to drive the live angle wedge + degree readout.
      rotationPivot?: FloorplanPoint,
    ) => {
      if (event.button !== 0) return
      if (movingNode) return

      // A wall push arrow runs the same push drag as the 3D arrows (its own
      // gesture, preview and commit), not a registry affordance session.
      if (affordance === WALL_PUSH_AFFORDANCE) {
        event.preventDefault()
        event.stopPropagation()
        suppressBoxSelectForPointer(event)
        runFloorplanWallPush(payload, event.clientX, event.clientY)
        return
      }
      // A wall end's pull grip opens the Walls run at that end; the plan's
      // wall draft then follows the pointer and the release places the wall.
      if (affordance === WALL_PULL_AFFORDANCE) {
        event.preventDefault()
        event.stopPropagation()
        suppressBoxSelectForPointer(event)
        const grip = payload as WallPullGripPayload
        startWallPull({ wallId: grip.wallId, endpoint: grip.endpoint, origin: '2d' })
        return
      }

      const sceneNodes = useScene.getState().nodes
      const node = sceneNodes[nodeId]
      if (!node) return

      const def = nodeRegistry.get(node.type)
      const handler = def?.floorplanAffordances?.[affordance]
      if (!handler) return

      const initialPlanPoint = clientToPlan(event.clientX, event.clientY)
      if (!initialPlanPoint) return

      event.preventDefault()
      event.stopPropagation()
      suppressBoxSelectForPointer(event)

      beginPerfAction(floorplanAffordancePerfAction(node, affordance), `${node.type}:${node.id}`)
      const session = startFloorplanGesture(
        (sceneApi) =>
          handler.start({
            node,
            payload,
            nodes: sceneNodes,
            initialPlanPoint,
            gridSnapStep: useEditor.getState().gridSnapStep,
            sceneApi,
          }),
        nodeId,
      )

      // Staged sessions never write the store while previewing, so history stays
      // live for unrelated edits; `applyDrag` pauses it only for a session that
      // does write (legacy global-store sessions).
      const writes = createSessionWrites()
      writes.watch(session.affectedIds)

      // Rotation readout setup. The wedge radius tracks the grab distance
      // from the pivot (≈ the handle's orbit), nudged inward so the swept
      // fill reads as the handle swinging round rather than overlapping it,
      // and floored so a tight footprint still shows a legible wedge.
      let rotation: ActiveDrag['rotation']
      if (rotationPivot) {
        const dx = initialPlanPoint[0] - rotationPivot[0]
        const dz = initialPlanPoint[1] - rotationPivot[1]
        rotation = {
          pivot: rotationPivot,
          initialAngle: Math.atan2(dz, dx),
          radius: Math.max(Math.hypot(dx, dz) * 0.72, 0.25),
        }
      }

      // Begin the matching reshaping scope so the contextual snapping HUD shows
      // the right chip during the edit AND `getActiveSnapContext()` resolves the
      // polygon / wall mode-set the affordance's snap math reads. Torn down on
      // release / cancel below. `null` for resize / rotate (no snapping chip).
      const reshapeScope = floorplanAffordanceReshapeScope(affordance, nodeId, payload)
      if (reshapeScope) {
        useInteractionScope.getState().begin(reshapeScope)
      }

      const captureTarget = event.currentTarget as Element
      dragRef.current = {
        pointerId: event.pointerId,
        captureTarget,
        handleId,
        session,
        writes,
        historyPaused: false,
        lastPlanPoint: initialPlanPoint,
        rotation,
        reshapeScopeNodeId: reshapeScope ? nodeId : undefined,
      }
      setActiveDragId(handleId)
      setSelection({ selectedIds: [nodeId] })
      captureTarget.setPointerCapture?.(event.pointerId)
    },
    [movingNode, setSelection],
  )

  useEffect(() => {
    // Tear down the scope this drag opened (if any) — a reshaping scope for an
    // edit affordance, or a handle-drag scope for a rotate-arrow — matched by
    // node id so a concurrent scope from another path is never ended by mistake.
    const endReshapeScope = (drag: ActiveDrag) => {
      if (drag.reshapeScopeNodeId) {
        useInteractionScope
          .getState()
          .endIf(
            (s) =>
              (s.kind === 'reshaping' || s.kind === 'handle-drag') &&
              s.nodeId === drag.reshapeScopeNodeId,
          )
      }
    }

    // One tick of the session. History pauses around it, and stays paused only
    // once the session (a legacy global-store one) has written the scene.
    const applyDrag = (drag: ActiveDrag, apply: () => void) => {
      if (drag.historyPaused) {
        drag.writes.record(apply)
        return
      }
      pauseSceneHistory(useScene)
      drag.writes.record(apply)
      if (drag.writes.size > 0) drag.historyPaused = true
      else resumeSceneHistory(useScene)
    }

    const cancelActiveDrag = (pointerId?: number, clearDragFeedback = true) =>
      cancelFloorplanAffordanceDrag(
        dragRef,
        {
          resumeHistory: () => resumeSceneHistory(useScene),
          clearPreview: (id) => {
            useLiveNodeOverrides.getState().clear(id)
            useLiveTransforms.getState().clear(id)
          },
          clearSnapFeedback: clearSurfacePlanSnapFeedback,
          endReshapeScope,
          clearDragFeedback: clearDragFeedback
            ? () => {
                setActiveDragId(null)
                setRotationOverlay(null)
              }
            : undefined,
        },
        pointerId,
      )

    const onPointerMove = (event: PointerEvent) => {
      const drag = dragRef.current
      if (!drag || event.pointerId !== drag.pointerId) return

      const planPoint = clientToPlan(event.clientX, event.clientY)
      if (!planPoint) return

      drag.lastPlanPoint = planPoint
      applyDrag(drag, () =>
        drag.session.apply({
          planPoint,
          modifiers: {
            shiftKey: event.shiftKey,
            altKey: event.altKey,
            ctrlKey: event.ctrlKey,
            metaKey: event.metaKey,
          },
        }),
      )

      // Live rotation readout. Sweep from the bearing at grab to the
      // current pointer bearing around the pivot — the same measurement
      // every rotate affordance applies — and surface it as a wedge +
      // degree chip. Suppressed below ~0.5° so a fresh grab doesn't flash
      // a zero-width sliver.
      const rot = drag.rotation
      if (rot) {
        const current = Math.atan2(planPoint[1] - rot.pivot[1], planPoint[0] - rot.pivot[0])
        let delta = current - rot.initialAngle
        while (delta > Math.PI) delta -= 2 * Math.PI
        while (delta < -Math.PI) delta += 2 * Math.PI
        delta = snapDirectRotationDelta(delta, !isAngleSnapActive())
        if (Math.abs(delta) < 0.0087) {
          setRotationOverlay(null)
        } else {
          setRotationOverlay({
            pivot: rot.pivot,
            startAngle: rot.initialAngle,
            endAngle: rot.initialAngle + delta,
            radius: rot.radius,
            sweep: Math.abs(delta),
          })
        }
      }
    }

    const onPointerUp = (event: PointerEvent) => {
      const drag = dragRef.current
      if (!drag || event.pointerId !== drag.pointerId) return

      const commitValid = drag.session.canCommit()

      // Sessions with a `commit` hook own their atomic write (e.g.
      // affordances that publish to `useLiveNodeOverrides` during
      // `apply()` and never touch scene mid-drag). Mirrors the move
      // overlay's `session.commit` path — take back what the session wrote
      // (nothing, for those), resume history, then let the session do the
      // tracked write.
      if (commitValid && drag.session.commit) {
        drag.writes.revert()
        if (drag.historyPaused) {
          resumeSceneHistory(useScene)
          drag.historyPaused = false
        }
        drag.session.commit()
        commitPerfAction()
        sfxEmitter.emit('sfx:structure-build')
        clearSurfacePlanSnapFeedback()
        endReshapeScope(drag)
        dragRef.current = null
        setActiveDragId(null)
        setRotationOverlay(null)
        return
      }

      // Legacy compatibility for sessions that still wrote preview state into
      // `useScene` during `apply()`: the fields they wrote are re-applied as
      // one tracked change after the untracked revert. New sessions should
      // provide a `commit()` hook and preview through live overrides/transforms.
      const changes = drag.writes.changes()
      const changed = changes.create.length + changes.update.length + changes.delete.length > 0

      if (commitValid && changed) {
        // Legacy single-undo dance (mirrors the old 3D move-endpoint-tool):
        //   1. Take back the session's writes while history is still paused.
        //   2. Resume history.
        //   3. Re-apply them — recorded as one tracked change.
        drag.writes.revert()
        if (drag.historyPaused) {
          resumeSceneHistory(useScene)
          drag.historyPaused = false
        }
        useScene.getState().applyNodeChanges(changes)
        // Committed outside the runner: close it so the cancel below is a no-op.
        drag.session.end()
        commitPerfAction()
        sfxEmitter.emit('sfx:structure-build')
      } else {
        // Either no net change or canCommit() rejected — revert and
        // resume without committing. Also clear any live overrides
        // the session published (no-op when the session writes to
        // scene directly).
        drag.writes.revert()
        if (drag.historyPaused) {
          resumeSceneHistory(useScene)
          drag.historyPaused = false
        }
        const overrides = useLiveNodeOverrides.getState()
        for (const id of drag.session.affectedIds) overrides.clear(id)
        cancelPerfAction()
      }

      drag.session.cancel?.()
      clearSurfacePlanSnapFeedback()
      endReshapeScope(drag)
      dragRef.current = null
      setActiveDragId(null)
      setRotationOverlay(null)
    }

    const onPointerCancel = (event: PointerEvent) => {
      cancelActiveDrag(event.pointerId)
    }

    // Re-run the active session the moment a modifier key flips so behaviors
    // like the wall endpoint's Alt-detach / re-attach take effect immediately
    // instead of waiting for the next pointer move. `event.altKey` & co
    // already reflect the post-transition state on both keydown and keyup.
    const onModifierKeyChange = (event: KeyboardEvent) => {
      const drag = dragRef.current
      if (!drag || event.repeat) return
      if (
        event.key !== 'Alt' &&
        event.key !== 'Shift' &&
        event.key !== 'Control' &&
        event.key !== 'Meta'
      ) {
        return
      }
      applyDrag(drag, () =>
        drag.session.apply({
          planPoint: drag.lastPlanPoint,
          modifiers: {
            shiftKey: event.shiftKey,
            altKey: event.altKey,
            ctrlKey: event.ctrlKey,
            metaKey: event.metaKey,
          },
        }),
      )
    }

    window.addEventListener('pointermove', onPointerMove)
    window.addEventListener('pointerup', onPointerUp)
    window.addEventListener('pointercancel', onPointerCancel)
    window.addEventListener('keydown', onModifierKeyChange)
    window.addEventListener('keyup', onModifierKeyChange)
    const unsubscribeToolCancel = subscribeFloorplanAffordanceToolCancel(
      () => cancelActiveDrag(),
      markToolCancelConsumed,
    )
    return () => {
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup', onPointerUp)
      window.removeEventListener('pointercancel', onPointerCancel)
      window.removeEventListener('keydown', onModifierKeyChange)
      window.removeEventListener('keyup', onModifierKeyChange)
      unsubscribeToolCancel()
      if (!cancelActiveDrag(undefined, false)) {
        clearSurfacePlanSnapFeedback()
      }
    }
  }, [])

  const entries = floorplanData.entries
  if (entries.length === 0) return null

  const palette = renderCtx?.palette

  const renderEntries = (pass: FloorplanRenderPass) =>
    entries.map((entry) => (
      <FloorplanRegistryEntry
        activeDragId={handleIdForNode(activeDragId, entry.id)}
        annotationVisibility={annotationVisibility}
        showDimensions={showDimensions}
        floorplanMode={floorplanMode}
        floorplanVisible={floorplanVisible}
        geometryCacheRef={geometryCacheRef}
        hatchPatternId={renderCtx?.hatchPatternId}
        hoveredHandleId={handleIdForNode(hoveredHandleId, entry.id)}
        interactiveElevators={interactiveElevators}
        isMarqueeSelectionActive={isMarqueeSelectionActive}
        keepsSelectionDimensions={selectionDimensionIds.has(entry.id)}
        key={`${pass}-${entry.id}`}
        levelDataCacheRef={levelDataCacheRef}
        levelNodeIdsByType={floorplanData.levelNodeIdsByType}
        moving={movingNode?.id === entry.id}
        initialNode={entry.node}
        drawingType={drawingType}
        nodeId={entry.id}
        planLevelId={levelId ?? undefined}
        onClickStop={handleClickStop}
        onEntryPointerDown={handleEntryPointerDown}
        onGroupMovePointerDown={handleGroupMoveHandlePointerDown}
        onHandleHoverChange={setHoveredHandleId}
        onHandleDoubleClick={commitAffordanceAction}
        onHandlePointerDown={startAffordanceDrag}
        palette={palette}
        unitFocus={unitFocus}
        pass={pass}
        sceneRotationDeg={sceneRotationDeg}
        setMovingNode={setMovingNode}
        setMovingNodeOrigin={setMovingNodeOrigin}
        siblingEpoch={entry.dependsOnSiblingInputs ? (siblingEpochs.get(entry.id) ?? 0) : 0}
        unit={unit}
        metricNotation={metricNotation}
        wallDimensionFaces={wallDimensionFaces}
        visibilityRootId={
          entry.visibilityRootId ?? (entry.ctxOverrides ? undefined : (levelId as AnyNodeId))
        }
        ctxOverrides={entry.ctxOverrides}
      />
    ))

  return (
    // The outer wrapper stops `click` events that escape an entry's
    // `onClick={handleClickStop}`. The base+overlay split means
    // pointer-down can land on the base `<g>` and pointer-up on the
    // overlay `<g>` (selection mounts the overlay on top mid-gesture).
    // When the down/up targets differ, the browser dispatches `click`
    // to the lowest common ancestor — which sits ABOVE the entry-level
    // handler. Without this guard the click reaches the SVG's
    // `handleBackgroundClick`, which calls
    // `resolveFloorplanBackgroundSelection` → `clear-elements` (because
    // registry-driven items aren't in the legacy hit-test set) →
    // clearing the selection that pointer-down just set, so items
    // appear to "deselect themselves a fraction of a second after
    // clicking." Scoped to `onClick` so hover / drag / pointer events
    // still propagate normally inside the registry tree.
    <g
      className="floorplan-registry-layer"
      onClick={handleClickStop}
      opacity={isAmbient ? 0.3 : undefined}
      style={isAmbient ? NO_POINTER_EVENTS_STYLE : undefined}
    >
      {/* Base pass — rank-sorted body geometry (polygons, paths, fills,
          strokes, hatches). Lower-rank kinds (zones) paint first so
          higher-rank kinds (slabs, then walls / items / shelves) layer
          on top in the expected document-order z-stack. */}
      <g className="floorplan-registry-base">{renderEntries('base')}</g>
      <RoomHighlight2D levelId={levelId} />
      <RoomLabels2D levelId={levelId} />
      <FloorRegionControls2D levelId={levelId} />
      {/* Overlay pass — interactive handles (vertex / midpoint / edge /
          move) and labels (text / dimensions). Painted after every base
          entry so polygon-editor chrome on a selected slab stays above
          neighbouring walls, and a zone name stays readable above the
          slab + wall geometry sitting on top of the zone. Each overlay
          still routes through the same selection-handling `<g>` so a
          click on a zone's name selects the zone. */}
      <g className="floorplan-registry-overlay">{renderEntries('overlay')}</g>
      {/* Handles pass — every grabbable handle above every node's overlay,
          so a neighbour's outline never covers a selected wall's corner. */}
      <g className="floorplan-registry-handles">{renderEntries('handles')}</g>
      <RoomHandles2D levelId={levelId} />
      <RoomHandleDragPreview2D levelId={levelId} />
      <SelectedWallDimensions2D levelId={levelId} />
      <FloorplanAnnotationLayoutResolver active={floorplanVisible} />
      {/* Click-to-type dimension labels. Portals its HTML input to
          document.body, so mounting it inside the SVG tree is safe. */}
      <FloorplanDimensionEditOverlay />
      {/* Dashed group bbox — shows what a group drag carries along while a
          multi-selection exists, rides the live delta mid-drag, and doubles
          as the group's whole-area drag handle. */}
      <ScaleAwareFloorplanGroupSelectionBox
        onPointerDown={handleGroupBoxPointerDown}
        onRotatePointerDown={handleGroupBoxRotatePointerDown}
        palette={palette}
      />
      {/* Transient live-rotation readout — drawn last so the wedge + degree
          chip sit above all handle chrome while a rotate-arrow is dragged. */}
      {rotationOverlay && palette ? (
        <RotationAngleOverlay
          overlay={rotationOverlay}
          palette={palette}
          sceneRotationDeg={sceneRotationDeg}
        />
      ) : null}
    </g>
  )
})

function FloorplanAnnotationLayoutResolver({ active }: { active: boolean }) {
  const markerRef = useRef<SVGGElement>(null)
  const collisionLabelElementsRef = useRef<SVGGElement[]>([])
  const registryLabelElementsRef = useRef<SVGGElement[]>([])
  const registryOrientationElementsRef = useRef<SVGGElement[]>([])
  const appliedRotationDegRef = useRef<number | null>(null)
  const appliedLayoutInputsRef = useRef<object | null>(null)
  const interactionIdle = useInteractionScope((state) => isIdle(state.scope))
  const sceneRotationDeg = useFloorplanSceneRotation()
  const [settledLayoutEpoch, setSettledLayoutEpoch] = useState(0)
  const drawingType = useDrawingView((state) => state.drawingType)
  const annotationLayoutOverrides = useDrawingView((state) => state.annotationLayoutOverrides)
  const annotationVisibility = useFloorplanAnnotationVisibility((state) => state.visibility)
  const showDimensions = useFloorplanAnnotationVisibility((state) => state.showDimensions)
  const wallDimensionFaces = useFloorplanAnnotationVisibility((state) => state.wallDimensionFaces)
  const floorplanMode = useFloorplanMode((state) => state.mode)
  const layoutInputs = useMemo(
    () => ({
      annotationVisibility,
      annotationLayoutOverrides,
      drawingType,
      interactionIdle,
      settledLayoutEpoch,
      showDimensions,
      wallDimensionFaces,
      floorplanMode,
    }),
    [
      annotationVisibility,
      annotationLayoutOverrides,
      drawingType,
      interactionIdle,
      settledLayoutEpoch,
      showDimensions,
      wallDimensionFaces,
      floorplanMode,
    ],
  )
  const setAnnotationLayoutOverride = useDrawingView((state) => state.setAnnotationLayoutOverride)
  const layoutEnabled = active && interactionIdle

  useEffect(() => {
    if (!layoutEnabled) return
    let frame: number | null = null
    const invalidateLayout = () => {
      if (frame !== null) return
      frame = window.requestAnimationFrame(() => {
        frame = null
        setSettledLayoutEpoch((epoch) => epoch + 1)
      })
    }
    const unsubscribeScene = useScene.subscribe((state, previousState) => {
      if (
        state.nodes !== previousState.nodes ||
        state.installedPlugins !== previousState.installedPlugins
      ) {
        invalidateLayout()
      }
    })
    const unsubscribeTransforms = useLiveTransforms.subscribe((state, previousState) => {
      if (state.transforms !== previousState.transforms) invalidateLayout()
    })
    const unsubscribeOverrides = useLiveNodeOverrides.subscribe((state, previousState) => {
      if (state.overrides !== previousState.overrides) invalidateLayout()
    })
    const unsubscribeInteractive = useInteractive.subscribe((state, previousState) => {
      if (state.elevators !== previousState.elevators) invalidateLayout()
    })

    return () => {
      unsubscribeScene()
      unsubscribeTransforms()
      unsubscribeOverrides()
      unsubscribeInteractive()
      if (frame !== null) window.cancelAnimationFrame(frame)
    }
  }, [layoutEnabled])

  useLayoutEffect(() => {
    // Explicit layout inputs replace the former whole-subtree MutationObserver.
    if (!active) {
      appliedLayoutInputsRef.current = null
      return
    }
    if (!interactionIdle) return
    const registryLayer = markerRef.current?.parentElement
    if (!registryLayer) return
    const update = resolveFloorplanAnnotationUpdate({
      layoutInputsChanged: appliedLayoutInputsRef.current !== layoutInputs,
      nextRotationDeg: sceneRotationDeg,
      previousRotationDeg: appliedRotationDegRef.current,
    })
    if (update.resolveCollisions) {
      const svg = markerRef.current?.ownerSVGElement
      if (!svg) return
      collisionLabelElementsRef.current = Array.from(
        svg.querySelectorAll<SVGGElement>('[data-floorplan-annotation-label]'),
      )
      registryLabelElementsRef.current = collisionLabelElementsRef.current.filter((label) =>
        registryLayer.contains(label),
      )
      registryOrientationElementsRef.current = Array.from(
        registryLayer.querySelectorAll<SVGGElement>('[data-floorplan-annotation-angle-radians]'),
      )
    }
    if (update.updateLabelPresentation) {
      updateSvgFloorplanLabelOrientations(registryOrientationElementsRef.current, sceneRotationDeg)
      appliedRotationDegRef.current = sceneRotationDeg
    }
    if (!update.resolveCollisions) return
    const svg = markerRef.current?.ownerSVGElement
    if (!svg) return
    resolveSvgAnnotationCollisions(svg, {
      labels: collisionLabelElementsRef.current,
      layoutOverrides: annotationLayoutOverrides,
    })
    appliedLayoutInputsRef.current = layoutInputs

    for (const [index, label] of registryLabelElementsRef.current.entries()) {
      const id = svgAnnotationLabelId(label, index)
      label.dataset.floorplanAnnotationId = id
      label.style.pointerEvents = 'all'
      label.style.cursor = annotationLayoutOverrides[id]?.pinned ? 'grab' : 'move'
    }
  }, [active, annotationLayoutOverrides, interactionIdle, layoutInputs, sceneRotationDeg])

  useEffect(() => {
    if (!layoutEnabled) return
    const registryLayer = markerRef.current?.parentElement
    if (!registryLayer) return
    let cleanupPointerDrag: (() => void) | null = null
    let cancelActivePointerDrag: (() => void) | null = null

    const findLabel = (target: EventTarget | null): SVGGElement | null => {
      if (!(target instanceof Element)) return null
      const label = target.closest<SVGGElement>('[data-floorplan-annotation-label]')
      return label && registryLayer.contains(label) ? label : null
    }

    const labelId = (label: SVGGElement): string => {
      const labels = registryLabelElementsRef.current
      return svgAnnotationLabelId(label, Math.max(0, labels.indexOf(label)))
    }

    const onPointerDown = (event: PointerEvent) => {
      const label = findLabel(event.target)
      if (!(label && event.button === 0)) return
      const matrix = label.getScreenCTM()
      if (!matrix) return
      event.preventDefault()
      event.stopPropagation()
      cancelActivePointerDrag?.()
      label.style.cursor = 'grabbing'
      const id = labelId(label)
      const start = { x: event.clientX, y: event.clientY }
      const existing = useDrawingView.getState().annotationLayoutOverrides[id] ?? {
        ...readFloorplanAnnotationLayoutOffset(label),
        pinned: true,
      }
      const wasPinned = useDrawingView.getState().annotationLayoutOverrides[id]?.pinned === true
      let latest = existing
      let moved = false

      const onPointerMove = (moveEvent: PointerEvent) => {
        if (moveEvent.pointerId !== event.pointerId) return
        moved = true
        const local = screenVectorToFloorplanAnnotationLocal(
          matrix,
          moveEvent.clientX - start.x,
          moveEvent.clientY - start.y,
        )
        latest = {
          dx: existing.dx + local.x,
          dy: existing.dy + local.y,
          pinned: true,
        }
        const defaultTransform = label.dataset.floorplanAnnotationDefaultTransform ?? ''
        label.setAttribute(
          'transform',
          `${defaultTransform} translate(${latest.dx} ${latest.dy})`.trim(),
        )
      }

      const finishPointerDrag = (endEvent: PointerEvent) => {
        if (endEvent.pointerId !== event.pointerId) return
        cleanupPointerDrag?.()
        label.style.cursor = moved || wasPinned ? 'grab' : 'move'
        if (moved) setAnnotationLayoutOverride(id, latest)
      }

      const cancelPointerDrag = (cancelEvent: PointerEvent) => {
        if (cancelEvent.pointerId !== event.pointerId) return
        cancelActivePointerDrag?.()
      }

      cancelActivePointerDrag = () => {
        cleanupPointerDrag?.()
        label.style.cursor = wasPinned ? 'grab' : 'move'
        const defaultTransform = label.dataset.floorplanAnnotationDefaultTransform ?? ''
        label.setAttribute(
          'transform',
          `${defaultTransform} translate(${existing.dx} ${existing.dy})`.trim(),
        )
      }

      cleanupPointerDrag = () => {
        window.removeEventListener('pointermove', onPointerMove)
        window.removeEventListener('pointerup', finishPointerDrag)
        window.removeEventListener('pointercancel', cancelPointerDrag)
        cleanupPointerDrag = null
        cancelActivePointerDrag = null
      }
      window.addEventListener('pointermove', onPointerMove)
      window.addEventListener('pointerup', finishPointerDrag)
      window.addEventListener('pointercancel', cancelPointerDrag)
    }

    const onDoubleClick = (event: MouseEvent) => {
      const label = findLabel(event.target)
      if (!label) return
      event.preventDefault()
      event.stopPropagation()
      label.style.cursor = 'move'
      setAnnotationLayoutOverride(labelId(label), null)
    }

    registryLayer.addEventListener('pointerdown', onPointerDown)
    registryLayer.addEventListener('dblclick', onDoubleClick)
    return () => {
      cancelActivePointerDrag?.()
      registryLayer.removeEventListener('pointerdown', onPointerDown)
      registryLayer.removeEventListener('dblclick', onDoubleClick)
      for (const label of registryLabelElementsRef.current) {
        label.style.pointerEvents = ''
        label.style.cursor = ''
      }
    }
  }, [layoutEnabled, setAnnotationLayoutOverride])
  return <g pointerEvents="none" ref={markerRef} />
}

function screenVectorToFloorplanAnnotationLocal(matrix: DOMMatrix, dx: number, dy: number) {
  const determinant = matrix.a * matrix.d - matrix.b * matrix.c
  if (Math.abs(determinant) < 1e-9) return { x: 0, y: 0 }
  return {
    x: (matrix.d * dx - matrix.c * dy) / determinant,
    y: (-matrix.b * dx + matrix.a * dy) / determinant,
  }
}

function readFloorplanAnnotationLayoutOffset(label: SVGGElement) {
  const dx = Number(label.dataset.floorplanAnnotationLayoutDx ?? 0)
  const dy = Number(label.dataset.floorplanAnnotationLayoutDy ?? 0)
  return {
    dx: Number.isFinite(dx) ? dx : 0,
    dy: Number.isFinite(dy) ? dy : 0,
  }
}

type FloorplanRegistryEntryProps = {
  activeDragId: string | null
  annotationVisibility: FloorplanAnnotationVisibility
  showDimensions: boolean
  floorplanMode: FloorplanMode
  planLevelId?: string
  ctxOverrides: FloorplanContextOverrides | undefined
  floorplanVisible: boolean
  geometryCacheRef: { current: Map<string, CacheEntry> }
  hatchPatternId: string | undefined
  hoveredHandleId: string | null
  interactiveElevators: unknown
  isMarqueeSelectionActive: boolean
  /** A wall in a multi-selection still shows its own length (`useSelectionDimensionNodes`). */
  keepsSelectionDimensions: boolean
  levelDataCacheRef: { current: Map<string, LevelDataCacheEntry> }
  levelNodeIdsByType: ReadonlyMap<string, readonly AnyNodeId[]>
  moving: boolean
  initialNode: AnyNode
  drawingType: Parameters<typeof resolveNodeForDrawingType>[2]
  nodeId: AnyNodeId
  onClickStop: (event: React.MouseEvent<SVGGElement>) => void
  onEntryPointerDown: (id: AnyNodeId, event: ReactPointerEvent<SVGGElement>) => void
  onGroupMovePointerDown: (id: AnyNodeId, event: ReactPointerEvent<SVGGElement>) => boolean
  onHandleHoverChange: (id: string | null) => void
  onHandleDoubleClick: (
    nodeId: AnyNodeId,
    affordance: string,
    payload: unknown,
    event: ReactMouseEvent<SVGElement>,
  ) => void
  onHandlePointerDown: (
    nodeId: AnyNodeId,
    handleId: string,
    affordance: string,
    payload: unknown,
    event: ReactPointerEvent<SVGGElement>,
    rotationPivot?: FloorplanPoint,
  ) => void
  palette: FloorplanPalette | undefined
  unitFocus: FloorplanUnitFocus | undefined
  pass: FloorplanRenderPass
  sceneRotationDeg: number
  setMovingNode: ReturnType<typeof useEditor.getState>['setMovingNode']
  setMovingNodeOrigin: ReturnType<typeof useEditor.getState>['setMovingNodeOrigin']
  siblingEpoch: number
  unit: 'metric' | 'imperial'
  metricNotation: 'meters' | 'millimeters'
  wallDimensionFaces: FloorplanWallDimensionFaces
  visibilityRootId: AnyNodeId | undefined
}

const FloorplanRegistryEntry = memo(function FloorplanRegistryEntry({
  activeDragId,
  annotationVisibility,
  showDimensions,
  floorplanMode,
  ctxOverrides,
  planLevelId,
  floorplanVisible,
  geometryCacheRef,
  hatchPatternId,
  hoveredHandleId,
  interactiveElevators,
  isMarqueeSelectionActive,
  keepsSelectionDimensions,
  levelDataCacheRef,
  levelNodeIdsByType,
  moving,
  initialNode,
  drawingType,
  nodeId,
  onClickStop,
  onEntryPointerDown,
  onGroupMovePointerDown,
  onHandleHoverChange,
  onHandleDoubleClick,
  onHandlePointerDown,
  palette,
  unitFocus,
  pass,
  sceneRotationDeg,
  setMovingNode,
  setMovingNodeOrigin,
  siblingEpoch,
  unit,
  metricNotation,
  wallDimensionFaces,
  visibilityRootId,
}: FloorplanRegistryEntryProps): React.ReactElement | null {
  const nodes = useFloorplanEntryNodes(
    nodeId,
    visibilityRootId,
    ctxOverrides,
    showDimensions ||
      (annotationVisibility.structuralGrids &&
        !!nodeRegistry
          .get(initialNode.type)
          ?.floorplanLevelDataAnnotations?.includes('structural-grid')),
    planLevelId,
  )
  const storedNode = nodes[nodeId] ?? initialNode
  const node = resolveNodeForDrawingType(storedNode, nodes, drawingType) ?? storedNode
  const currentCtxOverrides = useMemo(
    () =>
      ctxOverrides
        ? {
            ...ctxOverrides,
            parent: ctxOverrides.parent ? (nodes[ctxOverrides.parent.id] ?? null) : null,
            children: ctxOverrides.children.flatMap((child) =>
              nodes[child.id] ? [nodes[child.id]!] : [],
            ),
            siblings: ctxOverrides.siblings.flatMap((sibling) =>
              nodes[sibling.id] ? [nodes[sibling.id]!] : [],
            ),
          }
        : undefined,
    [ctxOverrides, nodes],
  )
  // A node an agent just built is drawn on its construction-reveal turn, as in 3D.
  const revealWaiting = useRevealWaiting(nodeId)
  const revealActive = useRevealPlanActive(nodeId)
  const entryRef = useRef<SVGGElement>(null)
  const selected = useViewer((state) => state.selection.selectedIds.includes(nodeId))
  const selectedSubId = useViewer((state) => (selected ? state.selectedSubId : null))
  const highlighted = useViewer((state) => state.previewSelectedIds.includes(nodeId))
  const multiSelected = useViewer(
    (state) =>
      state.selection.selectedIds.length > 1 && state.selection.selectedIds.includes(nodeId),
  )
  // A ceiling's vertex / edge handles belong to its Edit ceiling session.
  const ceilingWithoutSession = useCeilingEditSession(
    (state) => node.type === 'ceiling' && state.session?.ceilingId !== nodeId,
  )
  const mode = useEditor((state) => state.mode)
  const suppressHandles = floorplanEntryStripsHandles({
    mode,
    multiSelected,
    ceilingWithoutSession,
  })
  const selectedLevelId = useViewer((state) => state.selection.levelId)
  const selectionProxyId = resolveSelectionProxyId(
    node,
    nodes as Record<string, AnyNode | undefined>,
  )
  const phase = useEditor((state) => state.phase)
  const hoverTargetId =
    phase === 'site' ? (resolveCanvasBuildingId(node, nodes) ?? selectionProxyId) : selectionProxyId
  // What a chat chip points at (`pointedIds`) lights as a hover does, as it does in 3D: the node
  // itself, or what a hover on it would light.
  const hovered = useViewer(
    (state) =>
      state.hoveredId === hoverTargetId ||
      state.pointedIds.includes(nodeId) ||
      state.pointedIds.includes(hoverTargetId),
  )
  const setHoveredId = useViewer((state) => state.setHoveredId)
  const referencedAnnotationRole = useViewer((state) =>
    floorplanEntryReferencedAnnotationRole(node, nodes, new Set(state.selection.selectedIds)),
  )
  const activeRotateNodeId = useDirectManipulationFeedback((state) =>
    state.activeRotateNodeId === nodeId ? nodeId : null,
  )
  const groupMoveCursor =
    multiSelected && classifyParticipant(node, selectedLevelId, nodes) !== null
  const live = useLiveTransforms((s) => (floorplanVisible ? s.transforms.get(nodeId) : undefined))
  const liveOverride = useLiveNodeOverrides((s) =>
    floorplanVisible ? s.overrides.get(nodeId) : undefined,
  )
  const liveOverrides = floorplanVisible
    ? useLiveNodeOverrides.getState().overrides
    : EMPTY_LIVE_OVERRIDES
  const presentationVisibility = resolveFloorplanAnnotationVisibility(
    floorplanMode,
    annotationVisibility,
    {
      referencedAnnotationRole,
      selected,
      target: 'editor',
      dimensions: showDimensions,
    },
  )

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<SVGGElement>) => onEntryPointerDown(nodeId, event),
    [nodeId, onEntryPointerDown],
  )

  // Mirror the sidebar tree nodes' hover wiring — `useViewer.hoveredId` drives
  // the highlight halo in 3D as well as registry floor-plan hover strokes.
  const handlePointerEnter = useCallback(
    (event: ReactPointerEvent<SVGGElement>) => {
      if (floorplanEntryYieldsToToolNow() || !isIdle(useInteractionScope.getState().scope)) return
      const currentNode = useScene.getState().nodes[nodeId]
      if (currentNode && useEditor.getState().phase === 'site') {
        const buildingId = resolveCanvasBuildingId(currentNode, useScene.getState().nodes)
        if (buildingId) {
          setHoveredId(buildingId)
          return
        }
      }
      if (currentNode?.type === 'zone' && roomPickingEnabled()) {
        hoverZoneArea(nodeId, selectionModifiersFromEvent(event))
        return
      }
      const point = clientToPlan(event.clientX, event.clientY)
      if (
        point &&
        roomPickingEnabled() &&
        hoverRoomFromHit(
          resolvePlanRoomHit(nodeId, point),
          selectionModifiersFromEvent(event),
          nodeId,
        )
      )
        return
      setHoveredId(
        currentNode
          ? resolveSelectionProxyId(
              currentNode,
              useScene.getState().nodes as Record<string, AnyNode | undefined>,
            )
          : nodeId,
      )
    },
    [nodeId, setHoveredId],
  )

  const handlePointerLeave = useCallback(() => {
    useEditor.getState().setHoveredRoom(null)
    const node = useScene.getState().nodes[nodeId]
    const targetId = node
      ? useEditor.getState().phase === 'site'
        ? (resolveCanvasBuildingId(node, useScene.getState().nodes) ??
          resolveSelectionProxyId(node, useScene.getState().nodes))
        : resolveSelectionProxyId(
            node,
            useScene.getState().nodes as Record<string, AnyNode | undefined>,
          )
      : nodeId
    if (useViewer.getState().hoveredId === targetId) setHoveredId(null)
  }, [nodeId, setHoveredId])

  const handleHandlePointerDown = useCallback(
    (
      affordance: string,
      payload: unknown,
      event: ReactPointerEvent<SVGGElement>,
      rotationPivot?: FloorplanPoint,
    ) => {
      onHandlePointerDown(
        nodeId,
        makeHandleId(nodeId, payload),
        affordance,
        payload,
        event,
        rotationPivot,
      )
    },
    [nodeId, onHandlePointerDown],
  )

  const handleHandleDoubleClick = useCallback(
    (affordance: string, payload: unknown, event: ReactMouseEvent<SVGElement>) => {
      onHandleDoubleClick(nodeId, affordance, payload, event)
    },
    [nodeId, onHandleDoubleClick],
  )

  const handleMoveHandlePointerDown = useCallback(
    (event: ReactPointerEvent<SVGGElement>) => {
      if (event.button !== 0) return
      const currentNode = useScene.getState().nodes[nodeId]
      if (!currentNode) return
      event.preventDefault()
      event.stopPropagation()
      suppressBoxSelectForPointer(event)
      // In a multi-selection the move dot drives the group session, matching
      // the body-drag gesture — the whole selection slides, not one member.
      if (onGroupMovePointerDown(nodeId, event)) return
      sfxEmitter.emit('sfx:item-pick')
      createEditorApi().engageMove(currentNode)
      // Claim 2D ownership of this move at the source. `setMovingNode`
      // resets the origin to null, so this must follow it.
      setMovingNodeOrigin('2d')
    },
    [nodeId, onGroupMovePointerDown, setMovingNodeOrigin],
  )

  const cacheEntry = buildFloorplanEntryGeometry({
    automaticDimensions: presentationVisibility.automaticDimensions,
    ctxOverrides: currentCtxOverrides,
    planLevelId,
    geometryCache: geometryCacheRef.current,
    highlighted,
    hovered,
    interactiveElevators,
    levelDataCache: levelDataCacheRef.current,
    levelNodeIdsByType,
    live,
    liveOverride,
    liveOverrides,
    moving,
    node,
    nodeId,
    nodes,
    palette,
    unitFocus,
    selected,
    selectedSubId,
    siblingEpoch,
    unit,
    metricNotation,
    wallDimensionFaces,
    visibilityRootId,
  })
  const rawGeometry = cacheEntry ? cacheEntry[pass] : null
  const visibleGeometry = rawGeometry
    ? filterFloorplanAnnotationGeometry(rawGeometry, presentationVisibility)
    : null
  // Multi-selection shows highlight only: strip this member's edit handles /
  // dimension chrome (all of which live in the overlay pass) while keeping
  // its highlighted body geometry and, for a wall, its own length.
  const geometry =
    visibleGeometry && suppressHandles && pass !== 'base'
      ? stripHandleChrome(visibleGeometry, keepsSelectionDimensions)
      : visibleGeometry
  useFloorplanReveal(nodeId, entryRef, cacheEntry, revealWaiting, revealActive)
  if (revealWaiting || !geometry) return null

  const entryClick = isMarqueeSelectionActive ? undefined : onClickStop
  const entryPointerDown = isMarqueeSelectionActive ? undefined : handlePointerDown

  return (
    <g
      className="floorplan-registry-entry"
      data-node-id={nodeId}
      ref={entryRef}
      onClick={entryClick}
      onPointerDown={entryPointerDown}
      onPointerEnter={handlePointerEnter}
      onPointerMove={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
      style={groupMoveCursor ? MOVE_CURSOR_STYLE : POINTER_CURSOR_STYLE}
    >
      <InteractiveGeometry
        activeDragId={activeDragId}
        activeRotateNodeId={activeRotateNodeId}
        geometry={geometry}
        hatchPatternId={hatchPatternId}
        hoveredHandleId={hoveredHandleId}
        isMarqueeSelectionActive={isMarqueeSelectionActive}
        nodeId={nodeId}
        onHandleDoubleClick={handleHandleDoubleClick}
        onHandleHoverChange={onHandleHoverChange}
        onHandlePointerDown={handleHandlePointerDown}
        onMoveHandlePointerDown={handleMoveHandlePointerDown}
        palette={palette}
        sceneRotationDeg={sceneRotationDeg}
      />
    </g>
  )
}, shallowPropsAreEqual)

type BuildFloorplanEntryGeometryArgs = {
  automaticDimensions: boolean
  planLevelId?: string
  ctxOverrides: FloorplanContextOverrides | undefined
  geometryCache: Map<string, CacheEntry>
  highlighted: boolean
  hovered: boolean
  interactiveElevators: unknown
  levelDataCache: Map<string, LevelDataCacheEntry>
  levelNodeIdsByType: ReadonlyMap<string, readonly AnyNodeId[]>
  live: LiveTransform | undefined
  liveOverride: LiveNodeOverrides | undefined
  liveOverrides: Map<string, LiveNodeOverrides>
  moving: boolean
  node: AnyNode
  nodeId: AnyNodeId
  nodes: Record<string, AnyNode>
  palette: FloorplanPalette | undefined
  unitFocus?: FloorplanUnitFocus
  selected: boolean
  /** Defaults to null: no sub-target. */
  selectedSubId?: string | null
  siblingEpoch: number
  unit: 'metric' | 'imperial'
  metricNotation: 'meters' | 'millimeters'
  wallDimensionFaces?: FloorplanWallDimensionFaces
  visibilityRootId: AnyNodeId | undefined
}

export function collectFloorplanDependencyNodes(
  def: AnyNodeDefinition,
  node: AnyNode,
  nodes: Record<string, AnyNode>,
  liveOverrides?: Map<string, LiveNodeOverrides>,
): AnyNode[] {
  return (def.floorplanDependencies?.(node, nodes) ?? []).flatMap((id) => {
    const dependency = nodes[id]
    if (!dependency) return []
    const dependencyOverride = liveOverrides?.get(dependency.id)
    const effectiveDependency = dependencyOverride
      ? ({ ...dependency, ...dependencyOverride } as AnyNode)
      : dependency
    const parent = dependency.parentId ? nodes[dependency.parentId] : undefined
    if (!parent) return [effectiveDependency]
    const parentOverride = liveOverrides?.get(parent.id)
    const effectiveParent = parentOverride ? ({ ...parent, ...parentOverride } as AnyNode) : parent
    return [effectiveDependency, effectiveParent]
  })
}

function floorplanEntryReferencedAnnotationRole(
  node: AnyNode,
  nodes: Record<string, AnyNode>,
  selectedIds: ReadonlySet<string>,
): FloorplanAnnotationRole | undefined {
  if (selectedIds.size === 0) return undefined
  const definition = nodeRegistry.get(node.type)
  const role = getFloorplanNodeExtension(definition)?.referencedSelectionAnnotationRole
  if (!role) return undefined
  const dependencyIds = definition?.floorplanDependencies?.(node, nodes) ?? []
  return dependencyIds.some((id) => selectedIds.has(id)) ? role : undefined
}

export function buildFloorplanEntryGeometry({
  automaticDimensions,
  ctxOverrides,
  planLevelId,
  geometryCache,
  highlighted,
  hovered,
  interactiveElevators,
  levelDataCache,
  levelNodeIdsByType,
  live,
  liveOverride,
  liveOverrides,
  moving,
  node,
  nodeId,
  nodes,
  palette,
  unitFocus,
  selected,
  selectedSubId = null,
  siblingEpoch,
  unit,
  metricNotation,
  wallDimensionFaces,
  visibilityRootId,
}: BuildFloorplanEntryGeometryArgs): CacheEntry | null {
  const def = nodeRegistry.get(node.type)
  const builder = def?.floorplan
  if (!builder) return null

  const visible = visibilityRootId
    ? isFloorplanHierarchyVisible(node, nodes, liveOverrides, visibilityRootId)
    : isFloorplanNodeVisible(node, liveOverride)
  if (!visible) {
    geometryCache.delete(nodeId)
    return null
  }

  const dependsOnSiblingInputs = !!(
    def.floorplanDependsOnSiblings ||
    def.floorplanSiblingOverrides ||
    def.floorplanAffectedIds
  )
  const dependencyNodes = collectFloorplanDependencyNodes(def, node, nodes, liveOverrides)
  const deps: NodeDeps = {
    automaticDimensions,
    node,
    ctxOverrides,
    planLevelId,
    live,
    unit,
    metricNotation,
    wallDimensionFaces,
    selected,
    selectedSubId,
    highlighted,
    hovered,
    moving,
    liveOverride,
    palette,
    unitFocus,
    siblingEpoch: dependsOnSiblingInputs ? siblingEpoch : 0,
    // Sibling-dependent kinds (wall miters, opening cuts) read other nodes'
    // committed state via `ctx`, so committed sibling edits still invalidate.
    committedNodes:
      dependsOnSiblingInputs || ctxOverrides?.trackAllNodes || def.computeFloorplanLevelData
        ? nodes
        : null,
    dependencyNodes,
    interactiveElevators,
  }
  const cached = geometryCache.get(nodeId)
  if (cached && nodeDepsEqual(cached.deps, deps)) return cached

  const applyLiveTransform = (sourceNode: AnyNode): AnyNode => {
    if (!live) return sourceNode
    const hasPosition = Array.isArray((sourceNode as { position?: unknown }).position)
    const parentFrameProjection = nodeRegistry.get(sourceNode.type)?.capabilities?.movable
      ?.parentFrame?.floorplanLiveTransform
    if (parentFrameProjection) {
      return parentFrameProjection({ node: sourceNode, live })
    }
    if (sourceNode.type === 'door' || sourceNode.type === 'window') {
      const r = (sourceNode as { rotation?: unknown }).rotation
      return {
        ...sourceNode,
        position: live.position,
        rotation: Array.isArray(r)
          ? [(r[0] as number) ?? 0, live.rotation, (r[2] as number) ?? 0]
          : r,
      } as AnyNode
    }
    // A host-local transform (a handle's rigid preview) is in the node's own
    // frame: apply it in place and keep its host, whatever the kind.
    if (live.hostLocal && hasPosition) return withHostLocalTransform(sourceNode, live)
    if (
      (def.capabilities?.floorPlaced ||
        def.floorplanScope === 'building' ||
        def.floorplanScope === 'site') &&
      hasPosition
    ) {
      return applyPositionLiveTransform(sourceNode, live)
    }
    if (def.placement?.family === 'draw-area' || def.placement?.family === 'draw-along-path') {
      return {
        ...sourceNode,
        ...translateDrawing(sourceNode, live.position[0], live.position[2]),
      } as AnyNode
    }
    if (sourceNode.type === 'slab' || sourceNode.type === 'ceiling' || sourceNode.type === 'zone') {
      const dx = live.position[0]
      const dz = live.position[2]
      if (dx === 0 && dz === 0) return sourceNode
      const surface = sourceNode as {
        polygon: Array<[number, number]>
        holes?: Array<Array<[number, number]>>
      }
      return {
        ...sourceNode,
        polygon: surface.polygon.map(([x, z]) => [x + dx, z + dz] as [number, number]),
        holes: (surface.holes ?? []).map((h) =>
          h.map(([x, z]) => [x + dx, z + dz] as [number, number]),
        ),
      } as AnyNode
    }
    return sourceNode
  }

  const contextNodes = def.floorplanSiblingOverrides
    ? def.floorplanSiblingOverrides({
        nodeId,
        nodes,
        liveTransforms: useLiveTransforms.getState().transforms,
        liveOverrides,
      })
    : nodes
  const sourceNode = contextNodes !== nodes ? (contextNodes[nodeId] ?? node) : node
  const overrideNode = liveOverride ? ({ ...sourceNode, ...liveOverride } as AnyNode) : sourceNode
  const effectiveNode = applyLiveTransform(overrideNode)
  const levelData = getFloorplanLevelData(
    node.type,
    nodes,
    liveOverrides,
    levelNodeIdsByType,
    levelDataCache,
    planLevelId,
  )
  const viewState = {
    automaticDimensions,
    selected,
    selectedSubId,
    unit,
    metricNotation,
    roomLabelOverlay: true,
    wallDimensionFaces,
    highlighted,
    hovered,
    moving,
    focusedUnitId: unitFocus?.focusedUnitId,
    focusedUnitMemberIds: unitFocus?.focusedUnitMemberIds,
    palette,
  }
  const resolveContextNode = <N = AnyNode>(rid: AnyNodeId): N | undefined => {
    const contextNode = contextNodes[rid]
    if (!contextNode) return undefined
    const contextOverride = liveOverrides.get(contextNode.id)
    const effective = (
      contextOverride ? { ...contextNode, ...contextOverride } : contextNode
    ) as AnyNode
    const transform = useLiveTransforms.getState().get(contextNode.id)
    return (transform?.hostLocal ? withHostLocalTransform(effective, transform) : effective) as N
  }
  const ctx: GeometryContext = ctxOverrides
    ? {
        resolve: resolveContextNode,
        children: ctxOverrides.children,
        siblings: ctxOverrides.siblings,
        parent: ctxOverrides.parent,
        levelData,
        sceneNodes: contextNodes,
        extensions: createFloorplanContextExtensions({
          automaticDimensions,
          metricNotation,
          purpose: 'edit',
          roomLabelOverlay: true,
          wallDimensionFaces,
        }),
        viewState: palette
          ? {
              selected,
              selectedSubId,
              unit,
              highlighted,
              hovered,
              moving,
              focusedUnitId: unitFocus?.focusedUnitId,
              focusedUnitMemberIds: unitFocus?.focusedUnitMemberIds,
              palette,
            }
          : undefined,
      }
    : {
        ...buildContext(effectiveNode, contextNodes, viewState, levelData),
        resolve: resolveContextNode,
      }
  const planContext = planLevelId
    ? floorplanLevelContext(ctx, effectiveNode, contextNodes, planLevelId)
    : ctx
  const modelGeometry = (builder as (n: AnyNode, c: GeometryContext) => FloorplanGeometry | null)(
    effectiveNode,
    planContext,
  )
  const contextualGeometry = selected
    ? (getFloorplanNodeExtension(def)?.contextualDimensions?.(effectiveNode, planContext) ?? null)
    : null
  const taggedContextualGeometry = withFloorplanGeometryMetadata(contextualGeometry, {
    annotationRole: 'contextual-dimension',
  })
  const unprojectedGeometry =
    modelGeometry && taggedContextualGeometry
      ? { kind: 'group' as const, children: [modelGeometry, taggedContextualGeometry] }
      : (modelGeometry ?? taggedContextualGeometry)
  const geometry =
    unprojectedGeometry && ctxOverrides?.outputTransform
      ? {
          kind: 'group' as const,
          children: [unprojectedGeometry],
          transform: ctxOverrides.outputTransform,
        }
      : unprojectedGeometry
  const { base, overlay: overlayWithHandles } = geometry
    ? splitFloorplanOverlay(geometry)
    : { base: null, overlay: null }
  const { rest: overlay, handles } = overlayWithHandles
    ? splitFloorplanHandles(overlayWithHandles)
    : { rest: null, handles: null }
  const entry: CacheEntry = { deps, base, overlay, handles, node: effectiveNode }
  geometryCache.set(nodeId, entry)
  return entry
}

export function getFloorplanLevelData(
  type: string,
  nodes: Record<string, AnyNode>,
  liveOverrides: Map<string, LiveNodeOverrides>,
  levelNodeIdsByType: ReadonlyMap<string, readonly AnyNodeId[]>,
  levelDataCache: Map<string, LevelDataCacheEntry>,
  levelId?: string,
): unknown {
  const def = nodeRegistry.get(type)
  if (!def?.computeFloorplanLevelData) return undefined
  const ids = levelNodeIdsByType.get(type)
  const sampleId = ids?.[0]
  if (!ids || !sampleId) return undefined

  const cached = levelDataCache.get(type)
  if (
    cached &&
    cached.nodes === nodes &&
    cached.levelId === levelId &&
    cached.liveOverrides === liveOverrides &&
    cached.ids === ids
  ) {
    return cached.value
  }

  const computeLevelData = def.computeFloorplanLevelData as FloorplanLevelDataHook
  const contextNodes = def.floorplanSiblingOverrides
    ? def.floorplanSiblingOverrides({
        nodeId: sampleId,
        nodes,
        liveTransforms: useLiveTransforms.getState().transforms,
        liveOverrides,
      })
    : nodes
  const siblings: AnyNode[] = []
  for (const id of ids) {
    const sibling = contextNodes[id]
    if (sibling?.type === type) siblings.push(sibling)
  }
  const value = computeLevelData({ siblings, nodes: contextNodes, levelId })
  levelDataCache.set(type, { nodes, liveOverrides, ids, value, levelId })
  return value
}

// ── Interactive geometry walker ──────────────────────────────────────

type InteractiveGeometryProps = {
  geometry: FloorplanGeometry
  unitsPerPixel?: number
  palette: FloorplanPalette | undefined
  hatchPatternId: string | undefined
  hoveredHandleId: string | null
  activeDragId: string | null
  activeRotateNodeId: AnyNodeId | null
  isMarqueeSelectionActive: boolean
  nodeId: AnyNodeId
  sceneRotationDeg: number
  onHandleHoverChange: (id: string | null) => void
  onHandleDoubleClick: (
    affordance: string,
    payload: unknown,
    event: ReactMouseEvent<SVGElement>,
  ) => void
  onHandlePointerDown: (
    affordance: string,
    payload: unknown,
    event: ReactPointerEvent<SVGGElement>,
    // Forwarded only by rotate-arrow handles — the pivot the drag turns
    // the node around, used to drive the live angle wedge + degree chip.
    rotationPivot?: FloorplanPoint,
  ) => void
  onMoveHandlePointerDown: (event: ReactPointerEvent<SVGGElement>) => void
}

export const InteractiveGeometry = memo(function InteractiveGeometry({
  geometry,
  unitsPerPixel: unitsPerPixelOverride,
  palette,
  hatchPatternId,
  hoveredHandleId,
  activeDragId,
  activeRotateNodeId,
  isMarqueeSelectionActive,
  nodeId,
  sceneRotationDeg,
  onHandleDoubleClick,
  onHandleHoverChange,
  onHandlePointerDown,
  onMoveHandlePointerDown,
}: InteractiveGeometryProps): React.ReactElement {
  const liveUnitsPerPixel = useFloorplanStaticUnitsPerPixel()
  const unitsPerPixel = unitsPerPixelOverride ?? liveUnitsPerPixel
  // Keep handles pixel-sized through normal navigation, then let them shrink
  // with the plan once zoom compensation would make them dominate the geometry.
  const handleUnitsPerPixel = resolveFloorplanHandleUnitsPerPixel(unitsPerPixel)

  return renderInteractive(geometry, 0)

  /**
   * A wall end's "pull to continue" grip: screen-sized, just past the end
   * along the wall, emerald so it reads apart from the end's move grip.
   */
  function renderPullGrip(
    g: Extract<FloorplanGeometry, { kind: 'move-arrow' }>,
    keyHint: number,
  ): React.ReactElement {
    const handleId = `${makeHandleId(nodeId, g.payload)}:pull`
    const isHovered = hoveredHandleId === handleId
    const k = handleUnitsPerPixel
    const c = PULL_GRIP_CENTER_PX * k
    const r = PULL_GRIP_RADIUS_PX * (isHovered ? 1.12 : 1) * k
    // Outward arrow inside the button: shaft then head, tip along +x.
    const arrowD = [
      `M ${c - 5.5 * k},${-1.4 * k}`,
      `L ${c + 0.5 * k},${-1.4 * k}`,
      `L ${c + 0.5 * k},${-4.6 * k}`,
      `L ${c + 6 * k},0`,
      `L ${c + 0.5 * k},${4.6 * k}`,
      `L ${c + 0.5 * k},${1.4 * k}`,
      `L ${c - 5.5 * k},${1.4 * k}`,
      'Z',
    ].join(' ')
    const affordance = g.affordance
    const payload = g.payload
    return (
      <g
        data-wall-pull-grip={
          typeof payload === 'object' && payload && 'endpoint' in payload
            ? String((payload as { endpoint: unknown }).endpoint)
            : ''
        }
        key={keyHint}
        onClick={(e) => e.stopPropagation()}
        transform={`translate(${g.point[0]} ${g.point[1]}) rotate(${(g.angle * 180) / Math.PI})`}
      >
        <line
          pointerEvents="none"
          stroke={PULL_GRIP_FILL}
          strokeDasharray={`${3 * k} ${2.5 * k}`}
          strokeLinecap="round"
          strokeWidth={1.5 * k}
          x1={PULL_GRIP_LEADER_START_PX * k}
          x2={c - r}
          y1={0}
          y2={0}
        />
        <circle
          cx={c}
          cy={0}
          fill={isHovered ? PULL_GRIP_HOVER_FILL : PULL_GRIP_FILL}
          pointerEvents="none"
          r={r}
          stroke="#ffffff"
          strokeWidth={1.5 * k}
        />
        <path d={arrowD} fill="#ffffff" pointerEvents="none" />
        <circle
          cx={c}
          cy={0}
          fill="transparent"
          onPointerDown={(e) => {
            if (affordance) {
              onHandlePointerDown(affordance, payload, e as ReactPointerEvent<SVGGElement>)
            }
          }}
          onPointerEnter={() => onHandleHoverChange(handleId)}
          onPointerLeave={() => onHandleHoverChange(null)}
          // Fill only: the default stroke is a plan metre wide, and would take
          // the press meant for the end's move grip.
          pointerEvents="fill"
          r={PULL_GRIP_HIT_RADIUS_PX * k}
          style={{ cursor: 'grab' }}
        >
          {g.title ? <title>{g.title}</title> : null}
        </circle>
      </g>
    )
  }

  function renderInteractive(g: FloorplanGeometry, keyHint: number): React.ReactElement {
    switch (g.kind) {
      case 'group': {
        const transform = formatGroupTransform(g.transform)
        return (
          <g
            data-floorplan-annotation-obstacle={
              floorplanAnnotationObstacleMode(g) ??
              (isFloorplanAnnotationObstacleGeometry(g) ? '' : undefined)
            }
            data-sub-id={g.subId}
            key={keyHint}
            transform={transform}
          >
            {g.children.map((child, i) => renderInteractive(child, i))}
          </g>
        )
      }
      case 'hatch': {
        if (!hatchPatternId) return <></>
        return (
          <polygon
            fill={`url(#${hatchPatternId})`}
            key={keyHint}
            opacity={g.opacity}
            pointerEvents="none"
            points={g.points.map(([x, y]) => `${x},${y}`).join(' ')}
          />
        )
      }
      case 'hit-line': {
        return (
          <line
            key={keyHint}
            pointerEvents={isMarqueeSelectionActive ? 'none' : (g.pointerEvents ?? 'stroke')}
            stroke="transparent"
            strokeLinecap="round"
            strokeWidth={g.strokeWidthPx * unitsPerPixel}
            style={{ cursor: g.cursor ?? 'pointer' }}
            vectorEffect="non-scaling-stroke"
            x1={g.x1}
            x2={g.x2}
            y1={g.y1}
            y2={g.y2}
          />
        )
      }
      case 'endpoint-handle': {
        if (!palette) return <></>
        const endpointUnitsPerPixel = g.screenSized ? unitsPerPixel : handleUnitsPerPixel
        const handleId = makeHandleId(nodeId, g.payload)
        const doubleClickAffordance = floorplanHandleDoubleClickAffordance(g)
        const isHovered = hoveredHandleId === handleId
        const isActive = activeDragId === handleId
        // Variant picks the colour-set. Endpoint dots use the orange
        // legacy palette; curve sagitta dots use the teal set so users
        // can tell them apart at a glance.
        const isCurve = g.variant === 'curve'
        const stroke = isCurve
          ? palette.curveHandleStroke
          : isActive
            ? palette.endpointHandleActiveStroke
            : palette.endpointHandleStroke
        const hoverStroke = isCurve
          ? palette.curveHandleHoverStroke
          : isActive
            ? palette.endpointHandleActiveStroke
            : palette.endpointHandleHoverStroke
        const fill = isCurve
          ? palette.curveHandleFill
          : isActive
            ? palette.endpointHandleActiveFill
            : palette.endpointHandleFill
        const outerRadius =
          (isActive ? ENDPOINT_HANDLE_ACTIVE_RADIUS_PX : ENDPOINT_HANDLE_SELECTED_RADIUS_PX) *
          endpointUnitsPerPixel
        const dotRadius =
          (isActive ? ENDPOINT_HANDLE_ACTIVE_DOT_RADIUS_PX : ENDPOINT_HANDLE_DOT_RADIUS_PX) *
          endpointUnitsPerPixel
        return (
          <g
            key={keyHint}
            onClick={(e) => e.stopPropagation()}
            onPointerEnter={() => onHandleHoverChange(handleId)}
            onPointerLeave={() => onHandleHoverChange(null)}
          >
            <circle
              cx={g.point[0]}
              cy={g.point[1]}
              fill="none"
              pointerEvents="none"
              r={outerRadius}
              stroke={hoverStroke}
              strokeOpacity={isActive ? 0.24 : 0.16}
              strokeWidth={ENDPOINT_HOVER_GLOW_STROKE_WIDTH_PX * endpointUnitsPerPixel}
              style={{ opacity: isHovered || isActive ? 1 : 0, transition: HOVER_TRANSITION }}
              vectorEffect="non-scaling-stroke"
            />
            <circle
              cx={g.point[0]}
              cy={g.point[1]}
              fill="none"
              pointerEvents="none"
              r={outerRadius}
              stroke={hoverStroke}
              strokeOpacity={isActive ? 0.72 : 0.52}
              strokeWidth={ENDPOINT_HOVER_RING_STROKE_WIDTH_PX * endpointUnitsPerPixel}
              style={{ opacity: isHovered || isActive ? 1 : 0, transition: HOVER_TRANSITION }}
              vectorEffect="non-scaling-stroke"
            />
            <circle
              cx={g.point[0]}
              cy={g.point[1]}
              fill={fill}
              fillOpacity={0.96}
              pointerEvents="none"
              r={outerRadius}
              stroke={stroke}
              strokeWidth="0.05"
              vectorEffect="non-scaling-stroke"
            />
            <circle
              cx={g.point[0]}
              cy={g.point[1]}
              fill={stroke}
              pointerEvents="none"
              r={dotRadius}
              vectorEffect="non-scaling-stroke"
            />
            <circle
              cx={g.point[0]}
              cy={g.point[1]}
              fill="transparent"
              onDoubleClick={
                doubleClickAffordance
                  ? (event) => {
                      event.preventDefault()
                      event.stopPropagation()
                      onHandleDoubleClick(doubleClickAffordance, g.payload, event)
                    }
                  : undefined
              }
              onPointerDown={(e) =>
                onHandlePointerDown(g.affordance, g.payload, e as ReactPointerEvent<SVGGElement>)
              }
              pointerEvents="all"
              r={outerRadius}
              stroke="transparent"
              strokeWidth={ENDPOINT_HIT_STROKE_WIDTH_PX * unitsPerPixel}
              style={{ cursor: 'pointer' }}
              vectorEffect="non-scaling-stroke"
            />
          </g>
        )
      }
      case 'move-handle': {
        if (!palette) return <></>
        const moveHandleId = `${nodeId}:move`
        const isHovered = hoveredHandleId === moveHandleId
        // World-relative sizing: the move dot is anchored to the door,
        // not to the screen, so it grows when the user zooms in and
        // shrinks when they zoom out — same scaling rule as the door
        // footprint itself. Sizes are tuned for a ~0.9 m door at default
        // zoom; the ratios match the legacy 13/15/6/16/7/18 px stack.
        const baseRadius = 0.1
        const hoverRadius = 0.115
        const outerRadius = isHovered ? hoverRadius : baseRadius
        const dotRadius = 0.045
        const fillStroke = 0.005
        const glowStroke = 0.12
        const ringStroke = 0.055
        const hitStroke = 0.14
        // Same 5-circle stack as the orange endpoint dot — hover glow +
        // hover ring + filled outer + inner dot + transparent hit. On
        // pointer-down, the layer calls `setMovingNode(node)`, which
        // FloorplanRegistryMoveOverlay picks up and routes to the
        // kind's `def.floorplanMoveTarget`.
        return (
          <g
            key={keyHint}
            onClick={(e) => e.stopPropagation()}
            onPointerEnter={() => onHandleHoverChange(moveHandleId)}
            onPointerLeave={() => onHandleHoverChange(null)}
          >
            <circle
              cx={g.point[0]}
              cy={g.point[1]}
              fill="none"
              pointerEvents="none"
              r={outerRadius}
              stroke={palette.endpointHandleHoverStroke}
              strokeOpacity={0.16}
              strokeWidth={glowStroke}
              style={{ opacity: isHovered ? 1 : 0, transition: HOVER_TRANSITION }}
            />
            <circle
              cx={g.point[0]}
              cy={g.point[1]}
              fill="none"
              pointerEvents="none"
              r={outerRadius}
              stroke={palette.endpointHandleHoverStroke}
              strokeOpacity={0.52}
              strokeWidth={ringStroke}
              style={{ opacity: isHovered ? 1 : 0, transition: HOVER_TRANSITION }}
            />
            <circle
              cx={g.point[0]}
              cy={g.point[1]}
              fill={palette.endpointHandleFill}
              fillOpacity={0.96}
              pointerEvents="none"
              r={outerRadius}
              stroke={palette.endpointHandleStroke}
              strokeWidth={fillStroke}
            />
            <circle
              cx={g.point[0]}
              cy={g.point[1]}
              fill={palette.endpointHandleStroke}
              pointerEvents="none"
              r={dotRadius}
            />
            <circle
              cx={g.point[0]}
              cy={g.point[1]}
              fill="transparent"
              onPointerDown={(e) => onMoveHandlePointerDown(e as ReactPointerEvent<SVGGElement>)}
              pointerEvents="all"
              r={outerRadius}
              stroke="transparent"
              strokeWidth={hitStroke}
              style={{ cursor: 'move' }}
            />
          </g>
        )
      }
      case 'rotate-arrow': {
        if (!palette) return <></>
        // 2D counterpart of the 3D `arc-resize` rotate gizmo. Local
        // frame: +X is the radial-outward direction (away from the
        // pivot); the arc bows in that direction with arrowheads on
        // each end pointing tangentially in opposite directions —
        // "rotate either way."
        const handleId = makeHandleId(nodeId, g.payload)
        const isHovered = hoveredHandleId === handleId || activeRotateNodeId === nodeId
        const {
          arc: arcPath,
          heads: [head1, head2],
        } = rotateArrowPaths()
        const fill = isHovered ? PLAN_HANDLE_HOVER_FILL : PLAN_HANDLE_FILL
        const scale = g.scale ?? 1
        const strokeWidthPx = (isHovered ? 2.4 : 1.8) * Math.sqrt(scale)
        const angleDeg = (g.angle * 180) / Math.PI
        const affordance = g.affordance
        const payload = g.payload
        const pivot = g.pivot
        return (
          <g
            key={keyHint}
            onClick={(e) => e.stopPropagation()}
            transform={`translate(${g.point[0]} ${g.point[1]}) rotate(${angleDeg}) scale(${scale})`}
          >
            <path
              d={arcPath}
              fill="none"
              pointerEvents="none"
              stroke={fill}
              strokeLinecap="round"
              strokeWidth={strokeWidthPx}
              vectorEffect="non-scaling-stroke"
            />
            <path d={head1} fill={fill} pointerEvents="none" />
            <path d={head2} fill={fill} pointerEvents="none" />
            {/* Hit target — fat invisible stroke along the arc + filled
                triangles at the heads so the user can grab anywhere on
                the visible icon. */}
            <path
              d={arcPath}
              fill="none"
              onPointerDown={(e) =>
                onHandlePointerDown(
                  affordance,
                  payload,
                  e as ReactPointerEvent<SVGPathElement>,
                  pivot,
                )
              }
              onPointerEnter={() => onHandleHoverChange(handleId)}
              onPointerLeave={() => onHandleHoverChange(null)}
              pointerEvents="stroke"
              stroke="transparent"
              strokeWidth={0.06}
              style={{ cursor: 'grab' }}
            />
            <path
              d={`${head1} ${head2}`}
              fill="transparent"
              onPointerDown={(e) =>
                onHandlePointerDown(
                  affordance,
                  payload,
                  e as ReactPointerEvent<SVGPathElement>,
                  pivot,
                )
              }
              onPointerEnter={() => onHandleHoverChange(handleId)}
              onPointerLeave={() => onHandleHoverChange(null)}
              pointerEvents="fill"
              style={{ cursor: 'grab' }}
            />
          </g>
        )
      }
      case 'move-arrow': {
        if (!palette) return <></>
        if (g.variant === 'pull') return renderPullGrip(g, keyHint)
        // Affordance-routed arrows (door width-resize) get a per-payload
        // handle id so each side can hover independently; default
        // (move-flow) arrows share the node's :move id like the dot.
        const handleId = g.affordance ? makeHandleId(nodeId, g.payload) : `${nodeId}:move`
        const isHovered = hoveredHandleId === handleId
        // Arrow geometry in plan units (meters) — scales with the scene
        // so it shrinks on zoom-out and grows on zoom-in, matching the
        // wall it accompanies. Composed of a rectangular shaft + triangular
        // head, drawn as a single path for a clean fill + stroke outline.
        const arrowD = moveArrowPath(g.scale ?? 1)
        const fill = isHovered ? PLAN_HANDLE_HOVER_FILL : PLAN_HANDLE_FILL
        const angleDeg = (g.angle * 180) / Math.PI
        const cursor =
          g.affordance === WALL_PUSH_AFFORDANCE ? 'grab' : g.affordance ? 'ew-resize' : 'move'
        const affordance = g.affordance
        const payload = g.payload
        // No hover-grow: a scaling transform would enlarge the hit area
        // too, letting clicks just outside the visible arrow still start
        // a drag. Hover feedback is colour-only so the click region
        // always matches the painted arrow shape exactly.
        return (
          <g
            key={keyHint}
            onClick={(e) => e.stopPropagation()}
            transform={`translate(${g.point[0]} ${g.point[1]}) rotate(${angleDeg})`}
          >
            <path d={arrowD} fill={fill} pointerEvents="none" />
            <path
              d={arrowD}
              fill="transparent"
              onPointerDown={(e) => {
                if (affordance) {
                  onHandlePointerDown(affordance, payload, e as ReactPointerEvent<SVGGElement>)
                } else {
                  onMoveHandlePointerDown(e as ReactPointerEvent<SVGGElement>)
                }
              }}
              onPointerEnter={() => onHandleHoverChange(handleId)}
              onPointerLeave={() => onHandleHoverChange(null)}
              pointerEvents="fill"
              style={{ cursor }}
            />
          </g>
        )
      }
      case 'edge-handle': {
        if (!palette) return <></>
        const handleId = makeHandleId(nodeId, g.payload)
        const isHovered = hoveredHandleId === handleId
        const isActive = activeDragId === handleId
        const showVisible = isHovered || isActive
        const stroke = isActive ? palette.endpointHandleActiveStroke : palette.selectedStroke
        // Stroke widths in screen pixels — non-scaling-stroke keeps the
        // hit area + glow consistent at every zoom.
        const glowWidthPx = 14
        const visibleWidthPx = 3
        const hitWidthPx = 18
        return (
          <g
            key={keyHint}
            onClick={(e) => e.stopPropagation()}
            onPointerEnter={() => onHandleHoverChange(handleId)}
            onPointerLeave={() => onHandleHoverChange(null)}
          >
            {/* Soft glow — visible only on hover / active. */}
            <line
              pointerEvents="none"
              stroke={stroke}
              strokeLinecap="round"
              strokeOpacity={0.18}
              strokeWidth={glowWidthPx * unitsPerPixel}
              style={{ opacity: showVisible ? 1 : 0, transition: HOVER_TRANSITION }}
              vectorEffect="non-scaling-stroke"
              x1={g.x1}
              x2={g.x2}
              y1={g.y1}
              y2={g.y2}
            />
            {/* Solid stroke on top — slightly more opaque when active. */}
            <line
              pointerEvents="none"
              stroke={stroke}
              strokeLinecap="round"
              strokeOpacity={isActive ? 0.95 : 0.82}
              strokeWidth={visibleWidthPx * unitsPerPixel}
              style={{ opacity: showVisible ? 1 : 0, transition: HOVER_TRANSITION }}
              vectorEffect="non-scaling-stroke"
              x1={g.x1}
              x2={g.x2}
              y1={g.y1}
              y2={g.y2}
            />
            {/* Transparent hit area along the edge. */}
            <line
              onPointerDown={(e) =>
                onHandlePointerDown(g.affordance, g.payload, e as ReactPointerEvent<SVGGElement>)
              }
              pointerEvents="stroke"
              stroke="transparent"
              strokeLinecap="round"
              strokeWidth={hitWidthPx * unitsPerPixel}
              style={{ cursor: 'pointer' }}
              vectorEffect="non-scaling-stroke"
              x1={g.x1}
              x2={g.x2}
              y1={g.y1}
              y2={g.y2}
            />
          </g>
        )
      }
      case 'midpoint-handle': {
        if (!palette) return <></>
        const handleId = makeHandleId(nodeId, g.payload)
        const isAction = g.activation === 'action'
        const isHovered = hoveredHandleId === handleId
        const isActive = activeDragId === handleId
        const stroke = palette.endpointHandleStroke
        const hoverStroke = palette.endpointHandleHoverStroke
        // Slightly smaller than endpoint dots; hover-expanded.
        const baseRadiusPx = 6
        const hoverRadiusPx = 8
        const radius = (isHovered || isActive ? hoverRadiusPx : baseRadiusPx) * handleUnitsPerPixel
        const plusHalf = 3 * handleUnitsPerPixel
        return (
          <g
            key={keyHint}
            onClick={(event) => {
              event.stopPropagation()
              if (!isAction) return
              event.preventDefault()
              onHandleDoubleClick(g.affordance, g.payload, event)
            }}
            onPointerEnter={() => onHandleHoverChange(handleId)}
            onPointerLeave={() => onHandleHoverChange(null)}
          >
            <circle
              cx={g.point[0]}
              cy={g.point[1]}
              fill="none"
              pointerEvents="none"
              r={radius + 2 * handleUnitsPerPixel}
              stroke={hoverStroke}
              strokeOpacity={0.16}
              strokeWidth={ENDPOINT_HOVER_RING_STROKE_WIDTH_PX * handleUnitsPerPixel}
              style={{ opacity: isHovered || isActive ? 1 : 0, transition: HOVER_TRANSITION }}
              vectorEffect="non-scaling-stroke"
            />
            <circle
              cx={g.point[0]}
              cy={g.point[1]}
              fill="#ffffff"
              fillOpacity={1}
              pointerEvents="none"
              r={radius}
              stroke={stroke}
              strokeOpacity={0.9}
              strokeWidth={1.4}
              vectorEffect="non-scaling-stroke"
            />
            {/* `+` icon — only when the user is close enough to see it
                clearly (hover or active state). Keeps the resting state
                visually quiet on busy polygons. */}
            <line
              pointerEvents="none"
              stroke={stroke}
              strokeLinecap="round"
              strokeWidth={1.6}
              vectorEffect="non-scaling-stroke"
              x1={g.point[0] - plusHalf}
              x2={g.point[0] + plusHalf}
              y1={g.point[1]}
              y2={g.point[1]}
            />
            <line
              pointerEvents="none"
              stroke={stroke}
              strokeLinecap="round"
              strokeWidth={1.6}
              vectorEffect="non-scaling-stroke"
              x1={g.point[0]}
              x2={g.point[0]}
              y1={g.point[1] - plusHalf}
              y2={g.point[1] + plusHalf}
            />
            <circle
              cx={g.point[0]}
              cy={g.point[1]}
              fill="transparent"
              onPointerDown={(event) => {
                if (isAction) {
                  event.stopPropagation()
                  return
                }
                onHandlePointerDown(
                  g.affordance,
                  g.payload,
                  event as ReactPointerEvent<SVGGElement>,
                )
              }}
              pointerEvents="all"
              r={radius + unitsPerPixel * 2}
              stroke="transparent"
              strokeWidth={ENDPOINT_HIT_STROKE_WIDTH_PX * unitsPerPixel}
              style={{ cursor: 'pointer' }}
              vectorEffect="non-scaling-stroke"
            />
          </g>
        )
      }
      case 'dimension-label': {
        if (!palette) return <></>
        // Flip the label upright relative to the SCREEN, not the local
        // coord system. The registry layer's parent `<g>` is rotated by
        // `sceneRotationDeg` (default 90° in the floor plan), so a label
        // we draw "upright" in local coords ends up sideways on screen.
        // Combine local angle + scene rotation, normalise to (-180, 180],
        // and flip by 180° if it falls outside (-90, 90] — that keeps
        // text reading left-to-right, top-to-bottom regardless of the
        // building's orientation.
        const degrees = resolveFloorplanLabelAngle(g.angle, sceneRotationDeg, g.screenUpright)

        const labelUnitsPerPixel = Math.max(unitsPerPixel, 1e-6)
        const outlined = g.appearance === 'outlined'
        const padX = labelUnitsPerPixel * 6
        const padY = labelUnitsPerPixel * 3
        const fontSize = labelUnitsPerPixel * (outlined ? 12 : 10)
        // Rough text width approximation — SVG can't measure text without
        // the DOM. 6.2px per char at 10px font keeps the plate visually
        // balanced for the short length strings ("3.24m", "1'2\"", etc.).
        const textWidth = g.text.length * labelUnitsPerPixel * 6.2
        const plateW = textWidth + padX * 2
        const plateH = fontSize + padY * 2
        const labelTransform = `translate(${g.cx} ${g.cy}) rotate(${degrees}) translate(0 ${-(g.offsetPx ?? 0) * labelUnitsPerPixel})`
        return (
          <g
            data-floorplan-annotation-angle-radians={g.angle}
            data-floorplan-annotation-default-transform={labelTransform}
            data-floorplan-annotation-label=""
            data-floorplan-annotation-priority="20"
            data-floorplan-annotation-screen-upright={g.screenUpright ? 'true' : undefined}
            data-floorplan-annotation-transform-after-rotation={`translate(0 ${
              -(g.offsetPx ?? 0) * labelUnitsPerPixel
            })`}
            data-floorplan-annotation-transform-before-rotation={`translate(${g.cx} ${g.cy})`}
            key={keyHint}
            pointerEvents="none"
            transform={labelTransform}
          >
            {outlined ? null : (
              <rect
                fill={palette.measurementLabelBackground}
                height={plateH}
                opacity={0.92}
                rx={labelUnitsPerPixel * 3}
                ry={labelUnitsPerPixel * 3}
                stroke={palette.measurementStroke}
                strokeWidth={labelUnitsPerPixel * 0.5}
                vectorEffect="non-scaling-stroke"
                width={plateW}
                x={-plateW / 2}
                y={-plateH / 2}
              />
            )}
            <text
              dominantBaseline="middle"
              fill={outlined ? '#ffffff' : palette.measurementLabelText}
              fontFamily={
                outlined
                  ? 'system-ui, -apple-system, sans-serif'
                  : 'ui-monospace, SFMono-Regular, Menlo, monospace'
              }
              fontSize={fontSize}
              fontWeight={outlined ? 500 : 600}
              paintOrder={outlined ? 'stroke' : undefined}
              stroke={outlined ? palette.measurementStroke : undefined}
              strokeLinecap={outlined ? 'round' : undefined}
              strokeLinejoin={outlined ? 'round' : undefined}
              strokeWidth={outlined ? fontSize * 0.35 : undefined}
              textAnchor="middle"
              x={0}
              y={0}
            >
              {g.text}
            </text>
          </g>
        )
      }
      case 'equal-spacing-badge': {
        // A distinct accent (Figma-style "=" rhythm) so equal spacing reads
        // apart from the orange placement dimensions. Same screen-upright flip
        // as the dimension-label case above.
        const accent = '#ec4899'
        let degrees = (g.angle * 180) / Math.PI
        let screenDegrees = degrees + sceneRotationDeg
        screenDegrees = ((((screenDegrees + 180) % 360) + 360) % 360) - 180
        if (screenDegrees > 90) degrees -= 180
        else if (screenDegrees <= -90) degrees += 180

        const label = `= ${g.text}`
        const padX = unitsPerPixel * 6
        const padY = unitsPerPixel * 3
        const fontSize = Math.max(unitsPerPixel * 10, 0.08)
        const textWidth = label.length * unitsPerPixel * 6.2
        const plateW = textWidth + padX * 2
        const plateH = fontSize + padY * 2
        return (
          <g
            key={keyHint}
            pointerEvents="none"
            transform={`translate(${g.point[0]} ${g.point[1]}) rotate(${degrees})`}
          >
            <rect
              fill="#ffffff"
              height={plateH}
              opacity={0.95}
              rx={unitsPerPixel * 3}
              ry={unitsPerPixel * 3}
              stroke={accent}
              strokeWidth={unitsPerPixel * 0.75}
              vectorEffect="non-scaling-stroke"
              width={plateW}
              x={-plateW / 2}
              y={-plateH / 2}
            />
            <text
              dominantBaseline="middle"
              fill={accent}
              fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
              fontSize={fontSize}
              fontWeight={700}
              textAnchor="middle"
              x={0}
              y={0}
            >
              {label}
            </text>
          </g>
        )
      }
      case 'dimension': {
        if (!palette) return <></>
        return (
          <FloorplanDimensionRenderer
            geometry={g}
            key={keyHint}
            sceneRotationDeg={sceneRotationDeg}
            stroke={g.stroke ?? palette.measurementStroke}
          />
        )
      }
      case 'text': {
        if (!g.upright) return <FloorplanGeometryRenderer geometry={g} key={keyHint} />
        // Counter-rotate by the scene rotation so the label reads
        // horizontally on screen even when the floor-plan view is
        // rotated (default `sceneRotationDeg` is 90°).
        const beforeRotation = `translate(${g.x} ${g.y})`
        const transform = `${beforeRotation} rotate(${-sceneRotationDeg})`
        return (
          <g
            data-floorplan-annotation-obstacle={floorplanAnnotationObstacleMode(g)}
            data-floorplan-annotation-angle-radians={0}
            data-floorplan-annotation-default-transform={transform}
            data-floorplan-annotation-screen-upright="true"
            data-floorplan-annotation-transform-before-rotation={beforeRotation}
            key={keyHint}
            transform={transform}
          >
            <text
              dominantBaseline={g.dominantBaseline ?? 'middle'}
              fill={g.fill ?? '#171717'}
              fontFamily={g.fontFamily}
              fontSize={g.fontSize}
              fontWeight={g.fontWeight}
              opacity={g.opacity}
              paintOrder={g.paintOrder}
              stroke={g.stroke}
              strokeLinecap={g.stroke ? 'round' : undefined}
              strokeLinejoin={g.stroke ? 'round' : undefined}
              strokeWidth={g.strokeWidth}
              textAnchor={g.textAnchor ?? 'start'}
              x={0}
              y={0}
            >
              {g.text}
            </text>
          </g>
        )
      }
      default:
        return (
          <FloorplanGeometryRenderer
            geometry={g}
            key={keyHint}
            pointerEventsOverride={isMarqueeSelectionActive ? 'none' : undefined}
            sceneRotationDeg={sceneRotationDeg}
          />
        )
    }
  }
}, shallowPropsAreEqual)

// ── Helpers ──────────────────────────────────────────────────────────

function shallowPropsAreEqual<T extends object>(a: T, b: T): boolean {
  const aKeys = Object.keys(a) as Array<keyof T>
  const bKeys = Object.keys(b) as Array<keyof T>
  if (aKeys.length !== bKeys.length) return false
  for (const key of aKeys) {
    if (!Object.is(a[key], b[key])) return false
  }
  return true
}

function handleIdForNode(handleId: string | null, nodeId: AnyNodeId): string | null {
  if (!handleId) return null
  return handleId === nodeId || handleId.startsWith(`${nodeId}:`) ? handleId : null
}

function applyPositionLiveTransform(
  node: AnyNode,
  live: { position: [number, number, number]; rotation: number },
): AnyNode {
  const currentRotation = (node as { rotation?: unknown }).rotation
  const rotation = Array.isArray(currentRotation)
    ? ([
        (currentRotation[0] as number) ?? 0,
        live.rotation,
        (currentRotation[2] as number) ?? 0,
      ] as [number, number, number])
    : typeof currentRotation === 'number'
      ? live.rotation
      : currentRotation

  return {
    ...node,
    position: live.position,
    ...(rotation !== undefined ? { rotation } : {}),
    parentId: null,
  } as AnyNode
}

export function isFloorplanNodeVisible(node: AnyNode, liveOverride?: LiveNodeOverrides): boolean {
  const overrideVisible = liveOverride?.visible
  if (typeof overrideVisible === 'boolean') return overrideVisible
  return (node as { visible?: boolean }).visible !== false
}

export function isFloorplanHierarchyVisible(
  node: AnyNode,
  nodes: Record<string, AnyNode>,
  liveOverrides: Map<string, LiveNodeOverrides>,
  rootId: AnyNodeId,
): boolean {
  // The root is checked on its own because a site-scoped node can be declared
  // on the Site without a `parentId` link. A Site's flag never reaches the
  // nodes on it; see `hidesDescendants`.
  const root = nodes[rootId]
  if (
    root &&
    root.id !== node.id &&
    hidesDescendants(root) &&
    !isFloorplanNodeVisible(root, liveOverrides.get(root.id))
  ) {
    return false
  }

  let current: AnyNode | undefined = node
  const seen = new Set<AnyNodeId>()
  while (current) {
    if (seen.has(current.id)) return true
    seen.add(current.id)
    const reaches = current.id === node.id || hidesDescendants(current)
    if (reaches && !isFloorplanNodeVisible(current, liveOverrides.get(current.id))) return false
    if (current.id === rootId) return true
    const parentId = current.parentId as AnyNodeId | null
    if (!parentId) return true
    current = nodes[parentId]
  }
  return true
}

export const buildContext = buildFloorplanContext

export function collectFloorplanLinkedLevelNodes(
  nodes: Record<string, AnyNode>,
  levelId: AnyNodeId,
  excludedIds: ReadonlySet<AnyNodeId> = new Set(),
): Array<{ id: AnyNodeId; node: AnyNode; children: AnyNode[] }> {
  const linked: Array<{ id: AnyNodeId; node: AnyNode; children: AnyNode[] }> = []
  const kinds = [...nodeRegistry.kindEntries()]
    .filter(([, definition]) => definition.floorplan && definition.floorplanLinkedLevelIds)
    .map(([kind]) => kind)
  for (const node of queryNodes(nodes, { type: kinds })) {
    const definition = nodeRegistry.get(node.type)
    const linkedLevelIds = definition?.floorplanLinkedLevelIds
    if (!definition?.floorplan || !linkedLevelIds) continue
    const id = node.id
    if (excludedIds.has(id)) continue
    if (!linkedLevelIds(node).includes(levelId)) continue
    const childIds = (node as { children?: AnyNodeId[] }).children
    const children = Array.isArray(childIds)
      ? childIds.map((childId) => nodes[childId]).filter((child): child is AnyNode => !!child)
      : []
    linked.push({ id, node, children })
  }
  return linked
}

/**
 * Stable id for a handle on a node, derived from the node id + opaque
 * payload. Used to track hover / active visual state when multiple
 * handles belong to the same node (start vs end endpoint, multiple
 * vertices of a polygon, etc.).
 */
function makeHandleId(nodeId: AnyNodeId, payload: unknown): string {
  if (payload == null) return `${nodeId}`
  if (typeof payload === 'object') {
    // Stable JSON serialisation of common shapes — endpoint discriminator,
    // vertex index, etc. Don't try to handle arbitrarily-deep payloads.
    try {
      return `${nodeId}:${JSON.stringify(payload)}`
    } catch {
      return `${nodeId}`
    }
  }
  return `${nodeId}:${String(payload)}`
}

export function floorplanHandleDoubleClickAffordance(
  geometry: FloorplanGeometry,
): 'delete-vertex' | null {
  return geometry.kind === 'endpoint-handle' && geometry.affordance === 'move-vertex'
    ? 'delete-vertex'
    : null
}

/**
 * Geometry kinds that always render in the overlay pass — interactive
 * handles and node labels. These need to sit above every kind's base
 * geometry regardless of the owning node's z-bucket so that:
 *   - polygon edit handles on a selected slab don't get hidden by the
 *     walls / items resting on top of the slab,
 *   - a zone's name stays legible above the slab covering the zone, and
 *   - measurement labels never get clipped by structural fills.
 */
const OVERLAY_KINDS = new Set<FloorplanGeometry['kind']>([
  'text',
  'endpoint-handle',
  'midpoint-handle',
  'edge-handle',
  'move-handle',
  'move-arrow',
  'rotate-arrow',
  'dimension',
  'dimension-string',
  'dimension-label',
  'equal-spacing-badge',
])

/**
 * Walk a `FloorplanGeometry` tree and split it into two trees: one with
 * only "base" primitives (polygons, paths, fills, strokes) and one with
 * only "overlay" primitives (handles, labels — see `OVERLAY_KINDS`).
 *
 * Groups recurse: a `kind: 'group'` is split into a base group and an
 * overlay group, both carrying the same `transform` so nested rotations
 * / translations apply in both passes. Empty groups collapse to `null`
 * so the caller can skip emitting an `<g>` when there's nothing to draw.
 */
export function splitFloorplanOverlay(g: FloorplanGeometry): {
  base: FloorplanGeometry | null
  overlay: FloorplanGeometry | null
} {
  if (readFloorplanGeometryMetadata(g).renderPass === 'overlay') {
    return { base: null, overlay: g }
  }
  if (isFloorplanAnnotationObstacleGeometry(g)) {
    return { base: null, overlay: g }
  }
  if (OVERLAY_KINDS.has(g.kind)) {
    return { base: null, overlay: g }
  }
  if (g.kind === 'group') {
    const baseChildren: FloorplanGeometry[] = []
    const overlayChildren: FloorplanGeometry[] = []
    for (const child of g.children) {
      const split = splitFloorplanOverlay(child)
      if (split.base) baseChildren.push(split.base)
      if (split.overlay) overlayChildren.push(split.overlay)
    }
    const base: FloorplanGeometry | null =
      baseChildren.length > 0 ? { ...g, children: baseChildren, transform: g.transform } : null
    const overlay: FloorplanGeometry | null =
      overlayChildren.length > 0
        ? { ...g, children: overlayChildren, transform: g.transform }
        : null
    return { base, overlay }
  }
  return { base: g, overlay: null }
}

/** The kinds a pointer grabs: they paint and hit-test above every node's outline. */
const HANDLE_KINDS = new Set<FloorplanGeometry['kind']>([
  'endpoint-handle',
  'midpoint-handle',
  'edge-handle',
  'move-handle',
  'move-arrow',
  'rotate-arrow',
])

/**
 * Splits an overlay tree into its grabbable handles and the rest (labels,
 * dimensions, outlines). The handles render in a pass of their own after
 * every node's overlay: an outline painted later (a neighbouring wall's body)
 * would otherwise cover a selected wall's corner handle and take its press —
 * the 2D twin of the 3D handle hit priority.
 */
export function splitFloorplanHandles(g: FloorplanGeometry): {
  rest: FloorplanGeometry | null
  handles: FloorplanGeometry | null
} {
  if (HANDLE_KINDS.has(g.kind)) return { rest: null, handles: g }
  if (g.kind !== 'group') return { rest: g, handles: null }
  const rest: FloorplanGeometry[] = []
  const handles: FloorplanGeometry[] = []
  for (const child of g.children) {
    const split = splitFloorplanHandles(child)
    if (split.rest) rest.push(split.rest)
    if (split.handles) handles.push(split.handles)
  }
  return {
    rest: rest.length ? { ...g, children: rest } : null,
    handles: handles.length ? { ...g, children: handles } : null,
  }
}

/**
 * Per-node edit chrome hidden while a multi-selection is active: the group is
 * manipulated as one rigid piece (drag to move, R/T to rotate), so individual
 * handles / dimension labels on each member would mislead. `text` stays —
 * zone names are identification, not editing chrome.
 */
const HANDLE_CHROME_KINDS = new Set<FloorplanGeometry['kind']>([
  'endpoint-handle',
  'midpoint-handle',
  'edge-handle',
  'move-handle',
  'move-arrow',
  'rotate-arrow',
  'dimension',
  'dimension-label',
  'equal-spacing-badge',
])

function stripHandleChrome(
  g: FloorplanGeometry,
  keepContextualDimensions = false,
): FloorplanGeometry | null {
  if (
    keepContextualDimensions &&
    readFloorplanGeometryMetadata(g).annotationRole === 'contextual-dimension'
  )
    return g
  if (HANDLE_CHROME_KINDS.has(g.kind)) return null
  if (g.kind === 'group') {
    const children = g.children
      .map((child) => stripHandleChrome(child, keepContextualDimensions))
      .filter((c): c is FloorplanGeometry => c !== null)
    if (children.length === 0) return null
    return { kind: 'group', children, transform: g.transform }
  }
  return g
}

function nodeDepsEqual(a: NodeDeps, b: NodeDeps): boolean {
  const keys: Array<keyof NodeDeps> = [
    'automaticDimensions',
    'node',
    'live',
    'unit',
    'metricNotation',
    'wallDimensionFaces',
    'selected',
    'selectedSubId',
    'highlighted',
    'hovered',
    'moving',
    'liveOverride',
    'palette',
    'unitFocus',
    'siblingEpoch',
    'ctxOverrides',
    'planLevelId',
    'committedNodes',
    'dependencyNodes',
    'interactiveElevators',
  ]
  for (const key of keys) {
    if (!depsValueEqual(a[key], b[key])) return false
  }
  return true
}

function depsValueEqual(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return false
    if (a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
      if (!Object.is(a[i], b[i])) return false
    }
    return true
  }
  return Object.is(a, b)
}

/**
 * Z-order bucket for floor-plan rendering. Lower rank = painted first =
 * sits under everything with a higher rank. SVG renders in document
 * order, so an earlier entry in the array ends up beneath a later one.
 *
 * Three buckets today:
 *   0 — `zone`: conceptual area regions, always under everything else.
 *   1 — `slab` / `ceiling`: the floor / ceiling surface; sits over the
 *       zone but under any structural / furniture geometry placed on it.
 *   2 — every other kind (walls, items, shelves, columns, stairs, …):
 *       structure + furniture, painted on top.
 *
 * Sort is stable in modern JS engines, so siblings within the same
 * bucket keep their DFS order (= scene tree order).
 */
export { floorplanLayerRank }

const ROTATION_WEDGE_COLOR = '#8381ed'
const ROTATION_WEDGE_SEGMENTS = 48

/**
 * Live rotation readout for the floor plan — the 2D twin of the 3D rotate
 * gizmo's wedge. Draws a filled sector + outline swept from the pointer's
 * bearing at grab (`startAngle`) to its current bearing (`endAngle`) around
 * the pivot, plus an upright degree chip at the wedge midpoint. All geometry
 * is in plan coords; the chip counter-rotates `sceneRotationDeg` so it reads
 * horizontally regardless of the building's on-screen orientation.
 */
export function RotationAngleOverlay({
  overlay,
  palette,
  unitsPerPixel: unitsPerPixelOverride,
  sceneRotationDeg,
}: {
  overlay: RotationOverlayState
  palette: Pick<
    FloorplanPalette,
    'measurementLabelBackground' | 'measurementLabelText' | 'measurementStroke'
  >
  unitsPerPixel?: number
  sceneRotationDeg: number
}): React.ReactElement {
  const liveUnitsPerPixel = useFloorplanStaticUnitsPerPixel()
  const unitsPerPixel = unitsPerPixelOverride ?? liveUnitsPerPixel
  const { pivot, startAngle, endAngle, radius, sweep } = overlay
  const span = endAngle - startAngle
  const count = Math.max(8, Math.ceil((Math.abs(span) / Math.PI) * ROTATION_WEDGE_SEGMENTS))
  let d = `M ${pivot[0]} ${pivot[1]}`
  for (let i = 0; i <= count; i++) {
    const a = startAngle + (span * i) / count
    d += ` L ${pivot[0] + Math.cos(a) * radius} ${pivot[1] + Math.sin(a) * radius}`
  }
  d += ' Z'

  const midAngle = startAngle + span / 2
  const labelDist = radius + unitsPerPixel * 14
  const lx = pivot[0] + Math.cos(midAngle) * labelDist
  const ly = pivot[1] + Math.sin(midAngle) * labelDist

  const text = `${Math.round((sweep * 180) / Math.PI)}°`
  const padX = unitsPerPixel * 6
  const padY = unitsPerPixel * 3
  const fontSize = Math.max(unitsPerPixel * 10, 0.08)
  const textWidth = text.length * unitsPerPixel * 6.2
  const plateW = textWidth + padX * 2
  const plateH = fontSize + padY * 2

  return (
    <g className="floorplan-rotation-readout" pointerEvents="none">
      <path d={d} fill={ROTATION_WEDGE_COLOR} fillOpacity={0.18} stroke="none" />
      <path
        d={d}
        fill="none"
        stroke={ROTATION_WEDGE_COLOR}
        strokeLinejoin="round"
        strokeOpacity={0.95}
        strokeWidth={1.8}
        vectorEffect="non-scaling-stroke"
      />
      {/* Counter-rotate the scene transform so the chip stays horizontal. */}
      <g transform={`translate(${lx} ${ly}) rotate(${-sceneRotationDeg})`}>
        <rect
          fill={palette.measurementLabelBackground}
          height={plateH}
          opacity={0.92}
          rx={unitsPerPixel * 3}
          ry={unitsPerPixel * 3}
          stroke={palette.measurementStroke}
          strokeWidth={unitsPerPixel * 0.5}
          vectorEffect="non-scaling-stroke"
          width={plateW}
          x={-plateW / 2}
          y={-plateH / 2}
        />
        <text
          dominantBaseline="middle"
          fill={palette.measurementLabelText}
          fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
          fontSize={fontSize}
          fontWeight={600}
          textAnchor="middle"
          x={0}
          y={0}
        >
          {text}
        </text>
      </g>
    </g>
  )
}

function formatGroupTransform(t?: {
  translate?: readonly [number, number]
  rotate?: number
}): string | undefined {
  if (!t) return undefined
  const parts: string[] = []
  if (t.translate) parts.push(`translate(${t.translate[0]} ${t.translate[1]})`)
  if (t.rotate !== undefined) parts.push(`rotate(${(t.rotate * 180) / Math.PI})`)
  return parts.length > 0 ? parts.join(' ') : undefined
}

function resolveEntryPickupTarget(id: AnyNodeId, subId?: string | null): AnyNode | null {
  const { nodes, readOnly } = useScene.getState()
  const { selection, selectedSubId } = useViewer.getState()
  const node = nodes[id]
  if (
    !node ||
    readOnly ||
    useEditor.getState().mode !== 'select' ||
    getMovingNode() ||
    selection.selectedIds.length !== 1 ||
    selection.selectedIds[0] !== id ||
    selectedSubId !== (subId ?? null) ||
    expandSessionSelectionForNode(id) ||
    !canDirectMoveNode(node) ||
    registryMoveDisabled(node)
  )
    return null
  const definition = nodeRegistry.get(node.type)
  // A bespoke 3D mover needs a plan adapter for its local pose.
  if (definition?.affordanceTools?.move && !definition.floorplanMoveTarget && !definition.placement)
    return null
  const target = resolveMoveActionNode(node, nodes)
  return target && !registryMoveDisabled(target) ? target : null
}

function swallowNextClick(timeoutMs = 0) {
  const swallowClick = (event: MouseEvent) => {
    event.stopPropagation()
    event.preventDefault()
    window.removeEventListener('click', swallowClick, true)
  }
  window.addEventListener('click', swallowClick, true)
  setTimeout(() => {
    window.removeEventListener('click', swallowClick, true)
  }, timeoutMs)
}
