import dedent from 'dedent'
import { z } from 'zod'
import { BaseNode, nodeType, objectId } from '../base'
import {
  projectStructuralParent,
  structuralConstruction,
  structuralFields,
} from '../element-construction'
import { PortLinks } from '../port-link'
import { HangerOverrides } from './hanger-overrides'

/**
 * DWV pipe segment — drain / waste / vent runs in US residential
 * plumbing. Phase 2 of the distribution-system effort: the plumbing
 * sibling of `duct-segment`, sharing the polyline model and the typed
 * port machinery.
 *
 * The defining difference from ducts is SLOPE: drains must fall
 * (IPC: ¼" per foot for pipes under 3", ⅛" allowed at 3"+). Slope is
 * stored implicitly in the path's Y coordinates — the draw tool drops
 * Y as you draw a waste run; vents run level or vertical.
 *
 * Path coordinates are level-local meters. Y may be negative (drains
 * drop below the floor into the joist / crawl space).
 */
export const PipeSegmentNode = BaseNode.extend({
  ...structuralFields('pipe-segment'),
  links: PortLinks,
  id: objectId('pipe-segment'),
  type: nodeType('pipe-segment'),
  // Polyline path in level-local meters. Minimum two points.
  path: z.array(z.tuple([z.number(), z.number(), z.number()])).min(2),
  autoHangers: z.boolean().optional(),
  hangerOverrides: HangerOverrides.optional(),
  hangerStyle: z.enum(['single', 'double']).optional(),
  hangerSpacing: z.number().finite().positive().optional(),
  hangerMaxReach: z.number().finite().positive().optional(),
  // Logical wall host for runs drafted on a wall. The path remains
  // level-local; UV coordinates let wall edits reproject the run later.
  wallAttachment: z
    .object({
      wallId: objectId('wall'),
      side: z.enum(['front', 'back']),
      startUV: z.tuple([z.number(), z.number()]),
      endUV: z.tuple([z.number(), z.number()]),
      offset: z.number().finite().nonnegative(),
    })
    .optional(),
  // Nominal pipe size in metres. Residential DWV: 1¼ (lav tailpiece) to
  // 4 (building drain); 6 covers oversized mains.
  diameter: z
    .number()
    .min(1.25 * 0.0254)
    .max(8 * 0.0254)
    .default(2 * 0.0254),
  pipeMaterial: z.enum(['pvc', 'abs', 'cast-iron']).default('pvc'),
  // Which DWV role the run plays. Waste carries water (sloped); vent
  // carries air (level or vertical, dashed in plan).
  system: z.enum(['waste', 'vent']).default('waste'),
})
  .overwrite(projectStructuralParent)
  .describe(
    dedent`
  DWV pipe segment - drain / waste / vent run as a polyline of 3D points.
  - autoHangers: automatically attach supports to nearby walls or ceilings (off when absent)
  - hangerSpacing: distance between supports in meters (default 1.5)
  - hangerMaxReach: maximum centerline-to-host distance in meters (default 2)
  - path: list of [x, y, z] points in level-local meters (min 2; y may go below the floor)
  - diameter: nominal size in metres (0.0381 / 0.0508 / 0.0762 / 0.1016 typical residential)
  - pipeMaterial: pvc | abs | cast-iron
  - system: waste (sloped drains) | vent (level / vertical air pipes)
  `,
  )
export const PipeSegmentConstruction = structuralConstruction('pipe-segment', PipeSegmentNode)
export type PipeSegmentNode = z.infer<typeof PipeSegmentNode>
export type PipeSegmentNodeId = PipeSegmentNode['id']
