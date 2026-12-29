import { z } from 'zod'
import { COAST_DEFAULTS, COAST_LIMITS } from '../lib/terrain-coastal'
import { measurement } from './measurement'

/**
 * The coast half of the terrain tools' contract: what `shape_site_terrain`'s shoreline, island and
 * seabed verbs take and answer, and what `read_terrain_facts` says of ground and structures at a
 * water level.
 */

// Arrays avoid tuple-form JSON schemas that some MCP clients cannot call.
const point = z.array(z.number()).length(2)

export const COAST_VERBS = ['shoreline', 'island', 'seabed'] as const
export type CoastVerb = (typeof COAST_VERBS)[number]

const D = COAST_DEFAULTS
const L = COAST_LIMITS

export const COAST_DESCRIPTION =
  'Coast verbs shape the ground about a water level, going as far under y = 0 as the seabed asks; coast holds their settings. ' +
  `shoreline: over the area, dry upland, a beach at beachSlopePercent, the wet swash across the waterline and a seabed seabedDepthM under the water are one continuous slope (heightM: the least height of the dry land, default ${D.uplandM} m over the water); it sets the sea side of the area, raising or cutting what was there. ` +
  `island: the area becomes a level plateau at heightM (default ${D.freeboardM} m over the water, at least ${L.minFreeboardM} m), and around it an underwater skirt falls 1 in run to the seabed. ` +
  'seabed: cuts the area to at least seabedDepthM of water everywhere, for a channel under a bridge, a harbour or a basin; it never raises ground. ' +
  'Outside the area each one banks back to the ground that was there, inside the property unless scope is context: take a shoreline to the edges of the lot along the shore and out to sea. ' +
  'Later calls win where they overlap, so the order is set_site_water, shoreline, seabed, island, then what stands in the water. ' +
  'Items, columns, blocks and walls on the ground level rest on the ground and move with it; flat slabs keep their height. The answer adds coast: the seabed and whether it was reached all round (seabedReached), dry and wet areas, cut and fill, the largest step left at the edge of what was written (edgeStepM), and structures: what moved with the ground and what now hangs over the water or its bed, with footingMinYM, the height its base belongs at. '

export const coastInput = z
  .strictObject({
    waterLevelM: measurement('length', 'm', {
      description: 'Water level above datum; default the level set_site_water declared.',
    }).optional(),
    seabedDepthM: measurement('length', 'm', {
      positive: true,
      max: L.maxDepthM,
      description: `Water depth over the seabed; default ${D.seabedDepthM} m. An island needs at least ${L.minIslandDepthM} m.`,
    }).optional(),
    shoreline: z
      .array(point)
      .min(2)
      .max(128)
      .optional()
      .describe(
        'shoreline only: the waterline as [x,z] points across the area, carried on straight past both ends. Default a straight line square to seaward, at the declared shoreOffsetM, else through the middle of the area.',
      ),
    seaward: point
      .optional()
      .describe(
        'shoreline only: [x,z] direction from land to open water. Default the direction set_site_water declared.',
      ),
    beachSlopePercent: z
      .number()
      .min(1)
      .max(25)
      .optional()
      .describe(
        `shoreline only: fall of the beach and the swash, percent; default ${D.beachSlopePercent}, 4 to 8 for sand.`,
      ),
    beachWidthM: measurement('length', 'm', {
      min: 0,
      max: 200,
      description: `shoreline only: width of the dry beach before higher ground may rise behind it; default ${D.beachWidthM} m.`,
    }).optional(),
    run: z
      .number()
      .min(1)
      .max(20)
      .optional()
      .describe(
        `island and seabed: horizontal metres per metre of height of the skirt or the banks; default ${D.skirtRun} for an island, ${D.bankRun} for a seabed.`,
      ),
  })
  .optional()
  .describe('Settings of the shoreline, island and seabed verbs; not used by the others.')

const hangingOutput = z.object({
  id: z.string(),
  type: z.string(),
  name: z.string().optional(),
  baseYM: z.number(),
  seabedYM: z.number(),
  gapM: z.number(),
  footingMinYM: z.number(),
})

export const coastOutput = z
  .object({
    waterLevelM: z.number(),
    seabedM: z.number(),
    seabedReached: z.boolean(),
    deepestM: z.number(),
    plateauM: z.number().optional(),
    beachSlopePercent: z.number().optional(),
    offshoreSlopePercent: z.number().optional(),
    run: z.number().optional(),
    dryM2: z.number(),
    wetM2: z.number(),
    cutM3: z.number(),
    fillM3: z.number(),
    edgeStepM: z.number(),
    structures: z.object({
      movedCount: z.number().int(),
      moved: z.array(
        z.object({
          id: z.string(),
          type: z.string(),
          name: z.string().optional(),
          byM: z.number(),
        }),
      ),
      hangingCount: z.number().int(),
      hanging: z.array(hangingOutput),
    }),
    notes: z.array(z.string()),
  })
  .optional()

export const COASTAL_FACTS_DESCRIPTION =
  'coastal, present when set_site_water declared water or waterLevelM is given: the seabed (its lowest height, the wet area, and withoutSeabedM2, where water is declared but the ground stands at or over it), the waterline (length, mean slope, steepest, and the length steeper than ' +
  `${L.shoreCliffDeg} degrees), and structures, each thing on the ground level that stands over water: its base and the lowest seabed under it, gapM between them, overWaterM when its base is clear of the surface, footingMinYM (${L.footingEmbedM} m into that seabed, where the base of a pier, a dock pile or a seawall belongs), a status (grounded, carried by something under it, afloat for a boat or a buoy, sunken for one whole under the water, hanging), and for a hanging one either spans (a deck, which wants piers under it) or fix, the update_node data that puts its base there: a column or a slab keeps its top, anything else moves whole and must be made taller by lowerByM to keep it; for a sunken one, fix floats it. `

export const coastalLevelInput = measurement('length', 'm', {
  description:
    'Water level to read the coast at, above datum; default the level set_site_water declared.',
}).optional()

export const coastalFactsOutput = z
  .object({
    waterLevelM: z.number(),
    waterFrom: z.enum(['site_water', 'input']),
    seabed: z.object({
      lowestM: z.number(),
      deepestM: z.number(),
      wetM2: z.number(),
      withoutSeabedM2: z.number(),
    }),
    dryM2: z.number(),
    shore: z.object({
      lengthM: z.number(),
      meanPercent: z.number(),
      steepestDeg: z.number(),
      abruptLengthM: z.number(),
    }),
    structures: z.array(
      hangingOutput.extend({
        levelId: z.string(),
        at: point,
        topYM: z.number(),
        overWaterM: z.number().optional(),
        status: z.enum(['grounded', 'carried', 'afloat', 'sunken', 'hanging']),
        spans: z.literal(true).optional(),
        lowerByM: z.number().optional(),
        fix: z.record(z.string(), z.unknown()).optional(),
      }),
    ),
    structureCount: z.number().int(),
    limits: z.record(z.string(), z.number()),
  })
  .optional()
