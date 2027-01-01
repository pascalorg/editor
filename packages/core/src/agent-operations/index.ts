import { AGENT_TOOL_CONTRACTS, BATCHABLE_TOOLS } from '../agent-tools'
import { inOneGo } from '../lib/steps'
import { addColumn } from './add-column'
import { addDormer } from './add-dormer'
import { addFence } from './add-fence'
import { addLevel } from './add-level'
import { addObjectInBatch } from './add-object'
import { addRoofElement } from './add-roof-element'
import { addShelf } from './add-shelf'
import { addWall } from './add-wall'
import { viewAssets } from './asset-views'
import { createBatchSteps } from './batch'
import { addCornerWindow } from './corner-window'
import { createRoof } from './create-roof'
import { createRoom } from './create-room'
import { createRooms } from './create-rooms'
import { createStair } from './create-stair'
import { deleteNode } from './delete-node'
import { designBrief, gatedByBrief } from './design-brief'
import { placeDesign, validateDesignOperation } from './designs'
import { dressRoom } from './dress-room'
import { detachLevelInstance, duplicateLevel } from './duplicate-level'
import { duplicateNode } from './duplicate-node'
import { findByType } from './find-by-type'
import { furnishRoom } from './furnish-room'
import { getNode } from './get-node'
import { addHedge } from './hedge'
import { getLevelSummary, getWalls, getZones } from './level-reads'
import { lightingFacts } from './lighting-facts'
import { keepingLinkedLevels } from './linked-level-guard'
import { listLevels } from './list-levels'
import { mergeWindowsOperation } from './merge-windows'
import { arrayNodes, mirrorNodes } from './move-duplicate'
import { moveNode } from './move-node'
import { moveRoofsToRoofLevel } from './move-roofs'
import { paint } from './paint'
import { placeInRoom } from './place-in-room'
import { placeItems } from './place-items'
import { addPlanting } from './planting'
import { queryBim } from './query-bim'
import { addRamp } from './ramp'
import { removeLevel } from './remove-level'
import { reorderLevel } from './reorder-level'
import { reviewOpenings } from './review-openings'
import { addRock } from './rock'
import { ROOM_OPERATIONS } from './room-structure'
import { searchAssets } from './search-assets'
import { searchMaterials } from './search-materials'
import { setCheckpoint } from './set-checkpoint'
import { setGroundLevel } from './set-ground-level'
import { setSiteLot } from './set-site-lot'
import { getSite, placeBuilding } from './site'
import { addSiteSurface, addSteps } from './site-works'
import { fitStair, measureStairOperation } from './stairs'
import { addTerraces } from './terraces'
import { readTerrainFacts, setTerrainPlane } from './terraforming'
import { readSiteTerrain, readTerrainContours, sampleTerrainLine } from './terrain'
import { addTerrainBreak } from './terrain-break'
import { gradeAroundHouse } from './terrain-grade-house'
import { gradeAlongLine } from './terrain-grade-line'
import { describeTerrainUnderHouse } from './terrain-house'
import { carveTerrainPad } from './terrain-pad'
import { shapeSiteTerrain } from './terrain-sculpt'
import { seatHouse } from './terrain-seat-house'
import { addStepsToGround } from './terrain-steps'
import { keepingTerrainVersion } from './terrain-version-guard'
import { setSiteWater } from './terrain-water'
import { addTree } from './tree'
import type { AgentOperation, AgentOperationSteps, AgentOperations } from './types'
import { createUnit, listUnits, setUnitMembers } from './units'
import { updateNode } from './update-node'
import { verifyScene, verifySceneSteps } from './verify-scene'
import { addDoorInBatch, addWindowInBatch } from './wall-opening'
import { setWallTrim } from './wall-skirting'
import { setWallType } from './wall-type'
import './robot-checks'
import './rock-checks'
import './room-checks'
import './geometry-perf-checks'
import './detached-structure-check'
import './lighting-checks'
import './linked-level-checks'
import './material-checks'
import './near-coplanar-check'
import './room-pbr-checks'
import './texture-budget'
import './unreachable-rooms-check'
import './usage-checks'

