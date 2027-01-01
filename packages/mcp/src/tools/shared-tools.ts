import type { McpServer } from '@modelcontextprotocol/server'
import {
  type AddObjectInput,
  AGENT_OPERATION_STEPS,
  AGENT_OPERATIONS,
  type AgentContext,
  type AgentHostRuntime,
  type AgentOperation,
  type AssetViewLoader,
  achievedChanges,
  applyAgentOutcome,
  assetViewNeeds,
  buildBatchObjects,
  createAssetViewLoader,
  createFetchAssetViewIO,
  furnishingRefusal,
  readCatalog,
  type SceneChanges,
  type Steps,
  startOfSession,
  writeCollections,
} from '@pascal-app/core/agent-operations'
import {
  type AgentToolAnnotations,
  type AgentToolContract,
  addCornerWindowTool,
  addDormerOutput,
  addDormerTool,
  addFenceTool,
  addHedgeTool,
  addLevelTool,
  addObjectTool,
  addPlantingTool,
  addRampTool,
  addRockTool,
  addRoofElementOutput,
  addRoofElementTool,
  addShelfTool,
  addSiteSurfaceTool,
  addStepsToGroundTool,
  addStepsTool,
  addTerracesOutput,
  addTerracesTool,
  addTerrainBreakTool,
  addTreeTool,
  addWallTool,
  arrayNodesOutput,
  arrayNodesTool,
  carveTerrainPadTool,
  createRoofTool,
  createRoomOutput,
  createRoomsOutput,
  createRoomsTool,
  createRoomTool,
  createStairTool,
  createUnitTool,
  type DesignBrief,
  deleteNodeTool,
  describeTerrainUnderHouseTool,
  designBriefTool,
  detachLevelInstanceTool,
  dressRoomTool,
  duplicateLevelTool,
  duplicateNodeOutput,
  duplicateNodeTool,
  findByTypeTool,
  fitStairTool,
  furnishRoomTool,
  getLevelSummaryTool,
  getNodeTool,
  getSiteTool,
  getWallsTool,
  getZonesTool,
  gradeAlongLineOutput,
  gradeAlongLineTool,
  gradeAroundHouseOutput,
  gradeAroundHouseTool,
  isAgentRefusal,
  lightingFactsTool,
  listLevelsTool,
  listUnitsTool,
  measureStairTool,
  mergeWindowsTool,
  mirrorNodesOutput,
  mirrorNodesTool,
  moveNodeOutput,
  moveNodeTool,
  moveRoofsToRoofLevelTool,
  paintTool,
  placeBuildingTool,
  placeDesignTool,
  placeInRoomTool,
  placeItemsTool,
  queryBimTool,
  ROOM_TOOL_CONTRACTS,
  readSiteTerrainTool,
  readTerrainContoursTool,
  readTerrainFactsTool,
  refuse,
  removeLevelTool,
  reorderLevelTool,
  reviewOpeningsTool,
  runBatchTool,
  sampleTerrainLineTool,
  searchAssetsTool,
  searchMaterialsTool,
  seatHouseOutput,
  seatHouseTool,
  setCheckpointTool,
  setGroundLevelTool,
  setSiteLotTool,
  setSiteWaterTool,
  setTerrainPlaneTool,
  setUnitMembersTool,
  setWallTrimTool,
  setWallTypeTool,
  shapeSiteTerrainTool,
  shapeTerrainOutput,
  siteLotOutput,
  siteTerrainOutput,
  siteWaterOutput,
  surfaceDescription,
  terrainBreakOutput,
  terrainContoursOutput,
  terrainFactsOutput,
  terrainLineOutput,
  terrainPadOutput,
  terrainPlaneOutput,
  terrainUnderHouseOutput,
  updateNodeTool,
  validateDesignTool,
  verifySceneModelResult,
  verifySceneTool,
  viewAssetsTool,
} from '@pascal-app/core/agent-tools'
import { DesignValidationSchema } from '@pascal-app/core/procedural-items'
import { untracked } from '@pascal-app/core/runtime'
import {
  type AnyNode,
  type AnyNodeId,
  type CompiledGeometryScript,
  MaterialSchema,
  SceneMaterial,
  UnitNode,
} from '@pascal-app/core/schema'
import { z } from 'zod'
import { asPlanned } from '../bridge/planned-patches'
import type { Patch } from '../bridge/scene-bridge'
import type { SceneOperations } from '../operations'
import {
  ADDITIVE_TOOL_ANNOTATIONS,
  DESTRUCTIVE_TOOL_ANNOTATIONS,
  READ_ONLY_TOOL_ANNOTATIONS,
} from './annotations'
import { type AssetCatalog, builtInCatalog } from './asset-catalog'
import { registerCollectionTools } from './collections'
import { refusalResult } from './errors'
import { liveSyncOutput, persistencePayload, publishLiveSceneSnapshot } from './live-sync'
import { inScene } from './scene-scope'
import { ROOM_TOOL_ANNOTATIONS, type RoomToolName, structureOutput } from './structure-tools'

// Tools the MCP and the hosted chat share whole: one contract, one core operation. The MCP only
// applies the operation's changes through its bridge and adds its own facts (scene, persistence).

/**
 * A tool the server runs as a core-style operation: parse with the contract, plan with the
 * operation, apply its changes through the bridge in one history step, answer with what the scene
 * then holds. `annotations` are the host's to choose from its own review of the operation; a
 * plugin contract's `annotations` are only its hints.
 */
