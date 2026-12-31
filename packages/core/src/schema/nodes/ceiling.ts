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

/** Transverse arches (oak ribs, stone ribs) carried on the underside of a barrel vault. */
const CeilingVaultRibs = z.object({
  /** Centre to centre along the vault, metres. */
  spacing: z.number().min(0.4).max(6).default(1.3),
  /** Rib face along the vault, metres. */
  width: z.number().min(0.04).max(0.5).default(0.14),
  /** How far the rib stands proud of the vault, metres. */
  depth: z.number().min(0.03).max(0.4).default(0.1),
})

const CeilingVaultConfig = z.object({
  kind: z.enum(['flat', 'barrel', 'coved']).default('flat'),
  /**
   * How far the vault falls from the crown (`height`) to its springline at the walls, metres.
   * Absent = 35 % of the span (0.3–0.9) for a barrel, 0.35 for a coved ceiling.
   */
  drop: z.number().min(0.05).max(3.5).optional(),
  /** The direction a barrel arches across: 'auto' = the room's narrower side, so it runs its length. */
  axis: z.enum(['auto', 'x', 'z']).default('auto'),
  /** Facets of the curve. Absent = 16 across a barrel, 8 up a cove. */
  segments: z.number().int().min(4).max(48).optional(),
  /** Barrel only; painted through `slots.ribs`. */
  ribs: CeilingVaultRibs.optional(),
})

export const CeilingNode = BaseNode.extend({
  id: objectId('ceiling'),
  type: nodeType('ceiling'),
  children: z.array(z.union([ItemNode.shape.id, objectId('procedural-item')])).default([]),
  material: MaterialSchema.optional(),
  materialPreset: z.string().optional(),
  // Per-slot material overrides on the unified slot model, mirroring
  // `ShelfNode.slots`. Key = slot id (`surface`, or `ribs` on a ribbed vault), value = a `MaterialRef`
  // (`library:<id>` / `scene:<id>`). Absent = the declared slot default.
  slots: z.record(z.string(), z.string()).optional(),
  polygon: z.array(z.tuple([z.number(), z.number()])),
  holes: z.array(z.array(z.tuple([z.number(), z.number()]))).default([]),
  holeMetadata: z.array(SurfaceHoleMetadata).default([]),
  openingIds: z.array(z.string()).optional(),
  // Height in meters. Absent = the ceiling follows the level top: its
  // effective height is the same bound its write-clamp uses —
  // min(storey plane, lowest covering-slab underside over the polygon)
  // − CEILING_CLAMP_MARGIN (see `resolveCeilingHeight`). Present = the
  // height a person gave, kept as it is; what is built goes no higher than
  // the underside of the floor above.
  height: z.number().optional(),
  // A barrel vault or a coved perimeter. `height` stays the crown: the curve only
  // comes down from it, so it never reaches the slab or roof above. Absent = flat.
  vault: CeilingVaultConfig.optional(),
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
  - vault: { kind: 'barrel' | 'coved', drop, axis, segments, ribs } curves the ceiling down from height (the crown) by drop at the walls; ribs (barrel) are painted with slots.ribs; a write replaces the whole object
  - buildUp: layers bottom up from the underside (finish, framing, decking, insulation)
  - regions: painted parts of a manual ceiling ([x, z] polygons, later wins)
  - autoFromWalls: whether the ceiling is automatically generated from a closed wall loop
  `,
)

export type CeilingNode = z.infer<typeof CeilingNode>
