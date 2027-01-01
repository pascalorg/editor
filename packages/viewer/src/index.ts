// `NodeRenderer` is the recursive dispatch component used by parent
// renderers (wall renders doors/windows, slab renders hosted items).
// Public so registry-driven kinds can compose children without reaching
// into viewer's internal paths.

export type { SurfaceRole } from '@pascal-app/core'
export { ErrorBoundary } from './components/error-boundary'
export { NodeChildren } from './components/renderers/node-children'
// Stage A wrap-exports for the rest of the kinds — `@pascal-app/nodes`
// registers each via `def.renderer` (and `def.system` when present)
// Generic dispatch component used by recursive renderers (e.g. level →
// children, building → children). The per-kind renderers live in
// `@pascal-app/nodes/<kind>/renderer.tsx` and are loaded by the registry
// — no per-kind re-exports needed.
export { NodeRenderer } from './components/renderers/node-renderer'
// The generic renderer of a kind that ships `def.geometry`, for a kind's renderer that draws
// something beside its built group.
export { ParametricNodeRenderer } from './components/renderers/parametric-node-renderer'
export {
  default as Viewer,
  pendingSceneBuildCount,
  type ViewerHandle,
  type ViewerImmersiveSession,
  whenSceneDrawn,
} from './components/viewer'
export {
  type BVHEcctrlApi,
  default as BVHEcctrl,
  type MovementInput,
} from './components/viewer/bvh-ecctrl'
export {
  DroneController,
  type DroneControllerProps,
} from './components/viewer/drone-controller'
export {
  buildGlbColliderWorld,
  type GlbColliderWorld,
} from './components/viewer/first-person/baked-collider-world'
export { stampWalkExtras } from './components/viewer/first-person/baked-walk-extras'
export {
  buildFirstPersonColliderWorldFromRegistry,
  type FirstPersonColliderWorld,
} from './components/viewer/first-person/build-collider-world'
export { isDriveable, useHasDriveableCar } from './components/viewer/first-person/driveable-car'
export { prepareArrivalDrive } from './components/viewer/first-person/driven-car'
export {
  DrivingController,
  type DrivingControllerProps,
} from './components/viewer/first-person/driving-controller'
export {
  type DrivingHudSnapshot,
  useDrivingHudStore,
} from './components/viewer/first-person/driving-physics'
export { createFirstPersonBodyRig } from './components/viewer/first-person/first-person-body'
export {
  type BakedGroundOpening,
  captureGroundOpenings,
} from './components/viewer/first-person/ground-openings'
export { mechanismHudInteract } from './components/viewer/first-person/mechanism-targets'
export { createWindshieldRainRig } from './components/viewer/first-person/windshield-rain'
export {
  buildGlbInteractiveItems,
  GlbInteractive,
  type GlbInteractiveItem,
} from './components/viewer/glb-interactive'
export {
  buildGlbReferenceNodes,
  buildGlbReplaceNodes,
} from './components/viewer/glb-reference-nodes'
export {
  type GlbPickEvent,
  GlbScene,
  type GlbWalkthrough,
  resolveGlbPick,
} from './components/viewer/glb-scene'
export {
  CROUCH_CAPSULE,
  CROUCH_EYE_OFFSET,
  CROUCH_FLOAT_HEIGHT,
  CROUCH_RUN_SPEED,
  CROUCH_WALK_SPEED,
  EYE_LERP_SPEED,
  GlbWalkthroughController,
  type GlbWalkthroughControllerProps,
  STAND_CAPSULE,
  STAND_CLEARANCE,
  STAND_FLOAT_HEIGHT,
  WALKTHROUGH_FOV,
} from './components/viewer/glb-walkthrough-controller'
export {
  LiveWalkthroughController,
  type LiveWalkthroughControllerProps,
} from './components/viewer/live-walkthrough-controller'
export type { HoverStyle, HoverStyles } from './components/viewer/post-processing'
export {
  DEFAULT_HOVER_STYLES,
  getViewerSceneSnapshot,
  onViewerSceneSnapshotChange,
  sceneSnapshotNodes,
  type ViewerSceneSnapshotNodes,
} from './components/viewer/post-processing'
export {
  SceneAtmosphere,
  type SceneAtmosphereSource,
  useSceneAtmosphere,
} from './components/viewer/scene-atmosphere'
export { isAcceleratedRaycast } from './components/viewer/scene-bvh'
export { SceneEnvironment } from './components/viewer/scene-environment'
export {
  claimSceneGround,
  SceneGroundReplacement,
  useSceneGroundReplacement,
} from './components/viewer/scene-ground-replacement'
export { isSectionObject, SectionGroup } from './components/viewer/section-group'
export {
  type CalloutAction,
  type CalloutText,
  SelectionCallout,
  type SelectionCalloutProps,
} from './components/viewer/selection-callout'
export { SiteSurfaceScope } from './components/viewer/site-surface-scope'
export { applyWalkthroughCameraClipping } from './components/viewer/viewer-camera'
export { useViewerEngine, ViewerIsland } from './components/viewer/viewer-island'
export {
  isViewerPresentationTextureBorrowed,
  markViewerPresentationTextureBorrowed,
  registerViewerPresentation,
  type ViewerPresentationConfiguration,
  type ViewerPresentationContribution,
  type ViewerPresentationExportContext,
  type ViewerPresentationStaticExport,
  ViewerPresentations,
  viewerPresentationRegistry,
} from './components/viewer/viewer-presentations'
export { type WalkerStatus, walkerStatus } from './components/viewer/walker-status'
export {
  useVisibleZones,
  useZoneOverlay,
  ZoneOverlayProvider,
} from './components/viewer/zone-overlays'
export {
  type CompilerStandIn,
  traverseCompiled,
  visitGeometry,
} from './engine/compiler/stand-in'
export { STATIC_RENDER_LIVE_USER_DATA } from './engine/static-render-types'
export { useAssetUrl } from './hooks/use-asset-url'
export { useGLTFKTX2 } from './hooks/use-gltf-ktx2'
export { useLibraryMaterialsVersion } from './hooks/use-library-materials-version'
export { useNodeEvents } from './hooks/use-node-events'
export { resolveAssetUrl, resolveCdnUrl } from './lib/asset-url'
export { backdropColors, backdropGradient, deepSkyColor, horizonHazeColor } from './lib/backdrop'
export { warmRenderPipelines } from './lib/background-pipelines'
export { applyWorldScaleBoxUVs } from './lib/box-uv'
export { createBatchSettleWindow, notifyUserEditCommitted } from './lib/committed-edit'
export {
  compiledRoots,
  compiledStoreyGroups,
  pendingCompiledFrameCount,
  registerCompiledFrameSync,
  settleCompiledFrames,
  syncCompiledFrames,
} from './lib/compiled-frame-sync'
export { isCompiledNode } from './lib/compiler-ownership'
// CSG primitives — used by chimney's roof-trim and other kinds whose
// geometry subtracts pieces against their host. Lives in viewer
// because three-bvh-csg / three-mesh-bvh are viewer-only deps.
export {
  ADDITION,
  Brush,
  computeGeometryBoundsTree,
  csgEvaluator,
  csgGeometry,
  csgMaterials,
  Evaluator,
  ensureRenderableGeometryAttributes,
  INTERSECTION,
  prepareBrushForCSG,
  SUBTRACTION,
} from './lib/csg-utils'
export { horizonAerialFade } from './lib/daylight/atmospheric-horizon'
export {
  createDaylightGroundMaterial,
  DAYLIGHT_GROUND,
  DAYLIGHT_PARCEL,
  daylightGroundColor,
} from './lib/daylight/ground'
export {
  type DaylightSite,
  type LatLng,
  type LocationSource,
  requestDeviceLocation,
  resolveLocation,
} from './lib/daylight/location'
export { type DaylightAtmosphereSource, isDaylightAtmosphere } from './lib/daylight/look'
export { notifyRoomMaterialsChanged } from './lib/daylight/material-events'
export {
  OPENING_GLASS_MIRROR_END_M,
  OPENING_GLASS_MIRROR_START_M,
} from './lib/daylight/material-hooks'
export {
  type ActiveDaylightAtmosphere,
  getActiveDaylightAtmosphere,
  subscribeActiveDaylightAtmosphere,
} from './lib/daylight/runtime'
export { paneTintNode, WEATHER_COVER, type Weather } from './lib/daylight/sky'
export {
  presetInstant,
  type SkyPhase,
  skyPhase,
  solarClockInstant,
  solarClockMinutes,
  solarPosition,
  sunEvents,
  type TimeOfDay,
  type TimeTarget,
} from './lib/daylight/solar'
export {
  type TimeTransitionOptions,
  timeTargetMinutes,
  transitionTimeOfDay,
} from './lib/daylight/time-transition'
export {
  type AttachedPlanarMirror,
  createPlanarMirrorMaterial,
} from './lib/daylight/ultra-planar-mirror'
export { publishedKind } from './lib/daylight/ultra-sdf-foliage'
export { surfaceFromBelow, underwaterFactorNode } from './lib/daylight/underwater-volume'
export { CAUSTIC_MEAN, causticLight, waterOverBed } from './lib/daylight/water-caustics'
export {
  type AttachedWaterReflector,
  createWaterReflectorMaterial,
} from './lib/daylight/water-reflector'
export { windowGainNode } from './lib/daylight/window-radiance'
export {
  DEBUG_AOVS,
  type DebugAov,
  parseDebugAov,
} from './lib/debug-aov'
export type { DisplayState } from './lib/display-state'
export { disposeObject3DResources } from './lib/dispose-object3d'
export {
  createDroneInput,
  DRONE_SLOW_MULTIPLIER,
  type DroneInput,
  type DroneLook,
  seedDroneLook,
  stepDroneFlight,
  turnFirstPersonLook,
} from './lib/drone-flight'
export type { EdgeMode } from './lib/edge-style'
export { getUnhighlightedMaterial, markHighlight, tintEmissive } from './lib/editor-highlight'
export { liveFrameNodes, withLiveTransform } from './lib/element-group-transform'
export {
  BLOCK_MASONRY,
  concreteMaterial,
  type Masonry,
  masonryMaterial,
  STRUCTURE_COLORS,
} from './lib/foundation-materials'
export {
  afterNextViewerFrame,
  flushAfterViewerFrame,
  holdViewerFrames,
  requestViewerFrame,
} from './lib/frame-demand'
export { enterWalkthroughFullscreen } from './lib/fullscreen'
export { setGroupsSortedByMaterial } from './lib/geometry-groups'
export { geometryShapeHash, sameGeometryShape } from './lib/geometry-shape-hash'
export { GltfNestedUrlRefused, refuseDisallowedGltfUrls } from './lib/gltf-nested-urls'
export { preserveGltfUnlit } from './lib/gltf-unlit'
export {
  diffGpuWorkCounters,
  type GpuWorkCounters,
  installGpuWorkCounters,
  readGpuWorkCounters,
  recordPerfBatchMerge,
  recordPerfBatchRebuild,
  recordPerfBatchRelease,
  resetGpuWorkCounters,
  zeroGpuWorkCounters,
} from './lib/gpu-pass-timing'
export { PERF_OVERLAY_ENABLED } from './lib/gpu-perf'
export {
  groundWindowBoxNow,
  groundWindowContains,
  groundWindowEnabledNode,
  groundWindowMaskNode,
  inGroundWindowNode,
  setGroundWindow,
  temporarilyGroundWindowForCapture,
} from './lib/ground-window'
export {
  computeHeroFraming,
  DEFAULT_FRAMING_EXCLUDED_TYPES,
  type HeroFraming,
  heroCameraPose,
  temporarilyHideNodeTypes,
  unionRegisteredNodeBounds,
} from './lib/hero-pose'
export * from './lib/id-buffer'
export {
  buildIdResolver,
  ID_BUFFER_MAX_EDGE,
  type IdPassRequest,
  type IdPassResult,
  type IdPassStats,
  isGlassMaterial,
  renderIdBuffer,
} from './lib/id-pass'
export { expandByMesh } from './lib/instance-bounds'
export {
  attachLegacyIntentFollowerPreview,
  getLegacyIntentFollowerPreviewIds,
  hasActiveLegacyIntentFollowerPreview,
  isLegacyIntentFollowerPreviewActive,
  subscribeLegacyIntentFollowerPreview,
} from './lib/intent-follower-preview'
export {
  applyIsolation,
  canFilterIsolationBatches,
  clearIsolation,
  collectIsolationSubtree,
  isIsolationActive,
  refreshIsolation,
} from './lib/isolation'
export { setKeyLightDirectionOverride } from './lib/key-light-override'
export {
  configureKtx2Support,
  ensureKtx2Support,
  ktx2TextureLoadState,
  resetKtx2SupportForTests,
  withKtx2Levels,
} from './lib/ktx2-loader'
export { LayerPassIndex } from './lib/layer-pass'
export {
  BATCHED_LAYER,
  GRID_LAYER,
  OVERLAY_LAYER,
  POOLED_LIGHT_LAYER,
  SCENE_LAYER,
  SHADOW_ONLY_LAYER,
  setSurfaceRaycastLayers,
  ZONE_LAYER,
} from './lib/layers'
export { linkedVisualSources } from './lib/linked-visual'
export { holdLiveFrame } from './lib/live-frame-hold'
export { materialShows } from './lib/material-shows'
export {
  applyMaterialPresetToMaterials,
  BLUEPRINT_PALETTE,
  baseMaterial,
  CLAY_PALETTE,
  type ColorPreset,
  clearMaterialCache,
  createDefaultMaterial,
  createMaterial,
  createMaterialFromPreset,
  createMaterialFromPresetRef,
  createSolarPanelTexture,
  createSurfaceRoleMaterial,
  DEFAULT_CEILING_MATERIAL,
  DEFAULT_DOOR_MATERIAL,
  DEFAULT_ROOF_MATERIAL,
  DEFAULT_SHELF_MATERIAL,
  DEFAULT_SLAB_MATERIAL,
  DEFAULT_STAIR_MATERIAL,
  DEFAULT_WALL_MATERIAL,
  DEFAULT_WINDOW_MATERIAL,
  disposeMaterial,
  drainTexturePrewarmQueue,
  enqueueTexturePrewarm,
  getMaterialTextureVersion,
  getSolarPanelDefaultMaterial,
  glassMaterial,
  hasPendingTexturePrewarm,
  isSharedCachedTexture,
  MONO_PALETTE,
  materialCastsShadow,
  materialMapsSettled,
  materialTextureLoadState,
  maybeApplyGlassFresnel,
  PRESET_PALETTES,
  type RenderShading,
  registerMaterialCacheCleanup,
  resolveMaterialRef,
  resolveSlotDefaultMaterial,
  resolveSurfaceColor,
  SOLAR_PANEL_DEFAULT_REF,
  setSlotDefaultOverrides,
  WHITE_PALETTE,
} from './lib/materials'
export * from './lib/measurement-label'
export * from './lib/measurement-presentation'
export { mergedOutline } from './lib/merged-outline-node'
export { createNodeTopSurfaceHeightSampler } from './lib/node-top-surface-height'
export {
  getOverlaySceneDepth,
  setOverlaySceneDepth,
  subscribeOverlaySceneDepth,
} from './lib/overlay-scene-depth'
export { createRefractiveGlass } from './lib/pbr-micro-detail'
export * from './lib/perf-actions'
export { type PerfBatchStats, publishPerfBatchStats } from './lib/perf-panel-store'
export { pendingPerfWork, pendingSceneWork } from './lib/perf-pending-work'
export * from './lib/perf-tracks'
export {
  acquirePlainGeometryBuffers,
  materialForGeometrySlot,
  type PlainGeometryAppearance,
  plainGeometryToObject3D,
  releasePlainGeometry,
} from './lib/plain-geometry'
export {
  hasMaterialsForGroups,
  markPureRaycast,
  resolveHitSubId,
  type ViewerBreadcrumb,
  type ViewerBreadcrumbHandler,
} from './lib/pointer-events'
export { SSGI_PARAMS } from './lib/post-fx-params'
export {
  cloneOwnedMaterial,
  prepareTranslucentPreview,
  type TranslucentPreviewOptions,
  usePreviewObject3D,
} from './lib/preview-object'
export {
  cloneWithProceduralEmission,
  decorateProceduralEmission,
  proceduralSlotMeshes,
  setProceduralEmission,
} from './lib/procedural-emission'
export {
  detectRendererCapability,
  initializeGpuRenderer,
  type RendererBackendParameters,
  type RendererCapability,
  type RendererCapabilityCanvas,
  type RendererInitializationResult,
  type RendererPowerPreference,
} from './lib/renderer-capability'
export { commitEditCandidates, commitRevealCandidates } from './lib/reveal-candidates'
export {
  ANIMATION_SPEEDS,
  type AnimationSpeed,
  DEFAULT_ANIMATION_SPEED,
  FRAMING_PACE,
  LAZY_REVEAL_BASE_TIMING,
  LAZY_REVEAL_TIMING,
  type LazyRevealTiming,
  lazyTimingAt,
  normalizeAnimationSpeed,
  type PlannedReveal,
  pacedLazyTiming,
  planLazyReveal,
  type RevealCandidate,
  retractTimingAt,
  revealTimingAt,
} from './lib/reveal-schedule'
export { planRevealWindows, type RevealWindow } from './lib/reveal-windows'
export { temporarilyShowScanPoints } from './lib/scan-points'
export {
  familyForNode,
  sceneFamilies,
  VIEWER_FAMILIES,
} from './lib/scene-families'
export { createSceneSupportHeightSampler } from './lib/scene-support-height'
export {
  getSceneTheme,
  SCENE_THEME_IDS,
  SCENE_THEMES,
  type SceneTheme,
} from './lib/scene-themes'
export {
  effectiveHeldReasons,
  expandHiddenHostIds,
  type HiddenReason,
  heldReasons,
  hideFromScene,
  isIsolatedOut,
  modelLayerMask,
  registerIsolationBatch,
  sceneMaskIgnoring,
  showInScene,
  syncIsolationBatches,
  temporarilyHideFromScene,
  temporarilyShowHeld,
  temporarilyShowPresentation,
  temporarilyShowShadowOnly,
  traverseSceneVisibility,
} from './lib/scene-visibility'
export { SCRIPTED_MODEL_FLAG } from './lib/scripted-opening'
export { filterSectionHits, type SectionAxis, type SectionShadows } from './lib/section'
export { sectionBounds } from './lib/section-bounds'
export { sortBatchByGeometryThenDepth } from './lib/shared-batch-builds'
export {
  SITE_GROUND,
  SITE_HORIZON,
  type SiteGroundRole,
  siteGround,
  siteSurfaces,
  temporarilyHideSiteSurfaces,
  temporarilyVeilGround,
} from './lib/site-surfaces'
export {
  createPlainSnapshotPipeline,
  createSnapshotPipeline,
  SNAPSHOT_MAX_EDGE,
  SNAPSHOT_MIME,
  SNAPSHOT_QUALITY,
  type SnapshotCaptureMode,
  type SnapshotCaptureResult,
  type SnapshotCropRegion,
  type SnapshotPipeline,
  type SnapshotSize,
  type StudioBackdrop,
  THUMBNAIL_HEIGHT,
  THUMBNAIL_WIDTH,
} from './lib/snapshot-pipeline'
export {
  buildTerrainPerimeterFillGeometry,
  type TerrainPerimeterPoint,
} from './lib/terrain-perimeter-fill'
export {
  getPascalTextureRef,
  type PascalTextureColorSpace,
  type PascalTextureMap,
  type PascalTextureRef,
  stampPascalTextureRef,
  textureMapForSlot,
} from './lib/texture-reference'
export {
  isSupportedThreeRevision,
  SUPPORTED_THREE_REVISIONS,
} from './lib/three-internals'
export { packNormalToRGB, unpackRGBToNormal } from './lib/tsl-compat'
export { isTypingTarget } from './lib/typing-target'
export {
  AMBIANCE_SECONDS,
  ambianceNow,
  ambianceTarget,
  easeAmbiance,
  eyeUnderTheGround,
  FADE_SECONDS,
  groundHoleOpenNode,
  groundHoleOpenNow,
  stepAmbianceProgress,
  temporarilyWithoutAmbiance,
  UNDERGROUND_RIM,
  undergroundAmbianceNode,
} from './lib/underground-ambiance'
export {
  ASSETS_CDN_URL,
  configureViewer,
  getViewerConfig,
  type ViewerConfig,
} from './lib/viewer-config'
export {
  type CarArrival,
  type Garage,
  type GroundOpening,
  type GroundOpeningContext,
  type RainPlate,
  type ThingLabels,
  type Vehicle,
  type ViewerContribution,
  viewerContribution,
  type WalkFloor,
  type WalkObstacle,
  type WalkObstacleContext,
} from './lib/viewer-contribution'
export {
  beginViewportInput,
  commitViewportInput,
  discardViewportInput,
  isViewportTelemetryActive,
  noteViewportInput,
  notifyViewportActivity,
  registerViewportTelemetryCollector,
  type ViewportBuildBaseline,
  type ViewportInputOptions,
  ViewportTelemetryCollector,
  type ViewportTelemetryOptions,
  viewportBuildBaseline,
} from './lib/viewport-telemetry'
export {
  acquireLod0Lock,
  boundsInView,
  getLodCaptureView,
  getViewerVisualBudget,
  type LodCaptureView,
  levelForPixels,
  lod0Locked,
  projectedLevel,
  registerVisualOwner,
  tierPoseChanged,
  tryAdmitVisualChange,
  type VisualAdmissionBudget,
  type VisualAdmissionPriority,
  type VisualLevel,
  visualBudgetForCamera,
} from './lib/visual-lod'
export { createWalkthroughInput, type WalkthroughInput } from './lib/walkthrough-input'
export {
  WALKTHROUGH_DEFAULT_SPEEDS,
  WALKTHROUGH_SEE_DISTANCE,
  type WalkthroughSpeeds,
} from './lib/walkthrough-settings'
export { worldBounds } from './lib/world-bounds'
export { filterXrayHits, xrayActive } from './lib/xray'
export { createZoneShape, createZoneWallGeometry } from './lib/zone-geometry'
export {
  type FirstPersonHudState,
  useFirstPersonHud,
  type WalkthroughElevatorFloorEntry,
  type WalkthroughElevatorPickerState,
  type WalkthroughElevatorTeleportRequest,
  type WalkthroughInteract,
  type WalkthroughSeenInteract,
} from './store/use-first-person-hud'
export type { LightSource } from './store/use-item-light-pool'
export { catalogLightSource, useItemLightPool } from './store/use-item-light-pool'
export {
  applyCountryUnitDefault,
  DEFAULT_UNDERGROUND_LOOK,
  default as useViewer,
  type GroundMode,
  type GroundPastLot,
  groundVeiled,
  type MetricNotation,
  type RendererHealth,
  type RendererHealthStatus,
  type RenderQuality,
  type RenderQualityChoice,
  siteGroundShown,
  type UndergroundEdge,
  type UndergroundGround,
  type UndergroundLook,
  type UndergroundTransition,
  type WalkthroughMovement,
  type WalkthroughSpawnPose,
  type WallMode,
} from './store/use-viewer'
export {
  CEILING_FRAME_MESH,
  CEILING_MEDALLION_MESH,
} from './systems/ceiling/ceiling-recipe'
export {
  CEILING_CAP_MESH,
  CEILING_REGION_MESH,
  type CeilingOrnamentMaterial,
  type CeilingRegionMaterial,
  CeilingSystem,
} from './systems/ceiling/ceiling-system'
export {
  createColumnBoxGeometry,
  createColumnCylinderGeometry,
  createColumnSphereGeometry,
  createColumnTorusGeometry,
} from './systems/column/column-geometry'
export {
  ConstructionReveal,
  type ConstructionRevealDriver,
  type ConstructionRevealLevel,
  type ConstructionRevealOptions,
  emitRevealPuff,
  getRetractTurn,
  getRevealPlanSpeed,
  getRevealPlanState,
  getRevealTurn,
  isNodeRevealing,
  isRevealAssembling,
  type RetractResult,
  type RevealCompleteEvent,
  type RevealEvent,
  type RevealFinaleEvent,
  type RevealGroupEvent,
  type RevealNodeStartEvent,
  type RevealPhaseEvent,
  type RevealPlanState,
  type RevealPreroll,
  type RevealRetractEvent,
  retractNodes,
  revealChangedNodeIds,
  revealClockMs,
  revealMotionOff,
  seatLiftedNow,
  setRevealPreroll,
  startConstructionReveal,
  subscribeRevealAssembling,
  subscribeRevealEvents,
  subscribeRevealPhases,
  subscribeRevealTicks,
  useRevealPending,
  useRevealPlanActive,
  useRevealWaiting,
} from './systems/construction-reveal/construction-reveal'
export { DoorAnimationSystem } from './systems/door/door-animation-system'
export { buildDoorPreviewMesh, poseDoorMovingParts } from './systems/door/door-system'
export { ElevatorInteractionSystem } from './systems/elevator/elevator-interaction-system'
// Generic floor-elevation system. Lifts the rendered mesh of any kind
// whose definition declares `capabilities.floorPlaced` by the slab
// elevation under its footprint. Replaces the per-kind elevation block
// that used to live inside `ItemSystem`.
export { FloorElevationSystem } from './systems/floor-elevation/floor-elevation-system'
export {
  bumpLegacyGeometryRevision,
  notifyNodeGeometryRebuilt,
  subscribeNodeGeometryRebuilds,
} from './systems/geometry/geometry-rebuild-notifications'
export {
  type GeometryFailure,
  setGeometryFailure,
  useGeometryStatus,
} from './systems/geometry/geometry-status'
export {
  disposeGeometryChildren,
  markGeometryBuildOutput,
} from './systems/geometry/geometry-system'
export { GuideSystem } from './systems/guide/guide-system'
export {
  InteractiveSystem,
  type InteractiveSystemProps,
} from './systems/interactive/interactive-system'
export { openingSettled, proceduralSettled } from './systems/interactive/opening-settled'
export {
  type ScriptedClipActions,
  ScriptedClips,
  useClipActions,
} from './systems/interactive/scripted-clips'
// Item systems for the registry-driven item definition. ItemSystem
// applies attachTo-driven transforms each frame; ItemLightSystem
// manages item-mounted light sources.
export { ItemSystem } from './systems/item/item-system'
export { ItemLightSystem } from './systems/item-light/item-light-system'
export { itemLightsForCapture } from './systems/item-light/pooled-lights'
export type {
  InteriorCullController,
  InteriorCullUpdateOptions,
} from './systems/level/interior-cull/cull-view'
export {
  type InteriorCullEligibilityOptions,
  isEligibleInteriorCullNode,
} from './systems/level/interior-cull/eligibility'
export { createInteriorCullController } from './systems/level/interior-cull/frame-controller'
export {
  getDistanceCullRevision,
  hasDistanceCulledNodes,
  isDistanceCulledNode,
  isDistanceCullTransientToggle,
  subscribeDistanceCullChanges,
  withDistanceCullSuspended,
} from './systems/level/interior-cull/suspension'
export {
  INTERIOR_CULL_ENTER_M,
  INTERIOR_CULL_EXIT_M,
  INTERIOR_CULL_HULL_ENTER_M,
  INTERIOR_CULL_HULL_EXIT_M,
  INTERIOR_CULL_MAX_EXTENT_M,
} from './systems/level/interior-cull/thresholds'
export { InteriorCullSystem } from './systems/level/interior-cull-system'
export { LevelSystem } from './systems/level/level-system'
export {
  EXPLODED_GAP,
  getLevelPresentationY,
  isLevelInView,
  isTransversalHiddenByPresentation,
  levelVisibilityKey,
  presentLevelsForCapture,
  resolveTransversalPresentation,
  snapLevelsToTruePositions,
  type TransversalPresentation,
} from './systems/level/level-utils'
export { LINKED_FURNITURE_CULL_DISTANCE_M } from './systems/level/linked-level/eye-visits'
export { LinkedLevelSystem } from './systems/level/linked-level-system'
export { getRoofSegmentHostSolid } from './systems/roof/roof-host-solid'
export {
  ROOF_GABLE_LEFT_MATERIAL_INDEX,
  ROOF_GABLE_RIGHT_MATERIAL_INDEX,
  ROOF_HEEL_MATERIAL_INDEX,
  ROOF_RENDER_MATERIAL_COUNT,
} from './systems/roof/roof-material-slots'
export {
  getRoofMaterialArray,
  levelWallCladdingRef,
  levelWallFaceRef,
  useLevelWallRefs,
} from './systems/roof/roof-materials'
// Generic roof-segment primitives. Kinds that compose CSG against
// the roof shell (chimney's self-trim, dormer's virtual-segment cut)
// read these through the public surface. No kind-specific helpers
// belong here — those live in `@pascal-app/nodes/<kind>/`.
export {
  clipDirectRoofGeometryAgainstSiblings,
  clipGeometryBySegmentTrim,
  generateRoofSegmentGeometry,
  getPendingRoofMergeCount,
  getRoofOuterSurfaceFrameAtPoint,
  getRoofSegmentBrushes,
  LIVE_ROOF_REBUILD_MS,
  mapRoofGroupMaterialIndex,
  ROOF_MATERIAL_SLOT_COUNT,
  type RoofGeometryAdapter,
  RoofSystem,
  remapRoofShellFaces,
  roofCsgDummyMats,
  type SurfaceFrame,
  splitRoofWallBandFaces,
} from './systems/roof/roof-system'
export { ScanSystem } from './systems/scan/scan-system'
// Pure slab geometry generator — composed into the registry-driven slab
// definition's `def.geometry` in `@pascal-app/nodes`.
export { generateSlabGeometry } from './systems/slab/slab-system'
export {
  getStairBodyMaterials,
  getStairRailingMaterial,
  getStraightStairSegmentBodyMaterials,
  type StairBodyMaterials,
} from './systems/stair/stair-materials'
export { StairSystem } from './systems/stair/stair-system'
export type { WallCompilerHooks } from './systems/wall/compiler-hooks'
// Pure opening-cutout profile math shared by the wall CSG pipeline and
// roof-wall opening cuts in `@pascal-app/nodes` — keeps shaped holes
// (arch / rounded / frameless opening) identical across both hosts.
export {
  buildOpeningCutoutGeometry,
  buildOpeningCutoutShape,
  getOpeningCutoutBottomPadding,
  hasFlatOpeningCutoutBottom,
} from './systems/wall/opening-cutout-geometry'
export {
  getWallFaceBaseAt,
  getWallFinishData,
  getWallFinishPaletteKey,
  getWallFinishRefs,
  type WallFinishGeometryData,
  type WallUnderpinningPalette,
} from './systems/wall/wall-finish-data'
export {
  generateExtrudedWall,
  repairDeferredWallTJunctions,
  type WallTJunctionMode,
} from './systems/wall/wall-geometry'
export { getPendingWallCount, getPendingWallRebuildCount } from './systems/wall/wall-inputs'
export {
  getMaterialsForWall,
  getVisibleWallMaterials,
  type WallMaterialOverride,
  type WallMaterials,
  type WallMaterialsResolver,
} from './systems/wall/wall-materials'
export { getWallHideState, resolveWallPalette } from './systems/wall/wall-presentation'
export {
  advanceWindowAnimations,
  poseWindowMovingParts,
  WindowAnimationSystem,
} from './systems/window/window-animation-system'
export { restoreWindowRollerShutter } from './systems/window/window-roller-shutter'
export { buildWindowPreviewMesh } from './systems/window/window-system'
export {
  createRoomIsolationController,
  type RoomIsolationController,
  RoomIsolationSystem,
  temporarilyLiftManualRoomIsolation,
} from './systems/zone/room-isolation-system'
export { ZoneSystem } from './systems/zone/zone-system'
export * from './telemetry'
export { useImmersiveXRPresentation } from './xr/presentation-context'