export type OperationTool = {
  contract: AgentToolContract
  operation: AgentOperation
  annotations: AgentToolAnnotations
  outputSchema?: Record<string, z.ZodType>
  envelope?: (bridge: SceneOperations) => Record<string, unknown>
}

export type PlanReadingHosts = {
  /** Reads catalog pictures and surfaces before view_assets and paint. */
  assetViews?: AssetViewLoader
  /** Compiles one add_object module for a batch before the synchronous operations run. */
  buildObject?: (input: Omit<AddObjectInput, 'compiled'>) => Promise<CompiledGeometryScript>
  /**
   * Awaited between the steps of a call that takes seconds on a large building (after each call of
   * a run_batch, after each check of a verify_scene, author_scene's closing one included), so the
   * host's timers and I/O run meanwhile. Only for a host whose scene no other call can reach then
   * (a bridge of its own for each request): a batch is planned on the scene as its first call
   * found it and applied after its last. Without it these calls run uninterrupted.
   */
  betweenSteps?: () => Promise<void>
}

const defaultAssetViews = createAssetViewLoader(createFetchAssetViewIO())

type SharedTool = OperationTool & {
  annotations:
    | typeof READ_ONLY_TOOL_ANNOTATIONS
    | typeof ADDITIVE_TOOL_ANNOTATIONS
    | typeof DESTRUCTIVE_TOOL_ANNOTATIONS
}

const jsonObject = z.record(z.string(), z.unknown())

function refuseScripts(): never {
  refuse('scripts_unavailable', 'This Pascal server cannot run geometry scripts.')
}

/** What the scene holds after a mutating call (core achievedChanges). */
const achievedOutput = {
  achieved: z
    .object({
      created: z.record(z.string(), z.number()),
      updated: z.number(),
      deleted: z.record(z.string(), z.number()),
      unchanged: z.literal(true).optional(),
      lost: z
        .object({
          lights: z.object({ before: z.number(), after: z.number() }).optional(),
          switchedOff: z.array(z.string()).optional(),
          terrainTiles: z.number().optional(),
        })
        .optional(),
    })
    .optional(),
}

const levelRoleOutput = {
  levelId: z.string(),
  levelName: z.string().optional(),
  floorIndex: z.number(),
  role: z.string(),
  metadataRole: z.string().nullable(),
  isOccupiedStory: z.boolean(),
  isSupportLevel: z.boolean(),
  referenceLevelId: z.string().nullable(),
}

const openingDimensions = z.object({
  width: z.number(),
  height: z.number(),
  sill: z.number(),
  head: z.number(),
  handleHeight: z.number().optional(),
})

