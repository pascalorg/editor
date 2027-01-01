/** Geometry utilities safe to import in workers and headless exporters. */

export { applyWorldScaleBoxUVs } from './lib/box-uv'
export * from './lib/csg-utils'
export { setGroupsSortedByMaterial } from './lib/geometry-groups'
export { SOLAR_PANEL_DEFAULT_REF } from './lib/geometry-material-refs'
export { groupedGeometryToPlain, plainToGroupedGeometry } from './lib/grouped-plain-geometry'
export {
  type MergePlainPartSpec,
  type MergePlainTreeOptions,
  mergePlainTree,
} from './lib/merge-plain-parts'
export { createNodeTopSurfaceHeightSampler } from './lib/node-top-surface-height'
export { markPureRaycast } from './lib/pure-raycast'
export { nodesOfSite, shownLevelOfSite } from './lib/site-nodes'
export { buildTerrainPerimeterFillGeometry } from './lib/terrain-perimeter-fill'
export {
  bootstrapLevel,
  isChunkyMesh,
  lodStandIns,
  type VisualLevel,
  visualArtifact,
} from './lib/visual-lod'
export {
  buildPlainCeilingGeometry,
  CEILING_CAP_MESH,
  CEILING_FRAME_MESH,
  CEILING_MEDALLION_MESH,
  CEILING_REGION_MESH,
  type CeilingGeometryDeps,
  ceilingMaterialSlots,
  collectCeilingHoles,
  flatCeilingGeometry,
  generateCeilingGeometry,
  plainPartToOwnedGeometry,
  resolveCeilingGeometryDependencies,
} from './systems/ceiling/ceiling-recipe'
export {
  createColumnBoxGeometry,
  createColumnCylinderGeometry,
  createColumnSphereGeometry,
  createColumnTorusGeometry,
} from './systems/column/column-geometry'
export {
  buildDoorDraft,
  buildPlainDoorGeometry,
  DOOR_FRAME_DEFAULT_REF,
  DOOR_GLASS_DEFAULT_REF,
  DOOR_HARDWARE_DEFAULT_REF,
  DOOR_PANEL_DEFAULT_REF,
  type DoorGeometryDeps,
  doorMaterialSlots,
  normalizeDoorNodeForRender,
  poseDoorMovingParts,
  resolveDoorGeometryDependencies,
} from './systems/door/door-recipe'
export * from './systems/roof/roof-cuts'
export { getRoofSegmentHostSolid } from './systems/roof/roof-host-solid'
export * from './systems/roof/roof-recipe'
export { roofMaterialSlots } from './systems/roof/roof-slot-descriptors'
export { levelWallCladdingRef, levelWallFaceRef } from './systems/roof/roof-wall-materials'
export { generateSlabGeometry } from './systems/slab/slab-system'
export {
  applyStraightStairMaterialGroups,
  generateStairSegmentGeometry,
} from './systems/stair/stair-recipe'
export {
  buildOpeningCutoutGeometry,
  buildOpeningCutoutShape,
  getOpeningCutoutBottomPadding,
  wallOpeningCuts,
} from './systems/wall/opening-cutout-geometry'
export {
  getWallFaceBaseAt,
  getWallFinishData,
  getWallFinishPaletteKey,
  getWallFinishRefs,
  type WallFaceBaseRun,
  type WallFinishGeometryData,
  type WallUnderpinningPalette,
} from './systems/wall/wall-finish-data'
export {
  applyWorldPlanarWallUVs,
  generateExtrudedWall,
  mergeWallCutoutBrushes,
  type ResolvedWallCuts,
  WALL_UV_UNIT_SCALE,
  WALL_UV_Y_AXIS,
  type WallCutter,
  type WallTerrainBottomSampler,
} from './systems/wall/wall-geometry'
export {
  buildPlainWindowGeometry,
  buildWindowDraft,
  resolveWindowGeometryDependencies,
  WINDOW_FRAME_DEFAULT_REF,
  WINDOW_GLASS_DEFAULT_REF,
  WINDOW_SHUTTERS_DEFAULT_REF,
  type WindowGeometryDeps,
  windowMaterialSlots,
} from './systems/window/window-recipe'
