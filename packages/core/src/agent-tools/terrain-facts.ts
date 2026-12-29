import { z } from 'zod'
import { COASTAL_FACTS_DESCRIPTION, coastalFactsOutput, coastalLevelInput } from './terrain-coast'

/**
 * Shaping the ground for what stands on it, and reading how the two meet: one set for whoever
 * lays out a garden and whoever seats a house. Heights are metres above the scene datum; points
 * are [x, z] metres in the site frame unless a field says otherwise.
 */

// Arrays avoid tuple-form JSON schemas that some clients cannot call.
export const point = z.array(z.number()).length(2)
export const range = z.object({ min: z.number(), max: z.number() })
export const terrainScope = z
  .enum(['lot', 'context'])
  .optional()
  .describe('Default lot: stay inside the property. Context explicitly allows shaping beyond it.')
export const samplingOutput = z.looseObject({
  approximate: z.literal(true),
  method: z.string(),
  spacingM: z.number(),
  heightStepM: z.number(),
  sampleCount: z.number().int(),
})

export const findingOutput = z.object({
  code: z.string(),
  id: z.string(),
  value: z.number(),
  message: z.string(),
})

const GROUND_REFUSALS =
  'Refusals: no_site, ambiguous_site (more than one site), no_terrain (a persisted field that cannot be read or is not finite), invalid_input.'

export const readTerrainFactsTool = {
  name: 'read_terrain_facts',
  title: 'Read terrain facts',
  description:
    'Read how what is built meets the ground, as measured facts: heights are metres above the scene datum, points are [x, z] in the site frame, the ground is the persisted terrain or the flat datum where none is shaped. ' +
    'houses: per building, its ground level, the base of that level and its storey height, the top of its floor, whether the floor rests on the ground and follows it (floorFollowsGround) and what the storey then keeps (clearHeightM: a floor that follows the ground rises with the ground at its walls, the top of the storey does not), the ground under it (lowest, highest, mean), floorOverGroundM (floor top minus ground: negative where the ground stands over the floor), the share of the floor with ground over it and with air under it; per exterior wall, its side of the lot (the street side is front), the ground along its foot, the floor over that ground, fallAwayPercent (how the ground falls going away from the wall over 3 m; negative rises), fallAtWallPercent (the same over the first half metre from the foot of the wall), fallsTowardLengthM (the length where water runs to the wall: the ground climbs from its foot, without first falling, over 1 m or more and by 0.03 m or more; a face the ground steps up at is not a climb), lowLineUnderFootM (how far under the foot of the wall the lowest ground within 2.5 m lies), earthAgainstM (the ground at the outside face over the floor inside: earth the wall holds), earthLengthM (the length with more than 0.3 m of it), buriedShare (that earth against the storey height), faceBefore (a face the ground steps up at before the wall, across an areaway: its distance and height) and each window with its sill against the ground outside (underGroundM); per exterior door, its sill, what is outside it (the ground, or a slab laid there), stepM (sill minus outside: negative is ground over the sill) and the steps or ramp that serve it; roomsAgainstEarth, the rooms along a wall that holds earth: their length along outside walls and along those that hold earth, their openings with the ground under the sill and over it, and whether the room states artificial light and ventilation. Left and right are the sides of the lot as its setbacks name them, read along the street edge in the order its corners are listed; outward gives the direction itself. ' +
    'surfaces: each driveway, walk, patio and lawn slab, flat or draped, its height over the ground and its slope; a draped drive or walk is read the way it is travelled (down its middle, along the nearest side of its outline, over 3 m), with its cross fall apart and the steepest ground under it apart (steepestGroundPercent: its edges on a batter included). steps: each outside flight, its foot against the ground and its top against the sill of the door it reaches. ramps: each ramp, its steepest grade against its stated limit, each end against the ground beyond it, and its sides (the most the ground beside it stands over and under its surface, the height of its retaining sides, and the length of side where a higher face stands unheld). retaining: each terrain break with the height it holds, and each house within 10 m of it: on its high side (top) or its low side (foot), and how far its walls stand from the face. banks: ground steeper than 45 degrees that no face holds. earthwork: cut and fill against the ground before any tile was written (the frozen base field, or the datum; relief that was itself written as tiles counts as earthwork). ' +
    COASTAL_FACTS_DESCRIPTION +
    'open lists the facts past a limit, each with its number and a sentence; limits states those limits, which are design context, not a code check. ' +
    'section, when given, adds a section along a straight line: the ground at its breakpoints (stations where the ground departs from a straight line by more than 0.02 m) and each floor the line passes over, with its top and its clearance. ' +
    'Reads persisted terrain only; changes nothing. ' +
    GROUND_REFUSALS,
  input: {
    section: z
      .strictObject({
        from: point.describe('Section start [x,z] in site-frame metres.'),
        to: point.describe('Section end [x,z] in site-frame metres.'),
      })
      .optional()
      .describe('A straight line to cut a section along; omit for the facts alone.'),
    waterLevelM: coastalLevelInput,
  },
  annotations: { readOnlyHint: true },
}