const SHARED_TOOLS: SharedTool[] = [
  {
    contract: validateDesignTool,
    operation: AGENT_OPERATIONS.validate_design,
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
    outputSchema: DesignValidationSchema.shape,
  },
  {
    contract: placeDesignTool,
    operation: AGENT_OPERATIONS.place_design,
    annotations: ADDITIVE_TOOL_ANNOTATIONS,
    outputSchema: {
      designId: z.string(),
      parentId: z.string(),
      surfaceId: z.string().nullable(),
      ...liveSyncOutput,
    },
  },
  {
    contract: reviewOpeningsTool,
    operation: AGENT_OPERATIONS.review_openings,
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
    outputSchema: {
      levelId: z.string(),
      unit: z.literal('m'),
      ready: z.boolean(),
      rows: z.array(
        z.object({
          id: z.string(),
          wallId: z.string().nullable(),
          issue: z
            .enum(['unsupported', 'locked', 'invalid', 'bounds', 'overlap', 'stale', 'unchanged'])
            .nullable(),
          before: openingDimensions.nullable(),
          after: openingDimensions.nullable(),
        }),
      ),
      affectedWallIds: z.array(z.string()),
      proposedIds: z.array(z.string()),
    },
  },
  {
    contract: measureStairTool,
    operation: AGENT_OPERATIONS.measure_stair,
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
    outputSchema: { measurements: z.json(), layouts: z.json() },
  },
  {
    contract: fitStairTool,
    operation: AGENT_OPERATIONS.fit_stair,
    annotations: DESTRUCTIVE_TOOL_ANNOTATIONS,
    outputSchema: { stairId: z.string().min(1), measurements: z.json(), ...liveSyncOutput },
  },
  {
    contract: queryBimTool,
    operation: AGENT_OPERATIONS.query_bim,
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
  },
  {
    contract: findByTypeTool,
    operation: AGENT_OPERATIONS.find_by_type,
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
  },
  {
    contract: listLevelsTool,
    operation: AGENT_OPERATIONS.list_levels,
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
    outputSchema: {
      activeSceneId: z.string().nullable(),
      activeLevelId: z.string().nullable(),
      levelCount: z.number(),
      occupiedStoryCount: z.number(),
      supportLevelCount: z.number(),
      roofLevelIds: z.array(z.string()),
      levels: z.array(jsonObject),
    },
    envelope: (bridge) => ({ activeSceneId: bridge.getActiveScene()?.id ?? null }),
  },
  {
    contract: getNodeTool,
    operation: AGENT_OPERATIONS.get_node,
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
    outputSchema: {
      node: jsonObject,
      ancestorIds: z.array(z.string()),
      missingChildIds: z.array(z.string()).optional(),
      materials: z.record(z.string(), SceneMaterial).optional(),
    },
  },
  {
    contract: getLevelSummaryTool,
    operation: AGENT_OPERATIONS.get_level_summary,
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
    outputSchema: {
      ...levelRoleOutput,
      instanceOf: jsonObject.optional(),
      prototypeLevelId: z.string().optional(),
      linkedInstanceCount: z.number().optional(),
      linkedNote: z.string().optional(),
      counts: jsonObject,
      walls: z.array(jsonObject),
      zones: z.array(jsonObject),
      slabs: z.array(jsonObject),
      ceilings: z.array(jsonObject),
      items: z.array(jsonObject),
      openings: z.array(jsonObject),
      stairs: z.array(jsonObject),
      roofs: z.array(jsonObject),
      other: z.array(jsonObject),
    },
  },
  {
    contract: getWallsTool,
    operation: AGENT_OPERATIONS.get_walls,
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
    outputSchema: {
      levelId: z.string(),
      walls: z.array(jsonObject),
      wallTypes: z.array(jsonObject),
    },
  },
  {
    contract: getZonesTool,
    operation: AGENT_OPERATIONS.get_zones,
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
    outputSchema: { levelId: z.string(), zones: z.array(jsonObject) },
  },
  {
    contract: duplicateLevelTool,
    operation: AGENT_OPERATIONS.duplicate_level,
    annotations: ADDITIVE_TOOL_ANNOTATIONS,
    outputSchema: {
      newLevelId: z.string(),
      createdLevelIds: z.array(z.string()).optional(),
      prototypeLevelId: z.string().optional(),
      mode: z.enum(['copy', 'linked']).optional(),
      count: z.number().int().optional(),
      topElevationM: z.number().optional(),
      name: z.string().optional(),
      floorIndex: z.number(),
      shiftedLevelIds: z.array(z.string()),
      copied: z.record(z.string(), z.number()),
      skipped: z.record(z.string(), z.number()),
      newNodeIds: z.array(z.string()),
      // A floor copy is hundreds of ids: the result lists 40 and counts the rest.
      newNodeIdsOmitted: z.number().optional(),
      ...achievedOutput,
      ...liveSyncOutput,
    },
  },
  {
    contract: detachLevelInstanceTool,
    operation: AGENT_OPERATIONS.detach_level_instance,
    annotations: DESTRUCTIVE_TOOL_ANNOTATIONS,
    outputSchema: {
      ok: z.literal(true),
      levelId: z.string(),
      detachedFromPrototypeId: z.string(),
      rotationDeg: z.number(),
      mirrorAxis: z.enum(['none', 'x', 'z']),
      created: z.record(z.string(), z.number()),
      totalCreated: z.number().int(),
      newNodeIds: z.array(z.string()),
      newNodeIdsOmitted: z.number().optional(),
      message: z.string(),
      ...achievedOutput,
      ...liveSyncOutput,
    },
  },
  {
    contract: setGroundLevelTool,
    operation: AGENT_OPERATIONS.set_ground_level,
    annotations: DESTRUCTIVE_TOOL_ANNOTATIONS,
    outputSchema: {
      ok: z.boolean(),
      levelId: z.string(),
      buildingId: z.string(),
      floorElevation: z.number(),
      gradeElevation: z.number().optional(),
      movedBuildingBy: z.number().optional(),
      renumbered: z.boolean().optional(),
      unchanged: z.boolean().optional(),
      message: z.string(),
      ...achievedOutput,
      ...liveSyncOutput,
    },
  },
  {
    contract: verifySceneTool,
    operation: AGENT_OPERATIONS.verify_scene,
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
    outputSchema: {
      ok: z.boolean(),
      valid: z.boolean(),
      levelCount: z.number(),
      occupiedStoryCount: z.number(),
      supportLevelCount: z.number(),
      roofLevelIds: z.array(z.string()),
      activeSceneId: z.string().nullable(),
      activeLevelId: z.string().nullable(),
      levels: z.array(jsonObject),
      emptyLevelIds: z.array(z.string()),
      // Typed by `type`; a check registered with verify_scene may add fields of its own.
      issues: z.array(
        z.looseObject({
          type: z.string(),
          message: z.string(),
          severity: z.enum(['info', 'warning']).optional(),
          nodeId: z.string().optional(),
          path: z.string().optional(),
          zoneId: z.string().optional(),
          wallIds: z.array(z.string()).optional(),
          area: z.number().optional(),
          at: z.tuple([z.number(), z.number()]).optional(),
          wallId: z.string().optional(),
          slabId: z.string().optional(),
          levelId: z.string().optional(),
          wallTop: z.number().optional(),
          slabUnderside: z.number().optional(),
          slabTop: z.number().optional(),
          penetration: z.number().optional(),
          coplanar: z.boolean().optional(),
          end: z.enum(['start', 'end']).optional(),
          reason: z.enum(['gap', 'crosses', 'parallel', 'rejected']).optional(),
          gap: z.number().optional(),
          nearestWallId: z.string().optional(),
        }),
      ),
      hasIssues: z.boolean(),
      checkpoints: z.array(z.string()).optional(),
      since: jsonObject.optional(),
      geometryBudget: jsonObject.optional(),
      authoredObjects: z
        .array(
          z.object({
            id: z.string(),
            name: z.string(),
            category: z.string(),
            reason: z.string().nullable(),
          }),
        )
        .optional(),
    },
    envelope: (bridge) => ({ activeSceneId: bridge.getActiveScene()?.id ?? null }),
  },
  {
    contract: setCheckpointTool,
    operation: AGENT_OPERATIONS.set_checkpoint,
    annotations: ADDITIVE_TOOL_ANNOTATIONS,
  },
  {
    contract: designBriefTool,
    operation: AGENT_OPERATIONS.design_brief,
    annotations: ADDITIVE_TOOL_ANNOTATIONS,
  },
  {
    contract: addWallTool,
    operation: AGENT_OPERATIONS.add_wall,
    annotations: ADDITIVE_TOOL_ANNOTATIONS,
  },
  {
    contract: setWallTypeTool,
    operation: AGENT_OPERATIONS.set_wall_type,
    annotations: DESTRUCTIVE_TOOL_ANNOTATIONS,
  },
  {
    contract: dressRoomTool,
    operation: AGENT_OPERATIONS.dress_room,
    annotations: DESTRUCTIVE_TOOL_ANNOTATIONS,
    outputSchema: {
      ok: z.literal(true),
      written: z.boolean(),
      rooms: z.array(jsonObject),
      conflicts: z.array(jsonObject),
      skipped: z.array(jsonObject).optional(),
      note: z.string().optional(),
      ...achievedOutput,
      ...liveSyncOutput,
    },
  },
  {
    contract: setWallTrimTool,
    operation: AGENT_OPERATIONS.set_wall_trim,
    annotations: DESTRUCTIVE_TOOL_ANNOTATIONS,
    outputSchema: {
      ok: z.literal(true),
      kind: z.enum(['skirting', 'crown', 'chairRail']),
      walls: z.array(jsonObject),
      note: z.string().optional(),
      ...achievedOutput,
      ...liveSyncOutput,
    },
  },
  {
    contract: addFenceTool,
    operation: AGENT_OPERATIONS.add_fence,
    annotations: ADDITIVE_TOOL_ANNOTATIONS,
  },
  {
    contract: addHedgeTool,
    operation: AGENT_OPERATIONS.add_hedge,
    annotations: DESTRUCTIVE_TOOL_ANNOTATIONS,
  },
  {
    contract: addPlantingTool,
    operation: AGENT_OPERATIONS.add_planting,
    annotations: DESTRUCTIVE_TOOL_ANNOTATIONS,
  },
  {
    contract: addTreeTool,
    operation: AGENT_OPERATIONS.add_tree,
    annotations: ADDITIVE_TOOL_ANNOTATIONS,
  },
  {
    contract: addRockTool,
    operation: AGENT_OPERATIONS.add_rock,
    annotations: DESTRUCTIVE_TOOL_ANNOTATIONS,
  },
  {
    contract: addSiteSurfaceTool,
    operation: AGENT_OPERATIONS.add_site_surface,
    annotations: ADDITIVE_TOOL_ANNOTATIONS,
  },
  {
    contract: addStepsTool,
    operation: AGENT_OPERATIONS.add_steps,
    annotations: ADDITIVE_TOOL_ANNOTATIONS,
  },
  {
    contract: addCornerWindowTool,
    operation: AGENT_OPERATIONS.add_corner_window,
    annotations: ADDITIVE_TOOL_ANNOTATIONS,
  },
  {
    contract: mergeWindowsTool,
    operation: AGENT_OPERATIONS.merge_windows,
    annotations: DESTRUCTIVE_TOOL_ANNOTATIONS,
  },
  {
    contract: addLevelTool,
    operation: AGENT_OPERATIONS.add_level,
    annotations: ADDITIVE_TOOL_ANNOTATIONS,
  },
  {
    contract: removeLevelTool,
    operation: AGENT_OPERATIONS.remove_level,
    annotations: DESTRUCTIVE_TOOL_ANNOTATIONS,
  },
  {
    contract: reorderLevelTool,
    operation: AGENT_OPERATIONS.reorder_level,
    annotations: DESTRUCTIVE_TOOL_ANNOTATIONS,
  },
  {
    contract: addShelfTool,
    operation: AGENT_OPERATIONS.add_shelf,
    annotations: ADDITIVE_TOOL_ANNOTATIONS,
  },
  {
    contract: updateNodeTool,
    operation: AGENT_OPERATIONS.update_node,
    annotations: DESTRUCTIVE_TOOL_ANNOTATIONS,
  },
  {
    contract: createStairTool,
    operation: AGENT_OPERATIONS.create_stair,
    annotations: ADDITIVE_TOOL_ANNOTATIONS,
  },
  {
    contract: createRoofTool,
    operation: AGENT_OPERATIONS.create_roof,
    annotations: ADDITIVE_TOOL_ANNOTATIONS,
  },
  {
    contract: addRoofElementTool,
    operation: AGENT_OPERATIONS.add_roof_element,
    annotations: ADDITIVE_TOOL_ANNOTATIONS,
    outputSchema: addRoofElementOutput,
  },
  {
    contract: addDormerTool,
    operation: AGENT_OPERATIONS.add_dormer,
    annotations: ADDITIVE_TOOL_ANNOTATIONS,
    outputSchema: addDormerOutput,
  },
  {
    contract: moveRoofsToRoofLevelTool,
    operation: AGENT_OPERATIONS.move_roofs_to_roof_level,
    annotations: DESTRUCTIVE_TOOL_ANNOTATIONS,
  },
  {
    contract: placeItemsTool,
    operation: AGENT_OPERATIONS.place_items,
    annotations: ADDITIVE_TOOL_ANNOTATIONS,
  },
  {
    contract: deleteNodeTool,
    operation: AGENT_OPERATIONS.delete_node,
    annotations: DESTRUCTIVE_TOOL_ANNOTATIONS,
    outputSchema: { deletedIds: z.array(z.string()), ...achievedOutput, ...liveSyncOutput },
  },
  {
    contract: moveNodeTool,
    operation: AGENT_OPERATIONS.move_node,
    annotations: DESTRUCTIVE_TOOL_ANNOTATIONS,
    outputSchema: { ...moveNodeOutput, ...liveSyncOutput },
  },
  {
    contract: duplicateNodeTool,
    operation: AGENT_OPERATIONS.duplicate_node,
    annotations: ADDITIVE_TOOL_ANNOTATIONS,
    outputSchema: { ...duplicateNodeOutput, ...liveSyncOutput },
  },
  {
    contract: mirrorNodesTool,
    operation: AGENT_OPERATIONS.mirror_nodes,
    annotations: ADDITIVE_TOOL_ANNOTATIONS,
    outputSchema: { ...mirrorNodesOutput, ...liveSyncOutput },
  },
  {
    contract: arrayNodesTool,
    operation: AGENT_OPERATIONS.array_nodes,
    annotations: ADDITIVE_TOOL_ANNOTATIONS,
    outputSchema: { ...arrayNodesOutput, ...liveSyncOutput },
  },
  {
    contract: createRoomTool,
    operation: AGENT_OPERATIONS.create_room,
    annotations: ADDITIVE_TOOL_ANNOTATIONS,
    outputSchema: { ...createRoomOutput, ...achievedOutput, ...liveSyncOutput },
  },
  {
    contract: createRoomsTool,
    operation: AGENT_OPERATIONS.create_rooms,
    annotations: ADDITIVE_TOOL_ANNOTATIONS,
    outputSchema: { ...createRoomsOutput, ...achievedOutput, ...liveSyncOutput },
  },
  {
    contract: furnishRoomTool,
    operation: AGENT_OPERATIONS.furnish_room,
    annotations: ADDITIVE_TOOL_ANNOTATIONS,
    outputSchema: {
      ok: z.literal(true),
      placed: z.number(),
      itemIds: z.array(z.string()),
      skipped: z.array(z.string()),
      doorWallIndex: z.number(),
      doorsDetected: z.number(),
      message: z.string(),
      ...achievedOutput,
      ...liveSyncOutput,
    },
  },
  {
    contract: paintTool,
    operation: AGENT_OPERATIONS.paint,
    annotations: DESTRUCTIVE_TOOL_ANNOTATIONS,
    outputSchema: {
      ok: z.literal(true),
      painted: z.array(z.object({ id: z.string(), roles: z.array(z.string()) })),
      finish: z.string(),
      materialId: z.string().optional(),
      material: MaterialSchema.optional(),
      createdMaterial: SceneMaterial.optional(),
      note: z.string().optional(),
      ...achievedOutput,
      ...liveSyncOutput,
    },
  },
  {
    contract: placeInRoomTool,
    operation: AGENT_OPERATIONS.place_in_room,
    annotations: ADDITIVE_TOOL_ANNOTATIONS,
    outputSchema: {
      ok: z.literal(true),
      itemId: z.string(),
      kind: z.string(),
      placed: z.object({ position: z.array(z.number()), rotationDeg: z.number() }),
      against: z.object({ edge: z.number(), wall: z.string() }).optional(),
      around: z.string().optional(),
      facing: z.string().optional(),
      message: z.string(),
      ...achievedOutput,
      ...liveSyncOutput,
    },
  },
  {
    contract: getSiteTool,
    operation: AGENT_OPERATIONS.get_site,
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
  },
  {
    contract: lightingFactsTool,
    operation: AGENT_OPERATIONS.lighting_facts,
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
  },
  {
    contract: placeBuildingTool,
    operation: AGENT_OPERATIONS.place_building,
    annotations: DESTRUCTIVE_TOOL_ANNOTATIONS,
    outputSchema: {
      buildingId: z.string(),
      moved: z.boolean(),
      fit: z.enum(['buildable', 'lot', 'outside']),
      message: z.string(),
      ...achievedOutput,
      ...liveSyncOutput,
    },
  },
  {
    contract: readSiteTerrainTool,
    operation: AGENT_OPERATIONS.read_site_terrain,
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
    outputSchema: siteTerrainOutput,
  },
  {
    contract: sampleTerrainLineTool,
    operation: AGENT_OPERATIONS.sample_terrain_line,
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
    outputSchema: terrainLineOutput,
  },
  {
    contract: readTerrainContoursTool,
    operation: AGENT_OPERATIONS.read_terrain_contours,
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
    outputSchema: terrainContoursOutput,
  },
  {
    contract: addRampTool,
    operation: AGENT_OPERATIONS.add_ramp,
    annotations: DESTRUCTIVE_TOOL_ANNOTATIONS,
  },
  {
    contract: setSiteLotTool,
    operation: AGENT_OPERATIONS.set_site_lot,
    annotations: DESTRUCTIVE_TOOL_ANNOTATIONS,
    outputSchema: { ...siteLotOutput, ...achievedOutput, ...liveSyncOutput },
  },
  {
    contract: setSiteWaterTool,
    operation: AGENT_OPERATIONS.set_site_water,
    annotations: DESTRUCTIVE_TOOL_ANNOTATIONS,
    outputSchema: { ...siteWaterOutput, ...achievedOutput, ...liveSyncOutput },
  },
  {
    contract: shapeSiteTerrainTool,
    operation: AGENT_OPERATIONS.shape_site_terrain,
    annotations: DESTRUCTIVE_TOOL_ANNOTATIONS,
    outputSchema: { ...shapeTerrainOutput, ...achievedOutput, ...liveSyncOutput },
  },
  {
    contract: carveTerrainPadTool,
    operation: AGENT_OPERATIONS.carve_terrain_pad,
    annotations: DESTRUCTIVE_TOOL_ANNOTATIONS,
    outputSchema: { ...terrainPadOutput, ...achievedOutput, ...liveSyncOutput },
  },
  {
    contract: gradeAroundHouseTool,
    operation: AGENT_OPERATIONS.grade_around_house,
    annotations: DESTRUCTIVE_TOOL_ANNOTATIONS,
    outputSchema: { ...gradeAroundHouseOutput, ...achievedOutput, ...liveSyncOutput },
  },
  {
    contract: addTerrainBreakTool,
    operation: AGENT_OPERATIONS.add_terrain_break,
    annotations: DESTRUCTIVE_TOOL_ANNOTATIONS,
    outputSchema: { ...terrainBreakOutput, ...achievedOutput, ...liveSyncOutput },
  },
  {
    contract: describeTerrainUnderHouseTool,
    operation: AGENT_OPERATIONS.describe_terrain_under_house,
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
    outputSchema: terrainUnderHouseOutput,
  },
  {
    contract: readTerrainFactsTool,
    operation: AGENT_OPERATIONS.read_terrain_facts,
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
    outputSchema: terrainFactsOutput,
  },
  {
    contract: seatHouseTool,
    operation: AGENT_OPERATIONS.seat_house,
    annotations: DESTRUCTIVE_TOOL_ANNOTATIONS,
    outputSchema: { ...seatHouseOutput, ...achievedOutput, ...liveSyncOutput },
  },
  {
    contract: setTerrainPlaneTool,
    operation: AGENT_OPERATIONS.set_terrain_plane,
    annotations: DESTRUCTIVE_TOOL_ANNOTATIONS,
    outputSchema: { ...terrainPlaneOutput, ...achievedOutput, ...liveSyncOutput },
  },
  {
    contract: gradeAlongLineTool,
    operation: AGENT_OPERATIONS.grade_along_line,
    annotations: DESTRUCTIVE_TOOL_ANNOTATIONS,
    outputSchema: { ...gradeAlongLineOutput, ...achievedOutput, ...liveSyncOutput },
  },
  {
    contract: addStepsToGroundTool,
    operation: AGENT_OPERATIONS.add_steps_to_ground,
    annotations: ADDITIVE_TOOL_ANNOTATIONS,
  },
  {
    contract: addTerracesTool,
    operation: AGENT_OPERATIONS.add_terraces,
    annotations: DESTRUCTIVE_TOOL_ANNOTATIONS,
    outputSchema: { ...addTerracesOutput, ...achievedOutput, ...liveSyncOutput },
  },
  {
    contract: searchAssetsTool,
    operation: AGENT_OPERATIONS.search_assets,
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
  },
  {
    contract: viewAssetsTool,
    operation: AGENT_OPERATIONS.view_assets,
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
  },
  {
    contract: searchMaterialsTool,
    operation: AGENT_OPERATIONS.search_materials,
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
  },
  ...ROOM_TOOL_CONTRACTS.map((contract) => {
    const name = contract.name as RoomToolName
    return {
      contract,
      operation: AGENT_OPERATIONS[name],
      annotations: ROOM_TOOL_ANNOTATIONS[name],
      outputSchema: { ...structureOutput, ...achievedOutput },
    }
  }),
  {
    contract: createUnitTool,
    operation: AGENT_OPERATIONS.create_unit,
    annotations: ADDITIVE_TOOL_ANNOTATIONS,
    outputSchema: { unitId: z.string(), ...achievedOutput, ...liveSyncOutput },
  },
  {
    contract: setUnitMembersTool,
    operation: AGENT_OPERATIONS.set_unit_members,
    annotations: DESTRUCTIVE_TOOL_ANNOTATIONS,
    outputSchema: {
      unitId: z.string(),
      memberCount: z.number(),
      ...achievedOutput,
      ...liveSyncOutput,
    },
  },
  {
    contract: listUnitsTool,
    operation: AGENT_OPERATIONS.list_units,
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
    outputSchema: {
      units: z.array(
        z.object({
          unitId: z.string(),
          name: z.string(),
          kind: UnitNode.shape.kind,
          color: z.string(),
          members: z.array(z.string()),
          report: z.object({
            memberCount: z.number(),
            levelSpan: z
              .object({ minOrdinal: z.number(), maxOrdinal: z.number(), count: z.number() })
              .nullable(),
            grossAreaM2: z.number(),
            members: z.array(
              z.object({
                zoneId: z.string(),
                name: z.string(),
                levelId: z.string().nullable(),
                levelOrdinal: z.number().nullable(),
                areaM2: z.number(),
              }),
            ),
          }),
        }),
      ),
    },
  },
  {
    contract: runBatchTool,
    operation: AGENT_OPERATIONS.run_batch,
    annotations: DESTRUCTIVE_TOOL_ANNOTATIONS,
  },
]

