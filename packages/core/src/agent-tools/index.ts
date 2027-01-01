import { addObjectTool, getSourceTool } from './add-object'
import { addShelfTool } from './add-shelf'
import { searchAssetsTool, viewAssetsTool } from './assets'
import { authorSceneTool } from './author-scene'
import { runBatchTool } from './batch'
import { setCheckpointTool } from './checkpoints'
import { clearSceneTool } from './clear-scene'
import { editCollectionTool, listCollectionsTool } from './collections'
import { addColumnTool } from './columns'
import type { AgentToolContract } from './contract'
import { addCornerWindowTool } from './corner-window'
import { createRoomTool } from './create-room'
import { createRoomsTool } from './create-rooms'
import { designBriefTool } from './design-brief'
import { placeDesignTool, validateDesignTool } from './designs'
import { addDormerTool } from './dormers'
import { dressRoomTool } from './dress-room'
import { addFenceTool } from './fences'
import { findByTypeTool } from './find-by-type'
import { setFinishScriptTool } from './finish-script'
import { furnishRoomTool } from './furnish-room'
import { addHedgeTool } from './hedge'
import {
  addLevelTool,
  detachLevelInstanceTool,
  duplicateLevelTool,
  getLevelSummaryTool,
  getWallsTool,
  getZonesTool,
  listLevelsTool,
  setGroundLevelTool,
} from './levels'
import { lightingFactsTool } from './lighting-facts'
import { mergeWindowsTool } from './merge-windows'
import { arrayNodesTool, duplicateNodeTool, mirrorNodesTool, moveNodeTool } from './move-duplicate'
import { deleteNodeTool, getNodeTool } from './nodes'
import { paintTool } from './paint'
import { placeInRoomTool } from './place-in-room'
import { placeItemsTool } from './place-items'
import { addPlantingTool } from './planting'
import { queryBimTool } from './query-bim'
import { addRampTool } from './ramp'
import { removeLevelTool } from './remove-level'
import { reorderLevelTool } from './reorder-level'
import { addRockTool } from './rock'
import { addRoofElementTool } from './roof-elements'
import { createRoofTool, moveRoofsToRoofLevelTool } from './roofs'
import { ROOM_TOOL_CONTRACTS } from './room-structure'
import { searchMaterialsTool } from './search-materials'
import { getSiteTool, placeBuildingTool } from './site'
import { addSiteSurfaceTool, addStepsTool } from './site-works'
import { createStairTool, fitStairTool, measureStairTool } from './stairs'
import {
  addStepsToGroundTool,
  addTerracesTool,
  gradeAlongLineTool,
  seatHouseTool,
  setTerrainPlaneTool,
} from './terraforming'
import {
  addTerrainBreakTool,
  carveTerrainPadTool,
  describeTerrainUnderHouseTool,
  gradeAroundHouseTool,
  readSiteTerrainTool,
  readTerrainContoursTool,
  sampleTerrainLineTool,
  shapeSiteTerrainTool,
} from './terrain'
import { readTerrainFactsTool } from './terrain-facts'
import { setSiteLotTool, setSiteWaterTool } from './terrain-lot-water'
import { addTreeTool } from './tree'
import { UNIT_TOOL_CONTRACTS } from './units'
import { updateNodeTool } from './update-node'
import { verifySceneTool } from './verify-scene'
import { viewSceneTool } from './view-scene'
import { addDoorTool, addWindowTool, reviewOpeningsTool } from './wall-openings'
import { setWallTrimTool } from './wall-trim'
import { addWallTool, setWallTypeTool } from './walls'

export * from './achieved'
export * from './acknowledge'
export * from './add-object'
export * from './add-shelf'
export * from './assets'
export * from './author-scene'
export * from './clear-scene'
export * from './collections'
export * from './columns'
export * from './contract'
export * from './corner-window'
export * from './create-room'
export * from './create-rooms'
export * from './dormers'
export * from './dress-room'
export * from './fences'
export * from './find-by-type'
export * from './finish-script'
export * from './furnish-room'
export * from './get-room-blueprint'
export * from './hedge'
export * from './hosted-services'
export * from './levels'
export * from './lighting-facts'
export * from './measurement'
export * from './merge-windows'
export * from './move-duplicate'
export { NodeId } from './node-id'
export * from './nodes'
export * from './notation-inventory'
export * from './paint'
export * from './place-items'
export * from './planting'
export * from './project-files'
export * from './query-bim'
export * from './refusal'
export * from './remove-level'
export * from './reorder-level'
export * from './retired'
export * from './rock'
export * from './roof-elements'
export * from './roofs'
export * from './room-structure'
export * from './run-scene-program'
export * from './search-materials'
export * from './site'
export * from './site-works'
export { CATALOG_SOURCE, OTHER_SOURCES, OUTSIDE_SOURCES } from './sources'
export * from './stairs'
export * from './tree'
export * from './units'
export * from './update-node'
export * from './verify-scene'
export * from './view-scene'
export * from './wall-openings'
export * from './wall-trim'
export * from './walls'
export * from './write-target'

