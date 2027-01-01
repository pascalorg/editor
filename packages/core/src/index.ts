import { setTerrainSceneSource } from './lib/terrain-source'
import terrainScene from './store/use-scene'

setTerrainSceneSource(() => terrainScene.getState().nodes)

export type {
  PointAskPin,
  PointAskStatus,
  PointAskSubmit,
  PointAskSubmitResult,
  PointCamera,
  PointContext,
  PointImage,
  PointLegend,
  PointRoom,
  PointSegmentedImage,
  PointTarget,
  PointVisible,
  PointWorld,
} from './agent-operations/point-context'
export * from './commands/structure'
export {
  type BuildUpPatch,
  type CutOpeningInput,
  canDetachPart,
  cutOpening,
  type DefineElementTypeInput,
  type DetachEligibility,
  type DetachPartOptions,
  type DetachPartResult,
  defineElementType,
  detachPart,
  duplicateElementType,
  type ElementOpResult,
  type ExplicitPlacementInput,
  elementBuildUp,
  formatNamePattern,
  type HostedPolicy,
  linkElementType,
  type OverridePlacementResult,
  overrideElementBuildUp,
  overridePlacement,
  type PlaceElementInput,
  type PlaceElementSetInput,
  type PlacementOverride,
  placeElement,
  placeElementSet,
  type SetRepetitionOptions,
  type SetRepetitionResult,
  setRepetition,
  type UpdateElementTypePatch,
  unlinkElementType,
  updateElementType,
  varsFromSlotKey,
} from './document/element-ops'
export {
  isLinkedWall,
  openingFitsWall,
  orderedLinkedWalls,
  planSceneOperationGraph,
  settleSceneEdit,
  settleWallIncidences,
  validateWallOpeningSpans,
  wallJoinsFor,
} from './document/operation-graph'
export { RevisionConflictError, SceneDocument } from './document/scene-document'
export { typeBuildUpEffects } from './document/type-build-up'
export type {
  CommitMeta,
  DocumentCommit,
  DocumentPatch,
  DocumentTx,
  Preview,
  Revision,
} from './document/types'
export type {
  BlockEvent,
  BoxVentEvent,
  BuildingEvent,
  CabinetEvent,
  CabinetModuleEvent,
  CameraControlEvent,
  CameraControlFitSceneEvent,
  CameraControlFrameEvent,
  CameraPose,
  CeilingEvent,
  ChimneyEvent,
  ColumnEvent,
  ConstructionDimensionEvent,
  DoorEvent,
  DormerEvent,
  ElevatorEvent,
  EventSuffix,
  FenceEvent,
  GridEvent,
  GuideEvent,
  GutterEvent,
  ImportedMeshEvent,
  InteractionSound,
  ItemEvent,
  LeanToExtensionEvent,
  LevelEvent,
  MeasurementEvent,
  NodeEvent,
  RidgeVentEvent,
  RoofEvent,
  RoofSegmentEvent,
  RoomPresetCreateEvent,
  ScanEvent,
  SeparatorEvent,
  ShelfEvent,
  SiteEvent,
  SkylightEvent,
  SlabEvent,
  SnapshotCapturedEvent,
  SnapshotCaptureFailedEvent,
  SnapshotCapturePose,
  SnapshotSavedEvent,
  SolarPanelEvent,
  SpawnEvent,
  StairEvent,
  StairSegmentEvent,
  StructuralGridEvent,
  ThumbnailGenerateEvent,
  WallEvent,
  WindowEvent,
  ZoneEvent,
} from './events/bus'
export { emitter, eventSuffixes } from './events/bus'
export {
  isCaptureSessionOn,
  isFullDetailCaptureSessionOn,
  subscribeCaptureSessions,
} from './events/capture-sessions'
export {
  hiddenWallPointerEventsHeld,
  holdHiddenWallPointerEvents,
} from './events/hidden-wall-pointer-hold'
export {
  activeItemAnimationCount,
  clearActiveItemAnimations,
  type ItemClipEntry,
  isItemAnimationActive,
  itemClipRegistry,
  setItemAnimationActive,
  subscribeItemPlayback,
} from './hooks/scene-registry/item-clip-registry'
export { sceneRegistry } from './hooks/scene-registry/scene-registry'
export {
  nearestSoundEmitter,
  registerSoundEmitter,
  type SoundEmitter,
  soundEmitterRegistry,
} from './hooks/scene-registry/sound-emitter-registry'
export { useRegistry } from './hooks/scene-registry/use-registry'
export {
  blockBounds,
  cabinetDuplicateWorldPose,
  cabinetFloorPlacedFootprints,
  composeCabinetDuplicatePose,
  isCabinetDuplicableNode,
  sanitizeShelfDimensions,
} from './hooks/spatial-grid/built-in-floor-placed'
export {
  type FloorPlacedElevationArgs,
  GROUND_SUPPORT_ID,
  getFloorPlacedElevation,
  getFloorPlacedFootprints,
  getFloorStackedPosition,
} from './hooks/spatial-grid/floor-placed-elevation'
export {
  activeSpatialGrid,
  createSceneSpatialGrid,
  getWallBaseElevationForNodes,
  getWallEffectiveHeightForNodes,
  getWallTopLineForNodes,
  type PointedSupportSurface,
  pointInPolygon,
  SpatialGridManager,
  SUPPORT_ELEVATION_EPSILON,
  spatialGridManager,
  type WallSlabSupportSegment,
  withSpatialGrid,
} from './hooks/spatial-grid/spatial-grid-manager'
export {
  findLevelAncestorId,
  initSpatialGridSync,
  markSlabChangeDependents,
  resolveBuildingForLevel,
  resolveLevelId,
} from './hooks/spatial-grid/spatial-grid-sync'
export {
  type FenceConstructionOptions,
  type FenceSupportInput,
  type FrozenFloorPlacementOptions,
  resolveFenceConstructionSupport,
  resolveFenceSupportSlabPatch,
  resolveFrozenFloorPlacementPatch,
  resolveMovedWallSupportSlabPatch,
  resolveSupportSlabPatch,
  resolveTerrainWallConstructionOptions,
  resolveWallConstruction,
  resolveWallSupportSlabPatch,
  type SupportSlabPatch,
  type SupportSlabPatchOptions,
  type WallConstructionOptions,
  type WallConstructionResolution,
} from './hooks/spatial-grid/support-host-patch'
export { useSpatialQuery } from './hooks/spatial-grid/use-spatial-query'
export * from './i18n'
export * from './intent'
export { isShaft } from './intent/vertical-levels'
export { createAngleAccumulator } from './lib/angle-accumulator'
export {
  ARTIFACT_URL_PREFIX,
  type ArtifactStore,
  artifactHash,
  artifactUrl,
  configureArtifactStore,
  getArtifactStore,
  resolveArtifactUrl,
} from './lib/artifact-store'
export {
  type AssemblyDiagnostic,
  type AssemblyDiagnosticCode,
  type ResolvedAssembly,
  type ResolvedAssemblyLayer,
  resolveAssemblyStack,
} from './lib/assembly-stack'
export {
  deleteAsset,
  listLocalAssetUrls,
  loadAssetUrl,
  saveAsset,
  sweepLocalAssetsExcept,
} from './lib/asset-storage'
export {
  BEAM_MATERIAL_LABELS,
  BEAM_TOP_REFERENCE_LABELS,
  BEAM_TOP_REFERENCES,
  type BeamInput,
  type BeamPlan,
  type BeamTopReference,
  beamBottomElevation,
  beamCeilingPlane,
  beamOutline,
  beamPlan,
  beamSection,
  beamSizeLabel,
  beamSizePreset,
  beamSizePresetPatch,
  beamsOverPoint,
  beamTopElevation,
  beamTopReferenceOf,
  beamTopReferencePatch,
  createBeam,
  inchFractionLabel,
  type LevelFloorAt,
  levelFloorAt,
  matchBeamSizePreset,
  postStationsAlong,
} from './lib/beam'
export {
  belowGradeFloorY,
  belowGradeFootprints,
  coveredBelowGradeFootprints,
  GROUND_PIT_FLOOR_DROP,
  GROUND_PIT_PLATE_CLEARANCE,
  groundPitFloorY,
  groundPitOpeningRings,
  type TerrainOverFloorCut,
  terrainOverFloorCuts,
  terrainOverFloors,
} from './lib/below-grade-footprints'
export * from './lib/build-mode'
export {
  CEILING_BUILD_UP_PRESETS,
  type CeilingBuildUpPreset,
  ceilingBuildUpThickness,
  ceilingCapLift,
  DRYWALL_THICKNESSES,
  FRAMING_SPACINGS,
  LUMBER_DEPTH,
  PANEL_THICKNESSES,
  PLASTER_THICKNESS,
  ROOF_BUILD_UP_PRESETS,
  ROOFING_THICKNESS,
  type RoofBuildUpPreset,
  roofBuildUpDepths,
  roofBuildUpOfDeck,
  roofBuildUpPatch,
  roofStructureDepth,
  UNDERLAYMENT_THICKNESS,
  WOOD_PLANK_THICKNESS,
} from './lib/build-up'
export {
  footprintOutline,
  levelFootprintLoops,
  levelFrame,
  siteFrame,
  turnPlanPoint,
  yawOf,
} from './lib/building-footprint'
export {
  getRunSpanGroups,
  getRunSpans,
  RUN_ADJACENCY_EPSILON,
  type RunSpan,
} from './lib/cabinet-spans'
export {
  CEILING_ORNAMENT_DEFAULT_COLOR,
  pointInCeiling,
  resolveMedallionCenter,
} from './lib/ceiling-ornament-plan'
export {
  CEILING_SCRIPT_DROP,
  CEILING_SURFACE_ROLE,
  type CeilingOrnaments,
  type CeilingScriptPaintRefusal,
  type CeilingSurfaceCell,
  type CeilingVaultShape,
  ceilingOrnaments,
  ceilingPaintRegions,
  ceilingRegionRole,
  ceilingRegionsOwner,
  ceilingScriptInputs,
  ceilingScriptInputsKey,
  ceilingScriptPaintRefusal,
  ceilingSurfaceHeightAt,
  ceilingSurfaceScript,
  ceilingSurfaceSignature,
  ceilingVaultOffsetAt,
  computeCeilingSurfaceCells,
  findRoomCeiling,
  parseCeilingRegionRole,
  resolveCeilingVault,
} from './lib/ceiling-surface'
export { linearColor, type Rgb } from './lib/color-rgb'
export { cornerPair, fusesAtCorner, windowNearCornerEnd } from './lib/corner-pair'
export { criticallyDamped } from './lib/critically-damped'
export { isCutterName, resolveCutterHost } from './lib/cutter-host'
export {
  DECK_BOARD_DIRECTIONS,
  DECK_BOARD_GAPS,
  DECK_BOARD_JOINT_GAP,
  DECK_BOARD_MAX_LENGTH,
  DECK_BOARD_SIZES,
  DECK_BOARD_STOCK,
  DEFAULT_DECK_BOARDS,
  type DeckBoardAxes,
  type DeckBoardDirection,
  type DeckBoardJoists,
  type DeckBoardRun,
  type DeckBoardSettings,
  type DeckBoardSize,
  type DeckBoardStock,
  deckBoardRun,
  deckBoardSettings,
  deckBoardThickness,
  deckJoistSpacingLimit,
  deckSlabBoards,
  layoutDeckBoards,
} from './lib/deck-boards'
export {
  DECK_BEAM_INSET,
  DECK_BOARD_OVERHANG,
  DECK_DROPPED_BEAM,
  DECK_JOIST_SPANS,
  DECK_MIN_POST_HEIGHT,
  DECK_POST,
  DECK_POST_END_INSET,
  DECK_POST_SPACING,
  type DeckAxes,
  type DeckBeamKind,
  type DeckBeamPiece,
  type DeckFramingInput,
  type DeckFramingPlan,
  type DeckHanger,
  type DeckJoistPiece,
  type DeckJoistSpan,
  type DeckLumber,
  type DeckPiece,
  type DeckPieceRole,
  type DeckPostPiece,
  type DeckWall,
  deckAxes,
  deckLedgerEdge,
  isDeckSlab,
  planDeckFraming,
} from './lib/deck-framing'
export { deepestDrawnY, lowestGroundY } from './lib/deepest-drawn'
export * from './lib/door-interaction'
export { doorPositionForFacing, getDoorOpeningSize } from './lib/door-opening'
export {
  clampDoorOperationState,
  getDoorRenderOpenAmount,
  getGarageVisibleOpeningRatio,
  isOperationDoorType,
  SECTIONAL_GARAGE_RENDER_OPEN_SCALE,
} from './lib/door-operation'
export {
  type DoorDepth,
  type DoorLocalBox,
  doorSlidingLeafCount,
  doorWallFaces,
  getDoorClearSpan,
  getDoorDepth,
  getDoorFloorGuides,
  getDoorHeadroom,
  getDoorOperatorBox,
  getSlidingLeafStack,
  getSlidingLeaves,
  getSlidingRail,
  OPERATOR_BOX_CLEARANCE,
  OPERATOR_COVER_HEIGHT,
  SLIDING_LEAF_DEPTH,
  SLIDING_LEAF_LAP,
  SLIDING_RAIL_HEIGHT,
  SLIDING_TRACK_GAP,
  type SlidingLeaf,
  slidingStyleLeafCounts,
  slidingTrackZ,
} from './lib/door-sliding'
export { doorWallOpening } from './lib/door-wall-opening'
export { getDormerFacesClearOfCovering, getDormerWindowExposure } from './lib/dormer-exposure'
export {
  type DormerCreationOptions,
  type DormerCreationPlan,
  type DormerCreationResult,
  type DormerPlacement,
  type DormerPlacementFailure,
  type DormerPlacementResult,
  planDormerCreation,
  validateDormerPlacement,
} from './lib/dormer-placement'
export type {
  DormerExposureContext,
  DormerWindowExposure,
} from './lib/dormer-roof-context'
export { triangulatePlanPolygon } from './lib/earcut'
export { createElementTransformResolver, resolveElementTransform } from './lib/element-transform'
export {
  resolveElevatorNodeSupportY,
  resolveElevatorSupportLevelId,
  resolveElevatorSupportY,
} from './lib/elevator-support'
export {
  type FinishScriptHost,
  type FinishScriptInputs,
  type FinishScriptRefresh,
  type FinishScriptTarget,
  finishScriptWrites,
  refreshFinishScripts,
  type StaleFinishScript,
  staleFinishScripts,
} from './lib/finish-script'
export { floorConstructionLift, liftedManualSlab } from './lib/floor-construction-lift'
export {
  type FloorFootprintNaming,
  floorFootprintName,
  floorFootprintNaming,
} from './lib/floor-footprint-name'
export {
  automaticFloorHeight,
  floorFootprintSupportClass,
  floorPlateAtGroundContact,
  floorPlateGestureMinimum,
  floorPlateHoldsUnderside,
  footprintLift,
  groundFloorConstruction,
  resolvedFootprintPlane,
  upperFloorHeightControl,
} from './lib/floor-foundation-datum'
export { changedLevelConstructionDisplacements } from './lib/floor-foundation-stack'
export {
  isFloorAnchoredOpening,
  openingAperture,
  openingLandings,
} from './lib/floor-opening-footprints'
export {
  adjacentLevelId,
  floorOpeningTargets,
  openingOwner,
  openingsForSurface,
  openingsOwnedBy,
} from './lib/floor-opening-intent'
export {
  type FloorPlatePaintRefusal,
  floorPlatePaintRefusal,
  floorScriptPaintRefusal,
  slabSurfaceScriptPaintRefusal,
} from './lib/floor-plate-paint'
export { floorRoomFaces, roomPolygonKey } from './lib/floor-room-faces'
export {
  FLOOR_SCRIPT_LIFT,
  type FloorScriptInputs,
  floorScriptInputs,
  floorScriptInputsKey,
  floorScriptRecord,
  floorScriptSurface,
  slabScriptSurface,
  slabSurfaceScriptInputs,
} from './lib/floor-script'
export {
  type FloorStepOverride,
  floorStepOverrideFor,
  floorStepRole,
  floorStepRoleCovers,
  parseFloorStepRole,
  remapFloorStepOverrideKeys,
  resolveFloorStepFinish,
  withFloorStepOverride,
  withoutFloorStepOverrideKeys,
} from './lib/floor-step-finish'
export * from './lib/floorplan'
export { followEdits, sceneIsOpen } from './lib/follow-edits'
export {
  FOUNDATION_CONSTRUCTIONS,
  type FoundationConstruction,
  type FoundationConstructionId,
  type FoundationReading,
  type FoundationRegionId,
  foundationReadingOf,
  foundationRegionOf,
} from './lib/foundation-construction'
export { FOUNDATION_STANDARD } from './lib/foundation-standard'
export {
  createFramingPost,
  DEFAULT_FRAMING_POST_SIZE,
  FRAMING_POST_BASE_LABELS,
  FRAMING_POST_MATERIAL_REF,
  FRAMING_POST_MAX_HEIGHT,
  FRAMING_POST_MIN_HEIGHT,
  FRAMING_POST_SIZES,
  type FramingPostInput,
  type FramingPostSize,
  type FramingPostTop,
  framingPostBasePatch,
  framingPostFields,
  framingPostHeightLimit,
  framingPostSize,
  framingPostTopAt,
  isFramingPost,
} from './lib/framing-post'
export {
  ceilingSeatY,
  isScriptedNode,
  matchScriptSlotsToLibrary,
  rebuiltInteractive,
  type ScriptedNode,
  scriptedInteractive,
  scriptedObjectMeta,
  scriptedOrigin,
  scriptedSize,
  scriptImages,
  scriptInteractive,
  scriptSource,
} from './lib/geometry-script-node'
export {
  flushMountRotation,
  geometryRestingHeight,
  geometrySurfaceAt,
  geometryUndersideAt,
  mountsFlush,
  nearestPointIn,
  resettledPosition,
} from './lib/geometry-surfaces'
export { groundCovers, type LevelGradeStanding, levelGradeStanding } from './lib/grade-standing'
export { type GroundLevel, groundLevelOf, levelUnderNamedGround } from './lib/ground-level'
export {
  FLAT_GROUND,
  type GroundRead,
  groundReadOf,
  resolveSiteGround,
  SITE_GROUND_DEPENDENCY_TYPES,
} from './lib/ground-read'
export {
  GROUND_SEAT_TOLERANCE,
  type GroundSeat,
  gradeUnderLevel,
  groundSeat,
} from './lib/ground-seat'
export {
  atGradeBuildingGroundBox,
  buildingGroundBox,
  type GroundBox,
  levelGroundBox,
  levelStackGroundBox,
  terrainBetweenEyeAndBox,
} from './lib/ground-window'
export {
  estimateHedge,
  HEDGE_CHUNK_ROWS,
  type HedgePlan,
  hedgeBudgetOf,
  hedgeColumnsOf,
  planHedge,
} from './lib/hedge-build'
export { type HedgeFacts, hedgeFacts } from './lib/hedge-facts'
export {
  HEDGE_MAX_TRIANGLES,
  type HedgeEstimate,
  type HedgeFormInput,
  type HedgeMesh,
} from './lib/hedge-form'
export {
  HEDGE_EMBED,
  type HedgeFootRun,
  type HedgeFootStation,
  hedgeGroundRange,
  standHedgeLine,
} from './lib/hedge-ground'
export {
  HEDGE_MAX_STATIONS,
  type HedgeGapFact,
  type HedgeLine,
  type HedgeLineInput,
  type HedgeRun,
  type HedgeStation,
  hedgeBands,
  hedgeCentreline,
  hedgeEndScale,
  hedgeLateral,
  hedgeLine,
  hedgeNormal,
} from './lib/hedge-line'
export { hierarchyCycleErrors, wouldCreateHierarchyCycle } from './lib/hierarchy'
export { type CutPublisher, cutRing, cutsOnHost, throughCut } from './lib/host-cuts'
export { ITEM_FALLBACK_ICON, itemFloorPlanUrl, itemThumbnailUrl } from './lib/item-images'
export {
  kelvinToLinear,
  LAMP_OPTICS,
  type LampOptic,
  type LampWords,
  lampIntensityAt,
  lampOpticOf,
} from './lib/lamp-optics'
export {
  buildLawn,
  buildLawnChunk,
  buildLawnChunkFlowers,
  LAWN_CHUNK_M,
  type LawnBuild,
  LawnBuildError,
  type LawnChunk,
  type LawnChunkBuild,
  type LawnChunkContext,
  type LawnFacts,
  type LawnMesh,
  type LawnPlan,
  type LawnPlanMemo,
  lawnChunkContext,
  lawnChunksTouched,
  lawnFacts,
  lawnGroundChunkAt,
  planLawn,
  sampleLawnStrokes,
} from './lib/lawn'
export {
  type ExposedInterval,
  exposedIntervals,
  plateFootprint,
  roomClearPolygon,
} from './lib/level-footprints'
export {
  composeLevelInstanceTransform,
  findSurvivingLinkedDependents,
  inspectLinkedLevelPrototype,
  type LevelMirrorAxis,
  type LinkedPrototypeFailure,
  type LinkedPrototypeLookup,
  normalizeAngleDeg,
  type ResolvedLinkedLevelPrototype,
  resolveLinkedLevelPrototype,
  transformLinkedLevelPoint,
} from './lib/level-instance'
export { getDefaultLevelName, getLevelDisplayName } from './lib/level-name'
export { collectLocalAssetUrls } from './lib/local-asset-lifecycle'
export {
  closestMeasurementFeature,
  matchMeasurementFeatureForNode,
  measurementGeometryContext,
} from './lib/measurement-binding'
export {
  areMeasurementPointsCoplanar,
  closestMeasurementFeatureBinding,
  MEASUREMENT_PLANAR_TOLERANCE,
  measurementAnchorFallback,
  measurementAnchorReferenceNodeIds,
  measurementAngle,
  measurementArea,
  measurementAreaVector,
  measurementCentroid,
  measurementDistance,
  measurementFeatureLength,
  measurementNormal,
  measurementPerimeter,
  measurementPrismVolume,
  measurementReferenceNodeIds,
  remapMeasurementAnchors,
  remapMeasurementReferences,
} from './lib/measurement-geometry'
export { newZone } from './lib/new-zone'
export {
  nodeGeometryChanged,
  ROOM_TYPES,
  roomFields,
  sameGeometryValue,
} from './lib/node-geometry-change'
export { ancestorAt, childrenAt, nodeAt, nodesOfKind } from './lib/node-lookup'
export { HIDDEN_SITE_NOTE, hidesDescendants } from './lib/node-visibility'
export {
  createHostedCutterHoleLookup,
  cutterContextNodes,
  getEffectiveCutterNode,
  hostedCutterHoles,
  itemCuts,
  rockCuts,
  withHostedCutterHoles,
} from './lib/object-cuts'
export {
  floorToOpen,
  type OpenedFloor,
  openedFloor,
  openToRoomsBelow,
} from './lib/opened-floor'
export {
  DEFAULT_OPENING_CASING_WIDTH,
  OPENING_CASING_PROUD,
  type OpeningCasingBoard,
  type OpeningCasingFace,
  type OpeningCasingHost,
  openingCasingBoards,
  openingCasingFaces,
  openingCasingWidth,
  openingHostFacing,
  openingInteriorFace,
  resolveOpeningCasingHost,
} from './lib/opening-casing'
export { movedOpeningCasingFaces } from './lib/opening-casing-move'
export {
  getOpeningCutoutBottomPadding,
  hasFlatOpeningCutoutBottom,
  isCircularOpening,
} from './lib/opening-cutout'
export { openingExteriorFace } from './lib/opening-exterior-face'
export {
  getOpeningFloorDatum,
  getOpeningWallCut,
  getOpeningWallPlacement,
  openingDatumFromSupport,
  wallSupportForNodes,
} from './lib/opening-floor-datum'
export {
  isAutoFrameDepth,
  resolveHostedOpeningFrameDepth,
  resolveOpeningFrameDepth,
} from './lib/opening-frame-depth'
export {
  MIN_OUTLINE_AREA,
  type OpeningOutlineProblem,
  openingOutlineProblem,
  openingShape,
  outlineCrosses,
  polygonProblem,
  segmentFoldsBack,
  segmentsTouch,
} from './lib/opening-outline'
export * from './lib/opening-placement'
export {
  DECK_FLOOR_DROP,
  DECKING_THICKNESS,
  isOpenAirRoom,
  isOutdoorRoom,
  isOutdoorRoomType,
  nextOutdoorRoomName,
  OUTDOOR_ROOM_DEFAULTS,
  OUTDOOR_ROOM_TYPES,
  type OutdoorRoomDefaults,
  type OutdoorRoomType,
  openAirRoomIds,
  openPlanRoomGroups,
  PORCH_FLOOR_DROP,
} from './lib/outdoor-room'
export {
  cornerWithItsCurves,
  moveOutlineCorners,
  type OutlineSide,
  type OutlineSides,
  outlineSides,
  outlineSidesInHand,
  sideMiddle,
} from './lib/outline-sides'
export { PlanBoundsIndex, polygonBounds } from './lib/plan-bounds-index'
export { normalizeAngleRad } from './lib/plan-node-rotation'
export {
  type PlanTransformOp,
  transformClonedNodes,
  transformPlanPoint,
  transformPlanVector,
  transformPlanYaw,
} from './lib/plan-node-transform'
export {
  type BodyCount,
  estimatePlanting,
  type PlantingPlan,
  planPlanting,
  plantingBodyCount,
  plantingBudgetOf,
  plantingDetailCount,
} from './lib/planting-build'
export { type PlantingFacts, plantingFacts } from './lib/planting-facts'
export {
  PLANTING_CHUNK_PLANTS,
  PLANTING_MAX_TRIANGLES,
  type PlantingEstimate,
  type PlantingFormInput,
  type PlantingMesh,
} from './lib/planting-form'
export {
  plantingGroundGeometry,
  plantingGroundLift,
  plantingSurfaceHeight,
} from './lib/planting-ground'
export {
  type PlantingPoint,
  plantingArea,
  plantingAreaOutline,
  plantingBounds,
  plantingCentroid,
  plantingContains,
  plantingEdgeDistance,
  plantingOrganicOutline,
  plantingOutlineProblem,
  plantingSimple,
} from './lib/planting-outline'
export {
  type PlantingAccept,
  type PlantingPlacement,
  plantingSeenDepth,
  scatterPlanting,
} from './lib/planting-scatter'
export {
  PLANTING_SCENE_DEPENDENCY_TYPES,
  resolvePlantingAccept,
  resolvePlantingGround,
} from './lib/planting-scene'
export {
  classifyPlateSideAt,
  clearPlateSurfaceCaches,
  computePlateSurfacePartition,
  coveredByLaterSlabs,
  floorStepKeysOf,
  isFloorPlate,
  levelWallCover,
  type PlateFinish,
  type PlateLevelContext,
  type PlateSideInterval,
  type PlateSideRole,
  type PlateSideUnderpinning,
  type PlateSurfacePartition,
  type PlateTopCell,
  parseRoomFinishRole,
  plateDoorwayCuts,
  plateFinishKey,
  plateLevelContext,
  platePartitionSignature,
  plateSideRuns,
  roomFinishRole,
} from './lib/plate-surface'
export {
  hasPointAskHandler,
  hasPointAskSaveHandler,
  type PointAskHandler,
  registerPointAskHandler,
  registerPointAskSaveHandler,
  submitPointAsk,
  submitPointAskSave,
  useHasPointAskHandler,
  useHasPointAskSaveHandler,
} from './lib/point-ask'
export {
  area,
  containsPoint,
  difference,
  distanceToBoundary,
  intersection,
  type MultiPolygon,
  type Polygon,
  type PolygonInput,
  type Ring,
  union,
} from './lib/polygon-boolean'
export { polygonInteriorPoint } from './lib/polygon-label'
export {
  type Point2D as PolygonPoint2D,
  pointInPolygon as pointInPolygon2D,
  pointOnSegment,
  polygonContainsPolygon,
  polygonsIntersect,
  polygonsOverlap,
  segmentsIntersect,
} from './lib/polygon-relations'
export {
  type Point2D as PolygonBooleanPoint2D,
  subtractPolygonsFromPolygon,
  unionPolygons,
} from './lib/polygon-union'
export {
  DEFAULT_PORCH_FRAMING,
  PORCH_POST_SETBACK,
  PORCH_POST_SPACING,
  type PorchBeamPlan,
  type PorchFramingPlan,
  type PorchFramingSettings,
  type PorchPostPlan,
  planPorchFraming,
  porchFramingSettings,
} from './lib/porch-framing'
export { type PorchPartMetadata, porchPartOf } from './lib/porch-framing-sync'
export { publishVisualLods } from './lib/publish-visual-lods'
export {
  type RampPoint,
  type RampStation,
  rampBounds,
  rampCentrelineMaximumSlopePercent,
  rampDefaultTransitionLength,
  rampHeightAt,
  rampLength,
  rampMaximumSlopePercent,
  rampOffsetPoint,
  rampOutline,
  rampProjectPoint,
  rampStations,
  rampStepForSag,
} from './lib/ramp'
export {
  type RampFacts,
  type RampTargetMatch,
  type RampTransitionFacts,
  type RampWarning,
  rampFacts,
} from './lib/ramp-facts'
export {
  planDeletedRampReleases,
  planRampCreation,
  planRampEdit,
  planRampTerrain,
  planRampWrite,
  rampsGoingWith,
  ungradedRampRefusal,
} from './lib/ramp-terrain'
export { randomId } from './lib/random-id'
export { buildRock, planRock, type RockPlan } from './lib/rock-build'
export { rockHolesIn, rockSlabHoles, rocksOf } from './lib/rock-cuts'
export { type RockFacts, rockFacts } from './lib/rock-facts'
export { rockFootprint } from './lib/rock-footprint'
export {
  ROCK_MAX_FAR_TRIANGLES,
  ROCK_MAX_NEAR_TRIANGLES,
  ROCK_MAX_TRIANGLES,
  type RockEstimate,
  type RockForm,
  type RockFormInput,
  type RockLevel,
  type RockLevelEstimate,
  type RockMesh,
  type RockShapeInput,
} from './lib/rock-form'
export { rockSections } from './lib/rock-form-builder'
export {
  highestGroundUnder,
  lowestGroundUnder,
  ROCK_EMBED,
  type RockSpan,
  rockSpan,
} from './lib/rock-ground'
export { effectiveBuilding, effectiveRock } from './lib/rock-live'
export { outlineProblem, rockCentre } from './lib/rock-outline'
export {
  type EavePoint,
  eaveContains,
  FASCIA_DROP,
  FASCIA_STOCK,
  FASCIA_THICKNESS,
  type FasciaStock,
  fasciaStockFor,
  LEVEL_CUT_RUN,
  type RoofEaveInput,
  type RoofEaveProfile,
  roofEaveProfile,
  roofSegmentEaveInput,
  roofSegmentEaveProfile,
  SOFFIT_THICKNESS,
} from './lib/roof-eave'
export {
  getRoofSegmentDownSlopeYaw,
  getRoofSegmentSurfaceNormal,
} from './lib/roof-element-orientation'
export { roofSegmentFrame } from './lib/roof-frame'
export {
  clipRoofTrianglesByTrim,
  getRoofSegmentTrimCuts,
  ROOF_TRIM_CUT_EPSILON,
  type RoofTrimCut,
} from './lib/roof-outline'
export {
  compareRoofOverlapIdentity,
  getRoofPlanBounds,
  type RoofOverlapEntry,
  type RoofPlan,
  type RoofPlanBounds,
  type RoofPlanSegment,
  roofOverlapEntryOwns,
  roofPlanBoundsOverlap,
  roofPlanOverlapEntryOwns,
} from './lib/roof-overlap'
export { type RidgeSnap, resolveRidgeSnap } from './lib/roof-ridge-snap'
export {
  getShedBandFacetCount,
  getShedFootprintPieces,
  getShedRenderOutlines,
  getShedRenderPieces,
  type ShedPlanPolygon,
  type ShedRenderPiece,
  sanitizeRoofPlanPolygon,
} from './lib/roof-shed-pieces'
export {
  bendShedBandPoint,
  getShedEdgeSibling,
  getShedPieceSurface,
  getShedSiblingTopY,
} from './lib/roof-shed-surface'
export {
  getRoofSegmentCoveringSeat,
  getRoofSegmentShellSeat,
  getRoofSegmentShellSupport,
  pickRoofCoveringSeat,
  type RoofShellSupport,
  type RoofSurfaceResult,
  type RoofSurfaceSeat,
} from './lib/roof-surface'
export {
  buildRoofSegmentCoveringTriangles,
  buildRoofSegmentShellTriangles,
  getRoofShingleModules,
  type RoofModuleInput,
  type RoofSurfaceTriangle,
} from './lib/roof-surface-geometry'
export {
  getDutchRakeBoardTops,
  getRoofFasciaBoardFaces,
  wearsRoofFascia,
} from './lib/roof-trim-faces'
export { isRoomZone, type RoomCounts, roomCounts } from './lib/room-counts'
export { type RoomDrawnFloor, roomDrawnFloor } from './lib/room-drawn-floor'
export { type RoomFloorChoice, roomFloorChoices } from './lib/room-floor-choices'
export * from './lib/room-floor-elevation'
export {
  checkRoomFloor,
  clampRoomFloorHandle,
  FLOOR_ELEVATION_EPSILON,
  getRoomBaseElevation,
  getRoomRelativeFloorElevation,
  MIN_GROUND_FLOOR_THICKNESS,
  MIN_SLAB_THICKNESS,
  type RoomFloorConflict,
  roomFloorElevationFromRelative,
  roundFloorElevation,
} from './lib/room-floor-feasibility'
export { floorPlateRoom, roomFloorPlate } from './lib/room-floor-plate'
export type { OpenWallEnd } from './lib/room-graph'
export { isAllocatedRoomName } from './lib/room-name'
export {
  type BoundaryNode,
  type BoundarySpan,
  type ExteriorBoundarySpan,
  type IndexedTopologyDelta,
  type LevelFootprintContext,
  type LevelTopology,
  RoomTopologyIndex,
  type TopologyRoom,
} from './lib/room-topology-index'
export {
  computeRoomVolume,
  type RoomVolumeResult,
  resolveDefaultRoomBaseElevation,
  resolveDefaultRoomTopElevation,
  roomCeilingSuppressed,
  roomFloorCuts,
  roomFollowsSurface,
} from './lib/room-volume'
export {
  type RoomWallInput,
  roomWallInputSteps,
  roomWallInputs,
  roomWallStation,
  usesDocumentRoomGeometry,
} from './lib/room-wall-inputs'
export { fractalNoise3, hash3, hashSeed, randomStream, valueNoise3 } from './lib/seeded-noise'
export { resolveSelectionProxyId, selectionProxyIdFromMetadata } from './lib/selection-proxy'
export {
  arcRuns,
  castYardDimensionsOriented,
  classifyEdges,
  type EdgeRole,
  edgeHeadingDeg,
  edgeLength,
  envelopeFrontEdge,
  insetPolygon,
  type KeepOut,
  mostNorthFacingEdge,
  outwardNormal,
  rayToPolygon,
  resolveFrontEdge,
  type SetbackInputs,
  setbackEnvelope,
  setbackForRole,
  sightTriangle,
  streetCorners,
  type YardDimension,
  type YardSide,
} from './lib/setback-envelope'
export { sha256Hex } from './lib/sha256'
export { isDrapedSurface } from './lib/site-flatwork'
export { FLAT_GROUND_Y, groundFieldOf, groundHeightAt } from './lib/site-ground-height'
export {
  type BuildableArea,
  type BuildingPlacement,
  buildingFootprintRings,
  buildingStreet,
  describeSiteBrief,
  lotOverhang,
  measureFootprint,
  type PlaceBuildingInput,
  type PlacementRefusal,
  type PlanBounds,
  type PlanSide,
  placeBuildingPose,
  resolveSiteBuilding,
  roundedSiteBrief,
  type SiteBrief,
  type SiteFootprint,
  siteBrief,
  siteFrontEdge,
  siteSetbackEnvelope,
  type YardKey,
} from './lib/site-placement'
export {
  getRenderableSlabPolygon,
  prepareSlabPolygonContext,
  type SlabEdgeWallBandSnap,
  type SlabPolygonContext,
  scopeSlabPolygonContext,
  slabPolygonContextChanges,
  slabPolygonContextForLevel,
  slabPolygonContextFromGeometry,
  snapSlabEdgeToWallBand,
} from './lib/slab-polygon'
export {
  type SlabTerrainFrame,
  slabTerrainFrameOf,
  slabTerrainHeightAt,
} from './lib/slab-terrain'
export {
  deriveSlotId,
  isSlotMaterialName,
  SLOT_MATERIAL_PREFIX,
  slotDefaultPaintMaterial,
  slotLabelFromId,
  slotPaintMaterial,
} from './lib/slots'
export { createSnapEaser, prefersReducedMotion } from './lib/snap-ease'
export {
  createRoomTopologyIndex,
  detectSpacesForLevel,
  type ExtractedRoom,
  extractRooms,
  initSpaceDetectionSync,
  isSpaceDetectionPaused,
  pauseSpaceDetection,
  resumeSpaceDetection,
  type Space,
  type SpaceBoundaryFace,
  structureLevelsForChange,
  wallClosesRoom,
  wallTouchesOthers,
} from './lib/space-detection'
export { applyStructureReconciliation } from './lib/structure-commit'
export {
  type LevelStructureSnapshot,
  type NodePatch,
  reconcileLevelStructure,
  type StructureEvent,
} from './lib/structure-kernel'
export {
  reconcileSceneStructure,
  type SceneStructureInput,
  type SceneStructureResult,
  type StructureIdFactory,
} from './lib/structure-reconcile'
export { objectsOnSurfaces } from './lib/surface-owners'
export { paintRegions } from './lib/surface-paint'
export { terrainBaseIdentityOf, terrainPreviewField } from './lib/terrain-authority'
export { validateTerrainBreak } from './lib/terrain-break-checks'
export {
  openPolylineHalfPlane,
  type TerrainBreakHeightValue,
  type TerrainBreakSide,
  terrainBreakIsClosed,
  terrainBreakIsConvex,
  terrainBreakIsStraightOpen,
} from './lib/terrain-break-line'
export { terrainBreakFacts } from './lib/terrain-break-observed'
export { terrainBreakHeightAt } from './lib/terrain-break-planes'
export { terrainBreaksOf } from './lib/terrain-break-query'
export { validateTerrainBreakRelations } from './lib/terrain-break-validation'
export {
  boxCrossesTerrainBreak,
  evaluateNumericBreakSide,
  terrainBreakSideAt,
} from './lib/terrain-breaks'
export {
  advanceStroke,
  type BrushSettings,
  type BrushShape,
  beginStroke,
  brushHeightAt,
  DEFAULT_BRUSH_SETTINGS,
  detachStrokeAnchor,
  diffuseHeights,
  highestOver,
  MIN_BRUSH_RADIUS_IN_SPACINGS,
  maxCoverage,
  minBrushRadius,
  RAISE_METRES_PER_STROKE,
  sampleTarget,
  type TerrainStroke,
  type TerrainVerb,
  weightAt,
} from './lib/terrain-brush'
export {
  decodeHeightPatch,
  decodeTerrainField,
  type EncodedHeightPatch,
  encodeHeightPatch,
  encodeTerrainField,
  isDatumField,
} from './lib/terrain-codec'
export {
  TERRAIN_CONTEXT_HEIGHT,
  TERRAIN_CONTINUATION_DISTANCE,
  terrainContextHeightOf,
} from './lib/terrain-continuation'
export { type Contour, raisedTerrainField, terrainContours } from './lib/terrain-contours'
export {
  applyHeightPatch,
  createTerrainField,
  DEFAULT_TERRAIN_SPACING,
  DEFAULT_TERRAIN_STEP,
  diffToPatches,
  flattenPatch,
  type HeightPatch,
  heightAt,
  heightAtSample,
  isFlatOver,
  isTiledGround,
  normalAt,
  quantize,
  sampleRangeOver,
  slopeAt,
  storedHeightAt,
  surfaceHeightAt,
  type TerrainField,
} from './lib/terrain-field'
export { fieldExtentForSite } from './lib/terrain-field-extent'
export { rampsGradingOf } from './lib/terrain-ramp-cut'
export { raycastTerrain, type TerrainHit } from './lib/terrain-raycast'
export {
  commitTerrainField,
  persistedTerrainFieldOf,
  terrainFieldForEdit,
  terrainFieldOf,
} from './lib/terrain-source'
export {
  isLevelBaseConsumer,
  isSiteDatum,
  levelBaseElevationAt,
  noteLevelBaseConsumer,
  SITE_DATUM_EPSILON,
  SITE_DATUM_Y,
  terrainSupportLift,
} from './lib/terrain-support'
export { levelLocalToWorldXZ } from './lib/terrain-support-query'
export { planTerrainTileChanges } from './lib/terrain-tile-changes'
export {
  planTerrainTileWrites,
  type TerrainEditBounds,
  type TerrainTileWrites,
  terrainEditField,
} from './lib/terrain-tile-write'
export {
  type TerrainNodes,
  type TerrainSite,
  terrainTilesOf,
  tileFieldOf,
} from './lib/terrain-tiles'
export {
  resolveSiteTerrainVersion,
  TERRAIN_V2_KINDS,
  type TerrainVersion,
  terrainVersionOf,
} from './lib/terrain-version'
export { type TreeFacts, treeFacts } from './lib/tree-facts'
export {
  defaultTreeSpread,
  normalizeTreeForm,
  resolveTreeParameters,
  TREE_BARKS,
  TREE_DEFAULT_BRANCH_DENSITY,
  TREE_FAR_MAX_TRIANGLES,
  TREE_FORMS,
  TREE_HABITS,
  TREE_LEAF_SCALE,
  TREE_MAX_TRIANGLES,
  TREE_SEASONS,
  TREE_TRUNK_THICKNESS,
  TREE_WEATHERS,
  type TreeBark,
  type TreeBranch,
  type TreeEstimate,
  type TreeForm,
  type TreeInput,
  type TreeMesh,
  type TreeParameters,
  type TreeSeason,
  type TreeShoot,
  type TreeSkeleton,
  type TreeWeather,
} from './lib/tree-form'
export { resolveTreeGround } from './lib/tree-scene'
export {
  deriveUnit,
  type UnitDerivation,
  unassignedZoneIds,
  unitsForZone,
  unitWarnings,
} from './lib/unit-containment'
export { buildUnitReport, type UnitReport } from './lib/unit-report'
export {
  closestOnSegment,
  collectLevelWallSegments,
  nearestWallSegment,
  type WallSegment,
  type WallSegmentClosest,
} from './lib/wall-distance'
export {
  type WallFacePaintRefusal,
  type WallFaceRect,
  type WallFaceScriptExtent,
  type WallFaceScriptInputs,
  wallFaceBaseOffset,
  wallFaceScriptInputs,
  wallFaceScriptInputsKey,
  wallFaceScriptPaintRefusal,
  wallFaceScriptPlacement,
  wallFaceScriptRecord,
  wallFaceScriptSkirtingGap,
  wallFaceScriptStretch,
} from './lib/wall-face-script'
export { wallGeometryHeights } from './lib/wall-geometry-heights'
export { continuousWallCuts, wallThroughCuts } from './lib/wall-through-cuts'
export * from './lib/window-interaction'
export { ZONE_COLOR_PALETTE, zoneColorForSeed } from './lib/zone-colors'
export {
  deriveZoneQuantityReport,
  type ZoneQuantityReport,
  type ZoneQuantityValue,
} from './lib/zone-quantities'
export {
  getCatalogMaterialById,
  getDynamicLibraryMaterials,
  getLibraryMaterialIdFromRef,
  getLibraryMaterialsVersion,
  getMaterialPresetByRef,
  getMaterialSwatch,
  getMaterialsForCategory,
  getSceneMaterialIdFromRef,
  isCommunityMaterialId,
  LIBRARY_MATERIAL_REF_PREFIX,
  MATERIAL_CATALOG,
  MATERIAL_CATEGORIES,
  MATERIAL_SURFACES,
  type MaterialCatalogItem,
  type MaterialCategory,
  type MaterialRef,
  type MaterialSource,
  type MaterialSurface,
  type MaterialSwatch,
  materialColorPaint,
  type ParsedMaterialRef,
  parseMaterialColor,
  parseMaterialRef,
  registerLibraryMaterials,
  SCENE_MATERIAL_REF_PREFIX,
  subscribeLibraryMaterials,
  toLibraryMaterialRef,
  toSceneMaterialRef,
  unregisterLibraryMaterials,
} from './material-library'
export { ductTerminalSurfacePose } from './node-behaviors/duct-terminal-surface-pose'
export { isOpenOrOutdoorZone, OUTDOOR_ZONE_RE } from './node-behaviors/enclosure'
export { itemSurfacePose } from './node-behaviors/item-surface-pose'
export { proceduralItemSurfacePose } from './node-behaviors/procedural-item-surface-pose'
export {
  type GutterWithSegment,
  gutterRunNodes,
  gutterSegment,
  gutterSiblings,
} from './node-behaviors/roof-relations'
export * from './node-slots'
export * from './optical-presets'
export { matchPascalMaterial, type PascalMaterialHints } from './procedural-items/library-colors'
export { storedPlacementFrame } from './procedural-items/node-frames'
export {
  nodeParentFrame,
  type WorldPoses,
  worldPose,
  worldPoses,
} from './procedural-items/world-pose'
export type {
  FloorPlacedFootprint,
  FloorPlacedFootprintContext,
  FloorPlacedFootprintResolver,
  FloorPlacedFootprintsResolver,
} from './registry'
export * from './registry'
export { builtinEditRules, registerBuiltinEditRules } from './registry/builtin-edit-rules'
export { coreDefinition, coreDefinitions, isManagedColumn } from './registry/core-definitions'
export {
  type EnclosesCapability,
  type EnclosureContribution,
  enclosesOf,
  enclosureOf,
  type FurnishesCapability,
  type Furnishing,
  furnishingKinds,
  furnishingOf,
  type RoomProbeParticipation,
  roomProbeParticipationOf,
} from './registry/enclosure'
export { capabilityOf, declaredClass, perRegistry } from './registry/registry'
export {
  type ExteriorGlazingCapability,
  type ExteriorGlazingRole,
  exteriorGlazingKinds,
  exteriorGlazingOf,
  type TransversalCapability,
  type TransversalSpan,
  transversalKinds,
  transversalSpanOf,
} from './registry/transversal'
// Exported here rather than from the registry barrel: that barrel is
// reachable from server-safe graphs (schema → spatial grid → registry)
// and must stay free of React imports.
export { useRegistryVersion } from './registry/use-registry-version'
export {
  hasNodeQueries,
  indexedNodeRecord,
  isImmutableNodeRecord,
  nodeQueryOrder,
  queryNodes,
  queryWalls,
  readOnlyNodeRecord,
} from './runtime/node-queries'
export {
  changedNodeKeys,
  editRecord,
  nodeRecordVersion,
  recordBase,
} from './runtime/record-edits'
export * from './schema'
export { Distribution } from './schema/base'
export { Binding, PlanBinding, Reference } from './schema/intent'
export * from './schema/nodes/stair-defaults'
export { PortLink, PortLinks } from './schema/port-link'
export * from './services'
export * from './services/column-profile'
export * from './services/joins'
export {
  isMovable,
  isMoveLocked,
  movePlanToward,
  moveToward,
  resolveMovable,
} from './services/movement'
export * from './services/port-links'
export * from './services/ports'
export * from './services/project-file-sink'
export * from './services/scene-index'
export { collectionIdsOf } from './store/actions/collection-members'
export {
  getPendingNodeUpdateCount,
  joinCollections,
  type NodeDeletionPlan,
  type NodeDeletionScene,
  planNodeDeletion,
  planSceneNodeChanges,
} from './store/actions/node-actions'
export {
  assertDerivedNodeWrites,
  type DerivedNodeChanges,
  DerivedNodeWriteError,
  type DerivedSurfaceNode,
  type DerivedWriteOperation,
  derivedDeletionIntent,
  derivedDetachPatch,
  derivedFieldViolations,
  filterDerivedNodeWrites,
  isDerivedNode,
} from './store/derived-node-guard'
export {
  acquireSceneCommitAuthor,
  acquireSceneHistoryPause,
  activeSceneCommitNodeIds,
  beginSceneHistoryPauseSession,
  getSceneHistoryPauseDepth,
  isApplyingRemoteSceneChange,
  isRestoringSceneHistory,
  pauseSceneHistory,
  readSceneSnapshot,
  remoteSceneChanges,
  resetSceneHistoryPauseDepth,
  resumeSceneHistory,
  runAsSceneCommitAuthor,
  runAsSingleSceneHistoryStep,
  type SceneCommit,
  type SceneCommitAuthor,
  type SceneCommitListener,
  type SceneCommitOrigin,
  type SceneHistoryPauseSession,
  type SceneHistoryPauseSessionOptions,
  type SceneSnapshot,
  subscribeSceneCommits,
} from './store/history-control'
export {
  acquireSceneInteraction,
  hasSceneHistoryDrafts,
  withSceneHistoryDraftSuspended,
} from './store/history-drafts'
export { getHistoryDirtyNodeIds } from './store/history-invalidation'
export {
  type ItemInteraction,
  itemInteraction,
  itemPrompt,
  operateItem,
} from './store/item-interaction'
export { materializeRegisteredNodeDefaults } from './store/registered-node-defaults'
export {
  readSceneNodeField,
  SCENE_IMAGE_FIELD,
  withoutSceneNodeAnnotations,
  withSceneNodeBuildImages,
  writeSceneNodeField,
} from './store/scene-annotations'
export { runAsHydrationNormalization } from './store/scene-hydration'
export {
  beginScenePreview,
  endScenePreview,
  isScenePreviewing,
  type ScenePreview,
  subscribeScenePreview,
} from './store/scene-preview'
export { posedNode, shownHosted, shownNode, withHostLocalTransform } from './store/shown-tree'
export { leaveInspectedField, useInspectedField } from './store/use-inspected-field'
export {
  type ControlValue,
  type DoorAnimationState,
  type DoorInteractiveState,
  type ElevatorInteractiveState,
  type ElevatorPhase,
  type InteractiveState,
  type ItemInteractiveState,
  type SkylightAnimationState,
  type SkylightInteractiveState,
  useInteractive,
  type WindowAnimationState,
  type WindowInteractiveState,
} from './store/use-interactive'
export { useLiveNode, useShownNode } from './store/use-live-node'
export {
  default as useLiveNodeOverrides,
  getDrawnNode,
  getEffectiveNode,
  type LiveNodeOverrides,
  useDrawnOverrides,
} from './store/use-live-node-overrides'
export {
  default as useLiveTerrain,
  type LiveTerrainStroke,
  useDrawnTerrain,
} from './store/use-live-terrain'
export {
  default as useLiveTransforms,
  type LiveTransform,
  useDrawnTransforms,
} from './store/use-live-transforms'
export {
  type ApplySceneSnapshotOptions,
  acquireSceneReadOnlyLease,
  applySceneOperationPatch,
  applyScenePatch,
  applySceneSnapshot,
  beginSceneHistoryDraft,
  type CarriedSceneDraft,
  carrySceneDraft,
  clearSceneHistory,
  default as useScene,
  dirtyNodeIdsForKind,
  getSceneDocument,
  onSceneDirty,
  runSceneHistoryDraftWrite,
  type SceneMaterialPatch,
  type SceneNodePatch,
  type SceneNodeStructuralPatch,
  type SceneOperationPatch,
  type ScenePatch,
  type ScenePluginInstallPatch,
  sceneHistoryDraftRevertUpdates,
  settleSceneHistoryDrafts,
} from './store/use-scene'
export {
  useChildIds,
  useNode,
  useNodes,
  useNodesOfKind,
  useSceneNodeSelector,
} from './store/use-scene-nodes'
export { openingWithin, storeyOutline } from './systems/automatic-openings'
export * from './systems/cabinet/run-coordinates'
export { resolveElevatorDispatchTarget } from './systems/elevator/elevator-dispatch'
export {
  ELEVATOR_MIN_CAB_DIMENSION,
  ELEVATOR_MIN_CAB_HEIGHT,
  ELEVATOR_MIN_WALL_THICKNESS,
  type ElevatorDoorSide,
  getElevatorCabCenterZ,
  getElevatorCabDepth,
  getElevatorCabWidth,
  getElevatorDoorLeafSides,
  getElevatorDoorLeafWidth,
  getElevatorDoorLeafX,
  getElevatorShaftDepth,
  getElevatorShaftWallThickness,
  getElevatorShaftWidth,
  getResolvedElevatorDoorPanelStyle,
  getResolvedElevatorDoorStyle,
  getResolvedElevatorShaftStyle,
  normalizeElevatorDimensions,
  resolveElevatorDimensions,
} from './systems/elevator/elevator-geometry'
export { syncAutoElevatorOpenings } from './systems/elevator/elevator-opening-sync'
export { ElevatorOpeningSystem } from './systems/elevator/elevator-opening-system'
export {
  createElevatorInteractiveState,
  openElevatorDoor,
  openElevatorDoorState,
  queueElevatorRequest,
  requestElevatorLevel,
  stepElevatorRuntimeState,
  stepElevatorRuntimes,
} from './systems/elevator/elevator-runtime'
export {
  type ElevatorLevelEntry,
  resolveElevatorBuildingLevels,
  resolveElevatorLevels,
  resolveElevatorServiceLevelIds,
  resolveElevatorServiceLevels,
} from './systems/elevator/elevator-service'
export {
  getFenceCenterlineFrameAt,
  getFenceCenterlineLength,
  sampleFenceCenterline,
} from './systems/fence/fence-centerline'
export type {
  FenceFeatureData,
  FenceWithFeatures,
  ResolvedFenceFeature,
} from './systems/fence/fence-features'
export {
  canPlaceFenceFeature,
  fenceFeatureData,
  fenceFeaturePlacementIssue,
  fenceWithFeatures,
  getFenceGateLeaves,
  isFenceFeatureNode,
  projectPointToFence,
  resolveFenceFeatures,
} from './systems/fence/fence-features'
export type { FenceSpanMode } from './systems/fence/fence-spline'
export {
  getFenceControlHandle,
  getFenceSpanMode,
  getFenceSplineFrameAt,
  getFenceSplineLength,
  getTwoPointFenceCurveTangents,
  isSplineFence,
  sampleFenceSpline,
} from './systems/fence/fence-spline'
export {
  FENCE_PIECE_LIMITS,
  fenceBlockSegments,
  layoutGuardFence,
} from './systems/fence/guard-layout'
export {
  authorStairOpeningPatches,
  openingShapeCuts,
  openingShapeSides,
  openingStands,
  planOwnedFloorOpenings,
  surfaceHoleOwner,
} from './systems/owned-floor-openings'
export {
  type AutoDownspoutPlacement,
  type AutomaticDownspoutInput,
  planAutomaticDownspouts,
  resolveAutomaticDownspoutLength,
} from './systems/roof/automatic-downspout'
export {
  computeGutterMitres,
  type GutterMitres,
  NO_MITRES as NO_GUTTER_MITRES,
  prescribedLeanToMitres,
} from './systems/roof/gutter-mitres'
export {
  computeSharedEaveY,
  resolveGutterFrameEaveY,
} from './systems/roof/gutter-run'
export * from './systems/roof/outlet-lookup'
export * from './systems/roof/profile-geometry'
export {
  drainageFeature,
  isDrain,
  roofFamily,
  roofRelations,
  settleRoofRelations,
} from './systems/roof/relationships'
export { resolveRoofElevation } from './systems/roof/roof-elevation'
export { roofElevationRule } from './systems/roof/roof-elevation-rule'
export {
  fitRoofFootprint,
  outdoorRoomRoofOutline,
  type RoofFootprintTarget,
  type RoofOutlineEdge,
  resolveOutdoorRoomRoofFootprintOnLevel,
  resolveRoomRoofFootprint,
  resolveRoomRoofFootprintOnLevel,
} from './systems/roof/roof-footprint'
export {
  resolveRoofWallTopElevation,
  roofBearingTop,
  roofPlateOver,
} from './systems/roof/roof-plate'
export {
  canopyReconciliation,
  previewDefaultGutterRefresh,
  segmentReconciliation,
} from './systems/roof/roof-reconciliation'
export { floorOpeningCuts } from './systems/shaft-openings'
export {
  clampSlabElevationForWalls,
  computeWallSlabSupport,
  getSlabElevationUpperBound,
  resolveWallFaceBottom,
  type SlabElevationClamp,
  type WallSlabSupport,
} from './systems/slab/slab-support'
export { stairBaseElevation } from './systems/stair/stair-base-elevation'
export {
  measureStairHeadroom,
  resolveStairWalkingSurfaces,
  type StairBodySurface,
  type StairWalkingSurface,
  stairClearanceOpening,
} from './systems/stair/stair-clearance'
export {
  resolveArcStairConstruction,
  resolveStairArcLayout,
  resolveStraightStairConstruction,
  type StairArcConstructionPiece,
  type StairArcStep,
  type StairConstructionPiece,
  stairArcSliceCount,
  stairConstructionError,
  stairSegmentConstructionError,
} from './systems/stair/stair-construction'
export {
  measureStairDetail,
  STAIR_DETAIL_SURFACE_BUDGET,
  stairSegmentDetailError,
} from './systems/stair/stair-detail-budget'
export {
  createDefaultStairSegment,
  createStairFlightFromStair,
  type StairFlightOverrides,
} from './systems/stair/stair-flight'
export {
  computeStairSegmentFloorStackTransforms,
  getStairFloorPlacedFootprints,
  getStairSegmentFloorPlacedFootprints,
} from './systems/stair/stair-floor-footprints'
export {
  computeSegmentTransforms,
  rotateXZ,
  type StairFootprintAABB,
  stairDeckLevelId,
  stairFootprintAABB,
} from './systems/stair/stair-footprint'
export { resolveStairArcDimensions } from './systems/stair/stair-layout'
export {
  changedStairOpeningOwners,
  syncAutoStairOpenings,
} from './systems/stair/stair-opening-sync'
export { StairOpeningSystem } from './systems/stair/stair-opening-system'
export {
  planStairPreset,
  proposeStairLayouts,
  type StairLayoutPreset,
  type StairPresetOptions,
} from './systems/stair/stair-presets'
export {
  resolveStairHandrailPaths,
  resolveStairRailPaths,
  resolveStairWalkInside,
  type StairRailPath,
} from './systems/stair/stair-rail-path'
export { resolveStairTotalRise, syncStairRises } from './systems/stair/stair-rise'
export { planStairFlightHeightEdit, planStairRiseEdit } from './systems/stair/stair-rise-edit'
export {
  stairClimbsToNoStorey,
  stairHasNoRise,
  stairReachesStoreyAbove,
} from './systems/stair/stair-rise-query'
export {
  createSizedStairFlight,
  DEFAULT_STAIR_DESIGN_TARGETS,
  fitStairToRise,
  measureStair,
  planStairCreation,
  planStairSizing,
  planStairSizingEdit,
  type StairDiagnostic,
} from './systems/stair/stair-sizing'
export {
  autoStairStringerCount,
  DEFAULT_STAIR_NOSING,
  formatStairInches,
  inferStairStructure,
  type ResolvedStairConstruction,
  type ResolvedStairStructure,
  resolveStairConstruction,
  resolveStairStringerLayout,
  resolveStairStructure,
  STAIR_CODE,
  STAIR_HOUSING_DEPTH,
  STAIR_LANDING_JOIST,
  STAIR_LANDING_JOIST_SPACING,
  STAIR_LANDING_POST,
  STAIR_RISER_THICKNESS,
  STAIR_STEEL_STRINGER,
  STAIR_STRINGER_STOCK,
  STAIR_TREAD_STOCK,
  type StairFrameBox,
  type StairStringerBand,
  type StairStringerCut,
  type StairStringerFlight,
  type StairStringerLayout,
  type StairStringerSlice,
  type StairStructureHost,
  type StairStructureIssue,
  stairIsExterior,
  stairLandingFrame,
  stairStringerCut,
  stairStringerEdges,
  stairStringerFlight,
  stairStringerSlices,
  stairStructureConstruction,
  stairStructureConstructionOf,
  stairStructureDiagnostics,
} from './systems/stair/stair-structure'
export { planStairSweepEdit } from './systems/stair/stair-sweep-edit'
export {
  resolveStairWalkingPaths,
  type StairWalkingPoint,
} from './systems/stair/stair-walking-line'
export {
  resolveStairWinder,
  resolveStairWinderFootprint,
  resolveWinderStairConstruction,
  type StairWinderConstructionPiece,
  type StairWinderLayout,
  type StairWinderPoint,
} from './systems/stair/stair-winder'
export { settleStructuralRelations, structuralRelations } from './systems/structural-relations'
export {
  clearLevelMiterCache,
  getCachedLevelMiters,
  sameMiterInputs,
} from './systems/wall/level-miter-cache'
export {
  assemblyLayerSlotKey,
  assemblyThickness,
  BRICK_AIR_SPACE,
  BRICK_VENEER,
  CMU_8_ACTUAL,
  calculateLevelLayerMiters,
  type ExposedStructure,
  FIBER_CEMENT,
  FURRING_1X,
  GYPSUM_FIVE_EIGHTHS,
  GYPSUM_HALF,
  GYPSUM_SHEATHING,
  getWallAssemblyPreset,
  getWallLayerPolylines,
  isExteriorWallAssembly,
  isLegacyWallAssembly,
  isWallCladdingProduct,
  LGS_STUD_350,
  LGS_STUD_550,
  LGS_STUD_800,
  parseWallTypes,
  projectWallTypes,
  type ResolvedWallAssembly,
  resolveWallAssembly,
  resolveWallExteriorSide,
  SIDING_LAP,
  STONE_VENEER_UNVERIFIED,
  STUCCO_3_COAT,
  STUD_2X4,
  STUD_2X6,
  STUD_2X8,
  STUD_SPACING_16,
  STUD_SPACING_24,
  WALL_ASSEMBLY_PRESETS,
  WALL_FINISH_LIBRARY_REF,
  WALL_TYPE_CORES,
  type WallAssemblyLayer,
  type WallAssemblyLayerRole,
  type WallAssemblyPreset,
  type WallLayerMiterData,
  type WallLayerPolyline,
  type WallTypeCore,
  WSP_SHEATHING,
  wallAssemblyExposedStructure,
  wallAssemblyExteriorFinish,
  wallAssemblyFaceFinish,
  wallAssemblyFinishRef,
  wallAssemblyFraming,
  wallAssemblyFromLegacy,
  wallAssemblyPatch,
  wallAssemblyToLegacy,
  wallAssemblyUnverifiedNote,
  wallCladdingProducts,
  wallLayerBoundaryOffsets,
  wallTypeAssembly,
  wallTypeCoreOf,
} from './systems/wall/wall-assembly'
export { initializeWallLayout } from './systems/wall/wall-authoring'
export {
  constrainWallCurveOffsetToAvoidIntersections,
  getClampedWallCurveOffset,
  getMaxWallCurveOffset,
  getWallArcData,
  getWallChordFractionAt,
  getWallChordFrame,
  getWallCurveFrameAt,
  getWallCurveLength,
  getWallCurveStationAtPoint,
  getWallMidpointHandlePoint,
  getWallStationAtChordFraction,
  getWallStraightSnapOffset,
  getWallSurfacePolygon,
  isCurvedWall,
  normalizeWallCurveOffset,
  sampleWallCenterline,
} from './systems/wall/wall-curve'
export {
  buildWallFinishLayout,
  getWallLevelZones,
  getWallZoneSpans,
  parseWallPaintRole,
  resolveWallFaceChain,
  resolveWallFinish,
  type WallFaceChainFinish,
  type WallFinishHit,
  type WallFinishLayout,
  type WallFinishSpan,
  type WallPaintRole,
  type WallZoneSpan,
  wallFinishMaterialIndex,
  wallRegionRole,
  wallRoomFaceRole,
  wallRoomFinishRole,
  zoneHasWallFinish,
} from './systems/wall/wall-finish'
export { followWallEdits, tapOnMovedWall } from './systems/wall/wall-follow'
export {
  DEFAULT_WALL_HEIGHT,
  DEFAULT_WALL_THICKNESS,
  getWallJunctionClosing,
  getWallPlanFootprint,
  getWallThickness,
} from './systems/wall/wall-footprint'
export {
  buildWallJustificationPatch,
  faceOnLine,
  getWallBodyCenterOffset,
  getWallBodyLine,
  getWallFaceAtLocalPoint,
  getWallFaceLine,
  getWallFaceOffsets,
  getWallLocalFaceZ,
  getWallMountedItemZ,
  justificationForFaceOnLine,
  planWallJustification,
  reverseWallDirection,
  type WallFaceOffsets,
  type WallJustification,
} from './systems/wall/wall-frame'
export {
  applyWallJoinPatch,
  planWallJoinEdit,
  type WallJoinEdit,
  type WallJoinPatch,
} from './systems/wall/wall-join-edit'
export {
  calculateWallMiters,
  deriveWallLinks,
  encodeWallJunctions,
  readWallJoins,
  type WallJoinIndex,
  type WallJoinMiters,
  type WallLinks,
} from './systems/wall/wall-joins'
export {
  getWallLayerBands,
  type WallLayerBand,
  type WallLayerBands,
} from './systems/wall/wall-layer-bands'
export { planWallMerge, reversedWallChildPatch } from './systems/wall/wall-merge'
export {
  calculateLevelMiters,
  getAdjacentWallIds,
  getWallMiterBoundaryPoints,
  junctionAtEnd,
  miterAtEnd,
  type Point2D,
  pointToKey,
  type WallIntersection,
  type WallMiterBoundaryPoints,
  type WallMiterData,
  wallEndKey,
} from './systems/wall/wall-mitering'
export {
  constrainWallMoveDeltaToAxis,
  getLinkedWallUpdates,
  getPerpendicularWallMoveAxis,
  getPlannedLinkedWallUpdates,
  planAttachedWallUpdates,
  planWallMoveJunctions,
  type WallMoveAxis,
  type WallMoveBridgePlan,
  type WallMoveJunctionPlan,
  type WallMoveLinkedWallTargetPlan,
  type WallPlanPoint,
} from './systems/wall/wall-move'
export {
  planWallDivision,
  planWallDivisions,
  planWallRectangle,
  wallRectangleCorners,
} from './systems/wall/wall-operations'
export { plannedWallIds, planWallPaint } from './systems/wall/wall-paint-plan'
export { roomSideFaces } from './systems/wall/wall-room-sides'
export { wallDoorStepRuns } from './systems/wall/wall-step-openings'
export {
  clampWallEndHeightOffset,
  hasOwnShape,
  highestWallTop,
  lowestWallTop,
  MIN_WALL_END_HEIGHT,
  MIN_WALL_HEIGHT,
  releaseTop,
  resolveWallEffectiveHeight,
  resolveWallTop,
  resolveWallTopLine,
  type WallTopLine,
  wallFollowsStorey,
  wallOpeningCentres,
  wallTopAt,
  wallTopIsLevel,
  wallTopPiece,
} from './systems/wall/wall-top'
export {
  resolveWallTopProfile,
  type WallTopProfile,
  wallRunFootprint,
  wallsBelow,
  wallTopProfileIn,
} from './systems/wall/wall-top-profile'
export {
  findOpenWallEnds,
  openWallEnds,
  planJoinOpenWallEnd,
  planSeparatorInsertion,
  planWallEndRejoins,
  planWallInsertion,
  planWallSplitAtPoint,
  uncoveredWallSegments,
  type WallInsertionPlan,
  type WallJoinResult,
  type WallTopologyChanges,
  wallAttachmentSpan,
  wallSegmentsCoverSegment,
} from './systems/wall/wall-topology'
export { subtractTrimSpans, wallTrimPatch, wallTrimRanges } from './systems/wall/wall-trim'
export {
  type LouverNode,
  louverFrame,
  louverLayout,
  louverMemberWidth,
  louverSpacing,
} from './systems/window/louver-layout'
export {
  isToolKey,
  keyLabel,
  keyTurn,
  TUNING,
  type TuningKey,
  WALL_SNAP_DISTANCE_M,
} from './tuning'
export type { SceneGraph } from './utils/clone-scene-graph'
export {
  cloneLevelSubtree,
  cloneSceneGraph,
  forkSceneGraph,
  freshCopyId,
  hasUndeclaredLink,
  neededNodes,
  remapElementReferences,
} from './utils/clone-scene-graph'
export * from './utils/measurement-format'
export {
  computeSceneBounds3D,
  computeSceneBoundsXZ,
  type SceneBounds3D,
  type SceneBoundsXZ,
  sceneMaxOrbitDistance,
} from './utils/scene-bounds'
export { areSavedValuesEqual, areSemanticValuesEqual } from './utils/semantic-equal'
export { isObject } from './utils/types'
export {
  checkOpeningWithinWall,
  formatOpeningBoundsIssue,
  OPENING_BOUNDS_TOLERANCE,
  type OpeningBoundsIssue,
} from './validation/opening-bounds'
export {
  type BuildStats,
  type ParsedBuildJson,
  type SchemaIssue,
  type ValidateBuildJsonResult,
  type ValidationIssue,
  type ValidationSeverity,
  validateBuildJson,
} from './validation/validate-build-json'