export function toPatches(changes: SceneChanges): Patch[] {
  return [
    ...(changes.materials ?? []).map((material) => ({ op: 'upsert_material' as const, material })),
    ...(changes.create ?? []).map(({ node, parentId }) => ({
      op: 'create' as const,
      node,
      parentId: parentId as AnyNodeId | undefined,
    })),
    ...(changes.update ?? []).map(({ id, data }) => ({
      op: 'update' as const,
      id: id as AnyNodeId,
      data,
    })),
    ...(changes.delete ?? []).map((id) => ({
      op: 'delete' as const,
      id: id as AnyNodeId,
      cascade: true,
    })),
  ]
}

/** How an outcome reaches this bridge: its patches, its derived construction, its session record. */
export function agentRuntime(bridge: SceneOperations): AgentHostRuntime {
  return {
    getNodes: () => bridge.getNodes(),
    applyChanges: (changes) => {
      if (
        changes.materials?.length &&
        (bridge.supportsMaterialUpserts !== true || bridge.getMaterials?.() === undefined)
      )
        refuse(
          'materials_unavailable',
          'This host cannot atomically persist native materials; nothing was painted.',
        )
      const next = toPatches(changes)
      if (next.length) bridge.applyPatch(asPlanned(next))
      if (changes.collections && Object.keys(changes.collections).length)
        // Copying the others is not a read: the operation recorded what it read of them.
        bridge.setCollections(
          writeCollections(untracked(bridge.getCollections()), changes.collections),
        )
    },
    reconcile: () => {
      bridge.deriveStructure()
    },
    keep: (keep) => bridge.agentSession?.keep(keep),
  }
}