export { inOneGo, type Steps } from '../lib/steps'
export * from '../services/door-clearance'
export * from '../services/layout-clearance'
// The door check that reads an item's real shape, not the plain one of door-clearance.
export { findBlockedDoors } from '../services/layout-clearance'
export * from '../services/plan-geometry'
export * from './achieved'
export * from './add-column'
export * from './add-dormer'
export * from './add-fence'
export * from './add-level'
export * from './add-object'
export * from './add-roof-element'
export * from './add-wall'
export * from './apply-changes'
export * from './apply-outcome'
export * from './asset-catalog'
export * from './author-scene'
export * from './author-scene-checks'
export * from './authored-scene-merge'
export * from './catalog-asset'
export * from './collections'
export * from './corner-window'
export * from './create-roof'
export { type CreateRoomInput, createRoom, edgeProjection } from './create-room'
export * from './create-rooms'
export * from './create-stair'
export * from './delete-node'
export * from './design-brief'
export * from './designs'
export * from './detached-structure-check'
export * from './dress-room'
export * from './duplicate-level'
export * from './duplicate-node'
export * from './find-by-type'
export * from './finish-script'
export * from './floor-object-observations'
export * from './furnish-room'
export * from './geometry-perf-checks'
export * from './get-node'
export * from './hedge'
export * from './hosted-services'
export * from './level-height-fill'
export * from './level-reads'
export * from './level-target'
export * from './lighting-checks'
export {
  linkedHostRefusal,
  linkedWriteRefusal,
  refuseLinkedLevelChanges,
} from './linked-level-guard'
export * from './list-levels'
export * from './material-checks'
export { guardSoftSlots } from './material-guards'
export * from './material-preset'
export * from './material-refs'
export * from './merge-windows'
export * from './move-duplicate'
export * from './move-node'
export * from './move-plan'
export * from './move-roofs'
export * from './near-coplanar-check'
export * from './node-identity'
export * from './node-patch'
export * from './paint'
export * from './place-items'
export * from './planting'
export * from './point-context'
export * from './project-files'
export * from './ramp'
export * from './rock'
export * from './roof-writes'
export * from './room-ceiling-script'
export { ROOM_CHECK_CODES } from './room-checks'
export * from './room-floor-script'
export {
  type IsolatedRoomInfo,
  isolatedZoneHiddenIds,
  ROOM_ISOLATION_MARGIN_M,
  resolveContainingZoneId,
  resolveIsolatedRoom,
} from './room-isolation'
export {
  PBR_CHECK_CODES,
  type PbrCheckCode,
  type PbrCheckIssue,
  roomPbrCheckIssues,
} from './room-pbr-checks'
export { type RoomReading, readRooms, roomIssueScope } from './room-readings'
export * from './room-structure'
export { type SceneLightCost, sceneLightCost } from './scene-light-cost'
export * from './scene-loss'
export * from './scene-materials'
export * from './scene-measure'
export * from './scene-queries'
export * from './scene-view'
export * from './search-assets'
export * from './search-materials'
export * from './set-site-lot'
export * from './site'
export * from './site-works'
export * from './slab-surface-script'
export * from './spawn'
export * from './stairs'
export * from './terraces'
export {
  groundUnder,
  readTerrainFacts,
  requireNearLot,
  requireSampleBudget,
  round,
  seatLevel,
  setTerrainPlane,
} from './terraforming'
export {
  footprintOf,
  groundOf,
  parseInput,
  pointOf,
  polygonEdges,
  readSiteTerrain,
  readTerrainContours,
  sampleTerrainLine,
  samplingOf,
} from './terrain'
export * from './terrain-break'
export * from './terrain-break-facts'
export {
  areaBounds,
  depthInsideArea,
  distanceToPolygonEdge,
  editingField,
  type FieldSample,
  fieldSamplesIn,
  insideArea,
  propertyOf,
  requireInsideProperty,
  type ShapingArea,
  shapingAreaOf,
  terrainWriteOutcome,
} from './terrain-editing'
export { type TerrainFactsOptions, terrainFacts } from './terrain-facts'
export { sillOf } from './terrain-facts-reading'
export {
  type DoorGroundFacts,
  type HouseGroundFacts,
  type RampGroundFacts,
  type StepsGroundFacts,
  type SurfaceGroundFacts,
  TERRAIN_FACT_LIMITS,
  type TerrainFacts,
  type TerrainFinding,
  type TerrainSection,
  type WallGroundFacts,
} from './terrain-facts-types'
export { type GradeExtras, gradeAroundHouse, gradeHouse } from './terrain-grade-house'
export { gradeAlongLine } from './terrain-grade-line'
export { type GradeInput, gradeWallsOf } from './terrain-grade-pads'
export { describeTerrainUnderHouse, houseOutline } from './terrain-house'
export { carveTerrainPad } from './terrain-pad'
export { shapeSiteTerrain } from './terrain-sculpt'
export { SEAT_DEFAULTS, type SeatInput, seatedFacts, seatHouse } from './terrain-seat-house'
export { addStepsToGround, edgeFacing, resolveFlights, STEP } from './terrain-steps'
export * from './terrain-version-guard'
export { setSiteWater } from './terrain-water'
export * from './texture-budget'
export { guardTransversalHosts, type TransversalPolicy } from './transversal-host'
export * from './tree'
export * from './types'
export * from './unguarded-drop-observations'
export * from './units'
export * from './verify-scene'
export * from './wall-face-regions'
export * from './wall-face-script'
export * from './wall-object-observations'
export * from './wall-opening'
export * from './wall-skirting'
export * from './wall-type'

