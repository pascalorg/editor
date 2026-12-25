import dedent from 'dedent'
import { z } from 'zod'
import { BaseNode, nodeType, objectId } from '../base'
import {
  projectStructuralParent,
  structuralConstruction,
  structuralFields,
} from '../element-construction'
import { MaterialSchema } from '../material'
import { StairConstruction } from './stair-construction'

export const StairSegmentType = z.enum(['stair', 'landing'])

export type StairSegmentType = z.infer<typeof StairSegmentType>

export const AttachmentSide = z.enum(['front', 'left', 'right'])

export type AttachmentSide = z.infer<typeof AttachmentSide>

export const StairWinder = z.object({
  turn: z.enum(['left', 'right']),
  innerGap: z.number().finite().nonnegative().default(0),
  walkingLineOffset: z.number().finite().positive().default(0.5),
  division: z.enum(['equal-going', 'equal-angle']).default('equal-going'),
})

export const LegacyStairSegmentNode = BaseNode.extend({
  id: objectId('sseg'),
  type: nodeType('stair-segment'),
  material: MaterialSchema.optional(),
  materialPreset: z.string().optional(),
  slots: z.record(z.string(), z.string()).optional(),
  position: z.tuple([z.number(), z.number(), z.number()]).default([0, 0, 0]),
  // Rotation around Y axis in radians
  rotation: z.number().default(0),
  // Stair or landing
  segmentType: StairSegmentType.default('stair'),
  // Width of the stair flight / landing
  width: z.number().default(1.0),
  // Horizontal run (depth along travel direction)
  length: z.number().default(3.0),
  // Vertical rise (0 for landings)
  height: z.number().default(2.5),
  // Number of steps (only used for stair type)
  stepCount: z.number().default(10),
  // Which side of the previous segment to attach to
  attachmentSide: AttachmentSide.default('front'),
  // Whether to fill the underside down to floor level
  fillToFloor: z.boolean().default(true),
  construction: StairConstruction.optional(),
  winder: StairWinder.optional(),
  // Thickness of the stair slab when not filled to floor
  thickness: z.number().default(0.25),
}).describe(
  dedent`
  Stair segment node - an individual flight or landing within a stair group.
  Each segment generates a complete stair/landing geometry.
  Multiple segments chain together to form complex staircase shapes (L-shape, U-shape, etc.).
  - segmentType: stair (with steps) or landing (flat platform)
  - width: width of the flight/landing
  - length: horizontal run distance
  - height: vertical rise (0 for landings)
  - stepCount: number of steps (stair type only)
  - attachmentSide: front, left, or right - which side of the previous segment to attach to
  - fillToFloor: whether to fill the underside down to the absolute floor level
  - construction: optional explicit body, tread, riser, nosing, finish and stringer details; absent inherits the parent setting
  - winder: optional quarter-turn flight with left/right turn, inner gap, walking-line offset and equal-going/equal-angle division
  - thickness: slab thickness when not filled to floor
  Parent designTargets, uniformRisers and railingPath apply to the chain. Guards support balusters, post-and-rail, cable, boards, glass and metal.
  `,
)

export const StairSegmentNode = BaseNode.extend({
  ...structuralFields('stair-segment'),
  ...LegacyStairSegmentNode.shape,
})
  .overwrite((node) => {
    if (node.parentId?.startsWith('stair_') && !node.partOf)
      node.partOf = { assemblyId: node.parentId as `stair_${string}`, partId: node.id }
    return projectStructuralParent(node)
  })
  .describe(LegacyStairSegmentNode.description!)
export const StairSegmentNodeConstruction = structuralConstruction(
  'stair-segment',
  StairSegmentNode,
).branches.native
export type StairSegmentNode = z.infer<typeof StairSegmentNode>