export function briefInForce(bridge: SceneOperations): DesignBrief | null | undefined {
  if (bridge.designBriefRequired === false) return undefined
  const session = bridge.agentSession
  return session ? (session.read().designBrief ?? null) : undefined
}

function writesScene(changes: SceneChanges | undefined): boolean {
  return Boolean(
    changes &&
      (toPatches(changes).length ||
        (changes.collections && Object.keys(changes.collections).length)),
  )
}

type FoundAsset = {
  id: string
  name: string
  dimensions: unknown
  attachTo: string | null
  params?: unknown[]
}

/**
 * search_assets as the model reads it: each item's id, name and placement facts, and the params
 * of one built from a script (add_object changes them once placed); the category and the floor's
 * null attachTo stay in the structured result.
 */
function searchAssetsModelResult(output: Record<string, unknown>) {
  const groups = output.groups as { results: FoundAsset[] }[]
  return {
    ...output,
    groups: groups.map((group) => ({
      ...group,
      results: group.results.map(({ id, name, dimensions, attachTo, params }) => ({
        id,
        name,
        dimensions,
        ...(attachTo && { attachTo }),
        ...(params && { params }),
      })),
    })),
  }
}

/**
 * What the model reads of a tool's result: for verify_scene, the findings grouped and trimmed
 * (`verifySceneModelResult`); for search_assets, the items without what placing them does not
 * need; every other result as it is. The structured result keeps the whole.
 */