const OPERATIONS = {
  add_dormer: addDormer,
  add_roof_element: addRoofElement,
  measure_stair: measureStairOperation,
  fit_stair: fitStair,
  list_levels: listLevels,
  get_node: getNode,
  query_bim: queryBim,
  get_level_summary: getLevelSummary,
  get_walls: getWalls,
  get_zones: getZones,
  duplicate_level: duplicateLevel,
  detach_level_instance: detachLevelInstance,
  set_ground_level: setGroundLevel,
  verify_scene: verifyScene,
  validate_design: validateDesignOperation,
  place_design: gatedByBrief('place_design', placeDesign),
  set_checkpoint: setCheckpoint,
  design_brief: designBrief,
  add_wall: addWall,
  set_wall_type: setWallType,
  set_wall_trim: setWallTrim,
  dress_room: dressRoom,
  add_fence: addFence,
  add_hedge: addHedge,
  add_planting: addPlanting,
  add_tree: addTree,
  add_rock: addRock,
  add_site_surface: addSiteSurface,
  add_steps: addSteps,
  add_corner_window: addCornerWindow,
  merge_windows: mergeWindowsOperation,
  add_level: addLevel,
  create_stair: createStair,
  add_column: addColumn,
  create_roof: createRoof,
  move_roofs_to_roof_level: moveRoofsToRoofLevel,
  place_items: gatedByBrief('place_items', placeItems),
  delete_node: deleteNode,
  move_node: moveNode,
  duplicate_node: duplicateNode,
  mirror_nodes: mirrorNodes,
  array_nodes: arrayNodes,
  find_by_type: findByType,
  review_openings: reviewOpenings,
  create_room: createRoom,
  create_rooms: createRooms,
  furnish_room: gatedByBrief('furnish_room', furnishRoom),
  paint,
  place_in_room: gatedByBrief('place_in_room', placeInRoom),
  search_assets: searchAssets,
  view_assets: viewAssets,
  search_materials: searchMaterials,
  get_site: getSite,
  lighting_facts: lightingFacts,
  place_building: placeBuilding,
  set_site_lot: setSiteLot,
  set_site_water: setSiteWater,
  add_ramp: addRamp,
  add_terrain_break: addTerrainBreak,
  read_site_terrain: readSiteTerrain,
  sample_terrain_line: sampleTerrainLine,
  read_terrain_contours: readTerrainContours,
  shape_site_terrain: shapeSiteTerrain,
  carve_terrain_pad: carveTerrainPad,
  grade_around_house: gradeAroundHouse,
  describe_terrain_under_house: describeTerrainUnderHouse,
  read_terrain_facts: readTerrainFacts,
  seat_house: seatHouse,
  set_terrain_plane: setTerrainPlane,
  grade_along_line: gradeAlongLine,
  add_steps_to_ground: addStepsToGround,
  add_terraces: addTerraces,
  ...ROOM_OPERATIONS,
  create_unit: createUnit,
  set_unit_members: setUnitMembers,
  list_units: listUnits,
  update_node: updateNode,
  add_shelf: addShelf,
  remove_level: removeLevel,
  reorder_level: reorderLevel,
} as const

