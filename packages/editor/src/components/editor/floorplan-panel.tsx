'use client'

import { Icon } from '@iconify/react'
import {
  type AnyNode,
  type AnyNodeId,
  type BuildingNode,
  buildFloorplanContext,
  buildSvgPolylinePath,
  type CameraControlFrameEvent,
  type CameraPose,
  type CeilingNode,
  CeilingNode as CeilingNodeSchema,
  type ColumnNode,
  calculateLevelMiters,
  createSizedStairFlight,
  DEFAULT_ANGLE_STEP,
  DEFAULT_WALL_THICKNESS,
  type DoorNode,
  DoorNode as DoorNodeSchema,
  type ElevatorNode,
  emitter,
  type FenceNode,
  FLOORPLAN_VIEW_ROTATION_DEG,
  type FloorplanGeometry,
  floorplanLocalToWorldPoint,
  formatAngleRadians,
  formatLinearMeasurement,
  formatNumber as formatLocalizedNumber,
  formatPolygonPath,
  type GeometryContext,
  type GuideNode,
  getRenderableSlabPolygon,
  getWallChordFrame,
  getWallCurveLength,
  getWallPlanFootprint,
  type ItemNode,
  isCurvedWall,
  type LevelNode,
  linearUnitToMeters,
  loadAssetUrl,
  newZone,
  nodeRegistry,
  normalizeWallCurveOffset,
  type Point2D,
  type RoofNode,
  type RoofSegmentNode,
  resolveSlabPlacementElevation,
  resolveTerrainWallConstructionOptions,
  rotatePlanVector as rotateSharedPlanVector,
  runAsSingleSceneHistoryStep,
  type SeparatorNode,
  type SiteNode,
  type SlabNode,
  SlabNode as SlabNodeSchema,
  type StairNode,
  StairNode as StairNodeSchema,
  sampleWallCenterline,
  sceneRegistry,
  snapPointAlongAngleRay,
  spatialGridManager,
  terrainSupportLift,
  useInteractive,
  useLiveNodeOverrides,
  useLiveTransforms,
  useLocale,
  useScene,
  type WallNode,
  WallNode as WallNodeSchema,
  type WindowNode,
  WindowNode as WindowNodeSchema,
  wallClosesRoom,
  wallRectangleCorners,
  worldToFloorplanLocalPoint,
} from '@pascal-app/core'
import { useSegmentDraftChain, useWallSnapIndicator } from '@pascal-app/editor'
import { getSceneTheme, useViewer } from '@pascal-app/viewer'
import {
  createFloorplanNavigationSyncScheduler,
  FloorplanCompassButton,
  FloorplanGeometryRenderer,
  type FloorplanNavigationSyncScheduler,
  framingAnimates,
  type NavigationSyncPose,
  navigationSyncPoseStore,
  publishNavigationSyncPose,
  setFloorplanCompassRotation,
  subscribeFloorplanCameraNavigation,
  subscribeNavigationSyncPose,
  useFloorplanCameraSyncBridge,
} from '@pascal-app/viewer/ui'
import { Command, Ruler } from 'lucide-react'
import {
  type ComponentProps,
  type CSSProperties,
  memo,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { createPortal } from 'react-dom'
import { Vector3 } from 'three'
import { shallow } from 'zustand/shallow'
import {
  hoverRoomFromHit,
  resolvePlanRoomHit,
  roomPickingEnabled,
} from '../../hooks/use-selected-room'
import { resolveCeilingPlanPointSnap } from '../../lib/ceiling-plan-snap'
import {
  alignFloorplanDraftPoint,
  buildFloorplanItemEntry,
  collectLevelDescendants,
  getFloorplanWall as getSharedFloorplanWall,
  type FloorplanNodeTransform as SharedFloorplanNodeTransform,
} from '../../lib/floorplan'
// Site-plan view. Owned under `lib/floorplan/site-plan/**`; this panel
// only chooses between it and the registry layer, and mounts the switch.
import {
  FloorplanDrawingTypeSwitch,
  useSitePlanAvailable,
} from '../../lib/floorplan/site-plan/drawing-type-switch'
import { FloorplanSitePlanLayer } from '../../lib/floorplan/site-plan/site-plan-layer'
import { resolveGenericFloorplanGridEventPoint } from '../../lib/floorplan-grid-event-point'
import type { EditorGridEvent } from '../../lib/grid-event-presentation'
import { groundHeightAt } from '../../lib/ground-surface'
import { guideEmitter } from '../../lib/guide-events'
import {
  acceptsKeyboardPan,
  advanceKeyboardPanMotion,
  clearKeyboardPanKeys,
  createKeyboardPanMotion,
  isKeyboardPanKey,
  type KeyboardPanState,
  keyboardPanSpeed,
  resetKeyboardPanMotion,
  setKeyboardPanKey,
  syncKeyboardPanMotion,
} from '../../lib/keyboard-pan'
import { measurementHint, parseMeasurement } from '../../lib/measurement-parser'
import { POINT_ASK_CURSOR } from '../../lib/point-ask/types'
import {
  createGuideScaleReference,
  formatReferenceScaleLabel,
  isValidReferenceScaleDisplayLength,
  MAX_REFERENCE_SCALE_DISPLAY_LENGTH,
  type ReferenceScaleUnit,
} from '../../lib/reference-scale'
import { snapRegisteredDraftPoint } from '../../lib/registered-draft-snap'
import { selectRoomFromHit } from '../../lib/room-selection-commands'
import { enterBuildingFromPlanHit } from '../../lib/selection-routing'
import { sfxEmitter } from '../../lib/sfx-bus'
import { SITE_BOUNDARY_DRAG_LABEL, siteBoundaryHandlesEnabled } from '../../lib/site-boundary'
import { resolveSlabPlanPointSnap } from '../../lib/slab-plan-snap'
import { planDraftColors } from '../../lib/tool-preview-colors'
import {
  cancelPendingZonePaint,
  focusedUnitNode,
  paintZoneMembership,
  zoneAtLevelPoint,
} from '../../lib/units'
import { cn } from '../../lib/utils'
import {
  getWallDrawVariant,
  getWallLineKind,
  invisibleWallDraftSnapLines,
  useWallDraftThickness,
} from '../../lib/wall-draw-variant'
import { wallSideOfPlanPoint } from '../../lib/wall-placement-pointer'
import {
  addWallPolygonDraftCorner,
  commitWallPolygonDraft,
  discardWallPolygonDraft,
  startWallPolygonDraft,
  wallPolygonDraftWalls,
} from '../../lib/wall-polygon-draft'
import {
  endWallPullRun,
  releaseWallPullDrag,
  useWallPullRun,
  wallDraftIsRun,
} from '../../lib/wall-pull'
import {
  isWallRunFree,
  publishWallRunFeedback,
  snapWallRunDraftPoint,
  wallRunDirection,
} from '../../lib/wall-run-snap'
import { snapBuildingLocalToWorldGrid } from '../../lib/world-grid-snap'
import { nextZoneName } from '../../lib/zone-name'
import useAlignmentGuides from '../../store/use-alignment-guides'
import useDrawingView from '../../store/use-drawing-view'
import type { GuideUiState } from '../../store/use-editor'
import useEditor, {
  isAngleSnapActive,
  isMagneticSnapActive,
  selectSiteFloorplanContext,
} from '../../store/use-editor'
import { useFloorplanDraftPreview } from '../../store/use-floorplan-draft-preview'
import { useFloorplanMarquee } from '../../store/use-floorplan-marquee'
import useInteractionScope, {
  useActiveHandleDrag,
  useEndpointReshape,
  useIsCurveReshape,
  useMovingNode,
  useReshapingNode,
} from '../../store/use-interaction-scope'
import usePlacementPreview from '../../store/use-placement-preview'
import { placementTypingLengthOptions, usePlacementTyping } from '../../store/use-placement-typing'
import { usePointAsk } from '../../store/use-point-ask'
import { expandSessionSelectionForNode } from '../../store/use-session-groups'
import { useStairBuildPreview } from '../../store/use-stair-build-preview'
import {
  activeViewLayout,
  isViewVisible,
  VIEW_2D,
  VIEW_3D,
  visibleScene,
} from '../../store/view-layout'
import { FloorplanAdjacentWallsLayer } from '../editor-2d/floorplan-adjacent-walls-layer'
import { FloorplanAlignmentGuideLayer } from '../editor-2d/floorplan-alignment-guide-layer'
import { FloorplanCursorIndicatorOverlay as Editor2dFloorplanCursorIndicatorOverlay } from '../editor-2d/floorplan-cursor-indicator-overlay'
import { FloorplanGroupActionMenu } from '../editor-2d/floorplan-group-action-menu'
import { FloorplanSiteKeyHandler } from '../editor-2d/floorplan-hotkey-handlers'
import { FloorplanMeasurementToolLayer } from '../editor-2d/floorplan-measurement-tool-layer'
import { FloorplanOpenWallEndsLayer } from '../editor-2d/floorplan-open-wall-ends-layer'
import { FloorplanRegisteredToolLayer } from '../editor-2d/floorplan-registered-tool-layer'
import { FloorplanRegistryActionMenu } from '../editor-2d/floorplan-registry-action-menu'
import { FloorplanRegistryMoveOverlay } from '../editor-2d/floorplan-registry-move-overlay'
import {
  type FloorplanRenderContextValue,
  FloorplanRenderProvider,
} from '../editor-2d/floorplan-render-context'
import { FloorplanSnapBeaconLayer } from '../editor-2d/floorplan-snap-beacon-layer'
import { FloorplanWallMoveGhostLayer } from '../editor-2d/floorplan-wall-move-ghost-layer'
import {
  FLOORPLAN_DRAFT_OUTLINE_WIDTH,
  FloorplanDraftLayer,
} from '../editor-2d/renderers/floorplan-draft-layer'
import { FloorplanDraftMeasurement } from '../editor-2d/renderers/floorplan-draft-measurement'
import { FloorplanMarqueeLayer } from '../editor-2d/renderers/floorplan-marquee-layer'
import { FloorplanPlacementPreviewLayer } from '../editor-2d/renderers/floorplan-placement-preview-layer'
import { FloorplanPlacementTypingHud } from '../editor-2d/renderers/floorplan-placement-typing-hud'
import {
  FloorplanRegistryLayer,
  RotationAngleOverlay,
} from '../editor-2d/renderers/floorplan-registry-layer'
import { FloorplanVoronoiLayer } from '../editor-2d/renderers/floorplan-voronoi-layer'
import { snapToHalf } from '../tools/item/placement-math'
import {
  isBoxSelectPointerSuppressed,
  markBoxSelectHandled,
} from '../tools/select/box-select-state'
import { marqueePolygon } from '../tools/select/marquee-footprint'
import {
  type Point2 as MarqueePoint2,
  polygonsIntersect as marqueePolygonsIntersect,
  segmentIntersectsPolygon as marqueeSegmentIntersectsPolygon,
} from '../tools/select/marquee-geometry'
import {
  createScreenRectangleSelectionElement,
  hideScreenRectangleSelectionElement,
  intersectScreenRects,
  normalizeScreenRect,
  SCREEN_RECTANGLE_SELECTION_DRAG_THRESHOLD_PX,
  type ScreenRect,
  screenRectFromDomRect,
  screenRectsIntersect,
  updateScreenRectangleSelectionElement,
} from '../tools/select/screen-rectangle-selection'
import { collectSelectableCandidateIds } from '../tools/select/select-candidates'
import {
  getAngleArcToSegmentReference,
  getAngleToSegmentReference,
  getSegmentAngleReferenceAtPoint,
} from '../tools/shared/segment-angle'
import {
  chainEndJoinsExistingWall,
  createInvisibleWallOnCurrentLevel,
  createWallOnCurrentLevel,
  getSegmentGridStep,
  isSegmentLongEnough,
  snapWallDraftPoint,
  snapWallDraftPointDetailed,
  snapPointToGrid as snapWallPointToGrid,
  WALL_GRID_STEP,
  WALL_JOIN_SNAP_RADIUS,
  type WallPlanPoint,
} from '../tools/wall/wall-drafting'
import { formatWallDraftHeading, resolveTypedWallEnd } from '../tools/wall/wall-typed-entry'
import { resolveFloorplanBackgroundSelection } from './floorplan-background-selection'
import {
  captureFloorplanSvgCrop,
  setEditorFloorplanContext,
  setEditorFloorplanPoseHandler,
} from './floorplan-context-bridge'
import {
  canApplyFloorplanNavigationSync,
  canZoomFloorplanDuringNavigation,
  type FloorplanPresentationViewBox,
  finalizeFloorplanNavigation,
  flushFloorplanRotationPresentationRestore,
  getFloorplanRotationOverscanViewBox,
  queueFloorplanRotationPresentationRestore,
  resolveFloorplanPresentationViewBox,
} from './floorplan-navigation-presentation'
import {
  endFloorplanWallTypingOnCancel,
  installFloorplanWallTypingKeys,
} from './floorplan-wall-typing-keys'
import { swallowNextClick } from './handles/use-handle-drag'
import { useFloorplanBackgroundPlacement } from './use-floorplan-background-placement'
import { useFloorplanHitTesting } from './use-floorplan-hit-testing'
import { useFloorplanSceneData, useStoreWhileShown } from './use-floorplan-scene-data'
import { sceneSpan } from './views/scene-region'

const FALLBACK_VIEW_SIZE = 12
const FLOORPLAN_PADDING = 2
const MIN_VIEWPORT_WIDTH_RATIO = 0.08
// However large the fitted plan (a whole lot), zooming in goes down to a view this wide (m): a
// casing leg or a stud's edge fills the screen.
const MIN_VIEWPORT_WIDTH = 0.6
const MAX_VIEWPORT_WIDTH_RATIO = 40
const PANEL_MIN_WIDTH = 420
const PANEL_MIN_HEIGHT = 320
const PANEL_DEFAULT_WIDTH = 560
const PANEL_DEFAULT_HEIGHT = 360
const PANEL_MARGIN = 16
const PANEL_DEFAULT_BOTTOM_OFFSET = 96
const MIN_GRID_SCREEN_SPACING = 12
const GRID_COORDINATE_PRECISION = 6
const MAJOR_GRID_STEP = WALL_GRID_STEP * 2
const FLOORPLAN_MINOR_GRID_STROKE_WIDTH = 0.14
const FLOORPLAN_MAJOR_GRID_STROKE_WIDTH = 0.26
const FLOORPLAN_WALL_THICKNESS_SCALE = 1.18
const FLOORPLAN_MIN_VISIBLE_WALL_THICKNESS = 0.13
const FLOORPLAN_MAX_EXTRA_THICKNESS = 0.035
const FLOORPLAN_PANEL_LAYOUT_STORAGE_KEY = 'pascal-editor-floorplan-panel-layout'
const EMPTY_WALL_MITER_DATA = calculateLevelMiters([])
const EDITOR_CURSOR = "url('/cursor.svg') 4 2, default"
const FLOORPLAN_CURSOR_INDICATOR_LINE_HEIGHT = 18
const FLOORPLAN_CURSOR_BADGE_OFFSET_X = 14
const FLOORPLAN_CURSOR_BADGE_OFFSET_Y = 14
const FLOORPLAN_CURSOR_MARKER_CORE_RADIUS_PX = 3
const FLOORPLAN_CURSOR_MARKER_GLOW_RADIUS_PX = 10
const FLOORPLAN_DRAFT_ANCHOR_RADIUS_PX = 7
const FLOORPLAN_ENDPOINT_HANDLE_RADIUS_PX = 7
const FLOORPLAN_ENDPOINT_HANDLE_SELECTED_RADIUS_PX = 8
const FLOORPLAN_ENDPOINT_HANDLE_ACTIVE_RADIUS_PX = 9
const FLOORPLAN_ENDPOINT_HANDLE_DOT_RADIUS_PX = 3
const FLOORPLAN_ENDPOINT_HANDLE_ACTIVE_DOT_RADIUS_PX = 4
const FLOORPLAN_CURVE_HANDLE_DOT_RADIUS_PX = 3
const FLOORPLAN_POLYGON_VERTEX_RADIUS_PX = 6.5
const FLOORPLAN_POLYGON_VERTEX_ACTIVE_RADIUS_PX = 7.5
const FLOORPLAN_POLYGON_VERTEX_DOT_RADIUS_PX = 2.5
const FLOORPLAN_POLYGON_VERTEX_ACTIVE_DOT_RADIUS_PX = 3
const FLOORPLAN_POLYGON_MIDPOINT_RADIUS_PX = 4
const FLOORPLAN_POLYGON_MIDPOINT_HOVER_RADIUS_PX = 4.6
const FLOORPLAN_POLYGON_MIDPOINT_DOT_RADIUS_PX = 1.8
const FLOORPLAN_POLYGON_EDGE_HIT_STROKE_WIDTH_PX = 30
const FLOORPLAN_POLYGON_EDGE_HOVER_GLOW_STROKE_WIDTH_PX = 12
const FLOORPLAN_POLYGON_EDGE_VISIBLE_STROKE_WIDTH_PX = 4
const FLOORPLAN_MARQUEE_OUTLINE_WIDTH = 0.055
const FLOORPLAN_MARQUEE_GLOW_WIDTH = 0.14
const FLOORPLAN_HOVER_TRANSITION = 'opacity 180ms cubic-bezier(0.2, 0, 0, 1)'
const FLOORPLAN_WALL_HIT_STROKE_WIDTH = 18
const FLOORPLAN_OPENING_HIT_STROKE_WIDTH = 16
const FLOORPLAN_OPENING_STROKE_WIDTH = 0.05
const FLOORPLAN_ENDPOINT_HIT_STROKE_WIDTH = 18
const FLOORPLAN_ENDPOINT_HOVER_GLOW_STROKE_WIDTH = 16
const FLOORPLAN_ENDPOINT_HOVER_RING_STROKE_WIDTH = 7
const FLOORPLAN_MARQUEE_DRAG_THRESHOLD_PX = 4
const FLOORPLAN_ACTION_MENU_HORIZONTAL_PADDING = 60
const FLOORPLAN_ACTION_MENU_MIN_ANCHOR_Y = 56
const FLOORPLAN_DEFAULT_WINDOW_LOCAL_Y = 1.5

// Match the guide plane footprint used in the 3D renderer so the 2D overlay aligns.
const FLOORPLAN_GUIDE_BASE_WIDTH = 10
const FLOORPLAN_GUIDE_MIN_SCALE = 0.01
const FLOORPLAN_GUIDE_HANDLE_SIZE = 0.22
const FLOORPLAN_GUIDE_HANDLE_HIT_RADIUS = 0.3
const FLOORPLAN_GUIDE_SELECTION_STROKE_WIDTH = 0.05
const FLOORPLAN_GUIDE_HANDLE_HINT_OFFSET = 72
const FLOORPLAN_GUIDE_HANDLE_HINT_PADDING_X = 92
const FLOORPLAN_GUIDE_HANDLE_HINT_PADDING_Y = 48
const FLOORPLAN_GUIDE_ROTATION_SNAP_DEGREES = 15
const FLOORPLAN_ROTATION_DEGREES_PER_PIXEL = 0.35
const FLOORPLAN_VIEW_ANIMATION_TIME_CONSTANT_MS = 90
const FLOORPLAN_VIEW_ANIMATION_EPSILON = 0.0005
const FLOORPLAN_ROTATION_ANIMATION_EPSILON_DEG = 0.01
type FloorplanViewport = {
  centerX: number
  centerY: number
  width: number
}

type FloorplanNavigationViewOptions = {
  smooth?: boolean
  clampViewWidth?: boolean
}

type FloorplanViewAnimationTarget = {
  viewport: FloorplanViewport
  userRotationDeg: number
  lastTimestamp: number | null
}

function floorplanViewportEquals(a: FloorplanViewport | null, b: FloorplanViewport | null) {
  if (a === b) return true
  if (!(a && b)) return false
  return a.centerX === b.centerX && a.centerY === b.centerY && a.width === b.width
}

function floorplanViewportWithinEpsilon(
  a: FloorplanViewport,
  b: FloorplanViewport,
  epsilon: number,
) {
  return (
    Math.abs(a.centerX - b.centerX) < epsilon &&
    Math.abs(a.centerY - b.centerY) < epsilon &&
    Math.abs(a.width - b.width) < epsilon
  )
}

type SvgPoint = {
  x: number
  y: number
}

type PanState = {
  pointerId: number
  clientX: number
  clientY: number
  centerSvg: SvgPoint
}

type FloorplanRotationState = {
  pointerId: number
  startClientX: number
  initialUserRotationDeg: number
  viewportCenterLocal: SvgPoint
  svg: SVGSVGElement
  svgStyle: {
    transform: string
    transformOrigin: string
    willChange: string
  }
  latestUserRotationDeg: number
  latestViewport: FloorplanViewport
}

type FloorplanNavigationSyncPresentationState = {
  initialUserRotationDeg: number
  initialSceneRotationDeg: number
  latestUserRotationDeg: number
  latestSceneRotationDeg: number
  latestViewport: FloorplanViewport
  svg: SVGSVGElement
  svgStyle: {
    transform: string
    transformOrigin: string
    willChange: string
  }
}

function restoreFloorplanNavigationSyncPresentation(
  presentationState: FloorplanNavigationSyncPresentationState,
) {
  presentationState.svg.style.transform = presentationState.svgStyle.transform
  presentationState.svg.style.transformOrigin = presentationState.svgStyle.transformOrigin
  presentationState.svg.style.willChange = presentationState.svgStyle.willChange
}

type FloorplanScreenSelectionState = {
  pointerId: number
  startClientX: number
  startClientY: number
  currentClientX: number
  currentClientY: number
  isDragging: boolean
}

type GestureLikeEvent = Event & {
  clientX?: number
  clientY?: number
  scale?: number
}

type PanelRect = {
  x: number
  y: number
  width: number
  height: number
}

type ResizeDirection = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw'

type PanelInteractionState = {
  pointerId: number
  startClientX: number
  startClientY: number
  initialRect: PanelRect
  type: 'drag' | 'resize'
  direction?: ResizeDirection
}

type ViewportBounds = {
  width: number
  height: number
}

type OpeningNode = WindowNode | DoorNode

type WallEndpoint = 'start' | 'end'

type FloorplanCursorIndicator =
  | {
      kind: 'asset'
      iconSrc: string
    }
  | {
      kind: 'icon'
      icon: string
    }

type PersistedPanelLayout = {
  rect: PanelRect
  viewport: ViewportBounds
}

type FloorplanSelectionBounds = {
  minX: number
  maxX: number
  minY: number
  maxY: number
}

type LinkedWallSnapshot = {
  id: WallNode['id']
  start: WallPlanPoint
  end: WallPlanPoint
}

type WallEndpointDragState = {
  pointerId: number
  wallId: WallNode['id']
  endpoint: WallEndpoint
  fixedPoint: WallPlanPoint
  currentPoint: WallPlanPoint
  originalStart: WallPlanPoint
  originalEnd: WallPlanPoint
  linkedWalls: LinkedWallSnapshot[]
}

type WallCurveDragState = {
  pointerId: number
  wallId: WallNode['id']
  currentCurveOffset: number
}

type PendingFenceDragState = {
  pointerId: number
  fenceId: FenceNode['id']
  startClientX: number
  startClientY: number
}

const GUIDE_CORNERS = ['nw', 'ne', 'se', 'sw'] as const

type GuideCorner = (typeof GUIDE_CORNERS)[number]

type GuideInteractionMode = 'resize' | 'rotate' | 'translate'

type GuideTransformDraft = {
  guideId: GuideNode['id']
  position: WallPlanPoint
  scale: number
  rotation: number
}

// The in-flight reference-scale measurement. Only the per-CLICK fields live
// here (guide + start anchor); the rubber-band's moving END is the shared
// `useFloorplanDraftPreview.cursorPoint` (set on every move anyway), so it
// never re-renders the panel — `FloorplanReferenceScaleDraftLine` reads it.
type ReferenceScaleDraft = {
  guideId: GuideNode['id']
  start: WallPlanPoint | null
}

type PendingReferenceScale = {
  guideId: GuideNode['id']
  start: WallPlanPoint
  end: WallPlanPoint
  measuredLengthUnits: number
}

type GuideHandleHintAnchor = {
  x: number
  y: number
  directionX: number
  directionY: number
}

type GuideInteractionState = {
  pointerId: number
  guideId: GuideNode['id']
  corner: GuideCorner
  mode: GuideInteractionMode
  aspectRatio: number
  centerSvg: SvgPoint
  oppositeCornerSvg: SvgPoint | null
  pointerOffsetSvg: WallPlanPoint
  rotationSvg: number
  cornerBaseAngle: number
  scale: number
}

type WallEndpointDraft = {
  wallId: WallNode['id']
  endpoint: WallEndpoint
  start: WallPlanPoint
  end: WallPlanPoint
  linkedWalls: LinkedWallSnapshot[]
}

type WallCurveDraft = {
  wallId: WallNode['id']
  curveOffset: number
}

type SiteBoundaryDraft = {
  siteId: SiteNode['id']
  polygon: WallPlanPoint[]
}

type SiteVertexDragState = {
  pointerId: number
  siteId: SiteNode['id']
  vertexIndex: number
}

type WallPolygonEntry = {
  wall: WallNode
  polygon: Point2D[]
  points: string
}

type FloorplanFenceEntry = {
  fence: FenceNode
  centerline: Point2D[]
  markerFrames: Array<{
    angleDeg: number
    point: Point2D
  }>
  path: string
}

type OpeningPolygonEntry = {
  opening: OpeningNode
  polygon: Point2D[]
  points: string
}

type SlabPolygonEntry = {
  slab: SlabNode
  polygon: Point2D[]
  holes: Point2D[][]
  visualPolygon: Point2D[]
  visualHoles: Point2D[][]
  path: string
}

type CeilingPolygonEntry = {
  ceiling: CeilingNode
  polygon: Point2D[]
  holes: Point2D[][]
  path: string
}

type SitePolygonEntry = {
  site: SiteNode
  polygon: Point2D[]
  points: string
}

type FloorplanLineSegment = {
  start: Point2D
  end: Point2D
}

type FloorplanItemEntry = {
  dimensionPolygon: Point2D[]
  item: ItemNode
  points: string
  polygon: Point2D[]
  usesRealMesh: boolean
  // Scene-space center (x, y = plan coords) and rotation in radians, plus the
  // footprint dimensions. Used to place the optional floor-plan image overlay
  // in the correct position, orientation, and size.
  center: Point2D
  rotation: number
  width: number
  depth: number
}

type ReferenceFloorData = {
  ceilingPolygons: CeilingPolygonEntry[]
  columnEntries: ReferenceFloorColumnEntry[]
  fenceEntries: FloorplanFenceEntry[]
  itemEntries: FloorplanItemEntry[]
  openingPolygons: OpeningPolygonEntry[]
  registryEntries: ReferenceFloorRegistryEntry[]
  slabPolygons: SlabPolygonEntry[]
  wallPolygons: WallPolygonEntry[]
}

type ReferenceFloorColumnEntry = {
  column: ColumnNode
  points: string
  polygon: Point2D[]
}

type ReferenceFloorRegistryEntry = {
  geometry: FloorplanGeometry
  node: AnyNode
}

// Top-level structural kinds drawn on the *reference* (dimmed, below) floor
// via their `def.floorplan` builder, so the symbol is identical to the active
// floor. Walls / columns / slabs / fences / items / openings still have
// bespoke reference rendering above; these five are the registry-driven kinds
// that don't.
//
// This is a deliberate curation, NOT "every kind with a `def.floorplan`":
// ~24 kinds expose one, including children (`roof-segment`, `stair-segment`),
// containers (`level`, `building`), and surfaces (`ceiling`, `zone`) that
// either render through a parent's builder or shouldn't appear as standalone
// reference symbols — auto-deriving would double-draw or clutter the floor.
// The list also can't live on `NodeDefinition`: "reference floor" is an
// editor 2D-view concept that `packages/core` must stay unaware of (see
// wiki/architecture/layers.md). New top-level structural kinds opt in here.
const REFERENCE_REGISTRY_KINDS = new Set<AnyNode['type']>([
  'stair',
  'roof',
  'shelf',
  'spawn',
  'elevator',
])

type FloorplanPalette = {
  surface: string
  minorGrid: string
  majorGrid: string
  minorGridOpacity: number
  majorGridOpacity: number
  slabFill: string
  slabStroke: string
  selectedSlabFill: string
  selectedSlabStroke: string
  ceilingFill: string
  ceilingStroke: string
  selectedCeilingFill: string
  selectedCeilingStroke: string
  wallFill: string
  wallStroke: string
  wallInnerStroke: string
  wallShadow: string
  wallHoverStroke: string
  deleteFill: string
  deleteStroke: string
  deleteWallFill: string
  deleteWallHoverStroke: string
  selectedFill: string
  selectedStroke: string
  draftFill: string
  draftStroke: string
  cursor: string
  editCursor: string
  anchor: string
  openingFill: string
  openingStroke: string
  measurementStroke: string
  roofFill: string
  roofActiveFill: string
  roofSelectedFill: string
  roofStroke: string
  roofActiveStroke: string
  roofSelectedStroke: string
  roofRidgeStroke: string
  roofSelectedRidgeStroke: string
  stairFill: string
  stairSelectedFill: string
  stairStroke: string
  stairAccent: string
  stairTread: string
  stairSelectedTread: string
  endpointHandleFill: string
  endpointHandleStroke: string
  endpointHandleHoverStroke: string
  endpointHandleActiveFill: string
  endpointHandleActiveStroke: string
  curveHandleFill: string
  curveHandleStroke: string
  curveHandleHoverStroke: string
}

const resizeCursorByDirection: Record<ResizeDirection, string> = {
  n: 'ns-resize',
  s: 'ns-resize',
  e: 'ew-resize',
  w: 'ew-resize',
  ne: 'nesw-resize',
  nw: 'nwse-resize',
  se: 'nwse-resize',
  sw: 'nesw-resize',
}

const resizeHandleConfigurations: Array<{
  direction: ResizeDirection
  className: string
}> = [
  {
    direction: 'n',
    className: 'absolute top-0 left-4 right-4 z-20 h-2 cursor-ns-resize',
  },
  {
    direction: 's',
    className: 'absolute right-4 bottom-0 left-4 z-20 h-2 cursor-ns-resize',
  },
  {
    direction: 'e',
    className: 'absolute top-4 right-0 bottom-4 z-20 w-2 cursor-ew-resize',
  },
  {
    direction: 'w',
    className: 'absolute top-4 bottom-4 left-0 z-20 w-2 cursor-ew-resize',
  },
  {
    direction: 'ne',
    className: 'absolute top-0 right-0 z-20 h-4 w-4 cursor-nesw-resize',
  },
  {
    direction: 'nw',
    className: 'absolute top-0 left-0 z-20 h-4 w-4 cursor-nwse-resize',
  },
  {
    direction: 'se',
    className: 'absolute right-0 bottom-0 z-20 h-4 w-4 cursor-nwse-resize',
  },
  {
    direction: 'sw',
    className: 'absolute bottom-0 left-0 z-20 h-4 w-4 cursor-nesw-resize',
  },
]

const guideCornerSigns: Record<GuideCorner, { x: -1 | 1; y: -1 | 1 }> = {
  nw: { x: -1, y: -1 },
  ne: { x: 1, y: -1 },
  se: { x: 1, y: 1 },
  sw: { x: -1, y: 1 },
}

const oppositeGuideCorner: Record<GuideCorner, GuideCorner> = {
  nw: 'se',
  ne: 'sw',
  se: 'nw',
  sw: 'ne',
}

function clamp(value: number, min: number, max: number) {
  return Math.min(Math.max(value, min), max)
}

function resolveFloorplanViewWidth(
  requestedWidth: number,
  currentWidth: number,
  fittedViewport: FloorplanViewport | null,
  clampViewWidth: boolean,
) {
  if (!(Number.isFinite(requestedWidth) && requestedWidth > 0)) {
    return currentWidth
  }

  if (!clampViewWidth || !fittedViewport) {
    return Math.max(0.001, requestedWidth)
  }

  const minWidth = Math.min(fittedViewport.width * MIN_VIEWPORT_WIDTH_RATIO, MIN_VIEWPORT_WIDTH)
  const maxWidth = fittedViewport.width * MAX_VIEWPORT_WIDTH_RATIO

  return clamp(requestedWidth, Math.min(minWidth, currentWidth), Math.max(maxWidth, currentWidth))
}

function getSelectionModifierKeys(event?: {
  metaKey?: boolean
  ctrlKey?: boolean
  shiftKey?: boolean
  altKey?: boolean
}) {
  return {
    meta: Boolean(event?.metaKey),
    ctrl: Boolean(event?.ctrlKey),
    shift: Boolean(event?.shiftKey),
    alt: Boolean(event?.altKey),
  }
}

const isMarqueeVec2 = (v: unknown): v is [number, number] =>
  Array.isArray(v) && v.length === 2 && v.every((n) => typeof n === 'number')
const isMarqueeVec2Array = (v: unknown): v is [number, number][] =>
  Array.isArray(v) && v.length > 0 && v.every(isMarqueeVec2)

/** The screen marquee mapped into plan coordinates through the scene CTM —
 *  a quad (rotated views give a rotated quad, so tests stay exact). */
function screenRectToPlanQuad(rect: ScreenRect, scene: SVGGElement): MarqueePoint2[] | null {
  const svg = scene.ownerSVGElement
  const ctm = scene.getScreenCTM()
  if (!(svg && ctm)) return null
  const inverse = ctm.inverse()
  const corners: [number, number][] = [
    [rect.minX, rect.minY],
    [rect.maxX, rect.minY],
    [rect.maxX, rect.maxY],
    [rect.minX, rect.maxY],
  ]
  const quad: MarqueePoint2[] = []
  for (const [x, y] of corners) {
    const pt = svg.createSVGPoint()
    pt.x = x
    pt.y = y
    const plan = pt.matrixTransform(inverse)
    quad.push([plan.x, plan.y])
  }
  return quad
}

function collectFloorplanScreenSelectionIds(rect: ScreenRect, svg: SVGSVGElement): string[] {
  const scene = svg.querySelector<SVGGElement>('[data-floorplan-scene]')
  if (!scene) {
    return []
  }

  const candidateIds = collectSelectableCandidateIds()
  if (candidateIds.length === 0) {
    return []
  }

  // Plan-footprint membership for the data kinds — walls/fences by their
  // segment, slab/ceiling/zone by their polygon — exact under rotated
  // geometry AND rotated views. The DOM-rect fallback below is an
  // axis-aligned screen AABB, which inflates around anything diagonal.
  const planQuad = screenRectToPlanQuad(rect, scene)
  const sceneNodes = useScene.getState().nodes
  const dataTested = new Set<string>()
  const hitIdsFromData = new Set<string>()
  if (planQuad) {
    for (const id of candidateIds) {
      const node = sceneNodes[id as AnyNodeId] as
        | { start?: unknown; end?: unknown; polygon?: unknown }
        | undefined
      if (!node) continue
      const { start, end } = node
      const polygon = marqueePolygon(node)
      if (isMarqueeVec2(start) && isMarqueeVec2(end)) {
        dataTested.add(id)
        if (marqueeSegmentIntersectsPolygon(start, end, planQuad)) hitIdsFromData.add(id)
      } else if (isMarqueeVec2Array(polygon)) {
        dataTested.add(id)
        if (marqueePolygonsIntersect(polygon, planQuad)) hitIdsFromData.add(id)
      }
    }
  }

  const candidateIdSet = new Set(candidateIds.filter((id) => !dataTested.has(id)))
  const hitIds = new Set<string>()
  const baseElementsById = new Map<string, SVGGraphicsElement[]>()
  const fallbackElementsById = new Map<string, SVGGraphicsElement[]>()
  const baseLayer = scene.querySelector('.floorplan-registry-base')

  for (const element of scene.querySelectorAll<SVGGraphicsElement>('[data-node-id]')) {
    const id = element.getAttribute('data-node-id')
    if (!id || !candidateIdSet.has(id)) {
      continue
    }

    const targetMap = baseLayer?.contains(element) ? baseElementsById : fallbackElementsById
    const existing = targetMap.get(id)
    if (existing) {
      existing.push(element)
    } else {
      targetMap.set(id, [element])
    }
  }

  for (const id of candidateIdSet) {
    const elements = baseElementsById.get(id) ?? fallbackElementsById.get(id) ?? []
    for (const element of elements) {
      const elementRect = element.getBoundingClientRect()
      if (elementRect.width <= 0 && elementRect.height <= 0) {
        continue
      }

      if (screenRectsIntersect(rect, screenRectFromDomRect(elementRect))) {
        hitIds.add(id)
        break
      }
    }
  }

  return candidateIds.filter((id) => hitIds.has(id) || hitIdsFromData.has(id))
}

function swallowNextFloorplanScreenSelectionClick() {
  const swallowClick = (event: Event) => {
    event.preventDefault()
    event.stopPropagation()
    window.removeEventListener('click', swallowClick, true)
  }

  window.addEventListener('click', swallowClick, true)
  window.setTimeout(() => window.removeEventListener('click', swallowClick, true), 200)
}

function toPoint2D(point: WallPlanPoint): Point2D {
  return { x: point[0], y: point[1] }
}

function toWallPlanPoint(point: Point2D): WallPlanPoint {
  return [point.x, point.y]
}

function getFloorplanEdgeNormal(start: WallPlanPoint, end: WallPlanPoint): WallPlanPoint | null {
  const dx = end[0] - start[0]
  const dy = end[1] - start[1]
  const length = Math.hypot(dx, dy)
  if (length < 1e-6) {
    return null
  }

  return [-dy / length, dx / length]
}

function moveFloorplanPolygonEdge(
  polygon: WallPlanPoint[],
  edgeIndex: number,
  edgeNormal: WallPlanPoint,
  initialPlanPoint: WallPlanPoint,
  nextPlanPoint: WallPlanPoint,
): WallPlanPoint[] {
  if (polygon.length < 2) {
    return polygon
  }

  const edgeStartIndex = edgeIndex
  const edgeEndIndex = (edgeStartIndex + 1) % polygon.length
  const deltaX = nextPlanPoint[0] - initialPlanPoint[0]
  const deltaY = nextPlanPoint[1] - initialPlanPoint[1]
  const normalDistance = deltaX * edgeNormal[0] + deltaY * edgeNormal[1]

  return polygon.map((point, index) =>
    index === edgeStartIndex || index === edgeEndIndex
      ? [point[0] + edgeNormal[0] * normalDistance, point[1] + edgeNormal[1] * normalDistance]
      : point,
  )
}

function toSvgX(value: number): number {
  return value
}

function toSvgY(value: number): number {
  return value
}

function toSvgPoint(point: Point2D): SvgPoint {
  return {
    x: toSvgX(point.x),
    y: toSvgY(point.y),
  }
}

function toSvgPlanPoint(point: WallPlanPoint): SvgPoint {
  return {
    x: toSvgX(point[0]),
    y: toSvgY(point[1]),
  }
}

function toPlanPointFromSvgPoint(svgPoint: SvgPoint): WallPlanPoint {
  return [toSvgX(svgPoint.x), toSvgY(svgPoint.y)]
}

function getSnappedFloorplanPoint(point: WallPlanPoint): WallPlanPoint {
  return [snapToHalf(point[0]), snapToHalf(point[1])]
}

function rotateVector([x, y]: WallPlanPoint, angle: number): WallPlanPoint {
  const cos = Math.cos(angle)
  const sin = Math.sin(angle)
  return [x * cos - y * sin, x * sin + y * cos]
}

function addVectorToSvgPoint(point: SvgPoint, [dx, dy]: WallPlanPoint): SvgPoint {
  return {
    x: point.x + dx,
    y: point.y + dy,
  }
}

function subtractSvgPoints(point: SvgPoint, origin: SvgPoint): WallPlanPoint {
  return [point.x - origin.x, point.y - origin.y]
}

function midpointBetweenSvgPoints(start: SvgPoint, end: SvgPoint): SvgPoint {
  return {
    x: (start.x + end.x) / 2,
    y: (start.y + end.y) / 2,
  }
}

function getGuideWidth(scale: number) {
  return FLOORPLAN_GUIDE_BASE_WIDTH * scale
}

function getGuideHeight(width: number, aspectRatio: number) {
  return width / aspectRatio
}

function getGuideCenterSvgPoint(guide: GuideNode): SvgPoint {
  return {
    x: toSvgX(guide.position[0]),
    y: toSvgY(guide.position[2]),
  }
}

function getGuideCornerLocalOffset(
  width: number,
  height: number,
  corner: GuideCorner,
): WallPlanPoint {
  const signs = guideCornerSigns[corner]
  return [(width / 2) * signs.x, (height / 2) * signs.y]
}

function getGuideCornerSvgPoint(
  centerSvg: SvgPoint,
  width: number,
  height: number,
  rotationSvg: number,
  corner: GuideCorner,
): SvgPoint {
  return addVectorToSvgPoint(
    centerSvg,
    rotateVector(getGuideCornerLocalOffset(width, height, corner), rotationSvg),
  )
}

function snapAngleToIncrement(angle: number, incrementDegrees: number) {
  const incrementRadians = (incrementDegrees * Math.PI) / 180
  return Math.round(angle / incrementRadians) * incrementRadians
}

function toPositiveAngleDegrees(angle: number) {
  const angleDegrees = (angle * 180) / Math.PI
  return ((angleDegrees % 180) + 180) % 180
}

function getResizeCursorForAngle(angle: number) {
  const normalizedDegrees = toPositiveAngleDegrees(angle)

  if (normalizedDegrees < 22.5 || normalizedDegrees >= 157.5) {
    return 'ew-resize'
  }

  if (normalizedDegrees < 67.5) {
    return 'nwse-resize'
  }

  if (normalizedDegrees < 112.5) {
    return 'ns-resize'
  }

  return 'nesw-resize'
}

function getGuideResizeCursorAngle(corner: GuideCorner, aspectRatio: number, rotationSvg: number) {
  const signs = guideCornerSigns[corner]
  // Screen-space direction from the guide center toward the dragged corner:
  // the corner diagonal depends on the image aspect, not a fixed 45°.
  return Math.atan2(signs.y, signs.x * aspectRatio) + rotationSvg
}

function getGuideResizeCursor(angle: number, isDarkMode: boolean) {
  const strokeColor = isDarkMode ? '#ffffff' : '#09090b'
  const outlineColor = isDarkMode ? '#0a0e1b' : '#ffffff'
  const degrees = Math.round((angle * 180) / Math.PI)
  const arrowPath = 'M5 12h14M8.5 8.5 5 12l3.5 3.5M15.5 8.5 19 12l-3.5 3.5'
  const svgMarkup = `
    <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none">
      <g transform="rotate(${degrees} 12 12)">
        <path d="${arrowPath}" stroke="${outlineColor}" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>
        <path d="${arrowPath}" stroke="${strokeColor}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
      </g>
    </svg>
  `.trim()

  return buildCursorUrl(svgMarkup, 12, 12, getResizeCursorForAngle(angle))
}

function buildCursorUrl(svgMarkup: string, hotspotX: number, hotspotY: number, fallback: string) {
  return `url("data:image/svg+xml,${encodeURIComponent(svgMarkup)}") ${hotspotX} ${hotspotY}, ${fallback}`
}

function getGuideRotateCursor(isDarkMode: boolean) {
  const strokeColor = isDarkMode ? '#ffffff' : '#09090b'
  const outlineColor = isDarkMode ? '#0a0e1b' : '#ffffff'
  const svgMarkup = `
    <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none">
      <path d="M7 15.75a6 6 0 1 0 1.9-8.28" stroke="${outlineColor}" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>
      <path d="M7 5.5v4.5h4.5" stroke="${outlineColor}" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>
      <path d="M7 15.75a6 6 0 1 0 1.9-8.28" stroke="${strokeColor}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
      <path d="M7 5.5v4.5h4.5" stroke="${strokeColor}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
    </svg>
  `.trim()

  return buildCursorUrl(svgMarkup, 12, 12, 'pointer')
}

function getGuideSvgRotation(rotationY: number) {
  return normalizeAngle(-rotationY)
}

function getGuideSceneRotationFromSvgRotation(rotationSvg: number) {
  return normalizeAngle(-rotationSvg)
}

function buildGuideTranslateDraft(
  interaction: GuideInteractionState,
  pointerSvg: SvgPoint,
): GuideTransformDraft {
  const centerSvg = addVectorToSvgPoint(pointerSvg, [
    -interaction.pointerOffsetSvg[0],
    -interaction.pointerOffsetSvg[1],
  ])

  return {
    guideId: interaction.guideId,
    position: toPlanPointFromSvgPoint(centerSvg),
    scale: interaction.scale,
    rotation: getGuideSceneRotationFromSvgRotation(interaction.rotationSvg),
  }
}

function normalizeAngle(angle: number) {
  let nextAngle = angle

  while (nextAngle <= -Math.PI) {
    nextAngle += Math.PI * 2
  }

  while (nextAngle > Math.PI) {
    nextAngle -= Math.PI * 2
  }

  return nextAngle
}

function areGuideTransformDraftsEqual(
  previousDraft: GuideTransformDraft | null,
  nextDraft: GuideTransformDraft | null,
  epsilon = 1e-6,
) {
  if (previousDraft === nextDraft) {
    return true
  }

  if (!(previousDraft && nextDraft)) {
    return false
  }

  return (
    previousDraft.guideId === nextDraft.guideId &&
    Math.abs(previousDraft.position[0] - nextDraft.position[0]) <= epsilon &&
    Math.abs(previousDraft.position[1] - nextDraft.position[1]) <= epsilon &&
    Math.abs(previousDraft.scale - nextDraft.scale) <= epsilon &&
    Math.abs(previousDraft.rotation - nextDraft.rotation) <= epsilon
  )
}

function doesGuideMatchDraft(guide: GuideNode, draft: GuideTransformDraft, epsilon = 1e-6) {
  return (
    Math.abs(guide.position[0] - draft.position[0]) <= epsilon &&
    Math.abs(guide.position[2] - draft.position[1]) <= epsilon &&
    Math.abs(guide.scale - draft.scale) <= epsilon &&
    Math.abs(normalizeAngle(guide.rotation[1] - draft.rotation)) <= epsilon
  )
}

function transformGuideReferencePoint(
  point: WallPlanPoint,
  guide: GuideNode,
  draft: GuideTransformDraft,
): WallPlanPoint {
  const oldCenterSvg = getGuideCenterSvgPoint(guide)
  const newCenterSvg: SvgPoint = {
    x: toSvgX(draft.position[0]),
    y: toSvgY(draft.position[1]),
  }
  const oldRotationSvg = getGuideSvgRotation(guide.rotation[1])
  const newRotationSvg = getGuideSvgRotation(draft.rotation)
  const oldScale = guide.scale > 0 ? guide.scale : 1
  const newScale = draft.scale > 0 ? draft.scale : oldScale
  const pointSvg = toSvgPlanPoint(point)
  const localUnrotated = rotateVector(subtractSvgPoints(pointSvg, oldCenterSvg), -oldRotationSvg)
  const localScaled: WallPlanPoint = [
    (localUnrotated[0] / oldScale) * newScale,
    (localUnrotated[1] / oldScale) * newScale,
  ]
  const nextSvg = addVectorToSvgPoint(newCenterSvg, rotateVector(localScaled, newRotationSvg))

  return toPlanPointFromSvgPoint(nextSvg)
}

function transformGuideScaleReference(
  guide: GuideNode,
  draft: GuideTransformDraft,
): GuideNode['scaleReference'] {
  const reference = guide.scaleReference
  if (!reference) {
    return reference
  }

  const start = transformGuideReferencePoint(reference.start, guide, draft)
  const end = transformGuideReferencePoint(reference.end, guide, draft)
  const measuredLengthUnits = Math.hypot(end[0] - start[0], end[1] - start[1])

  return {
    ...reference,
    start,
    end,
    measuredLengthUnits,
    metersPerUnit:
      measuredLengthUnits > 0
        ? reference.realLengthMeters / measuredLengthUnits
        : reference.metersPerUnit,
  }
}

function buildGuideResizeDraft(
  interaction: GuideInteractionState,
  pointerSvg: SvgPoint,
): GuideTransformDraft {
  const signs = guideCornerSigns[interaction.corner]
  const minWidth = FLOORPLAN_GUIDE_BASE_WIDTH * FLOORPLAN_GUIDE_MIN_SCALE
  const diagonal = [signs.x * interaction.aspectRatio, signs.y] as WallPlanPoint
  const oppositeCornerSvg = interaction.oppositeCornerSvg ?? interaction.centerSvg
  const relativePointer = rotateVector(
    subtractSvgPoints(pointerSvg, oppositeCornerSvg),
    -interaction.rotationSvg,
  )
  const projectedHeight =
    (relativePointer[0] * diagonal[0] + relativePointer[1] * diagonal[1]) /
    (interaction.aspectRatio ** 2 + 1)
  const width = Math.max(minWidth, projectedHeight * interaction.aspectRatio)
  const height = getGuideHeight(width, interaction.aspectRatio)
  const draggedCornerSvg = addVectorToSvgPoint(
    oppositeCornerSvg,
    rotateVector([signs.x * width, signs.y * height], interaction.rotationSvg),
  )
  const centerSvg = midpointBetweenSvgPoints(oppositeCornerSvg, draggedCornerSvg)

  return {
    guideId: interaction.guideId,
    position: toPlanPointFromSvgPoint(centerSvg),
    scale: width / FLOORPLAN_GUIDE_BASE_WIDTH,
    rotation: getGuideSceneRotationFromSvgRotation(interaction.rotationSvg),
  }
}

function buildGuideRotationDraft(
  interaction: GuideInteractionState,
  pointerSvg: SvgPoint,
  bypassSnap: boolean,
): GuideTransformDraft {
  const pointerVector = subtractSvgPoints(pointerSvg, interaction.centerSvg)

  if (pointerVector[0] ** 2 + pointerVector[1] ** 2 <= 1e-6) {
    return {
      guideId: interaction.guideId,
      position: toPlanPointFromSvgPoint(interaction.centerSvg),
      scale: interaction.scale,
      rotation: getGuideSceneRotationFromSvgRotation(interaction.rotationSvg),
    }
  }

  const rawRotationSvg =
    Math.atan2(pointerVector[1], pointerVector[0]) - interaction.cornerBaseAngle
  const snappedRotationSvg = bypassSnap
    ? rawRotationSvg
    : snapAngleToIncrement(rawRotationSvg, FLOORPLAN_GUIDE_ROTATION_SNAP_DEGREES)

  return {
    guideId: interaction.guideId,
    position: toPlanPointFromSvgPoint(interaction.centerSvg),
    scale: interaction.scale,
    rotation: getGuideSceneRotationFromSvgRotation(snappedRotationSvg),
  }
}

/** Live rotation readout for a guide rotate drag — feeds the registry
 *  layer's wedge + degree chip so guides read the same as every other
 *  rotate affordance. Sweeps from the grabbed corner's bearing at grab to
 *  its current (snapped) bearing; suppressed below ~0.5° so a fresh grab
 *  doesn't flash a zero-width sliver. */
function buildGuideRotationReadout(
  interaction: GuideInteractionState | null,
  draft: GuideTransformDraft | null,
) {
  if (
    !(
      interaction &&
      draft &&
      interaction.mode === 'rotate' &&
      draft.guideId === interaction.guideId
    )
  ) {
    return null
  }

  const delta = normalizeAngle(getGuideSvgRotation(draft.rotation) - interaction.rotationSvg)
  if (Math.abs(delta) < 0.0087) {
    return null
  }

  const width = getGuideWidth(interaction.scale)
  const height = getGuideHeight(width, interaction.aspectRatio)
  const startAngle = interaction.rotationSvg + interaction.cornerBaseAngle

  return {
    pivot: [interaction.centerSvg.x, interaction.centerSvg.y] as const,
    startAngle,
    endAngle: startAngle + delta,
    radius: Math.hypot(width, height) / 2,
    sweep: Math.abs(delta),
  }
}

function toSvgSelectionBounds(bounds: FloorplanSelectionBounds) {
  return {
    x: toSvgX(bounds.maxX),
    y: toSvgY(bounds.maxY),
    width: bounds.maxX - bounds.minX,
    height: bounds.maxY - bounds.minY,
  }
}

function getFloorplanSelectionBounds(
  start: WallPlanPoint,
  end: WallPlanPoint,
): FloorplanSelectionBounds {
  return {
    minX: Math.min(start[0], end[0]),
    maxX: Math.max(start[0], end[0]),
    minY: Math.min(start[1], end[1]),
    maxY: Math.max(start[1], end[1]),
  }
}

function isPointInsideSelectionBounds(point: Point2D, bounds: FloorplanSelectionBounds) {
  return (
    point.x >= bounds.minX &&
    point.x <= bounds.maxX &&
    point.y >= bounds.minY &&
    point.y <= bounds.maxY
  )
}

function isPointInsidePolygon(point: Point2D, polygon: Point2D[]) {
  let isInside = false

  for (
    let currentIndex = 0, previousIndex = polygon.length - 1;
    currentIndex < polygon.length;
    previousIndex = currentIndex, currentIndex += 1
  ) {
    const current = polygon[currentIndex]
    const previous = polygon[previousIndex]

    if (!(current && previous)) {
      continue
    }

    const intersects =
      current.y > point.y !== previous.y > point.y &&
      point.x <
        ((previous.x - current.x) * (point.y - current.y)) / (previous.y - current.y) + current.x

    if (intersects) {
      isInside = !isInside
    }
  }

  return isInside
}

function getLineOrientation(start: Point2D, end: Point2D, point: Point2D) {
  return (end.x - start.x) * (point.y - start.y) - (end.y - start.y) * (point.x - start.x)
}

function isPointOnSegment(point: Point2D, start: Point2D, end: Point2D) {
  const epsilon = 1e-9

  return (
    Math.abs(getLineOrientation(start, end, point)) <= epsilon &&
    point.x >= Math.min(start.x, end.x) - epsilon &&
    point.x <= Math.max(start.x, end.x) + epsilon &&
    point.y >= Math.min(start.y, end.y) - epsilon &&
    point.y <= Math.max(start.y, end.y) + epsilon
  )
}

function doSegmentsIntersect(
  firstStart: Point2D,
  firstEnd: Point2D,
  secondStart: Point2D,
  secondEnd: Point2D,
) {
  const orientation1 = getLineOrientation(firstStart, firstEnd, secondStart)
  const orientation2 = getLineOrientation(firstStart, firstEnd, secondEnd)
  const orientation3 = getLineOrientation(secondStart, secondEnd, firstStart)
  const orientation4 = getLineOrientation(secondStart, secondEnd, firstEnd)

  const hasProperIntersection =
    ((orientation1 > 0 && orientation2 < 0) || (orientation1 < 0 && orientation2 > 0)) &&
    ((orientation3 > 0 && orientation4 < 0) || (orientation3 < 0 && orientation4 > 0))

  if (hasProperIntersection) {
    return true
  }

  return (
    isPointOnSegment(secondStart, firstStart, firstEnd) ||
    isPointOnSegment(secondEnd, firstStart, firstEnd) ||
    isPointOnSegment(firstStart, secondStart, secondEnd) ||
    isPointOnSegment(firstEnd, secondStart, secondEnd)
  )
}

function doesPolygonIntersectSelectionBounds(polygon: Point2D[], bounds: FloorplanSelectionBounds) {
  if (polygon.length === 0) {
    return false
  }

  if (polygon.some((point) => isPointInsideSelectionBounds(point, bounds))) {
    return true
  }

  const boundsCorners: [Point2D, Point2D, Point2D, Point2D] = [
    { x: bounds.minX, y: bounds.minY },
    { x: bounds.maxX, y: bounds.minY },
    { x: bounds.maxX, y: bounds.maxY },
    { x: bounds.minX, y: bounds.maxY },
  ]

  if (boundsCorners.some((corner) => isPointInsidePolygon(corner, polygon))) {
    return true
  }

  const boundsEdges = [
    [boundsCorners[0], boundsCorners[1]],
    [boundsCorners[1], boundsCorners[2]],
    [boundsCorners[2], boundsCorners[3]],
    [boundsCorners[3], boundsCorners[0]],
  ] as const

  for (let index = 0; index < polygon.length; index += 1) {
    const start = polygon[index]
    const end = polygon[(index + 1) % polygon.length]

    if (!(start && end)) {
      continue
    }

    for (const [edgeStart, edgeEnd] of boundsEdges) {
      if (doSegmentsIntersect(start, end, edgeStart, edgeEnd)) {
        return true
      }
    }
  }

  return false
}

function getDistanceToWallSegment(point: Point2D, start: WallPlanPoint, end: WallPlanPoint) {
  const dx = end[0] - start[0]
  const dy = end[1] - start[1]
  const lengthSquared = dx * dx + dy * dy

  if (lengthSquared <= Number.EPSILON) {
    return Math.hypot(point.x - start[0], point.y - start[1])
  }

  const projection = clamp(
    ((point.x - start[0]) * dx + (point.y - start[1]) * dy) / lengthSquared,
    0,
    1,
  )
  const projectedX = start[0] + dx * projection
  const projectedY = start[1] + dy * projection

  return Math.hypot(point.x - projectedX, point.y - projectedY)
}

function normalizePlanVector(vector: Point2D): Point2D | null {
  const length = Math.hypot(vector.x, vector.y)
  if (length <= 1e-9) {
    return null
  }

  return {
    x: vector.x / length,
    y: vector.y / length,
  }
}

function dotPlanVectors(a: Point2D, b: Point2D) {
  return a.x * b.x + a.y * b.y
}

function crossPlanVectors(a: Point2D, b: Point2D) {
  return a.x * b.y - a.y * b.x
}

function getViewportBounds(): ViewportBounds {
  if (typeof window === 'undefined') {
    return {
      width: PANEL_DEFAULT_WIDTH + PANEL_MARGIN * 2,
      height: PANEL_DEFAULT_HEIGHT + PANEL_MARGIN * 2,
    }
  }

  return {
    width: window.innerWidth,
    height: window.innerHeight,
  }
}

function getPanelSizeLimits(bounds: ViewportBounds) {
  const maxWidth = Math.max(1, bounds.width - PANEL_MARGIN * 2)
  const maxHeight = Math.max(1, bounds.height - PANEL_MARGIN * 2)

  return {
    maxHeight,
    maxWidth,
    minHeight: Math.min(PANEL_MIN_HEIGHT, maxHeight),
    minWidth: Math.min(PANEL_MIN_WIDTH, maxWidth),
  }
}

function constrainPanelRect(rect: PanelRect, bounds: ViewportBounds): PanelRect {
  const { minWidth, maxWidth, minHeight, maxHeight } = getPanelSizeLimits(bounds)
  const width = clamp(rect.width, minWidth, maxWidth)
  const height = clamp(rect.height, minHeight, maxHeight)
  const x = clamp(rect.x, PANEL_MARGIN, Math.max(PANEL_MARGIN, bounds.width - PANEL_MARGIN - width))
  const y = clamp(
    rect.y,
    PANEL_MARGIN,
    Math.max(PANEL_MARGIN, bounds.height - PANEL_MARGIN - height),
  )

  return { x, y, width, height }
}

function getPanelPositionRatios(rect: PanelRect, bounds: ViewportBounds) {
  const availableX = Math.max(bounds.width - rect.width - PANEL_MARGIN * 2, 0)
  const availableY = Math.max(bounds.height - rect.height - PANEL_MARGIN * 2, 0)

  return {
    xRatio: availableX > 0 ? (rect.x - PANEL_MARGIN) / availableX : 0.5,
    yRatio: availableY > 0 ? (rect.y - PANEL_MARGIN) / availableY : 0.5,
  }
}

function adaptPanelRectToBounds(
  rect: PanelRect,
  previousBounds: ViewportBounds,
  nextBounds: ViewportBounds,
): PanelRect {
  const normalizedRect = constrainPanelRect(rect, previousBounds)
  const { xRatio, yRatio } = getPanelPositionRatios(normalizedRect, previousBounds)
  const { minWidth, maxWidth, minHeight, maxHeight } = getPanelSizeLimits(nextBounds)
  const width = clamp(normalizedRect.width, minWidth, maxWidth)
  const height = clamp(normalizedRect.height, minHeight, maxHeight)
  const availableX = Math.max(nextBounds.width - width - PANEL_MARGIN * 2, 0)
  const availableY = Math.max(nextBounds.height - height - PANEL_MARGIN * 2, 0)

  return constrainPanelRect(
    {
      x: PANEL_MARGIN + availableX * xRatio,
      y: PANEL_MARGIN + availableY * yRatio,
      width,
      height,
    },
    nextBounds,
  )
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function isValidPanelRect(value: unknown): value is PanelRect {
  return (
    typeof value === 'object' &&
    value !== null &&
    isFiniteNumber((value as PanelRect).x) &&
    isFiniteNumber((value as PanelRect).y) &&
    isFiniteNumber((value as PanelRect).width) &&
    isFiniteNumber((value as PanelRect).height)
  )
}

function isValidViewportBounds(value: unknown): value is ViewportBounds {
  return (
    typeof value === 'object' &&
    value !== null &&
    isFiniteNumber((value as ViewportBounds).width) &&
    isFiniteNumber((value as ViewportBounds).height)
  )
}

function readPersistedPanelLayout(currentBounds: ViewportBounds): PanelRect | null {
  if (typeof window === 'undefined') {
    return null
  }

  try {
    const rawLayout = window.localStorage.getItem(FLOORPLAN_PANEL_LAYOUT_STORAGE_KEY)
    if (!rawLayout) {
      return null
    }

    const parsedLayout = JSON.parse(rawLayout) as Partial<PersistedPanelLayout>
    if (!(isValidPanelRect(parsedLayout.rect) && isValidViewportBounds(parsedLayout.viewport))) {
      return null
    }

    return adaptPanelRectToBounds(parsedLayout.rect, parsedLayout.viewport, currentBounds)
  } catch {
    return null
  }
}

function writePersistedPanelLayout(layout: PersistedPanelLayout) {
  if (typeof window === 'undefined') {
    return
  }

  window.localStorage.setItem(FLOORPLAN_PANEL_LAYOUT_STORAGE_KEY, JSON.stringify(layout))
}

function getInitialPanelRect(bounds: ViewportBounds): PanelRect {
  return constrainPanelRect(
    {
      x: bounds.width - PANEL_DEFAULT_WIDTH - PANEL_MARGIN,
      y: bounds.height - PANEL_DEFAULT_HEIGHT - PANEL_DEFAULT_BOTTOM_OFFSET,
      width: PANEL_DEFAULT_WIDTH,
      height: PANEL_DEFAULT_HEIGHT,
    },
    bounds,
  )
}

function movePanelRect(
  initialRect: PanelRect,
  dx: number,
  dy: number,
  bounds: ViewportBounds,
): PanelRect {
  return constrainPanelRect(
    {
      ...initialRect,
      x: initialRect.x + dx,
      y: initialRect.y + dy,
    },
    bounds,
  )
}

function resizePanelRect(
  initialRect: PanelRect,
  direction: ResizeDirection,
  dx: number,
  dy: number,
  bounds: ViewportBounds,
): PanelRect {
  const right = initialRect.x + initialRect.width
  const bottom = initialRect.y + initialRect.height

  let x = initialRect.x
  let y = initialRect.y
  let width = initialRect.width
  let height = initialRect.height

  if (direction.includes('e')) width = initialRect.width + dx
  if (direction.includes('s')) height = initialRect.height + dy
  if (direction.includes('w')) width = initialRect.width - dx
  if (direction.includes('n')) height = initialRect.height - dy

  const maxWidth = Math.max(PANEL_MIN_WIDTH, bounds.width - PANEL_MARGIN * 2)
  const maxHeight = Math.max(PANEL_MIN_HEIGHT, bounds.height - PANEL_MARGIN * 2)
  width = clamp(width, PANEL_MIN_WIDTH, maxWidth)
  height = clamp(height, PANEL_MIN_HEIGHT, maxHeight)

  if (direction.includes('w')) {
    x = right - width
  }
  if (direction.includes('n')) {
    y = bottom - height
  }

  x = clamp(x, PANEL_MARGIN, Math.max(PANEL_MARGIN, bounds.width - PANEL_MARGIN - width))
  y = clamp(y, PANEL_MARGIN, Math.max(PANEL_MARGIN, bounds.height - PANEL_MARGIN - height))

  if (direction.includes('w')) {
    width = right - x
  } else {
    width = Math.min(width, bounds.width - PANEL_MARGIN - x)
  }

  if (direction.includes('n')) {
    height = bottom - y
  } else {
    height = Math.min(height, bounds.height - PANEL_MARGIN - y)
  }

  return constrainPanelRect({ x, y, width, height }, bounds)
}

function formatPolygonPoints(points: Point2D[]): string {
  return points
    .map((point) => {
      const svgPoint = toSvgPoint(point)
      return `${svgPoint.x},${svgPoint.y}`
    })
    .join(' ')
}

function toFloorplanPolygon(points: Array<[number, number]>): Point2D[] {
  return points.map(([x, y]) => ({ x, y }))
}

function rotatePlanVector(x: number, y: number, rotation: number): [number, number] {
  return rotateSharedPlanVector(x, y, rotation)
}

function getPolygonBounds(points: Point2D[]) {
  let minX = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY

  for (const point of points) {
    minX = Math.min(minX, point.x)
    maxX = Math.max(maxX, point.x)
    minY = Math.min(minY, point.y)
    maxY = Math.max(maxY, point.y)
  }

  return {
    minX,
    maxX,
    minY,
    maxY,
    width: maxX - minX,
    height: maxY - minY,
  }
}

function rotateSvgPoint(point: SvgPoint, rotationDegrees: number): SvgPoint {
  if (rotationDegrees === 0) {
    return point
  }

  const radians = (rotationDegrees * Math.PI) / 180
  const cos = Math.cos(radians)
  const sin = Math.sin(radians)

  return {
    x: point.x * cos - point.y * sin,
    y: point.x * sin + point.y * cos,
  }
}

function radiansToDegrees(angle: number) {
  return (angle * 180) / Math.PI
}

function degreesToRadians(angle: number) {
  return (angle * Math.PI) / 180
}

function nearestEquivalentDegrees(angle: number, reference: number) {
  let nextAngle = angle

  while (nextAngle - reference > 180) {
    nextAngle -= 360
  }

  while (nextAngle - reference < -180) {
    nextAngle += 360
  }

  return nextAngle
}

function floorplanRotationFromCameraAzimuth(azimuth: number, reference: number) {
  return nearestEquivalentDegrees(
    radiansToDegrees(azimuth) - FLOORPLAN_VIEW_ROTATION_DEG,
    reference,
  )
}

function cameraAzimuthFromFloorplanRotation(rotationDeg: number) {
  return degreesToRadians(rotationDeg + FLOORPLAN_VIEW_ROTATION_DEG)
}

function projectSvgPointToSurface(
  svgPoint: SvgPoint,
  viewBox: { minX: number; minY: number; width: number; height: number },
  surfaceSize: { width: number; height: number },
): SvgPoint | null {
  if (
    !(surfaceSize.width > 0 && surfaceSize.height > 0 && viewBox.width > 0 && viewBox.height > 0)
  ) {
    return null
  }

  if (
    svgPoint.x < viewBox.minX ||
    svgPoint.x > viewBox.minX + viewBox.width ||
    svgPoint.y < viewBox.minY ||
    svgPoint.y > viewBox.minY + viewBox.height
  ) {
    return null
  }

  return {
    x: ((svgPoint.x - viewBox.minX) / viewBox.width) * surfaceSize.width,
    y: ((svgPoint.y - viewBox.minY) / viewBox.height) * surfaceSize.height,
  }
}

function getFloorplanActionMenuPosition(
  points: Point2D[],
  viewBox: { minX: number; minY: number; width: number; height: number },
  surfaceSize: { width: number; height: number },
  rotationDegrees = 0,
) {
  if (points.length === 0) {
    return null
  }

  let minX = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY

  for (const point of points) {
    const svgPoint = rotateSvgPoint(toSvgPoint(point), rotationDegrees)
    minX = Math.min(minX, svgPoint.x)
    maxX = Math.max(maxX, svgPoint.x)
    minY = Math.min(minY, svgPoint.y)
    maxY = Math.max(maxY, svgPoint.y)
  }

  if (
    !(
      Number.isFinite(minX) &&
      Number.isFinite(maxX) &&
      Number.isFinite(minY) &&
      Number.isFinite(maxY)
    )
  ) {
    return null
  }

  if (
    maxX < viewBox.minX ||
    minX > viewBox.minX + viewBox.width ||
    maxY < viewBox.minY ||
    minY > viewBox.minY + viewBox.height
  ) {
    return null
  }

  const anchorX = (((minX + maxX) / 2 - viewBox.minX) / viewBox.width) * surfaceSize.width
  const anchorY = ((minY - viewBox.minY) / viewBox.height) * surfaceSize.height

  return {
    x: Math.min(
      Math.max(anchorX, FLOORPLAN_ACTION_MENU_HORIZONTAL_PADDING),
      surfaceSize.width - FLOORPLAN_ACTION_MENU_HORIZONTAL_PADDING,
    ),
    y: Math.max(anchorY, FLOORPLAN_ACTION_MENU_MIN_ANCHOR_Y),
  }
}

function getRotatedRectanglePolygon(
  center: Point2D,
  width: number,
  depth: number,
  rotation: number,
): Point2D[] {
  const halfWidth = width / 2
  const halfDepth = depth / 2
  const corners: Array<[number, number]> = [
    [-halfWidth, -halfDepth],
    [halfWidth, -halfDepth],
    [halfWidth, halfDepth],
    [-halfWidth, halfDepth],
  ]

  return corners.map(([localX, localY]) => {
    const [offsetX, offsetY] = rotatePlanVector(localX, localY, rotation)
    return {
      x: center.x + offsetX,
      y: center.y + offsetY,
    }
  })
}

function getColumnPlanFootprint(column: ColumnNode): Point2D[] {
  const center = { x: column.position[0], y: column.position[2] }

  if (
    column.supportStyle === 'a-frame' ||
    column.supportStyle === 'y-frame' ||
    column.supportStyle === 'v-frame' ||
    column.supportStyle === 'x-brace' ||
    column.supportStyle === 'k-brace' ||
    column.supportStyle === 'single-strut' ||
    column.supportStyle === 'tripod' ||
    column.supportStyle === 'trestle' ||
    column.supportStyle === 'portal-frame' ||
    column.supportStyle === 'box-frame'
  ) {
    const width = Math.max(
      column.supportStyle === 'a-frame' ||
        column.supportStyle === 'x-brace' ||
        column.supportStyle === 'k-brace' ||
        column.supportStyle === 'single-strut' ||
        column.supportStyle === 'tripod' ||
        column.supportStyle === 'trestle' ||
        column.supportStyle === 'portal-frame' ||
        column.supportStyle === 'box-frame'
        ? (column.braceBottomSpread ?? 1.2)
        : 0,
      column.braceTopSpread ??
        (column.supportStyle === 'y-frame' ||
        column.supportStyle === 'v-frame' ||
        column.supportStyle === 'x-brace' ||
        column.supportStyle === 'k-brace' ||
        column.supportStyle === 'single-strut' ||
        column.supportStyle === 'tripod' ||
        column.supportStyle === 'trestle' ||
        column.supportStyle === 'portal-frame' ||
        column.supportStyle === 'box-frame'
          ? 1
          : 0),
      (column.braceWidth ?? column.width) * 2,
    )
    const depth = Math.max(
      column.supportStyle === 'tripod' ||
        column.supportStyle === 'trestle' ||
        column.supportStyle === 'box-frame'
        ? (column.braceTopSpread ?? 1)
        : 0,
      column.braceDepth ?? column.depth,
      0.08,
    )
    return getRotatedRectanglePolygon(center, width, depth, column.rotation)
  }

  const shaftWidth =
    column.crossSection === 'round' ||
    column.crossSection === 'octagonal' ||
    column.crossSection === 'sixteen-sided'
      ? column.radius * 2
      : column.width
  const shaftDepth =
    column.crossSection === 'round' ||
    column.crossSection === 'octagonal' ||
    column.crossSection === 'sixteen-sided'
      ? column.radius * 2
      : column.depth
  const width = Math.max(
    shaftWidth,
    column.width * column.baseWidthScale,
    column.width * column.capitalWidthScale,
  )
  const depth = Math.max(
    shaftDepth,
    column.depth * column.baseDepthScale,
    column.depth * column.capitalDepthScale,
  )

  if (column.crossSection === 'square' || column.crossSection === 'rectangular') {
    return getRotatedRectanglePolygon(center, width, depth, column.rotation)
  }

  const segmentCount =
    column.crossSection === 'octagonal' ? 8 : column.crossSection === 'sixteen-sided' ? 16 : 32

  return Array.from({ length: segmentCount }, (_, index) => {
    const angle = (index / segmentCount) * Math.PI * 2
    const localX = Math.cos(angle) * (width / 2)
    const localY = Math.sin(angle) * (depth / 2)
    const [offsetX, offsetY] = rotatePlanVector(localX, localY, column.rotation)

    return {
      x: center.x + offsetX,
      y: center.y + offsetY,
    }
  })
}

function interpolatePlanPoint(start: Point2D, end: Point2D, t: number): Point2D {
  return {
    x: start.x + (end.x - start.x) * t,
    y: start.y + (end.y - start.y) * t,
  }
}

function getPlanPointDistance(start: Point2D, end: Point2D): number {
  return Math.hypot(end.x - start.x, end.y - start.y)
}

function getPointToSegmentDistanceSquared(point: Point2D, start: Point2D, end: Point2D): number {
  const dx = end.x - start.x
  const dy = end.y - start.y
  const lengthSquared = dx * dx + dy * dy
  if (lengthSquared <= Number.EPSILON) {
    return (point.x - start.x) ** 2 + (point.y - start.y) ** 2
  }

  const t = clamp(((point.x - start.x) * dx + (point.y - start.y) * dy) / lengthSquared, 0, 1)
  const projection = {
    x: start.x + dx * t,
    y: start.y + dy * t,
  }

  return (point.x - projection.x) ** 2 + (point.y - projection.y) ** 2
}

function getClosestPolygonEdgeIndex(point: Point2D, polygon: Point2D[]): number {
  let closestIndex = 0
  let closestDistanceSquared = Number.POSITIVE_INFINITY

  for (let index = 0; index < polygon.length; index += 1) {
    const start = polygon[index]
    const end = polygon[(index + 1) % polygon.length]
    if (!(start && end)) {
      continue
    }

    const distanceSquared = getPointToSegmentDistanceSquared(point, start, end)
    if (distanceSquared < closestDistanceSquared) {
      closestDistanceSquared = distanceSquared
      closestIndex = index
    }
  }

  return closestIndex
}

function getClosestPolygonVertexIndex(point: Point2D, polygon: Point2D[]): number {
  let closestIndex = 0
  let closestDistanceSquared = Number.POSITIVE_INFINITY

  for (let index = 0; index < polygon.length; index += 1) {
    const vertex = polygon[index]
    if (!vertex) {
      continue
    }

    const distanceSquared = (point.x - vertex.x) ** 2 + (point.y - vertex.y) ** 2
    if (distanceSquared < closestDistanceSquared) {
      closestDistanceSquared = distanceSquared
      closestIndex = index
    }
  }

  return closestIndex
}

function movePlanPointTowards(start: Point2D, end: Point2D, distance: number): Point2D {
  const totalDistance = getPlanPointDistance(start, end)
  if (totalDistance <= Number.EPSILON || distance <= 0) {
    return start
  }

  return interpolatePlanPoint(start, end, Math.min(1, distance / totalDistance))
}

function isPointInsidePolygonWithHoles(
  point: Point2D,
  polygon: Point2D[],
  holes: Point2D[][] = [],
) {
  return (
    isPointInsidePolygon(point, polygon) && !holes.some((hole) => isPointInsidePolygon(point, hole))
  )
}

function isPointNearPlanPoint(a: WallPlanPoint, b: WallPlanPoint, threshold = 0.25) {
  return Math.abs(a[0] - b[0]) < threshold && Math.abs(a[1] - b[1]) < threshold
}

function snapPolygonDraftPoint({
  point,
  start,
  angleSnap,
}: {
  point: WallPlanPoint
  start?: WallPlanPoint
  angleSnap: boolean
}): WallPlanPoint {
  // `snapToHalf`'s default step is 0 in any non-`grid` mode, so the grid branch
  // passes the raw point through for `lines` / `off` (where wall-snap /
  // alignment, run by the caller, takes over) — no explicit bypass needed.
  if (!(start && angleSnap)) {
    return [snapToHalf(point[0]), snapToHalf(point[1])]
  }

  // 15° angle snap from the raw point, with the distance snapped along the
  // ray to the grid step — grid-snapping the point itself would pull the
  // vertex off non-axis rays (and matches the 3D slab / ceiling tools).
  return [
    ...snapPointAlongAngleRay(start, point, DEFAULT_ANGLE_STEP, useEditor.getState().gridSnapStep),
  ]
}

function pointMatchesWallPlanPoint(
  point: Point2D | undefined,
  planPoint: WallPlanPoint,
  epsilon = 1e-6,
): boolean {
  if (!point) {
    return false
  }

  return Math.abs(point.x - planPoint[0]) <= epsilon && Math.abs(point.y - planPoint[1]) <= epsilon
}

function getFloorplanFenceLength(fence: FenceNode) {
  return isCurvedWall(fence)
    ? getWallCurveLength(fence)
    : Math.hypot(fence.end[0] - fence.start[0], fence.end[1] - fence.start[1])
}

function getFloorplanFenceMarkerTs(fence: FenceNode) {
  const fenceLength = getFloorplanFenceLength(fence)
  if (fenceLength <= 0.24) {
    return [0.5]
  }

  const spacing = clamp(
    fence.style === 'privacy' ? fence.postSpacing * 0.72 : fence.postSpacing,
    0.34,
    1.5,
  )
  const inset = clamp(
    Math.max(fence.postSize * 1.25, fence.edgeInset * 10),
    0.18,
    Math.min(0.48, fenceLength * 0.22),
  )
  const usableLength = Math.max(fenceLength - inset * 2, 0)

  if (usableLength <= 0.001) {
    return [0.5]
  }

  const markerCount = Math.max(1, Math.min(24, Math.floor(usableLength / spacing) + 1))
  if (markerCount === 1) {
    return [0.5]
  }

  return Array.from({ length: markerCount }, (_, index) =>
    clamp((inset + (usableLength * index) / (markerCount - 1)) / fenceLength, 0.08, 0.92),
  )
}

function getWallHoverSidePaths(polygon: Point2D[], wall: WallNode): [string, string] | null {
  if (polygon.length < 4) {
    return null
  }

  if (isCurvedWall(wall) && polygon.length >= 6 && polygon.length % 2 === 0) {
    const sidePointCount = polygon.length / 2
    const rightSidePath = buildSvgPolylinePath(polygon.slice(0, sidePointCount))
    const leftSidePath = buildSvgPolylinePath(polygon.slice(sidePointCount).reverse())

    if (!(rightSidePath && leftSidePath)) {
      return null
    }

    return [rightSidePath, leftSidePath]
  }

  const startRight = polygon[0]
  const endRight = polygon[1]
  const hasEndCenterPoint = pointMatchesWallPlanPoint(polygon[2], wall.end)
  const endLeft = polygon[hasEndCenterPoint ? 3 : 2]
  const lastPoint = polygon[polygon.length - 1]
  const hasStartCenterPoint = pointMatchesWallPlanPoint(lastPoint, wall.start)
  const startLeft = polygon[hasStartCenterPoint ? polygon.length - 2 : polygon.length - 1]

  if (!(startRight && endRight && endLeft && startLeft)) {
    return null
  }

  const svgStartRight = toSvgPoint(startRight)
  const svgEndRight = toSvgPoint(endRight)
  const svgStartLeft = toSvgPoint(startLeft)
  const svgEndLeft = toSvgPoint(endLeft)

  const rightSidePath = `M ${svgStartRight.x} ${svgStartRight.y} L ${svgEndRight.x} ${svgEndRight.y}`
  const leftSidePath = `M ${svgStartLeft.x} ${svgStartLeft.y} L ${svgEndLeft.x} ${svgEndLeft.y}`

  return [rightSidePath, leftSidePath]
}

function buildDraftWall(
  levelId: string,
  start: WallPlanPoint,
  end: WallPlanPoint,
  thickness?: number,
): WallNode {
  return {
    object: 'node',
    id: 'wall_draft' as WallNode['id'],
    type: 'wall',
    name: 'Draft wall',
    parentId: levelId,
    visible: true,
    metadata: {},
    children: [],
    start,
    end,
    thickness,
    frontSide: 'unknown',
    backSide: 'unknown',
  }
}

function pointsEqual(a: WallPlanPoint, b: WallPlanPoint): boolean {
  return a[0] === b[0] && a[1] === b[1]
}

function isWithinWallJoinSnapRadius(point: WallPlanPoint, firstVertex: WallPlanPoint): boolean {
  const dx = point[0] - firstVertex[0]
  const dz = point[1] - firstVertex[1]

  return dx * dx + dz * dz <= WALL_JOIN_SNAP_RADIUS * WALL_JOIN_SNAP_RADIUS
}

function haveSameIds(currentIds: string[], nextIds: string[]): boolean {
  return (
    currentIds.length === nextIds.length &&
    currentIds.every((currentId, index) => currentId === nextIds[index])
  )
}

function polygonsEqual(a: WallPlanPoint[], b: Array<[number, number]>): boolean {
  return (
    a.length === b.length &&
    a.every((point, index) => {
      const otherPoint = b[index]
      if (!otherPoint) {
        return false
      }

      return Math.abs(point[0] - otherPoint[0]) < 1e-6 && Math.abs(point[1] - otherPoint[1]) < 1e-6
    })
  )
}

function buildWallEndpointDraft(
  wallId: WallNode['id'],
  endpoint: WallEndpoint,
  fixedPoint: WallPlanPoint,
  movingPoint: WallPlanPoint,
  linkedWalls: LinkedWallSnapshot[] = [],
): WallEndpointDraft {
  return {
    wallId,
    endpoint,
    start: endpoint === 'start' ? movingPoint : fixedPoint,
    end: endpoint === 'end' ? movingPoint : fixedPoint,
    linkedWalls,
  }
}

function buildWallWithUpdatedEndpoints(
  wall: WallNode,
  start: WallPlanPoint,
  end: WallPlanPoint,
): WallNode {
  return {
    ...wall,
    start,
    end,
  }
}

function getLinkedWallSnapshots(
  walls: WallNode[],
  wallId: WallNode['id'],
  originalStart: WallPlanPoint,
  originalEnd: WallPlanPoint,
): LinkedWallSnapshot[] {
  return walls
    .filter((wall) => {
      if (wall.id === wallId) {
        return false
      }

      return (
        pointsEqual(wall.start, originalStart) ||
        pointsEqual(wall.start, originalEnd) ||
        pointsEqual(wall.end, originalStart) ||
        pointsEqual(wall.end, originalEnd)
      )
    })
    .map((wall) => ({
      id: wall.id,
      start: [...wall.start] as WallPlanPoint,
      end: [...wall.end] as WallPlanPoint,
    }))
}

function getLinkedWallUpdates(
  linkedWalls: LinkedWallSnapshot[],
  originalStart: WallPlanPoint,
  originalEnd: WallPlanPoint,
  nextStart: WallPlanPoint,
  nextEnd: WallPlanPoint,
): LinkedWallSnapshot[] {
  return linkedWalls.map((wall) => ({
    id: wall.id,
    start: pointsEqual(wall.start, originalStart)
      ? nextStart
      : pointsEqual(wall.start, originalEnd)
        ? nextEnd
        : wall.start,
    end: pointsEqual(wall.end, originalStart)
      ? nextStart
      : pointsEqual(wall.end, originalEnd)
        ? nextEnd
        : wall.end,
  }))
}

function getWallEndpointDraftUpdates(draft: WallEndpointDraft): LinkedWallSnapshot[] {
  return [{ id: draft.wallId, start: draft.start, end: draft.end }, ...draft.linkedWalls]
}

function getFloorplanWallThickness(wall: WallNode): number {
  const baseThickness = wall.thickness ?? 0.1
  const scaledThickness = baseThickness * FLOORPLAN_WALL_THICKNESS_SCALE

  return Math.min(
    baseThickness + FLOORPLAN_MAX_EXTRA_THICKNESS,
    Math.max(baseThickness, scaledThickness, FLOORPLAN_MIN_VISIBLE_WALL_THICKNESS),
  )
}

function getFloorplanWall(wall: WallNode): WallNode {
  return {
    ...wall,
    // Slightly exaggerate thin walls so the 2D blueprint reads clearly without drifting far from BIM.
    thickness: getFloorplanWallThickness(wall),
  }
}

function formatMeasurement(
  value: number,
  unit: 'metric' | 'imperial',
  metersPerUnit: number | null = null,
  metricNotation: 'meters' | 'millimeters' = 'meters',
) {
  const measuredValue = metersPerUnit && metersPerUnit > 0 ? value * metersPerUnit : value
  return formatLinearMeasurement(measuredValue, unit, metricNotation)
}

export function formatFloorplanNumber(value: number, locale: string, fractionDigits = 2) {
  return formatLocalizedNumber(value, { locale, max: fractionDigits })
}

function convertReferenceLengthToMeters(value: number, unit: ReferenceScaleUnit) {
  switch (unit) {
    case 'centimeters':
      return value / 100
    case 'feet':
      return linearUnitToMeters(value, 'imperial')
    case 'inches':
      return value * 0.0254
    default:
      return value
  }
}

const REFERENCE_SCALE_LINGO_UNIT: Record<ReferenceScaleUnit, 'm' | 'cm' | 'ft' | 'in'> = {
  meters: 'm',
  centimeters: 'cm',
  feet: 'ft',
  inches: 'in',
}

/** Lingo-parse the free-text real-length input in the dropdown's unit — a
 * bare number means the dropdown unit, while `180cm`, `1m80` or `5'11"`
 * override it. Returns `null` when the text isn't a readable length. */
export function parseReferenceScaleLength(
  raw: string,
  unit: ReferenceScaleUnit,
  locale: string,
): number | null {
  const unitId = REFERENCE_SCALE_LINGO_UNIT[unit]
  return parseMeasurement(
    raw,
    { kind: 'length', unitId },
    {
      bareUnit: unitId,
      locale,
      system: unit === 'feet' || unit === 'inches' ? 'us' : 'metric',
    },
  )
}

export function getReferenceScaleInputError(
  raw: string,
  unit: ReferenceScaleUnit,
  locale: string,
): string | null {
  if (raw.trim() === '') return 'Enter the real length of the line.'
  const displayLength = parseReferenceScaleLength(raw, unit, locale)
  if (displayLength === null || Number.isNaN(displayLength)) {
    return `Enter a length like 3.5, 180cm or 5'11".`
  }
  if (!(displayLength > 0)) return 'Length must be greater than 0.'
  if (!isValidReferenceScaleDisplayLength(displayLength)) {
    return `Length must be at most ${formatFloorplanNumber(MAX_REFERENCE_SCALE_DISPLAY_LENGTH, locale)} ${REFERENCE_SCALE_LINGO_UNIT[unit]}.`
  }
  return null
}

function referenceScaleLengthHint(
  raw: string,
  unit: ReferenceScaleUnit,
  locale: string,
): string | null {
  const unitId = REFERENCE_SCALE_LINGO_UNIT[unit]
  return measurementHint(
    raw,
    { kind: 'length', unitId },
    {
      bareUnit: unitId,
      locale,
      system: unit === 'feet' || unit === 'inches' ? 'us' : 'metric',
      displayUnit: unitId,
      precision: 2,
    },
  )
}

function getPolygonAreaAndCentroid(polygon: Point2D[]) {
  let cx = 0
  let cy = 0
  let area = 0

  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const p1 = polygon[j]!
    const p2 = polygon[i]!
    const f = p1.x * p2.y - p2.x * p1.y
    cx += (p1.x + p2.x) * f
    cy += (p1.y + p2.y) * f
    area += f
  }

  area /= 2

  if (Math.abs(area) < 1e-9) {
    return { area: 0, centroid: polygon[0] ?? { x: 0, y: 0 } }
  }

  cx /= 6 * area
  cy /= 6 * area

  return { area: Math.abs(area), centroid: { x: cx, y: cy } }
}

function getSlabArea(polygon: Point2D[], holes: Point2D[][]) {
  const outer = getPolygonAreaAndCentroid(polygon)
  let totalArea = outer.area
  for (const hole of holes) {
    totalArea -= getPolygonAreaAndCentroid(hole).area
  }
  return { area: Math.max(0, totalArea), centroid: outer.centroid }
}

function formatArea(
  areaSqM: number,
  unit: 'metric' | 'imperial',
  metersPerUnit: number | null = null,
) {
  const scaledAreaSqM =
    metersPerUnit && metersPerUnit > 0 ? areaSqM * metersPerUnit * metersPerUnit : areaSqM

  if (unit === 'imperial') {
    const areaSqFt = scaledAreaSqM * 10.763_910_4
    return (
      <>
        {Math.round(areaSqFt).toLocaleString()}
        <tspan dx="0.12em">ft</tspan>
        <tspan baselineShift="super" fontSize="0.75em">
          2
        </tspan>
      </>
    )
  }
  return (
    <>
      {Number.parseFloat(scaledAreaSqM.toFixed(1))}
      <tspan dx="0.12em">m</tspan>
      <tspan baselineShift="super" fontSize="0.75em">
        2
      </tspan>
    </>
  )
}

function getOpeningFootprint(wall: WallNode, node: WindowNode | DoorNode): Point2D[] {
  const [x1, z1] = wall.start
  const [x2, z2] = wall.end

  const dx = x2 - x1
  const dz = z2 - z1
  const length = Math.sqrt(dx * dx + dz * dz)

  if (length < 1e-9) {
    return []
  }

  const dirX = dx / length
  const dirZ = dz / length

  const perpX = -dirZ
  const perpZ = dirX

  const distance = node.position[0]
  const width = node.width
  const depth = wall.thickness ?? 0.1

  const cx = x1 + dirX * distance
  const cz = z1 + dirZ * distance

  const halfWidth = width / 2
  const halfDepth = depth / 2

  return [
    {
      x: cx - dirX * halfWidth + perpX * halfDepth,
      y: cz - dirZ * halfWidth + perpZ * halfDepth,
    },
    {
      x: cx + dirX * halfWidth + perpX * halfDepth,
      y: cz + dirZ * halfWidth + perpZ * halfDepth,
    },
    {
      x: cx + dirX * halfWidth - perpX * halfDepth,
      y: cz + dirZ * halfWidth - perpZ * halfDepth,
    },
    {
      x: cx - dirX * halfWidth - perpX * halfDepth,
      y: cz - dirZ * halfWidth - perpZ * halfDepth,
    },
  ]
}

function getOpeningCenterLine(polygon: Point2D[]) {
  if (polygon.length < 4) {
    return null
  }

  const [p1, p2, p3, p4] = polygon

  return {
    start: {
      x: (p1!.x + p4!.x) / 2,
      y: (p1!.y + p4!.y) / 2,
    },
    end: {
      x: (p2!.x + p3!.x) / 2,
      y: (p2!.y + p3!.y) / 2,
    },
  }
}

function isOpeningPlanFlipped(rotation: [number, number, number]) {
  const normalized =
    ((((rotation[1] % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2)) + 1e-6) % (Math.PI * 2)

  return normalized > Math.PI / 2 && normalized < (Math.PI * 3) / 2
}

function getFlippedHingesSide(hingesSide: DoorNode['hingesSide']) {
  return hingesSide === 'left' ? 'right' : 'left'
}

function getFlippedSwingDirection(swingDirection: DoorNode['swingDirection']) {
  return swingDirection === 'inward' ? 'outward' : 'inward'
}

function normalizeGridCoordinate(value: number): number {
  return Number(value.toFixed(GRID_COORDINATE_PRECISION))
}

function isGridAligned(value: number, step: number): boolean {
  if (!(Number.isFinite(step) && step > 0)) {
    return false
  }

  const normalizedValue = normalizeGridCoordinate(value / step)
  return Math.abs(normalizedValue - Math.round(normalizedValue)) < 1e-4
}

// Keep visible grid spacing above a minimum pixel size so zooming stays evenly distributed.
function getVisibleGridSteps(
  viewportWidth: number,
  surfaceWidth: number,
): {
  minorStep: number
  majorStep: number
} {
  const pixelsPerUnit = surfaceWidth / Math.max(viewportWidth, Number.EPSILON)
  let minorStep = WALL_GRID_STEP

  while (minorStep * pixelsPerUnit < MIN_GRID_SCREEN_SPACING) {
    minorStep *= 2
  }

  return {
    minorStep,
    majorStep: Math.max(MAJOR_GRID_STEP, minorStep * 2),
  }
}

function buildGridPath(
  minX: number,
  maxX: number,
  minY: number,
  maxY: number,
  step: number,
  options?: {
    excludeStep?: number
  },
): string {
  if (!(Number.isFinite(step) && step > 0)) {
    return ''
  }

  const commands: string[] = []
  const startXIndex = Math.floor(minX / step)
  const endXIndex = Math.ceil(maxX / step)
  const startYIndex = Math.floor(minY / step)
  const endYIndex = Math.ceil(maxY / step)
  const gridMinX = normalizeGridCoordinate(minX)
  const gridMaxX = normalizeGridCoordinate(maxX)
  const gridMinY = normalizeGridCoordinate(minY)
  const gridMaxY = normalizeGridCoordinate(maxY)

  for (let index = startXIndex; index <= endXIndex; index += 1) {
    const x = index * step
    if (options?.excludeStep && isGridAligned(x, options.excludeStep)) {
      continue
    }

    const gridX = normalizeGridCoordinate(x)
    commands.push(`M ${gridX} ${gridMinY} L ${gridX} ${gridMaxY}`)
  }

  for (let index = startYIndex; index <= endYIndex; index += 1) {
    const y = index * step
    if (options?.excludeStep && isGridAligned(y, options.excludeStep)) {
      continue
    }

    const gridY = normalizeGridCoordinate(y)
    commands.push(`M ${gridMinX} ${gridY} L ${gridMaxX} ${gridY}`)
  }

  return commands.join(' ')
}

function getRotatedViewBoxBounds(
  viewBox: { minX: number; minY: number; width: number; height: number },
  rotationDegrees: number,
) {
  const radians = (-rotationDegrees * Math.PI) / 180
  const cos = Math.cos(radians)
  const sin = Math.sin(radians)
  const corners = [
    { x: viewBox.minX, y: viewBox.minY },
    { x: viewBox.minX + viewBox.width, y: viewBox.minY },
    { x: viewBox.minX + viewBox.width, y: viewBox.minY + viewBox.height },
    { x: viewBox.minX, y: viewBox.minY + viewBox.height },
  ]

  let minX = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY

  for (const corner of corners) {
    const x = corner.x * cos - corner.y * sin
    const y = corner.x * sin + corner.y * cos
    minX = Math.min(minX, x)
    maxX = Math.max(maxX, x)
    minY = Math.min(minY, y)
    maxY = Math.max(maxY, y)
  }

  return { minX, maxX, minY, maxY }
}

function findClosestWallPoint(
  point: WallPlanPoint,
  walls: WallNode[],
  options?: {
    maxDistance?: number
    canUseWall?: (wall: WallNode) => boolean
  },
): {
  wall: WallNode
  point: WallPlanPoint
  t: number
  normal: [number, number, number]
} | null {
  const maxDistance = options?.maxDistance ?? 0.5
  const canUseWall = options?.canUseWall

  let best: {
    wall: WallNode
    point: WallPlanPoint
    t: number
    normal: [number, number, number]
  } | null = null
  let bestDistSq = maxDistance * maxDistance

  for (const wall of walls) {
    if (canUseWall && !canUseWall(wall)) {
      continue
    }

    const [x1, z1] = wall.start
    const [x2, z2] = wall.end
    const dx = x2 - x1
    const dz = z2 - z1
    const lengthSq = dx * dx + dz * dz
    if (lengthSq < 1e-9) continue

    let t = ((point[0] - x1) * dx + (point[1] - z1) * dz) / lengthSq
    t = Math.max(0, Math.min(1, t))

    const px = x1 + t * dx
    const pz = z1 + t * dz

    const distSq = (point[0] - px) ** 2 + (point[1] - pz) ** 2
    if (distSq < bestDistSq) {
      bestDistSq = distSq
      // The face the cursor is on, as a 3D hover's normal reports it: a door
      // swings and a window faces toward the cursor's side, in 2D as in 3D.
      const side = wallSideOfPlanPoint(wall, [point[0], point[1]])
      best = { wall, point: [px, pz], t, normal: [0, 0, side === 'front' ? 1 : -1] }
    }
  }

  return best
}

type GuideImageDimensions = {
  width: number
  height: number
}

function useResolvedAssetUrl(url: string) {
  const [resolvedUrl, setResolvedUrl] = useState<string | null>(null)

  useEffect(() => {
    if (!url) {
      setResolvedUrl(null)
      return
    }

    let cancelled = false
    setResolvedUrl(null)

    loadAssetUrl(url).then((nextUrl) => {
      if (!cancelled) {
        setResolvedUrl(nextUrl)
      }
    })

    return () => {
      cancelled = true
    }
  }, [url])

  return resolvedUrl
}

function useGuideImageDimensions(url: string | null) {
  const [dimensions, setDimensions] = useState<GuideImageDimensions | null>(null)

  useEffect(() => {
    if (!url) {
      setDimensions(null)
      return
    }

    let cancelled = false
    const image = new globalThis.Image()

    image.onload = () => {
      if (cancelled) {
        return
      }

      const width = image.naturalWidth || image.width
      const height = image.naturalHeight || image.height

      if (!(width > 0 && height > 0)) {
        setDimensions(null)
        return
      }

      setDimensions({ width, height })
    }

    image.onerror = () => {
      if (!cancelled) {
        setDimensions(null)
      }
    }

    image.src = url

    return () => {
      cancelled = true
    }
  }, [url])

  return dimensions
}

function FloorplanGuideImage({
  guide,
  isInteractive,
  isLocked,
  isSelected,
  activeInteractionMode,
  onGuideSelect,
  onGuideTranslateStart,
}: {
  guide: GuideNode
  isInteractive: boolean
  // Locked guides stay CLICKABLE (select → panel → unlock / edit scale) but
  // never start a translate drag. Removing the hit rect entirely made a
  // scale-calibrated (auto-locked) reference unselectable until reload.
  isLocked: boolean
  isSelected: boolean
  activeInteractionMode: GuideInteractionMode | null
  onGuideSelect: (guideId: GuideNode['id']) => void
  onGuideTranslateStart: (guide: GuideNode, event: ReactPointerEvent<SVGRectElement>) => void
}) {
  const resolvedUrl = useResolvedAssetUrl(guide.url)
  const dimensions = useGuideImageDimensions(resolvedUrl)

  if (!(guide.opacity > 0 && guide.scale > 0 && resolvedUrl && dimensions)) {
    return null
  }

  const aspectRatio = dimensions.width / dimensions.height
  const planWidth = getGuideWidth(guide.scale)
  const planHeight = getGuideHeight(planWidth, aspectRatio)
  const centerX = toSvgX(guide.position[0])
  const centerY = toSvgY(guide.position[2])
  const rotationDeg = (getGuideSvgRotation(guide.rotation[1]) * 180) / Math.PI

  return (
    <g
      opacity={clamp(guide.opacity / 100, 0, 1)}
      transform={`translate(${centerX} ${centerY}) rotate(${rotationDeg})`}
    >
      {isInteractive ? (
        <rect
          fill="transparent"
          height={planHeight}
          onClick={(event) => {
            event.stopPropagation()
            onGuideSelect(guide.id)
          }}
          onPointerDown={(event) => {
            if (event.button === 0) {
              // Only a selected, unlocked guide consumes the pointer-down (it
              // starts a translate drag). Every other guide lets it bubble to
              // the <svg> root so box select arms exactly as on empty canvas.
              // A non-drag release still fires onClick (a committed box-select
              // drag swallows the trailing click), so click-to-select → panel
              // keeps working for locked and unselected guides alike.
              if (isLocked || !isSelected) {
                return
              }
              event.stopPropagation()
              onGuideTranslateStart(guide, event)
            }
          }}
          pointerEvents="all"
          style={{
            cursor: isLocked
              ? isSelected
                ? 'default'
                : 'pointer'
              : isSelected && activeInteractionMode === 'translate'
                ? 'grabbing'
                : isSelected
                  ? 'grab'
                  : 'pointer',
          }}
          width={planWidth}
          x={-planWidth / 2}
          y={-planHeight / 2}
        />
      ) : null}
      <image
        height={planHeight}
        href={resolvedUrl}
        pointerEvents="none"
        preserveAspectRatio="none"
        width={planWidth}
        x={-planWidth / 2}
        y={-planHeight / 2}
      />
    </g>
  )
}

function worldToBuildingLocalPlanPoint(
  worldPosition: [number, number, number],
  buildingOrigin: [number, number, number],
  buildingRotationY: number,
): Point2D {
  const dx = worldPosition[0] - buildingOrigin[0]
  const dz = worldPosition[2] - buildingOrigin[2]
  const cos = Math.cos(buildingRotationY)
  const sin = Math.sin(buildingRotationY)

  return {
    x: dx * cos + dz * sin,
    y: -dx * sin + dz * cos,
  }
}

function getRoofSegmentCenter(
  roof: RoofNode,
  segment: RoofSegmentNode,
  worldPositionOverride?: Point2D,
): Point2D {
  if (worldPositionOverride) {
    return worldPositionOverride
  }

  const cos = Math.cos(roof.rotation)
  const sin = Math.sin(roof.rotation)
  const localX = segment.position[0]
  const localZ = segment.position[2]

  return {
    x: roof.position[0] + localX * cos - localZ * sin,
    y: roof.position[2] + localX * sin + localZ * cos,
  }
}

function getRoofSegmentPolygon(
  roof: RoofNode,
  segment: RoofSegmentNode,
  options?: {
    localRotation?: number
    worldPositionOverride?: Point2D
  },
): Point2D[] {
  const center = getRoofSegmentCenter(roof, segment, options?.worldPositionOverride)
  const rotation = roof.rotation + (options?.localRotation ?? segment.rotation)
  const cos = Math.cos(rotation)
  const sin = Math.sin(rotation)
  const halfWidth = segment.width / 2
  const halfDepth = segment.depth / 2

  const corners: Array<[number, number]> = [
    [-halfWidth, -halfDepth],
    [halfWidth, -halfDepth],
    [halfWidth, halfDepth],
    [-halfWidth, halfDepth],
  ]

  return corners.map(([x, y]) => ({
    x: center.x + x * cos - y * sin,
    y: center.y + x * sin + y * cos,
  }))
}

function getRoofSegmentRidgeLine(
  roof: RoofNode,
  segment: RoofSegmentNode,
  options?: {
    localRotation?: number
    worldPositionOverride?: Point2D
  },
): FloorplanLineSegment | null {
  if (segment.roofType === 'flat') {
    return null
  }

  const center = getRoofSegmentCenter(roof, segment, options?.worldPositionOverride)
  const rotation = roof.rotation + (options?.localRotation ?? segment.rotation)
  const ridgeAxis =
    segment.roofType === 'gable' || segment.roofType === 'gambrel'
      ? 'x'
      : segment.roofType === 'dutch'
        ? segment.width >= segment.depth
          ? 'x'
          : 'z'
        : 'z'
  const axisAngle = ridgeAxis === 'x' ? rotation : rotation + Math.PI / 2
  const halfSpan = ridgeAxis === 'x' ? segment.width / 2 : segment.depth / 2

  return {
    start: {
      x: center.x - halfSpan * Math.cos(axisAngle),
      y: center.y - halfSpan * Math.sin(axisAngle),
    },
    end: {
      x: center.x + halfSpan * Math.cos(axisAngle),
      y: center.y + halfSpan * Math.sin(axisAngle),
    },
  }
}

const FloorplanGridLayer = memo(function FloorplanGridLayer({
  majorGridPath,
  minorGridPath,
  palette,
  showGrid,
}: {
  majorGridPath: string
  minorGridPath: string
  palette: FloorplanPalette
  showGrid: boolean
}) {
  if (!showGrid) {
    return null
  }

  return (
    <>
      <path
        d={minorGridPath}
        fill="none"
        opacity={palette.minorGridOpacity}
        shapeRendering="crispEdges"
        stroke={palette.minorGrid}
        strokeWidth={FLOORPLAN_MINOR_GRID_STROKE_WIDTH}
        vectorEffect="non-scaling-stroke"
      />

      <path
        d={majorGridPath}
        fill="none"
        opacity={palette.majorGridOpacity}
        shapeRendering="crispEdges"
        stroke={palette.majorGrid}
        strokeWidth={FLOORPLAN_MAJOR_GRID_STROKE_WIDTH}
        vectorEffect="non-scaling-stroke"
      />
    </>
  )
})

const FloorplanGuideLayer = memo(function FloorplanGuideLayer({
  guideUi,
  guides,
  isInteractive,
  selectedGuideId,
  activeGuideInteractionGuideId,
  activeGuideInteractionMode,
  onGuideSelect,
  onGuideTranslateStart,
}: {
  guideUi: Record<string, GuideUiState>
  guides: GuideNode[]
  isInteractive: boolean
  selectedGuideId: GuideNode['id'] | null
  activeGuideInteractionGuideId: GuideNode['id'] | null
  activeGuideInteractionMode: GuideInteractionMode | null
  onGuideSelect: (guideId: GuideNode['id']) => void
  onGuideTranslateStart: (guide: GuideNode, event: ReactPointerEvent<SVGRectElement>) => void
}) {
  if (!guides.length) {
    return null
  }

  const orderedGuides =
    selectedGuideId && guides.some((guide) => guide.id === selectedGuideId)
      ? [
          ...guides.filter((guide) => guide.id !== selectedGuideId),
          guides.find((guide) => guide.id === selectedGuideId)!,
        ]
      : guides

  return (
    <>
      {orderedGuides.map((guide) => (
        <FloorplanGuideImage
          activeInteractionMode={
            activeGuideInteractionGuideId === guide.id ? activeGuideInteractionMode : null
          }
          guide={guide}
          isInteractive={isInteractive}
          isLocked={guideUi[guide.id]?.locked === true}
          isSelected={selectedGuideId === guide.id}
          key={guide.id}
          onGuideSelect={onGuideSelect}
          onGuideTranslateStart={onGuideTranslateStart}
        />
      ))}
    </>
  )
})

function FloorplanReferenceScaleLine({
  end,
  isDraft = false,
  label,
  palette,
  start,
  unitsPerPixel,
}: {
  end: WallPlanPoint
  isDraft?: boolean
  label: string
  palette: FloorplanPalette
  start: WallPlanPoint
  unitsPerPixel: number
}) {
  const x1 = toSvgX(start[0])
  const y1 = toSvgY(start[1])
  const x2 = toSvgX(end[0])
  const y2 = toSvgY(end[1])
  const labelX = (x1 + x2) / 2
  const labelY = (y1 + y2) / 2
  const markerRadius = Math.max(unitsPerPixel * 5, 0.04)
  const labelPaddingX = Math.max(unitsPerPixel * 8, 0.08)
  const labelWidth = Math.max(
    label.length * unitsPerPixel * 7.2 + labelPaddingX * 2,
    unitsPerPixel * 54,
  )

  return (
    <g className={isDraft ? 'reference-scale-draft' : 'reference-scale'} pointerEvents="none">
      <line
        stroke={palette.cursor}
        strokeDasharray="8 6"
        strokeLinecap="round"
        strokeOpacity={isDraft ? 0.95 : 0.9}
        strokeWidth={2.25}
        vectorEffect="non-scaling-stroke"
        x1={x1}
        x2={x2}
        y1={y1}
        y2={y2}
      />
      <circle
        cx={x1}
        cy={y1}
        fill={palette.surface}
        r={markerRadius}
        stroke={palette.cursor}
        strokeWidth={1.75}
        vectorEffect="non-scaling-stroke"
      />
      <circle
        cx={x2}
        cy={y2}
        fill={palette.surface}
        r={markerRadius}
        stroke={palette.cursor}
        strokeWidth={1.75}
        vectorEffect="non-scaling-stroke"
      />
      <g transform={`translate(${labelX} ${labelY - unitsPerPixel * 14})`}>
        <rect
          fill={palette.surface}
          height={unitsPerPixel * 20}
          opacity={0.94}
          rx={unitsPerPixel * 4}
          stroke={palette.cursor}
          strokeOpacity={0.55}
          strokeWidth={1}
          vectorEffect="non-scaling-stroke"
          width={labelWidth}
          x={-labelWidth / 2}
          y={-unitsPerPixel * 10}
        />
        <text
          dominantBaseline="middle"
          fill={palette.measurementStroke}
          fontSize={Math.max(unitsPerPixel * 11, 0.08)}
          fontWeight={700}
          pointerEvents="none"
          textAnchor="middle"
        >
          {label}
        </text>
      </g>
    </g>
  )
}

function FloorplanReferenceScaleLayer({
  draft,
  guideUi,
  guides,
  palette,
  unit,
  unitsPerPixel,
}: {
  draft: ReferenceScaleDraft | null
  guideUi: Record<string, GuideUiState>
  guides: GuideNode[]
  palette: FloorplanPalette
  unit: 'metric' | 'imperial'
  unitsPerPixel: number
}) {
  const locale = useLocale()
  const visibleReferences = guides
    .filter((guide) => guideUi[guide.id]?.scaleReferenceVisible !== false)
    .map((guide) => guide.scaleReference)
    .filter((reference): reference is NonNullable<GuideNode['scaleReference']> =>
      Boolean(reference),
    )

  return (
    <>
      {visibleReferences.map((reference, index) => {
        const label = formatReferenceScaleLabel(reference, locale)
        return (
          <FloorplanReferenceScaleLine
            end={reference.end}
            key={`${index}-${reference.start.join(',')}-${reference.end.join(',')}`}
            label={label}
            palette={palette}
            start={reference.start}
            unitsPerPixel={unitsPerPixel}
          />
        )
      })}
      {draft?.start && (
        <FloorplanReferenceScaleDraftLine
          palette={palette}
          start={draft.start}
          unit={unit}
          unitsPerPixel={unitsPerPixel}
        />
      )}
    </>
  )
}

// The live reference-scale rubber-band — split out of the layer so it can
// subscribe to the shared cursor store for its moving END. A per-move cursor
// update re-renders ONLY this line, never FloorplanPanel; the START anchor +
// render config arrive as props (set per click, never per move).
function FloorplanReferenceScaleDraftLine({
  palette,
  start,
  unit,
  unitsPerPixel,
}: {
  palette: FloorplanPalette
  start: WallPlanPoint
  unit: 'metric' | 'imperial'
  unitsPerPixel: number
}) {
  const cursor = useFloorplanDraftPreview((s) => s.cursorPoint)
  const metricNotation = useViewer((state) => state.metricNotation)
  if (!cursor) {
    return null
  }

  return (
    <FloorplanReferenceScaleLine
      end={cursor}
      isDraft
      label={`Ref ${formatMeasurement(
        Math.hypot(cursor[0] - start[0], cursor[1] - start[1]),
        unit,
        null,
        metricNotation,
      )}`}
      palette={palette}
      start={start}
      unitsPerPixel={unitsPerPixel}
    />
  )
}

function FloorplanGuideSelectionOverlay({
  guide,
  isDarkMode,
  rotationModifierPressed,
  sceneRotationDeg,
  showHandles,
  onCornerHoverChange,
  onCornerPointerDown,
}: {
  guide: GuideNode | null
  isDarkMode: boolean
  rotationModifierPressed: boolean
  sceneRotationDeg: number
  showHandles: boolean
  onCornerHoverChange: (corner: GuideCorner | null) => void
  onCornerPointerDown: (
    guide: GuideNode,
    dimensions: GuideImageDimensions,
    corner: GuideCorner,
    event: ReactPointerEvent<SVGCircleElement>,
  ) => void
}) {
  const resolvedUrl = useResolvedAssetUrl(guide?.url ?? '')
  const dimensions = useGuideImageDimensions(resolvedUrl)

  if (!(guide && guide.opacity > 0 && guide.scale > 0 && resolvedUrl && dimensions)) {
    return null
  }

  const aspectRatio = dimensions.width / dimensions.height
  const planWidth = getGuideWidth(guide.scale)
  const planHeight = getGuideHeight(planWidth, aspectRatio)
  const centerX = toSvgX(guide.position[0])
  const centerY = toSvgY(guide.position[2])
  const rotationDeg = (getGuideSvgRotation(guide.rotation[1]) * 180) / Math.PI
  const selectionStroke = isDarkMode ? '#ffffff' : '#09090b'
  const handleFill = isDarkMode ? '#ffffff' : '#09090b'
  const handleStroke = isDarkMode ? '#0a0e1b' : '#ffffff'

  return (
    <g transform={`translate(${centerX} ${centerY}) rotate(${rotationDeg})`}>
      <rect
        fill="none"
        height={planHeight}
        pointerEvents="none"
        stroke={selectionStroke}
        strokeDasharray="none"
        strokeLinejoin="round"
        strokeWidth={FLOORPLAN_GUIDE_SELECTION_STROKE_WIDTH}
        vectorEffect="non-scaling-stroke"
        width={planWidth}
        x={-planWidth / 2}
        y={-planHeight / 2}
      />

      {showHandles
        ? GUIDE_CORNERS.map((corner) => {
            const [x, y] = getGuideCornerLocalOffset(planWidth, planHeight, corner)

            return (
              <g key={corner}>
                <rect
                  fill={handleFill}
                  height={FLOORPLAN_GUIDE_HANDLE_SIZE}
                  pointerEvents="none"
                  rx={FLOORPLAN_GUIDE_HANDLE_SIZE * 0.22}
                  ry={FLOORPLAN_GUIDE_HANDLE_SIZE * 0.22}
                  stroke={handleStroke}
                  strokeWidth="0.04"
                  vectorEffect="non-scaling-stroke"
                  width={FLOORPLAN_GUIDE_HANDLE_SIZE}
                  x={x - FLOORPLAN_GUIDE_HANDLE_SIZE / 2}
                  y={y - FLOORPLAN_GUIDE_HANDLE_SIZE / 2}
                />
                <circle
                  cx={x}
                  cy={y}
                  fill="transparent"
                  onClick={(event) => {
                    event.preventDefault()
                    event.stopPropagation()
                  }}
                  onPointerDown={(event) => onCornerPointerDown(guide, dimensions, corner, event)}
                  onPointerEnter={() => onCornerHoverChange(corner)}
                  onPointerLeave={() => onCornerHoverChange(null)}
                  pointerEvents="all"
                  r={FLOORPLAN_GUIDE_HANDLE_HIT_RADIUS}
                  stroke="transparent"
                  strokeWidth={FLOORPLAN_GUIDE_HANDLE_HIT_RADIUS * 2}
                  style={{
                    cursor: rotationModifierPressed
                      ? getGuideRotateCursor(isDarkMode)
                      : getGuideResizeCursor(
                          getGuideResizeCursorAngle(
                            corner,
                            planWidth / planHeight,
                            // The overlay renders inside the scene <g>, so the
                            // on-screen corner direction carries the view
                            // rotation on top of the guide's own rotation.
                            getGuideSvgRotation(guide.rotation[1]) +
                              (sceneRotationDeg * Math.PI) / 180,
                          ),
                          isDarkMode,
                        ),
                  }}
                  vectorEffect="non-scaling-stroke"
                />
              </g>
            )
          })
        : null}
    </g>
  )
}

function FloorplanGuideHandleHint({
  anchor,
  isDarkMode,
  isMacPlatform,
  rotationModifierPressed,
  showScaleHint,
}: {
  anchor: GuideHandleHintAnchor | null
  isDarkMode: boolean
  isMacPlatform: boolean
  rotationModifierPressed: boolean
  showScaleHint: boolean
}) {
  if (!anchor) {
    return null
  }

  const primaryToneClass = isDarkMode
    ? 'text-white drop-shadow-[0_1px_1.5px_rgba(0,0,0,0.5)]'
    : 'text-[#09090b] drop-shadow-[0_1px_1.5px_rgba(255,255,255,0.8)]'

  return (
    <div
      aria-hidden="true"
      className={cn('pointer-events-none absolute z-20 select-none', primaryToneClass)}
      style={{
        left: anchor.x,
        top: anchor.y,
        transform: `translate(calc(-50% + ${anchor.directionX * 12}px), calc(-50% + ${anchor.directionY * 12}px))`,
      }}
    >
      <div className="flex flex-col gap-0.5">
        <div
          className={cn(
            'flex items-center gap-1.5 transition-opacity duration-150',
            rotationModifierPressed ? 'opacity-40' : 'opacity-100',
          )}
        >
          <span className="font-medium text-[11px] lowercase leading-none">resize</span>
          <Icon
            aria-hidden="true"
            className="h-3.5 w-3.5 shrink-0"
            color="currentColor"
            icon="ph:mouse-left-click-fill"
          />
        </div>

        <div
          className={cn(
            'flex items-center gap-1.5 transition-opacity duration-150',
            rotationModifierPressed ? 'opacity-100' : 'opacity-40',
          )}
        >
          <span className="font-medium text-[11px] lowercase leading-none">rotate</span>
          {isMacPlatform ? (
            <Command aria-hidden="true" className="h-3.5 w-3.5 shrink-0" strokeWidth={2.2} />
          ) : (
            <span className="font-mono text-[10px] uppercase leading-none">ctrl</span>
          )}
          <Icon
            aria-hidden="true"
            className="h-3.5 w-3.5 shrink-0"
            color="currentColor"
            icon="ph:mouse-left-click-fill"
          />
        </div>

        {showScaleHint && (
          <div className="flex items-center gap-1.5 opacity-40">
            <span className="font-medium text-[11px] lowercase leading-none">set scale</span>
            <Ruler aria-hidden="true" className="h-3.5 w-3.5 shrink-0" strokeWidth={2.2} />
            <span className="font-medium text-[11px] lowercase leading-none">panel</span>
          </div>
        )}
      </div>
    </div>
  )
}

const FloorplanReferenceFloorLayer = memo(function FloorplanReferenceFloorLayer({
  data,
  opacity,
}: {
  data: ReferenceFloorData | null
  opacity: number
}) {
  if (!data) {
    return null
  }

  const clampedOpacity = clamp(opacity, 0.1, 0.8)

  return (
    <g opacity={clampedOpacity} pointerEvents="none">
      {data.slabPolygons.map(({ path, slab }) => (
        <path
          d={path}
          fill="rgba(100, 116, 139, 0.14)"
          fillRule="evenodd"
          key={slab.id}
          stroke="rgba(100, 116, 139, 0.45)"
          strokeWidth={1.2}
          vectorEffect="non-scaling-stroke"
        />
      ))}

      {data.ceilingPolygons.map(({ ceiling, path }) => (
        <path
          d={path}
          fill="rgba(245, 158, 11, 0.06)"
          fillRule="evenodd"
          key={ceiling.id}
          stroke="rgba(245, 158, 11, 0.28)"
          strokeDasharray="6 4"
          strokeWidth={1}
          vectorEffect="non-scaling-stroke"
        />
      ))}

      {data.wallPolygons.map(({ polygon, points, wall }) =>
        polygon.length >= 3 ? (
          <polygon
            fill="rgba(100, 116, 139, 0.18)"
            key={wall.id}
            points={points}
            stroke="rgba(71, 85, 105, 0.7)"
            strokeWidth={1.25}
            vectorEffect="non-scaling-stroke"
          />
        ) : null,
      )}

      {data.fenceEntries.map(({ fence, path }) => (
        <path
          d={path}
          fill="none"
          key={fence.id}
          stroke="rgba(71, 85, 105, 0.65)"
          strokeDasharray="5 4"
          strokeLinecap="round"
          strokeWidth={1.5}
          vectorEffect="non-scaling-stroke"
        />
      ))}

      {data.columnEntries.map(({ column, points }) => (
        <polygon
          fill="rgba(124, 58, 237, 0.12)"
          key={column.id}
          points={points}
          stroke="rgba(88, 28, 135, 0.55)"
          strokeWidth={1.1}
          vectorEffect="non-scaling-stroke"
        />
      ))}

      {data.openingPolygons.map(({ opening, points }) => (
        <polygon
          fill="rgba(255, 255, 255, 0.72)"
          key={opening.id}
          points={points}
          stroke="rgba(51, 65, 85, 0.72)"
          strokeWidth={1.1}
          vectorEffect="non-scaling-stroke"
        />
      ))}

      {data.itemEntries.map(({ item, points }) => (
        <polygon
          fill="rgba(71, 85, 105, 0.12)"
          key={item.id}
          points={points}
          stroke="rgba(71, 85, 105, 0.5)"
          strokeWidth={1}
          vectorEffect="non-scaling-stroke"
        />
      ))}

      {data.registryEntries.map(({ node, geometry }) => (
        <FloorplanGeometryRenderer geometry={geometry} key={node.id} />
      ))}
    </g>
  )
})

const FloorplanSiteLayer = memo(function FloorplanSiteLayer({
  dimmed,
  isHighlighted,
  palette,
  sitePolygon,
}: {
  dimmed: boolean
  isHighlighted: boolean
  palette: FloorplanPalette
  sitePolygon: SitePolygonEntry | null
}) {
  if (!sitePolygon) {
    return null
  }

  const stroke = isHighlighted ? palette.cursor : palette.measurementStroke
  const dashLength = isHighlighted ? 8 : 7
  const gapLength = isHighlighted ? 5 : 6
  const strokeWidth = isHighlighted ? 2.2 : 1.5
  const contrastStrokeWidth = isHighlighted ? 4.2 : 3.4
  const dashPattern = `${dashLength} ${gapLength}`

  return (
    // The dashed property line reads like the dashed group selection box —
    // step it back while a multi (or in-flight marquee) selection exists.
    <g data-site-boundary opacity={dimmed ? 0.2 : undefined}>
      <polygon
        fill="none"
        pointerEvents="none"
        points={sitePolygon.points}
        stroke={palette.surface}
        strokeDasharray={dashPattern}
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeOpacity={isHighlighted ? 0.72 : 0.82}
        strokeWidth={contrastStrokeWidth}
        vectorEffect="non-scaling-stroke"
      />
      <polygon
        fill="none"
        pointerEvents="none"
        points={sitePolygon.points}
        stroke={stroke}
        strokeDasharray={dashPattern}
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeOpacity={isHighlighted ? 0.98 : 0.78}
        strokeWidth={strokeWidth}
        vectorEffect="non-scaling-stroke"
      />
    </g>
  )
})

const FloorplanSiteEdgeLabelLayer = memo(function FloorplanSiteEdgeLabelLayer({
  labelBackground,
  labelText,
  palette,
  sceneRotationDeg,
  shouldShow,
  sitePolygon,
  unit,
  unitsPerPixel,
}: {
  labelBackground: string
  labelText: string
  palette: FloorplanPalette
  sceneRotationDeg: number
  shouldShow: boolean
  sitePolygon: SitePolygonEntry | null
  unit: 'metric' | 'imperial'
  unitsPerPixel: number
}) {
  const metricNotation = useViewer((state) => state.metricNotation)
  if (!(shouldShow && sitePolygon && sitePolygon.polygon.length >= 2)) {
    return null
  }

  const upx = unitsPerPixel
  const fontSize = Math.max(upx * 10, 0.08)
  const padX = upx * 6
  const padY = upx * 3
  const minWidth = upx * 38
  const labelOffset = upx * 18
  const centroid = sitePolygon.polygon.reduce(
    (acc, point) => ({
      x: acc.x + point.x / sitePolygon.polygon.length,
      y: acc.y + point.y / sitePolygon.polygon.length,
    }),
    { x: 0, y: 0 },
  )
  const edges = sitePolygon.polygon.flatMap((start, edgeIndex, polygon) => {
    const end = polygon[(edgeIndex + 1) % polygon.length]
    if (!end) {
      return []
    }

    const dx = end.x - start.x
    const dy = end.y - start.y
    const length = Math.hypot(dx, dy)
    if (length < 1e-6) {
      return []
    }

    const midX = (start.x + end.x) / 2
    const midY = (start.y + end.y) / 2
    let normalX = -dy / length
    let normalY = dx / length
    if (normalX * (midX - centroid.x) + normalY * (midY - centroid.y) < 0) {
      normalX = -normalX
      normalY = -normalY
    }

    let labelAngleDeg = (Math.atan2(dy, dx) * 180) / Math.PI
    let screenDeg = labelAngleDeg + sceneRotationDeg
    screenDeg = ((((screenDeg + 180) % 360) + 360) % 360) - 180
    if (screenDeg > 90) {
      labelAngleDeg -= 180
    } else if (screenDeg <= -90) {
      labelAngleDeg += 180
    }

    const label = formatMeasurement(length, unit, null, metricNotation)
    const width = Math.max(label.length * upx * 6.4 + padX * 2, minWidth)
    const height = fontSize + padY * 2

    return [
      {
        edgeIndex,
        height,
        label,
        labelAngleDeg,
        labelX: midX + normalX * labelOffset,
        labelY: midY + normalY * labelOffset,
        width,
      },
    ]
  })

  return (
    <g pointerEvents="none">
      {edges.map(({ edgeIndex, height, label, labelAngleDeg, labelX, labelY, width }) => (
        <g
          key={`site-edge-label-${edgeIndex}`}
          transform={`translate(${labelX} ${labelY}) rotate(${labelAngleDeg})`}
        >
          <rect
            fill={labelBackground}
            height={height}
            opacity={0.94}
            rx={upx * 3}
            ry={upx * 3}
            stroke={palette.cursor}
            strokeOpacity={0.58}
            strokeWidth={1}
            vectorEffect="non-scaling-stroke"
            width={width}
            x={-width / 2}
            y={-height / 2}
          />
          <text
            dominantBaseline="middle"
            fill={labelText}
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
      ))}
    </g>
  )
})

const FloorplanPolygonHandleLayer = memo(function FloorplanPolygonHandleLayer({
  edgeHandles = [],
  hoveredHandleId,
  midpointStyle = 'default',
  midpointHandles,
  onEdgePointerDown,
  onHandleHoverChange,
  onMidpointPointerDown,
  onVertexDoubleClick,
  onVertexPointerDown,
  palette,
  unitsPerPixel,
  vertexHandles,
}: {
  edgeHandles?: Array<{
    nodeId: string
    edgeIndex: number
    start: WallPlanPoint
    end: WallPlanPoint
    isActive?: boolean
  }>
  vertexHandles: Array<{
    nodeId: string
    vertexIndex: number
    point: WallPlanPoint
    isActive: boolean
  }>
  midpointStyle?: 'default' | 'add'
  midpointHandles: Array<{
    nodeId: string
    edgeIndex: number
    point: WallPlanPoint
  }>
  hoveredHandleId: string | null
  onHandleHoverChange: (handleId: string | null) => void
  onVertexPointerDown: (
    nodeId: string,
    vertexIndex: number,
    event: ReactPointerEvent<SVGCircleElement>,
  ) => void
  onVertexDoubleClick: (
    nodeId: string,
    vertexIndex: number,
    event: ReactPointerEvent<SVGCircleElement> | ReactMouseEvent<SVGCircleElement>,
  ) => void
  onMidpointPointerDown: (
    nodeId: string,
    edgeIndex: number,
    event: ReactPointerEvent<SVGCircleElement>,
  ) => void
  onEdgePointerDown?: (
    nodeId: string,
    edgeIndex: number,
    event: ReactPointerEvent<SVGLineElement>,
  ) => void
  palette: FloorplanPalette
  unitsPerPixel: number
}) {
  const vertexPointerDoubleClickRef = useRef<string | null>(null)

  return (
    <>
      {edgeHandles.map(({ nodeId, edgeIndex, start, end, isActive }) => {
        const handleId = `${nodeId}:edge:${edgeIndex}`
        const isHovered = hoveredHandleId === handleId
        const startSvg = toSvgPlanPoint(start)
        const endSvg = toSvgPlanPoint(end)
        const visibleStroke = isActive || isHovered ? palette.cursor : palette.measurementStroke

        return (
          <g
            key={handleId}
            onClick={(event) => {
              event.stopPropagation()
            }}
            onPointerEnter={() => onHandleHoverChange(handleId)}
            onPointerLeave={() => onHandleHoverChange(null)}
          >
            <line
              pointerEvents="none"
              stroke={visibleStroke}
              strokeLinecap="round"
              strokeOpacity={0.18}
              strokeWidth={FLOORPLAN_POLYGON_EDGE_HOVER_GLOW_STROKE_WIDTH_PX}
              style={{
                opacity: isHovered || isActive ? 1 : 0,
                transition: FLOORPLAN_HOVER_TRANSITION,
              }}
              vectorEffect="non-scaling-stroke"
              x1={startSvg.x}
              x2={endSvg.x}
              y1={startSvg.y}
              y2={endSvg.y}
            />
            <line
              pointerEvents="none"
              stroke={visibleStroke}
              strokeLinecap="round"
              strokeOpacity={isActive ? 0.95 : 0.82}
              strokeWidth={FLOORPLAN_POLYGON_EDGE_VISIBLE_STROKE_WIDTH_PX}
              style={{
                opacity: isHovered || isActive ? 1 : 0,
                transition: FLOORPLAN_HOVER_TRANSITION,
              }}
              vectorEffect="non-scaling-stroke"
              x1={startSvg.x}
              x2={endSvg.x}
              y1={startSvg.y}
              y2={endSvg.y}
            />
            <line
              onPointerDown={
                onEdgePointerDown
                  ? (event) => onEdgePointerDown(nodeId, edgeIndex, event)
                  : undefined
              }
              pointerEvents="stroke"
              stroke="transparent"
              strokeLinecap="round"
              strokeWidth={FLOORPLAN_POLYGON_EDGE_HIT_STROKE_WIDTH_PX}
              style={{ cursor: EDITOR_CURSOR }}
              vectorEffect="non-scaling-stroke"
              x1={startSvg.x}
              x2={endSvg.x}
              y1={startSvg.y}
              y2={endSvg.y}
            />
          </g>
        )
      })}

      {vertexHandles.map(({ nodeId, vertexIndex, point, isActive }) => {
        const handleId = `${nodeId}:vertex:${vertexIndex}`
        const isHovered = hoveredHandleId === handleId
        const hoveredEdgePrefix = `${nodeId}:edge:`
        const hoveredMidpointPrefix = `${nodeId}:midpoint:`
        const hoveredEdgeIndex = hoveredHandleId?.startsWith(hoveredEdgePrefix)
          ? Number(hoveredHandleId.slice(hoveredEdgePrefix.length))
          : hoveredHandleId?.startsWith(hoveredMidpointPrefix)
            ? Number(hoveredHandleId.slice(hoveredMidpointPrefix.length))
            : null
        const isNearHoveredEdge =
          Number.isInteger(hoveredEdgeIndex) &&
          hoveredEdgeIndex !== null &&
          (vertexIndex === hoveredEdgeIndex ||
            vertexIndex === (hoveredEdgeIndex + 1) % vertexHandles.length)
        const stroke =
          isActive || isHovered || isNearHoveredEdge ? palette.cursor : palette.measurementStroke
        const handleOpacity = isActive || isHovered || isNearHoveredEdge ? 1 : 0
        const outerRadius =
          (isActive
            ? FLOORPLAN_POLYGON_VERTEX_ACTIVE_RADIUS_PX
            : FLOORPLAN_POLYGON_VERTEX_RADIUS_PX) * unitsPerPixel
        const dotRadius =
          (isActive
            ? FLOORPLAN_POLYGON_VERTEX_ACTIVE_DOT_RADIUS_PX
            : FLOORPLAN_POLYGON_VERTEX_DOT_RADIUS_PX) * unitsPerPixel
        const svgPoint = toSvgPlanPoint(point)

        return (
          <g
            key={handleId}
            onClick={(event) => {
              event.stopPropagation()
            }}
            onPointerEnter={() => onHandleHoverChange(handleId)}
            onPointerLeave={() => onHandleHoverChange(null)}
          >
            <circle
              cx={svgPoint.x}
              cy={svgPoint.y}
              fill="none"
              pointerEvents="none"
              r={outerRadius}
              stroke={stroke}
              strokeOpacity={0.18}
              strokeWidth={FLOORPLAN_ENDPOINT_HOVER_GLOW_STROKE_WIDTH}
              style={{
                opacity: handleOpacity,
                transition: FLOORPLAN_HOVER_TRANSITION,
              }}
              vectorEffect="non-scaling-stroke"
            />
            <circle
              cx={svgPoint.x}
              cy={svgPoint.y}
              fill={isActive ? palette.endpointHandleActiveFill : palette.endpointHandleFill}
              fillOpacity={0.96 * handleOpacity}
              pointerEvents="none"
              r={outerRadius}
              stroke={stroke}
              strokeOpacity={handleOpacity}
              strokeWidth="0.045"
              style={{ transition: FLOORPLAN_HOVER_TRANSITION }}
              vectorEffect="non-scaling-stroke"
            />
            <circle
              cx={svgPoint.x}
              cy={svgPoint.y}
              fill={stroke}
              fillOpacity={handleOpacity}
              pointerEvents="none"
              r={dotRadius}
              style={{ transition: FLOORPLAN_HOVER_TRANSITION }}
              vectorEffect="non-scaling-stroke"
            />
            <circle
              cx={svgPoint.x}
              cy={svgPoint.y}
              fill="transparent"
              onDoubleClick={(event) => {
                event.preventDefault()
                event.stopPropagation()
                if (vertexPointerDoubleClickRef.current === handleId) {
                  vertexPointerDoubleClickRef.current = null
                  return
                }

                onVertexDoubleClick(nodeId, vertexIndex, event)
              }}
              onPointerDown={(event) => {
                if (event.button === 0 && event.detail >= 2) {
                  vertexPointerDoubleClickRef.current = handleId
                  window.setTimeout(() => {
                    if (vertexPointerDoubleClickRef.current === handleId) {
                      vertexPointerDoubleClickRef.current = null
                    }
                  }, 400)
                  onVertexDoubleClick(nodeId, vertexIndex, event)
                  return
                }

                onVertexPointerDown(nodeId, vertexIndex, event)
              }}
              pointerEvents="all"
              r={outerRadius}
              stroke="transparent"
              strokeWidth={FLOORPLAN_ENDPOINT_HIT_STROKE_WIDTH}
              style={{ cursor: EDITOR_CURSOR }}
              vectorEffect="non-scaling-stroke"
            />
          </g>
        )
      })}

      {midpointHandles.map(({ nodeId, edgeIndex, point }) => {
        const handleId = `${nodeId}:midpoint:${edgeIndex}`
        const isHovered = hoveredHandleId === handleId
        const isEdgeHovered = hoveredHandleId === `${nodeId}:edge:${edgeIndex}`
        const isVisible = isHovered || isEdgeHovered
        const isAddHandle = midpointStyle === 'add'
        const stroke = isAddHandle
          ? '#111827'
          : isVisible
            ? palette.cursor
            : palette.measurementStroke
        const radius =
          (isAddHandle
            ? isHovered
              ? FLOORPLAN_POLYGON_VERTEX_ACTIVE_RADIUS_PX
              : FLOORPLAN_POLYGON_VERTEX_RADIUS_PX
            : isHovered
              ? FLOORPLAN_POLYGON_MIDPOINT_HOVER_RADIUS_PX
              : FLOORPLAN_POLYGON_MIDPOINT_RADIUS_PX) * unitsPerPixel
        const dotRadius = isAddHandle ? 0 : FLOORPLAN_POLYGON_MIDPOINT_DOT_RADIUS_PX * unitsPerPixel
        const plusHalfLength = 3 * unitsPerPixel
        const svgPoint = toSvgPlanPoint(point)

        return (
          <g
            key={handleId}
            onClick={(event) => {
              event.stopPropagation()
            }}
            onPointerEnter={() => onHandleHoverChange(handleId)}
            onPointerLeave={() => onHandleHoverChange(null)}
          >
            <circle
              cx={svgPoint.x}
              cy={svgPoint.y}
              fill="none"
              pointerEvents="none"
              r={radius + 2 * unitsPerPixel}
              stroke={stroke}
              strokeOpacity={0.16}
              strokeWidth={FLOORPLAN_ENDPOINT_HOVER_RING_STROKE_WIDTH}
              style={{
                opacity: isVisible ? 1 : 0,
                transition: FLOORPLAN_HOVER_TRANSITION,
              }}
              vectorEffect="non-scaling-stroke"
            />
            <circle
              cx={svgPoint.x}
              cy={svgPoint.y}
              fill={isAddHandle ? '#ffffff' : palette.surface}
              fillOpacity={isVisible ? (isAddHandle ? 1 : 0.94) : 0}
              pointerEvents="none"
              r={radius}
              stroke={stroke}
              strokeOpacity={isVisible ? 0.9 : 0}
              strokeWidth={isAddHandle ? '1.4' : '0.035'}
              style={{ transition: FLOORPLAN_HOVER_TRANSITION }}
              vectorEffect="non-scaling-stroke"
            />
            {isAddHandle ? (
              <>
                <line
                  pointerEvents="none"
                  stroke="#111827"
                  strokeOpacity={isVisible ? 1 : 0}
                  strokeLinecap="round"
                  strokeWidth="1.6"
                  style={{ transition: FLOORPLAN_HOVER_TRANSITION }}
                  vectorEffect="non-scaling-stroke"
                  x1={svgPoint.x - plusHalfLength}
                  x2={svgPoint.x + plusHalfLength}
                  y1={svgPoint.y}
                  y2={svgPoint.y}
                />
                <line
                  pointerEvents="none"
                  stroke="#111827"
                  strokeOpacity={isVisible ? 1 : 0}
                  strokeLinecap="round"
                  strokeWidth="1.6"
                  style={{ transition: FLOORPLAN_HOVER_TRANSITION }}
                  vectorEffect="non-scaling-stroke"
                  x1={svgPoint.x}
                  x2={svgPoint.x}
                  y1={svgPoint.y - plusHalfLength}
                  y2={svgPoint.y + plusHalfLength}
                />
              </>
            ) : (
              <circle
                cx={svgPoint.x}
                cy={svgPoint.y}
                fill={stroke}
                fillOpacity={isVisible ? 0.82 : 0}
                pointerEvents="none"
                r={dotRadius}
                style={{ transition: FLOORPLAN_HOVER_TRANSITION }}
                vectorEffect="non-scaling-stroke"
              />
            )}
            <circle
              cx={svgPoint.x}
              cy={svgPoint.y}
              fill="transparent"
              onPointerDown={(event) => onMidpointPointerDown(nodeId, edgeIndex, event)}
              pointerEvents="all"
              r={radius}
              stroke="transparent"
              strokeWidth={FLOORPLAN_ENDPOINT_HIT_STROKE_WIDTH}
              style={{ cursor: EDITOR_CURSOR }}
              vectorEffect="non-scaling-stroke"
            />
          </g>
        )
      })}
    </>
  )
})

function FloorplanStairBuildPreviewLayer({
  palette,
}: {
  palette: FloorplanRenderContextValue['palette']
}) {
  const mode = useEditor((s) => s.mode)
  const tool = useEditor((s) => s.tool)
  const point = useStairBuildPreview((s) => s.point)
  const rotation = useStairBuildPreview((s) => s.rotation)
  const rise = useStairBuildPreview((s) => s.rise)
  const length = useStairBuildPreview((s) => s.length)
  const stepCount = useStairBuildPreview((s) => s.stepCount)
  const isActive = mode === 'build' && tool === 'stair'

  const previewGeometry = useMemo(() => {
    if (!(isActive && point && rise && rise > 0)) {
      return null
    }
    const previewSegment = {
      ...createSizedStairFlight(rise),
      ...(length !== null ? { length } : {}),
      ...(stepCount !== null ? { stepCount } : {}),
      id: 'sseg_floorplan_preview' as const,
      parentId: 'stair_floorplan_preview' as const,
    }
    const previewStair = StairNodeSchema.parse({
      id: 'stair_floorplan_preview',
      name: 'Staircase preview',
      position: [point[0], 0, point[1]],
      rotation,
      children: [previewSegment.id],
      metadata: { isTransient: true, isFloorplanPreview: true },
    })
    const nodes = { [previewStair.id]: previewStair, [previewSegment.id]: previewSegment }
    return (
      nodeRegistry.get(previewStair.type)?.floorplan?.(
        previewStair,
        buildFloorplanContext(previewStair, nodes, {
          selected: false,
          highlighted: false,
          hovered: false,
          moving: true,
          unit: 'metric',
          palette,
        }),
      ) ?? null
    )
  }, [isActive, point, rotation, rise, length, stepCount, palette])

  if (!previewGeometry) return null
  return <FloorplanGeometryRenderer geometry={previewGeometry} pointerEventsOverride="none" />
}

// Leaf overlay for the cursor-following draft preview: the cursor crosshair plus
// the live polygon-draft edge (slab / zone / ceiling). Subscribes to
// `useFloorplanDraftPreview.cursorPoint` directly so a per-`grid:move` cursor
// update re-renders ONLY this tiny layer — never the (~120-220ms) FloorplanPanel.
// Everything else it needs is per-click panel state (the committed draft points)
// passed as props, so it re-renders on click via the parent and on move via the
// store. SVG mirrors the cursor-driven branches of `FloorplanDraftLayer`.
function FloorplanDraftCursorLayer({
  activePolygonDraftPoints,
  isPolygonDraftBuildActive,
  cursorColor,
  draftFill,
  draftStroke,
  polygonDraftStroke,
  unitsPerPixel,
}: {
  activePolygonDraftPoints: WallPlanPoint[]
  isPolygonDraftBuildActive: boolean
  cursorColor: string
  draftFill: string
  draftStroke: string
  polygonDraftStroke: string | undefined
  unitsPerPixel: number
}) {
  const cursorPoint = useFloorplanDraftPreview((s) => s.cursorPoint)
  const activeStroke = polygonDraftStroke ?? draftStroke
  const strokeWidth = polygonDraftStroke ? FLOORPLAN_DRAFT_OUTLINE_WIDTH : '0.08'

  const polygon = useMemo(() => {
    if (!(isPolygonDraftBuildActive && cursorPoint && activePolygonDraftPoints.length >= 2)) {
      return null
    }
    return formatPolygonPoints([...activePolygonDraftPoints.map(toPoint2D), toPoint2D(cursorPoint)])
  }, [activePolygonDraftPoints, cursorPoint, isPolygonDraftBuildActive])

  const polyline = useMemo(() => {
    if (!(isPolygonDraftBuildActive && cursorPoint && activePolygonDraftPoints.length > 0)) {
      return null
    }
    return formatPolygonPoints([...activePolygonDraftPoints.map(toPoint2D), toPoint2D(cursorPoint)])
  }, [activePolygonDraftPoints, cursorPoint, isPolygonDraftBuildActive])

  const closingSegment = useMemo(() => {
    const firstPoint = activePolygonDraftPoints[0]
    if (
      !(isPolygonDraftBuildActive && cursorPoint && activePolygonDraftPoints.length >= 2) ||
      !firstPoint
    ) {
      return null
    }
    return {
      x1: toSvgX(cursorPoint[0]),
      y1: toSvgY(cursorPoint[1]),
      x2: toSvgX(firstPoint[0]),
      y2: toSvgY(firstPoint[1]),
    }
  }, [activePolygonDraftPoints, cursorPoint, isPolygonDraftBuildActive])

  return (
    <>
      {polygon && <polygon fill={draftFill} fillOpacity={0.2} points={polygon} stroke="none" />}

      {polyline && (
        <polyline
          fill="none"
          points={polyline}
          stroke={activeStroke}
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth={strokeWidth}
          vectorEffect="non-scaling-stroke"
        />
      )}

      {closingSegment && (
        <line
          stroke={activeStroke}
          strokeDasharray="0.16 0.1"
          strokeLinecap="round"
          strokeOpacity={0.75}
          strokeWidth={strokeWidth}
          vectorEffect="non-scaling-stroke"
          x1={closingSegment.x1}
          x2={closingSegment.x2}
          y1={closingSegment.y1}
          y2={closingSegment.y2}
        />
      )}

      {cursorPoint && (
        <g pointerEvents="none">
          <circle
            cx={toSvgX(cursorPoint[0])}
            cy={toSvgY(cursorPoint[1])}
            fill={cursorColor}
            fillOpacity={0.25}
            r={FLOORPLAN_CURSOR_MARKER_GLOW_RADIUS_PX * unitsPerPixel}
          />
          <circle
            cx={toSvgX(cursorPoint[0])}
            cy={toSvgY(cursorPoint[1])}
            fill={cursorColor}
            fillOpacity={0.9}
            r={FLOORPLAN_CURSOR_MARKER_CORE_RADIUS_PX * unitsPerPixel}
          />
        </g>
      )}
    </>
  )
}

// Leaf overlay for the marquee (box-select) rectangle. Subscribes to the
// marquee store's moving corner so a per-move drag re-renders ONLY this layer,
// never the (~120-220ms) FloorplanPanel. The bounds math is pure (the
// module-scope `getFloorplanSelectionBounds` / `toSvgSelectionBounds`); the
// cursor colour is the one bit of panel config, passed as a prop.
function FloorplanMarqueeOverlay({ cursorColor }: { cursorColor: string }) {
  const drag = useFloorplanMarquee((s) => s.drag)
  const bounds = useMemo(() => {
    if (!drag) {
      return null
    }
    const dragDistance = Math.hypot(
      drag.currentPlanPoint[0] - drag.startPlanPoint[0],
      drag.currentPlanPoint[1] - drag.startPlanPoint[1],
    )
    if (dragDistance <= 0) {
      return null
    }
    return toSvgSelectionBounds(
      getFloorplanSelectionBounds(drag.startPlanPoint, drag.currentPlanPoint),
    )
  }, [drag])

  return (
    <FloorplanMarqueeLayer
      bounds={bounds}
      cursorColor={cursorColor}
      glowWidth={FLOORPLAN_MARQUEE_GLOW_WIDTH}
      outlineWidth={FLOORPLAN_MARQUEE_OUTLINE_WIDTH}
    />
  )
}

// Thin subscriber wrapper for the coordinate-badge overlay: reads the hot
// screen-space cursor position from the draft store so a per-`pointermove`
// update re-renders only the badge, not FloorplanPanel. The remaining props
// (tool / mode / colour) are per-interaction panel state passed through — they
// change rarely, never per move.
function FloorplanCursorIndicator(
  props: Omit<ComponentProps<typeof Editor2dFloorplanCursorIndicatorOverlay>, 'cursorPosition'>,
) {
  const cursorPosition = useFloorplanDraftPreview((s) => s.cursorPosition)
  return <Editor2dFloorplanCursorIndicatorOverlay {...props} cursorPosition={cursorPosition} />
}

// Leaf overlay for the live wall / fence / roof draft segment (the directional
// draws). It subscribes to the per-move END points in the draft store so a
// `grid:move` re-renders ONLY this layer, not FloorplanPanel; the per-click
// START points + render config arrive as props. Owns the draft polygon (wall +
// roof rect), the fence segment line, and the wall length/angle measurement —
// the cursor-following pieces the shared `FloorplanDraftLayer` no longer carries.
function FloorplanLinearDraftLayer({
  levelId,
  wallDraftStart,
  fenceDraftStart,
  roofDraftStart,
  isWallBuildActive,
  isFenceBuildActive,
  isRoofBuildActive,
  walls,
  unit,
  draftFill,
  draftStroke,
  measurementStroke,
  isDark,
  unitsPerPixel,
  sceneRotationDeg,
}: {
  levelId: string | null
  wallDraftStart: WallPlanPoint | null
  fenceDraftStart: WallPlanPoint | null
  roofDraftStart: WallPlanPoint | null
  isWallBuildActive: boolean
  isFenceBuildActive: boolean
  isRoofBuildActive: boolean
  walls: WallNode[]
  unit: 'metric' | 'imperial'
  draftFill: string
  draftStroke: string
  measurementStroke: string
  isDark: boolean
  unitsPerPixel: number
  sceneRotationDeg: number
}) {
  const metricNotation = useViewer((state) => state.metricNotation)
  // The thickness the wall commits at, as the 3D draft shows it.
  const wallDraftThickness = useWallDraftThickness(DEFAULT_WALL_THICKNESS)
  const wallDraftEnd = useFloorplanDraftPreview((s) => s.wallDraftEnd)
  const wallTypingActive = usePlacementTyping((s) => s.isActive)
  const fenceDraftEnd = useFloorplanDraftPreview((s) => s.fenceDraftEnd)
  const roofDraftEnd = useFloorplanDraftPreview((s) => s.roofDraftEnd)
  const roofDraftQuarterTurn = useFloorplanDraftPreview((s) => s.roofDraftQuarterTurn)
  const wallRectangleDraftStart = useFloorplanDraftPreview((s) => s.wallRectangleDraftStart)
  const wallPolygonDraftPoints = useFloorplanDraftPreview((s) => s.wallPolygonDraftPoints)
  // The live cursor is the rectangle's opposite corner; select it only while a
  // rectangle draft is open so idle moves don't re-render this layer.
  const wallRectangleDraftEnd = useFloorplanDraftPreview((s) =>
    s.wallRectangleDraftStart ? s.cursorPoint : null,
  )

  const draftPolygon = useMemo(() => {
    if (
      !(
        levelId &&
        wallDraftStart &&
        wallDraftEnd &&
        isSegmentLongEnough(wallDraftStart, wallDraftEnd)
      )
    ) {
      return null
    }
    const draftWall = getSharedFloorplanWall(
      buildDraftWall(levelId, wallDraftStart, wallDraftEnd, wallDraftThickness),
    )
    // Keep the live draft preview cheap; full level-wide mitering here runs on every mouse move.
    return getWallPlanFootprint(draftWall, EMPTY_WALL_MITER_DATA)
  }, [levelId, wallDraftStart, wallDraftEnd, wallDraftThickness])

  // Rectangle mode drafts four walls at once; they read exactly like a line
  // draft — same mitered footprints, measurement plates and axis guides.
  const rectangleDraft = useMemo(() => {
    if (!(levelId && isWallBuildActive && wallRectangleDraftStart && wallRectangleDraftEnd)) {
      return null
    }
    const corners = wallRectangleCorners(wallRectangleDraftStart, wallRectangleDraftEnd)
    if (corners.length !== 4) return null
    const draftWalls = corners.map((start, index) =>
      getSharedFloorplanWall({
        ...buildDraftWall(levelId, start, corners[(index + 1) % 4]!),
        id: `wall_draft_${index}` as WallNode['id'],
      }),
    )
    const miterData = calculateLevelMiters(draftWalls)
    const polygons = draftWalls.map((wall) =>
      formatPolygonPoints(getWallPlanFootprint(wall, miterData)),
    )
    // Measure the two sides meeting at the cursor corner. Corners wind
    // counter-clockwise, so each side is measured end → start to push its
    // plate outside the rectangle.
    const cursorIndex = corners.findIndex(
      ([x, z]) => x === wallRectangleDraftEnd[0] && z === wallRectangleDraftEnd[1],
    )
    const measurements = [cursorIndex - 1, cursorIndex].map((side) => {
      const from = corners[(side + 5) % 4]!
      const to = corners[(side + 4) % 4]!
      const dx = to[0] - from[0]
      const dy = to[1] - from[1]
      const length = Math.hypot(dx, dy)
      return {
        lengthLabel: formatMeasurement(length, unit, null, metricNotation),
        midpoint: [(from[0] + to[0]) / 2, (from[1] + to[1]) / 2] as WallPlanPoint,
        direction: [dx / length, dy / length] as WallPlanPoint,
        angleLabels: [],
      }
    })
    return { polygons, measurements }
  }, [
    isWallBuildActive,
    levelId,
    metricNotation,
    unit,
    wallRectangleDraftEnd,
    wallRectangleDraftStart,
  ])

  // An open Polygon room's placed sides — draft state, drawn like the
  // rectangle draft (mitered together) until the polygon is written.
  const polygonRoomDraft = useMemo(() => {
    if (!(levelId && isWallBuildActive && wallPolygonDraftPoints.length >= 2)) return null
    const draftWalls = wallPolygonDraftPoints.slice(1).map((end, index) =>
      getSharedFloorplanWall({
        ...buildDraftWall(levelId, wallPolygonDraftPoints[index]!, end),
        id: `wall_polygon_draft_${index}` as WallNode['id'],
      }),
    )
    const miterData = calculateLevelMiters(draftWalls)
    return draftWalls.map((wall) => formatPolygonPoints(getWallPlanFootprint(wall, miterData)))
  }, [isWallBuildActive, levelId, wallPolygonDraftPoints])

  const draftPolygonPoints = useMemo(() => {
    if (isRoofBuildActive && roofDraftStart && roofDraftEnd) {
      const minX = Math.min(roofDraftStart[0], roofDraftEnd[0])
      const maxX = Math.max(roofDraftStart[0], roofDraftEnd[0])
      const minY = Math.min(roofDraftStart[1], roofDraftEnd[1])
      const maxY = Math.max(roofDraftStart[1], roofDraftEnd[1])

      if (Math.abs(maxX - minX) >= 1e-6 || Math.abs(maxY - minY) >= 1e-6) {
        return formatPolygonPoints([
          { x: minX, y: minY },
          { x: maxX, y: minY },
          { x: maxX, y: maxY },
          { x: minX, y: maxY },
        ])
      }
    }
    return draftPolygon ? formatPolygonPoints(draftPolygon) : null
  }, [draftPolygon, isRoofBuildActive, roofDraftEnd, roofDraftStart])

  const roofDraftDirectionLine = useMemo(() => {
    if (!(isRoofBuildActive && roofDraftStart && roofDraftEnd)) return null
    const minX = Math.min(roofDraftStart[0], roofDraftEnd[0])
    const maxX = Math.max(roofDraftStart[0], roofDraftEnd[0])
    const minY = Math.min(roofDraftStart[1], roofDraftEnd[1])
    const maxY = Math.max(roofDraftStart[1], roofDraftEnd[1])
    if (maxX - minX < 1e-6 || maxY - minY < 1e-6) return null

    const centerX = (minX + maxX) / 2
    const centerY = (minY + maxY) / 2
    return roofDraftQuarterTurn
      ? { x1: centerX, y1: minY, x2: centerX, y2: maxY }
      : { x1: minX, y1: centerY, x2: maxX, y2: centerY }
  }, [isRoofBuildActive, roofDraftEnd, roofDraftQuarterTurn, roofDraftStart])

  const fenceDraftSegment = useMemo(() => {
    if (!(isFenceBuildActive && fenceDraftStart && fenceDraftEnd)) {
      return null
    }
    if (getPlanPointDistance(toPoint2D(fenceDraftStart), toPoint2D(fenceDraftEnd)) < 1e-6) {
      return null
    }
    return {
      x1: toSvgX(fenceDraftStart[0]),
      y1: toSvgY(fenceDraftStart[1]),
      x2: toSvgX(fenceDraftEnd[0]),
      y2: toSvgY(fenceDraftEnd[1]),
    }
  }, [fenceDraftEnd, fenceDraftStart, isFenceBuildActive])

  // Live length + angle feedback for the wall draft — parity with the 3D
  // `WallTool`, ported to 2D plan space.
  const draftWallMeasurement = useMemo(() => {
    if (
      !(
        isWallBuildActive &&
        wallDraftStart &&
        wallDraftEnd &&
        isSegmentLongEnough(wallDraftStart, wallDraftEnd)
      )
    ) {
      return null
    }

    const dx = wallDraftEnd[0] - wallDraftStart[0]
    const dy = wallDraftEnd[1] - wallDraftStart[1]
    const length = Math.hypot(dx, dy)

    const draftFromStart: WallPlanPoint = [dx, dy]
    const draftFromEnd: WallPlanPoint = [-dx, -dy]
    const endpoints = [
      { id: 'start', point: wallDraftStart, draftVector: draftFromStart },
      { id: 'end', point: wallDraftEnd, draftVector: draftFromEnd },
    ] as const

    type AngleLabel = {
      id: string
      label: string
      center: WallPlanPoint
      radius: number
      startAngle: number
      endAngle: number
      midAngle: number
    }

    const angleLabels: AngleLabel[] = []
    for (const endpoint of endpoints) {
      const connectedWall = walls.find((wall) =>
        Boolean(getSegmentAngleReferenceAtPoint(endpoint.point, wall)),
      )
      if (!connectedWall) continue
      const ref = getSegmentAngleReferenceAtPoint(endpoint.point, connectedWall)
      if (!ref) continue

      const angle = getAngleToSegmentReference(endpoint.draftVector, ref)
      if (angle === null) continue
      const arc = getAngleArcToSegmentReference(endpoint.draftVector, ref)
      if (!arc || arc.angle < 0.01) continue

      const refLen = Math.hypot(ref.vector[0], ref.vector[1])
      const radius = Math.max(0.32, Math.min(0.72, Math.min(length, refLen) * 0.28))

      angleLabels.push({
        id: endpoint.id,
        label: formatAngleRadians(angle),
        center: endpoint.point,
        radius,
        startAngle: arc.startAngle,
        endAngle: arc.endAngle,
        midAngle: arc.midAngle,
      })
    }

    return {
      lengthLabel: formatMeasurement(length, unit, null, metricNotation),
      midpoint: [
        (wallDraftStart[0] + wallDraftEnd[0]) / 2,
        (wallDraftStart[1] + wallDraftEnd[1]) / 2,
      ] as WallPlanPoint,
      direction: [dx / length, dy / length] as WallPlanPoint,
      angleLabels,
    }
  }, [isWallBuildActive, metricNotation, unit, wallDraftEnd, wallDraftStart, walls])

  // Axis guides for wall and fence drafts — parity with the 3D tools'
  // `DraftAxisGuides`: an X/Z cross through the draft start, and a single
  // long line PERPENDICULAR to the segment through the moving endpoint (a
  // second cross would collide with the start cross on axis-aligned
  // segments). Long solid lines in world space — cheap for the SVG renderer,
  // unlike dashed strokes which tessellate per dash over 2000 m. Stroke
  // width is budgeted in screen pixels via `unitsPerPixel`, matching the
  // alignment-guide layer.
  const draftAxisGuideLines = useMemo(() => {
    const lines: Array<{ x1: number; y1: number; x2: number; y2: number }> = []
    const pushCross = (point: WallPlanPoint) => {
      lines.push(
        {
          x1: point[0] - DRAFT_AXIS_GUIDE_EXTENT,
          y1: point[1],
          x2: point[0] + DRAFT_AXIS_GUIDE_EXTENT,
          y2: point[1],
        },
        {
          x1: point[0],
          y1: point[1] - DRAFT_AXIS_GUIDE_EXTENT,
          x2: point[0],
          y2: point[1] + DRAFT_AXIS_GUIDE_EXTENT,
        },
      )
    }
    const pushDraft = (start: WallPlanPoint, end: WallPlanPoint) => {
      pushCross(start)
      const dx = end[0] - start[0]
      const dy = end[1] - start[1]
      const length = Math.hypot(dx, dy)
      if (length < 1e-6) return
      const nx = -dy / length
      const ny = dx / length
      lines.push({
        x1: end[0] - nx * DRAFT_AXIS_GUIDE_EXTENT,
        y1: end[1] - ny * DRAFT_AXIS_GUIDE_EXTENT,
        x2: end[0] + nx * DRAFT_AXIS_GUIDE_EXTENT,
        y2: end[1] + ny * DRAFT_AXIS_GUIDE_EXTENT,
      })
    }
    if (isWallBuildActive && wallDraftStart && wallDraftEnd) {
      pushDraft(wallDraftStart, wallDraftEnd)
    }
    if (isWallBuildActive && wallRectangleDraftStart && wallRectangleDraftEnd) {
      pushCross(wallRectangleDraftStart)
      pushCross(wallRectangleDraftEnd)
    }
    if (isFenceBuildActive && fenceDraftStart && fenceDraftEnd) {
      pushDraft(fenceDraftStart, fenceDraftEnd)
    }
    return lines.length > 0 ? lines : null
  }, [
    isFenceBuildActive,
    isWallBuildActive,
    fenceDraftEnd,
    fenceDraftStart,
    wallDraftEnd,
    wallDraftStart,
    wallRectangleDraftEnd,
    wallRectangleDraftStart,
  ])

  return (
    <>
      {draftAxisGuideLines && (
        <g pointerEvents="none">
          {draftAxisGuideLines.map((line, index) => (
            <line
              key={index}
              stroke="#818cf8"
              strokeOpacity={0.5}
              strokeWidth={unitsPerPixel}
              x1={line.x1}
              x2={line.x2}
              y1={line.y1}
              y2={line.y2}
            />
          ))}
        </g>
      )}

      <FloorplanDraftLayer
        anchorFill={draftStroke}
        draftAnchorPoints={EMPTY_DRAFT_ANCHOR_POINTS}
        draftFill={draftFill}
        draftPolygonPoints={draftPolygonPoints}
        draftStroke={draftStroke}
        linearDraftSegment={fenceDraftSegment}
        polygonDraftClosingSegment={null}
        polygonDraftPolygonPoints={null}
        polygonDraftPolylinePoints={null}
        unitsPerPixel={unitsPerPixel}
      />

      {roofDraftDirectionLine && (
        <line
          pointerEvents="none"
          stroke={draftStroke}
          strokeLinecap="round"
          strokeWidth={unitsPerPixel * 1.5}
          x1={toSvgX(roofDraftDirectionLine.x1)}
          x2={toSvgX(roofDraftDirectionLine.x2)}
          y1={toSvgY(roofDraftDirectionLine.y1)}
          y2={toSvgY(roofDraftDirectionLine.y2)}
        />
      )}

      {draftWallMeasurement && (
        <FloorplanDraftMeasurement
          labelBackground={isDark ? '#0f172a' : '#ffffff'}
          labelText={isDark ? '#e2e8f0' : '#171717'}
          lengthHidden={wallTypingActive}
          measurement={draftWallMeasurement}
          measurementStroke={measurementStroke}
          sceneRotationDeg={sceneRotationDeg}
          unitsPerPixel={unitsPerPixel}
        />
      )}

      {wallTypingActive && isWallBuildActive && wallDraftStart ? (
        <FloorplanPlacementTypingHud
          placeholders={[
            draftWallMeasurement?.lengthLabel ?? '',
            wallDraftEnd ? formatWallDraftHeading(wallDraftStart, wallDraftEnd) : '',
          ]}
          sceneRotationDeg={sceneRotationDeg}
          unitsPerPixel={unitsPerPixel}
          x={(draftWallMeasurement?.midpoint ?? wallDraftStart)[0]}
          y={(draftWallMeasurement?.midpoint ?? wallDraftStart)[1]}
        />
      ) : null}

      {polygonRoomDraft?.map((points, index) => (
        <FloorplanDraftLayer
          anchorFill={draftStroke}
          draftAnchorPoints={EMPTY_DRAFT_ANCHOR_POINTS}
          draftFill={draftFill}
          draftPolygonPoints={points}
          draftStroke={draftStroke}
          key={`polygon-room-${index}`}
          linearDraftSegment={null}
          polygonDraftClosingSegment={null}
          polygonDraftPolygonPoints={null}
          polygonDraftPolylinePoints={null}
          unitsPerPixel={unitsPerPixel}
        />
      ))}

      {rectangleDraft?.polygons.map((points, index) => (
        <FloorplanDraftLayer
          anchorFill={draftStroke}
          draftAnchorPoints={EMPTY_DRAFT_ANCHOR_POINTS}
          draftFill={draftFill}
          draftPolygonPoints={points}
          draftStroke={draftStroke}
          key={index}
          linearDraftSegment={null}
          polygonDraftClosingSegment={null}
          polygonDraftPolygonPoints={null}
          polygonDraftPolylinePoints={null}
          unitsPerPixel={unitsPerPixel}
        />
      ))}

      {rectangleDraft?.measurements.map((measurement, index) => (
        <FloorplanDraftMeasurement
          key={index}
          labelBackground={isDark ? '#0f172a' : '#ffffff'}
          labelText={isDark ? '#e2e8f0' : '#171717'}
          measurement={measurement}
          measurementStroke={measurementStroke}
          sceneRotationDeg={sceneRotationDeg}
          unitsPerPixel={unitsPerPixel}
        />
      ))}
    </>
  )
}

const EMPTY_DRAFT_ANCHOR_POINTS: Array<{ x: number; y: number; isPrimary: boolean }> = []
/** World-space half-length of the 2D draft axis guide lines (matches the 3D tools' 2000 m guides). */
const DRAFT_AXIS_GUIDE_EXTENT = 1000

export function FloorplanPanel({
  /**
   * Element to portal the compass button into. The 2D/3D navigation poses stay
   * in sync (`navigationSyncPoseStore`), so hosting the compass on the always-visible
   * viewer-area container keeps it correct — needle and align-to-north alike —
   * in 2d, 3d, and split modes, while this panel itself may be display:none.
   */
  compassHost,
  floorplanSceneSlot,
}: {
  compassHost?: HTMLElement | null
  floorplanSceneSlot?: ReactNode
}) {
  useFloorplanCameraSyncBridge()
  const locale = useLocale()
  const viewportHostRef = useRef<HTMLDivElement>(null)
  const svgRef = useRef<SVGSVGElement>(null)
  const floorplanBackgroundRef = useRef<SVGRectElement>(null)
  const floorplanSceneRef = useRef<SVGGElement>(null)
  const floorplanContentRef = useRef<SVGGElement>(null)
  const panStateRef = useRef<PanState | null>(null)
  const floorplanRotationStateRef = useRef<FloorplanRotationState | null>(null)
  const pendingFloorplanRotationRestoreRef = useRef<FloorplanRotationState | null>(null)
  const floorplanSpacePanPressedRef = useRef(false)
  const floorplanNavigationClickSuppressedRef = useRef(false)
  const guideInteractionRef = useRef<GuideInteractionState | null>(null)
  // Late-bound so the window keydown effect can commit the wall draft at the
  // typed length without an ordering dependency on `handleWallPlacementPoint`.
  const wallPlacementPointRef = useRef<((point: WallPlanPoint) => void) | null>(null)
  const guideTransformDraftRef = useRef<GuideTransformDraft | null>(null)
  const pendingFenceDragRef = useRef<PendingFenceDragState | null>(null)
  const wallEndpointDragRef = useRef<WallEndpointDragState | null>(null)
  const wallCurveDragRef = useRef<WallCurveDragState | null>(null)
  const siteBoundaryDraftRef = useRef<SiteBoundaryDraft | null>(null)
  const gestureScaleRef = useRef(1)
  const panelInteractionRef = useRef<PanelInteractionState | null>(null)
  const panelBoundsRef = useRef<ViewportBounds | null>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const hasUserAdjustedViewportRef = useRef(false)
  const previousLevelIdRef = useRef<string | null>(null)
  const floorplanMarqueeSnapPointRef = useRef<WallPlanPoint | null>(null)
  const floorplanScreenSelectionRef = useRef<FloorplanScreenSelectionState | null>(null)
  const floorplanScreenSelectionElementRef = useRef<HTMLDivElement | null>(null)
  const floorplanScreenSelectionOwnsInputDraggingRef = useRef(false)
  const latestFloorplanUserRotationDegRef = useRef(0)
  const latestViewportRef = useRef<FloorplanViewport | null>(null)
  const latestFittedViewportRef = useRef<FloorplanViewport | null>(null)
  const floorplanViewAnimationFrameRef = useRef<number | null>(null)
  const floorplanViewAnimationTargetRef = useRef<FloorplanViewAnimationTarget | null>(null)
  const floorplanZoomCommitTimerRef = useRef<number | null>(null)
  const floorplanRenderScaleCommitTimerRef = useRef<number | null>(null)
  const floorplanViewportInteractionInProgressRef = useRef(false)
  const floorplanImperativeViewBoxRef = useRef<FloorplanPresentationViewBox | null>(null)
  const floorplanNavigationSyncPresentationRef =
    useRef<FloorplanNavigationSyncPresentationState | null>(null)
  const applyFloorplanNavigationSyncPresentationRef = useRef<(pose: NavigationSyncPose) => void>(
    () => {},
  )
  const commitFloorplanNavigationSyncPresentationRef = useRef<(pose: NavigationSyncPose) => void>(
    () => {},
  )
  const floorplanNavigationSyncSchedulerRef =
    useRef<FloorplanNavigationSyncScheduler<NavigationSyncPose> | null>(null)
  const latestFloorplanRenderUnitsPerPixelRef = useRef(1)
  const floorplanZoomPoseRef = useRef<{
    localCenter: SvgPoint
    userRotationDeg: number
    viewWidth: number
  } | null>(null)
  const floorplanPanPoseRef = useRef<{
    localCenter: SvgPoint
    userRotationDeg: number
    viewWidth: number
  } | null>(null)
  const latestNavigationSyncPoseRef = useRef<NavigationSyncPose | null>(
    navigationSyncPoseStore.getState().pose,
  )
  const compassNeedleRef = useRef<SVGSVGElement | null>(null)
  const hiddenCompassAnimationRef = useRef<number | null>(null)
  const levelId = useViewer((state) => state.selection.levelId)
  const buildingId = useViewer((state) => state.selection.buildingId)
  const selectedZoneId = useViewer((state) => state.selection.zoneId)
  const selectedIds = useViewer((state) => state.selection.selectedIds)
  const previewSelectedIds = useViewer((state) => state.previewSelectedIds)
  const setSelection = useViewer((state) => state.setSelection)
  const setPreviewSelectedIds = useViewer((state) => state.setPreviewSelectedIds)
  const isDark = useViewer((state) => getSceneTheme(state.sceneTheme).appearance === 'dark')
  const unit = useViewer((state) => state.unit)
  const metricNotation = useViewer((state) => state.metricNotation)
  const showGrid = useViewer((state) => state.showGrid)
  // Floor plan vs. site plan. Site plan hides the level geometry and draws
  // the lot instead — see `lib/floorplan/site-plan/site-plan-layer.tsx`. A
  // persisted site-plan choice on a scene with no lot reads as the floor plan.
  const sitePlanAvailable = useSitePlanAvailable()
  const storedDrawingType = useDrawingView((state) => state.drawingType)
  const activeDrawingType = sitePlanAvailable ? storedDrawingType : 'floor-plan'
  const showGuides = useViewer((state) => state.showGuides)
  const setShowGuides = useViewer((state) => state.setShowGuides)
  const selectedItem = useEditor((state) => state.selectedItem)

  const setFloorplanHovered = useEditor((state) => state.setFloorplanHovered)
  // Panel is permanently mounted and toggled via `display: none` in
  // editor/index.tsx — subscribing here lets us re-fit the viewport when
  // the user closes and re-opens the 2D editor instead of restoring the
  // stale viewport from before they closed it.
  const isFloorplanOpen = useEditor((state) => isViewVisible(state, VIEW_2D))
  const isPointAskActive = usePointAsk((state) => state.active)
  // The compass sits at the scene's bottom-left corner, the drawing switch
  // beside it. With the plan in the right pane both move to its bottom-right
  // corner (compass outermost), clear of the dock centred over the scene.
  const planOnRight = useEditor((state) => {
    const layout = activeViewLayout(state)
    return layout.split && layout.panes[1] === VIEW_2D
  })
  // `null` while no scene view is on screen: the compass has nothing to orient.
  const sceneLeft = useEditor((state) => sceneSpan(activeViewLayout(state))?.left ?? null)
  // Mirrored, the pair stays left of the helper toggle in the stage's corner.
  const compassStyle: CSSProperties = planOnRight
    ? { right: 56 }
    : { left: `calc(${(sceneLeft ?? 0) * 100}% + 12px)` }
  const shownScene = useEditor(visibleScene)
  // Mirror for callbacks that fire outside React's render (the per-frame
  // navigation-pose subscriber): when the 2D panel is hidden (`display:none` in
  // 3D mode) it must NOT re-render on every camera-zoom frame.
  const isFloorplanOpenRef = useRef(isFloorplanOpen)
  isFloorplanOpenRef.current = isFloorplanOpen
  const selectedReferenceId = useEditor((state) => state.selectedReferenceId)
  const setSelectedReferenceId = useEditor((state) => state.setSelectedReferenceId)
  const setMode = useEditor((state) => state.setMode)
  const movingNode = useMovingNode()
  const isCurveReshape = useIsCurveReshape()
  const endpointReshape = useEndpointReshape()
  const reshapingNode = useReshapingNode()
  const phase = useEditor((state) => state.phase)
  const mode = useEditor((state) => state.mode)
  const activeHandleDrag = useActiveHandleDrag()
  const setPhase = useEditor((state) => state.setPhase)
  const setMovingNode = useEditor((state) => state.setMovingNode)
  const setTool = useEditor((state) => state.setTool)
  const tool = useEditor((state) => state.tool)
  const deleteNode = useScene((state) => state.deleteNode)
  const updateNode = useScene((state) => state.updateNode)
  const {
    buildingPosition,
    buildingRotationY,
    ceilings,
    currentBuildingId,
    fences,
    floorplanLevels,
    levelDescendantNodes,
    levelGuides,
    levelNode,
    openings,
    roofs,
    site,
    slabs,
    spawns,
    walls,
    zones,
  } = useFloorplanSceneData({ buildingId, levelId })
  // When only a building is selected (or we're mid-drag on a building),
  // the FloorplanRegistryLayer falls back to that building's level 0
  // (or lowest level) and renders it dimmed as context. We let the SVG
  // mount in that case so the dimmed-floor render path is reachable
  // instead of swapping in the "Switch to a building level" message.
  //
  // `currentBuildingId` covers both the user-selected building and the
  // building inferred from a selected level. During a building move the
  // `movingNode` carries the building's id even if the explicit
  // selection has been cleared as part of the move handoff.
  const movingBuildingId =
    movingNode && nodeRegistry.get(movingNode.type)?.capabilities?.floorplanLevelContainer
      ? movingNode.id
      : null
  const ambientBuildingId = currentBuildingId ?? movingBuildingId
  const hasAmbientBuildingLevel = useScene((state) => {
    if (levelId || !ambientBuildingId) return false
    const building = state.nodes[ambientBuildingId]
    if (building?.type !== 'building') return false
    return building.children.some((cid) => state.nodes[cid]?.type === 'level')
  })
  // The studio workspace (renders / materials / item builder) is a clean
  // stage — editor viewport chrome, compass included, stays out of it.
  const isStudioWorkspace = useEditor((s) => s.workspaceMode === 'studio')
  const elevators = useStoreWhileShown(
    useScene,
    (state) => {
      const building = currentBuildingId ? state.nodes[currentBuildingId] : null
      if (building?.type !== 'building') {
        return [] as ElevatorNode[]
      }

      return building.children.flatMap((childId) => {
        const node = state.nodes[childId]
        return node?.type === 'elevator' && node.visible !== false ? [node] : []
      })
    },
    isFloorplanOpen,
    shallow,
  )
  const [floorplanUserRotationDeg, setFloorplanUserRotationDeg] = useState(0)
  const buildingRotationDeg = (buildingRotationY * 180) / Math.PI
  const floorplanSceneRotationDeg =
    FLOORPLAN_VIEW_ROTATION_DEG + floorplanUserRotationDeg - buildingRotationDeg
  const getFloorplanSceneRotationDeg = useCallback(
    () =>
      FLOORPLAN_VIEW_ROTATION_DEG + latestFloorplanUserRotationDegRef.current - buildingRotationDeg,
    [buildingRotationDeg],
  )
  // Only sync ref from state when floorplan is open (state is source of truth).
  // When hidden, the imperative 3D path owns the ref and must not be clobbered.
  if (isFloorplanOpenRef.current && !floorplanViewportInteractionInProgressRef.current) {
    latestFloorplanUserRotationDegRef.current = floorplanUserRotationDeg
  }

  // Draft START points stay in panel state (set per click). The live END points
  // are the per-move hot values — they live in `useFloorplanDraftPreview` so a
  // `grid:move` re-renders only `FloorplanLinearDraftLayer`, not this panel.
  // Shims keep the `setXDraftEnd(value | prev => …)` call sites unchanged.
  const [draftStart, setDraftStart] = useState<WallPlanPoint | null>(null)
  const [wallChainFirstVertex, setWallChainFirstVertex] = useState<WallPlanPoint | null>(null)
  const wallConstructionOptionsRef =
    useRef<ReturnType<typeof resolveTerrainWallConstructionOptions>>(undefined)
  // Walls committed by the current 2D-only chain — exclusion set for the
  // T-junction chain-termination test (mirrors the 3D tool's `chainWallIds`).
  const wallChainWallIdsRef = useRef<string[]>([])
  // Split view: the 3D wall tool owns the commit and publishes each segment's
  // resolved end as the chain start. Re-base this panel's draft onto it so a
  // typed Enter in the plan projects from the segment the 3D chain is
  // actually drafting — without this, `draftStart` stays on the last point
  // the panel itself placed and the typed commit uses a stale origin. In
  // 2D-only the panel is the committer and never publishes, so this
  // subscription stays dormant there.
  useEffect(() => {
    if (!(mode === 'build' && tool === 'wall')) return
    return useSegmentDraftChain.subscribe((state, previousState) => {
      const next = state.wall
      if (next === previousState.wall) return
      if (!next) return
      setDraftStart((current) =>
        current && current[0] === next[0] && current[1] === next[1] ? current : next,
      )
      setWallChainFirstVertex((current) => current ?? next)
    })
  }, [mode, tool])
  // Direction of the run's last wall (a pulled run's source first): the next
  // holds square to it. Null before the run has a wall.
  const wallRunReferenceRef = useRef<WallPlanPoint | null>(null)
  const setDraftEnd = useCallback(
    (next: WallPlanPoint | null | ((prev: WallPlanPoint | null) => WallPlanPoint | null)) => {
      const store = useFloorplanDraftPreview.getState()
      store.setWallDraftEnd(typeof next === 'function' ? next(store.wallDraftEnd) : next)
    },
    [],
  )
  // The pointer's own (snapped) wall draft end; a typed session re-projects it.
  const wallDraftPointerRef = useRef<WallPlanPoint | null>(null)
  const [fenceDraftStart, setFenceDraftStart] = useState<WallPlanPoint | null>(null)
  const setFenceDraftEnd = useCallback(
    (next: WallPlanPoint | null | ((prev: WallPlanPoint | null) => WallPlanPoint | null)) => {
      const store = useFloorplanDraftPreview.getState()
      store.setFenceDraftEnd(typeof next === 'function' ? next(store.fenceDraftEnd) : next)
    },
    [],
  )
  // The roof tool that owns the input (the 3D tool, or the plan's own in 2D-only view) writes the
  // roof draft from the corners it snaps and commits; the plan only draws it, so its rectangle is
  // the roof the next click makes.
  const roofDraftStart = useFloorplanDraftPreview((s) => s.roofDraftStart)
  const [ceilingDraftPoints, setCeilingDraftPoints] = useState<WallPlanPoint[]>([])
  const [slabDraftPoints, setSlabDraftPoints] = useState<WallPlanPoint[]>([])
  const slabPlacementBaseRef = useRef<number | null>(null)
  // Mirror the per-click draft START anchors into the shared draft store so
  // out-of-tree consumers (such as host-owned preview publishers) see the whole open
  // segment without subscribing to this panel's state.
  useEffect(() => {
    useFloorplanDraftPreview.getState().setWallDraftStart(draftStart)
  }, [draftStart])
  useEffect(() => {
    useFloorplanDraftPreview.getState().setFenceDraftStart(fenceDraftStart)
  }, [fenceDraftStart])
  const [zoneDraftPoints, setZoneDraftPoints] = useState<WallPlanPoint[]>([])
  const [siteBoundaryDraft, setSiteBoundaryDraft] = useState<SiteBoundaryDraft | null>(null)
  const [siteVertexDragState, setSiteVertexDragState] = useState<SiteVertexDragState | null>(null)
  const [guideTransformDraft, setGuideTransformDraft] = useState<GuideTransformDraft | null>(null)
  const [referenceScaleDraft, setReferenceScaleDraft] = useState<ReferenceScaleDraft | null>(null)
  const [pendingReferenceScale, setPendingReferenceScale] = useState<PendingReferenceScale | null>(
    null,
  )
  // Mirror the in-flight scale flow to the store — the reference panel's
  // Set Scale button flips into Cancel while it's active.
  useEffect(() => {
    useEditor
      .getState()
      .setReferenceScaleActiveGuideId(
        referenceScaleDraft?.guideId ?? pendingReferenceScale?.guideId ?? null,
      )
  }, [referenceScaleDraft, pendingReferenceScale])
  useEffect(() => {
    return () => useEditor.getState().setReferenceScaleActiveGuideId(null)
  }, [])
  const [referenceScaleValue, setReferenceScaleValue] = useState('1')
  const [referenceScaleUnit, setReferenceScaleUnit] = useState<ReferenceScaleUnit>(
    unit === 'imperial' ? 'feet' : 'meters',
  )
  // The cursor point is the hottest 2D state — every build/edit tool republishes
  // it on `grid:move`. It lives in `useFloorplanDraftPreview` (not panel state)
  // so a per-move update re-renders only `FloorplanDraftCursorLayer`, not this
  // ~200ms panel. This shim keeps the `setCursorPoint(value)` /
  // `setCursorPoint(prev => …)` call sites (and their snap-SFX side effects)
  // unchanged while routing the write to the store; reads go through the store.
  const setCursorPoint = useCallback(
    (next: WallPlanPoint | null | ((prev: WallPlanPoint | null) => WallPlanPoint | null)) => {
      const store = useFloorplanDraftPreview.getState()
      const value = typeof next === 'function' ? next(store.cursorPoint) : next
      store.setCursorPoint(value)
    },
    [],
  )
  // The coordinate-badge cursor position is set on every SVG `pointermove` while
  // a build/select tool is active — the single hottest 2D update. It lives in
  // `useFloorplanDraftPreview` (not panel state) so a move re-renders only the
  // badge leaf, not this panel. Shim preserves the existing call sites (value +
  // functional-updater forms) while routing the write to the store.
  const setFloorplanCursorPosition = useCallback(
    (next: SvgPoint | null | ((prev: SvgPoint | null) => SvgPoint | null)) => {
      const store = useFloorplanDraftPreview.getState()
      const value = typeof next === 'function' ? next(store.cursorPosition) : next
      store.setCursorPosition(value)
    },
    [],
  )
  const [wallEndpointDraft, setWallEndpointDraft] = useState<WallEndpointDraft | null>(null)
  const [wallCurveDraft, setWallCurveDraft] = useState<WallCurveDraft | null>(null)
  const [hoveredSiteHandleId, setHoveredSiteHandleId] = useState<string | null>(null)
  const [hoveredGuideCorner, setHoveredGuideCorner] = useState<GuideCorner | null>(null)
  const floorplanSelectionTool = useEditor((s) => s.floorplanSelectionTool)
  const setFloorplanSelectionTool = useEditor((s) => s.setFloorplanSelectionTool)
  const showReferenceFloor = useEditor((s) => s.showReferenceFloor)
  const referenceFloorOffset = useEditor((s) => s.referenceFloorOffset)
  const referenceFloorOpacity = useEditor((s) => s.referenceFloorOpacity)
  const guideUi = useEditor((s) => s.guideUi)
  const setGuideLocked = useEditor((s) => s.setGuideLocked)
  const setGuideScaleReferenceVisible = useEditor((s) => s.setGuideScaleReferenceVisible)
  const clearGuideUi = useEditor((s) => s.clearGuideUi)
  const [shiftPressed, setShiftPressed] = useState(false)
  const [rotationModifierPressed, setRotationModifierPressed] = useState(false)
  const [movingFloorplanNodeRevision, setMovingFloorplanNodeRevision] = useState(0)
  const movingFloorplanNodeRefreshFrameRef = useRef<number | null>(null)
  const elevatorIds = useMemo(() => elevators.map((elevator) => elevator.id), [elevators])
  const elevatorRuntimeKey = useInteractive(
    useCallback(
      (state) =>
        elevatorIds
          .map((elevatorId) => {
            const runtime = state.elevators[elevatorId]
            if (!runtime) {
              return `${elevatorId}:`
            }

            return [
              elevatorId,
              runtime.currentLevelId ?? '',
              runtime.targetLevelId ?? '',
              runtime.phase,
              runtime.queue.join(','),
            ].join(':')
          })
          .join('|'),
      [elevatorIds],
    ),
  )
  const elevatorLiveOverrideKey = useLiveNodeOverrides(
    useCallback(
      (state) =>
        elevatorIds
          .map((elevatorId) => {
            const overrides = state.overrides.get(elevatorId)
            if (!overrides) {
              return `${elevatorId}:`
            }

            return [
              elevatorId,
              overrides.width ?? '',
              overrides.depth ?? '',
              overrides.shaftWidth ?? '',
              overrides.shaftDepth ?? '',
              overrides.shaftWallThickness ?? '',
            ].join(':')
          })
          .join('|'),
      [elevatorIds],
    ),
  )
  const siteLivePolygon = useLiveNodeOverrides(
    useCallback(
      (state) => {
        if (!site?.id) {
          return null
        }

        return (state.overrides.get(site.id)?.polygon as SiteNode['polygon'] | undefined) ?? null
      },
      [site?.id],
    ),
  )
  const [isSpacePanPressed, setIsSpacePanPressed] = useState(false)
  const [isPanning, setIsPanning] = useState(false)
  const [isRotatingFloorplan, setIsRotatingFloorplan] = useState(false)
  const [isDraggingPanel, setIsDraggingPanel] = useState(false)
  const [isMacPlatform, setIsMacPlatform] = useState(true)
  const [activeResizeDirection, setActiveResizeDirection] = useState<ResizeDirection | null>(null)
  const [panelRect, setPanelRect] = useState<PanelRect>({
    x: PANEL_MARGIN,
    y: PANEL_MARGIN,
    width: PANEL_DEFAULT_WIDTH,
    height: PANEL_DEFAULT_HEIGHT,
  })

  const [isPanelReady, setIsPanelReady] = useState(false)
  const [surfaceSize, setSurfaceSize] = useState({ width: 1, height: 1 })
  const [viewport, setViewport] = useState<FloorplanViewport | null>(null)
  const [floorplanRenderUnitsPerPixel, setFloorplanRenderUnitsPerPixel] = useState<number | null>(
    null,
  )
  if (!floorplanViewportInteractionInProgressRef.current) {
    latestViewportRef.current = viewport
  }
  // Tight bbox of the registry-rendered floor-plan content, read via SVG
  // `getBBox()` after geometry changes settle. `fittedViewport` combines it
  // with the editor-owned site boundary below.
  const [measuredSceneBBox, setMeasuredSceneBBox] = useState<{
    x: number
    y: number
    width: number
    height: number
  } | null>(null)

  useEffect(() => {
    setIsMacPlatform(navigator.platform.toUpperCase().includes('MAC'))
  }, [])

  const scheduleMovingFloorplanNodeRefresh = useCallback(() => {
    if (movingFloorplanNodeRefreshFrameRef.current !== null) {
      return
    }

    movingFloorplanNodeRefreshFrameRef.current = window.requestAnimationFrame(() => {
      movingFloorplanNodeRefreshFrameRef.current = null
      setMovingFloorplanNodeRevision((current) => current + 1)
    })
  }, [])

  useEffect(
    () => () => {
      if (movingFloorplanNodeRefreshFrameRef.current !== null) {
        window.cancelAnimationFrame(movingFloorplanNodeRefreshFrameRef.current)
        movingFloorplanNodeRefreshFrameRef.current = null
      }
    },
    [],
  )

  const sitePolygonEntry = useMemo(() => {
    const polygonPoints = siteLivePolygon?.points ?? site?.polygon?.points
    if (!(site && polygonPoints)) {
      return null
    }

    const polygon = polygonPoints.map(([x, z]) =>
      worldToFloorplanLocalPoint(x, z, buildingPosition, buildingRotationY),
    )
    if (polygon.length < 3) {
      return null
    }

    return {
      site,
      polygon,
      points: formatPolygonPoints(polygon),
    }
  }, [buildingPosition, buildingRotationY, site, siteLivePolygon])
  const displaySitePolygon = useMemo(() => {
    if (!sitePolygonEntry) {
      return null
    }

    if (!(siteBoundaryDraft && siteBoundaryDraft.siteId === sitePolygonEntry.site.id)) {
      return sitePolygonEntry
    }

    const polygon = siteBoundaryDraft.polygon.map(toPoint2D)

    return {
      ...sitePolygonEntry,
      polygon,
      points: formatPolygonPoints(polygon),
    }
  }, [siteBoundaryDraft, sitePolygonEntry])
  const siteBoundaryWorldPolygon = useCallback(
    (polygon: WallPlanPoint[]) =>
      polygon.map((point) => {
        const worldPoint = floorplanLocalToWorldPoint(point, buildingPosition, buildingRotationY)
        return [worldPoint.x, worldPoint.z] as [number, number]
      }),
    [buildingPosition, buildingRotationY],
  )
  const setSiteBoundaryLivePreview = useCallback(
    (siteId: SiteNode['id'], polygon: WallPlanPoint[]) => {
      useLiveNodeOverrides.getState().set(siteId, {
        polygon: {
          type: 'polygon',
          points: siteBoundaryWorldPolygon(polygon),
        },
      })
    },
    [siteBoundaryWorldPolygon],
  )
  const clearSiteBoundaryLivePreview = useCallback((siteId: SiteNode['id']) => {
    useLiveNodeOverrides.getState().clearFields(siteId, ['polygon'])
  }, [])
  const movingOpeningType =
    movingNode?.type === 'door' || movingNode?.type === 'window' ? movingNode.type : null

  const visibleGuides = useMemo<GuideNode[]>(() => {
    if (!showGuides) {
      return []
    }

    return levelGuides.filter((guide) => guide.visible !== false)
  }, [levelGuides, showGuides])
  const guideById = useMemo(
    () => new Map(levelGuides.map((guide) => [guide.id, guide] as const)),
    [levelGuides],
  )
  const displayGuides = useMemo<GuideNode[]>(() => {
    if (!guideTransformDraft) {
      return visibleGuides
    }

    return visibleGuides.map((guide) =>
      guide.id === guideTransformDraft.guideId
        ? {
            ...guide,
            position: [
              guideTransformDraft.position[0],
              guide.position[1],
              guideTransformDraft.position[1],
            ] as [number, number, number],
            rotation: [guide.rotation[0], guideTransformDraft.rotation, guide.rotation[2]] as [
              number,
              number,
              number,
            ],
            scale: guideTransformDraft.scale,
          }
        : guide,
    )
  }, [guideTransformDraft, visibleGuides])
  const isGuideTraceVisible = displayGuides.some((guide) => guide.opacity > 0 && guide.scale > 0)
  const selectedGuideId =
    selectedReferenceId && guideById.has(selectedReferenceId as GuideNode['id'])
      ? (selectedReferenceId as GuideNode['id'])
      : null
  const selectedGuide = useMemo(
    () =>
      displayGuides.find((guide) => guide.id === selectedGuideId) ??
      (selectedGuideId ? (guideById.get(selectedGuideId) ?? null) : null),
    [displayGuides, guideById, selectedGuideId],
  )
  const calibratedMeasurementGuide = useMemo(() => {
    if (
      selectedGuide?.scaleReference &&
      selectedGuide.scaleReference.metersPerUnit > 0 &&
      selectedGuide.visible !== false
    ) {
      return selectedGuide
    }

    return (
      visibleGuides.find(
        (guide) => guide.scaleReference && guide.scaleReference.metersPerUnit > 0,
      ) ?? null
    )
  }, [selectedGuide, visibleGuides])
  const calibratedMetersPerUnit = calibratedMeasurementGuide?.scaleReference?.metersPerUnit ?? null
  const selectedGuideResolvedUrl = useResolvedAssetUrl(selectedGuide?.url ?? '')
  const selectedGuideDimensions = useGuideImageDimensions(selectedGuideResolvedUrl)
  const activeGuideInteractionGuideId = guideTransformDraft
    ? (guideInteractionRef.current?.guideId ?? null)
    : null
  const activeGuideInteractionMode = guideTransformDraft
    ? (guideInteractionRef.current?.mode ?? null)
    : null
  const guideRotationReadout = buildGuideRotationReadout(
    guideInteractionRef.current,
    guideTransformDraft,
  )
  const floorplanWalls = useMemo(() => walls.map(getFloorplanWall), [walls])
  const wallMiterData = useMemo(() => calculateLevelMiters(floorplanWalls), [floorplanWalls])
  const wallById = useMemo(() => new Map(walls.map((wall) => [wall.id, wall] as const)), [walls])
  const floorplanWallById = useMemo(
    () => new Map(floorplanWalls.map((wall) => [wall.id, wall] as const)),
    [floorplanWalls],
  )
  const displayWallById = useMemo(() => {
    if (!(wallEndpointDraft || wallCurveDraft)) {
      return wallById
    }

    const nextWallById = new Map(wallById)

    if (wallEndpointDraft) {
      for (const draftUpdate of getWallEndpointDraftUpdates(wallEndpointDraft)) {
        const wall = nextWallById.get(draftUpdate.id)
        if (!wall) {
          continue
        }

        nextWallById.set(
          wall.id,
          buildWallWithUpdatedEndpoints(wall, draftUpdate.start, draftUpdate.end),
        )
      }
    }

    if (wallCurveDraft) {
      const wall = nextWallById.get(wallCurveDraft.wallId)
      if (wall) {
        nextWallById.set(wall.id, { ...wall, curveOffset: wallCurveDraft.curveOffset })
      }
    }

    return nextWallById
  }, [wallById, wallCurveDraft, wallEndpointDraft])
  const displayFloorplanWallById = useMemo(() => {
    if (!(wallEndpointDraft || wallCurveDraft)) {
      return floorplanWallById
    }

    const nextFloorplanWallById = new Map(floorplanWallById)
    let hasPreviewWalls = false

    if (wallEndpointDraft) {
      for (const draftUpdate of getWallEndpointDraftUpdates(wallEndpointDraft)) {
        const previewWall = displayWallById.get(draftUpdate.id)
        if (!previewWall) {
          continue
        }

        nextFloorplanWallById.set(previewWall.id, getFloorplanWall(previewWall))
        hasPreviewWalls = true
      }
    }

    if (wallCurveDraft) {
      const previewWall = displayWallById.get(wallCurveDraft.wallId)
      if (previewWall) {
        nextFloorplanWallById.set(previewWall.id, getFloorplanWall(previewWall))
        hasPreviewWalls = true
      }
    }

    return hasPreviewWalls ? nextFloorplanWallById : floorplanWallById
  }, [displayWallById, floorplanWallById, wallCurveDraft, wallEndpointDraft])
  // Ceilings on the active level, projected to 2D polygons for hit-testing
  // ceiling-item placement clicks/moves. Committed ceilings render through
  // the registry; this memo is placement data, not a rendering fallback.
  const ceilingHitEntries = useMemo(
    () =>
      ceilings.map((ceiling) => ({
        ceiling,
        polygon: toFloorplanPolygon(ceiling.polygon),
        holes: (ceiling.holes ?? [])
          .map((hole) => toFloorplanPolygon(hole))
          .filter((hole) => hole.length >= 3),
      })),
    [ceilings],
  )
  const levelDescendantNodeById = useMemo(
    () => new Map(levelDescendantNodes.map((node) => [node.id, node] as const)),
    [levelDescendantNodes],
  )
  const floorplanItems = useMemo(
    () =>
      levelDescendantNodes.filter(
        (node): node is ItemNode =>
          node.type === 'item' &&
          node.visible !== false &&
          node.asset.category !== 'door' &&
          node.asset.category !== 'window',
      ),
    [levelDescendantNodes],
  )
  const floorplanStairs = useMemo(
    () =>
      levelDescendantNodes.filter(
        (node): node is StairNode => node.type === 'stair' && node.visible !== false,
      ),
    [levelDescendantNodes],
  )
  const referenceFloorLevel = useMemo(() => {
    if (!(showReferenceFloor && levelNode)) {
      return null
    }

    const lowerLevels = floorplanLevels
      .filter((floorLevel) => floorLevel.id !== levelNode.id && floorLevel.level < levelNode.level)
      .sort((a, b) => b.level - a.level)

    return lowerLevels[referenceFloorOffset - 1] ?? lowerLevels[0] ?? null
  }, [floorplanLevels, levelNode, referenceFloorOffset, showReferenceFloor])
  const referenceFloorDescendants = useStoreWhileShown(
    useScene,
    (state) => {
      if (!referenceFloorLevel) {
        return [] as AnyNode[]
      }

      return collectLevelDescendants(
        referenceFloorLevel,
        state.nodes as Record<string, AnyNode>,
      ).filter((node) => node.visible !== false)
    },
    isFloorplanOpen,
    shallow,
  )
  const referenceFloorData = useMemo<ReferenceFloorData | null>(() => {
    if (!referenceFloorLevel) {
      return null
    }

    const children = referenceFloorDescendants.filter(
      (node) => node.parentId === referenceFloorLevel.id,
    )
    const referenceWalls = children.filter((node): node is WallNode => node.type === 'wall')
    const referenceFences = children.filter((node): node is FenceNode => node.type === 'fence')
    const referenceColumns = children.filter((node): node is ColumnNode => node.type === 'column')
    const referenceSlabs = children.filter((node): node is SlabNode => node.type === 'slab')
    const referenceCeilings = children.filter(
      (node): node is CeilingNode => node.type === 'ceiling',
    )
    const referenceDescendants = referenceFloorDescendants
    const referenceDescendantById = new Map(referenceDescendants.map((node) => [node.id, node]))

    const referenceFloorplanWalls = referenceWalls.map(getFloorplanWall)
    const referenceWallMiterData = calculateLevelMiters(referenceFloorplanWalls)
    const referenceFloorplanWallById = new Map(
      referenceFloorplanWalls.map((wall) => [wall.id, wall] as const),
    )

    const wallPolygons = referenceWalls.map((wall) => {
      const floorplanWall = referenceFloorplanWallById.get(wall.id) ?? getFloorplanWall(wall)
      const polygon = getWallPlanFootprint(floorplanWall, referenceWallMiterData)

      return {
        points: formatPolygonPoints(polygon),
        polygon,
        wall,
      }
    })

    const openingPolygons = referenceDescendants.flatMap((node) => {
      if (!(node.type === 'door' || node.type === 'window')) {
        return []
      }

      const wall = referenceFloorplanWallById.get(node.parentId as WallNode['id'])
      if (!wall) {
        return []
      }

      const polygon = getOpeningFootprint(wall, node)
      return [
        {
          opening: node,
          points: formatPolygonPoints(polygon),
          polygon,
        },
      ]
    })

    const slabPolygons = referenceSlabs.flatMap((slab) => {
      const polygon = toFloorplanPolygon(slab.polygon)
      if (polygon.length < 3) {
        return []
      }

      const holes = (slab.holes ?? [])
        .map((hole) => toFloorplanPolygon(hole))
        .filter((hole) => hole.length >= 3)
      const visualPolygon = toFloorplanPolygon(
        getRenderableSlabPolygon(slab, {
          walls: referenceWalls,
          siblingSlabs: referenceSlabs.filter((other) => other.id !== slab.id),
        }),
      )
      const visualHoles = holes

      return [
        {
          slab,
          polygon,
          holes,
          visualPolygon,
          visualHoles,
          path: formatPolygonPath(visualPolygon, visualHoles),
        },
      ]
    })

    const ceilingPolygons = referenceCeilings.flatMap((ceiling) => {
      const polygon = toFloorplanPolygon(ceiling.polygon)
      if (polygon.length < 3) {
        return []
      }

      const holes = (ceiling.holes ?? [])
        .map((hole) => toFloorplanPolygon(hole))
        .filter((hole) => hole.length >= 3)

      return [
        {
          ceiling,
          polygon,
          holes,
          path: formatPolygonPath(polygon, holes),
        },
      ]
    })

    const fenceEntries = referenceFences.flatMap((fence) => {
      const centerline = isCurvedWall(fence)
        ? sampleWallCenterline(fence, 24)
        : [
            { x: fence.start[0], y: fence.start[1] },
            { x: fence.end[0], y: fence.end[1] },
          ]
      const path = buildSvgPolylinePath(centerline)
      if (!path) {
        return []
      }

      return [{ fence, centerline, markerFrames: [], path }]
    })

    const columnEntries = referenceColumns.flatMap((column) => {
      const polygon = getColumnPlanFootprint(column)
      if (polygon.length < 3) {
        return []
      }

      return [
        {
          column,
          points: formatPolygonPoints(polygon),
          polygon,
        },
      ]
    })

    // Render reference-floor stairs and roofs through the SAME registry
    // builders the active level uses (`def.floorplan` → `buildStairFloorplan`
    // / `buildRoofFloorplan`), so the symbol is pixel-identical to a stair /
    // roof on the current floor. These are the only registry-driven kinds
    // the legacy reference layer doesn't already collect manually.
    // `viewState` is omitted so each builder emits its unselected appearance
    // (no selection chrome / resize handles). Both the reference layer and
    // the registry renderer draw in the same plan-meter space
    // (`toSvgX`/`toSvgY` are identity), so the geometry composes directly.
    const registryEntries = referenceDescendants.flatMap<ReferenceFloorRegistryEntry>((node) => {
      if (!REFERENCE_REGISTRY_KINDS.has(node.type)) {
        return []
      }

      const builder = nodeRegistry.get(node.type)?.floorplan
      if (!builder) {
        return []
      }

      // Each builder walks its own segment children (stair-segment /
      // roof-segment) and filters by type. Pass them in stored `children`
      // order — stair-segment transforms are cumulative, so order matters.
      const childIds = (node as { children?: AnyNodeId[] }).children ?? []
      const children = childIds.flatMap((childId) => {
        const child = referenceDescendantById.get(childId)
        return child ? [child] : []
      })
      const ctx: GeometryContext = {
        resolve: (rid) => referenceDescendantById.get(rid) as never,
        children,
        siblings: [],
        parent: referenceFloorLevel,
        viewState: undefined,
        sceneNodes: useScene.getState().nodes,
      }
      const geometry = builder(node, ctx)
      if (!geometry) {
        return []
      }

      return [{ geometry, node }]
    })

    const transformCache = new Map<string, SharedFloorplanNodeTransform | null>()
    const itemEntries = referenceDescendants.flatMap((node) => {
      if (
        !(
          node.type === 'item' &&
          node.asset.category !== 'door' &&
          node.asset.category !== 'window'
        )
      ) {
        return []
      }

      const entry = buildFloorplanItemEntry(node, referenceDescendantById, transformCache)
      if (!entry) {
        return []
      }

      return [
        {
          dimensionPolygon: entry.dimensionPolygon,
          item: entry.item,
          points: formatPolygonPoints(entry.polygon),
          polygon: entry.polygon,
          usesRealMesh: entry.usesRealMesh,
          center: entry.center,
          rotation: entry.rotation,
          width: entry.width,
          depth: entry.depth,
        },
      ]
    })

    return {
      ceilingPolygons,
      columnEntries,
      fenceEntries,
      itemEntries,
      openingPolygons,
      registryEntries,
      slabPolygons,
      wallPolygons,
    }
  }, [referenceFloorDescendants, referenceFloorLevel])
  const slabById = useMemo(() => new Map(slabs.map((slab) => [slab.id, slab] as const)), [slabs])
  const zoneById = useMemo(() => new Map(zones.map((zone) => [zone.id, zone] as const)), [zones])
  const ceilingById = useMemo(
    () => new Map(ceilings.map((ceiling) => [ceiling.id, ceiling] as const)),
    [ceilings],
  )

  const isSiteEditActive = phase === 'site'
  const isWallBuildActive = mode === 'build' && tool === 'wall'
  const isSlabBuildActive = mode === 'build' && tool === 'slab'
  const isCeilingBuildActive = mode === 'build' && tool === 'ceiling'
  const isZoneBuildActive = mode === 'build' && tool === 'zone'
  const isDoorBuildActive = mode === 'build' && tool === 'door'
  const isWindowBuildActive = mode === 'build' && tool === 'window'
  const isPolygonBuildActive = isSlabBuildActive || isZoneBuildActive
  const isPolygonDraftBuildActive = isPolygonBuildActive || isCeilingBuildActive
  const isOpeningBuildActive = isDoorBuildActive || isWindowBuildActive
  const isOpeningMoveActive = movingOpeningType !== null
  const isOpeningPlacementActive = isOpeningBuildActive || isOpeningMoveActive
  const isFenceBuildActive = mode === 'build' && tool === 'fence'
  const fenceContinuation = useEditor((state) => state.continuationByContext.fence)
  const isRoofBuildActive = mode === 'build' && tool === 'roof'
  const isStairBuildActive = mode === 'build' && tool === 'stair'
  const isStairMoveActive = movingNode?.type === 'stair'
  const isRoofMoveActive = movingNode?.type === 'roof' || movingNode?.type === 'roof-segment'
  const isSlabMoveActive = movingNode?.type === 'slab'
  const isCeilingMoveActive = movingNode?.type === 'ceiling'
  const isFenceMoveActive = movingNode?.type === 'fence'
  const isWallMoveActive = movingNode?.type === 'wall'
  const isSpawnMoveActive = movingNode?.type === 'spawn'
  const isElevatorMoveActive = movingNode?.type === 'elevator'
  const isWallCurveActive = isCurveReshape && reshapingNode?.type === 'wall'
  const isFenceCurveActive = isCurveReshape && reshapingNode?.type === 'fence'
  const isFenceEndpointMoveActive = endpointReshape !== null && reshapingNode?.type === 'fence'
  const isItemPlacementPreviewActive =
    (mode === 'build' && tool === 'item') || movingNode?.type === 'item'
  const isFloorItemBuildActive = mode === 'build' && tool === 'item' && !selectedItem?.attachTo
  const isFloorItemMoveActive = movingNode?.type === 'item' && !movingNode.asset.attachTo
  // Ceiling-attached items (lights, fans). The 3D viewer drives these via
  // `ceiling:enter/move/click` raycast events on the ceiling mesh; the 2D
  // floor plan has no such mesh, so we synthesise the same events when the
  // cursor is over a ceiling polygon. Without this the placement system
  // never transitions out of `surface: 'floor'` and the draft sits at floor
  // height while the 2D cursor moves freely — what the user perceived as
  // "2D and 3D positions are out of sync".
  const isCeilingItemBuildActive =
    mode === 'build' && tool === 'item' && selectedItem?.attachTo === 'ceiling'
  const isCeilingItemMoveActive =
    movingNode?.type === 'item' && movingNode.asset.attachTo === 'ceiling'
  const isCeilingItemPlacementActive = isCeilingItemBuildActive || isCeilingItemMoveActive
  // Any registry-driven kind whose tool is currently active. Lets the floor
  // plan emit `grid:click` / `grid:move` events to that kind's placement tool
  // (shelf today; future Phase 5 kinds the moment they register a `tool`).
  // Independent of whether the kind has a `def.floorplan` builder — placement
  // works as long as the kind's tool subscribes to the emitter.
  const isRegistryToolBuildActive = mode === 'build' && tool != null && nodeRegistry.has(tool)
  const isFloorplanGridInteractionActive =
    isFenceBuildActive ||
    isRoofBuildActive ||
    isCeilingBuildActive ||
    isStairBuildActive ||
    isStairMoveActive ||
    isRoofMoveActive ||
    isSlabMoveActive ||
    isCeilingMoveActive ||
    isFenceMoveActive ||
    isWallMoveActive ||
    isSpawnMoveActive ||
    isElevatorMoveActive ||
    isWallCurveActive ||
    isFenceCurveActive ||
    isFenceEndpointMoveActive ||
    isFloorItemBuildActive ||
    isFloorItemMoveActive ||
    isRegistryToolBuildActive
  const floorplanOpeningLocalY = useMemo(() => {
    if (movingNode?.type === 'door' || movingNode?.type === 'window') {
      return snapToHalf(movingNode.position[1])
    }

    if (isWindowBuildActive) {
      // Floorplan is top-down, so new windows need an explicit wall-local height.
      return snapToHalf(FLOORPLAN_DEFAULT_WINDOW_LOCAL_Y)
    }

    return 0
  }, [isWindowBuildActive, movingNode])
  // Float the faithful door/window symbol at the cursor while it isn't over a
  // wall (the off-wall placement ghost), by publishing a transient opening on a
  // synthetic wall to `usePlacementPreview` — `FloorplanPlacementPreviewLayer`
  // renders it through the real `def.floorplan` builder (swing arc / panes), so
  // it reads as a real door/window, not a bare rectangle. Off any wall there's
  // no orientation to inherit, so the synthetic wall runs along plan-X.
  const showOpeningGhost = useCallback(
    (planPoint: WallPlanPoint) => {
      const isDoor = movingOpeningType === 'door' || (isDoorBuildActive && !movingOpeningType)
      // Synthetic wall centred at the cursor; the opening sits at its midpoint.
      const half =
        (isDoor
          ? movingNode?.type === 'door'
            ? movingNode.width
            : 0.9
          : movingNode?.type === 'window'
            ? movingNode.width
            : 1.5) /
          2 +
        0.5
      const wall = WallNodeSchema.parse({
        start: [planPoint[0] - half, planPoint[1]],
        end: [planPoint[0] + half, planPoint[1]],
        thickness: 0.1,
      })
      // Clone the moving opening (carries width / type / hinge / swing) onto the
      // synthetic wall, or parse a default for build mode. position[0] = the
      // along-wall midpoint so the symbol centres on the cursor.
      const base =
        movingNode?.type === 'door' || movingNode?.type === 'window'
          ? { ...movingNode }
          : isDoor
            ? DoorNodeSchema.parse({})
            : WindowNodeSchema.parse({})
      const ghost = {
        ...base,
        parentId: wall.id,
        wallId: wall.id,
        roofSegmentId: undefined,
        roofFace: undefined,
        position: [half, floorplanOpeningLocalY, 0] as [number, number, number],
        rotation: [0, 0, 0] as [number, number, number],
      } as AnyNode
      usePlacementPreview.getState().set(ghost, wall)
    },
    [floorplanOpeningLocalY, isDoorBuildActive, movingNode, movingOpeningType],
  )
  // Drop the floating opening ghost whenever opening placement ends (commit,
  // tool change, mode switch, cancel) or the active level changes, so a stale
  // ghost never lingers on the wrong level.
  useEffect(() => {
    if (!isOpeningPlacementActive) usePlacementPreview.getState().clear()
  }, [isOpeningPlacementActive])
  // biome-ignore lint/correctness/useExhaustiveDependencies: `levelId` is an intentional re-run trigger; the effect drops the placement ghost when the active level changes.
  useEffect(() => {
    usePlacementPreview.getState().clear()
  }, [levelId])
  const isMarqueeSelectionToolActive =
    mode === 'select' &&
    floorplanSelectionTool === 'marquee' &&
    !movingNode &&
    !isFenceEndpointMoveActive
  const isScreenSelectionToolActive =
    mode === 'select' &&
    floorplanSelectionTool === 'click' &&
    phase === 'building' &&
    !movingNode &&
    !isFenceEndpointMoveActive &&
    !referenceScaleDraft &&
    !pendingReferenceScale
  const isDeleteMode = mode === 'delete' && !movingNode
  const canSelectElementFloorplanGeometry =
    mode === 'select' &&
    floorplanSelectionTool === 'click' &&
    !movingNode &&
    !isFenceEndpointMoveActive
  const canInteractElementFloorplanGeometry = isDeleteMode || canSelectElementFloorplanGeometry
  const canInteractFloorplanSlabs = isDeleteMode || canSelectElementFloorplanGeometry
  const canInteractWithGuides =
    showGuides &&
    canSelectElementFloorplanGeometry &&
    !referenceScaleDraft &&
    !pendingReferenceScale
  const canSelectFloorplanZones =
    mode === 'select' &&
    floorplanSelectionTool === 'click' &&
    !movingNode &&
    !isFenceEndpointMoveActive
  const visibleSitePolygon = displaySitePolygon
  const canUseSiteBoundaryVertexHandles =
    visibleSitePolygon !== null && siteBoundaryHandlesEnabled({ mode, phase })
  const isSiteBoundaryHighlighted = isSiteEditActive || siteVertexDragState !== null
  const shouldShowSiteEdgeLabels =
    Boolean(visibleSitePolygon) &&
    activeHandleDrag?.nodeId === visibleSitePolygon?.site.id &&
    activeHandleDrag?.label === SITE_BOUNDARY_DRAG_LABEL
  const selectedIdSet = useMemo(() => new Set(selectedIds), [selectedIds])
  const highlightedFloorplanIdSet = useMemo(
    () => new Set([...selectedIds, ...previewSelectedIds]),
    [previewSelectedIds, selectedIds],
  )
  const siteVertexHandles = useMemo(() => {
    if (!(canUseSiteBoundaryVertexHandles && visibleSitePolygon)) {
      return []
    }

    return visibleSitePolygon.polygon.map((point, vertexIndex) => ({
      nodeId: visibleSitePolygon.site.id,
      vertexIndex,
      point: toWallPlanPoint(point),
      isActive:
        siteVertexDragState?.siteId === visibleSitePolygon.site.id &&
        siteVertexDragState.vertexIndex === vertexIndex,
    }))
  }, [canUseSiteBoundaryVertexHandles, siteVertexDragState, visibleSitePolygon])
  const siteEdgeHandles = useMemo(() => {
    if (!(canUseSiteBoundaryVertexHandles && visibleSitePolygon && !siteVertexDragState)) {
      return []
    }

    return visibleSitePolygon.polygon.map((point, edgeIndex, polygon) => {
      const nextPoint = polygon[(edgeIndex + 1) % polygon.length]
      return {
        nodeId: visibleSitePolygon.site.id,
        edgeIndex,
        start: toWallPlanPoint(point),
        end: toWallPlanPoint(nextPoint ?? point),
      }
    })
  }, [canUseSiteBoundaryVertexHandles, siteVertexDragState, visibleSitePolygon])
  const siteMidpointHandles = useMemo(() => {
    if (!(canUseSiteBoundaryVertexHandles && visibleSitePolygon && !siteVertexDragState)) {
      return []
    }

    return visibleSitePolygon.polygon.map((point, edgeIndex, polygon) => {
      const nextPoint = polygon[(edgeIndex + 1) % polygon.length]
      return {
        nodeId: visibleSitePolygon.site.id,
        edgeIndex,
        point: [
          (point.x + (nextPoint?.x ?? point.x)) / 2,
          (point.y + (nextPoint?.y ?? point.y)) / 2,
        ] as WallPlanPoint,
      }
    })
  }, [canUseSiteBoundaryVertexHandles, siteVertexDragState, visibleSitePolygon])

  // The live wall / fence / roof draft preview (polygon + fence segment + wall
  // measurement) moved into `FloorplanLinearDraftLayer`, which reads the per-
  // move END points from the draft store so it re-renders per move without
  // re-rendering this panel.
  const activePolygonDraftPoints = useMemo(() => {
    if (isCeilingBuildActive) {
      return ceilingDraftPoints
    }

    if (isZoneBuildActive) {
      return zoneDraftPoints
    }

    if (isSlabBuildActive) {
      return slabDraftPoints
    }

    return [] as WallPlanPoint[]
  }, [
    ceilingDraftPoints,
    isCeilingBuildActive,
    isSlabBuildActive,
    isZoneBuildActive,
    slabDraftPoints,
    zoneDraftPoints,
  ])
  const activePolygonDraftType = isCeilingBuildActive
    ? 'ceiling'
    : isZoneBuildActive
      ? 'zone'
      : isSlabBuildActive
        ? 'slab'
        : null
  useEffect(() => {
    useFloorplanDraftPreview
      .getState()
      .setPolygonDraft(activePolygonDraftType, activePolygonDraftPoints)
  }, [activePolygonDraftPoints, activePolygonDraftType])
  // The cursor-following polygon-draft preview (slab / zone / ceiling) moved into
  // `FloorplanDraftCursorLayer`, which reads the live cursor from the draft store
  // so it re-renders per move without re-rendering this panel.

  const svgAspectRatio = surfaceSize.width / surfaceSize.height || 1
  const applyFloorplanViewportImperatively = useCallback(
    (nextViewport: FloorplanViewport) => {
      const nextHeight = nextViewport.width / svgAspectRatio
      const nextMinX = nextViewport.centerX - nextViewport.width / 2
      const nextMinY = nextViewport.centerY - nextHeight / 2
      const nextViewBox = {
        minX: nextMinX,
        minY: nextMinY,
        width: nextViewport.width,
        height: nextHeight,
      }
      const nextPaintViewBox = getFloorplanRotationOverscanViewBox(nextViewBox)
      floorplanImperativeViewBoxRef.current = nextViewBox
      hasUserAdjustedViewportRef.current = true
      latestViewportRef.current = nextViewport
      svgRef.current?.setAttribute(
        'viewBox',
        `${nextMinX} ${nextMinY} ${nextViewport.width} ${nextHeight}`,
      )
      const background = floorplanBackgroundRef.current
      if (background) {
        background.setAttribute('x', String(nextPaintViewBox.minX))
        background.setAttribute('y', String(nextPaintViewBox.minY))
        background.setAttribute('width', String(nextPaintViewBox.width))
        background.setAttribute('height', String(nextPaintViewBox.height))
      }
    },
    [svgAspectRatio],
  )

  const fittedViewport = useMemo(() => {
    let minX = Number.POSITIVE_INFINITY
    let maxX = Number.NEGATIVE_INFINITY
    let minY = Number.POSITIVE_INFINITY
    let maxY = Number.NEGATIVE_INFINITY

    for (const point of visibleSitePolygon?.polygon ?? []) {
      const svgPoint = rotateSvgPoint(toSvgPoint(point), floorplanSceneRotationDeg)
      minX = Math.min(minX, svgPoint.x)
      maxX = Math.max(maxX, svgPoint.x)
      minY = Math.min(minY, svgPoint.y)
      maxY = Math.max(maxY, svgPoint.y)
    }

    // Fold in the DOM-measured bbox of the registry-driven scene. `getBBox`
    // returns coords in the rotation group's pre-transform space, so we
    // rotate the four corners to land in viewBox coords before bbox'ing.
    if (measuredSceneBBox && measuredSceneBBox.width >= 0 && measuredSceneBBox.height >= 0) {
      const { x, y, width: w, height: h } = measuredSceneBBox
      const corners = [
        rotateSvgPoint({ x, y }, floorplanSceneRotationDeg),
        rotateSvgPoint({ x: x + w, y }, floorplanSceneRotationDeg),
        rotateSvgPoint({ x, y: y + h }, floorplanSceneRotationDeg),
        rotateSvgPoint({ x: x + w, y: y + h }, floorplanSceneRotationDeg),
      ]
      for (const corner of corners) {
        minX = Math.min(minX, corner.x)
        maxX = Math.max(maxX, corner.x)
        minY = Math.min(minY, corner.y)
        maxY = Math.max(maxY, corner.y)
      }
    }

    if (!Number.isFinite(minX) || !Number.isFinite(minY)) {
      return {
        centerX: 0,
        centerY: 0,
        width: Math.max(FALLBACK_VIEW_SIZE, FALLBACK_VIEW_SIZE * svgAspectRatio),
      }
    }

    const rawWidth = maxX - minX
    const rawHeight = maxY - minY
    const paddedWidth = rawWidth + FLOORPLAN_PADDING * 2
    const paddedHeight = rawHeight + FLOORPLAN_PADDING * 2
    const width = Math.max(FALLBACK_VIEW_SIZE, paddedWidth, paddedHeight * svgAspectRatio)
    const centerX = (minX + maxX) / 2
    const centerY = (minY + maxY) / 2

    return {
      centerX,
      centerY,
      width,
    }
  }, [floorplanSceneRotationDeg, measuredSceneBBox, svgAspectRatio, visibleSitePolygon])
  latestFittedViewportRef.current = fittedViewport

  // Measure the content-only subtree after its geometry settles. ViewBox-only
  // navigation does not change these bounds and must not force `getBBox()` on
  // every animation frame.
  // biome-ignore lint/correctness/useExhaustiveDependencies: visibility remounts the observed SVG subtree.
  useLayoutEffect(() => {
    const el = floorplanContentRef.current
    if (!el) return
    let scheduledFrame: number | null = null
    let mutationVersion = 0
    let observedVersion = 0
    const measure = () => {
      let bbox: { x: number; y: number; width: number; height: number }
      try {
        const measured = el.getBBox()
        bbox = {
          x: measured.x,
          y: measured.y,
          width: measured.width,
          height: measured.height,
        }
      } catch {
        return
      }
      if (bbox.width <= 0 && bbox.height <= 0) return
      setMeasuredSceneBBox((prev) => {
        if (
          prev &&
          prev.x === bbox.x &&
          prev.y === bbox.y &&
          prev.width === bbox.width &&
          prev.height === bbox.height
        ) {
          return prev
        }
        return bbox
      })
    }
    const flushWhenSettled = () => {
      if (observedVersion !== mutationVersion) {
        observedVersion = mutationVersion
        scheduledFrame = requestAnimationFrame(flushWhenSettled)
        return
      }
      scheduledFrame = null
      measure()
    }
    const observer = new MutationObserver(() => {
      mutationVersion += 1
      if (scheduledFrame !== null) return
      observedVersion = mutationVersion - 1
      scheduledFrame = requestAnimationFrame(flushWhenSettled)
    })

    measure()
    observer.observe(el, {
      attributes: true,
      characterData: true,
      childList: true,
      subtree: true,
    })
    return () => {
      observer.disconnect()
      if (scheduledFrame !== null) cancelAnimationFrame(scheduledFrame)
    }
  }, [isFloorplanOpen])

  const applyFloorplanNavigationState = useCallback(
    (nextViewport: FloorplanViewport, userRotationDeg: number) => {
      hasUserAdjustedViewportRef.current = true
      latestFloorplanUserRotationDegRef.current = userRotationDeg
      latestViewportRef.current = nextViewport
      setFloorplanUserRotationDeg((current) =>
        current === userRotationDeg ? current : userRotationDeg,
      )
      setViewport((current) =>
        floorplanViewportEquals(current, nextViewport) ? current : nextViewport,
      )
    },
    [],
  )

  const applyFloorplanNavigationSyncPresentation = useCallback(
    (pose: NavigationSyncPose) => {
      const currentViewport = latestViewportRef.current ?? latestFittedViewportRef.current
      const svg = svgRef.current
      if (!(currentViewport && svg)) return

      let presentationState = floorplanNavigationSyncPresentationRef.current
      if (!presentationState) {
        const initialUserRotationDeg = latestFloorplanUserRotationDegRef.current
        const initialSceneRotationDeg =
          FLOORPLAN_VIEW_ROTATION_DEG + initialUserRotationDeg - buildingRotationDeg
        presentationState = {
          initialUserRotationDeg,
          initialSceneRotationDeg,
          latestUserRotationDeg: initialUserRotationDeg,
          latestSceneRotationDeg: initialSceneRotationDeg,
          latestViewport: currentViewport,
          svg,
          svgStyle: {
            transform: svg.style.transform,
            transformOrigin: svg.style.transformOrigin,
            willChange: svg.style.willChange,
          },
        }
        floorplanNavigationSyncPresentationRef.current = presentationState
        floorplanViewportInteractionInProgressRef.current = true
        svg.style.transformOrigin = 'center'
        svg.style.willChange = 'transform'
      }

      const nextUserRotationDeg = floorplanRotationFromCameraAzimuth(
        pose.azimuth,
        presentationState.latestUserRotationDeg,
      )
      const localCenter = worldToFloorplanLocalPoint(
        pose.target[0],
        pose.target[2],
        buildingPosition,
        buildingRotationY,
      )
      const nextWidth = resolveFloorplanViewWidth(
        pose.viewWidth,
        currentViewport.width,
        latestFittedViewportRef.current,
        false,
      )
      const nextSceneRotationDeg =
        FLOORPLAN_VIEW_ROTATION_DEG + nextUserRotationDeg - buildingRotationDeg
      const nextCenterSvg = rotateSvgPoint(localCenter, nextSceneRotationDeg)
      const nextViewport = {
        centerX: nextCenterSvg.x,
        centerY: nextCenterSvg.y,
        width: nextWidth,
      }
      const presentationCenterSvg = rotateSvgPoint(
        localCenter,
        presentationState.initialSceneRotationDeg,
      )

      applyFloorplanViewportImperatively({
        centerX: presentationCenterSvg.x,
        centerY: presentationCenterSvg.y,
        width: nextWidth,
      })
      svg.style.transform = `rotate(${
        nextUserRotationDeg - presentationState.initialUserRotationDeg
      }deg)`
      latestFloorplanUserRotationDegRef.current = nextUserRotationDeg
      latestViewportRef.current = nextViewport
      presentationState.latestUserRotationDeg = nextUserRotationDeg
      presentationState.latestSceneRotationDeg = nextSceneRotationDeg
      presentationState.latestViewport = nextViewport
    },
    [applyFloorplanViewportImperatively, buildingPosition, buildingRotationDeg, buildingRotationY],
  )

  const commitFloorplanNavigationSyncPresentation = useCallback(
    (_pose: NavigationSyncPose) => {
      const presentationState = floorplanNavigationSyncPresentationRef.current
      if (!presentationState) return

      applyFloorplanViewportImperatively(presentationState.latestViewport)
      const scene = floorplanSceneRef.current
      if (scene) {
        if (presentationState.latestSceneRotationDeg === 0) {
          scene.removeAttribute('transform')
        } else {
          scene.setAttribute('transform', `rotate(${presentationState.latestSceneRotationDeg})`)
        }
      }
      restoreFloorplanNavigationSyncPresentation(presentationState)
      floorplanNavigationSyncPresentationRef.current = null
      floorplanViewportInteractionInProgressRef.current = false
      floorplanImperativeViewBoxRef.current = null
      setFloorplanUserRotationDeg((current) =>
        current === presentationState.latestUserRotationDeg
          ? current
          : presentationState.latestUserRotationDeg,
      )
      setViewport((current) =>
        floorplanViewportEquals(current, presentationState.latestViewport)
          ? current
          : presentationState.latestViewport,
      )
    },
    [applyFloorplanViewportImperatively],
  )

  applyFloorplanNavigationSyncPresentationRef.current = applyFloorplanNavigationSyncPresentation
  commitFloorplanNavigationSyncPresentationRef.current = commitFloorplanNavigationSyncPresentation
  if (!floorplanNavigationSyncSchedulerRef.current) {
    floorplanNavigationSyncSchedulerRef.current = createFloorplanNavigationSyncScheduler({
      applyPresentation: (pose: NavigationSyncPose) =>
        applyFloorplanNavigationSyncPresentationRef.current(pose),
      commit: (pose: NavigationSyncPose) =>
        commitFloorplanNavigationSyncPresentationRef.current(pose),
    })
  }
  const floorplanNavigationSyncScheduler = floorplanNavigationSyncSchedulerRef.current
  const discardFloorplanNavigationSyncPresentation = useCallback(() => {
    floorplanNavigationSyncScheduler.discard()
    const presentationState = floorplanNavigationSyncPresentationRef.current
    if (presentationState) {
      restoreFloorplanNavigationSyncPresentation(presentationState)
      floorplanNavigationSyncPresentationRef.current = null
    }
    floorplanViewportInteractionInProgressRef.current = false
    floorplanImperativeViewBoxRef.current = null
  }, [floorplanNavigationSyncScheduler])

  const stopFloorplanViewAnimation = useCallback(() => {
    if (floorplanViewAnimationFrameRef.current !== null) {
      window.cancelAnimationFrame(floorplanViewAnimationFrameRef.current)
      floorplanViewAnimationFrameRef.current = null
    }
    floorplanViewAnimationTargetRef.current = null
  }, [])

  const animateFloorplanNavigationState = useCallback(
    (nextViewport: FloorplanViewport, userRotationDeg: number) => {
      floorplanViewAnimationTargetRef.current = {
        viewport: nextViewport,
        userRotationDeg,
        lastTimestamp: floorplanViewAnimationTargetRef.current?.lastTimestamp ?? null,
      }

      if (floorplanViewAnimationFrameRef.current !== null) {
        return
      }

      const step = (timestamp: number) => {
        const target = floorplanViewAnimationTargetRef.current
        if (!target) {
          floorplanViewAnimationFrameRef.current = null
          return
        }

        const currentViewport = latestViewportRef.current ?? target.viewport
        const currentRotationDeg = latestFloorplanUserRotationDegRef.current
        const deltaMs = target.lastTimestamp === null ? 16.67 : timestamp - target.lastTimestamp
        target.lastTimestamp = timestamp
        const alpha = 1 - Math.exp(-deltaMs / FLOORPLAN_VIEW_ANIMATION_TIME_CONSTANT_MS)
        const targetRotationDeg = nearestEquivalentDegrees(
          target.userRotationDeg,
          currentRotationDeg,
        )
        const nextRotationDeg =
          currentRotationDeg + (targetRotationDeg - currentRotationDeg) * alpha
        const animatedViewport = {
          centerX:
            currentViewport.centerX + (target.viewport.centerX - currentViewport.centerX) * alpha,
          centerY:
            currentViewport.centerY + (target.viewport.centerY - currentViewport.centerY) * alpha,
          width: currentViewport.width + (target.viewport.width - currentViewport.width) * alpha,
        }

        const isComplete =
          floorplanViewportWithinEpsilon(
            animatedViewport,
            target.viewport,
            FLOORPLAN_VIEW_ANIMATION_EPSILON,
          ) &&
          Math.abs(targetRotationDeg - nextRotationDeg) < FLOORPLAN_ROTATION_ANIMATION_EPSILON_DEG

        if (isComplete) {
          applyFloorplanNavigationState(target.viewport, targetRotationDeg)
          floorplanViewAnimationTargetRef.current = null
          floorplanViewAnimationFrameRef.current = null
          return
        }

        applyFloorplanNavigationState(animatedViewport, nextRotationDeg)
        floorplanViewAnimationFrameRef.current = window.requestAnimationFrame(step)
      }

      floorplanViewAnimationFrameRef.current = window.requestAnimationFrame(step)
    },
    [applyFloorplanNavigationState],
  )

  const applyFloorplanNavigationView = useCallback(
    (
      localCenter: SvgPoint,
      userRotationDeg: number,
      viewWidth?: number,
      options?: FloorplanNavigationViewOptions,
    ) => {
      const currentViewport = latestViewportRef.current ?? latestFittedViewportRef.current
      if (!currentViewport) {
        return
      }

      const nextSceneRotationDeg =
        FLOORPLAN_VIEW_ROTATION_DEG + userRotationDeg - buildingRotationDeg
      const centerSvg = rotateSvgPoint(localCenter, nextSceneRotationDeg)
      const fitted = latestFittedViewportRef.current
      const nextWidth = resolveFloorplanViewWidth(
        viewWidth ?? currentViewport.width,
        currentViewport.width,
        fitted,
        options?.clampViewWidth !== false,
      )

      const nextViewport = {
        centerX: centerSvg.x,
        centerY: centerSvg.y,
        width: nextWidth,
      }

      if (options?.smooth) {
        animateFloorplanNavigationState(nextViewport, userRotationDeg)
      } else {
        stopFloorplanViewAnimation()
        applyFloorplanNavigationState(nextViewport, userRotationDeg)
      }
    },
    [
      animateFloorplanNavigationState,
      applyFloorplanNavigationState,
      buildingRotationDeg,
      stopFloorplanViewAnimation,
    ],
  )

  const smoothFloorplanNavigationView = useCallback(
    (localCenter: SvgPoint, userRotationDeg: number, viewWidth?: number) => {
      applyFloorplanNavigationView(localCenter, userRotationDeg, viewWidth, { smooth: true })
    },
    [applyFloorplanNavigationView],
  )

  useEffect(() => {
    return () => {
      stopFloorplanViewAnimation()
    }
  }, [stopFloorplanViewAnimation])

  const syncFloorplanViewportToNavigationPose = useCallback(
    (pose: NavigationSyncPose) => {
      // The transient camera stream owns refs + imperative SVG presentation.
      // React state is committed only by the scheduler after the stream settles.
      if (!isFloorplanOpenRef.current) {
        return
      }
      const localNavigationInProgress =
        floorplanViewportInteractionInProgressRef.current &&
        floorplanNavigationSyncPresentationRef.current === null
      if (!canApplyFloorplanNavigationSync(localNavigationInProgress)) {
        return
      }
      floorplanNavigationSyncScheduler.update(pose)
    },
    [floorplanNavigationSyncScheduler],
  )

  useEffect(() => {
    if (!isFloorplanOpen) return

    const pose = latestNavigationSyncPoseRef.current
    if (!pose) {
      return
    }

    latestNavigationSyncPoseRef.current = pose
    if (pose.source === '3d') {
      syncFloorplanViewportToNavigationPose(pose)
    }
  }, [syncFloorplanViewportToNavigationPose, isFloorplanOpen])

  useEffect(() => {
    if (isFloorplanOpen) return
    discardFloorplanNavigationSyncPresentation()
  }, [discardFloorplanNavigationSyncPresentation, isFloorplanOpen])

  useEffect(
    () => () => {
      discardFloorplanNavigationSyncPresentation()
    },
    [discardFloorplanNavigationSyncPresentation],
  )

  const cancelHiddenCompassAnimation = useCallback(() => {
    if (hiddenCompassAnimationRef.current !== null) {
      cancelAnimationFrame(hiddenCompassAnimationRef.current)
      hiddenCompassAnimationRef.current = null
    }
  }, [])

  // Align-north while the panel is hidden publishes one 2D pose through the
  // generic camera bridge. Camera application suppresses its own pose stream,
  // so the needle animates itself with the same time constant.
  const animateHiddenCompassNeedle = useCallback(
    (targetDeg: number) => {
      cancelHiddenCompassAnimation()
      let last = performance.now()
      const tick = (now: number) => {
        hiddenCompassAnimationRef.current = null
        if (isFloorplanOpenRef.current) {
          return
        }
        const deltaMs = now - last
        last = now
        const currentDeg = latestFloorplanUserRotationDegRef.current
        const decay = Math.exp(-deltaMs / FLOORPLAN_VIEW_ANIMATION_TIME_CONSTANT_MS)
        let nextDeg = targetDeg - (targetDeg - currentDeg) * decay
        if (Math.abs(targetDeg - nextDeg) < 0.05) {
          nextDeg = targetDeg
        }
        latestFloorplanUserRotationDegRef.current = nextDeg
        setFloorplanCompassRotation(compassNeedleRef.current, nextDeg)
        if (nextDeg !== targetDeg) {
          hiddenCompassAnimationRef.current = requestAnimationFrame(tick)
        }
      }
      hiddenCompassAnimationRef.current = requestAnimationFrame(tick)
    },
    [cancelHiddenCompassAnimation],
  )

  const receiveFloorplanNavigationPose = useCallback(
    (pose: NavigationSyncPose) => {
      const previousPose = latestNavigationSyncPoseRef.current
      if (previousPose?.source === pose.source && previousPose.revision === pose.revision) {
        return
      }

      latestNavigationSyncPoseRef.current = pose

      if (!isFloorplanOpenRef.current) {
        const nextDeg = floorplanRotationFromCameraAzimuth(
          pose.azimuth,
          latestFloorplanUserRotationDegRef.current,
        )
        if (pose.source === '3d') {
          // Panel hidden — drive the compass needle imperatively without
          // triggering React state (setViewport) that would re-render the
          // full floorplan SVG every camera frame. The live camera stream
          // owns the needle, so any local animation yields to it.
          cancelHiddenCompassAnimation()
          latestFloorplanUserRotationDegRef.current = nextDeg
          setFloorplanCompassRotation(compassNeedleRef.current, nextDeg)
        } else {
          animateHiddenCompassNeedle(nextDeg)
        }
        return
      }

      if (pose.source === '3d') {
        syncFloorplanViewportToNavigationPose(pose)
      }
    },
    [
      animateHiddenCompassNeedle,
      cancelHiddenCompassAnimation,
      syncFloorplanViewportToNavigationPose,
    ],
  )

  useEffect(
    () => subscribeFloorplanCameraNavigation(receiveFloorplanNavigationPose),
    [receiveFloorplanNavigationPose],
  )

  useEffect(() => {
    const receiveStoredNavigationPose = (pose: NavigationSyncPose | null) => {
      if (pose?.source === '2d') {
        receiveFloorplanNavigationPose(pose)
      }
    }
    return subscribeNavigationSyncPose(receiveStoredNavigationPose)
  }, [receiveFloorplanNavigationPose])

  useEffect(
    () => () => {
      cancelHiddenCompassAnimation()
    },
    [cancelHiddenCompassAnimation],
  )

  // When the panel is hidden the imperative path owns the compass needle.
  // React re-renders can overwrite the needle's inline transform with stale
  // state; this layout effect restores the authoritative ref value before
  // the browser paints so the needle never visibly snaps to a stale angle.
  useLayoutEffect(() => {
    if (!isFloorplanOpen) {
      setFloorplanCompassRotation(
        compassNeedleRef.current,
        latestFloorplanUserRotationDegRef.current,
      )
    }
  })

  useEffect(() => {
    const host = viewportHostRef.current
    if (!host) {
      return
    }

    const updateSize = () => {
      const rect = host.getBoundingClientRect()
      setSurfaceSize({
        width: Math.max(rect.width, 1),
        height: Math.max(rect.height, 1),
      })
    }

    updateSize()

    const resizeObserver = new ResizeObserver(updateSize)
    resizeObserver.observe(host)
    return () => {
      resizeObserver.disconnect()
    }
  }, [])

  // Track actual container position and size for SVG coordinate transforms
  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const update = () => {
      const rect = el.getBoundingClientRect()
      setPanelRect({
        x: rect.left,
        y: rect.top,
        width: rect.width,
        height: rect.height,
      })
      setIsPanelReady(true)
    }
    const observer = new ResizeObserver(update)
    observer.observe(el)
    window.addEventListener('resize', update)
    update()
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', update)
    }
  }, [])

  useEffect(() => {
    const levelChanged = previousLevelIdRef.current !== (levelId ?? null)

    if (levelChanged) {
      previousLevelIdRef.current = levelId ?? null
      if (!latestNavigationSyncPoseRef.current) {
        stopFloorplanViewAnimation()
        hasUserAdjustedViewportRef.current = false
        latestFloorplanUserRotationDegRef.current = 0
        latestViewportRef.current = null
        setFloorplanUserRotationDeg(0)
        setViewport(null)
      }
      return
    }

    // While the cursor drives live geometry (items, drafts, moves), `fittedViewport` changes every
    // pointermove. Syncing `viewport` here would call setState in a tight loop (max update depth).
    // `cursorPoint` now lives in the draft store; read it non-reactively (this
    // effect only re-runs when `fittedViewport` / the other transient signals
    // change, and the viewport never refits mid-draft because scene data is
    // stable then — so a live store read is sufficient and correct).
    const transientFloorplanFit =
      useFloorplanDraftPreview.getState().cursorPoint != null ||
      movingNode != null ||
      endpointReshape != null ||
      isCurveReshape ||
      siteVertexDragState != null ||
      isPolygonDraftBuildActive

    if (!(hasUserAdjustedViewportRef.current || transientFloorplanFit)) {
      setViewport((current) =>
        floorplanViewportEquals(current, fittedViewport) ? current : fittedViewport,
      )
    }
  }, [
    endpointReshape,
    fittedViewport,
    isCurveReshape,
    isPolygonDraftBuildActive,
    levelId,
    movingNode,
    siteVertexDragState,
    stopFloorplanViewAnimation,
  ])

  // A frame request ("show me this node") moves the 3D camera and the plan follows its pose; with no
  // 3D view on screen no pose reaches the plan, so it frames the node itself. The request waits for
  // the selection it came with to render: a node on another floor or in another building is placed
  // with that building's transform, after the floor change has reset the view.
  const [pendingFrame, setPendingFrame] = useState<CameraControlFrameEvent | null>(null)
  useEffect(() => {
    const frame = (event: CameraControlFrameEvent) => {
      if (isFloorplanOpenRef.current && !isViewVisible(useEditor.getState(), VIEW_3D))
        setPendingFrame(event)
    }
    emitter.on('camera-controls:frame', frame)
    return () => emitter.off('camera-controls:frame', frame)
  }, [])

  useEffect(() => {
    if (!pendingFrame) return
    setPendingFrame(null)
    const userRotationDeg = latestFloorplanUserRotationDegRef.current
    const toLocal = (x: number, z: number) =>
      worldToFloorplanLocalPoint(x, z, buildingPosition, buildingRotationY)
    const { bounds, pose } = pendingFrame
    let centre: SvgPoint
    let width: number | undefined
    if (bounds) {
      // The box's corners as the plan shows them now, so it fits the pane at any turn and aspect.
      const sceneRotationDeg = FLOORPLAN_VIEW_ROTATION_DEG + userRotationDeg - buildingRotationDeg
      const shown = [bounds.min[0], bounds.max[0]].flatMap((x) =>
        [bounds.min[2], bounds.max[2]].map((z) => rotateSvgPoint(toLocal(x, z), sceneRotationDeg)),
      )
      const xs = shown.map((point) => point.x)
      const ys = shown.map((point) => point.y)
      centre = toLocal((bounds.min[0] + bounds.max[0]) / 2, (bounds.min[2] + bounds.max[2]) / 2)
      width = Math.max(
        Math.max(...xs) - Math.min(...xs) + FLOORPLAN_PADDING * 2,
        (Math.max(...ys) - Math.min(...ys) + FLOORPLAN_PADDING * 2) * svgAspectRatio,
      )
    } else if (pose) {
      // A saved view with nothing to measure: its target, at the zoom the person has.
      centre = toLocal(pose.target[0], pose.target[2])
    } else return
    // A floor change has just reset the view to the whole floor: glide from there, not from nothing.
    latestViewportRef.current ??= latestFittedViewportRef.current
    applyFloorplanNavigationView(centre, userRotationDeg, width, { smooth: framingAnimates() })
  }, [
    applyFloorplanNavigationView,
    buildingPosition,
    buildingRotationDeg,
    buildingRotationY,
    pendingFrame,
    svgAspectRatio,
  ])

  const viewBox = useMemo(() => {
    const currentViewport = viewport ?? fittedViewport
    const width = currentViewport.width
    const height = width / svgAspectRatio

    return {
      minX: currentViewport.centerX - width / 2,
      minY: currentViewport.centerY - height / 2,
      width,
      height,
    }
  }, [fittedViewport, svgAspectRatio, viewport])
  const presentationViewBox = resolveFloorplanPresentationViewBox(
    viewBox,
    floorplanImperativeViewBoxRef.current,
    floorplanViewportInteractionInProgressRef.current,
  )
  const presentationPaintViewBox = getFloorplanRotationOverscanViewBox(presentationViewBox)
  const floorplanWorldUnitsPerPixel = useMemo(() => {
    const widthUnitsPerPixel = viewBox.width / Math.max(surfaceSize.width, 1)
    const heightUnitsPerPixel = viewBox.height / Math.max(surfaceSize.height, 1)

    return (widthUnitsPerPixel + heightUnitsPerPixel) / 2
  }, [surfaceSize.height, surfaceSize.width, viewBox.height, viewBox.width])
  const getLiveFloorplanWorldUnitsPerPixel = useCallback(() => {
    const width = latestViewportRef.current?.width ?? viewBox.width
    const height = width / svgAspectRatio
    const widthUnitsPerPixel = width / Math.max(surfaceSize.width, 1)
    const heightUnitsPerPixel = height / Math.max(surfaceSize.height, 1)
    return (widthUnitsPerPixel + heightUnitsPerPixel) / 2
  }, [surfaceSize.height, surfaceSize.width, svgAspectRatio, viewBox.width])
  const getFloorplanWallHitTolerance = useCallback(
    () => getLiveFloorplanWorldUnitsPerPixel() * (FLOORPLAN_WALL_HIT_STROKE_WIDTH / 2),
    [getLiveFloorplanWorldUnitsPerPixel],
  )
  const getFloorplanOpeningHitTolerance = useCallback(
    () => getLiveFloorplanWorldUnitsPerPixel() * (FLOORPLAN_OPENING_HIT_STROKE_WIDTH / 2),
    [getLiveFloorplanWorldUnitsPerPixel],
  )
  const wallSelectionHatchSpacing = useMemo(
    () => Math.max(floorplanWorldUnitsPerPixel * 12, 0.0001),
    [floorplanWorldUnitsPerPixel],
  )
  const wallSelectionHatchStrokeWidth = useMemo(
    () => Math.max(floorplanWorldUnitsPerPixel * 0.25, 0.0001),
    [floorplanWorldUnitsPerPixel],
  )
  const slabSelectionHatchStrokeWidth = useMemo(
    () => Math.max(floorplanWorldUnitsPerPixel * 0.55, 0.0001),
    [floorplanWorldUnitsPerPixel],
  )
  useEffect(() => {
    setHoveredGuideCorner(null)
  }, [])

  useEffect(() => {
    if (!(selectedGuide && showGuides && canInteractWithGuides)) {
      setHoveredGuideCorner(null)
    }
  }, [canInteractWithGuides, selectedGuide, showGuides])

  const guideHandleHintAnchor = useMemo<GuideHandleHintAnchor | null>(() => {
    if (
      !(
        hoveredGuideCorner &&
        selectedGuide &&
        selectedGuideDimensions &&
        surfaceSize.width > 0 &&
        surfaceSize.height > 0 &&
        viewBox.width > 0 &&
        viewBox.height > 0
      )
    ) {
      return null
    }

    const aspectRatio = selectedGuideDimensions.width / selectedGuideDimensions.height
    if (!(aspectRatio > 0)) {
      return null
    }

    const planWidth = getGuideWidth(selectedGuide.scale)
    const planHeight = getGuideHeight(planWidth, aspectRatio)
    const centerSvg = getGuideCenterSvgPoint(selectedGuide)
    const handleSvg = getGuideCornerSvgPoint(
      centerSvg,
      planWidth,
      planHeight,
      -selectedGuide.rotation[1],
      hoveredGuideCorner,
    )

    const centerPosition = projectSvgPointToSurface(
      rotateSvgPoint(centerSvg, floorplanSceneRotationDeg),
      viewBox,
      surfaceSize,
    )
    const handlePosition = projectSvgPointToSurface(
      rotateSvgPoint(handleSvg, floorplanSceneRotationDeg),
      viewBox,
      surfaceSize,
    )

    if (!(centerPosition && handlePosition)) {
      return null
    }

    const centerX = centerPosition.x
    const centerY = centerPosition.y
    const handleX = handlePosition.x
    const handleY = handlePosition.y

    let directionX = handleX - centerX
    let directionY = handleY - centerY
    const directionLength = Math.hypot(directionX, directionY)

    if (directionLength > 0.001) {
      directionX /= directionLength
      directionY /= directionLength
    } else {
      directionX = 1
      directionY = 0
    }

    const minX = Math.min(FLOORPLAN_GUIDE_HANDLE_HINT_PADDING_X, surfaceSize.width / 2)
    const maxX = Math.max(surfaceSize.width - FLOORPLAN_GUIDE_HANDLE_HINT_PADDING_X, minX)
    const minY = Math.min(FLOORPLAN_GUIDE_HANDLE_HINT_PADDING_Y, surfaceSize.height / 2)
    const maxY = Math.max(surfaceSize.height - FLOORPLAN_GUIDE_HANDLE_HINT_PADDING_Y, minY)

    return {
      x: clamp(handleX + directionX * FLOORPLAN_GUIDE_HANDLE_HINT_OFFSET, minX, maxX),
      y: clamp(handleY + directionY * FLOORPLAN_GUIDE_HANDLE_HINT_OFFSET, minY, maxY),
      directionX,
      directionY,
    }
  }, [
    hoveredGuideCorner,
    floorplanSceneRotationDeg,
    selectedGuide,
    selectedGuideDimensions,
    surfaceSize,
    surfaceSize.height,
    surfaceSize.width,
    viewBox,
  ])

  const palette = useMemo(
    () =>
      isDark
        ? {
            surface: '#0a0e1b',
            minorGrid: '#334155',
            majorGrid: '#64748b',
            minorGridOpacity: 0.62,
            majorGridOpacity: 0.86,
            slabFill: 'rgba(51, 65, 85, 0.48)',
            slabStroke: 'rgba(203, 213, 225, 0.82)',
            selectedSlabFill: 'rgba(59, 130, 246, 0.14)',
            selectedSlabStroke: '#93c5fd',
            ceilingFill: 'rgba(15, 23, 42, 0.18)',
            ceilingStroke: 'rgba(226, 232, 240, 0.74)',
            selectedCeilingFill: 'rgba(59, 130, 246, 0.16)',
            selectedCeilingStroke: '#93c5fd',
            wallFill: '#d8dee9',
            wallStroke: '#f8fafc',
            wallInnerStroke: 'rgba(148, 163, 184, 0.82)',
            wallShadow: 'rgba(0, 0, 0, 0.42)',
            wallHoverStroke: '#7dd3fc',
            deleteFill: '#f87171',
            deleteStroke: '#ef4444',
            deleteWallFill: '#ef4444',
            deleteWallHoverStroke: '#fca5a5',
            selectedFill: '#eff6ff',
            selectedStroke: '#60a5fa',
            draftFill: planDraftColors(true).fill,
            draftStroke: planDraftColors(true).stroke,
            measurementStroke: '#e2e8f0',
            cursor: planDraftColors(true).cursor,
            editCursor: '#8381ed',
            anchor: '#818cf8',
            openingFill: '#0a0e1b',
            openingStroke: '#f8fafc',
            roofFill: 'rgba(56, 189, 248, 0.16)',
            roofActiveFill: 'rgba(56, 189, 248, 0.24)',
            roofSelectedFill: 'rgba(147, 197, 253, 0.28)',
            roofStroke: 'rgba(125, 211, 252, 0.82)',
            roofActiveStroke: '#38bdf8',
            roofSelectedStroke: '#93c5fd',
            roofRidgeStroke: 'rgba(186, 230, 253, 0.84)',
            roofSelectedRidgeStroke: '#eff6ff',
            stairFill: 'rgba(226, 232, 240, 0.12)',
            stairSelectedFill: 'rgba(96, 165, 250, 0.18)',
            stairStroke: '#e2e8f0',
            stairAccent: '#f8fafc',
            stairTread: 'rgba(226, 232, 240, 0.68)',
            stairSelectedTread: 'rgba(147, 197, 253, 0.86)',
            endpointHandleFill: '#fff7ed',
            endpointHandleStroke: '#c2410c',
            endpointHandleHoverStroke: '#fb923c',
            endpointHandleActiveFill: '#fff7ed',
            endpointHandleActiveStroke: '#f97316',
            curveHandleFill: '#ccfbf1',
            curveHandleStroke: '#0f766e',
            curveHandleHoverStroke: '#14b8a6',
          }
        : {
            surface: '#ffffff',
            minorGrid: '#94a3b8',
            majorGrid: '#475569',
            minorGridOpacity: 0.7,
            majorGridOpacity: 0.9,
            slabFill: '#f6f6f6',
            slabStroke: '#9e9e9e',
            selectedSlabFill: 'rgba(59, 130, 246, 0.14)',
            selectedSlabStroke: '#3b82f6',
            ceilingFill: '#f6f6f6',
            ceilingStroke: '#9e9e9e',
            selectedCeilingFill: 'rgba(59, 130, 246, 0.16)',
            selectedCeilingStroke: '#2563eb',
            wallFill: '#1f2937',
            wallStroke: 'rgba(31, 41, 55, 0.9)',
            wallInnerStroke: 'rgba(71, 85, 105, 0.58)',
            wallShadow: 'rgba(15, 23, 42, 0.1)',
            wallHoverStroke: '#60a5fa',
            deleteFill: '#fca5a5',
            deleteStroke: '#dc2626',
            deleteWallFill: '#ef4444',
            deleteWallHoverStroke: '#f87171',
            selectedFill: '#ffffff',
            selectedStroke: '#3b82f6',
            draftFill: planDraftColors(false).fill,
            draftStroke: planDraftColors(false).stroke,
            measurementStroke: '#334155',
            cursor: planDraftColors(false).cursor,
            editCursor: '#8381ed',
            anchor: '#4338ca',
            openingFill: '#ffffff',
            openingStroke: '#171717',
            roofFill: 'rgba(14, 165, 233, 0.08)',
            roofActiveFill: 'rgba(14, 165, 233, 0.14)',
            roofSelectedFill: 'rgba(14, 165, 233, 0.2)',
            roofStroke: 'rgba(14, 165, 233, 0.65)',
            roofActiveStroke: '#0ea5e9',
            roofSelectedStroke: '#0369a1',
            roofRidgeStroke: 'rgba(3, 105, 161, 0.75)',
            roofSelectedRidgeStroke: '#0f172a',
            stairFill: 'rgba(255, 255, 255, 0.02)',
            stairSelectedFill: 'rgba(59, 130, 246, 0.08)',
            stairStroke: 'rgba(23, 23, 23, 0.88)',
            stairAccent: 'rgba(23, 23, 23, 0.96)',
            stairTread: 'rgba(38, 38, 38, 0.62)',
            stairSelectedTread: 'rgba(37, 99, 235, 0.78)',
            endpointHandleFill: '#fff7ed',
            endpointHandleStroke: '#c2410c',
            endpointHandleHoverStroke: '#fb923c',
            endpointHandleActiveFill: '#fff7ed',
            endpointHandleActiveStroke: '#f97316',
            curveHandleFill: '#ccfbf1',
            curveHandleStroke: '#0f766e',
            curveHandleHoverStroke: '#14b8a6',
          },
    [isDark],
  )
  const wallSelectionHatchId = useMemo(() => `floorplan-wall-selection-hatch-${isDark}`, [isDark])
  // Subset of the legacy palette surfaced to registry-driven kinds via
  // <FloorplanRenderProvider>. Mirrors `FloorplanPalette` in `@pascal-app/
  // core` — keep slot names + meanings in sync.
  const floorplanRegistryPalette = useMemo<FloorplanRenderContextValue['palette']>(
    () => ({
      selectedStroke: palette.selectedStroke,
      selectedFill: palette.selectedFill,
      selectedHatch: palette.selectedStroke,
      wallHoverStroke: palette.wallHoverStroke,
      endpointHandleFill: palette.endpointHandleFill,
      endpointHandleStroke: palette.endpointHandleStroke,
      endpointHandleHoverStroke: palette.endpointHandleHoverStroke,
      endpointHandleActiveFill: palette.endpointHandleActiveFill,
      endpointHandleActiveStroke: palette.endpointHandleActiveStroke,
      curveHandleFill: palette.curveHandleFill,
      curveHandleStroke: palette.curveHandleStroke,
      curveHandleHoverStroke: palette.curveHandleHoverStroke,
      measurementStroke: palette.measurementStroke,
      measurementLabelBackground: isDark ? '#0f172a' : '#ffffff',
      measurementLabelText: isDark ? '#e2e8f0' : '#171717',
    }),
    [palette, isDark],
  )
  const slabSelectionHatchId = useMemo(() => `floorplan-slab-selection-hatch-${isDark}`, [isDark])
  const gridSteps = useMemo(
    () => getVisibleGridSteps(viewBox.width, surfaceSize.width),
    [surfaceSize.width, viewBox.width],
  )
  const gridBounds = useMemo(
    () =>
      getRotatedViewBoxBounds(
        getFloorplanRotationOverscanViewBox(viewBox),
        floorplanSceneRotationDeg,
      ),
    [floorplanSceneRotationDeg, viewBox],
  )

  const minorGridPath = useMemo(
    () =>
      buildGridPath(
        gridBounds.minX,
        gridBounds.maxX,
        gridBounds.minY,
        gridBounds.maxY,
        gridSteps.minorStep,
        {
          excludeStep: gridSteps.majorStep,
        },
      ),
    [gridBounds, gridSteps.majorStep, gridSteps.minorStep],
  )
  const majorGridPath = useMemo(
    () =>
      buildGridPath(
        gridBounds.minX,
        gridBounds.maxX,
        gridBounds.minY,
        gridBounds.maxY,
        gridSteps.majorStep,
      ),
    [gridBounds, gridSteps.majorStep],
  )
  const liveFloorplanUnitsPerPixel = viewBox.width / Math.max(surfaceSize.width, 1)
  const floorplanUnitsPerPixel = floorplanRenderUnitsPerPixel ?? liveFloorplanUnitsPerPixel
  latestFloorplanRenderUnitsPerPixelRef.current = floorplanUnitsPerPixel

  useEffect(() => {
    setReferenceScaleUnit(unit === 'imperial' ? 'feet' : 'meters')
  }, [unit])

  const startReferenceScaleForGuide = useCallback(
    (guideId: GuideNode['id']) => {
      const guide = guideById.get(guideId)
      if (!guide) {
        return
      }

      setReferenceScaleDraft({
        guideId: guide.id,
        start: null,
      })
      setPendingReferenceScale(null)
      setMode('select')
      setFloorplanSelectionTool('click')
      setShowGuides(true)
      setSelection({ selectedIds: [], zoneId: null })
      setSelectedReferenceId(guide.id)
    },
    [
      guideById,
      setFloorplanSelectionTool,
      setMode,
      setSelectedReferenceId,
      setSelection,
      setShowGuides,
    ],
  )

  useEffect(() => {
    const handleSetReferenceScale = (payload: { guideId?: GuideNode['id'] }) => {
      if (payload.guideId) {
        startReferenceScaleForGuide(payload.guideId)
      }
    }

    guideEmitter.on('guide:set-reference-scale', handleSetReferenceScale)
    return () => {
      guideEmitter.off('guide:set-reference-scale', handleSetReferenceScale)
    }
  }, [startReferenceScaleForGuide])

  useEffect(() => {
    const handleCancel = () => {
      setReferenceScaleDraft(null)
      setPendingReferenceScale(null)
    }

    guideEmitter.on('guide:cancel-reference-scale', handleCancel)
    return () => {
      guideEmitter.off('guide:cancel-reference-scale', handleCancel)
    }
  }, [])

  useEffect(() => {
    const handleDeleted = (payload: { guideId?: GuideNode['id'] }) => {
      if (!payload.guideId) {
        return
      }

      setReferenceScaleDraft((current) => (current?.guideId === payload.guideId ? null : current))
      setPendingReferenceScale((current) => (current?.guideId === payload.guideId ? null : current))
      clearGuideUi(payload.guideId)
    }

    guideEmitter.on('guide:deleted', handleDeleted)
    return () => {
      guideEmitter.off('guide:deleted', handleDeleted)
    }
  }, [clearGuideUi])

  const handleReferenceScaleConfirm = useCallback(() => {
    if (!pendingReferenceScale) {
      return
    }

    const guide = guideById.get(pendingReferenceScale.guideId)
    if (!guide) {
      setPendingReferenceScale(null)
      return
    }

    const displayLength = parseReferenceScaleLength(referenceScaleValue, referenceScaleUnit, locale)
    if (displayLength === null || !isValidReferenceScaleDisplayLength(displayLength)) {
      return
    }

    const realLengthMeters = convertReferenceLengthToMeters(displayLength, referenceScaleUnit)
    const requestedScaleFactor = realLengthMeters / pendingReferenceScale.measuredLengthUnits
    const currentGuideScale = guide.scale > 0 ? guide.scale : 1
    const nextGuideScale = Math.max(
      currentGuideScale * requestedScaleFactor,
      FLOORPLAN_GUIDE_MIN_SCALE,
    )
    const appliedScaleFactor = nextGuideScale / currentGuideScale
    const scaledEnd: WallPlanPoint = [
      pendingReferenceScale.start[0] +
        (pendingReferenceScale.end[0] - pendingReferenceScale.start[0]) * appliedScaleFactor,
      pendingReferenceScale.start[1] +
        (pendingReferenceScale.end[1] - pendingReferenceScale.start[1]) * appliedScaleFactor,
    ]
    const scaledMeasuredLengthUnits = Math.hypot(
      scaledEnd[0] - pendingReferenceScale.start[0],
      scaledEnd[1] - pendingReferenceScale.start[1],
    )
    const nextGuidePosition: GuideNode['position'] = [
      pendingReferenceScale.start[0] +
        (guide.position[0] - pendingReferenceScale.start[0]) * appliedScaleFactor,
      guide.position[1],
      pendingReferenceScale.start[1] +
        (guide.position[2] - pendingReferenceScale.start[1]) * appliedScaleFactor,
    ]
    const metersPerUnit =
      scaledMeasuredLengthUnits > 0 ? realLengthMeters / scaledMeasuredLengthUnits : 1

    updateNode(
      pendingReferenceScale.guideId as AnyNodeId,
      {
        position: nextGuidePosition,
        scale: nextGuideScale,
        scaleReference: createGuideScaleReference(
          {
            start: pendingReferenceScale.start,
            end: scaledEnd,
            realLengthMeters,
            measuredLengthUnits: scaledMeasuredLengthUnits,
            metersPerUnit,
          },
          displayLength,
          referenceScaleUnit,
        ),
      } as Partial<GuideNode>,
    )
    setGuideLocked(pendingReferenceScale.guideId, true)
    setGuideScaleReferenceVisible(pendingReferenceScale.guideId, true)
    setSelectedReferenceId(pendingReferenceScale.guideId)
    setPendingReferenceScale(null)
  }, [
    guideById,
    locale,
    pendingReferenceScale,
    referenceScaleUnit,
    referenceScaleValue,
    setGuideLocked,
    setGuideScaleReferenceVisible,
    setSelectedReferenceId,
    updateNode,
  ])

  const getSvgPointFromClientPoint = useCallback(
    (clientX: number, clientY: number): SvgPoint | null => {
      const svg = svgRef.current
      const target = floorplanSceneRef.current ?? svg
      const ctm = target?.getScreenCTM()
      if (!(svg && ctm)) {
        return null
      }

      const screenPoint = svg.createSVGPoint()
      screenPoint.x = clientX
      screenPoint.y = clientY
      const transformedPoint = screenPoint.matrixTransform(ctm.inverse())

      return { x: transformedPoint.x, y: transformedPoint.y }
    },
    [],
  )

  const getPlanPointFromClientPoint = useCallback(
    (clientX: number, clientY: number): WallPlanPoint | null => {
      const svgPoint = getSvgPointFromClientPoint(clientX, clientY)
      if (!svgPoint) {
        return null
      }

      if (!floorplanSceneRef.current && buildingRotationY !== 0) {
        const [unrotX, unrotY] = rotatePlanVector(svgPoint.x, svgPoint.y, -buildingRotationY)
        return toPlanPointFromSvgPoint({ x: unrotX, y: unrotY })
      }

      return toPlanPointFromSvgPoint(svgPoint)
    },
    [getSvgPointFromClientPoint, buildingRotationY],
  )

  useEffect(() => {
    siteBoundaryDraftRef.current = siteBoundaryDraft
  }, [siteBoundaryDraft])

  useEffect(() => {
    guideTransformDraftRef.current = guideTransformDraft
  }, [guideTransformDraft])

  const floorplanGridLocalY = useMemo(() => {
    if (movingNode?.type === 'item' || movingNode?.type === 'spawn') {
      return movingNode.position[1]
    }

    if (levelId) {
      return sceneRegistry.nodes.get(levelId as AnyNodeId)?.position.y ?? 0
    }

    return 0
  }, [levelId, movingNode])
  const floorplanGridWorldY = buildingPosition[1] + floorplanGridLocalY
  const suppressSelfApplyPoseRef = useRef(false)
  const publishFloorplanNavigationPose = useCallback(
    (localCenter: SvgPoint, userRotationDeg: number, viewWidth?: number) => {
      const currentViewport = latestViewportRef.current ?? latestFittedViewportRef.current
      const resolvedViewWidth = viewWidth ?? currentViewport?.width
      if (!(resolvedViewWidth && resolvedViewWidth > 0)) {
        return
      }

      const worldCenter = floorplanLocalToWorldPoint(
        localCenter,
        buildingPosition,
        buildingRotationY,
      )
      const targetY = latestNavigationSyncPoseRef.current?.target[1] ?? floorplanGridWorldY

      suppressSelfApplyPoseRef.current = true
      try {
        publishNavigationSyncPose({
          source: '2d',
          target: [worldCenter.x, targetY, worldCenter.z],
          azimuth: cameraAzimuthFromFloorplanRotation(userRotationDeg),
          viewWidth: resolvedViewWidth,
        })
      } finally {
        suppressSelfApplyPoseRef.current = false
      }
    },
    [buildingPosition, buildingRotationY, floorplanGridWorldY],
  )

  const [pendingApplyPose, setPendingApplyPose] = useState<CameraPose | null>(null)
  useEffect(() => {
    setEditorFloorplanPoseHandler((pose) => setPendingApplyPose(pose))
    const applyPose = (pose: CameraPose) => {
      if (suppressSelfApplyPoseRef.current) return
      const editor = useEditor.getState()
      if (
        !editor.isFirstPersonMode &&
        isViewVisible(editor, VIEW_2D) &&
        !isViewVisible(editor, VIEW_3D)
      ) {
        setPendingApplyPose(pose)
      }
    }
    emitter.on('camera-controls:apply-pose', applyPose)
    return () => {
      setEditorFloorplanPoseHandler(null)
      emitter.off('camera-controls:apply-pose', applyPose)
    }
  }, [])

  useEffect(() => {
    if (!(pendingApplyPose && isFloorplanOpen)) return
    setPendingApplyPose(null)
    const pose = pendingApplyPose
    const toLocal = (x: number, z: number) =>
      worldToFloorplanLocalPoint(x, z, buildingPosition, buildingRotationY)
    const centre = toLocal(pose.target[0], pose.target[2])
    const dx = pose.position[0] - pose.target[0]
    const dy = pose.position[1] - pose.target[1]
    const dz = pose.position[2] - pose.target[2]
    const horizDist = Math.hypot(dx, dz)
    const userRotationDeg =
      horizDist > 1e-4
        ? floorplanRotationFromCameraAzimuth(
            Math.atan2(dx, dz),
            latestFloorplanUserRotationDegRef.current,
          )
        : latestFloorplanUserRotationDegRef.current
    const currentViewport = latestViewportRef.current ?? latestFittedViewportRef.current
    let width: number | undefined = currentViewport?.width
    if (pose.viewWidth && Number.isFinite(pose.viewWidth) && pose.viewWidth > 0) {
      width = pose.viewWidth
    } else if (pose.projection === 'perspective') {
      const dist = Math.hypot(dx, dy, dz)
      if (dist > 1e-4) {
        const fovRadians = ((pose.fov ?? 50) * Math.PI) / 180
        width = Math.max(0.6, 2 * dist * Math.tan(fovRadians / 2) * svgAspectRatio)
      }
    }
    discardFloorplanNavigationSyncPresentation()
    latestViewportRef.current ??= latestFittedViewportRef.current
    applyFloorplanNavigationView(centre, userRotationDeg, width, {
      clampViewWidth: false,
      smooth: framingAnimates(),
    })
    publishFloorplanNavigationPose(centre, userRotationDeg, width)
  }, [
    applyFloorplanNavigationView,
    buildingPosition,
    buildingRotationY,
    discardFloorplanNavigationSyncPresentation,
    isFloorplanOpen,
    pendingApplyPose,
    publishFloorplanNavigationPose,
    svgAspectRatio,
  ])

  const alignFloorplanViewToNorth = useCallback(() => {
    if (!isFloorplanOpenRef.current) {
      // Panel hidden — derive from the live 3D camera pose and publish
      // directly. The pose subscription picks this '2d' pose up and animates
      // the needle locally (the camera transition suppresses '3d' echoes).
      const pose = latestNavigationSyncPoseRef.current
      if (!pose) return
      const currentRotation = latestFloorplanUserRotationDegRef.current
      const northAzimuth = cameraAzimuthFromFloorplanRotation(
        nearestEquivalentDegrees(0, currentRotation),
      )
      suppressSelfApplyPoseRef.current = true
      try {
        publishNavigationSyncPose({
          source: '2d',
          target: [...pose.target],
          azimuth: northAzimuth,
          viewWidth: pose.viewWidth,
        })
      } finally {
        suppressSelfApplyPoseRef.current = false
      }
      return
    }

    const currentViewport = latestViewportRef.current ?? latestFittedViewportRef.current
    if (!currentViewport) {
      return
    }

    const currentUserRotationDeg = latestFloorplanUserRotationDegRef.current
    const currentSceneRotationDeg =
      FLOORPLAN_VIEW_ROTATION_DEG + currentUserRotationDeg - buildingRotationDeg
    const localCenter = rotateSvgPoint(
      {
        x: currentViewport.centerX,
        y: currentViewport.centerY,
      },
      -currentSceneRotationDeg,
    )
    const nextUserRotationDeg = nearestEquivalentDegrees(0, currentUserRotationDeg)

    smoothFloorplanNavigationView(localCenter, nextUserRotationDeg, currentViewport.width)
    publishFloorplanNavigationPose(localCenter, nextUserRotationDeg, currentViewport.width)
  }, [buildingRotationDeg, publishFloorplanNavigationPose, smoothFloorplanNavigationView])

  const clearGuideInteraction = useCallback(() => {
    guideInteractionRef.current = null
    guideTransformDraftRef.current = null
    setGuideTransformDraft(null)
    document.body.style.userSelect = ''
    document.body.style.cursor = ''
  }, [])

  const finishPanelInteraction = useCallback(() => {
    panelInteractionRef.current = null
    setIsDraggingPanel(false)
    setActiveResizeDirection(null)
    document.body.style.userSelect = ''
    document.body.style.cursor = ''
  }, [])

  const beginPanelInteraction = useCallback((interaction: PanelInteractionState) => {
    panelInteractionRef.current = interaction
    if (interaction.type === 'drag') {
      setIsDraggingPanel(true)
      setActiveResizeDirection(null)
      document.body.style.cursor = 'grabbing'
    } else if (interaction.direction) {
      setIsDraggingPanel(false)
      setActiveResizeDirection(interaction.direction)
      document.body.style.cursor = resizeCursorByDirection[interaction.direction]
    }

    document.body.style.userSelect = 'none'
  }, [])

  useEffect(() => {
    const handlePointerMove = (event: PointerEvent) => {
      const interaction = panelInteractionRef.current
      if (!interaction || event.pointerId !== interaction.pointerId) {
        return
      }

      event.preventDefault()

      const dx = event.clientX - interaction.startClientX
      const dy = event.clientY - interaction.startClientY
      const bounds = getViewportBounds()

      const nextRect =
        interaction.type === 'drag'
          ? movePanelRect(interaction.initialRect, dx, dy, bounds)
          : resizePanelRect(interaction.initialRect, interaction.direction ?? 'se', dx, dy, bounds)

      setPanelRect(nextRect)
    }

    const handlePointerUp = (event: PointerEvent) => {
      const interaction = panelInteractionRef.current
      if (!interaction || event.pointerId !== interaction.pointerId) {
        return
      }

      finishPanelInteraction()
    }

    window.addEventListener('pointermove', handlePointerMove)
    window.addEventListener('pointerup', handlePointerUp)
    window.addEventListener('pointercancel', handlePointerUp)

    return () => {
      window.removeEventListener('pointermove', handlePointerMove)
      window.removeEventListener('pointerup', handlePointerUp)
      window.removeEventListener('pointercancel', handlePointerUp)
    }
  }, [finishPanelInteraction])

  useEffect(() => {
    return () => {
      finishPanelInteraction()
    }
  }, [finishPanelInteraction])

  useEffect(() => {
    const interaction = guideInteractionRef.current
    if (interaction && !guideById.has(interaction.guideId)) {
      clearGuideInteraction()
    }
  }, [clearGuideInteraction, guideById])

  useEffect(() => {
    if (!canInteractWithGuides) {
      clearGuideInteraction()
    }
  }, [canInteractWithGuides, clearGuideInteraction])

  useEffect(() => {
    return () => {
      clearGuideInteraction()
    }
  }, [clearGuideInteraction])

  const handlePanelDragStart = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) {
        return
      }

      const target = event.target as HTMLElement | null
      if (target?.closest('[data-floorplan-panel-control="true"]')) {
        return
      }

      event.preventDefault()

      beginPanelInteraction({
        pointerId: event.pointerId,
        startClientX: event.clientX,
        startClientY: event.clientY,
        initialRect: panelRect,
        type: 'drag',
      })
    },
    [beginPanelInteraction, panelRect],
  )

  const handleResizeStart = useCallback(
    (direction: ResizeDirection, event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) {
        return
      }

      event.preventDefault()
      event.stopPropagation()

      beginPanelInteraction({
        pointerId: event.pointerId,
        startClientX: event.clientX,
        startClientY: event.clientY,
        initialRect: panelRect,
        type: 'resize',
        direction,
      })
    },
    [beginPanelInteraction, panelRect],
  )

  const applyFloorplanRotationImperatively = useCallback(
    (rotationState: FloorplanRotationState, nextUserRotationDeg: number) => {
      const currentViewport = latestViewportRef.current ?? rotationState.latestViewport
      const nextSceneRotationDeg =
        FLOORPLAN_VIEW_ROTATION_DEG + nextUserRotationDeg - buildingRotationDeg
      const nextCenterSvg = rotateSvgPoint(rotationState.viewportCenterLocal, nextSceneRotationDeg)
      const nextViewport = {
        centerX: nextCenterSvg.x,
        centerY: nextCenterSvg.y,
        width: currentViewport.width,
      }

      hasUserAdjustedViewportRef.current = true
      latestFloorplanUserRotationDegRef.current = nextUserRotationDeg
      latestViewportRef.current = nextViewport
      setFloorplanCompassRotation(compassNeedleRef.current, nextUserRotationDeg)
      // Transform the already-painted SVG as one compositor layer. Mutating the
      // scene rotation/viewBox here forces the heavy vector plan to rerasterize.
      rotationState.svg.style.transform = `rotate(${nextUserRotationDeg - rotationState.initialUserRotationDeg}deg)`

      rotationState.latestUserRotationDeg = nextUserRotationDeg
      rotationState.latestViewport = nextViewport
    },
    [buildingRotationDeg],
  )

  const commitFloorplanZoom = useCallback(() => {
    if (floorplanZoomCommitTimerRef.current !== null) {
      window.clearTimeout(floorplanZoomCommitTimerRef.current)
      floorplanZoomCommitTimerRef.current = null
    }
    const nextViewport = latestViewportRef.current
    const pendingPose = floorplanZoomPoseRef.current
    floorplanZoomPoseRef.current = null
    floorplanViewportInteractionInProgressRef.current = false
    floorplanImperativeViewBoxRef.current = null
    if (!nextViewport) return
    setFloorplanRenderUnitsPerPixel(
      (current) => current ?? latestFloorplanRenderUnitsPerPixelRef.current,
    )
    setViewport((current) =>
      floorplanViewportEquals(current, nextViewport) ? current : nextViewport,
    )
    if (floorplanRenderScaleCommitTimerRef.current !== null) {
      window.clearTimeout(floorplanRenderScaleCommitTimerRef.current)
    }
    floorplanRenderScaleCommitTimerRef.current = window.setTimeout(() => {
      floorplanRenderScaleCommitTimerRef.current = null
      setFloorplanRenderUnitsPerPixel(null)
    }, 350)
    if (pendingPose) {
      publishFloorplanNavigationPose(
        pendingPose.localCenter,
        pendingPose.userRotationDeg,
        pendingPose.viewWidth,
      )
    }
  }, [publishFloorplanNavigationPose])

  const scheduleFloorplanZoomCommit = useCallback(() => {
    if (floorplanZoomCommitTimerRef.current !== null) {
      window.clearTimeout(floorplanZoomCommitTimerRef.current)
    }
    floorplanZoomCommitTimerRef.current = window.setTimeout(commitFloorplanZoom, 300)
  }, [commitFloorplanZoom])

  const zoomViewportAtClientPoint = useCallback(
    (clientX: number, clientY: number, widthFactor: number) => {
      if (!canZoomFloorplanDuringNavigation(floorplanRotationStateRef.current !== null)) {
        return
      }
      if (!Number.isFinite(widthFactor) || widthFactor <= 0) {
        return
      }

      // `getSvgPointFromClientPoint` resolves to the rotation group's
      // local coords (pre-rotation). The viewBox lives in the outer
      // SVG space (post-rotation), so apply the scene rotation here
      // before using the point as a zoom anchor — otherwise a rotated
      // scene zooms around the wrong location instead of the cursor.
      const localPoint = getSvgPointFromClientPoint(clientX, clientY)
      if (!localPoint) {
        return
      }
      const currentSceneRotationDeg =
        FLOORPLAN_VIEW_ROTATION_DEG +
        latestFloorplanUserRotationDegRef.current -
        buildingRotationDeg
      const svgPoint = rotateSvgPoint(localPoint, currentSceneRotationDeg)

      const currentViewport = latestViewportRef.current ?? latestFittedViewportRef.current
      if (!currentViewport) {
        return
      }
      const currentViewBox = {
        minX: currentViewport.centerX - currentViewport.width / 2,
        minY: currentViewport.centerY - currentViewport.width / svgAspectRatio / 2,
        width: currentViewport.width,
        height: currentViewport.width / svgAspectRatio,
      }
      const fitted = latestFittedViewportRef.current
      const nextWidth = resolveFloorplanViewWidth(
        currentViewport.width * widthFactor,
        currentViewport.width,
        fitted,
        true,
      )
      const nextHeight = nextWidth / svgAspectRatio
      const normalizedX = (svgPoint.x - currentViewBox.minX) / currentViewBox.width
      const normalizedY = (svgPoint.y - currentViewBox.minY) / currentViewBox.height
      const nextMinX = svgPoint.x - normalizedX * nextWidth
      const nextMinY = svgPoint.y - normalizedY * nextHeight

      const nextCenterSvg: SvgPoint = {
        x: nextMinX + nextWidth / 2,
        y: nextMinY + nextHeight / 2,
      }
      const localCenter = rotateSvgPoint(nextCenterSvg, -currentSceneRotationDeg)
      const nextViewport = {
        centerX: nextCenterSvg.x,
        centerY: nextCenterSvg.y,
        width: nextWidth,
      }

      stopFloorplanViewAnimation()
      if (floorplanRenderScaleCommitTimerRef.current !== null) {
        window.clearTimeout(floorplanRenderScaleCommitTimerRef.current)
        floorplanRenderScaleCommitTimerRef.current = null
      }
      floorplanViewportInteractionInProgressRef.current = true
      applyFloorplanViewportImperatively(nextViewport)
      scheduleFloorplanZoomCommit()
      const userRotationDeg = latestFloorplanUserRotationDegRef.current
      floorplanZoomPoseRef.current = { localCenter, userRotationDeg, viewWidth: nextWidth }
      if (visibleScene(useEditor.getState()) === 'split') {
        publishFloorplanNavigationPose(localCenter, userRotationDeg, nextWidth)
      }
    },
    [
      applyFloorplanViewportImperatively,
      buildingRotationDeg,
      getSvgPointFromClientPoint,
      publishFloorplanNavigationPose,
      scheduleFloorplanZoomCommit,
      stopFloorplanViewAnimation,
      svgAspectRatio,
    ],
  )

  useEffect(
    () => () => {
      if (floorplanZoomCommitTimerRef.current !== null) {
        window.clearTimeout(floorplanZoomCommitTimerRef.current)
      }
      if (floorplanRenderScaleCommitTimerRef.current !== null) {
        window.clearTimeout(floorplanRenderScaleCommitTimerRef.current)
      }
      floorplanViewportInteractionInProgressRef.current = false
      floorplanImperativeViewBoxRef.current = null
    },
    [],
  )

  const commitFloorplanPan = useCallback(() => {
    const nextViewport = latestViewportRef.current
    const pendingPose = floorplanPanPoseRef.current
    floorplanPanPoseRef.current = null
    floorplanViewportInteractionInProgressRef.current = false
    floorplanImperativeViewBoxRef.current = null
    if (nextViewport) {
      setViewport((current) =>
        floorplanViewportEquals(current, nextViewport) ? current : nextViewport,
      )
    }
    if (pendingPose) {
      publishFloorplanNavigationPose(
        pendingPose.localCenter,
        pendingPose.userRotationDeg,
        pendingPose.viewWidth,
      )
    }
  }, [publishFloorplanNavigationPose])

  const commitFloorplanRotation = useCallback(
    (rotationState: FloorplanRotationState) => {
      floorplanViewportInteractionInProgressRef.current = false
      floorplanImperativeViewBoxRef.current = null
      queueFloorplanRotationPresentationRestore(pendingFloorplanRotationRestoreRef, rotationState)
      setFloorplanUserRotationDeg((current) =>
        current === rotationState.latestUserRotationDeg
          ? current
          : rotationState.latestUserRotationDeg,
      )
      setViewport((current) =>
        floorplanViewportEquals(current, rotationState.latestViewport)
          ? current
          : rotationState.latestViewport,
      )
      publishFloorplanNavigationPose(
        rotationState.viewportCenterLocal,
        rotationState.latestUserRotationDeg,
        rotationState.latestViewport.width,
      )
    },
    [publishFloorplanNavigationPose],
  )

  // WASD and the orbit buttons in 2D-only view. The 3D canvas is paused there
  // (`renderPaused`), so the plan drives them itself — same keys and speed as
  // the camera — and hands the pose to 3D when the move ends.
  const keyboardPanKeysRef = useRef<KeyboardPanState>({
    forward: false,
    backward: false,
    left: false,
    right: false,
  })
  useEffect(() => {
    if (shownScene !== '2d') return
    const keys = keyboardPanKeysRef.current
    const motion = createKeyboardPanMotion()
    let frame: number | null = null
    const sceneRotationDeg = (userRotationDeg: number) =>
      FLOORPLAN_VIEW_ROTATION_DEG + userRotationDeg - buildingRotationDeg
    const step = () => {
      const viewport = latestViewportRef.current ?? latestFittedViewportRef.current
      if (!(viewport && advanceKeyboardPanMotion(motion, keys, performance.now()))) {
        frame = null
        resetKeyboardPanMotion(motion)
        commitFloorplanPan()
        return
      }
      const speed = keyboardPanSpeed(viewport.width)
      const next = {
        centerX: viewport.centerX + motion.stepX * speed,
        centerY: viewport.centerY - motion.stepY * speed,
        width: viewport.width,
      }
      const userRotationDeg = latestFloorplanUserRotationDegRef.current
      floorplanViewportInteractionInProgressRef.current = true
      applyFloorplanViewportImperatively(next)
      floorplanPanPoseRef.current = {
        localCenter: rotateSvgPoint(
          { x: next.centerX, y: next.centerY },
          -sceneRotationDeg(userRotationDeg),
        ),
        userRotationDeg,
        viewWidth: next.width,
      }
      frame = requestAnimationFrame(step)
    }
    const start = () => {
      if (frame === null) frame = requestAnimationFrame(step)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(isKeyboardPanKey(event.code) && acceptsKeyboardPan(event))) return
      syncKeyboardPanMotion(motion, keys, performance.now())
      if (setKeyboardPanKey(keys, event.code, true)) start()
      event.preventDefault()
      event.stopPropagation()
    }
    const onKeyUp = (event: KeyboardEvent) => {
      if (!isKeyboardPanKey(event.code)) return
      syncKeyboardPanMotion(motion, keys, performance.now())
      if (setKeyboardPanKey(keys, event.code, false)) {
        event.preventDefault()
        event.stopPropagation()
      }
    }
    const onBlur = () => clearKeyboardPanKeys(keys)
    // Same rule as the 3D buttons: snap to the nearest quarter turn, then turn one more.
    const orbit = (clockwise: boolean) => {
      const viewport = latestViewportRef.current ?? latestFittedViewportRef.current
      if (!viewport) return
      const userRotationDeg = latestFloorplanUserRotationDegRef.current
      const quarter = Math.PI / 2
      const azimuth =
        Math.round(cameraAzimuthFromFloorplanRotation(userRotationDeg) / quarter) * quarter +
        (clockwise ? -quarter : quarter)
      const nextRotationDeg = floorplanRotationFromCameraAzimuth(azimuth, userRotationDeg)
      const localCenter = rotateSvgPoint(
        { x: viewport.centerX, y: viewport.centerY },
        -sceneRotationDeg(userRotationDeg),
      )
      smoothFloorplanNavigationView(localCenter, nextRotationDeg, viewport.width)
      publishFloorplanNavigationPose(localCenter, nextRotationDeg, viewport.width)
    }
    const orbitClockwise = () => orbit(true)
    const orbitCounterClockwise = () => orbit(false)
    document.addEventListener('keydown', onKeyDown)
    document.addEventListener('keyup', onKeyUp)
    window.addEventListener('blur', onBlur)
    emitter.on('camera-controls:orbit-cw', orbitClockwise)
    emitter.on('camera-controls:orbit-ccw', orbitCounterClockwise)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('blur', onBlur)
      emitter.off('camera-controls:orbit-cw', orbitClockwise)
      emitter.off('camera-controls:orbit-ccw', orbitCounterClockwise)
      // A key released while 3D owns the keys would otherwise still read as
      // held when the plan takes them back; the camera clears its own the same way.
      clearKeyboardPanKeys(keys)
      if (frame !== null) {
        cancelAnimationFrame(frame)
        commitFloorplanPan()
      }
    }
  }, [
    applyFloorplanViewportImperatively,
    buildingRotationDeg,
    commitFloorplanPan,
    publishFloorplanNavigationPose,
    smoothFloorplanNavigationView,
    shownScene,
  ])

  useLayoutEffect(() => {
    flushFloorplanRotationPresentationRestore(pendingFloorplanRotationRestoreRef)
  })

  // Finalize imperative navigation when the floorplan closes so reopening
  // restores the last visible pose instead of stale React state.
  useEffect(() => {
    if (isFloorplanOpen) return
    stopFloorplanViewAnimation()
    const rotationState = floorplanRotationStateRef.current
    finalizeFloorplanNavigation({
      zoomPending:
        floorplanZoomCommitTimerRef.current !== null || floorplanZoomPoseRef.current !== null,
      panActive: panStateRef.current !== null,
      rotationState,
      commitZoom: commitFloorplanZoom,
      commitPan: commitFloorplanPan,
      commitRotation: commitFloorplanRotation,
    })
    floorplanSpacePanPressedRef.current = false
    panStateRef.current = null
    floorplanRotationStateRef.current = null
    floorplanViewportInteractionInProgressRef.current = false
    floorplanImperativeViewBoxRef.current = null
    setIsSpacePanPressed(false)
    setIsPanning(false)
    setIsRotatingFloorplan(false)
  }, [
    commitFloorplanPan,
    commitFloorplanRotation,
    commitFloorplanZoom,
    isFloorplanOpen,
    stopFloorplanViewAnimation,
  ])

  useEffect(() => {
    if (!isFloorplanOpen) return
    setMeasuredSceneBBox(null)

    if (!latestNavigationSyncPoseRef.current) {
      stopFloorplanViewAnimation()
      hasUserAdjustedViewportRef.current = false
      latestFloorplanUserRotationDegRef.current = 0
      latestViewportRef.current = null
      setFloorplanUserRotationDeg(0)
      setViewport(null)
    }
  }, [isFloorplanOpen, stopFloorplanViewAnimation])

  // Typing reshapes the plan's own draft without a pointer move.
  useEffect(() => {
    if (!draftStart) return
    return usePlacementTyping.subscribe((state, previous) => {
      if (state.fields === previous.fields && state.isActive === previous.isActive) return
      const pointer = wallDraftPointerRef.current
      if (!pointer) return
      setDraftEnd(
        (state.isActive &&
          resolveTypedWallEnd(
            draftStart,
            pointer,
            state.fields,
            placementTypingLengthOptions(unit, metricNotation),
            getSegmentGridStep(),
          )) ||
          pointer,
      )
    })
  }, [draftStart, metricNotation, setDraftEnd, unit])
  // Clearing an open wall draft drops a Polygon room in progress (nothing of
  // it was written); paths that keep it commit first.
  const clearWallPlacementDraft = useCallback(() => {
    discardWallPolygonDraft()
    setDraftStart(null)
    setWallChainFirstVertex(null)
    wallConstructionOptionsRef.current = undefined
    wallChainWallIdsRef.current = []
    wallRunReferenceRef.current = null
    setDraftEnd(null)
    wallDraftPointerRef.current = null
    usePlacementTyping.getState().clear()
    useSegmentDraftChain.getState().clear('wall')
    // A run pulled from a wall end ends with the plan's draft: back to Select.
    endWallPullRun()
  }, [setDraftEnd])
  const clearFencePlacementDraft = useCallback(() => {
    setFenceDraftStart(null)
    setFenceDraftEnd(null)
  }, [setFenceDraftEnd])
  const clearRoofPlacementDraft = useCallback(() => {
    const draft = useFloorplanDraftPreview.getState()
    draft.setRoofDraftStart(null)
    draft.setRoofDraftEnd(null)
  }, [])
  const clearCeilingPlacementDraft = useCallback(() => {
    setCeilingDraftPoints([])
  }, [])
  // Beside the 3D view its ceiling tool commits; in 2D-only view the plan does. Each keeps its own
  // corners, so a polygon begun under one owner must not be closed against the other's.
  useEffect(() => {
    if (shownScene) clearCeilingPlacementDraft()
  }, [clearCeilingPlacementDraft, shownScene])
  const clearSlabPlacementDraft = useCallback(() => {
    setSlabDraftPoints([])
    slabPlacementBaseRef.current = null
  }, [])
  const clearZonePlacementDraft = useCallback(() => {
    setZoneDraftPoints([])
  }, [])

  const clearWallEndpointDrag = useCallback(() => {
    wallEndpointDragRef.current = null
    setWallEndpointDraft(null)
    useWallSnapIndicator.getState().clear()
  }, [])
  const clearWallCurveDrag = useCallback(() => {
    wallCurveDragRef.current = null
    setWallCurveDraft(null)
  }, [])
  const clearSiteBoundaryInteraction = useCallback(() => {
    const draft = siteBoundaryDraftRef.current
    if (draft) {
      clearSiteBoundaryLivePreview(draft.siteId)
      const scope = useInteractionScope.getState().scope
      const activeHandleDrag =
        scope.kind === 'handle-drag' ? { nodeId: scope.nodeId, label: scope.handle } : null
      if (
        activeHandleDrag?.nodeId === draft.siteId &&
        activeHandleDrag.label === SITE_BOUNDARY_DRAG_LABEL
      ) {
        useInteractionScope.getState().endIf((sc) => sc.kind === 'handle-drag')
      }
    }

    siteBoundaryDraftRef.current = null
    setSiteVertexDragState(null)
    setSiteBoundaryDraft(null)
    setHoveredSiteHandleId(null)
  }, [clearSiteBoundaryLivePreview])
  const exitSiteEditingToSelect = useCallback(() => {
    setPhase('building')
    setMode('select')
  }, [setMode, setPhase])

  const clearDraft = useCallback(() => {
    clearWallPlacementDraft()
    clearFencePlacementDraft()
    clearRoofPlacementDraft()
    clearCeilingPlacementDraft()
    clearSlabPlacementDraft()
    clearZonePlacementDraft()
    clearWallEndpointDrag()
    clearWallCurveDrag()
    clearSiteBoundaryInteraction()
    setCursorPoint(null)
    // Drop any Figma-style alignment guide a draft branch left behind so it
    // doesn't linger after the tool deactivates / Esc / draft reset.
    useAlignmentGuides.getState().clear()
    useWallSnapIndicator.getState().clear()
  }, [
    clearFencePlacementDraft,
    clearCeilingPlacementDraft,
    clearRoofPlacementDraft,
    clearWallCurveDrag,
    clearSiteBoundaryInteraction,
    clearSlabPlacementDraft,
    clearWallEndpointDrag,
    clearWallPlacementDraft,
    clearZonePlacementDraft,
    setCursorPoint,
  ])

  useEffect(() => {
    if (isWallBuildActive || isFenceBuildActive || isRoofBuildActive || isPolygonDraftBuildActive) {
      return
    }

    clearDraft()
  }, [
    clearDraft,
    isFenceBuildActive,
    isPolygonDraftBuildActive,
    isRoofBuildActive,
    isWallBuildActive,
  ])

  useEffect(() => {
    const handleCancel = () => {
      if (endFloorplanWallTypingOnCancel()) return
      clearDraft()
    }

    emitter.on('tool:cancel', handleCancel)
    return () => {
      emitter.off('tool:cancel', handleCancel)
    }
  }, [clearDraft])

  // Split view: when the 3D wall tool stops drafting (auto-close,
  // T-junction, single-segment, cancel) it clears the published chain start.
  // That null clear must tear this panel's draft down too, or the 2D side
  // keeps a live draft that swallows typing keys against a chain the 3D
  // view already ended. Lives here (below `clearDraft`)
  // rather than beside the re-base subscription so the teardown stays
  // reachable.
  useEffect(() => {
    if (!(mode === 'build' && tool === 'wall')) return
    return useSegmentDraftChain.subscribe((state, previousState) => {
      if (state.wall === null && previousState.wall !== null) clearDraft()
    })
  }, [mode, tool, clearDraft])

  // A wall end's pull grip pressed in the plan opens the Walls run at that
  // end: start the plan's draft there, as if the end had been clicked. A pull
  // from the 3D view drafts there (the plan beside it follows its moves).
  const wallPullRun = useWallPullRun((state) => state.run)
  const seededWallPullSeqRef = useRef<number | null>(null)
  useEffect(() => {
    if (!(wallPullRun && wallPullRun.origin === '2d' && isWallBuildActive && levelId)) return
    if (seededWallPullSeqRef.current === wallPullRun.seq) return
    seededWallPullSeqRef.current = wallPullRun.seq
    const start = wallPullRun.start
    wallConstructionOptionsRef.current = resolveTerrainWallConstructionOptions(
      useScene.getState().nodes,
      levelId,
      start,
      useEditor.getState().toolDefaults.wall,
    )
    wallChainWallIdsRef.current = []
    wallRunReferenceRef.current = wallPullRun.reference
    setDraftStart(start)
    setWallChainFirstVertex(start)
    setDraftEnd(start)
    setCursorPoint(start)
  }, [isWallBuildActive, levelId, setCursorPoint, setDraftEnd, wallPullRun])

  const createZoneOnCurrentLevel = useCallback(
    (points: WallPlanPoint[]) => {
      if (!levelId) {
        return null
      }

      const { createNode, updateNode, nodes } = useScene.getState()
      const zone = newZone({
        name: nextZoneName(nodes),
        polygon: points.map(([x, z]) => [x, z] as [number, number]),
      })

      // Joining the focused unit rides in the zone's own undo step; selecting
      // the zone would end focus, so a painted unit keeps it instead.
      const focusedUnit = focusedUnitNode()
      runAsSingleSceneHistoryStep(useScene, () => {
        createNode(zone, levelId)
        if (focusedUnit) updateNode(focusedUnit.id, { members: [...focusedUnit.members, zone.id] })
      })
      sfxEmitter.emit('sfx:structure-build')
      if (!focusedUnit) setSelection({ zoneId: zone.id })
      return zone.id
    },
    [levelId, setSelection],
  )

  // Slab / ceiling are normally committed by their 3D registry tools (which
  // accumulate the same `grid:click` vertices the panel emits). That path is
  // dead in 2D-only view — the 3D canvas is `display:none`, so the tool never
  // commits. These local committers (mirroring `createZoneOnCurrentLevel`, and
  // the tools' own `commitSlab/CeilingDrawing`) are called ONLY in 2D-only view
  // so split / 3D keep their single-owner tool commit (no double-create).
  const createSlabOnCurrentLevel = useCallback(
    (points: WallPlanPoint[], baseElevation: number | null) => {
      if (!levelId) {
        return null
      }
      const { createNode, nodes } = useScene.getState()
      const slabCount = Object.values(nodes).filter((node) => node.type === 'slab').length
      const defaults = useEditor.getState().toolDefaults.slab ?? {}
      const authored = SlabNodeSchema.parse({
        ...defaults,
        name: `Slab ${slabCount + 1}`,
        polygon: points.map(([x, z]) => [x, z] as [number, number]),
      })
      const slab = {
        ...authored,
        elevation: resolveSlabPlacementElevation(authored, baseElevation),
      }
      createNode(slab, levelId)
      sfxEmitter.emit('sfx:structure-build')
      setSelection({ selectedIds: [slab.id] })
      return slab.id
    },
    [levelId, setSelection],
  )

  const createCeilingOnCurrentLevel = useCallback(
    (points: WallPlanPoint[]) => {
      if (!levelId) {
        return null
      }
      const { createNode, nodes } = useScene.getState()
      const ceilingCount = Object.values(nodes).filter((node) => node.type === 'ceiling').length
      const defaults = useEditor.getState().toolDefaults.ceiling ?? {}
      const ceiling = CeilingNodeSchema.parse({
        ...defaults,
        name: `Ceiling ${ceilingCount + 1}`,
        polygon: points.map(([x, z]) => [x, z] as [number, number]),
      })
      createNode(ceiling, levelId)
      sfxEmitter.emit('sfx:structure-build')
      setSelection({ selectedIds: [ceiling.id] })
      return ceiling.id
    },
    [levelId, setSelection],
  )

  useEffect(() => {
    if (!isStairBuildActive) {
      useStairBuildPreview.getState().reset()
      return
    }
  }, [isStairBuildActive])

  useEffect(() => {
    if (!isItemPlacementPreviewActive) {
      return
    }

    const refreshFloorplanItemPreview = () => {
      scheduleMovingFloorplanNodeRefresh()
    }

    emitter.on('grid:move', refreshFloorplanItemPreview)
    emitter.on('wall:enter', refreshFloorplanItemPreview as any)
    emitter.on('wall:move', refreshFloorplanItemPreview as any)
    emitter.on('wall:leave', refreshFloorplanItemPreview as any)
    emitter.on('ceiling:enter', refreshFloorplanItemPreview as any)
    emitter.on('ceiling:move', refreshFloorplanItemPreview as any)
    emitter.on('ceiling:leave', refreshFloorplanItemPreview as any)
    emitter.on('item:enter', refreshFloorplanItemPreview as any)
    emitter.on('item:move', refreshFloorplanItemPreview as any)
    emitter.on('item:leave', refreshFloorplanItemPreview as any)

    return () => {
      emitter.off('grid:move', refreshFloorplanItemPreview)
      emitter.off('wall:enter', refreshFloorplanItemPreview as any)
      emitter.off('wall:move', refreshFloorplanItemPreview as any)
      emitter.off('wall:leave', refreshFloorplanItemPreview as any)
      emitter.off('ceiling:enter', refreshFloorplanItemPreview as any)
      emitter.off('ceiling:move', refreshFloorplanItemPreview as any)
      emitter.off('ceiling:leave', refreshFloorplanItemPreview as any)
      emitter.off('item:enter', refreshFloorplanItemPreview as any)
      emitter.off('item:move', refreshFloorplanItemPreview as any)
      emitter.off('item:leave', refreshFloorplanItemPreview as any)
    }
  }, [isItemPlacementPreviewActive, scheduleMovingFloorplanNodeRefresh])

  // Subscribe to the live-transforms store so rotation/position changes that
  // *don't* go through pointer events still refresh the floorplan — e.g. R/T
  // keyboard rotation during placement updates `useLiveTransforms` but emits
  // no grid:move, so without this the floorplan was stale until the user
  // moved the cursor.
  useEffect(() => {
    if (!isItemPlacementPreviewActive) return
    const unsubscribe = useLiveTransforms.subscribe((state, prev) => {
      if (state.transforms !== prev.transforms) {
        scheduleMovingFloorplanNodeRefresh()
      }
    })
    return unsubscribe
  }, [isItemPlacementPreviewActive, scheduleMovingFloorplanNodeRefresh])

  useEffect(() => {
    if (!(movingNode?.type === 'door' || movingNode?.type === 'window')) {
      return
    }

    const movingOpeningId = movingNode.id
    const refreshOpeningPreview = () => {
      scheduleMovingFloorplanNodeRefresh()
    }

    refreshOpeningPreview()

    const unsubscribe = useLiveTransforms.subscribe((state, previousState) => {
      const nextTransform = state.transforms.get(movingOpeningId)
      const previousTransform = previousState.transforms.get(movingOpeningId)

      if (nextTransform !== previousTransform) {
        refreshOpeningPreview()
      }
    })

    return unsubscribe
  }, [movingNode, scheduleMovingFloorplanNodeRefresh])

  useEffect(() => {
    if (movingNode?.type !== 'fence') {
      return
    }

    const movingFence = fences.find((fence) => fence.id === movingNode.id)
    const watchedFenceIds = new Set<FenceNode['id']>([movingNode.id])

    if (movingFence) {
      for (const fence of fences) {
        if (fence.id === movingFence.id) {
          continue
        }

        if (
          pointsEqual(fence.start, movingFence.start) ||
          pointsEqual(fence.start, movingFence.end) ||
          pointsEqual(fence.end, movingFence.start) ||
          pointsEqual(fence.end, movingFence.end)
        ) {
          watchedFenceIds.add(fence.id)
        }
      }
    }

    const refreshFencePreview = () => {
      scheduleMovingFloorplanNodeRefresh()
    }

    refreshFencePreview()

    const unsubscribe = useLiveTransforms.subscribe((state, previousState) => {
      for (const fenceId of watchedFenceIds) {
        if (state.transforms.get(fenceId) !== previousState.transforms.get(fenceId)) {
          refreshFencePreview()
          break
        }
      }
    })

    return unsubscribe
  }, [fences, movingNode, scheduleMovingFloorplanNodeRefresh])

  useEffect(() => {
    if (!(movingNode?.type === 'roof' || movingNode?.type === 'roof-segment')) {
      return
    }

    const movingRoofNodeId = movingNode.id
    const refreshRoofPreview = () => {
      scheduleMovingFloorplanNodeRefresh()
    }

    refreshRoofPreview()

    const unsubscribe = useLiveTransforms.subscribe((state, previousState) => {
      const nextTransform = state.transforms.get(movingRoofNodeId)
      const previousTransform = previousState.transforms.get(movingRoofNodeId)

      if (nextTransform !== previousTransform) {
        refreshRoofPreview()
      }
    })

    return unsubscribe
  }, [movingNode, scheduleMovingFloorplanNodeRefresh])

  useEffect(() => {
    if (movingNode?.type !== 'spawn') {
      return
    }

    const movingSpawnId = movingNode.id
    const refreshSpawnPreview = () => {
      scheduleMovingFloorplanNodeRefresh()
    }

    refreshSpawnPreview()

    const unsubscribe = useLiveTransforms.subscribe((state, previousState) => {
      const nextTransform = state.transforms.get(movingSpawnId)
      const previousTransform = previousState.transforms.get(movingSpawnId)

      if (nextTransform !== previousTransform) {
        refreshSpawnPreview()
      }
    })

    return unsubscribe
  }, [movingNode, scheduleMovingFloorplanNodeRefresh])

  // Read by the typed-entry listener, registered once so it stays ahead of
  // the global shortcuts.
  const wallTypingSourceRef = useRef({
    draftStart: null as WallPlanPoint | null,
    lengthOptions: placementTypingLengthOptions(unit, metricNotation),
  })
  wallTypingSourceRef.current = {
    draftStart: isWallBuildActive ? draftStart : null,
    lengthOptions: placementTypingLengthOptions(unit, metricNotation),
  }
  useEffect(
    () =>
      installFloorplanWallTypingKeys({
        getDraft: () => {
          const { draftStart: start, lengthOptions } = wallTypingSourceRef.current
          if (!start) return null
          const pointer =
            wallDraftPointerRef.current ?? useFloorplanDraftPreview.getState().wallDraftEnd ?? start
          return { start, pointer, lengthOptions }
        },
        commit: (pointer) => wallPlacementPointRef.current?.(pointer),
      }),
    [],
  )

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      const isEditableTarget =
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement ||
        Boolean(target?.isContentEditable)

      if (isEditableTarget) {
        return
      }

      if (event.code === 'Space' && isFloorplanOpen) {
        event.preventDefault()
        floorplanSpacePanPressedRef.current = true
        setIsSpacePanPressed(true)
      }

      if (event.key === 'Shift') {
        setShiftPressed(true)
      }

      if (
        isStairBuildActive &&
        visibleScene(useEditor.getState()) === '2d' &&
        (event.key === 'r' || event.key === 'R')
      ) {
        useStairBuildPreview.getState().rotateBy(Math.PI / 4)
      } else if (
        isStairBuildActive &&
        visibleScene(useEditor.getState()) === '2d' &&
        (event.key === 't' || event.key === 'T')
      ) {
        useStairBuildPreview.getState().rotateBy(-Math.PI / 4)
      }

      if (
        (movingNode?.type === 'stair' ||
          movingNode?.type === 'item' ||
          movingNode?.type === 'spawn') &&
        (event.key === 'r' || event.key === 'R' || event.key === 't' || event.key === 'T')
      ) {
        setMovingFloorplanNodeRevision((current) => current + 1)
      }

      setRotationModifierPressed(
        event.key === 'Meta' || event.key === 'Control' || event.metaKey || event.ctrlKey,
      )
    }
    const handleKeyUp = (event: KeyboardEvent) => {
      if (event.code === 'Space') {
        floorplanSpacePanPressedRef.current = false
        setIsSpacePanPressed(false)
      }

      if (event.key === 'Shift') {
        setShiftPressed(false)
      }

      setRotationModifierPressed(event.metaKey || event.ctrlKey)
    }
    const handleBlur = () => {
      floorplanSpacePanPressedRef.current = false
      setIsSpacePanPressed(false)
      setShiftPressed(false)
      setRotationModifierPressed(false)
    }

    window.addEventListener('keydown', handleKeyDown)
    window.addEventListener('keyup', handleKeyUp)
    window.addEventListener('blur', handleBlur)

    return () => {
      window.removeEventListener('keydown', handleKeyDown)
      window.removeEventListener('keyup', handleKeyUp)
      window.removeEventListener('blur', handleBlur)
    }
  }, [
    isFloorplanOpen,
    isStairBuildActive,
    movingNode,
    isWallBuildActive,
    draftStart,
    unit,
    metricNotation,
    setDraftEnd,
  ])

  useEffect(() => {
    const handleWindowPointerMove = (event: PointerEvent) => {
      const guideInteraction = guideInteractionRef.current
      if (guideInteraction && event.pointerId === guideInteraction.pointerId) {
        event.preventDefault()

        const svgPoint = getSvgPointFromClientPoint(event.clientX, event.clientY)
        if (!svgPoint) {
          return
        }

        const bypassSnap = shiftPressed || event.shiftKey
        const nextDraft =
          guideInteraction.mode === 'rotate'
            ? buildGuideRotationDraft(guideInteraction, svgPoint, bypassSnap)
            : guideInteraction.mode === 'translate'
              ? buildGuideTranslateDraft(guideInteraction, svgPoint)
              : buildGuideResizeDraft(guideInteraction, svgPoint)

        if (areGuideTransformDraftsEqual(guideTransformDraftRef.current, nextDraft)) {
          return
        }

        guideTransformDraftRef.current = nextDraft
        setGuideTransformDraft(nextDraft)
        return
      }

      const pendingFenceDrag = pendingFenceDragRef.current
      if (pendingFenceDrag && event.pointerId === pendingFenceDrag.pointerId) {
        const dragDistance = Math.hypot(
          event.clientX - pendingFenceDrag.startClientX,
          event.clientY - pendingFenceDrag.startClientY,
        )

        if (dragDistance < FLOORPLAN_MARQUEE_DRAG_THRESHOLD_PX) {
          return
        }

        pendingFenceDragRef.current = null

        const fenceNode = useScene.getState().nodes[pendingFenceDrag.fenceId as AnyNodeId]
        if (!(fenceNode && fenceNode.type === 'fence')) {
          return
        }

        const suppressClick = (clickEvent: MouseEvent) => {
          clickEvent.stopImmediatePropagation()
          clickEvent.preventDefault()
          window.removeEventListener('click', suppressClick, true)
        }
        window.addEventListener('click', suppressClick, true)
        requestAnimationFrame(() => {
          window.removeEventListener('click', suppressClick, true)
        })

        sfxEmitter.emit('sfx:item-pick')
        setMovingNode(fenceNode)
        setSelection({ selectedIds: [] })
        return
      }

      const dragState = wallEndpointDragRef.current
      if (dragState && event.pointerId === dragState.pointerId) {
        event.preventDefault()

        const planPoint = getPlanPointFromClientPoint(event.clientX, event.clientY)
        if (!planPoint) {
          return
        }

        // Wall endpoint move: snapping follows the active mode; there is no
        // held-key bypass.
        const snapResult = snapWallDraftPointDetailed({
          point: planPoint,
          walls,
          ignoreWallIds: [dragState.wallId],
          magnetic: isMagneticSnapActive(),
        })
        const snappedPoint = snapResult.point
        // Magnetic beacon at the endpoint when it locked onto existing geometry.
        useWallSnapIndicator
          .getState()
          .set(
            snapResult.snap
              ? { x: snappedPoint[0], z: snappedPoint[1], kind: snapResult.snap }
              : null,
          )

        if (pointsEqual(dragState.currentPoint, snappedPoint)) {
          return
        }

        dragState.currentPoint = snappedPoint
        setCursorPoint(snappedPoint)
        setWallEndpointDraft((previousDraft) => {
          const primaryDraft = buildWallEndpointDraft(
            dragState.wallId,
            dragState.endpoint,
            dragState.fixedPoint,
            snappedPoint,
          )
          const linkedWallUpdates = getLinkedWallUpdates(
            dragState.linkedWalls,
            dragState.originalStart,
            dragState.originalEnd,
            primaryDraft.start,
            primaryDraft.end,
          )
          const nextDraft = buildWallEndpointDraft(
            dragState.wallId,
            dragState.endpoint,
            dragState.fixedPoint,
            snappedPoint,
            linkedWallUpdates,
          )

          if (
            !(
              previousDraft &&
              pointsEqual(previousDraft.start, nextDraft.start) &&
              pointsEqual(previousDraft.end, nextDraft.end)
            )
          ) {
            sfxEmitter.emit('sfx:grid-snap')
          }

          return nextDraft
        })
        return
      }

      const curveDragState = wallCurveDragRef.current
      if (!curveDragState || event.pointerId !== curveDragState.pointerId) {
        return
      }

      event.preventDefault()

      const planPoint = getPlanPointFromClientPoint(event.clientX, event.clientY)
      const wall = wallById.get(curveDragState.wallId)
      if (!(planPoint && wall)) {
        return
      }

      const chord = getWallChordFrame(wall)
      const snappedPoint: WallPlanPoint = [snapToHalf(planPoint[0]), snapToHalf(planPoint[1])]
      const rawCurveOffset = -(
        (snappedPoint[0] - chord.midpoint.x) * chord.normal.x +
        (snappedPoint[1] - chord.midpoint.y) * chord.normal.y
      )
      const nextCurveOffset = normalizeWallCurveOffset(wall, snapToHalf(rawCurveOffset))

      if (curveDragState.currentCurveOffset === nextCurveOffset) {
        return
      }

      curveDragState.currentCurveOffset = nextCurveOffset
      setWallCurveDraft({ wallId: wall.id, curveOffset: nextCurveOffset })
      setCursorPoint(snappedPoint)
      sfxEmitter.emit('sfx:grid-snap')
    }

    const commitGuideInteraction = (event: PointerEvent) => {
      const interaction = guideInteractionRef.current
      if (!interaction || event.pointerId !== interaction.pointerId) {
        return
      }

      event.preventDefault()

      const guide = guideById.get(interaction.guideId)
      if (!guide) {
        clearGuideInteraction()
        return
      }

      const svgPoint = getSvgPointFromClientPoint(event.clientX, event.clientY)
      const bypassSnap = shiftPressed || event.shiftKey
      const nextDraft = svgPoint
        ? interaction.mode === 'rotate'
          ? buildGuideRotationDraft(interaction, svgPoint, bypassSnap)
          : interaction.mode === 'translate'
            ? buildGuideTranslateDraft(interaction, svgPoint)
            : buildGuideResizeDraft(interaction, svgPoint)
        : guideTransformDraftRef.current

      if (nextDraft && !doesGuideMatchDraft(guide, nextDraft)) {
        updateNode(guide.id, {
          position: [nextDraft.position[0], guide.position[1], nextDraft.position[1]] as [
            number,
            number,
            number,
          ],
          rotation: [guide.rotation[0], nextDraft.rotation, guide.rotation[2]] as [
            number,
            number,
            number,
          ],
          scale: nextDraft.scale,
          scaleReference: transformGuideScaleReference(guide, nextDraft),
        })
      }

      clearGuideInteraction()
    }

    const cancelGuideInteraction = (event: PointerEvent) => {
      const interaction = guideInteractionRef.current
      if (!interaction || event.pointerId !== interaction.pointerId) {
        return
      }

      clearGuideInteraction()
    }

    const commitWallEndpointDrag = (event: PointerEvent) => {
      const dragState = wallEndpointDragRef.current
      if (!dragState || event.pointerId !== dragState.pointerId) {
        return
      }

      const wall = wallById.get(dragState.wallId)
      if (wall) {
        const primaryDraft = buildWallEndpointDraft(
          dragState.wallId,
          dragState.endpoint,
          dragState.fixedPoint,
          dragState.currentPoint,
        )
        const nextDraft = buildWallEndpointDraft(
          dragState.wallId,
          dragState.endpoint,
          dragState.fixedPoint,
          dragState.currentPoint,
          getLinkedWallUpdates(
            dragState.linkedWalls,
            dragState.originalStart,
            dragState.originalEnd,
            primaryDraft.start,
            primaryDraft.end,
          ),
        )
        const commitUpdates = getWallEndpointDraftUpdates(nextDraft).filter((update) => {
          const currentWall = wallById.get(update.id)
          return (
            currentWall &&
            !(
              pointsEqual(update.start, currentWall.start) &&
              pointsEqual(update.end, currentWall.end)
            )
          )
        })

        if (commitUpdates.length > 0 && isSegmentLongEnough(nextDraft.start, nextDraft.end)) {
          useScene.getState().updateNodes(
            commitUpdates.map((update) => ({
              id: update.id as AnyNodeId,
              data: {
                start: update.start,
                end: update.end,
              },
            })),
          )
          sfxEmitter.emit('sfx:structure-build')
        }
      }

      clearWallEndpointDrag()
      setCursorPoint(null)
    }

    const commitWallCurveDrag = (event: PointerEvent) => {
      const dragState = wallCurveDragRef.current
      if (!dragState || event.pointerId !== dragState.pointerId) {
        return
      }

      const wall = wallById.get(dragState.wallId)
      if (wall) {
        const nextCurveOffset = normalizeWallCurveOffset(wall, dragState.currentCurveOffset)
        const currentCurveOffset = normalizeWallCurveOffset(wall, wall.curveOffset ?? 0)
        if (nextCurveOffset !== currentCurveOffset) {
          updateNode(wall.id, { curveOffset: nextCurveOffset })
          sfxEmitter.emit('sfx:structure-build')
        }
      }

      clearWallCurveDrag()
      setCursorPoint(null)
    }

    const cancelWallEndpointDrag = (event: PointerEvent) => {
      const dragState = wallEndpointDragRef.current
      if (!dragState || event.pointerId !== dragState.pointerId) {
        return
      }

      clearWallEndpointDrag()
      setCursorPoint(null)
    }

    const cancelWallCurveDrag = (event: PointerEvent) => {
      const dragState = wallCurveDragRef.current
      if (!dragState || event.pointerId !== dragState.pointerId) {
        return
      }

      clearWallCurveDrag()
      setCursorPoint(null)
    }

    const clearPendingFenceDrag = (event: PointerEvent) => {
      const pendingFenceDrag = pendingFenceDragRef.current
      if (!pendingFenceDrag || event.pointerId !== pendingFenceDrag.pointerId) {
        return
      }

      pendingFenceDragRef.current = null
    }

    window.addEventListener('pointermove', handleWindowPointerMove)
    window.addEventListener('pointerup', clearPendingFenceDrag)
    window.addEventListener('pointercancel', clearPendingFenceDrag)
    window.addEventListener('pointerup', commitGuideInteraction)
    window.addEventListener('pointercancel', cancelGuideInteraction)
    window.addEventListener('pointerup', commitWallEndpointDrag)
    window.addEventListener('pointercancel', cancelWallEndpointDrag)
    window.addEventListener('pointerup', commitWallCurveDrag)
    window.addEventListener('pointercancel', cancelWallCurveDrag)

    return () => {
      window.removeEventListener('pointermove', handleWindowPointerMove)
      window.removeEventListener('pointerup', clearPendingFenceDrag)
      window.removeEventListener('pointercancel', clearPendingFenceDrag)
      window.removeEventListener('pointerup', commitGuideInteraction)
      window.removeEventListener('pointercancel', cancelGuideInteraction)
      window.removeEventListener('pointerup', commitWallEndpointDrag)
      window.removeEventListener('pointercancel', cancelWallEndpointDrag)
      window.removeEventListener('pointerup', commitWallCurveDrag)
      window.removeEventListener('pointercancel', cancelWallCurveDrag)
    }
  }, [
    clearWallCurveDrag,
    clearGuideInteraction,
    clearWallEndpointDrag,
    getSvgPointFromClientPoint,
    guideById,
    getPlanPointFromClientPoint,
    setMovingNode,
    setSelection,
    shiftPressed,
    updateNode,
    wallById,
    walls,
    setCursorPoint,
  ])

  useEffect(() => {
    pendingFenceDragRef.current = null
    clearWallEndpointDrag()
    clearWallCurveDrag()
  }, [clearWallCurveDrag, clearWallEndpointDrag])

  useEffect(() => {
    if (canUseSiteBoundaryVertexHandles) {
      return
    }

    clearSiteBoundaryInteraction()
  }, [canUseSiteBoundaryVertexHandles, clearSiteBoundaryInteraction])

  useEffect(() => {
    const dragState = siteVertexDragState
    if (!dragState) {
      return
    }

    const handleWindowPointerMove = (event: PointerEvent) => {
      if (event.pointerId !== dragState.pointerId) {
        return
      }

      event.preventDefault()

      const planPoint = getPlanPointFromClientPoint(event.clientX, event.clientY)
      if (!planPoint) {
        return
      }

      const snappedPoint: WallPlanPoint = [snapToHalf(planPoint[0]), snapToHalf(planPoint[1])]
      setCursorPoint(snappedPoint)

      const currentDraft = siteBoundaryDraftRef.current
      if (!currentDraft || currentDraft.siteId !== dragState.siteId) {
        return
      }

      const currentPoint = currentDraft.polygon[dragState.vertexIndex]
      if (currentPoint && pointsEqual(currentPoint, snappedPoint)) {
        return
      }

      sfxEmitter.emit('sfx:grid-snap')

      const nextPolygon = [...currentDraft.polygon]
      nextPolygon[dragState.vertexIndex] = snappedPoint
      const nextDraft = {
        ...currentDraft,
        polygon: nextPolygon,
      }
      siteBoundaryDraftRef.current = nextDraft
      setSiteBoundaryDraft(nextDraft)
      setSiteBoundaryLivePreview(dragState.siteId, nextPolygon)
    }

    const commitSiteVertexDrag = (event: PointerEvent) => {
      if (event.pointerId !== dragState.pointerId) {
        return
      }

      const draft = siteBoundaryDraftRef.current
      const worldPolygon = draft ? siteBoundaryWorldPolygon(draft.polygon) : null
      if (
        draft &&
        worldPolygon &&
        site &&
        draft.siteId === site.id &&
        !polygonsEqual(worldPolygon, site.polygon?.points ?? [])
      ) {
        const suppressClick = (clickEvent: MouseEvent) => {
          clickEvent.stopImmediatePropagation()
          clickEvent.preventDefault()
          window.removeEventListener('click', suppressClick, true)
        }
        window.addEventListener('click', suppressClick, true)
        requestAnimationFrame(() => {
          window.removeEventListener('click', suppressClick, true)
        })

        updateNode(draft.siteId, {
          polygon: {
            type: 'polygon',
            points: worldPolygon,
          },
        })
        sfxEmitter.emit('sfx:structure-build')
      }

      clearSiteBoundaryInteraction()
      exitSiteEditingToSelect()
      setCursorPoint(null)
    }

    const cancelSiteVertexDrag = (event: PointerEvent) => {
      if (event.pointerId !== dragState.pointerId) {
        return
      }

      clearSiteBoundaryInteraction()
      exitSiteEditingToSelect()
      setCursorPoint(null)
    }

    window.addEventListener('pointermove', handleWindowPointerMove)
    window.addEventListener('pointerup', commitSiteVertexDrag)
    window.addEventListener('pointercancel', cancelSiteVertexDrag)

    return () => {
      window.removeEventListener('pointermove', handleWindowPointerMove)
      window.removeEventListener('pointerup', commitSiteVertexDrag)
      window.removeEventListener('pointercancel', cancelSiteVertexDrag)
    }
  }, [
    clearSiteBoundaryInteraction,
    exitSiteEditingToSelect,
    getPlanPointFromClientPoint,
    setSiteBoundaryLivePreview,
    site,
    siteBoundaryWorldPolygon,
    siteVertexDragState,
    updateNode,
    setCursorPoint,
  ])

  useEffect(() => {
    return () => {
      setFloorplanHovered(false)
    }
  }, [setFloorplanHovered])

  const handleNavigationPointerDown = useCallback(
    (event: ReactPointerEvent<SVGSVGElement>) => {
      if (event.button === 1 || (event.button === 0 && floorplanSpacePanPressedRef.current)) {
        event.preventDefault()
        event.stopPropagation()

        floorplanNavigationSyncScheduler.flush()
        if (floorplanZoomCommitTimerRef.current !== null) commitFloorplanZoom()
        stopFloorplanViewAnimation()
        floorplanNavigationClickSuppressedRef.current = true
        const currentViewport = latestViewportRef.current ?? latestFittedViewportRef.current
        if (!currentViewport) return
        floorplanViewportInteractionInProgressRef.current = true
        panStateRef.current = {
          pointerId: event.pointerId,
          clientX: event.clientX,
          clientY: event.clientY,
          centerSvg: {
            x: currentViewport.centerX,
            y: currentViewport.centerY,
          },
        }
        setIsPanning(true)
        setCursorPoint(null)
        setFloorplanCursorPosition(null)

        event.currentTarget.setPointerCapture(event.pointerId)
        return
      }

      if (event.button !== 2) {
        return
      }

      event.preventDefault()
      event.stopPropagation()

      floorplanNavigationSyncScheduler.flush()
      if (floorplanZoomCommitTimerRef.current !== null) commitFloorplanZoom()
      stopFloorplanViewAnimation()
      const currentViewport = latestViewportRef.current ?? latestFittedViewportRef.current
      const svg = svgRef.current
      if (!(currentViewport && svg)) return
      const currentUserRotationDeg = latestFloorplanUserRotationDegRef.current
      const currentSceneRotationDeg =
        FLOORPLAN_VIEW_ROTATION_DEG + currentUserRotationDeg - buildingRotationDeg
      const viewportCenterLocal = rotateSvgPoint(
        { x: currentViewport.centerX, y: currentViewport.centerY },
        -currentSceneRotationDeg,
      )
      const svgStyle = {
        transform: svg.style.transform,
        transformOrigin: svg.style.transformOrigin,
        willChange: svg.style.willChange,
      }
      floorplanViewportInteractionInProgressRef.current = true
      svg.style.transformOrigin = 'center'
      svg.style.willChange = 'transform'
      floorplanRotationStateRef.current = {
        pointerId: event.pointerId,
        startClientX: event.clientX,
        initialUserRotationDeg: currentUserRotationDeg,
        viewportCenterLocal,
        svg,
        svgStyle,
        latestUserRotationDeg: currentUserRotationDeg,
        latestViewport: currentViewport,
      }
      setIsRotatingFloorplan(true)
      setCursorPoint(null)
      setFloorplanCursorPosition(null)

      event.currentTarget.setPointerCapture(event.pointerId)
    },
    [
      commitFloorplanZoom,
      buildingRotationDeg,
      floorplanNavigationSyncScheduler,
      setFloorplanCursorPosition,
      setCursorPoint,
      stopFloorplanViewAnimation,
    ],
  )

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<SVGSVGElement>) => {
      if (event.button === 0) {
        if (!isScreenSelectionToolActive || event.defaultPrevented) {
          return
        }

        const target = event.target instanceof Element ? event.target : null
        if (target?.closest('[data-node-id]')) {
          return
        }

        const viewer = useViewer.getState()
        if (
          viewer.cameraDragging ||
          viewer.inputDragging ||
          isBoxSelectPointerSuppressed(event.nativeEvent)
        ) {
          return
        }

        floorplanScreenSelectionRef.current = {
          pointerId: event.pointerId,
          startClientX: event.clientX,
          startClientY: event.clientY,
          currentClientX: event.clientX,
          currentClientY: event.clientY,
          isDragging: false,
        }
        setPreviewSelectedIds([])
        return
      }
    },
    [isScreenSelectionToolActive, setPreviewSelectedIds],
  )

  const endFloorplanNavigation = useCallback(
    (event?: ReactPointerEvent<SVGSVGElement>) => {
      const wasPanning = panStateRef.current !== null
      const rotationState = floorplanRotationStateRef.current
      if (
        event &&
        (panStateRef.current || floorplanRotationStateRef.current) &&
        event.currentTarget.hasPointerCapture(event.pointerId)
      ) {
        event.currentTarget.releasePointerCapture(event.pointerId)
      }

      panStateRef.current = null
      floorplanRotationStateRef.current = null
      if (wasPanning) commitFloorplanPan()
      if (rotationState) commitFloorplanRotation(rotationState)
      setIsPanning(false)
      setIsRotatingFloorplan(false)

      window.setTimeout(() => {
        floorplanNavigationClickSuppressedRef.current = false
      }, 0)
    },
    [commitFloorplanPan, commitFloorplanRotation],
  )

  const hoveredWallIdRef = useRef<string | null>(null)
  const hoveredCeilingIdRef = useRef<string | null>(null)
  const emitFloorplanWallLeave = useCallback((wallId: string | null) => {
    if (!wallId) {
      return
    }

    const wallNode = useScene.getState().nodes[wallId as AnyNodeId]
    if (wallNode?.type !== 'wall') {
      return
    }

    emitter.emit('wall:leave', {
      node: wallNode,
      position: [0, 0, 0],
      localPosition: [0, 0, 0],
      stopPropagation: () => {},
    } as any)
  }, [])
  // Emits `planPoint` unchanged — callers own snapping. Re-quantizing here
  // (the old behaviour) destroyed magnetic corner / midpoint snaps the draft
  // branches had already resolved, desyncing the 2D pipeline from the 3D
  // tools that subscribe to these grid events.
  const emitFloorplanGridEvent = useCallback(
    (
      eventType: 'move' | 'click' | 'double-click' | 'pointerdown' | 'pointerup',
      planPoint: WallPlanPoint,
      nativeEvent: ReactMouseEvent<SVGSVGElement> | ReactPointerEvent<SVGSVGElement>,
    ) => {
      const cos = Math.cos(buildingRotationY)
      const sin = Math.sin(buildingRotationY)
      const worldX = buildingPosition[0] + planPoint[0] * cos + planPoint[1] * sin
      const worldZ = buildingPosition[2] - planPoint[0] * sin + planPoint[1] * cos

      // On sculpted ground the grid Y is the terrain height under the plan point,
      // not the flat storey plane. There is no XZ correction to make here — the
      // plan view's ray is vertical by construction, so the skew the 3D path has
      // to march for cannot happen — but the Y still has to be the ground's, or a
      // wall drafted in 2D lands at the datum while the same wall drafted in 3D
      // lands on the hillside.
      const groundY = groundHeightAt(worldX, worldZ, floorplanGridWorldY)
      const worldY = groundY ?? floorplanGridWorldY
      const localY = groundY === null ? floorplanGridLocalY : groundY - buildingPosition[1]
      const planScene =
        nativeEvent.currentTarget.querySelector<SVGGraphicsElement>('[data-floorplan-scene]')
      const screenMatrix = planScene?.getScreenCTM()

      const gridEvent: EditorGridEvent = {
        nativeEvent: nativeEvent.nativeEvent as any,
        position: [worldX, worldY, worldZ],
        localPosition: [planPoint[0], localY, planPoint[1]],
        screenProjection: screenMatrix
          ? {
              pointer: [nativeEvent.clientX, nativeEvent.clientY],
              localToScreen: [
                screenMatrix.a,
                screenMatrix.b,
                screenMatrix.c,
                screenMatrix.d,
                screenMatrix.e,
                screenMatrix.f,
              ],
            }
          : undefined,
      }
      emitter.emit(`grid:${eventType}` as any, gridEvent)
    },
    [buildingPosition, buildingRotationY, floorplanGridLocalY, floorplanGridWorldY],
  )

  // Build a synthetic `CeilingEvent` from a 2D plan point so the placement
  // coordinator's existing ceiling handlers (which expect the same payload
  // shape the 3D raycaster produces) can drive a ceiling-attached item
  // placement from the floor plan. Returns null if the ceiling mesh isn't
  // registered yet — the placement strategy needs `event.object` for the
  // ceiling-local↔world transform.
  const buildFloorplanCeilingEventPayload = useCallback(
    (
      ceiling: CeilingNode,
      planPoint: WallPlanPoint,
      nativeEvent?: ReactMouseEvent<SVGSVGElement> | ReactPointerEvent<SVGSVGElement>,
    ) => {
      const ceilingMesh = sceneRegistry.nodes.get(ceiling.id as AnyNodeId)
      if (!ceilingMesh) return null

      const cos = Math.cos(buildingRotationY)
      const sin = Math.sin(buildingRotationY)
      const worldX = buildingPosition[0] + planPoint[0] * cos + planPoint[1] * sin
      const worldZ = buildingPosition[2] - planPoint[0] * sin + planPoint[1] * cos
      const worldY = ceilingMesh.getWorldPosition(new Vector3()).y
      const localVec = ceilingMesh.worldToLocal(new Vector3(worldX, worldY, worldZ))

      return {
        node: ceiling,
        position: [worldX, worldY, worldZ] as [number, number, number],
        localPosition: [localVec.x, localVec.y, localVec.z] as [number, number, number],
        normal: [0, -1, 0] as [number, number, number],
        object: ceilingMesh,
        stopPropagation: () => {},
        nativeEvent: nativeEvent?.nativeEvent,
      }
    },
    [buildingPosition, buildingRotationY],
  )

  const emitFloorplanCeilingLeave = useCallback((ceilingId: string | null) => {
    if (!ceilingId) return
    const ceilingNode = useScene.getState().nodes[ceilingId as AnyNodeId]
    if (ceilingNode?.type !== 'ceiling') return

    emitter.emit('ceiling:leave', {
      node: ceilingNode,
      position: [0, 0, 0],
      localPosition: [0, 0, 0],
      normal: [0, -1, 0],
      stopPropagation: () => {},
    } as any)
  }, [])

  // Clear the hovered-ceiling tracker whenever placement mode ends, so we
  // don't carry a stale ceiling id into the next placement session.
  useEffect(() => {
    if (!isCeilingItemPlacementActive && hoveredCeilingIdRef.current) {
      hoveredCeilingIdRef.current = null
    }
  }, [isCeilingItemPlacementActive])

  const findCeilingAtPlanPoint = useCallback(
    (planPoint: WallPlanPoint): CeilingNode | null => {
      if (ceilingHitEntries.length === 0) return null
      const point: Point2D = { x: planPoint[0], y: planPoint[1] }
      for (const entry of ceilingHitEntries) {
        if (isPointInsidePolygonWithHoles(point, entry.polygon, entry.holes)) {
          return entry.ceiling
        }
      }
      return null
    },
    [ceilingHitEntries],
  )

  // Route a 2D plan point through ceiling enter/move/leave events when a
  // ceiling-attached item is being placed. Returns true when the panel
  // should stop further pointer-move processing (we either emitted a
  // ceiling event or are between ceilings).
  const handleCeilingItemPlacementMove = useCallback(
    (planPoint: WallPlanPoint, nativeEvent: ReactPointerEvent<SVGSVGElement>): boolean => {
      if (!isCeilingItemPlacementActive) return false

      const ceiling = findCeilingAtPlanPoint(planPoint)
      if (!ceiling) {
        if (hoveredCeilingIdRef.current) {
          emitFloorplanCeilingLeave(hoveredCeilingIdRef.current)
          hoveredCeilingIdRef.current = null
        }
        return true
      }

      const payload = buildFloorplanCeilingEventPayload(ceiling, planPoint, nativeEvent)
      if (!payload) return true

      if (hoveredCeilingIdRef.current !== ceiling.id) {
        if (hoveredCeilingIdRef.current) {
          emitFloorplanCeilingLeave(hoveredCeilingIdRef.current)
        }
        hoveredCeilingIdRef.current = ceiling.id
        emitter.emit('ceiling:enter', payload as any)
      } else {
        emitter.emit('ceiling:move', payload as any)
      }
      return true
    },
    [
      buildFloorplanCeilingEventPayload,
      emitFloorplanCeilingLeave,
      findCeilingAtPlanPoint,
      isCeilingItemPlacementActive,
    ],
  )

  // Click counterpart — used by the background placement click handler.
  // Returns true if the click was a valid ceiling-item placement.
  const handleCeilingItemPlacementClick = useCallback(
    (planPoint: WallPlanPoint, nativeEvent: ReactMouseEvent<SVGSVGElement>): boolean => {
      if (!isCeilingItemPlacementActive) return false
      const ceiling = findCeilingAtPlanPoint(planPoint)
      if (!ceiling) return true

      // Ensure the placement state has entered the ceiling surface; the
      // user can click without a prior move (e.g. fresh placement after
      // selecting the asset from the catalog).
      if (hoveredCeilingIdRef.current !== ceiling.id) {
        const enterPayload = buildFloorplanCeilingEventPayload(ceiling, planPoint, nativeEvent)
        if (!enterPayload) return true
        if (hoveredCeilingIdRef.current) {
          emitFloorplanCeilingLeave(hoveredCeilingIdRef.current)
        }
        hoveredCeilingIdRef.current = ceiling.id
        emitter.emit('ceiling:enter', enterPayload as any)
      }

      const clickPayload = buildFloorplanCeilingEventPayload(ceiling, planPoint, nativeEvent)
      if (!clickPayload) return true
      emitter.emit('ceiling:click', clickPayload as any)
      return true
    },
    [
      buildFloorplanCeilingEventPayload,
      emitFloorplanCeilingLeave,
      findCeilingAtPlanPoint,
      isCeilingItemPlacementActive,
    ],
  )

  const handlePointerMove = useCallback(
    (event: ReactPointerEvent<SVGSVGElement>) => {
      const rotationState = floorplanRotationStateRef.current
      if (rotationState?.pointerId === event.pointerId) {
        event.preventDefault()
        event.stopPropagation()

        const angleDeltaDeg =
          (rotationState.startClientX - event.clientX) * FLOORPLAN_ROTATION_DEGREES_PER_PIXEL
        const nextUserRotationDeg = rotationState.initialUserRotationDeg + angleDeltaDeg

        applyFloorplanRotationImperatively(rotationState, nextUserRotationDeg)
        if (visibleScene(useEditor.getState()) === 'split') {
          publishFloorplanNavigationPose(
            rotationState.viewportCenterLocal,
            nextUserRotationDeg,
            rotationState.latestViewport.width,
          )
        }
        return
      }

      if (panStateRef.current?.pointerId === event.pointerId) {
        event.preventDefault()
        event.stopPropagation()

        const deltaX = event.clientX - panStateRef.current.clientX
        const deltaY = event.clientY - panStateRef.current.clientY
        const currentViewport = latestViewportRef.current ?? latestFittedViewportRef.current
        if (!currentViewport) return
        const currentHeight = currentViewport.width / svgAspectRatio
        const worldPerPixelX = currentViewport.width / surfaceSize.width
        const worldPerPixelY = currentHeight / surfaceSize.height

        const nextCenterSvg = {
          x: panStateRef.current.centerSvg.x - deltaX * worldPerPixelX,
          y: panStateRef.current.centerSvg.y - deltaY * worldPerPixelY,
        }
        const currentUserRotationDeg = latestFloorplanUserRotationDegRef.current
        const currentSceneRotationDeg =
          FLOORPLAN_VIEW_ROTATION_DEG + currentUserRotationDeg - buildingRotationDeg
        const localCenter = rotateSvgPoint(nextCenterSvg, -currentSceneRotationDeg)

        const nextViewport = {
          centerX: nextCenterSvg.x,
          centerY: nextCenterSvg.y,
          width: currentViewport.width,
        }
        applyFloorplanViewportImperatively(nextViewport)
        floorplanPanPoseRef.current = {
          localCenter,
          userRotationDeg: currentUserRotationDeg,
          viewWidth: currentViewport.width,
        }
        if (visibleScene(useEditor.getState()) === 'split') {
          publishFloorplanNavigationPose(localCenter, currentUserRotationDeg, currentViewport.width)
        }

        panStateRef.current = {
          pointerId: event.pointerId,
          clientX: event.clientX,
          clientY: event.clientY,
          centerSvg: nextCenterSvg,
        }
        setCursorPoint(null)
        return
      }

      if (usePointAsk.getState().active) {
        return
      }

      if (guideInteractionRef.current?.pointerId === event.pointerId) {
        return
      }

      if (wallEndpointDragRef.current?.pointerId === event.pointerId) {
        return
      }

      if (siteVertexDragState?.pointerId === event.pointerId) {
        return
      }

      const planPoint = getPlanPointFromClientPoint(event.clientX, event.clientY)
      if (!planPoint) {
        return
      }

      if (referenceScaleDraft) {
        emitFloorplanGridEvent('move', getSnappedFloorplanPoint(planPoint), event)

        // The rubber-band's moving end IS this cursor point — the draft-line
        // leaf reads it from the store, so no per-move panel-state write.
        setCursorPoint((previousPoint) =>
          previousPoint && pointsEqual(previousPoint, planPoint) ? previousPoint : planPoint,
        )
        return
      }

      if (isCeilingBuildActive) {
        // Polygon vertex snapping is governed by the active snapping mode (the
        // chip on the right): `grid` quantizes via `snapToHalf` (whose step is
        // 0 — i.e. off — in any non-grid mode), `angles` locks to 15° rays from
        // the previous vertex, `lines` pulls onto wall corners / alignment
        // guides, `off` is free. Alignment follows the magnetic snap mode.
        const angleSnap = ceilingDraftPoints.length > 0 && isAngleSnapActive()
        const fallbackPoint = snapPolygonDraftPoint({
          point: planPoint,
          start: ceilingDraftPoints[ceilingDraftPoints.length - 1],
          angleSnap,
        })
        const snappedPoint = resolveCeilingPlanPointSnap({
          rawPoint: planPoint,
          fallbackPoint,
          levelId,
          align: !angleSnap,
        }).point

        emitFloorplanGridEvent('move', snappedPoint, event)
        setCursorPoint((previousPoint) =>
          previousPoint && pointsEqual(previousPoint, snappedPoint) ? previousPoint : snappedPoint,
        )
        return
      }

      if (isRoofBuildActive) {
        // Roof is placed as a footprint (no directional draw → polygon context:
        // grid / lines / off, no angle lock). Mode-driven, matching the chip:
        // `grid` quantizes via `getSnappedFloorplanPoint` (step 0 in non-grid
        // modes), `lines` pulls onto alignment, `off` is free.
        const snappedPoint = alignFloorplanDraftPoint(getSnappedFloorplanPoint(planPoint), {
          applySnap: isMagneticSnapActive(),
        })
        emitFloorplanGridEvent('move', snappedPoint, event)
        setCursorPoint((previousPoint) =>
          previousPoint && pointsEqual(previousPoint, snappedPoint) ? previousPoint : snappedPoint,
        )
        return
      }

      if (isFenceBuildActive) {
        if (useEditor.getState().getContinuation('fence') === 'freehand') {
          useAlignmentGuides.getState().clear()
          emitFloorplanGridEvent('move', planPoint, event)
          setCursorPoint((previousPoint) =>
            previousPoint && pointsEqual(previousPoint, planPoint) ? previousPoint : planPoint,
          )
          return
        }
        // Fence draft: grid snap (+ existing-wall/fence endpoint snap), then
        // Figma alignment — same endpoint-wins precedence as the wall branch.
        // While a draft is open the segment locks to 15° rays from its start.
        // Snapping is governed by the snapping mode (`'off'` is the bypass);
        // there is no Shift hold-to-bypass. Alignment follows the magnetic snap
        // mode, not Alt (continuation is cycled through the HUD / C).
        const fenceAngleSnap = fenceDraftStart !== null && isAngleSnapActive()
        const fenceSnapped = snapRegisteredDraftPoint(
          'fence',
          {
            point: planPoint,
            walls,
            fences,
            start: fenceDraftStart ?? undefined,
            angleSnap: fenceAngleSnap,
            magnetic: isMagneticSnapActive(),
          },
          planPoint,
        )
        const fenceGridBase = snapWallPointToGrid(planPoint)
        const fenceLocked =
          event.altKey ||
          fenceSnapped[0] !== fenceGridBase[0] ||
          fenceSnapped[1] !== fenceGridBase[1]
        let snappedPoint = fenceSnapped
        if (fenceLocked) useAlignmentGuides.getState().clear()
        // Alignment lines show in every mode; the pull applies only when
        // magnetic ('lines') and the segment isn't angle-locked.
        else
          snappedPoint = alignFloorplanDraftPoint(fenceSnapped, {
            applySnap: isMagneticSnapActive() && !fenceAngleSnap,
          })

        emitFloorplanGridEvent('move', snappedPoint, event)
        setCursorPoint((previousPoint) =>
          previousPoint && pointsEqual(previousPoint, snappedPoint) ? previousPoint : snappedPoint,
        )

        if (fenceDraftStart) {
          setFenceDraftEnd((previousEnd) =>
            previousEnd && pointsEqual(previousEnd, snappedPoint) ? previousEnd : snappedPoint,
          )
        }
        return
      }

      // Slab / zone polygon build — local draft state + grid emit, same
      // reordering rationale as `handleBackgroundPlacementClick`: must
      // run BEFORE the `isFloorplanGridInteractionActive` catch-all so
      // the local polygon-draft state actually updates as the cursor
      // moves (the catch-all would otherwise swallow the move event).
      if (isPolygonBuildActive) {
        // Mode-driven (matches the chip): `grid` quantizes (`snapToHalf`'s step
        // is 0 in non-grid modes), `angles` locks 15° rays from the previous
        // vertex, `lines` snaps onto wall corners / alignment guides, `off` is
        // free. Alignment follows the magnetic snap mode.
        const angleSnap = activePolygonDraftPoints.length > 0 && isAngleSnapActive()
        const fallbackPoint = snapPolygonDraftPoint({
          point: planPoint,
          start: activePolygonDraftPoints[activePolygonDraftPoints.length - 1],
          angleSnap,
        })
        // Zone shares the slab surface snap (wall corners / midpoints /
        // crossings + alignment) — it's the same polygon-on-a-level draw.
        const snappedPoint = resolveSlabPlanPointSnap({
          rawPoint: planPoint,
          fallbackPoint,
          levelId,
          align: !angleSnap,
        }).point

        // Emit `grid:move` so the registry-driven slab tool also tracks
        // the cursor (its 3D preview needs it).
        emitFloorplanGridEvent('move', snappedPoint, event)

        setCursorPoint((previousPoint) => {
          const hasChanged = !(previousPoint && pointsEqual(previousPoint, snappedPoint))
          if (hasChanged && activePolygonDraftPoints.length > 0) {
            sfxEmitter.emit('sfx:grid-snap')
          }
          return snappedPoint
        })
        return
      }

      // Opening placement (door / window build, plus door / window move)
      // must run before the registry catch-all: door & window are
      // registered kinds, so `isRegistryToolBuildActive` is true during
      // their build mode and the catch-all would otherwise emit
      // `grid:move` and return — never emitting the `wall:enter` /
      // `wall:move` events the door / window placement tools listen for.
      // Same reason `handleBackgroundPlacementClick` runs its opening
      // branch before its grid catch-all.
      //
      // Only the pure BUILD case (a door/window tool armed with no
      // `movingNode`) drives placement through these synthesized `wall:*`
      // events. When a door/window `movingNode` is set — the community
      // preset / catalog flow — `FloorplanRegistryMoveOverlay` owns 2D
      // placement end-to-end via `def.floorplanMoveTarget` (faithful symbol,
      // plan-space snap, single-undo commit, R-flip). Running both at once
      // made them fight (R-flip overwritten on the next move, click-commit
      // dropped), so the move case is excluded here.
      if (isOpeningBuildActive && !isOpeningMoveActive) {
        const closest = findClosestWallPoint(planPoint, walls, {
          canUseWall: (wall) => !isCurvedWall(wall),
        })
        if (closest) {
          const dx = closest.wall.end[0] - closest.wall.start[0]
          const dz = closest.wall.end[1] - closest.wall.start[1]
          const length = Math.sqrt(dx * dx + dz * dz)
          const distance = closest.t * length

          const wallEvent = {
            node: closest.wall,
            point: { x: closest.point[0], y: 0, z: closest.point[1] },
            localPosition: [distance, floorplanOpeningLocalY, 0] as [number, number, number],
            normal: closest.normal,
            stopPropagation: () => {},
          }

          if (hoveredWallIdRef.current !== closest.wall.id) {
            if (hoveredWallIdRef.current) {
              emitFloorplanWallLeave(hoveredWallIdRef.current)
            }
            hoveredWallIdRef.current = closest.wall.id
            emitter.emit('wall:enter', wallEvent as any)
          } else {
            emitter.emit('wall:move', wallEvent as any)
          }
          // Snapped to a wall — the real on-wall draft is the preview; drop
          // the loose free-follow ghost.
          usePlacementPreview.getState().clear()
        } else {
          if (hoveredWallIdRef.current) {
            emitFloorplanWallLeave(hoveredWallIdRef.current)
            hoveredWallIdRef.current = null
          }
          // Off any wall — float the FAITHFUL door/window symbol (swing arc /
          // panes) following the cursor, not a bare rectangle. The glyph
          // builder needs a wall for `ctx.parent`, so we publish the opening on
          // a SYNTHETIC wall segment centred at the cursor (plan-X aligned) to
          // `usePlacementPreview`; `FloorplanPlacementPreviewLayer` renders it
          // through the real `def.floorplan` builder.
          const snappedPoint = getSnappedFloorplanPoint(planPoint)
          showOpeningGhost(snappedPoint)
        }
        return
      }

      // Ceiling-attached item placement. Same shape as the opening branch
      // above: synthesise the surface events the placement coordinator
      // already listens for (ceiling:enter / move / leave) instead of
      // routing through `grid:move`, which would otherwise be processed
      // by the floor strategy and drop the item to floor height.
      if (isCeilingItemPlacementActive) {
        const snappedPoint = getSnappedFloorplanPoint(planPoint)
        setCursorPoint((previousPoint) =>
          previousPoint && pointsEqual(previousPoint, snappedPoint) ? previousPoint : snappedPoint,
        )
        handleCeilingItemPlacementMove(snappedPoint, event)
        return
      }

      // Registry-driven catch-all for kinds without bespoke 2D handling
      // (shelf, etc.). Must run AFTER the opening branch above (door /
      // window are also registered kinds, but need wall events — see
      // comment there). Wall build skips this so its own branch below
      // updates local `draftEnd` state alongside the registry tool.
      //
      // A door/window MOVE (community preset) is owned by
      // `FloorplanRegistryMoveOverlay`; `isRegistryToolBuildActive` is true
      // for it (build mode + a registered `door`/`window` tool), so without
      // this exclusion the catch-all would emit `grid:move` and re-drive the
      // 3D MoveDoorTool's free-follow, fighting the overlay again.
      if (!isWallBuildActive && !isOpeningMoveActive && isFloorplanGridInteractionActive) {
        const eventPoint = resolveGenericFloorplanGridEventPoint({
          point: planPoint,
          registryToolOwnsSnapping: isRegistryToolBuildActive,
          snap: getSnappedFloorplanPoint,
        })
        emitFloorplanGridEvent('move', eventPoint, event)
        setCursorPoint((previousPoint) =>
          previousPoint && pointsEqual(previousPoint, eventPoint) ? previousPoint : eventPoint,
        )
        return
      }

      if (isMarqueeSelectionToolActive) {
        setCursorPoint((previousPoint) => {
          const snappedPoint = getSnappedFloorplanPoint(planPoint)
          return previousPoint && pointsEqual(previousPoint, snappedPoint)
            ? previousPoint
            : snappedPoint
        })
        return
      }

      if (!isWallBuildActive) {
        setCursorPoint(null)
        return
      }

      // Wall draft: grid + magnetic snap, then Figma-style alignment. A Walls
      // segment locks to 15° rays from its start; a run's segment (a Polygon
      // side, a pulled run) holds square to the last wall and the house's axes,
      // with projection guides and a labelled snap marker
      // (`snapWallRunDraftPoint`). Snapping is governed by the snapping mode
      // (`'off'` is the bypass); Alt frees a run's segment. An invisible wall
      // draft catches the invisible walls already drawn as well.
      let snappedPoint: WallPlanPoint
      const draftSnapWalls = [
        ...walls,
        ...wallPolygonDraftWalls(),
        ...invisibleWallDraftSnapLines(),
      ]
      if (draftStart && wallDraftIsRun()) {
        const runSnap = snapWallRunDraftPoint({
          point: planPoint,
          start: draftStart,
          runStart: wallChainFirstVertex ?? draftStart,
          reference: wallRunReferenceRef.current,
          walls: draftSnapWalls,
          free: isWallRunFree(event),
        })
        snappedPoint = runSnap.point
        publishWallRunFeedback(runSnap)
      } else {
        const wallAngleSnap = draftStart !== null && isAngleSnapActive()
        const wallSnap = snapWallDraftPointDetailed({
          point: planPoint,
          walls: draftSnapWalls,
          start: draftStart ?? undefined,
          angleSnap: wallAngleSnap,
          magnetic: isMagneticSnapActive(),
          // Same as the click: an end aimed into a wall's body joins it.
          captureWallBodies: true,
        })
        const wallSnapped = wallSnap.point
        // Locked onto existing geometry (corner / midpoint / crossing / edge) →
        // that snap wins, so skip Figma alignment and stand the beacon there.
        const lockedToWall = wallSnap.snap !== null
        snappedPoint = wallSnapped
        if (lockedToWall) {
          useAlignmentGuides.getState().clear()
        } else {
          // Alignment lines show in every mode; the pull applies only when
          // magnetic ('lines') and the segment isn't angle-locked.
          snappedPoint = alignFloorplanDraftPoint(wallSnapped, {
            applySnap: isMagneticSnapActive() && !wallAngleSnap,
          })
        }
        useWallSnapIndicator
          .getState()
          .set(
            wallSnap.snap ? { x: snappedPoint[0], z: snappedPoint[1], kind: wallSnap.snap } : null,
          )
      }

      // Emit `grid:move` so the registry-driven wall tool's 3D preview
      // tracks the cursor. The local draftEnd update below is what
      // drives the 2D draft polygon — both views update in parallel.
      // An open typed session re-projects the pointer onto what was typed;
      // the 3D tool gets the pointer itself and projects it the same way.
      wallDraftPointerRef.current = draftStart ? snappedPoint : null
      const wallTyping = usePlacementTyping.getState()
      const draftEndPoint =
        (draftStart &&
          wallTyping.isActive &&
          resolveTypedWallEnd(
            draftStart,
            snappedPoint,
            wallTyping.fields,
            placementTypingLengthOptions(unit, metricNotation),
            getSegmentGridStep(),
          )) ||
        snappedPoint
      emitFloorplanGridEvent('move', snappedPoint, event)
      setCursorPoint(draftEndPoint)

      if (!draftStart) {
        return
      }

      setDraftEnd((previousEnd) => {
        if (
          !previousEnd ||
          previousEnd[0] !== draftEndPoint[0] ||
          previousEnd[1] !== draftEndPoint[1]
        ) {
          sfxEmitter.emit('sfx:grid-snap')
        }

        return draftEndPoint
      })
    },
    [
      buildingRotationDeg,
      applyFloorplanViewportImperatively,
      applyFloorplanRotationImperatively,
      draftStart,
      ceilingDraftPoints,
      emitFloorplanWallLeave,
      emitFloorplanGridEvent,
      fences,
      fenceDraftStart,
      floorplanOpeningLocalY,
      getPlanPointFromClientPoint,
      activePolygonDraftPoints,
      handleCeilingItemPlacementMove,
      isCeilingBuildActive,
      isCeilingItemPlacementActive,
      isFenceBuildActive,
      isFloorplanGridInteractionActive,
      isMarqueeSelectionToolActive,
      isOpeningBuildActive,
      isOpeningMoveActive,
      // The off-wall opening ghost is published through this memoised
      // callback, whose glyph (door swing-arc vs window panes) is bound to
      // `isDoorBuildActive`. It must be a dependency or a door→window tool
      // switch (which changes none of the other listed deps) would keep the
      // stale closure and float a door symbol while the window tool is armed.
      showOpeningGhost,
      isPolygonBuildActive,
      isRegistryToolBuildActive,
      isRoofBuildActive,
      isWallBuildActive,
      levelId,
      // `unit` / `metricNotation` feed the typed-length projection helpers
      // shared with the commit path; listed so a unit change re-binds the
      // move preview to the new bare-unit parse.
      metricNotation,
      unit,
      publishFloorplanNavigationPose,
      referenceScaleDraft,
      siteVertexDragState,
      surfaceSize.height,
      surfaceSize.width,
      svgAspectRatio,
      walls,
      wallChainFirstVertex,
      setCursorPoint,
      setDraftEnd,
      setFenceDraftEnd,
    ],
  )

  // Slab creation is owned by the registry-driven slab tool (parity with
  // ceiling): the click/double-click that closes the polygon is forwarded as
  // a grid event, and the 3D tool commits the node. These 2D handlers only
  // maintain the draft-preview state and clear it on close — they must NOT
  // create a node themselves, or every slab would be built twice.
  const handleSlabPlacementPoint = useCallback(
    (point: WallPlanPoint) => {
      const lastPoint = slabDraftPoints[slabDraftPoints.length - 1]
      if (lastPoint && pointsEqual(lastPoint, point)) {
        return
      }

      const firstPoint = slabDraftPoints[0]
      if (firstPoint && slabDraftPoints.length >= 3 && isPointNearPlanPoint(point, firstPoint)) {
        // 2D-only view: the 3D tool can't commit, so close the polygon here.
        if (visibleScene(useEditor.getState()) === '2d') {
          createSlabOnCurrentLevel(slabDraftPoints, slabPlacementBaseRef.current)
        }
        clearDraft()
        return
      }

      if (slabDraftPoints.length === 0) {
        const recessed = useEditor.getState().toolDefaults.slab?.recessed === true
        if (!levelId || recessed) {
          slabPlacementBaseRef.current = null
        } else {
          const support = spatialGridManager.getPointedSupportSurface(
            levelId,
            [point[0], 1_000_000, point[1]],
            [0, -1, 0],
          )
          slabPlacementBaseRef.current =
            support.slabId != null
              ? support.elevation
              : terrainSupportLift(useScene.getState().nodes, levelId, point[0], point[1])
        }
      }
      setSlabDraftPoints((currentPoints) => [...currentPoints, point])
      setCursorPoint(point)
    },
    [clearDraft, createSlabOnCurrentLevel, levelId, slabDraftPoints, setCursorPoint],
  )
  const handleSlabPlacementConfirm = useCallback(
    (point?: WallPlanPoint) => {
      const firstPoint = slabDraftPoints[0]
      const lastPoint = slabDraftPoints[slabDraftPoints.length - 1]

      let nextPoints = slabDraftPoints
      if (point) {
        const isClosingExistingPolygon = Boolean(
          firstPoint && slabDraftPoints.length >= 3 && isPointNearPlanPoint(point, firstPoint),
        )
        const isDuplicatePoint = Boolean(lastPoint && pointsEqual(lastPoint, point))

        if (!(isClosingExistingPolygon || isDuplicatePoint)) {
          nextPoints = [...slabDraftPoints, point]
        }
      }

      if (nextPoints.length < 3) {
        return
      }

      // 2D-only view: the 3D tool can't commit, so create the slab here.
      if (visibleScene(useEditor.getState()) === '2d') {
        createSlabOnCurrentLevel(nextPoints, slabPlacementBaseRef.current)
      }
      clearDraft()
    },
    [clearDraft, createSlabOnCurrentLevel, slabDraftPoints],
  )
  const handleCeilingPlacementPoint = useCallback(
    (point: WallPlanPoint) => {
      const lastPoint = ceilingDraftPoints[ceilingDraftPoints.length - 1]
      if (lastPoint && pointsEqual(lastPoint, point)) {
        return
      }

      const firstPoint = ceilingDraftPoints[0]
      if (firstPoint && ceilingDraftPoints.length >= 3 && isPointNearPlanPoint(point, firstPoint)) {
        if (visibleScene(useEditor.getState()) === '2d') {
          createCeilingOnCurrentLevel(ceilingDraftPoints)
        }
        clearCeilingPlacementDraft()
        return
      }

      setCeilingDraftPoints((currentPoints) => [...currentPoints, point])
      setCursorPoint(point)
    },
    [ceilingDraftPoints, clearCeilingPlacementDraft, createCeilingOnCurrentLevel, setCursorPoint],
  )
  const handleCeilingPlacementConfirm = useCallback(
    (point?: WallPlanPoint) => {
      const firstPoint = ceilingDraftPoints[0]
      const lastPoint = ceilingDraftPoints[ceilingDraftPoints.length - 1]

      let nextPoints = ceilingDraftPoints
      if (point) {
        const isClosingExistingPolygon = Boolean(
          firstPoint && ceilingDraftPoints.length >= 3 && isPointNearPlanPoint(point, firstPoint),
        )
        const isDuplicatePoint = Boolean(lastPoint && pointsEqual(lastPoint, point))

        if (!(isClosingExistingPolygon || isDuplicatePoint)) {
          nextPoints = [...ceilingDraftPoints, point]
        }
      }

      if (nextPoints.length < 3) {
        return
      }

      if (visibleScene(useEditor.getState()) === '2d') {
        createCeilingOnCurrentLevel(nextPoints)
      }
      clearCeilingPlacementDraft()
    },
    [ceilingDraftPoints, clearCeilingPlacementDraft, createCeilingOnCurrentLevel],
  )
  const handleZonePlacementPoint = useCallback(
    (point: WallPlanPoint) => {
      const lastPoint = zoneDraftPoints[zoneDraftPoints.length - 1]
      if (lastPoint && pointsEqual(lastPoint, point)) {
        return
      }

      const firstPoint = zoneDraftPoints[0]
      if (firstPoint && zoneDraftPoints.length >= 3 && isPointNearPlanPoint(point, firstPoint)) {
        createZoneOnCurrentLevel(zoneDraftPoints)
        clearDraft()
        return
      }

      // Every non-closing vertex is a "start" tick; closing the polygon above
      // creates the zone and fires the structure-build (end) cue.
      sfxEmitter.emit('sfx:structure-build-start')
      setZoneDraftPoints((currentPoints) => [...currentPoints, point])
      setCursorPoint(point)
    },
    [clearDraft, createZoneOnCurrentLevel, zoneDraftPoints, setCursorPoint],
  )
  const handleZonePlacementConfirm = useCallback(
    (point?: WallPlanPoint) => {
      const firstPoint = zoneDraftPoints[0]
      const lastPoint = zoneDraftPoints[zoneDraftPoints.length - 1]

      let nextPoints = zoneDraftPoints
      if (point) {
        const isClosingExistingPolygon = Boolean(
          firstPoint && zoneDraftPoints.length >= 3 && isPointNearPlanPoint(point, firstPoint),
        )
        const isDuplicatePoint = Boolean(lastPoint && pointsEqual(lastPoint, point))

        if (!(isClosingExistingPolygon || isDuplicatePoint)) {
          nextPoints = [...zoneDraftPoints, point]
        }
      }

      if (nextPoints.length < 3) {
        return
      }

      createZoneOnCurrentLevel(nextPoints)
      clearDraft()
    },
    [clearDraft, createZoneOnCurrentLevel, zoneDraftPoints],
  )

  const handleWallPlacementPoint = useCallback(
    (rawPoint: WallPlanPoint) => {
      // An open typed session commits what its preview shows: the pointer
      // re-projected onto what was typed, never re-snapped.
      const typing = usePlacementTyping.getState()
      const typedEnd =
        draftStart && typing.isActive
          ? resolveTypedWallEnd(
              draftStart,
              rawPoint,
              typing.fields,
              placementTypingLengthOptions(unit, metricNotation),
              getSegmentGridStep(),
            )
          : null
      const point: WallPlanPoint = typedEnd ?? rawPoint
      if (!draftStart) {
        wallConstructionOptionsRef.current = levelId
          ? resolveTerrainWallConstructionOptions(
              useScene.getState().nodes,
              levelId,
              point,
              useEditor.getState().toolDefaults.wall,
            )
          : undefined
        // 2D-only owns a Polygon room's draft; split view leaves it to the 3D tool.
        if (
          levelId &&
          visibleScene(useEditor.getState()) === '2d' &&
          getWallDrawVariant() === 'polygon'
        ) {
          startWallPolygonDraft(levelId as AnyNodeId, point, wallConstructionOptionsRef.current)
        }
        wallRunReferenceRef.current = null
        setDraftStart(point)
        setWallChainFirstVertex(point)
        setDraftEnd(point)
        setCursorPoint(point)
        return
      }

      if (!isSegmentLongEnough(draftStart, point)) {
        return
      }
      // The run's next segment holds square to this one.
      const placedDirection = wallRunDirection(draftStart, point)

      // The 3D wall tool's `grid:click` listener
      // (`packages/nodes/src/wall/tool.tsx`) owns the wall-create
      // call. `emitFloorplanGridEvent('click', …)` in
      // `useFloorplanBackgroundPlacement` fires it synchronously
      // just before this callback runs, so by the time we get here
      // the wall already exists in the scene. Committing here as
      // well used to double-create walls whenever the two snap
      // pipelines resolved endpoints ≥1e-6 apart (the duplicate
      // check compares exact endpoints).
      //
      // That 3D path is dead in 2D-only view — the canvas is
      // `display:none`, so the tool never commits. Mirror the slab /
      // ceiling 2D-only committers: create locally here, gated on the
      // view, so split / 3D keep their single-owner tool commit.
      const viewIs2DOnly = visibleScene(useEditor.getState()) === '2d'
      let createdWall: WallNode | SeparatorNode | null = null
      // 2D-only Polygon room: the corner joins the draft; nothing is written
      // until it closes, seals or tees (then every wall at once).
      if (viewIs2DOnly && getWallDrawVariant() === 'polygon') {
        if (addWallPolygonDraftCorner(point) !== 'open') {
          commitWallPolygonDraft()
          clearWallPlacementDraft()
          setCursorPoint(null)
          return
        }
        wallRunReferenceRef.current = placedDirection
        setDraftStart(point)
        setDraftEnd(point)
        setCursorPoint(point)
        usePlacementTyping.getState().clear()
        return
      }
      if (viewIs2DOnly) {
        // The Walls variant's Invisible draws room separators, not walls.
        createdWall =
          getWallLineKind() === 'invisible'
            ? createInvisibleWallOnCurrentLevel(draftStart, point)
            : createWallOnCurrentLevel(draftStart, point, wallConstructionOptionsRef.current)
      }
      if (createdWall) {
        wallChainWallIdsRef.current.push(createdWall.id)
      }

      // Chain the next segment from the resolved commit endpoint (it may
      // have corner-snapped or split-adjusted): the wall we just made in
      // 2D-only, otherwise the 3D tool's published chain start. Both views
      // then draft from the same start.
      const publishedNextStart = useSegmentDraftChain.getState().wall
      const nextStart: WallPlanPoint = createdWall
        ? (createdWall.end as WallPlanPoint)
        : (publishedNextStart ?? point)

      if (
        !wallDraftIsRun() ||
        (wallChainFirstVertex && isWithinWallJoinSnapRadius(nextStart, wallChainFirstVertex))
      ) {
        clearWallPlacementDraft()
        setCursorPoint(null)
        return
      }

      if (createdWall) {
        // 2D-only committer: mirror the 3D tool's auto-close. Stop when the
        // segment seals a room against the wall network, or when its resolved
        // end tees into wall geometry outside the chain — continuing from a
        // T-junction only drafts on top of existing walls.
        const levelWalls = Object.values(useScene.getState().nodes).filter(
          (node): node is WallNode => node?.type === 'wall' && node.parentId === levelId,
        )
        if (
          chainEndJoinsExistingWall(
            createdWall.end as WallPlanPoint,
            levelWalls,
            wallChainWallIdsRef.current,
          ) ||
          (createdWall.type === 'wall' && wallClosesRoom(levelWalls, createdWall))
        ) {
          clearWallPlacementDraft()
          setCursorPoint(null)
          return
        }
      } else if (!(viewIs2DOnly || publishedNextStart)) {
        // Split view: the 3D tool owns both the commit and the continuation
        // decision, and it clears the published chain start whenever it stops
        // drafting (room close, T-junction, single). Mirror that here instead
        // of chaining the 2D draft from a dead point.
        clearWallPlacementDraft()
        setCursorPoint(null)
        return
      }

      wallRunReferenceRef.current = placedDirection
      setDraftStart(nextStart)
      setDraftEnd(nextStart)
      setCursorPoint(nextStart)
      // What was typed belongs to this segment; the next starts afresh.
      usePlacementTyping.getState().clear()
    },
    [
      clearWallPlacementDraft,
      draftStart,
      levelId,
      metricNotation,
      unit,
      wallChainFirstVertex,
      setDraftEnd,
      setCursorPoint,
    ],
  )
  // Latest-ref for the Enter-commit path: assigning the ref inside the
  // callback itself froze the first-render closure (draftStart === null), so
  // a typed Enter re-started the draft instead of committing the wall.
  useEffect(() => {
    wallPlacementPointRef.current = handleWallPlacementPoint
  }, [handleWallPlacementPoint])
  const { getFloorplanHitIdAtPoint, getFloorplanSelectionIdsInBounds } = useFloorplanHitTesting({
    sceneRef: floorplanSceneRef,
  })
  // Wall-commit snap for the placement hook. Mirrors the move-preview branch:
  // it honours the Magnetic snap toggle so a click never snaps to geometry the
  // preview didn't (keeps 2D commit consistent with the preview and with 3D).
  const snapWallDraftPointMagnetic = useCallback(
    (args: {
      point: WallPlanPoint
      walls: WallNode[]
      start?: WallPlanPoint
      angleSnap?: boolean
      bypassSnap?: boolean
      step?: number
    }) => snapWallDraftPoint({ ...args, magnetic: isMagneticSnapActive() }),
    [],
  )
  // What the click needs to snap an open run's segment as the move did.
  const getWallRunContext = useCallback(
    () => ({ runStart: wallChainFirstVertex, reference: wallRunReferenceRef.current }),
    [wallChainFirstVertex],
  )
  const { handleBackgroundPlacementClick } = useFloorplanBackgroundPlacement({
    activePolygonDraftPoints,
    ceilingDraftPoints,
    clearFencePlacementDraft,
    clearRoofPlacementDraft,
    clearWallPlacementDraft,
    emitFloorplanGridEvent,
    fenceDraftStart,
    fences,
    findClosestWallPoint,
    floorplanOpeningLocalY,
    getSnappedFloorplanPoint,
    getWallRunContext,
    handleCeilingItemPlacementClick,
    handleCeilingPlacementPoint,
    handleSlabPlacementPoint,
    handleWallPlacementPoint,
    handleZonePlacementPoint,
    isCeilingBuildActive,
    isCeilingItemPlacementActive,
    isFenceBuildActive,
    // Exclude the door/window MOVE case: `isRegistryToolBuildActive` makes the
    // grid catch-all true for it, but the overlay owns its commit (its own
    // pointerup). Letting the catch-all emit `grid:click` here would consume
    // the commit click and fight the overlay.
    isFloorplanGridInteractionActive: isFloorplanGridInteractionActive && !isOpeningMoveActive,
    // Only the pure-build opening case (tool armed, no movingNode) commits via
    // the synthesized `wall:click`; the move case (community preset) is owned
    // by FloorplanRegistryMoveOverlay, which commits on its own pointerup.
    isOpeningPlacementActive: isOpeningBuildActive && !isOpeningMoveActive,
    isPolygonBuildActive,
    isRoofBuildActive,
    registryToolOwnsSnapping: isRegistryToolBuildActive,
    isWallBuildActive,
    isZoneBuildActive,
    levelId,
    setCursorPoint,
    setFenceDraftEnd,
    setFenceDraftStart,
    snapPolygonDraftPoint,
    snapWallDraftPoint: snapWallDraftPointMagnetic,
    toPoint2D,
    walls,
    // Building-grid snap: the lattice this plan draws inside its rotated
    // scene group, so drafts land on the visible grid however the
    // building is turned, and where the 3D tool would put them.
    worldGridSnap: snapBuildingLocalToWorldGrid,
  })

  const handleBackgroundClick = useCallback(
    (event: ReactMouseEvent<SVGSVGElement>) => {
      if (isPolygonBuildActive && event.detail >= 2) {
        return
      }

      const planPoint = getPlanPointFromClientPoint(event.clientX, event.clientY)
      if (!planPoint) {
        return
      }

      if (referenceScaleDraft) {
        event.preventDefault()
        event.stopPropagation()

        emitFloorplanGridEvent('click', getSnappedFloorplanPoint(planPoint), event)

        if (!referenceScaleDraft.start) {
          setReferenceScaleDraft({
            ...referenceScaleDraft,
            start: planPoint,
          })
          setCursorPoint(planPoint)
          return
        }

        const measuredLengthUnits = Math.hypot(
          planPoint[0] - referenceScaleDraft.start[0],
          planPoint[1] - referenceScaleDraft.start[1],
        )

        if (measuredLengthUnits < 1e-6) {
          return
        }

        setPendingReferenceScale({
          guideId: referenceScaleDraft.guideId,
          start: referenceScaleDraft.start,
          end: planPoint,
          measuredLengthUnits,
        })
        // Pre-fill with the drawn length in the pre-selected unit, so
        // confirming without editing is a no-op instead of a surprise
        // rescale (plan units are meters; convert when defaulting to feet).
        setReferenceScaleValue(
          formatFloorplanNumber(
            unit === 'imperial'
              ? measuredLengthUnits / linearUnitToMeters(1, 'imperial')
              : measuredLengthUnits,
            locale,
            2,
          ),
        )
        setReferenceScaleUnit(unit === 'imperial' ? 'feet' : 'meters')
        setReferenceScaleDraft(null)
        setCursorPoint(null)
        return
      }

      if (handleBackgroundPlacementClick(planPoint, event, draftStart)) {
        return
      }

      if (useInteractionScope.getState().scope.kind !== 'idle') return
      const modifierKeys = getSelectionModifierKeys(event)

      if (enterBuildingFromPlanHit(getFloorplanHitIdAtPoint(planPoint))) return
      if (roomPickingEnabled()) {
        const hitId = getFloorplanHitIdAtPoint(planPoint)
        if (selectRoomFromHit(resolvePlanRoomHit(hitId, planPoint), modifierKeys, hitId)) return
      }
      const backgroundSelection = resolveFloorplanBackgroundSelection({
        canSelectElementFloorplanGeometry,
        canSelectFloorplanZones: canSelectFloorplanZones && !!useViewer.getState().focusedUnitId,
        currentSelectedIds: useViewer.getState().selection.selectedIds,
        expandIdsForNode: expandSessionSelectionForNode,
        getFloorplanHitIdAtPoint: useViewer.getState().focusedUnitId
          ? (point) => zoneAtLevelPoint(point[0], point[1])?.id ?? null
          : getFloorplanHitIdAtPoint,
        isWallBuildActive,
        modifierKeys,
        planPoint,
      })

      if (backgroundSelection.handled) {
        setSelectedReferenceId(null)

        if (backgroundSelection.kind === 'select-zone') {
          // Unit focus: a click paints membership, a double-click selects the
          // zone and keeps focus (the SVG gets the second click as detail 2).
          const focusedUnitId = useViewer.getState().focusedUnitId
          if (focusedUnitId) {
            if (event.detail >= 2) {
              cancelPendingZonePaint(backgroundSelection.zoneId)
              setSelection({ zoneId: backgroundSelection.zoneId })
            } else {
              paintZoneMembership(focusedUnitId, backgroundSelection.zoneId)
            }
            return
          }
          setSelection({ zoneId: backgroundSelection.zoneId })
          return
        }

        if (backgroundSelection.kind === 'select-elements') {
          if (!(levelId && levelNode) || levelNode.type !== 'level') {
            setSelection({ selectedIds: backgroundSelection.selectedIds })
          } else {
            const { selection } = useViewer.getState()
            const nodes = useScene.getState().nodes
            const updates: Parameters<typeof setSelection>[0] = {
              selectedIds: backgroundSelection.selectedIds,
            }

            if (levelId !== selection.levelId) {
              updates.levelId = levelId
            }

            const parentNode = levelNode.parentId ? nodes[levelNode.parentId as AnyNodeId] : null
            if (parentNode?.type === 'building' && parentNode.id !== selection.buildingId) {
              updates.buildingId = parentNode.id
            }

            setSelection(updates)
          }
          return
        }

        if (backgroundSelection.kind === 'clear-zones') {
          useEditor.getState().clearRoom()
          setSelection({ selectedIds: [], zoneId: null })
          return
        }

        if (!backgroundSelection.preserveSelection) {
          useEditor.getState().clearRoom()
          setSelection({ selectedIds: [], zoneId: null })
        }
        return
      }
    },
    [
      draftStart,
      getPlanPointFromClientPoint,
      handleBackgroundPlacementClick,
      canSelectElementFloorplanGeometry,
      canSelectFloorplanZones,
      isPolygonBuildActive,
      isWallBuildActive,
      levelId,
      levelNode,
      referenceScaleDraft,
      setSelectedReferenceId,
      setSelection,
      getFloorplanHitIdAtPoint,
      unit,
      emitFloorplanGridEvent,
      setCursorPoint,
      locale,
    ],
  )
  const handleSvgClick = useCallback(
    (event: ReactMouseEvent<SVGSVGElement>) => {
      if (usePointAsk.getState().active) {
        return
      }
      if (floorplanNavigationClickSuppressedRef.current) {
        event.preventDefault()
        event.stopPropagation()
        floorplanNavigationClickSuppressedRef.current = false
        return
      }

      handleBackgroundClick(event)
    },
    [handleBackgroundClick],
  )
  const handleSvgPointerDown = useCallback(
    (event: ReactPointerEvent<SVGSVGElement>) => {
      if (usePointAsk.getState().active) {
        return
      }
      if (
        isFenceBuildActive &&
        useEditor.getState().getContinuation('fence') === 'freehand' &&
        event.button === 0
      ) {
        const point = getPlanPointFromClientPoint(event.clientX, event.clientY)
        if (point) {
          clearFencePlacementDraft()
          event.currentTarget.setPointerCapture(event.pointerId)
          emitFloorplanGridEvent('pointerdown', point, event)
        }
      }
      handlePointerDown(event)
    },
    [
      clearFencePlacementDraft,
      emitFloorplanGridEvent,
      getPlanPointFromClientPoint,
      handlePointerDown,
      isFenceBuildActive,
    ],
  )
  const handleSvgPointerUp = useCallback(
    (event: ReactPointerEvent<SVGSVGElement>) => {
      // Letting go of a wall end's pull grip places the pulled wall, as a click
      // there would; the click the browser fires next is eaten.
      const pull = useWallPullRun.getState().run
      if (event.button === 0 && pull?.dragging && pull.origin === '2d') {
        releaseWallPullDrag()
        if (isWallBuildActive && draftStart) {
          swallowNextClick()
          handleBackgroundClick(event)
        }
      }
      if (
        isFenceBuildActive &&
        useEditor.getState().getContinuation('fence') === 'freehand' &&
        event.button === 0
      ) {
        const point = getPlanPointFromClientPoint(event.clientX, event.clientY)
        if (point) emitFloorplanGridEvent('pointerup', point, event)
      }
      endFloorplanNavigation(event)
    },
    [
      draftStart,
      emitFloorplanGridEvent,
      endFloorplanNavigation,
      getPlanPointFromClientPoint,
      handleBackgroundClick,
      isFenceBuildActive,
      isWallBuildActive,
    ],
  )
  const handleBackgroundDoubleClick = useCallback(
    (event: ReactMouseEvent<SVGSVGElement>) => {
      if (usePointAsk.getState().active) {
        return
      }
      // A double-click ends a wall run as the 3D tool's detail-2 click does:
      // the walls already drawn stay, an open Polygon room is kept, and the
      // draft goes. The click path does this on its second click; this also
      // covers one the plan never routed there (the walls the run drew sit
      // under the pointer by then).
      if (isWallBuildActive) {
        if (draftStart) {
          commitWallPolygonDraft()
          clearWallPlacementDraft()
          setCursorPoint(null)
        }
        return
      }
      if (!(isPolygonDraftBuildActive && !isRoofBuildActive)) {
        return
      }

      const planPoint = getPlanPointFromClientPoint(event.clientX, event.clientY)
      if (!planPoint) {
        return
      }

      const angleSnap = activePolygonDraftPoints.length > 0 && isAngleSnapActive()
      const fallbackPoint = snapPolygonDraftPoint({
        point: planPoint,
        start: activePolygonDraftPoints[activePolygonDraftPoints.length - 1],
        angleSnap,
      })

      if (isCeilingBuildActive) {
        const snappedPoint = resolveCeilingPlanPointSnap({
          rawPoint: planPoint,
          fallbackPoint,
          levelId,
          align: !angleSnap,
        }).point
        emitFloorplanGridEvent('double-click', snappedPoint, event)
        handleCeilingPlacementConfirm(snappedPoint)
        return
      }

      const snappedPoint = resolveSlabPlanPointSnap({
        rawPoint: planPoint,
        fallbackPoint,
        levelId,
        align: !angleSnap,
      }).point
      if (isZoneBuildActive) {
        handleZonePlacementConfirm(snappedPoint)
      } else {
        // Slab is registry-driven: forward the double-click so the 3D tool
        // commits the node (zone has no registry tool, so it commits locally).
        emitFloorplanGridEvent('double-click', snappedPoint, event)
        handleSlabPlacementConfirm(snappedPoint)
      }
    },
    [
      activePolygonDraftPoints,
      clearWallPlacementDraft,
      draftStart,
      emitFloorplanGridEvent,
      handleCeilingPlacementConfirm,
      getPlanPointFromClientPoint,
      handleSlabPlacementConfirm,
      handleZonePlacementConfirm,
      isCeilingBuildActive,
      isPolygonDraftBuildActive,
      isRoofBuildActive,
      isWallBuildActive,
      isZoneBuildActive,
      levelId,
      setCursorPoint,
    ],
  )

  const commitFloorplanSelection = useCallback(
    (nextSelectedIds: string[]) => {
      if (!(levelId && levelNode) || levelNode.type !== 'level') {
        setSelectedReferenceId(null)
        setSelection({ selectedIds: nextSelectedIds })
        return
      }

      const { selection } = useViewer.getState()
      const nodes = useScene.getState().nodes
      const updates: Parameters<typeof setSelection>[0] = {
        selectedIds: nextSelectedIds,
      }

      if (levelId !== selection.levelId) {
        updates.levelId = levelId
      }

      const parentNode = levelNode.parentId ? nodes[levelNode.parentId as AnyNodeId] : null
      if (parentNode?.type === 'building' && parentNode.id !== selection.buildingId) {
        updates.buildingId = parentNode.id
      }

      setSelectedReferenceId(null)
      setSelection(updates)
    },
    [levelId, levelNode, setSelectedReferenceId, setSelection],
  )

  const addFloorplanSelection = useCallback(
    (
      nextSelectedIds: string[],
      modifierKeys?: { meta: boolean; ctrl: boolean; shift: boolean },
    ) => {
      const shouldAppend = Boolean(modifierKeys?.meta || modifierKeys?.ctrl || modifierKeys?.shift)

      if (shouldAppend) {
        if (nextSelectedIds.length === 0) {
          return
        }

        const currentSelectedIds = useViewer.getState().selection.selectedIds
        commitFloorplanSelection(Array.from(new Set([...currentSelectedIds, ...nextSelectedIds])))
        return
      }

      commitFloorplanSelection(nextSelectedIds)
    },
    [commitFloorplanSelection],
  )

  const toggleFloorplanSelection = useCallback(
    (nodeId: string, modifierKeys?: { meta: boolean; ctrl: boolean; shift: boolean }) => {
      const shouldToggle = Boolean(modifierKeys?.meta || modifierKeys?.ctrl || modifierKeys?.shift)

      if (shouldToggle) {
        const currentSelectedIds = useViewer.getState().selection.selectedIds
        commitFloorplanSelection(
          currentSelectedIds.includes(nodeId)
            ? currentSelectedIds.filter((selectedId) => selectedId !== nodeId)
            : [...currentSelectedIds, nodeId],
        )
        return
      }

      commitFloorplanSelection([nodeId])
    },
    [commitFloorplanSelection],
  )

  const syncPreviewSelectedIds = useCallback(
    (nextSelectedIds: string[]) => {
      const currentPreviewSelectedIds = useViewer.getState().previewSelectedIds
      if (haveSameIds(currentPreviewSelectedIds, nextSelectedIds)) {
        return
      }

      setPreviewSelectedIds(nextSelectedIds)
    },
    [setPreviewSelectedIds],
  )

  const resetFloorplanScreenSelection = useCallback(() => {
    floorplanScreenSelectionRef.current = null
    hideScreenRectangleSelectionElement(floorplanScreenSelectionElementRef.current)
    syncPreviewSelectedIds([])

    if (floorplanScreenSelectionOwnsInputDraggingRef.current) {
      useViewer.getState().setInputDragging(false)
      floorplanScreenSelectionOwnsInputDraggingRef.current = false
      useInteractionScope.getState().endIf((scope) => scope.kind === 'box-select')
    }
  }, [syncPreviewSelectedIds])

  const commitFloorplanScreenSelection = useCallback(
    (nextSelectedIds: string[], event: PointerEvent) => {
      const modifierKeys = getSelectionModifierKeys(event)
      setSelectedReferenceId(null)

      addFloorplanSelection(nextSelectedIds, modifierKeys)
    },
    [addFloorplanSelection, setSelectedReferenceId],
  )

  useEffect(() => {
    const element = createScreenRectangleSelectionElement()
    document.body.appendChild(element)
    floorplanScreenSelectionElementRef.current = element

    return () => {
      element.remove()
      floorplanScreenSelectionElementRef.current = null
    }
  }, [])

  useEffect(() => {
    if (!isScreenSelectionToolActive) {
      resetFloorplanScreenSelection()
    }
  }, [isScreenSelectionToolActive, resetFloorplanScreenSelection])

  useEffect(() => {
    const updateDrag = (event: PointerEvent) => {
      const state = floorplanScreenSelectionRef.current
      if (!state || event.pointerId !== state.pointerId) {
        return
      }

      const viewer = useViewer.getState()
      if (
        !isScreenSelectionToolActive ||
        isBoxSelectPointerSuppressed(event) ||
        viewer.cameraDragging ||
        (viewer.inputDragging && !floorplanScreenSelectionOwnsInputDraggingRef.current)
      ) {
        markBoxSelectHandled()
        resetFloorplanScreenSelection()
        return
      }

      state.currentClientX = event.clientX
      state.currentClientY = event.clientY

      const dragDistance = Math.hypot(
        state.currentClientX - state.startClientX,
        state.currentClientY - state.startClientY,
      )

      if (!state.isDragging && dragDistance >= SCREEN_RECTANGLE_SELECTION_DRAG_THRESHOLD_PX) {
        state.isDragging = true
        floorplanScreenSelectionOwnsInputDraggingRef.current = true
        useInteractionScope.getState().begin({ kind: 'box-select' })
        useViewer.getState().setInputDragging(true)
        markBoxSelectHandled()

        try {
          svgRef.current?.setPointerCapture(event.pointerId)
        } catch {}
      }

      if (!state.isDragging) {
        return
      }

      event.preventDefault()

      const svg = svgRef.current
      const element = floorplanScreenSelectionElementRef.current
      if (!(svg && element)) {
        resetFloorplanScreenSelection()
        return
      }

      const rect = normalizeScreenRect(
        state.startClientX,
        state.startClientY,
        state.currentClientX,
        state.currentClientY,
      )
      const clampedRect = intersectScreenRects(
        rect,
        screenRectFromDomRect(svg.getBoundingClientRect()),
      )

      if (!clampedRect) {
        hideScreenRectangleSelectionElement(element)
        syncPreviewSelectedIds([])
        return
      }

      updateScreenRectangleSelectionElement(element, clampedRect)
      syncPreviewSelectedIds(collectFloorplanScreenSelectionIds(clampedRect, svg))
    }

    const finishDrag = (event: PointerEvent) => {
      const state = floorplanScreenSelectionRef.current
      if (!state || event.pointerId !== state.pointerId) {
        return
      }

      if (
        isBoxSelectPointerSuppressed(event) ||
        (useViewer.getState().inputDragging &&
          !floorplanScreenSelectionOwnsInputDraggingRef.current)
      ) {
        markBoxSelectHandled()
        resetFloorplanScreenSelection()
        return
      }

      if (state.isDragging) {
        event.preventDefault()
        event.stopPropagation()
        markBoxSelectHandled()

        const svg = svgRef.current
        const rect = normalizeScreenRect(
          state.startClientX,
          state.startClientY,
          event.clientX,
          event.clientY,
        )
        const clampedRect = svg
          ? intersectScreenRects(rect, screenRectFromDomRect(svg.getBoundingClientRect()))
          : null
        const ids = svg && clampedRect ? collectFloorplanScreenSelectionIds(clampedRect, svg) : []

        commitFloorplanScreenSelection(ids, event)
        swallowNextFloorplanScreenSelectionClick()
      }

      try {
        svgRef.current?.releasePointerCapture(event.pointerId)
      } catch {}

      resetFloorplanScreenSelection()
    }

    const cancelDrag = (event: PointerEvent) => {
      const state = floorplanScreenSelectionRef.current
      if (!state || event.pointerId !== state.pointerId) {
        return
      }

      resetFloorplanScreenSelection()
    }

    window.addEventListener('pointermove', updateDrag, { passive: false })
    window.addEventListener('pointerup', finishDrag)
    window.addEventListener('pointercancel', cancelDrag)

    return () => {
      window.removeEventListener('pointermove', updateDrag)
      window.removeEventListener('pointerup', finishDrag)
      window.removeEventListener('pointercancel', cancelDrag)
      resetFloorplanScreenSelection()
    }
  }, [
    commitFloorplanScreenSelection,
    isScreenSelectionToolActive,
    resetFloorplanScreenSelection,
    syncPreviewSelectedIds,
  ])

  const handleGuideSelect = useCallback(
    (guideId: GuideNode['id']) => {
      setSelectedReferenceId(guideId)
      setSelection({ selectedIds: [], zoneId: null })
    },
    [setSelectedReferenceId, setSelection],
  )
  const handleGuideCornerPointerDown = useCallback(
    (
      guide: GuideNode,
      dimensions: GuideImageDimensions,
      corner: GuideCorner,
      event: ReactPointerEvent<SVGCircleElement>,
    ) => {
      if (event.button !== 0 || !canInteractWithGuides || guideUi[guide.id]?.locked === true) {
        return
      }

      const aspectRatio = dimensions.width / dimensions.height
      if (!(aspectRatio > 0)) {
        return
      }

      event.preventDefault()
      event.stopPropagation()

      setHoveredGuideCorner(null)
      handleGuideSelect(guide.id)

      const centerSvg = getGuideCenterSvgPoint(guide)
      const rotationSvg = getGuideSvgRotation(guide.rotation[1])
      const width = getGuideWidth(guide.scale)
      const height = getGuideHeight(width, aspectRatio)
      const [cornerOffsetX, cornerOffsetY] = getGuideCornerLocalOffset(width, height, corner)
      const shouldRotate = event.ctrlKey || event.metaKey

      guideInteractionRef.current = {
        pointerId: event.pointerId,
        guideId: guide.id,
        corner,
        mode: shouldRotate ? 'rotate' : 'resize',
        aspectRatio,
        centerSvg,
        oppositeCornerSvg: shouldRotate
          ? null
          : getGuideCornerSvgPoint(
              centerSvg,
              width,
              height,
              rotationSvg,
              oppositeGuideCorner[corner],
            ),
        pointerOffsetSvg: [0, 0],
        rotationSvg,
        cornerBaseAngle: Math.atan2(cornerOffsetY, cornerOffsetX),
        scale: guide.scale,
      }

      document.body.style.userSelect = 'none'
      document.body.style.cursor = shouldRotate
        ? getGuideRotateCursor(isDark)
        : getGuideResizeCursor(
            getGuideResizeCursorAngle(
              corner,
              aspectRatio,
              // Screen space includes the scene <g>'s view rotation on top of
              // the guide's own rotation.
              rotationSvg + (floorplanSceneRotationDeg * Math.PI) / 180,
            ),
            isDark,
          )

      const nextDraft: GuideTransformDraft = {
        guideId: guide.id,
        position: [guide.position[0], guide.position[2]],
        scale: guide.scale,
        rotation: guide.rotation[1],
      }

      guideTransformDraftRef.current = nextDraft
      setGuideTransformDraft(nextDraft)
    },
    [canInteractWithGuides, floorplanSceneRotationDeg, guideUi, handleGuideSelect, isDark],
  )
  const handleGuideTranslateStart = useCallback(
    (guide: GuideNode, event: ReactPointerEvent<SVGRectElement>) => {
      if (
        event.button !== 0 ||
        !canInteractWithGuides ||
        selectedGuideId !== guide.id ||
        guideUi[guide.id]?.locked === true
      ) {
        return
      }

      event.preventDefault()
      event.stopPropagation()

      const svgPoint = getSvgPointFromClientPoint(event.clientX, event.clientY)
      if (!svgPoint) {
        return
      }

      const centerSvg = getGuideCenterSvgPoint(guide)

      guideInteractionRef.current = {
        pointerId: event.pointerId,
        guideId: guide.id,
        corner: 'nw',
        mode: 'translate',
        aspectRatio: 1,
        centerSvg,
        oppositeCornerSvg: null,
        pointerOffsetSvg: subtractSvgPoints(svgPoint, centerSvg),
        rotationSvg: getGuideSvgRotation(guide.rotation[1]),
        cornerBaseAngle: 0,
        scale: guide.scale,
      }

      document.body.style.userSelect = 'none'
      document.body.style.cursor = 'grabbing'

      const nextDraft: GuideTransformDraft = {
        guideId: guide.id,
        position: [guide.position[0], guide.position[2]],
        scale: guide.scale,
        rotation: guide.rotation[1],
      }

      guideTransformDraftRef.current = nextDraft
      setGuideTransformDraft(nextDraft)
    },
    [canInteractWithGuides, getSvgPointFromClientPoint, guideUi, selectedGuideId],
  )

  const handleSiteVertexPointerDown = useCallback(
    (siteId: SiteNode['id'], vertexIndex: number, event: ReactPointerEvent<SVGCircleElement>) => {
      if (event.button !== 0) {
        return
      }

      event.preventDefault()
      event.stopPropagation()
      setHoveredSiteHandleId(null)

      if (!(displaySitePolygon && displaySitePolygon.site.id === siteId)) {
        return
      }

      const vertexPoint = displaySitePolygon.polygon[vertexIndex]
      if (!vertexPoint) {
        return
      }

      if (useEditor.getState().phase !== 'site') {
        useEditor.getState().setPhase('site')
        useEditor.getState().armToolMode({ mode: 'select' })
      } else {
        selectSiteFloorplanContext()
      }

      const nextDraft = {
        siteId,
        polygon: displaySitePolygon.polygon.map(toWallPlanPoint),
      }
      siteBoundaryDraftRef.current = nextDraft
      setSiteBoundaryDraft(nextDraft)
      setSiteBoundaryLivePreview(siteId, nextDraft.polygon)
      useInteractionScope
        .getState()
        .begin({ kind: 'handle-drag', nodeId: siteId, handle: SITE_BOUNDARY_DRAG_LABEL })
      setSiteVertexDragState({
        pointerId: event.pointerId,
        siteId,
        vertexIndex,
      })
      setCursorPoint(toWallPlanPoint(vertexPoint))
    },
    [displaySitePolygon, setSiteBoundaryLivePreview, setCursorPoint],
  )
  const handleSiteVertexDoubleClick = useCallback(
    (
      siteId: SiteNode['id'],
      vertexIndex: number,
      event: ReactPointerEvent<SVGCircleElement> | ReactMouseEvent<SVGCircleElement>,
    ) => {
      if (event.button !== 0) {
        return
      }

      event.preventDefault()
      event.stopPropagation()

      if (!(site && site.id === siteId && (site.polygon?.points?.length ?? 0) > 3)) {
        return
      }

      clearSiteBoundaryInteraction()

      updateNode(siteId, {
        polygon: {
          type: 'polygon',
          points: site.polygon.points.filter((_, index) => index !== vertexIndex),
        },
      })
    },
    [clearSiteBoundaryInteraction, site, updateNode],
  )
  const handleSiteMidpointPointerDown = useCallback(
    (siteId: SiteNode['id'], edgeIndex: number, event: ReactPointerEvent<SVGCircleElement>) => {
      if (event.button !== 0) {
        return
      }

      event.preventDefault()
      event.stopPropagation()
      setHoveredSiteHandleId(null)

      if (!(displaySitePolygon && displaySitePolygon.site.id === siteId)) {
        return
      }

      const basePolygon = displaySitePolygon.polygon.map(toWallPlanPoint)
      const startPoint = basePolygon[edgeIndex]
      const endPoint = basePolygon[(edgeIndex + 1) % basePolygon.length]
      if (!(startPoint && endPoint)) {
        return
      }

      const insertedPoint: WallPlanPoint = [
        (startPoint[0] + endPoint[0]) / 2,
        (startPoint[1] + endPoint[1]) / 2,
      ]
      const insertIndex = edgeIndex + 1
      const nextPolygon = [
        ...basePolygon.slice(0, insertIndex),
        insertedPoint,
        ...basePolygon.slice(insertIndex),
      ]

      if (useEditor.getState().phase !== 'site') {
        useEditor.getState().setPhase('site')
        useEditor.getState().armToolMode({ mode: 'select' })
      } else {
        selectSiteFloorplanContext()
      }

      const nextDraft = {
        siteId,
        polygon: nextPolygon,
      }
      siteBoundaryDraftRef.current = nextDraft
      setSiteBoundaryDraft(nextDraft)
      setSiteBoundaryLivePreview(siteId, nextPolygon)
      useInteractionScope
        .getState()
        .begin({ kind: 'handle-drag', nodeId: siteId, handle: SITE_BOUNDARY_DRAG_LABEL })
      setSiteVertexDragState({
        pointerId: event.pointerId,
        siteId,
        vertexIndex: insertIndex,
      })
      setCursorPoint(insertedPoint)
    },
    [displaySitePolygon, setSiteBoundaryLivePreview, setCursorPoint],
  )

  const handlePointerLeave = useCallback(() => {
    if (
      !(
        panStateRef.current ||
        floorplanRotationStateRef.current ||
        wallEndpointDragRef.current ||
        siteVertexDragState
      )
    ) {
      setCursorPoint(null)
    }
    setHoveredSiteHandleId(null)
    if (hoveredWallIdRef.current) {
      emitFloorplanWallLeave(hoveredWallIdRef.current)
      hoveredWallIdRef.current = null
    }
  }, [emitFloorplanWallLeave, siteVertexDragState, setCursorPoint])

  // Lightweight flag that mirrors the conditions under which
  // FloorplanCursorIndicatorOverlay renders — used to gate cursor-position
  // tracking. Derived locally here (rather than duplicating the overlay's full
  // useMemos) so this handler doesn't need to know about catalogCategory.
  const hasFloorplanCursorIndicator =
    Boolean(movingOpeningType) ||
    (mode === 'build' && tool !== null) ||
    (mode === 'select' && floorplanSelectionTool === 'marquee') ||
    mode === 'delete'

  const handleSvgPointerMove = useCallback(
    (event: ReactPointerEvent<SVGSVGElement>) => {
      const pointAskActive = usePointAsk.getState().active
      if (
        !pointAskActive &&
        roomPickingEnabled() &&
        !(event.target as Element).closest('.floorplan-registry-entry')
      ) {
        const point = getPlanPointFromClientPoint(event.clientX, event.clientY)
        if (point)
          hoverRoomFromHit(resolvePlanRoomHit(null, point), getSelectionModifierKeys(event), null)
      }
      if (
        !pointAskActive &&
        hasFloorplanCursorIndicator &&
        !isSpacePanPressed &&
        !panStateRef.current &&
        !floorplanRotationStateRef.current &&
        !guideInteractionRef.current &&
        !wallEndpointDragRef.current &&
        !siteVertexDragState
      ) {
        const rect = event.currentTarget.getBoundingClientRect()
        const nextPosition = {
          x: event.clientX - rect.left,
          y: event.clientY - rect.top,
        }
        setFloorplanCursorPosition((currentPosition) =>
          currentPosition &&
          currentPosition.x === nextPosition.x &&
          currentPosition.y === nextPosition.y
            ? currentPosition
            : nextPosition,
        )
      } else {
        setFloorplanCursorPosition((currentPosition) =>
          currentPosition === null ? currentPosition : null,
        )
      }

      handlePointerMove(event)
    },
    [
      handlePointerMove,
      hasFloorplanCursorIndicator,
      getPlanPointFromClientPoint,
      isSpacePanPressed,
      siteVertexDragState,
      setFloorplanCursorPosition,
    ],
  )

  const handleSvgPointerLeave = useCallback(() => {
    useEditor.getState().setHoveredRoom(null)
    setFloorplanCursorPosition(null)
    setHoveredGuideCorner(null)
    handlePointerLeave()
  }, [handlePointerLeave, setFloorplanCursorPosition])

  const handleMarqueePointerDown = useCallback(
    (event: ReactPointerEvent<SVGRectElement>) => {
      if (event.button !== 0) {
        return
      }

      const planPoint = getPlanPointFromClientPoint(event.clientX, event.clientY)
      if (!planPoint) {
        return
      }
      const snappedPoint = getSnappedFloorplanPoint(planPoint)

      event.preventDefault()
      event.stopPropagation()
      const rect = svgRef.current?.getBoundingClientRect()
      if (rect) {
        setFloorplanCursorPosition({
          x: event.clientX - rect.left,
          y: event.clientY - rect.top,
        })
      }
      setCursorPoint(snappedPoint)
      floorplanMarqueeSnapPointRef.current = snappedPoint
      syncPreviewSelectedIds([])
      useFloorplanMarquee.getState().begin({
        pointerId: event.pointerId,
        startClientX: event.clientX,
        startClientY: event.clientY,
        startPlanPoint: snappedPoint,
        currentPlanPoint: snappedPoint,
      })

      event.currentTarget.setPointerCapture(event.pointerId)
    },
    [
      getPlanPointFromClientPoint,
      syncPreviewSelectedIds,
      setFloorplanCursorPosition,
      setCursorPoint,
    ],
  )

  const handleMarqueePointerMove = useCallback(
    (event: ReactPointerEvent<SVGRectElement>) => {
      const rect = svgRef.current?.getBoundingClientRect()
      if (rect) {
        setFloorplanCursorPosition({
          x: event.clientX - rect.left,
          y: event.clientY - rect.top,
        })
      }

      const marquee = useFloorplanMarquee.getState().drag
      if (marquee?.pointerId !== event.pointerId) {
        return
      }

      const planPoint = getPlanPointFromClientPoint(event.clientX, event.clientY)
      if (!planPoint) {
        return
      }
      const snappedPoint = getSnappedFloorplanPoint(planPoint)

      event.preventDefault()
      event.stopPropagation()
      setCursorPoint(snappedPoint)

      const dragDistance = Math.hypot(
        event.clientX - marquee.startClientX,
        event.clientY - marquee.startClientY,
      )

      if (
        dragDistance >= FLOORPLAN_MARQUEE_DRAG_THRESHOLD_PX &&
        floorplanMarqueeSnapPointRef.current &&
        !pointsEqual(floorplanMarqueeSnapPointRef.current, snappedPoint)
      ) {
        sfxEmitter.emit('sfx:grid-snap')
      }
      floorplanMarqueeSnapPointRef.current = snappedPoint

      if (dragDistance >= FLOORPLAN_MARQUEE_DRAG_THRESHOLD_PX) {
        const bounds = getFloorplanSelectionBounds(marquee.startPlanPoint, snappedPoint)
        syncPreviewSelectedIds(getFloorplanSelectionIdsInBounds(bounds))
      } else {
        syncPreviewSelectedIds([])
      }

      // Advances the moving corner in the marquee store — re-renders only the
      // marquee overlay leaf, never this panel.
      useFloorplanMarquee.getState().setCurrent(snappedPoint)
    },
    [
      getFloorplanSelectionIdsInBounds,
      getPlanPointFromClientPoint,
      syncPreviewSelectedIds,
      setFloorplanCursorPosition,
      setCursorPoint,
    ],
  )

  const handleMarqueePointerUp = useCallback(
    (event: ReactPointerEvent<SVGRectElement>) => {
      const marqueeState = useFloorplanMarquee.getState().drag
      if (!marqueeState || marqueeState.pointerId !== event.pointerId) {
        return
      }

      const rawEndPlanPoint =
        getPlanPointFromClientPoint(event.clientX, event.clientY) ?? marqueeState.currentPlanPoint
      const endPlanPoint = getSnappedFloorplanPoint(rawEndPlanPoint)
      const modifierKeys = getSelectionModifierKeys(event)
      const dragDistance = Math.hypot(
        event.clientX - marqueeState.startClientX,
        event.clientY - marqueeState.startClientY,
      )

      event.preventDefault()
      event.stopPropagation()

      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId)
      }

      if (dragDistance >= FLOORPLAN_MARQUEE_DRAG_THRESHOLD_PX) {
        const bounds = getFloorplanSelectionBounds(marqueeState.startPlanPoint, endPlanPoint)
        const nextSelectedIds = getFloorplanSelectionIdsInBounds(bounds)
        addFloorplanSelection(nextSelectedIds, modifierKeys)
      } else {
        const hitId = getFloorplanHitIdAtPoint(rawEndPlanPoint)

        if (hitId) {
          toggleFloorplanSelection(hitId, modifierKeys)
        } else if (!(modifierKeys.meta || modifierKeys.ctrl || modifierKeys.shift)) {
          commitFloorplanSelection([])
        }
      }

      syncPreviewSelectedIds([])
      useFloorplanMarquee.getState().reset()
      floorplanMarqueeSnapPointRef.current = null
    },
    [
      addFloorplanSelection,
      commitFloorplanSelection,
      getFloorplanHitIdAtPoint,
      getFloorplanSelectionIdsInBounds,
      getPlanPointFromClientPoint,
      syncPreviewSelectedIds,
      toggleFloorplanSelection,
    ],
  )

  const handleMarqueePointerCancel = useCallback(
    (event: ReactPointerEvent<SVGRectElement>) => {
      if (useFloorplanMarquee.getState().drag?.pointerId !== event.pointerId) {
        return
      }

      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId)
      }

      useFloorplanMarquee.getState().reset()
      setFloorplanCursorPosition(null)
      floorplanMarqueeSnapPointRef.current = null
      syncPreviewSelectedIds([])
      setCursorPoint(null)
    },
    [syncPreviewSelectedIds, setFloorplanCursorPosition, setCursorPoint],
  )

  useEffect(() => {
    if (!isMarqueeSelectionToolActive) {
      useFloorplanMarquee.getState().reset()
      floorplanMarqueeSnapPointRef.current = null
      syncPreviewSelectedIds([])
      if (mode === 'select') {
        setCursorPoint(null)
      }
      return
    }

    setFloorplanCursorPosition(null)
  }, [
    isMarqueeSelectionToolActive,
    mode,
    syncPreviewSelectedIds,
    setFloorplanCursorPosition,
    setCursorPoint,
  ])

  useEffect(() => {
    if (mode !== 'delete') {
      useViewer.getState().setHoveredId(null)
    }
  }, [mode])

  useEffect(() => {
    const svg = svgRef.current
    if (!svg) {
      return
    }

    const getFallbackClientPoint = () => {
      const rect = svg.getBoundingClientRect()
      return {
        clientX: rect.left + rect.width / 2,
        clientY: rect.top + rect.height / 2,
      }
    }

    const handleNativeWheel = (event: WheelEvent) => {
      event.preventDefault()
      event.stopPropagation()

      floorplanNavigationSyncScheduler.flush()
      const widthFactor = Math.exp(event.deltaY * (event.ctrlKey ? 0.003 : 0.0015))
      zoomViewportAtClientPoint(event.clientX, event.clientY, widthFactor)
    }

    const handleGestureStart = (event: Event) => {
      floorplanNavigationSyncScheduler.flush()
      const gestureEvent = event as GestureLikeEvent
      gestureScaleRef.current = gestureEvent.scale ?? 1
      event.preventDefault()
      event.stopPropagation()
    }

    const handleGestureChange = (event: Event) => {
      const gestureEvent = event as GestureLikeEvent
      const nextScale = gestureEvent.scale ?? 1
      const previousScale = gestureScaleRef.current || 1
      const widthFactor = previousScale / nextScale
      const fallbackClientPoint = getFallbackClientPoint()

      zoomViewportAtClientPoint(
        gestureEvent.clientX ?? fallbackClientPoint.clientX,
        gestureEvent.clientY ?? fallbackClientPoint.clientY,
        widthFactor,
      )

      gestureScaleRef.current = nextScale
      event.preventDefault()
      event.stopPropagation()
    }

    const handleGestureEnd = (event: Event) => {
      gestureScaleRef.current = 1
      commitFloorplanZoom()
      event.preventDefault()
      event.stopPropagation()
    }

    svg.addEventListener('wheel', handleNativeWheel, { passive: false })
    svg.addEventListener('gesturestart', handleGestureStart, {
      passive: false,
    })
    svg.addEventListener('gesturechange', handleGestureChange, {
      passive: false,
    })
    svg.addEventListener('gestureend', handleGestureEnd, { passive: false })

    return () => {
      svg.removeEventListener('wheel', handleNativeWheel)
      svg.removeEventListener('gesturestart', handleGestureStart)
      svg.removeEventListener('gesturechange', handleGestureChange)
      svg.removeEventListener('gestureend', handleGestureEnd)
    }
  }, [commitFloorplanZoom, floorplanNavigationSyncScheduler, zoomViewportAtClientPoint])

  const restoreGroundLevelStructureSelection = useCallback(() => {
    const sceneNodes = useScene.getState().nodes
    const nextBuildingId =
      currentBuildingId ??
      site?.children
        .map((child) => (typeof child === 'string' ? sceneNodes[child as AnyNodeId] : child))
        .find((node): node is BuildingNode => node?.type === 'building')?.id ??
      null

    const nextGroundLevelId =
      nextBuildingId && nextBuildingId === currentBuildingId
        ? (floorplanLevels.find((level) => level.level === 0)?.id ??
          floorplanLevels[0]?.id ??
          (levelNode?.type === 'level' ? levelNode.id : null))
        : (() => {
            if (!nextBuildingId) {
              return null
            }

            const buildingNode = sceneNodes[nextBuildingId]
            if (buildingNode?.type !== 'building') {
              return null
            }

            const buildingLevels = buildingNode.children
              .map((child) => (typeof child === 'string' ? sceneNodes[child as AnyNodeId] : child))
              .filter((node): node is LevelNode => node?.type === 'level')
              .sort((a, b) => a.level - b.level)

            return (
              buildingLevels.find((level) => level.level === 0)?.id ?? buildingLevels[0]?.id ?? null
            )
          })()

    setPhase('building')
    setMode('select')

    const nextSelection: Parameters<typeof setSelection>[0] = {
      selectedIds: [],
      zoneId: null,
    }

    if (nextBuildingId) {
      nextSelection.buildingId = nextBuildingId
    }

    if (nextGroundLevelId) {
      nextSelection.levelId = nextGroundLevelId
    }

    setSelection(nextSelection)
  }, [currentBuildingId, floorplanLevels, levelNode, setMode, setPhase, setSelection, site])
  const activeDraftAnchorPoint =
    referenceScaleDraft?.start ??
    draftStart ??
    fenceDraftStart ??
    roofDraftStart ??
    activePolygonDraftPoints[0] ??
    null
  const floorplanCursorColor =
    mode === 'delete'
      ? palette.deleteStroke
      : wallEndpointDraft
        ? palette.editCursor
        : activeDraftAnchorPoint
          ? palette.draftStroke
          : palette.cursor
  const floorplanNavigationCursor =
    isPanning || isRotatingFloorplan ? 'grabbing' : isSpacePanPressed ? 'grab' : null
  const isFloorplanNavigationOverlayVisible = isSpacePanPressed || isPanning || isRotatingFloorplan
  const pendingReferenceDisplayLength =
    parseReferenceScaleLength(referenceScaleValue, referenceScaleUnit, locale) ?? Number.NaN
  const pendingReferenceRealLengthMeters =
    pendingReferenceScale && isValidReferenceScaleDisplayLength(pendingReferenceDisplayLength)
      ? convertReferenceLengthToMeters(pendingReferenceDisplayLength, referenceScaleUnit)
      : null
  const pendingReferenceMetersPerUnit =
    pendingReferenceScale && pendingReferenceRealLengthMeters
      ? pendingReferenceRealLengthMeters / pendingReferenceScale.measuredLengthUnits
      : null
  const pendingReferenceImageScaleFactor =
    pendingReferenceScale && pendingReferenceRealLengthMeters
      ? pendingReferenceRealLengthMeters / pendingReferenceScale.measuredLengthUnits
      : null
  const referenceScaleInputError = getReferenceScaleInputError(
    referenceScaleValue,
    referenceScaleUnit,
    locale,
  )
  const referenceScaleHint = referenceScaleInputError
    ? null
    : referenceScaleLengthHint(referenceScaleValue, referenceScaleUnit, locale)

  const floorplanBridgeStateRef = useRef({
    buildingPosition,
    buildingRotationY,
    buildingRotationDeg,
    floorplanGridWorldY,
    svgAspectRatio,
    paletteSurface: palette.surface,
    getFloorplanHitIdAtPoint,
    getPlanPointFromClientPoint,
  })
  floorplanBridgeStateRef.current = {
    buildingPosition,
    buildingRotationY,
    buildingRotationDeg,
    floorplanGridWorldY,
    svgAspectRatio,
    paletteSurface: palette.surface,
    getFloorplanHitIdAtPoint,
    getPlanPointFromClientPoint,
  }

  const has2dSvg = isFloorplanOpen && (levelNode?.type === 'level' || hasAmbientBuildingLevel)

  useEffect(() => {
    const svg = svgRef.current
    if (!(has2dSvg && svg)) {
      setEditorFloorplanContext(null)
      return
    }

    const getRect = () => {
      const rect = svgRef.current?.getBoundingClientRect()
      return rect && rect.width > 0 && rect.height > 0 ? rect : null
    }

    const currentViewBox = () => {
      const vp = latestViewportRef.current ?? latestFittedViewportRef.current
      const aspect = floorplanBridgeStateRef.current.svgAspectRatio || 1
      if (!vp) return null
      const height = vp.width / aspect
      return {
        vp,
        minX: vp.centerX - vp.width / 2,
        minY: vp.centerY - height / 2,
        width: vp.width,
        height,
      }
    }

    const clientToPlanFallback = (clientX: number, clientY: number): WallPlanPoint | null => {
      const rect = getRect()
      const vb = currentViewBox()
      if (!(rect && vb)) return null
      const svgX = vb.minX + ((clientX - rect.left) / rect.width) * vb.width
      const svgY = vb.minY + ((clientY - rect.top) / rect.height) * vb.height
      const { buildingRotationDeg: bRot } = floorplanBridgeStateRef.current
      const sceneRotDeg =
        FLOORPLAN_VIEW_ROTATION_DEG + latestFloorplanUserRotationDegRef.current - bRot
      const local = rotateSvgPoint({ x: svgX, y: svgY }, -sceneRotDeg)
      return toPlanPointFromSvgPoint(local)
    }

    const screenToWorld = (clientX: number, clientY: number): [number, number, number] | null => {
      const {
        buildingPosition: bPos,
        buildingRotationY: bRotY,
        floorplanGridWorldY: levelY,
        getPlanPointFromClientPoint: toPlan,
      } = floorplanBridgeStateRef.current
      const planPoint = toPlan(clientX, clientY) ?? clientToPlanFallback(clientX, clientY)
      if (!planPoint) return null
      const world = floorplanLocalToWorldPoint(toPoint2D(planPoint), bPos, bRotY)
      return [world.x, levelY, world.z]
    }

    const projectWorld = (point: readonly [number, number, number]) => {
      const svgEl = svgRef.current
      const rect = getRect()
      if (!(svgEl && rect)) return { x: 0, y: 0, ok: false }
      const {
        buildingPosition: bPos,
        buildingRotationY: bRotY,
        buildingRotationDeg: bRot,
      } = floorplanBridgeStateRef.current
      const local = worldToFloorplanLocalPoint(point[0], point[2], bPos, bRotY)
      const sceneEl = floorplanSceneRef.current
      const ctm = sceneEl?.getScreenCTM?.()
      if (ctm && typeof svgEl.createSVGPoint === 'function') {
        const pt = svgEl.createSVGPoint()
        pt.x = toSvgX(local.x)
        pt.y = toSvgY(local.y)
        const screen = pt.matrixTransform(ctm)
        const ok = Number.isFinite(screen.x) && Number.isFinite(screen.y)
        return { x: screen.x, y: screen.y, ok }
      }
      const vb = currentViewBox()
      if (!vb) return { x: 0, y: 0, ok: false }
      const sceneRotDeg =
        FLOORPLAN_VIEW_ROTATION_DEG + latestFloorplanUserRotationDegRef.current - bRot
      const rotated = rotateSvgPoint(toSvgPoint(local), sceneRotDeg)
      const x = rect.left + ((rotated.x - vb.minX) / vb.width) * rect.width
      const y = rect.top + ((rotated.y - vb.minY) / vb.height) * rect.height
      return { x, y, ok: Number.isFinite(x) && Number.isFinite(y) }
    }

    setEditorFloorplanContext({
      svgElement: svg,
      sceneElement: floorplanSceneRef.current,
      getRect,
      projectWorld,
      screenToWorld,
      cameraRay: (clientX, clientY) => {
        const world = screenToWorld(clientX, clientY)
        if (!world) return null
        return { origin: [world[0], world[1] + 50, world[2]], direction: [0, -1, 0] }
      },
      getCamera: () => {
        const rect = getRect()
        const vb = currentViewBox()
        if (!(rect && vb)) return null
        const {
          buildingPosition: bPos,
          buildingRotationY: bRotY,
          buildingRotationDeg: bRot,
          floorplanGridWorldY: levelY,
        } = floorplanBridgeStateRef.current
        const userRotationDeg = latestFloorplanUserRotationDegRef.current
        const sceneRotDeg = FLOORPLAN_VIEW_ROTATION_DEG + userRotationDeg - bRot
        const localCenter = rotateSvgPoint({ x: vb.vp.centerX, y: vb.vp.centerY }, -sceneRotDeg)
        const worldCenter = floorplanLocalToWorldPoint(localCenter, bPos, bRotY)
        const azimuth = cameraAzimuthFromFloorplanRotation(userRotationDeg)
        return {
          position: [
            worldCenter.x + Math.sin(azimuth) * 0.05,
            levelY + Math.max(20, vb.width * 1.5),
            worldCenter.z + Math.cos(azimuth) * 0.05,
          ],
          target: [worldCenter.x, levelY, worldCenter.z],
          fov: 50,
          aspect: rect.width / Math.max(1, rect.height),
          projection: 'orthographic',
          viewWidth: vb.width,
        }
      },
      pickAtScreenPoint: (clientX, clientY) => {
        const {
          buildingPosition: bPos,
          buildingRotationY: bRotY,
          floorplanGridWorldY: levelY,
          getFloorplanHitIdAtPoint: getHitId,
          getPlanPointFromClientPoint: toPlan,
        } = floorplanBridgeStateRef.current
        const planPoint = toPlan(clientX, clientY) ?? clientToPlanFallback(clientX, clientY)
        if (!planPoint) return null
        const world = floorplanLocalToWorldPoint(toPoint2D(planPoint), bPos, bRotY)
        const nodeId = getHitId(planPoint)
        const roomHit = resolvePlanRoomHit(nodeId, planPoint)
        return {
          nodeId,
          roomZoneId: roomHit?.zoneId ?? null,
          point: [world.x, levelY, world.z],
          normal: [0, 1, 0],
          planPoint,
        }
      },
      getLevelY: () => floorplanBridgeStateRef.current.floorplanGridWorldY,
      isSpacePanPressed: () => floorplanSpacePanPressedRef.current,
      captureCrop: (screenRect, options) => {
        const liveSvg = svgRef.current
        if (!liveSvg) return Promise.reject(new Error('The 2D plan view is not ready'))
        return captureFloorplanSvgCrop(liveSvg, screenRect, {
          ...options,
          backgroundColor: floorplanBridgeStateRef.current.paletteSurface,
        })
      },
      applyPose: (pose) => setPendingApplyPose(pose),
    })

    return () => setEditorFloorplanContext(null)
  }, [has2dSvg, levelId])

  return (
    <div
      className="pointer-events-auto flex h-full w-full flex-col overflow-hidden bg-background/95"
      onPointerEnter={() => setFloorplanHovered(true)}
      onPointerLeave={() => {
        setFloorplanHovered(false)
        setFloorplanCursorPosition(null)
      }}
      ref={containerRef}
    >
      <FloorplanSiteKeyHandler onRestoreGroundLevel={restoreGroundLevelStructureSelection} />
      <div className="relative min-h-0 flex-1 bg-white" ref={viewportHostRef}>
        <FloorplanCursorIndicator
          cursorColor={floorplanCursorColor}
          floorplanSelectionTool={floorplanSelectionTool}
          indicatorBadgeOffsetX={FLOORPLAN_CURSOR_BADGE_OFFSET_X}
          indicatorBadgeOffsetY={FLOORPLAN_CURSOR_BADGE_OFFSET_Y}
          indicatorLineHeight={FLOORPLAN_CURSOR_INDICATOR_LINE_HEIGHT}
          isPanning={isPanning || isRotatingFloorplan}
          movingOpeningType={movingOpeningType}
        />
        {showGuides && canInteractWithGuides && selectedGuide && (
          <FloorplanGuideHandleHint
            anchor={guideHandleHintAnchor}
            isDarkMode={isDark}
            isMacPlatform={isMacPlatform}
            rotationModifierPressed={rotationModifierPressed}
            showScaleHint={!selectedGuide.scaleReference}
          />
        )}
        {/* Floating Move / Duplicate / Delete buttons for registered
            kinds. All kinds are registry-driven now, so these are the
            only action menus the floor plan mounts — the single-node
            pill, plus the group pill for multi-selections. */}
        <FloorplanRegistryActionMenu />
        <FloorplanGroupActionMenu />
        <FloorplanDrawingTypeSwitch className={planOnRight ? 'right-24 left-auto' : undefined} />

        {!isStudioWorkspace &&
          sceneLeft !== null &&
          (levelNode?.type === 'level' || hasAmbientBuildingLevel) &&
          (compassHost ? (
            createPortal(
              <FloorplanCompassButton
                needleRef={compassNeedleRef}
                northRotationDeg={floorplanUserRotationDeg}
                onAlignNorth={alignFloorplanViewToNorth}
                style={compassStyle}
              />,
              compassHost,
            )
          ) : (
            <FloorplanCompassButton
              needleRef={compassNeedleRef}
              northRotationDeg={floorplanUserRotationDeg}
              onAlignNorth={alignFloorplanViewToNorth}
            />
          ))}

        {referenceScaleDraft && (
          <div className="pointer-events-none absolute top-3 left-1/2 z-30 -translate-x-1/2 rounded-md border bg-background/95 px-3 py-2 text-center text-sm shadow-sm">
            {referenceScaleDraft.start
              ? 'Click the other end of that distance'
              : 'Click one end of a distance you know — e.g. a dimension printed on the plan'}
          </div>
        )}

        {pendingReferenceScale && (
          <form
            className="absolute top-1/2 left-1/2 z-40 w-[22rem] -translate-x-1/2 -translate-y-1/2 rounded-xl border border-border bg-background/95 p-3.5 text-foreground shadow-2xl backdrop-blur-md"
            onKeyDown={(event) => {
              // The focused length input keeps Escape from reaching the global
              // handler — cancel the flow from here too.
              if (event.key === 'Escape') {
                event.preventDefault()
                event.stopPropagation()
                guideEmitter.emit('guide:cancel-reference-scale')
              }
            }}
            onSubmit={(event) => {
              event.preventDefault()
              handleReferenceScaleConfirm()
            }}
          >
            <div className="mb-3 flex items-start gap-2.5">
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border border-border bg-black/4 dark:bg-white/5">
                <Ruler className="h-4 w-4 text-foreground/80" />
              </div>
              <div className="min-w-0">
                <div className="font-medium text-sm">Set overlay scale</div>
                <div className="mt-0.5 text-muted-foreground text-xs leading-4">
                  Enter the real-world length of the line you just drew. The image will resize to
                  match it.
                </div>
              </div>
            </div>

            <div className="mb-3 rounded-xl border border-border/70 bg-black/4 dark:bg-white/5 px-3 py-2">
              <div className="text-[11px] text-muted-foreground uppercase tracking-wide">
                Drawn line
              </div>
              <div className="mt-1 font-medium text-sm">
                {formatMeasurement(
                  pendingReferenceScale.measuredLengthUnits,
                  unit,
                  null,
                  metricNotation,
                )}
              </div>
            </div>

            <label className="block">
              <span className="mb-1.5 block font-medium text-muted-foreground text-xs">
                Real length
              </span>
              <div className="grid grid-cols-[1fr_8.25rem] gap-2">
                <input
                  aria-invalid={Boolean(referenceScaleInputError)}
                  className={cn(
                    'h-9 rounded-lg border bg-background px-3 text-sm outline-none transition focus:border-foreground/40',
                    referenceScaleInputError ? 'border-destructive/60' : 'border-border',
                  )}
                  onChange={(event) => setReferenceScaleValue(event.target.value)}
                  placeholder={`e.g. 3.5, 180cm or 5'11"`}
                  type="text"
                  value={referenceScaleValue}
                />
                <select
                  className="h-9 rounded-lg border border-border bg-background px-2 text-sm outline-none transition focus:border-foreground/40"
                  onChange={(event) =>
                    setReferenceScaleUnit(event.target.value as ReferenceScaleUnit)
                  }
                  value={referenceScaleUnit}
                >
                  <option value="meters">Meters</option>
                  <option value="centimeters">Centimeters</option>
                  <option value="feet">Feet</option>
                  <option value="inches">Inches</option>
                </select>
              </div>
              <span
                className={cn(
                  'mt-1.5 block text-xs',
                  referenceScaleInputError ? 'text-destructive' : 'text-muted-foreground',
                )}
              >
                {referenceScaleInputError ??
                  referenceScaleHint ??
                  'Any decimal works. Use the known real length, not the drawn value.'}
              </span>
            </label>

            <div className="mt-3 rounded-lg bg-muted/45 px-3 py-2 text-muted-foreground text-xs">
              {pendingReferenceImageScaleFactor
                ? `Image will scale ${formatFloorplanNumber(pendingReferenceImageScaleFactor, locale, 3)}x from the first point.`
                : 'Enter a valid length to preview the scale.'}
            </div>

            <div className="mt-4 flex justify-end gap-2">
              <button
                className="h-8 rounded-lg border border-border px-3 font-medium text-muted-foreground text-xs transition hover:bg-black/5 dark:hover:bg-white/8 hover:text-foreground"
                onClick={() => setPendingReferenceScale(null)}
                type="button"
              >
                Cancel
              </button>
              <button
                className="h-8 rounded-lg bg-foreground px-3 font-medium text-background text-xs transition hover:bg-foreground/90 disabled:cursor-not-allowed disabled:opacity-50"
                disabled={!pendingReferenceMetersPerUnit}
                type="submit"
              >
                Save Scale
              </button>
            </div>
          </form>
        )}

        {levelNode?.type !== 'level' && !hasAmbientBuildingLevel ? (
          <div className="flex h-full items-center justify-center px-6 text-center text-muted-foreground text-sm">
            Switch to a building level to view and edit the floorplan.
          </div>
        ) : isFloorplanOpen ? (
          // The panel stays mounted in 3D mode (display:none) to keep the
          // portalled compass + viewport state warm, but the heavy 2D scene
          // (registry layer → one InteractiveGeometry per node, geometry
          // renderer, handle layers) must NOT render/reconcile while hidden —
          // otherwise every scene/selection change in pure 3D re-rendered the
          // whole floorplan tree (profiler: 150–200ms on a wall-endpoint drag).
          // `isFloorplanOpen` is "the plan is in a pane", so this still renders fully
          // in both 2D and split. Viewport state lives on the still-mounted
          // panel, so pan/zoom is preserved across the toggle.
          <svg
            className="h-full w-full touch-none"
            data-pascal-floorplan-2d
            onClick={isMarqueeSelectionToolActive ? undefined : handleSvgClick}
            onContextMenu={(event) => event.preventDefault()}
            onDoubleClick={isMarqueeSelectionToolActive ? undefined : handleBackgroundDoubleClick}
            onPointerCancel={endFloorplanNavigation}
            onPointerDown={handleSvgPointerDown}
            onPointerDownCapture={handleNavigationPointerDown}
            onPointerLeave={handleSvgPointerLeave}
            onPointerMove={handleSvgPointerMove}
            onPointerUp={handleSvgPointerUp}
            ref={svgRef}
            style={{
              cursor:
                floorplanNavigationCursor ??
                (isPointAskActive
                  ? POINT_ASK_CURSOR
                  : referenceScaleDraft
                    ? 'crosshair'
                    : EDITOR_CURSOR),
              overflow: 'visible',
            }}
            viewBox={`${presentationViewBox.minX} ${presentationViewBox.minY} ${presentationViewBox.width} ${presentationViewBox.height}`}
          >
            <defs>
              <pattern
                height={wallSelectionHatchSpacing}
                id={wallSelectionHatchId}
                patternUnits="userSpaceOnUse"
                width={wallSelectionHatchSpacing}
              >
                <line
                  stroke={palette.selectedStroke}
                  strokeOpacity={1}
                  strokeWidth={wallSelectionHatchStrokeWidth}
                  x1="0"
                  x2={wallSelectionHatchSpacing}
                  y1="0"
                  y2={wallSelectionHatchSpacing}
                />
              </pattern>
              <pattern
                height={wallSelectionHatchSpacing}
                id={slabSelectionHatchId}
                patternUnits="userSpaceOnUse"
                width={wallSelectionHatchSpacing}
              >
                <line
                  stroke={palette.selectedStroke}
                  strokeOpacity={0.78}
                  strokeWidth={slabSelectionHatchStrokeWidth}
                  x1="0"
                  x2={wallSelectionHatchSpacing}
                  y1="0"
                  y2={wallSelectionHatchSpacing}
                />
              </pattern>
            </defs>
            <rect
              fill={palette.surface}
              height={presentationPaintViewBox.height}
              ref={floorplanBackgroundRef}
              width={presentationPaintViewBox.width}
              x={presentationPaintViewBox.minX}
              y={presentationPaintViewBox.minY}
            />

            <g
              data-floorplan-scene=""
              ref={floorplanSceneRef}
              transform={
                floorplanSceneRotationDeg !== 0 ? `rotate(${floorplanSceneRotationDeg})` : undefined
              }
            >
              <FloorplanGridLayer
                majorGridPath={majorGridPath}
                minorGridPath={minorGridPath}
                palette={palette}
                showGrid={showGrid}
              />

              {/* Dev-only: draw each wall's opening-snap hit area (the
                  capsule of points within the snap radius of its centerline).
                  Gated on the developer-menu toggle. Painted right after the
                  grid so the translucent capsules sit under the wall / opening
                  glyphs. */}
              <FloorplanVoronoiLayer />

              <FloorplanReferenceFloorLayer
                data={referenceFloorData}
                opacity={referenceFloorOpacity}
              />

              <FloorplanGuideLayer
                activeGuideInteractionGuideId={activeGuideInteractionGuideId}
                activeGuideInteractionMode={activeGuideInteractionMode}
                guides={displayGuides}
                guideUi={guideUi}
                isInteractive={canInteractWithGuides}
                onGuideSelect={handleGuideSelect}
                onGuideTranslateStart={handleGuideTranslateStart}
                selectedGuideId={selectedGuideId}
              />

              {/* Stair is fully registry-driven for committed nodes
                  (`def.floorplan` on the stair kind). The only thing left for
                  this view is the in-flight build preview, which lives outside
                  the scene graph (so `FloorplanRegistryLayer` can't see it).
                  `FloorplanStairBuildPreviewLayer` owns it as a leaf that
                  subscribes to the `useStairBuildPreview` store directly, so a
                  per-`grid:move` cursor update re-renders only that tiny layer
                  rather than this whole panel. */}
              <FloorplanStairBuildPreviewLayer palette={floorplanRegistryPalette} />

              <FloorplanReferenceScaleLayer
                draft={referenceScaleDraft}
                guides={displayGuides}
                guideUi={guideUi}
                palette={palette}
                unit={unit}
                unitsPerPixel={floorplanUnitsPerPixel}
              />

              {isMarqueeSelectionToolActive && !isPointAskActive && (
                <rect
                  fill="transparent"
                  height={presentationViewBox.height}
                  onClick={(event) => {
                    event.preventDefault()
                    event.stopPropagation()
                  }}
                  onDoubleClick={(event) => {
                    event.preventDefault()
                    event.stopPropagation()
                  }}
                  onPointerCancel={handleMarqueePointerCancel}
                  onPointerDown={handleMarqueePointerDown}
                  onPointerMove={handleMarqueePointerMove}
                  onPointerUp={handleMarqueePointerUp}
                  style={{ cursor: EDITOR_CURSOR }}
                  width={presentationViewBox.width}
                  x={presentationViewBox.minX}
                  y={presentationViewBox.minY}
                />
              )}

              {/* Registry-driven floor-plan layer. Every committed node kind
                  supplies its geometry through `NodeDefinition.floorplan`.
                  The provider carries editor presentation data—palette,
                  scale, rotation, and the shared selection-hatch pattern. */}
              <FloorplanRenderProvider
                getSceneRotationDeg={getFloorplanSceneRotationDeg}
                hatchPatternId={wallSelectionHatchId}
                palette={floorplanRegistryPalette}
                sceneRotationDeg={floorplanSceneRotationDeg}
                unitsPerPixel={floorplanUnitsPerPixel}
              >
                {/* Wrapped in a measured `<g>` so `fittedViewport` can
                    fit to just the painted node geometry — measuring the
                    whole rotation group would include the grid layer,
                    whose extent is derived from the current viewBox and
                    would create a measure→fit→measure loop. */}
                <g ref={floorplanContentRef}>
                  {/* Site-plan mode swaps the level drawing for the lot /
                      setback / footprint drawing, in SITE coordinates. */}
                  {activeDrawingType === 'site-plan' ? (
                    <FloorplanSitePlanLayer />
                  ) : (
                    <FloorplanRegistryLayer />
                  )}
                  {/* Faint footprint ghost of the node being placed by a
                      registry placement tool (e.g. column), following the
                      cursor. The 3D mesh preview is hidden in 2D, so this is
                      the only placement visual in the floor plan. See
                      `floorplan-placement-preview-layer.tsx`. */}
                  <FloorplanPlacementPreviewLayer />
                  {/* Bridge-wall ghost previews painted on top of the
                      registry layer (drag-time only); cleared by the
                      wall move's `commit()` so real bridges replace
                      them without a frame of overlap. See
                      `floorplan-wall-move-ghost-layer.tsx`. */}
                  <FloorplanWallMoveGhostLayer />
                </g>
                {/* Dashed walls of the level below / above, over the plan but
                    outside the measured group so they never change the fit. */}
                {activeDrawingType !== 'site-plan' && (
                  <FloorplanAdjacentWallsLayer levelId={levelNode?.id} />
                )}
                {activeDrawingType !== 'site-plan' && <FloorplanOpenWallEndsLayer />}
                <FloorplanMeasurementToolLayer />
                <FloorplanRegisteredToolLayer />
                {floorplanSceneSlot}
              </FloorplanRenderProvider>
              {/* Cursor-driven placement ghost for movingNode when the
                  active kind is registry-driven. Renders via a portal
                  into the floor-plan scene <g> (the data-floorplan-scene
                  attribute below); see floorplan-registry-move-overlay.tsx. */}
              <FloorplanRegistryMoveOverlay />

              {/* Figma-style alignment guides published by the move
                  overlay during a free-translate drag. Sits above the
                  registry layer so the red lines and distance pills
                  paint on top of node geometry. */}
              <FloorplanAlignmentGuideLayer unitsPerPixel={floorplanUnitsPerPixel} />

              {/* The property line, its vertex handles and its edge labels are
                  drawn in BUILDING-LOCAL metres (the frame the level's walls
                  live in). The site-plan drawing type draws the lot itself, in
                  SITE metres, so mounting these there paints a second lot
                  offset by the building's own position — the "two dashed
                  boxes" — and it shifts whenever the house moves. */}
              {activeDrawingType !== 'site-plan' && (
                <FloorplanSiteLayer
                  dimmed={selectedIds.length > 1 || previewSelectedIds.length > 1}
                  isHighlighted={isSiteBoundaryHighlighted}
                  palette={palette}
                  sitePolygon={visibleSitePolygon}
                />
              )}

              {activeDrawingType !== 'site-plan' && (
                <FloorplanPolygonHandleLayer
                  edgeHandles={siteEdgeHandles}
                  hoveredHandleId={hoveredSiteHandleId}
                  midpointHandles={siteMidpointHandles}
                  onHandleHoverChange={setHoveredSiteHandleId}
                  onMidpointPointerDown={(nodeId, edgeIndex, event) =>
                    handleSiteMidpointPointerDown(nodeId as SiteNode['id'], edgeIndex, event)
                  }
                  onVertexDoubleClick={(nodeId, vertexIndex, event) =>
                    handleSiteVertexDoubleClick(nodeId as SiteNode['id'], vertexIndex, event)
                  }
                  onVertexPointerDown={(nodeId, vertexIndex, event) =>
                    handleSiteVertexPointerDown(nodeId as SiteNode['id'], vertexIndex, event)
                  }
                  palette={palette}
                  unitsPerPixel={floorplanUnitsPerPixel}
                  vertexHandles={siteVertexHandles}
                />
              )}

              {activeDrawingType !== 'site-plan' && (
                <FloorplanSiteEdgeLabelLayer
                  labelBackground={isDark ? '#0f172a' : '#ffffff'}
                  labelText={isDark ? '#e2e8f0' : '#171717'}
                  palette={palette}
                  sceneRotationDeg={floorplanSceneRotationDeg}
                  shouldShow={shouldShowSiteEdgeLabels}
                  sitePolygon={visibleSitePolygon}
                  unit={unit}
                  unitsPerPixel={floorplanUnitsPerPixel}
                />
              )}

              {/* "Magnetic" wall-snap beacon — per-kind glyph at the active
                  draft / endpoint-move snap point. Same store + coord space as
                  the alignment guides. */}
              <FloorplanSnapBeaconLayer unitsPerPixel={floorplanUnitsPerPixel} />

              <FloorplanMarqueeOverlay cursorColor={palette.cursor} />

              {/* This shared layer now carries only the per-CLICK draft anchors
                  (reference-scale start + committed polygon vertices). The
                  cursor-following draft geometry moved to the leaves below
                  (`FloorplanLinearDraftLayer` for wall/fence/roof,
                  `FloorplanDraftCursorLayer` for polygon previews), which read
                  the live END points from the draft store so a per-move update
                  never re-renders this panel. */}
              <FloorplanDraftLayer
                anchorFill={palette.anchor}
                draftAnchorPoints={[
                  ...(referenceScaleDraft?.start
                    ? [
                        {
                          x: toSvgX(referenceScaleDraft.start[0]),
                          y: toSvgY(referenceScaleDraft.start[1]),
                          isPrimary: true,
                        },
                      ]
                    : []),
                  ...activePolygonDraftPoints.map((point, index) => ({
                    x: toSvgX(point[0]),
                    y: toSvgY(point[1]),
                    isPrimary: index === 0,
                  })),
                ]}
                draftFill={palette.draftFill}
                draftPolygonPoints={null}
                draftStroke={palette.draftStroke}
                linearDraftSegment={null}
                polygonDraftClosingSegment={null}
                polygonDraftPolygonPoints={null}
                polygonDraftPolylinePoints={null}
                unitsPerPixel={floorplanUnitsPerPixel}
              />

              <FloorplanLinearDraftLayer
                draftFill={palette.draftFill}
                draftStroke={palette.draftStroke}
                fenceDraftStart={fenceDraftStart}
                isDark={isDark}
                isFenceBuildActive={isFenceBuildActive}
                isRoofBuildActive={isRoofBuildActive}
                isWallBuildActive={isWallBuildActive}
                levelId={levelId}
                measurementStroke={palette.measurementStroke}
                roofDraftStart={roofDraftStart}
                sceneRotationDeg={floorplanSceneRotationDeg}
                unit={unit}
                unitsPerPixel={floorplanUnitsPerPixel}
                wallDraftStart={draftStart}
                walls={walls}
              />

              {selectedGuide && showGuides && (
                <FloorplanGuideSelectionOverlay
                  guide={selectedGuide}
                  isDarkMode={isDark}
                  onCornerHoverChange={setHoveredGuideCorner}
                  onCornerPointerDown={handleGuideCornerPointerDown}
                  rotationModifierPressed={rotationModifierPressed}
                  sceneRotationDeg={floorplanSceneRotationDeg}
                  showHandles={canInteractWithGuides && guideUi[selectedGuide.id]?.locked !== true}
                />
              )}

              {guideRotationReadout && (
                <RotationAngleOverlay
                  overlay={guideRotationReadout}
                  palette={{
                    measurementLabelBackground: isDark ? '#0f172a' : '#ffffff',
                    measurementLabelText: isDark ? '#e2e8f0' : '#171717',
                    measurementStroke: palette.measurementStroke,
                  }}
                  sceneRotationDeg={floorplanSceneRotationDeg}
                  unitsPerPixel={floorplanUnitsPerPixel}
                />
              )}

              <FloorplanDraftCursorLayer
                activePolygonDraftPoints={activePolygonDraftPoints}
                cursorColor={floorplanCursorColor}
                draftFill={palette.draftFill}
                draftStroke={palette.draftStroke}
                isPolygonDraftBuildActive={isPolygonDraftBuildActive}
                polygonDraftStroke={
                  isSlabBuildActive || isCeilingBuildActive ? palette.wallStroke : undefined
                }
                unitsPerPixel={floorplanUnitsPerPixel}
              />

              {activeDraftAnchorPoint && (
                <circle
                  cx={toSvgX(activeDraftAnchorPoint[0])}
                  cy={toSvgY(activeDraftAnchorPoint[1])}
                  fill={palette.anchor}
                  fillOpacity={0.95}
                  r={FLOORPLAN_DRAFT_ANCHOR_RADIUS_PX * floorplanUnitsPerPixel}
                  vectorEffect="non-scaling-stroke"
                />
              )}
            </g>
            {isFloorplanNavigationOverlayVisible && (
              <rect
                fill="transparent"
                height={presentationViewBox.height}
                pointerEvents="all"
                style={{ cursor: floorplanNavigationCursor ?? 'grab' }}
                width={presentationViewBox.width}
                x={presentationViewBox.minX}
                y={presentationViewBox.minY}
              />
            )}
          </svg>
        ) : null}
      </div>
    </div>
  )
}