function modelResult(
  name: string,
  output: Record<string, unknown>,
  input: Record<string, unknown>,
) {
  if (name === verifySceneTool.name) return verifySceneModelResult(output, input)
  if (name === searchAssetsTool.name) return searchAssetsModelResult(output)
  return output
}

/** Work one step at a time, the host's pause after each; `scope` is where each step runs. */
export async function pausedBetweenSteps<Result>(
  steps: Steps<Result>,
  pause: () => Promise<void>,
  scope: (step: () => IteratorResult<void, Result>) => IteratorResult<void, Result> = (step) =>
    step(),
): Promise<Result> {
  for (;;) {
    const step = scope(() => steps.next())
    if (step.done) return step.value
    await pause()
  }
}

export function registerSharedTools(
  server: McpServer,
  bridge: SceneOperations,
  catalog: AssetCatalog = builtInCatalog,
  hosts: PlanReadingHosts = {},
): void {
  for (const tool of SHARED_TOOLS) registerOperationTool(server, bridge, tool, catalog, hosts)
  registerCollectionTools(server, bridge)
}

/**
 * Registers one operation tool, as the shared tools are: a host adds a plugin's `'operation'`
 * tools with it, from the plugin's `./agent-tools` contract and `./agent-operations` operation.
 */
export function registerOperationTool(
  server: McpServer,
  bridge: SceneOperations,
  tool: OperationTool,
  catalog: AssetCatalog = builtInCatalog,
  hosts: PlanReadingHosts = {},
): void {
  server.registerTool(
    tool.contract.name,
    {
      title: tool.contract.title,
      description: surfaceDescription(tool.contract, 'mcp'),
      inputSchema: z.object(tool.contract.input),
      // Loose: a client that listed the tools rejects any field the schema leaves out, and the
      // operations in core grow fields (verify_scene's guesses) that this list would miss.
      ...(tool.outputSchema ? { outputSchema: z.looseObject(tool.outputSchema) } : {}),
      annotations: tool.annotations,
    },
    async (input: Record<string, unknown>) => {
      let outcome: ReturnType<AgentOperation>
      let result: Record<string, unknown>
      const nodes = bridge.getNodes() as Record<string, AnyNode>
      // A copy of the map: a host may write its own in place (the hosted bridge does), and a
      // "before" that grows with the call reads every creation as unchanged. Copying is not a
      // read: on a detached scene, the operation records what it selects.
      const before = { ...untracked(nodes) }
      // The agent's session begins with its first call, before anything is written.
      const first = bridge.agentSession && startOfSession(bridge.agentSession.read(), before)
      if (first) bridge.agentSession?.keep(first)
      // Gate before module compilation. Under an open source the gate reads the catalog's tags to
      // let technical equipment and plants through; a batch's calls are checked one by one. Any
      // other refused call reads nothing of the library.
      const designBrief = briefInForce(bridge)
      const allowedTransversals = bridge.allowedTransversals?.()
      const gateRead =
        designBrief?.source === 'open'
          ? await readCatalog(before, tool.contract.name, input, catalog)
          : undefined
      if (designBrief !== undefined || allowedTransversals !== undefined) {
        const refusal = furnishingRefusal(tool.contract.name, input, designBrief ?? null, {
          session: bridge.agentSession?.read(),
          catalog: gateRead?.catalog,
          allowedTransversals,
        })
        if (refusal) {
          // A refusal can ask the session to remember what it refused (a catalog piece under an open source).
          if (refusal.keep) bridge.agentSession?.keep(refusal.keep)
          return refusalResult(refusal)
        }
      }
      const batchesObjects =
        tool.contract.name === runBatchTool.name &&
        Array.isArray(input.calls) &&
        input.calls.some(
          (call) =>
            typeof call === 'object' &&
            call !== null &&
            'tool' in call &&
            call.tool === addObjectTool.name,
        )
      const context: AgentContext = {
        activeLevelId: bridge.activeLevelId?.() ?? null,
        ...(bridge.supportsMaterialUpserts && bridge.getMaterials
          ? { materials: bridge.getMaterials() }
          : {}),
        ...(bridge.nodeSchema && { nodeSchema: (kind: string) => bridge.nodeSchema!(kind) }),
        session: bridge.agentSession?.read(),
        ...(designBrief !== undefined && { designBrief }),
        ...(allowedTransversals !== undefined && { allowedTransversals }),
        // What the call reads of the library: all of a list, or what it names of a source.
        ...(gateRead ?? (await readCatalog(before, tool.contract.name, input, catalog))),
        ...(batchesObjects && {
          batchObjects: await buildBatchObjects(
            input.calls as { tool?: unknown; input?: unknown }[],
            hosts.buildObject ?? refuseScripts,
            designBrief,
            allowedTransversals,
          ),
        }),
      }
      const needs = assetViewNeeds(before, tool.contract.name, input, context)
      if (needs.subjects.length)
        context.assetViews = await (hosts.assetViews ?? defaultAssetViews)(needs.subjects, {
          pictures: needs.pictures,
        })
      try {
        const steps =
          hosts.betweenSteps && Object.hasOwn(AGENT_OPERATION_STEPS, tool.contract.name)
            ? AGENT_OPERATION_STEPS[tool.contract.name]
            : undefined
        outcome =
          steps && hosts.betweenSteps
            ? await pausedBetweenSteps(
                steps(nodes, input as never, context),
                hosts.betweenSteps,
                (step) => inScene(bridge, step),
              )
            : inScene(bridge, () => tool.operation(nodes, input as never, context))
        result = outcome.result
        const apply = () => applyAgentOutcome(outcome, agentRuntime(bridge), context)
        // Node changes, collection writes and a follow-up after the reconcile are one history step,
        // which a refusal takes back whole.
        if (writesScene(outcome.changes) || outcome.afterReconcile)
          result = bridge.runAsSingleHistoryStep(apply)
        // A checkpoint: kept with the session, nothing in the scene to save.
        else if (outcome.keep) result = apply()
      } catch (error) {
        if (isAgentRefusal(error) && error.keep) bridge.agentSession?.keep(error.keep)
        return refusalResult(error)
      }
      const persistence =
        writesScene(outcome.changes) || outcome.afterReconcile
          ? persistencePayload(await publishLiveSceneSnapshot(bridge, tool.contract.name))
          : {}
      // What the scene holds after the call, not only what the call says it built.
      const achieved = outcome.changes ? achievedChanges(before, outcome.changes) : null
      const payload = {
        ...result,
        ...(achieved ? { achieved } : {}),
        ...(tool.envelope?.(bridge) ?? {}),
        ...persistence,
      }
      const { previews, ...shown } = payload as typeof payload & {
        previews?: { label: string; image: string }[]
      }
      const pictures = (Array.isArray(previews) ? previews : []).flatMap(({ label, image }) => {
        const [, mimeType, data] = /^data:(image\/[\w.+-]+);base64,(.+)$/.exec(image) ?? []
        return mimeType && data
          ? [
              { type: 'text' as const, text: label },
              { type: 'image' as const, data, mimeType },
            ]
          : []
      })
      if (pictures.length)
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(modelResult(tool.contract.name, shown, input)),
            },
            ...pictures,
          ],
          structuredContent: shown,
        }
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(modelResult(tool.contract.name, payload, input)),
          },
        ],
        structuredContent: payload,
      }
    },
  )
}
