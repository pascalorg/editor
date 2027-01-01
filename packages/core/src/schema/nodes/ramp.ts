import { z } from 'zod'
import { BaseNode, nodeType, objectId } from '../base'
import { Reference } from '../intent'
import { plannedField } from '../planned-field'

const Point = z.tuple([z.number().finite(), z.number().finite()])
const HeightUnit = z.number().int().min(-32768).max(32767)
const TerrainEffect = z.object({
  site: Reference,
  origin: Point,
  spacing: z.number().finite().positive(),
  cols: z.number().int().positive(),
  rows: z.number().int().positive(),
  step: z.number().finite().positive(),
  samples: z.array(z.tuple([z.number().int().nonnegative(), HeightUnit, HeightUnit])),
})

export const RampSegment = z.discriminatedUnion('type', [
  z.object({ type: z.literal('line'), end: Point }),
  z.object({ type: z.literal('arc'), center: Point, sweep: z.number().finite() }),
])
export type RampSegment = z.infer<typeof RampSegment>

/** Centreline and surface heights are in the owning Site's frame, in metres. */
export const RampNode = BaseNode.extend({
  id: objectId('ramp'),
  type: nodeType('ramp'),
  start: Point,
  segments: z.array(RampSegment).min(1).max(128),
  width: z.number().finite().positive().default(3),
  startHeight: z.number().finite().default(0),
  endHeight: z.number().finite(),
  thickness: z.number().finite().positive().default(0.15),
  startTransition: z.number().finite().nonnegative().default(0),
  endTransition: z.number().finite().nonnegative().default(0),
  maxSlopePercent: z.number().finite().positive().default(18),
  use: z.enum(['vehicle', 'pedestrian']).default('vehicle'),
  startTarget: Reference.optional(),
  endTarget: Reference.optional(),
  terrainMode: z.enum(['cut-fill', 'none']).default('cut-fill'),
  retainingHeight: z.number().finite().nonnegative().default(0),
  // It says what a deletion gives back: cleared or replaced, the ground would stay cut for good.
  terrainEffect: plannedField(
    TerrainEffect.optional(),
    "the record of the ground it moved, written with its grading. Leave it out: the ground follows the ramp's own fields, and comes back when it is deleted.",
  ),
  slots: z.record(z.string(), z.string()).default({}),
})
export type RampNode = z.infer<typeof RampNode>