// Neither guard has anything to find in these: they make no ground, and nothing a level could hide.
const NOTHING_TO_GUARD = ['add_dormer', 'add_roof_element', 'add_hedge', 'add_planting'] as const
const SEE_TO_LINKED_LEVELS = [...NOTHING_TO_GUARD, 'duplicate_node', 'move_node'] as const
const SEE_TO_TERRAIN_VERSION = [...NOTHING_TO_GUARD, 'duplicate_node', 'move_node'] as const

const SINGLE_OPERATIONS = keepingLinkedLevels(
  keepingTerrainVersion(OPERATIONS, SEE_TO_TERRAIN_VERSION),
  SEE_TO_LINKED_LEVELS,
)

// add_object is no single operation: its host compiles the module first, so it exists here only as
// the batch's call, which places what the host built.
const BATCH_OPERATIONS = {
  ...SINGLE_OPERATIONS,
  add_object: addObjectInBatch,
  add_door: addDoorInBatch,
  add_window: addWindowInBatch,
}

export const BATCHED_OPERATIONS = Object.freeze(
  Object.fromEntries(BATCHABLE_TOOLS.map((name) => [name, BATCH_OPERATIONS[name]])) as Record<
    (typeof BATCHABLE_TOOLS)[number],
    AgentOperation<never>
  >,
)

const STEPPED_OPERATIONS = { verify_scene: verifySceneSteps }
const batchSteps = createBatchSteps(BATCHED_OPERATIONS, AGENT_TOOL_CONTRACTS, STEPPED_OPERATIONS)

/** Each shared agent tool's operation, by tool name: what every surface executes. */
export const AGENT_OPERATIONS = {
  ...SINGLE_OPERATIONS,
  run_batch: (nodes, input, context) => inOneGo(batchSteps(nodes, input, context)),
} as const satisfies AgentOperations

/**
 * The operations that take seconds on a large building, in steps, by tool name: a batch after each
 * of its calls, verify_scene after each of its checks. For a host that lets other work run between
 * the steps; each answers what its operation in `AGENT_OPERATIONS` answers.
 */
export const AGENT_OPERATION_STEPS: Readonly<Record<string, AgentOperationSteps<never>>> = {
  ...STEPPED_OPERATIONS,
  run_batch: batchSteps,
}

export { type AddShelfInput, addShelf } from './add-shelf'
export {
  type AssetViewFacts,
  type AssetViewIO,
  type AssetViewLoader,
  type AssetViewSubject,
  assetViewNeeds,
  createAssetViewLoader,
  createFetchAssetViewIO,
  readGlbSurfaces,
} from './asset-views'
export { addLiquidLineBeside, offsetPathHorizontal } from './liquid-line'
export { type PhotoFacePlan, planPhotoElevation } from './photo-elevation'
export { withoutPlannedFields } from './planned-fields'
export { recordMade } from './record-made'
export { type RemoveLevelInput, removeLevel } from './remove-level'
export { type ReorderLevelInput, reorderLevel } from './reorder-level'
export {
  EMPTY_SESSION,
  keepInSession,
  madeEntries,
  parseSessionRecord,
  type SessionKeep,
  type SessionRecord,
  startOfSession,
} from './scene-checkpoint'
export { type UpdateNodeInput, updateNode } from './update-node'
