/** Geometry utilities safe to import in workers and headless exporters. */

export { applyWorldScaleBoxUVs } from './lib/box-uv'
export * from './lib/csg-utils'

export { groupedGeometryToPlain, plainToGroupedGeometry } from './lib/grouped-plain-geometry'
export * from './systems/roof/roof-recipe'
export { roofMaterialSlots } from './systems/roof/roof-slot-descriptors'
export { levelWallCladdingRef, levelWallFaceRef } from './systems/roof/roof-wall-materials'
export {
  applyStraightStairMaterialGroups,
  generateStairSegmentGeometry,
} from './systems/stair/stair-recipe'
