import dedent from 'dedent'
import { z } from 'zod'
import { BaseNode, nodeType, objectId } from '../base'
import { CeilingBuildUp } from '../build-up'
import { MaterialSchema } from '../material'
import { CeilingFrameConfig, CeilingMedallionConfig } from './ceiling-ornament'
import { ItemNode } from './item'
import { SurfaceHoleMetadata } from './surface-hole-metadata'
import { SurfacePaintRegion } from './surface-paint-region'
import { ZoneFloorScript } from './zone'

export const CeilingNode = BaseNode.extend({
  id: objectId('ceiling'),
  type: nodeType('ceiling'),
  children: z.array(z.union([ItemNode.shape.id, objectId('procedural-item')])).default([]),
  material: MaterialSchema.optional(),
  materialPreset: z.string().optional(),
  // Per-slot material overrides on the unified slot model, mirroring
  // `ShelfNode.slots`. Key = slot id (`surface`), value = a `MaterialRef`
  // (`library:<id>` / `scene:<id>`). Absent = the declared slot default.
  slots: z.record(z.string(), z.string()).optional(),
  polygon: z.array(z.tuple([z.number(), z.number()])),
  holes: z.array(z.array(z.tuple([z.number(), z.number()]))).default([]),
  holeMetadata: z.array(SurfaceHoleMetadata).default([]),
  openingIds: z.array(z.string()).optional(),
  // Height in meters. Absent = the ceiling follows the level top: its
  // effective height is the same bound its write-clamp uses —
  // min(storey plane, lowest covering-slab underside over the polygon)
  // − CEILING_CLAMP_MARGIN (see `resolveCeilingHeight`). Present = an
  // explicit custom height, still write-clamped under that bound.
  height: z.number().optional(),
  // Layers bottom up from `height`, the finished underside: the ceiling's
  // thickness rises from there (`ceilingBuildUpThickness`). Absent = no thickness.
  buildUp: CeilingBuildUp.optional(),
  // Painted parts of a manual ceiling (later wins). An automatic ceiling draws
  // its room's `zone.ceiling.regions` instead: it is rebuilt from the room.
  regions: z.array(SurfacePaintRegion).optional(),
  // Native sculpted plaster medallion (rosace) and moulded ceiling frame for a
  // manual ceiling; automatic ceilings read `zone.ceiling.{medallion,frame}`.
  medallion: CeilingMedallionConfig.optional(),
  frame: CeilingFrameConfig.optional(),
  // A three.js finish script built for a manual ceiling's underside (y = 0 at
  // the ceiling plane, relief into -Y); automatic ceilings read `zone.ceiling.script`.
  surfaceScript: ZoneFloorScript.optional(),
  boundary: z.literal('auto').optional(),
  zoneId: z.string().optional(),
  autoFromWalls: z.boolean().default(false),
}).describe(
  dedent`
  Ceiling node - used to represent a ceiling in the building
  - polygon: array of [x, z] points defining the ceiling boundary
  - holes: array of polygons representing holes in the ceiling
  - holeMetadata: metadata parallel to holes, used to preserve manual and auto-managed cutouts
  - height: explicit height in meters; absent = follows the level top automatically
  - buildUp: layers bottom up from the underside (finish, framing, decking, insulation)
  - regions: painted parts of a manual ceiling ([x, z] polygons, later wins)
  - autoFromWalls: whether the ceiling is automatically generated from a closed wall loop
  `,
)

export type CeilingNode = z.infer<typeof CeilingNode>
