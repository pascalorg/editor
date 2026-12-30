// Re-exports of the scene / viewer hooks so consumers composing their
// own shells on top of `@pascal-app/editor` (community-app, embedders)
// don't have to learn three separate package imports. The canonical
// definitions still live in `@pascal-app/core` / `@pascal-app/viewer`.
import { registerCompiledMessages as registerEditorMessages } from '@pascal-app/core'
import { messages as editorEnglishMessages } from './i18n/locales/en/messages'

// Published-package consumers need compiled English too: Lingui cannot
// interpolate a raw fallback literal in production. Other bundled locales
// remain explicitly host-registered through `@pascal-app/editor/locales`.
registerEditorMessages('en', '', editorEnglishMessages)

export {
  type ApplySceneSnapshotOptions,
  acquireSceneReadOnlyLease,
  applyScenePatch,
  applySceneSnapshot,
  buildMeasurementAngleArcPoints,
  buildSvgAnnularSectorPath,
  buildSvgArcPath,
  buildSvgArrowHeadPoints,
  type CompiledTranslationMessages,
  clampPlanValue,
  closeDoorOpenState,
  closeWindowOpenState,
  createFloorplanContextExtensions,
  createI18n,
  cubicMetersToVolumeUnit,
  DEFAULT_CURVED_STAIR_INNER_RADIUS,
  DEFAULT_CURVED_STAIR_SWEEP_ANGLE,
  DEFAULT_SPIRAL_SHOW_CENTER_COLUMN,
  DEFAULT_SPIRAL_SHOW_STEP_SUPPORTS,
  DEFAULT_SPIRAL_STAIR_SWEEP_ANGLE,
  DEFAULT_SPIRAL_TOP_LANDING_DEPTH,
  DEFAULT_SPIRAL_TOP_LANDING_MODE,
  DEFAULT_STAIR_ATTACHMENT_SIDE,
  DEFAULT_STAIR_FILL_TO_FLOOR,
  DEFAULT_STAIR_OPENING_OFFSET,
  DEFAULT_STAIR_RAILING_HEIGHT,
  DEFAULT_STAIR_RAILING_MODE,
  DEFAULT_STAIR_THICKNESS,
  DEFAULT_STAIR_TYPE,
  DEFAULT_STAIR_WIDTH,
  defaultI18n,
  FLOORPLAN_CONTEXT_EXTENSION_KEY,
  FLOORPLAN_GEOMETRY_METADATA_KEY,
  type FloorplanAnnotationRole,
  type FloorplanMetricNotation,
  type FloorplanRenderPurpose,
  type FloorplanSchedule,
  type FloorplanWallDimensionFaces,
  floorplanGeometryMetadata,
  formatAngleRadians,
  formatAreaLabel,
  formatLength,
  formatLinearMeasurement,
  formatNumber,
  formatVolumeLabel,
  getArcPlanPoint,
  getAreaUnitLabel,
  getDisplayedDoorValue,
  getDisplayedWindowShutterValue,
  getDisplayedWindowValue,
  getLinearUnitLabel,
  getLocale,
  getPlanPointDistance,
  getThickPlanLinePolygon,
  getVolumeUnitLabel,
  interpolatePlanPoint,
  isOperableWindowType,
  type LinearUnit,
  linearControlValueToMeters,
  linearUnitToMeters,
  type MarkResolution,
  metersToLinearUnit,
  movePlanPointTowards,
  normalizeDecimalInput,
  type OpeningMarkKind,
  openDoorOpenState,
  openWindowOpenState,
  orderedOpenings,
  type PascalI18n,
  PascalI18nProvider,
  parseLinearMeasurementInput,
  parseLocalizedNumber,
  persistResolvedMarks,
  readFloorplanContext,
  readFloorplanGeometryMetadata,
  readFloorplanMetricNotationOverride,
  registerCompiledMessages,
  registerMessages,
  resolveElevatorNodeSupportY,
  resolveElevatorSupportLevelId,
  resolveElevatorSupportY,
  resolveMarkDetail,
  resolveMarks,
  rotatePlanVector,
  type SceneCommit,
  type SceneCommitListener,
  type SceneCommitOrigin,
  type SceneMaterialPatch,
  type SceneNodePatch,
  type ScenePatch,
  type SceneSnapshot,
  separatorFloorElevation,
  setLocale,
  setWindowShuttersOpenState,
  squareMetersToAreaUnit,
  subscribe,
  subscribeSceneCommits,
  type TranslationMessage,
  type TranslationMessages,
  type TranslationParams,
  translate,
  useLocale,
  usePascalI18n,
  useScene,
  WALL_PUSH_AFFORDANCE,
  type WallPushArrowPayload,
  type WindowOpenAnimationOptions,
  type WindowShutterField,
  wallPullSeed,
  withFloorplanGeometryMetadata,
} from '@pascal-app/core'
export {
  isTypingTarget,
  MEASUREMENT_ACTIVE_COLOR,
  MEASUREMENT_DANGLING_COLOR,
  MEASUREMENT_FLOORPLAN_COLOR,
  MEASUREMENT_PERSISTENT_COLOR,
  measurementFloorplanPresentationColor,
  measurementPolygonLabelAnchor,
  measurementPresentationColor,
  triangulateMeasurementPolygon,
  useViewer,
} from '@pascal-app/viewer'
export { useAudioSettings as useAudio, useViewerUiSounds } from '@pascal-app/viewer/sfx'
export type { ActionMenuPlacement, RoomKey, RoomSelectionRecord } from '@pascal-app/viewer/ui'
export {
  applyViewerClick,
  applyViewerHover,
  DaylightMenu,
  DroneHud,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
  displayRoomName,
  EdgesToggleItem,
  type FirstPersonHudState,
  FloorplanCompassButton,
  type FloorplanCompassButtonProps,
  FloorplanDimensionRenderer,
  FloorplanGeometryRenderer,
  FloorplanPreview,
  type FloorplanPreviewProps,
  type FloorplanPreviewScene,
  framedLookAt,
  frameViewerCamera,
  frameViewerNode,
  LocalizedHtml,
  localizedLevelName,
  normalizeViewerStageModes,
  openSkyPanel,
  ParametricViewerRooms,
  QualityMenu,
  resolveMobileViewerStageMode,
  resolveViewerStageMode,
  SceneLoader,
  SkyControl,
  sceneThemeName,
  subscribeCameraPose,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  useFirstPersonHud,
  useFollowPascal,
  useSkyPanel,
  useViewerCameraNavigationSync,
  useViewerFloorDisplay,
  VIEWER_STAGE_MODES,
  ViewerControlsBar,
  type ViewerControlsBarProps,
  ViewerHoverLabel,
  type ViewerPick,
  ViewerRooms,
  ViewerSceneHeader,
  type ViewerSceneHeaderProps,
  ViewerSelectionManager,
  type ViewerSource,
  ViewerStage,
  type ViewerStageMode,
  type ViewerStageProps,
  ViewerStageSwitcher,
  type ViewerStageSwitcherProps,
  viewerStageIncludes3D,
  WalkthroughHud,
  type WalkthroughHudProps,
  type WalkthroughInteract,
} from '@pascal-app/viewer/ui'
export type { EditorProps } from './components/editor'
export { default as Editor } from './components/editor'
export { ActionMenuButton } from './components/editor/action-menu-button'
// Headless component aliases: the implementation files keep their
// internal names (`ParametricInspector`, `FloatingActionMenu`) because
// they're referenced throughout the editor's own internals; the public
// surface uses the shorter, shell-friendly names from the unified
// preset-system spec.
export { BakeExporter } from './components/editor/bake-exporter'
export { BakeThumbnail, prepareBakeThumbnailLook } from './components/editor/bake-thumbnail'
export { ConstructionRevealAudio } from './components/editor/construction-reveal-audio'
export { copyCollectionIds, duplicateNodeAndPickUp } from './components/editor/duplicate-node'
export { FirstPersonControls } from './components/editor/first-person-controls'
export { FloatingActionMenu as FloatingMenu } from './components/editor/floating-action-menu'
export { openingElevation } from './components/editor/floor-openings-overlay'
export { applyFloorplanCameraPose } from './components/editor/floorplan-context-bridge'
// Embed surface — the editor's real in-canvas affordances, so a host can mount
// authentic selection handles, interactive build tools, and the mover on top
// of a bare `<Viewer>` without the full `<Editor>` shell.
//  - `NodeArrowHandles` renders the selected node's registry resize/rotate/move
//    handles.
//  - `MoveTool` runs the kind-owned mover once a translate handle arms
//    `useEditor.movingNode`.
//  - `ToolManager` mounts the active registry build tool (wall / door / window /
//    …) for interactive placement when `useEditor` is in build mode with a
//    tool, plus the snap/alignment guide layers. Mount it only while a tool is
//    active to avoid its select-mode boundary editors.
//  - `Grid` is the interactive drafting plane: it raycasts the pointer and
//    emits the `grid:move` / `grid:click` events the build tools consume (the
//    wall tool is driven entirely by them; door/window use them for free-follow
//    alongside the viewer's `wall:*` mesh events). Without it the tools mount
//    but their cursor never tracks the pointer. Mount it while a tool is active.
// All read `useViewer` selection + `useEditor` state, and cooperate with host
// camera controls via the `useViewer.inputDragging` / `useEditor.movingNode`
// flags. Tools place onto `useViewer.selection.levelId`, so the host must set a
// building + level selection first.
export { EDITOR_GRID_INPUT_NAME, Grid } from './components/editor/grid'
export {
  DimensionPill,
  type DimensionPillPart,
  formatMeasurement,
  MeasurementPill,
} from './components/editor/measurement-pill'
export { NodeActionMenu } from './components/editor/node-action-menu'
// In-world arrow handle primitives (chevron geometry, invisible hit area,
// shared material, palette + scale constants). Re-exported so kind-owned
// 3D selection affordances in `@pascal-app/nodes` (duct side-move / height /
// extend arrows) reuse the same UI family as the wall / fence side handles.
export {
  ARROW_COLOR,
  ARROW_HOVER_COLOR,
  ARROW_SCALE,
  createArrowHandleGeometry,
  createArrowHitAreaGeometry,
  HandleArrow,
  type HandleArrowInputShape,
  type HandleArrowPlacement,
  type HandleArrowProps,
  InvisibleHandleHitArea,
  NO_RAYCAST,
  NodeArrowHandles,
  swallowNextClick,
  useArrowMaterial,
  useInvisibleHitAreaMaterial,
} from './components/editor/node-arrow-handles'
export { QuickMeasurementCard } from './components/editor/quick-measurement-card'
export { SelectionManager } from './components/editor/selection-manager'
export { SeparatorEndGrip } from './components/editor/separator-end-grip'
// A base plate's panel (one connected footprint's floor and foundation); the
// slab kind's panel hands base plates to it.
export { selectOwnedNode } from './components/editor/slab-hole-highlights'
export {
  type SnapshotCameraData,
  ThumbnailGenerator,
} from './components/editor/thumbnail-generator'
export { PLUGINS_VIEW_ID } from './components/editor/views/use-editor-views'
export { WallMoveSideHandles } from './components/editor/wall-move-side-handles'
export { WallPushArrow } from './components/editor/wall-push-arrow'
export { useWallsBelowSetting } from './components/editor-2d/floorplan-adjacent-walls-layer'
export { FloorplanAlignmentGuideLayer } from './components/editor-2d/floorplan-alignment-guide-layer'
export {
  FloorplanRenderProvider,
  useFloorplanRender,
} from './components/editor-2d/floorplan-render-context'
// The plan's own draft drawing (area fill, outline, closing side, vertex markers), so a
// kind-owned plan tool draws its draft exactly as the slab and zone drafts are drawn.
export {
  FLOORPLAN_DRAFT_OUTLINE_WIDTH,
  FloorplanDraftLayer,
} from './components/editor-2d/renderers/floorplan-draft-layer'
export {
  type DraftMeasurement,
  FloorplanDraftMeasurement,
} from './components/editor-2d/renderers/floorplan-draft-measurement'
export {
  FloorplanNodePreview,
  type FloorplanNodePreviewProps,
} from './components/editor-2d/renderers/floorplan-placement-preview-layer'
export { FloorplanRegistryLayer } from './components/editor-2d/renderers/floorplan-registry-layer'
// SVG path builders for arc / annular-sector / arrow-head shapes —
// inlined into `kind: 'path'` / `kind: 'polygon'` primitives by curved
// stair rendering in `nodes/src/stair/floorplan.ts`.
export { useCeilingsSetting } from './components/systems/ceiling/ceiling-system'
export type {
  SelectionAffordanceHistoryApi,
  SelectionAffordanceInteractionApi,
  SelectionAffordanceProps,
} from './components/systems/selection-affordance-services'
export { StairEditSystem } from './components/systems/stair/stair-edit-system'
export { DrawingFamilyMoveTool } from './components/tools/families/drawing-family-move-tool'
export { DrawingFamilyTool } from './components/tools/families/drawing-family-tool'
export { consumesPickPointer } from './components/tools/families/pick-tool'
export { default as PlacementFamilyTool } from './components/tools/families/placement-family-tool'
export { MoveTool } from './components/tools/item/move-tool'
// Placement-math helpers — shared by kind-owned placement tools in
// `@pascal-app/nodes` (wall curve sagitta snap, door / window placement,
// item drop) so kinds don't reach into editor internals.
export {
  calculateItemRotation,
  getSideFromNormal,
  isValidWallSideFace,
  snapToGrid,
  snapToHalf,
  snapUpToGridStep,
  stripTransient,
} from './components/tools/item/placement-math'
export type { PlacementState } from './components/tools/item/placement-types'
// Item placement / move primitives. Re-exported here so the registry-driven
// item move-tool in `@pascal-app/nodes` can compose them — same hooks the
// legacy `MoveItemContent` + `ItemTool` use. Once item placement is fully
// owned by `nodes`, these can be inlined there and dropped from editor.
export { type DraftNodeHandle, useDraftNode } from './components/tools/item/use-draft-node'
export { MoveRegistryNodeTool } from './components/tools/registry/move-registry-node-tool'
export {
  type RegistryToolContextValue,
  RegistryToolProvider,
  useRegistryToolContext,
} from './components/tools/registry-tool-context'
export { CursorSphere } from './components/tools/shared/cursor-sphere'
export {
  DRAFT_LABEL_Y_OFFSET,
  DraftMeasurementLabel,
} from './components/tools/shared/draft-measurement-label'
export { DragBoundingBox } from './components/tools/shared/drag-bounding-box'
export { pointedRunSurface } from './components/tools/shared/drawn-run-base'
export { getFloorStackPreviewPosition } from './components/tools/shared/floor-stack-preview'
export { useFreshPlacementVisibility } from './components/tools/shared/fresh-placement-visibility'
export {
  type HorizontalConstructionPlane,
  publishHorizontalConstructionPlane,
  resampleTerrainConstructionPlane,
  resolveEventConstructionPlane,
  resolveLevelConstructionPlane,
} from './components/tools/shared/horizontal-construction-plane'
export { PlacementBox } from './components/tools/shared/placement-box'
export { PlacementCoordinateInput } from './components/tools/shared/placement-coordinate-input'
export { PlacementDimensionGuides } from './components/tools/shared/placement-dimension-guides'
export { PlacementTypingEntry } from './components/tools/shared/placement-typing-entry'
// Pointer-decided support surface (deck top vs floor underneath) — the
// draw tools (wall / fence) ride their grid plane and commit cap on it.
export {
  type PointerSupportSurface,
  resolvePointerSupportElevation,
  resolvePointerSupportSurface,
} from './components/tools/shared/pointer-support-cap'
// Phase 5 Stage D — PolygonEditor for slab/ceiling boundary + hole editors.
export {
  PolygonEditor,
  type PolygonEditorPlanPointSnapContext,
  type PolygonEditorProps,
} from './components/tools/shared/polygon-editor'
export {
  getAngleToSegmentReference,
  getSegmentAngleReferenceAtPoint,
  type SegmentAngleReference,
} from './components/tools/shared/segment-angle'
export { ToolPreviewLine } from './components/tools/shared/tool-preview-line'
export { preloadRegistryToolModules, ToolManager } from './components/tools/tool-manager'
export {
  chainEndJoinsExistingWall,
  findWallSnapTarget,
  getSegmentGridStep,
  isSegmentLongEnough,
  snapPointToGrid,
  snapScalarToGrid,
  snapWallDraftPoint,
  snapWallDraftPointDetailed,
  WALL_CONNECT_SNAP_RADIUS,
  type WallDraftSnapKind,
  type WallDraftSnapResult,
  type WallPlanPoint,
  type WallSnapRadii,
} from './components/tools/wall/wall-drafting'
export {
  lockWallPullDirection,
  snapWallPullPoint,
  WALL_PULL_SNAP_LABELS,
  type WallPullDirectionLock,
  type WallPullGuide,
  type WallPullGuideKind,
  type WallPullSnapInput,
  type WallPullSnapKind,
  type WallPullSnapRadii,
  type WallPullSnapResult,
} from './components/tools/wall/wall-pull-snap'
// `ToolbarLeft` / `ToolbarRight` alias `ViewerToolbarLeft` / `ViewerToolbarRight`
// (same components) under the names headless hosts compose their toolbars with.
export {
  CameraActions as ToolbarRight,
  CameraActions as ViewerToolbarRight,
} from './components/ui/action-menu/camera-actions'
export { furnishTools } from './components/ui/action-menu/furnish-tools'
export {
  ViewToggles as ToolbarLeft,
  ViewToggles as ViewerToolbarLeft,
} from './components/ui/action-menu/view-toggles'
// The Build panel's grouped layout, shared by the community and standalone tabs.
export {
  BuildPanelAdvancedSection,
  BuildPanelPlacementSection,
  BuildPanelRoomsSection,
  BuildPanelSection,
  BuildToolGrid,
  BuildToolTile,
} from './components/ui/build-panel/build-panel'
export { useCommandPalette } from './components/ui/command-palette'
export { ActionButton, ActionGroup } from './components/ui/controls/action-button'
// A finish row in a node panel: the paint tool's picker and its write for one paint role.
export { FinishSwatch } from './components/ui/controls/finish-swatch'
export {
  MaterialPaintPanel,
  type MaterialPaintPanelProps,
} from './components/ui/controls/material-paint-panel'
export {
  MaterialPicker,
  type MaterialPickerProps,
  type MaterialSourceFilter,
} from './components/ui/controls/material-picker'
export { PanelSection } from './components/ui/controls/panel-section'
export { SegmentedControl } from './components/ui/controls/segmented-control'
export { SelectControl } from './components/ui/controls/select-control'
export { SliderControl, type SliderControlProps } from './components/ui/controls/slider-control'
export {
  MetricControl,
  type MetricControlProps,
  Slider,
  type SliderProps,
} from './components/ui/controls/slider-control-wrappers'
export { TerrainSculptPanel } from './components/ui/controls/terrain-sculpt-panel'
export { ToggleControl } from './components/ui/controls/toggle-control'
export { ToolOptionsPanel } from './components/ui/controls/tool-options-panel'
export { FloatingLevelSelector } from './components/ui/floating-level-selector'
export { IconRefGlyph, IconRefImage } from './components/ui/icon-ref'
export { CATALOG_ITEMS } from './components/ui/item-catalog/catalog-items'
// Phase 5 Stage E — kinds with bespoke editors (slab holes list,
// ceiling height presets, etc.) use `parametrics.customPanel` to mount
// a kind-owned panel and need PanelWrapper for the chrome.
export { AuthoredParams } from './components/ui/panels/authored-params'
export { GeometryNotice } from './components/ui/panels/geometry-notice'
export {
  resolveHomogeneousSelection,
  resolveUniqueSelectionIds,
} from './components/ui/panels/homogeneous-selection'
export {
  formatIntentDatumChip,
  IntentActiveBindingsSection,
  IntentDatumChip,
  type IntentDatumOption,
  IntentHeightRow,
  type IntentHeightRowProps,
  IntentSectionTopRow,
} from './components/ui/panels/intent-binding-controls'
export {
  commitMultiNodeFields,
  fieldVisibleForAll,
  firstNumericFieldValue,
  firstVec3FieldValue,
  reduceFieldValue,
  reduceHeightBoundMode,
} from './components/ui/panels/multi-field-value'
export { applyMultiHeightMode } from './components/ui/panels/multi-height-mode'
export { InspectedNodesContext, PanelWrapper } from './components/ui/panels/panel-wrapper'
export { ParametricInspector as Inspector } from './components/ui/panels/parametric-inspector'
export { endItemEdit, holeItemKey } from './components/ui/panels/parametric-list-field'
export { ScriptedFinishRow } from './components/ui/panels/room-panel'
// A floor's script (a room's, a slab's): its code to read and a way to take it off.
export { WallPaintRegionList } from './components/ui/panels/wall-region-list'
export { PALETTE_COLORS } from './components/ui/primitives/color-dot'
export {
  ShortcutToken,
  shortcutDisplayValue,
} from './components/ui/primitives/shortcut-token'
export { useSidebarStore } from './components/ui/primitives/sidebar'
export type { ExtraPanel } from './components/ui/sidebar/icon-rail'
export { ItemsPanel } from './components/ui/sidebar/panels/items-panel'
export type { FunctionTreeNode } from './components/ui/sidebar/panels/items-panel/function-tree-panel'
export {
  type InterfaceTheme,
  InterfaceThemeRow,
  type ProjectVisibility,
  SettingsPanel,
  type SettingsPanelProps,
  SettingsSwitchRow,
} from './components/ui/sidebar/panels/settings-panel'
export type { SitePanelProps } from './components/ui/sidebar/panels/site-panel'
export type { SidebarTab } from './components/ui/sidebar/tab-bar'
export {
  resolveAssetSnapTarget,
  resolveNodeSnapTarget,
  type SnapTarget,
  SnapTargetBadge,
  SnapTargetIcon,
} from './components/ui/snap-target-badge'
// A wall's project wall types: new, edit, duplicate (the wall panel's Assembly).
export { WallTypeMenu } from './components/ui/wall-type/wall-type-menu'
export type { SaveStatus } from './hooks/use-auto-save'
// useDragAction is the React-side glue for the registry's DragAction
// primitive. Public so registry-driven kinds (Phase 5+ Stage D ports)
// can express their affordances declaratively in their own folder.
export { type UseDragActionArgs, useDragAction } from './hooks/use-drag-action'
// Phase 5 Stage D — extras for kind-owned placement tools (FenceTool etc.).
export { cancelActiveTool, markToolCancelConsumed, useKeyboard } from './hooks/use-keyboard'
export { usePlacementNotice } from './hooks/use-placement-notice'
export { useReducedMotion } from './hooks/use-reduced-motion'
export { useSceneArriving, useSceneIncomplete } from './hooks/use-scene-arriving'
export { useSelectedRoom } from './hooks/use-selected-room'
export { type Selection, useSelection } from './hooks/use-selection'
export {
  messageSlug,
  nodeDescriptionDescriptor,
  nodeLabel,
  nodeLabelDescriptor,
  toolHintChipLabel,
  toolHintDescriptor,
  toolHintKey,
  toolHintLabel,
} from './i18n/node-messages'
export {
  clearPlacementSurface,
  getPlacementSurface,
  type PlacementSurface,
  publishPlacementSurface,
} from './lib/active-placement-surface'
export {
  type BrushConsumer,
  type BrushGesture,
  type BrushPress,
  createBrushGesture,
  installBrushInput,
} from './lib/brush-gesture'
export { cameraFacingYaw } from './lib/camera-facing'
export { carriedEdit } from './lib/carried-edit'
export {
  activateCatalogItem,
  filterCatalogItems,
  isCatalogItemSelected,
} from './lib/catalog-panel-model'
export { commitOrSay } from './lib/commit-or-say'
export { EDITOR_LAYER } from './lib/constants'
export {
  AXIS_MOVE_DRAG_LABEL,
  type ContextualShortcutHint,
  PATH_POINT_DRAG_LABEL,
  ROTATE_HANDLE_DRAG_LABEL,
} from './lib/contextual-help'
export {
  CONTEXTUAL_HELP_NODE_EXTENSION_KEY,
  type ContextualHelpNodeExtension,
  getContextualHelpNodeExtension,
} from './lib/contextual-help-extension'
// Helper libs used by the kind-owned roof / stair / elevator panels.
export {
  CONTINUATION_PROFILES,
  type ContinuationContext,
  type ContinuationMode,
  continuationContextOf,
  nextContinuation,
} from './lib/continuation'
export { declaredBuildKinds } from './lib/declared-build-kinds'
export { canDirectMoveNode } from './lib/direct-manipulation'
export { downloadProjectFile } from './lib/download-project-file'
export { createDragSession } from './lib/drag-session'
export { draggedPortFinder } from './lib/dragged-port'
export { useDrawingFamilyPreview } from './lib/drawing-family-preview'
export {
  DRAWING_OUTLINE_EXTENSION_KEY,
  type DrawingOutlineExtension,
  drawingOutlineOption,
  drawingOutlineTurns,
  subscribeToDrawingOutline,
  useDrawingOutline,
} from './lib/drawing-outline'
export {
  DRAWING_LEG_EXTENSION_KEY,
  type DrawingLegExtension,
  type LegMove,
} from './lib/drawing-outline-extension'
export { useDrawingPull } from './lib/drawing-pull'
export {
  clearDrawingContinuation,
  DRAWING_STROKE_EXTENSION_KEY,
  type DrawingRecipe,
  type DrawingRecipeReply,
  type DrawingStrokeExtension,
  type LegInput,
  type LegNext,
  type LegRecipe,
  type LegSample,
  recipeStroke,
} from './lib/drawing-recipe'
export {
  drawingPointSnapper,
  drawingSnapTargets,
  linePointSnapper,
  snapDrawnPoint,
} from './lib/drawing-snap'
export { drawingSurface, drawingSurfaceId } from './lib/drawing-surface'
export { drawnPoints, middleOf } from './lib/drawing-translation'
export { acceptEdit, deleteByHand, editByHand } from './lib/edit-consent'
export { createEditorApi } from './lib/editor-api'
export {
  type EditorHostView,
  editorHostViewRegistry,
  openEditorView,
  registerEditorHostView,
  unregisterEditorHostView,
} from './lib/editor-views'
export {
  clearStructuralElevationGuide,
  collectElevationSnapTargets,
  type ElevationGuideSource,
  type ElevationSnapMatch,
  type ElevationSnapTarget,
  publishResolvedElevationGuide,
  publishStructuralElevationGuide,
  resolveElevationSnapMatch,
  resolveStructuralElevationSnap,
} from './lib/elevation-guides'
export { resolveCurrentBuildingId } from './lib/elevator-support'
export { captureEnrichedRegion, type EnrichedCapture } from './lib/enriched-capture/enrich'
export type { ExportTextureUtils } from './lib/export-texture-utils'
export { storeyPointer } from './lib/family-surface-point'
export { getFloatingMenuScale } from './lib/floating-menu-scale'
export { openingRefusal, startOpeningDraft } from './lib/floor-opening-draft'
export {
  alignFloorplanDraftPoint,
  applyFloorplanAlignment,
  FLOORPLAN_DRAFT_ALIGN_ID,
  type FloorplanAlignmentResult,
  getFloorplanWallThickness,
} from './lib/floorplan'
export type {
  FloorplanAnnotationCategory,
  FloorplanAnnotationVisibility,
} from './lib/floorplan/annotation-visibility'
// Annotations (WS3) — deterministic door/window marks, driving dimensions,
// and construction-document schedule data.
export {
  type DimensionDrivePlan,
  type DimensionDriveResolution,
  type DimensionDriveTarget,
  type DimensionPlanPoint,
  parseDimensionInput,
  planDimensionDrive,
  resolveDimensionDrive,
} from './lib/floorplan/dimension-drive'
export {
  exportFloorplanPdf,
  type FloorplanExportScope,
} from './lib/floorplan/floorplan-export'
export {
  FLOORPLAN_NODE_EXTENSION_KEY,
  type FloorplanNodeExtension,
  type FloorplanToolContext,
  type FloorplanToolMode,
  getFloorplanNodeExtension,
} from './lib/floorplan/floorplan-extension'
export {
  DEFAULT_FLOORPLAN_MODE,
  FLOORPLAN_MODES,
  type FloorplanMode,
  isFloorplanToolAvailableInMode,
} from './lib/floorplan/floorplan-mode'
export { clientToPlan } from './lib/floorplan/plan-coords'
export { startPlanHandleDrag } from './lib/floorplan/plan-handle-drag'
export {
  doorSchedule,
  floorplanSchedules,
  formatScheduleLength,
  type OpeningScheduleRow,
  type RoomScheduleRow,
  roomSchedule,
  type ScheduleResult,
  type ScheduleUnit,
  windowSchedule,
} from './lib/floorplan/schedules'
// Sheets — headless floor-plan geometry collection + the multi-sheet vector
// PDF writer.
export {
  collectFloorplanSchedules,
  collectSheetGeometry,
  exportSheetsToPdf,
  POINTS_PER_INCH,
  resolveSheetRotationDeg,
  type SheetGeometryEntry,
  type SheetGeometryOptions,
  type SheetPdfPage,
  type SheetPdfWindow,
} from './lib/floorplan/sheet-export'
// ── Site plan (WS1) ──────────────────────────────────────────────────
export {
  buildSitePlanDrawing,
  castYardDimensions,
  computeSiteCoverage,
  describeSiteEdges,
  detectFrontEdgeFromRoads,
  FloorplanDrawingTypeSwitch,
  FloorplanSitePlanLayer,
  type FrontEdgeMatch,
  flatworkKindOf,
  formatCoveragePercent,
  formatFeetInches,
  formatSqFt,
  formatStreetName,
  type ImperviousRow,
  type OutdoorPart,
  type RoadCenterline,
  registerSitePlanContributor,
  type SiteCoverage,
  type SitePlanContributor,
  type SitePlanDrawing,
  type SitePlanEdge,
  type SitePlanServicePoint,
  type SitePlanServiceRole,
  type SitePlanServices,
  serviceEntranceOf,
  streetCore,
  streetEdgeNames,
} from './lib/floorplan/site-plan'
export {
  commitFreshPlacementSubtree,
  createFreshPlacementSubtree,
} from './lib/fresh-planar-placement'
export {
  type BlenderScriptBuilder,
  compileAndStoreGeometryScript,
  configureBlenderScriptBuilder,
  rebuildAuthoredObject,
  storedScript,
} from './lib/geometry-script/author'
export { compileGeometryScriptInWorker } from './lib/geometry-script/client'
export {
  compileAndStoreFinishScript,
  editorFinishScriptHost,
  finishScriptCode,
} from './lib/geometry-script/finish-scripts'
export { rebasePatch } from './lib/gesture-changes'
export {
  beginGesture,
  type GestureCancelReason,
  type GestureHandle,
} from './lib/gesture-lifecycle'
export { withGizmoHandles } from './lib/gizmo-handles'
export { exportSceneToGlb, type GlbExportOptions } from './lib/glb-export'
export {
  type EditorGridEvent,
  type GridEventScreenProjection,
  getGridEventScreenProjection,
} from './lib/grid-event-presentation'
export { type HeldPress, holdPress } from './lib/held-press'
export {
  getHistoryCommandState,
  type HistoryCommandDelegate,
  type HistoryCommandResult,
  type HistoryCommandState,
  installHistoryCommandDelegate,
  runRedo,
  runUndo,
  subscribeHistoryCommandState,
} from './lib/history'
export {
  type EditorHostTreeChildren,
  type EditorHostTreeChildrenProps,
  editorHostTreeChildrenRegistry,
  registerEditorHostTreeChildren,
} from './lib/host-tree-children'
export { areHouseLightsOn, setHouseLights, toggleHouseLights } from './lib/house-lights'
export { putAway } from './lib/in-hand'
export { useInspectorExpanded } from './lib/inspector-expanded'
export {
  buildIntentPlanCommitPatch,
  formatPlanBindingSnapLabel,
  planBindingSnapToMarker,
  publishIntentPlanSnap,
  resolveIntentPlanMoveSnap,
} from './lib/intent-plan-move'
export {
  buildIntentTopHandleDescriptor,
  commitIntentTopDrag,
  formatVerticalDatumLabel,
  getIntentNodeBaseElevation,
  type IntentTopDragStep,
  resolveIntentTopDragStep,
  withIntentTopPreviewPatch,
} from './lib/intent-top-handle'
export {
  DRAFTING_SURFACE_EXTENSION_KEY,
  type DraftingSurfaceExtension,
} from './lib/interaction/registered-drafting'
export {
  boundaryReshapeScope,
  curveReshapeScope,
  endpointReshapeScope,
  holeEditScope,
  meshEditScope,
  movingNodeOf,
  scopeNodeId,
} from './lib/interaction/scope'
export { watchIdle } from './lib/interaction-idle'
export { type LineNode, lineFollowing, linesMeeting, sameCorner } from './lib/joined-ends'
export { isEditableKeyboardTarget } from './lib/keyboard-pan'
export {
  formatLayerDepth,
  formatLayerThickness,
  parseLayerThickness,
} from './lib/layer-thickness'
export { selectPlacedNode } from './lib/level-selection'
// Lot drop-in — address → parcel → streets → front edge → setbacks, on the
// site node, through the parcel provider the host sets.
export {
  DEFAULT_SETBACKS_FT,
  DEFAULT_SETBACKS_M,
  DEFAULT_SETBACKS_SOURCE,
  type DropInInput,
  type DropInOptions,
  describeFrontEdge,
  describeLotSummary,
  dropInLot,
  findSiteNode,
  getParcelProvider,
  type LotDropInResult,
  type LotRoad,
  type LotSummary,
  type ParcelEndpoint,
  type ParcelProvider,
  type ParcelResolveData,
  STREET_CLASSES,
  setParcelProvider,
  sitePatchFromParcel,
  useParcelProvider,
} from './lib/lot'
export { useMaterialCatalogModel } from './lib/material-catalog-model'
export {
  type ActivePaintMaterial,
  buildResetSurfaceMaterialUpdates,
  buildRoofSegmentSurfaceMaterialPatch,
  buildRoofSurfaceMaterialPatch,
  getActivePaintMaterialLabel,
  hasActivePaintMaterial,
} from './lib/material-paint'
export { useMaterialPaintPanelModel } from './lib/material-paint-panel-model'
export {
  CREATABLE_MEASUREMENT_KINDS,
  type CreatableMeasurementKind,
  DEFAULT_CREATABLE_MEASUREMENT_KIND,
  isCreatableMeasurementKind,
  normalizeCreatableMeasurementKind,
} from './lib/measurement-kind'
export {
  type LingoUnitSpec,
  lingoUnitSpec,
  type MeasurementHintOptions,
  measurementHint,
  type ParseMeasurementOptions,
  parseMeasurement,
} from './lib/measurement-parser'
export { holdMeasurementPoint, measurementVertexSnapAnchors } from './lib/measurement-point-drag'
export type {
  ModelExport,
  ModelExportArtifact,
  ModelExportFormat,
  ModelExportOptions,
} from './lib/model-export'
export {
  isFreeRotatable,
  type RotationKeyCommand,
  resolveRotationKey,
  turnActions,
  turnPatch,
} from './lib/node-rotation'
export { openedFloorWords, sayWhenFloorOpens } from './lib/opened-floor-notice'
export { eyedropperMaterial } from './lib/paint-eyedropper'
export { usePaintRegionMode } from './lib/paint-region-mode'
export {
  cyclePaintScope,
  type PaintHoverInfo,
  type PaintScope,
  paintScopeLabel,
} from './lib/paint-scope'
export {
  getNodePanelModel,
  type MultiPanelControl,
  type NodePanelModel,
  PANEL_MODEL_EXTENSION,
  type PanelAction,
  type PanelRow,
} from './lib/panel-rows'
export { type PanelToolOption, usePanelToolHints } from './lib/panel-tool-options'
export { commitParametricNodeFields, parametricNodeUpdates } from './lib/parametric-node-update'
export {
  detachHint,
  type PathPointHandlesOptions,
  pathPointHandles,
} from './lib/path-point-handles'
export {
  DRAWING_PICK_EXTENSION_KEY,
  type DrawingPickExtension,
  type PickFrame,
  type PickRecipe,
} from './lib/pick-sequence'
export { consumePlacementDragRelease, onPlacementDragEnd } from './lib/placement-drag-release'
export { createPlacementFamilyGesture } from './lib/placement-family'
export { type PlacementInput, placeNode } from './lib/placement-land'
export {
  addFreshPlacementMetadata,
  getPlacementMetadataRecord,
  isFreshPlacementMetadata,
  isUnplaced,
  stripPlacementMetadataFlags,
} from './lib/placement-metadata'
export { createPlanPicker } from './lib/plan-pick'
export {
  type PlanarCursorPlacementMode,
  type PlanarPoint,
  resolvePlanarCursorPosition,
} from './lib/planar-cursor-placement'
export type {
  ChatStartProps,
  ChatToolCardProps,
  ChatToolOutput,
  PluginChatExtension,
} from './lib/plugin-chat'
export {
  type EditorHostPanel,
  type EditorHostPanelWorkspace,
  editorHostPanelRegistry,
  type PluginAccess,
  type PluginDirectoryContext,
  type PluginInstallLock,
  pluginInstallLocks,
  registerEditorHostPanel,
  setPluginDirectoryContext,
  setPluginInstallLocks,
} from './lib/plugin-panels'
export {
  closePointAskBubble,
  lookAtPointAsk,
  retryPointAsk,
  sendPointAskBubble,
  setPointAskBehindQueue,
  setPointAskBusy,
  setPointAskPlayful,
} from './lib/point-ask/host-api'
export { captureCommentTarget } from './lib/point-ask/session'
export type { WorldFootprint as PointFootprint } from './lib/point-ask/types'
export { polygonPointHandles } from './lib/polygon-point-handles'
export type { PressEvent } from './lib/press'
export { buildPrintableRoofSegmentSolids } from './lib/print-roof-solids'
export { configureManifoldRuntime } from './lib/print-shell-compiler-manifold-worker'
export type { ManifoldRuntimeOptions } from './lib/print-shell-compiler-protocol'
export {
  createQuickMeasurementPointerScheduler,
  quickMeasurementContext,
  resolveQuickMeasurementReport,
} from './lib/quick-measurement'
export { jointsCannotFollow, showRefusal } from './lib/refusal'
export { clearRoofDuplicateMetadata, duplicateRoofSubtree } from './lib/roof-duplication'
// Roof wall-face hit resolution + overlap guard — shared by the
// kind-owned door / window tools in `@pascal-app/nodes` and the item
// placement coordinator's roof-wall strategy.
export { hasRoofFaceChildOverlap, type RoofWallHit, resolveRoofWallHit } from './lib/roof-wall-hit'
export { selectedWallDimensions, separatorPushHandles } from './lib/room-handle-drag'
export { popRoomSelection, selectRoom, selectRoomCeiling } from './lib/room-selection-commands'
export {
  captureElementActionOrigin,
  completeElementAction,
  type ElementActionOrigin,
  selectZoneOrRoom,
} from './lib/room-zone-routing'
export { type RunGestureOptions, type RunningGesture, runGesture } from './lib/run-gesture'
export type { SceneGraph } from './lib/scene'
export {
  applySceneGraphToEditor,
  applySceneGraphToEditorChunked,
  getSavedSceneDocument,
} from './lib/scene'
export {
  forEachSceneMaterialRef,
  referencedSceneMaterialIds,
  remapSceneMaterialRefs,
  sceneMaterialUsageCounts,
} from './lib/scene-material-refs'
export {
  beginSeparatorEndDrag,
  runSeparatorEndDrag,
  type SeparatorEndDrag,
} from './lib/separator-edit'
export { movementSfxStepKey } from './lib/sfx/movement-tick'
export { emitDeleteSFX, initSFXBus, sfxEmitter, triggerSFX } from './lib/sfx-bus'
export { playSFX, type SFXName, type SFXPlaybackOptions } from './lib/sfx-player'
export {
  closeSidebarPanel,
  showSidebarPanel,
  useOwnSidebarPanelHeader,
} from './lib/sidebar-panel'
export {
  clearSlabSnapFeedback,
  resolveSlabEdgeBandSnap,
  resolveSlabPlanPointSnap,
  type SlabEdgeBandSnapInput,
  type SlabEdgeBandSnapResult,
  type SlabPlanSnapInput,
  type SlabPlanSnapResult,
} from './lib/slab-plan-snap'
export {
  cycleSnappingModeIn,
  getSnappingModeLabel,
  resolveSnapFlags,
  type SnapContext,
  type SnapFlags,
  type SnappingMode,
} from './lib/snapping-mode'
export { getSpatialPointerId, spatialPointerInput } from './lib/spatial-pointer-input'
export { duplicateStairSubtree } from './lib/stair-duplication'
export {
  getBuildingLevelsForLevel,
  getStairLevelOptions,
  resolveStairDestinationLevel,
  resolveStairFromLevelId,
  resolveStairPlacementLevelId,
  resolveStairToLevelId,
} from './lib/stair-levels'
export { surfaceAttachmentId, surfaceFramePose, updateSurfaceNode } from './lib/surface-attachment'
export {
  associateSurfaceHit,
  castVisibleMeasurementSurface,
  collectMeasurementSurfaceRoots,
  createMeasurementSurfaceQuerySession,
  isMeasurementSurfaceMaterialVisible,
  type LocalSurfaceHit,
  localNormalToPreviewFrame,
  localToPreviewFrame,
  type MeasurementAxisSurfaceIntersection,
  type MeasurementSurfacePreference,
  type MeasurementSurfaceQuerySession,
  measurementIntersectionWorldNormal,
  projectMeasurementPointToAxes,
  projectMeasurementPointToPlanarAxes,
  resolveSmartMeasurementSurfaceHit,
  SURFACE_VERIFY_TOLERANCE,
  selectAxisCandidateForSurfaceVerification,
  selectClosestMeasurementVertexIndex,
  selectClosestVerifiedAxisProjection,
  selectMeasurementSurfaceHit,
  setRayFromPointer,
  worldPointScreenDistance,
} from './lib/surface-pick'
export {
  clearSurfacePlanSnapFeedback,
  resolveSurfacePlanPointSnap,
  type SurfacePlanSnapInput,
  type SurfacePlanSnapResult,
  showPlanWallSnap,
} from './lib/surface-plan-snap'
// The Build panel's Outdoor → Terrace tool (an outdoor room: no walls, no ceiling).
export {
  cancelTerraceDraft,
  startTerraceDraft,
  useTerraceDraft,
} from './lib/terrace-draft'
export { useTerrainPanelRows } from './lib/terrain-panel-model'
export {
  brushRadiusRange,
  clipTerrainPatchToSite,
  commitStroke,
  fieldExtentForSite,
  flattenSite,
  resetSiteTerrain,
  resolveFlattenTarget,
  sculptFieldForSite,
  terrainPointInsideSite,
} from './lib/terrain-sculpt'
export {
  BOUNDARY_OUTLINE_COLOR,
  type PlanDraftColors,
  planDraftColors,
  TOOL_DRAFT_FILL_OPACITY,
  TOOL_INVALID_COLOR,
  TOOL_PREVIEW_COLOR,
} from './lib/tool-preview-colors'
export { withToolShortcut } from './lib/tool-shortcuts'
export { enterUnitFocus } from './lib/units'
export { exportSceneToUsdz, type UsdzExportOptions } from './lib/usdz-export'
export { useLinearDisplay } from './lib/use-linear-display'
// `cn` (twMerge + clsx) — used by kind-owned panels in `@pascal-app/
// nodes` so they don't need their own copy / their own tailwind-merge
// dependency.
export { cn } from './lib/utils'
export {
  getWallDrawVariant,
  getWallLineKind,
  INVISIBLE_WALL_DRAFT_THICKNESS,
  selectWallDrawVariant,
  selectWallKind,
  useWallDrawVariant,
  useWallKind,
  WALL_KINDS,
  type WallDrawVariant,
  type WallKind,
  type WallLineKind,
} from './lib/wall-draw-variant'
export { lostRoomsNotice, refusalOf, wallReason, wordedWallEdit } from './lib/wall-edit'
export {
  nearestWallParallelTarget,
  nudgeWallPosition,
  publishWallParallelGuide,
  type WallParallelTarget,
  wallParallelTargets,
} from './lib/wall-parallel-snap'
export {
  createWallPointerTracker,
  wallPointerInParent,
  wallSideAtPointer,
} from './lib/wall-placement-pointer'
export { startWallPull, wallPullTypePatch } from './lib/wall-pull'
export {
  isWallRunFree,
  publishWallRunFeedback,
  snapWallRunDraftPoint,
  wallRunDirection,
} from './lib/wall-run-snap'
export {
  deleteProjectWallType,
  saveProjectWallType,
  useProjectWallTypes,
  type WallTypePlacement,
  wallTypePlacementOf,
} from './lib/wall-type'
export { writeWindowChanges } from './lib/window-changes'
export {
  getActiveBuildingPose,
  projectAlignmentGuidesWorldToActiveBuildingLocal,
  resolveAlignmentForActiveBuilding,
  resolveAlignmentForFloorplanView,
  snapBuildingLocalToWorldGrid,
  snapWorldXZForActiveBuilding,
} from './lib/world-grid-snap'
export {
  type DraftGuideLine,
  type DraftGuides,
  default as useAlignmentGuides,
  type PlanBindingSnapMarker,
} from './store/use-alignment-guides'
export { type CameraHintAction, useCameraHintFocus } from './store/use-camera-hint-focus'
export { type CommandAction, useCommandRegistry } from './store/use-command-registry'
export {
  CONSTRUCTION_REVEAL_LEVELS,
  default as useConstructionReveal,
  FRAMING_KIND,
  getConstructionRevealLevel,
  isFramingAvailable,
  resolveConstructionLevel,
  useConstructionRevealLevel,
  useFramingAvailable,
} from './store/use-construction-reveal'
export {
  DRAWING_TYPE_OPTIONS,
  default as useDrawingView,
  EDITOR_DRAWING_TYPE_OPTIONS,
  type EditorDrawingType,
} from './store/use-drawing-view'
export type {
  CaptureMode,
  FloorplanSelectionTool,
  Mode,
  SnapshotCropMode,
  SnapshotStandardAspect,
  StructureTool,
  Tool,
  ToolDefaults,
  ToolMode,
  ViewMode,
  WorkspaceMode,
} from './store/use-editor'
export {
  armMaterialPaint,
  armToolMode,
  default as useEditor,
  getActiveContinuationContext,
  getActiveSnapContext,
  getActiveSnappingMode,
  getContinuation,
  isAlignmentGuideActive,
  isAngleSnapActive,
  isGridSnapActive,
  isMagneticSnapActive,
  isSnappingOff,
  selectDefaultBuildingAndLevel,
} from './store/use-editor'
export {
  default as useElevationGuides,
  type ElevationGuide3D,
} from './store/use-elevation-guides'
export { default as useFacingPose, type FacingPose } from './store/use-facing-pose'
export { default as useFenceCurveDraft } from './store/use-fence-curve-draft'
export { default as useFloorplanAnnotationVisibility } from './store/use-floorplan-annotation-visibility'
export { useFloorplanDraftPreview } from './store/use-floorplan-draft-preview'
export { default as useFloorplanMode } from './store/use-floorplan-mode'
export { useHandleGroup } from './store/use-handle-group'
export { useHandleReadout } from './store/use-handle-readout'
export {
  default as useInteractionScope,
  getEditingHole,
  getIsCurveReshape,
  getMovingNode,
  useActiveHandleDrag,
  useEditingHole,
  useEndpointReshape,
  useIsCurveReshape,
  useMovingNode,
  useReshapingNode,
} from './store/use-interaction-scope'
export {
  commitMeasurementDraft,
  finishMeasurementDraft,
  handleMeasurementDraftEscape,
  type MeasurementAxis,
  type MeasurementAxisGuide,
  type MeasurementDraftOwner,
  type MeasurementDraftPayload,
  type MeasurementDraftStage,
  type MeasurementKind,
  type MeasurementPoint,
  type MeasurementSurfacePoint,
  measurementPolygonMidpoints,
  useMeasurementDraft,
} from './store/use-measurement-draft'
export {
  default as useOpeningGuides,
  type OpeningGuide3D,
  type OpeningGuideVec3,
} from './store/use-opening-guides'
export {
  type PaletteView,
  type PaletteViewProps,
  usePaletteViewRegistry,
} from './store/use-palette-view-registry'
export {
  default as usePlacementPreview,
  type PlacementPreviewDimension,
} from './store/use-placement-preview'
export {
  isPlacementTypingKey,
  isPlacementTypingStartKey,
  PLACEMENT_TYPING_DISTANCE_OFFSET,
  PLACEMENT_TYPING_LENGTH_ANGLE,
  type PlacementTypingField,
  type PlacementTypingKeyOptions,
  type PlacementTypingKeyOutcome,
  type PlacementTypingProjection,
  type PlacementTypingReadings,
  type PlacementTypingSession,
  type PlacementTypingState,
  type PlacementTypingValues,
  placementTypingLengthOptions,
  placementTypingReading,
  routePlacementTypingKey,
  typedPlacementValues,
  usePlacementTyping,
} from './store/use-placement-typing'
export { usePointAsk } from './store/use-point-ask'
export {
  activateQuickMeasurementHudSource,
  clearQuickMeasurementHudSource,
  publishQuickMeasurementHudSource,
  type QuickMeasurementHudEntry,
  type QuickMeasurementHudSource,
  selectQuickMeasurementHudEntry,
  useQuickMeasurementHud,
} from './store/use-quick-measurement-hud'
export { useUploadStore } from './store/use-upload'
export {
  default as useWallSnapIndicator,
  type WallSnapKind,
  type WallSnapPoint,
} from './store/use-wall-snap-indicator'
export {
  activeViewLayout,
  isViewVisible,
  sceneLayout,
  VIEW_2D,
  VIEW_3D,
  type ViewLayout,
  type ViewPaneIndex,
  type VisibleScene,
  visibleScene,
} from './store/view-layout'