/**
 * Tools defined once for every agent surface — the MCP server and the hosted AI chat register
 * each from this contract (name, description, input schema), and a parity test fails when a
 * surface drifts. See wiki/architecture/agent-surfaces.md.
 */
export const AGENT_TOOL_CONTRACTS = [
  addDormerTool,
  addRoofElementTool,
  addColumnTool,
  measureStairTool,
  reviewOpeningsTool,
  fitStairTool,
  viewSceneTool,
  addDoorTool,
  addWindowTool,
  listLevelsTool,
  getNodeTool,
  getLevelSummaryTool,
  getWallsTool,
  getZonesTool,
  duplicateLevelTool,
  detachLevelInstanceTool,
  verifySceneTool,
  setCheckpointTool,
  designBriefTool,
  placeDesignTool,
  validateDesignTool,
  addWallTool,
  setWallTypeTool,
  setWallTrimTool,
  dressRoomTool,
  addFenceTool,
  addHedgeTool,
  addPlantingTool,
  addTreeTool,
  addRockTool,
  addSiteSurfaceTool,
  addStepsTool,
  addCornerWindowTool,
  mergeWindowsTool,
  addLevelTool,
  setGroundLevelTool,
  placeItemsTool,
  createStairTool,
  createRoofTool,
  moveRoofsToRoofLevelTool,
  deleteNodeTool,
  moveNodeTool,
  duplicateNodeTool,
  mirrorNodesTool,
  arrayNodesTool,
  addObjectTool,
  authorSceneTool,
  setFinishScriptTool,
  getSourceTool,
  findByTypeTool,
  queryBimTool,
  editCollectionTool,
  listCollectionsTool,
  clearSceneTool,
  createRoomTool,
  createRoomsTool,
  furnishRoomTool,
  paintTool,
  placeInRoomTool,
  searchAssetsTool,
  viewAssetsTool,
  searchMaterialsTool,
  getSiteTool,
  lightingFactsTool,
  placeBuildingTool,
  setSiteLotTool,
  setSiteWaterTool,
  addRampTool,
  addTerrainBreakTool,
  readSiteTerrainTool,
  sampleTerrainLineTool,
  readTerrainContoursTool,
  shapeSiteTerrainTool,
  carveTerrainPadTool,
  gradeAroundHouseTool,
  describeTerrainUnderHouseTool,
  readTerrainFactsTool,
  seatHouseTool,
  setTerrainPlaneTool,
  gradeAlongLineTool,
  addStepsToGroundTool,
  addTerracesTool,
  ...ROOM_TOOL_CONTRACTS,
  ...UNIT_TOOL_CONTRACTS,
  runBatchTool,
  updateNodeTool,
  addShelfTool,
  removeLevelTool,
  reorderLevelTool,
] as const satisfies readonly AgentToolContract[]

export { BATCHABLE_TOOLS, INDEPENDENT_BATCH_TOOLS, runBatchTool } from './batch'
export { setCheckpointTool } from './checkpoints'
export * from './design-brief'
export { placeDesignTool, validateDesignTool } from './designs'
export { straightenFacadePhotoTool } from './photo-elevation'
export { placeInRoomTool } from './place-in-room'
export * from './ramp'
export { createRoofTool } from './roofs'
export {
  addStepsToGroundTool,
  addTerracesOutput,
  addTerracesTool,
  gradeAlongLineOutput,
  gradeAlongLineTool,
  SEAT_STRATEGIES,
  seatHouseOutput,
  seatHouseTool,
  setTerrainPlaneTool,
  stepsToGroundOutput,
  terrainPlaneOutput,
} from './terraforming'
export {
  addTerrainBreakTool,
  carveTerrainPadTool,
  describeTerrainUnderHouseTool,
  GRADE_AROUND_HOUSE_LIMITS,
  gradeAroundHouseOutput,
  gradeAroundHouseTool,
  readSiteTerrainTool,
  readTerrainContoursTool,
  sampleTerrainLineTool,
  shapeSiteTerrainTool,
  shapeTerrainOutput,
  siteTerrainOutput,
  terrainBreakOutput,
  terrainContoursOutput,
  terrainLineOutput,
  terrainPadOutput,
  terrainUnderHouseOutput,
} from './terrain'
export { readTerrainFactsTool, terrainFactsOutput } from './terrain-facts'
export {
  setSiteLotTool,
  setSiteWaterTool,
  siteLotOutput,
  siteWaterOutput,
} from './terrain-lot-water'