const wallFactsOutput = z.object({
  wallId: z.string(),
  side: z.enum(['front', 'rear', 'left', 'right']).optional(),
  outward: point,
  lengthM: z.number(),
  groundM: range,
  floorOverGroundM: range,
  fallAwayPercent: range,
  fallAtWallPercent: range,
  fallsTowardLengthM: z.number(),
  lowLineUnderFootM: range,
  earthAgainstM: z.object({ max: z.number(), mean: z.number() }),
  earthLengthM: z.number(),
  buriedShare: z.number(),
  faceBefore: z.object({ distanceM: z.number(), heightM: z.number() }).optional(),
  windows: z.array(
    z.object({
      windowId: z.string(),
      sillM: z.number(),
      outsideM: z.number(),
      underGroundM: z.number(),
    }),
  ),
})
const doorFactsOutput = z.object({
  doorId: z.string(),
  wallId: z.string(),
  levelId: z.string(),
  at: point,
  sillM: z.number(),
  outside: z.enum(['ground', 'slab']),
  outsideId: z.string().optional(),
  outsideM: z.number(),
  stepM: z.number(),
  servedBy: z.string().optional(),
})

export const terrainFactsOutput = {
  hasTerrain: z.boolean(),
  houses: z.array(
    z.object({
      buildingId: z.string(),
      levelId: z.string(),
      standing: z.string(),
      levelBaseM: z.number(),
      storeyHeightM: z.number(),
      floorM: range,
      clearHeightM: z.number(),
      floorFollowsGround: z.boolean(),
      followingFloorOverBaseM: z.number(),
      groundM: z.object({ lowest: z.number(), highest: z.number(), mean: z.number() }),
      floorOverGroundM: range,
      groundOverFloorShare: z.number(),
      floorInAirShare: z.number(),
      walls: z.array(wallFactsOutput),
      doors: z.array(doorFactsOutput),
      roomsAgainstEarth: z.array(
        z.object({
          zoneId: z.string(),
          name: z.string(),
          frontageM: z.number(),
          earthFrontageM: z.number(),
          openingsClear: z.number().int(),
          openingsUnderGround: z.number().int(),
          declared: z.boolean(),
        }),
      ),
    }),
  ),
  surfaces: z.array(
    z.object({
      slabId: z.string(),
      kind: z.string(),
      mode: z.enum(['flat', 'draped']),
      areaM2: z.number(),
      overGroundM: range,
      slopePercent: z.object({ max: z.number(), mean: z.number() }),
      crossFallPercent: z.object({ max: z.number(), mean: z.number() }).optional(),
      steepestGroundPercent: z.number(),
    }),
  ),
  steps: z.array(
    z.object({
      stairId: z.string(),
      foot: point,
      footM: z.number(),
      groundAtFootM: z.number(),
      footOverGroundM: z.number(),
      topM: z.number(),
      doorId: z.string().optional(),
      topOverSillM: z.number().optional(),
    }),
  ),
  ramps: z.array(
    z.object({
      rampId: z.string(),
      lengthM: z.number(),
      maximumSlopePercent: z.number(),
      statedLimitPercent: z.number(),
      ends: z.array(
        z.object({
          at: point,
          heightM: z.number(),
          groundBeyondM: z.number(),
          overGroundM: z.number(),
        }),
      ),
      sides: z.object({
        cutMaxM: z.number(),
        fillMaxM: z.number(),
        retainingHeightM: z.number(),
        unheldLengthM: z.number(),
      }),
    }),
  ),
  retaining: z.array(
    z.object({
      breakId: z.string(),
      kind: z.string(),
      lengthM: z.number(),
      heightM: range,
      houses: z.array(
        z.object({
          buildingId: z.string(),
          standsAt: z.enum(['top', 'foot']),
          distanceM: z.number(),
        }),
      ),
    }),
  ),
  banks: z.object({ steepestDeg: z.number(), areaM2: z.number() }),
  earthwork: z
    .object({
      cutM3: z.number(),
      fillM3: z.number(),
      against: z.enum(['base_field', 'datum']),
    })
    .optional(),
  coastal: coastalFactsOutput,
  open: z.array(findingOutput),
  limits: z.record(z.string(), z.number()),
  section: z
    .object({
      from: point,
      to: point,
      lengthM: z.number(),
      ground: z.array(z.object({ sM: z.number(), groundM: z.number() })),
      floors: z.array(
        z.object({
          slabId: z.string(),
          fromM: z.number(),
          toM: z.number(),
          topM: z.number(),
          overGroundM: range,
        }),
      ),
    })
    .optional(),
  note: z.string().optional(),
}
