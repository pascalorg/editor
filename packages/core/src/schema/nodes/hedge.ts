import { z } from 'zod'
import { BaseNode, nodeType, objectId } from '../base'
import {
  HEDGE_EDGINGS,
  HEDGE_LIMITS,
  HEDGE_PLANTS,
  HEDGE_PROFILES,
  HEDGE_SEASONS,
  HEDGE_WEATHERS,
} from './hedge-limits'

export {
  HEDGE_EDGINGS,
  HEDGE_FOLIAGE,
  HEDGE_LIMITS,
  HEDGE_PLANTS,
  HEDGE_PROFILES,
  HEDGE_SEASON_COLORS,
  HEDGE_SEASONS,
  HEDGE_SPECIES,
  HEDGE_WEATHERS,
  type HedgeFoliage,
  type HedgeLeafDirection,
  type HedgePlant,
  type HedgeSeason,
  type HedgeSpecies,
  type HedgeWeather,
  hedgeLeafDirectionOf,
  hedgePlantOf,
  hedgeSeasonLeafColor,
} from './hedge-limits'

/** The section a hedge is clipped to. */
export const HedgeProfile = z.enum(HEDGE_PROFILES)

/** What lines the foot of a hedge. */
export const HedgeEdging = z.enum(HEDGE_EDGINGS)

/** The plant a hedge is grown from, which shapes and arranges its leaves. */
export const HedgePlantName = z.preprocess(
  (name) => (name === 'none' ? 'default' : name),
  z.enum(HEDGE_PLANTS),
)

const coordinate = z
  .number()
  .finite()
  .min(-HEDGE_LIMITS.maxCoordinate)
  .max(HEDGE_LIMITS.maxCoordinate)
const Point = z.tuple([coordinate, coordinate])

/** An opening left in the hedge for a gate or a path: its centre, in metres along the line, and its width. */
export const HedgeGap = z.object({
  at: z
    .number()
    .finite()
    .min(0)
    .max(HEDGE_LIMITS.maxCoordinate * HEDGE_LIMITS.maxPoints),
  width: z.number().finite().min(HEDGE_LIMITS.minGapWidth).max(HEDGE_LIMITS.maxGapWidth),
})

/**
 * A hedge planted along a line on its Site's ground, in the Site's frame. It is stored as the few
 * numbers below, never as a mesh: its form is a function of them and of `seed`.
 */
export const HedgeNode = BaseNode.extend({
  id: objectId('hedge'),
  type: nodeType('hedge'),
  path: z.array(Point).min(HEDGE_LIMITS.minPoints).max(HEDGE_LIMITS.maxPoints),
  closed: z.boolean().default(false),
  curve: z.boolean().default(false),
  height: z.number().finite().min(HEDGE_LIMITS.minHeight).max(HEDGE_LIMITS.maxHeight).default(1.2),
  width: z.number().finite().min(HEDGE_LIMITS.minWidth).max(HEDGE_LIMITS.maxWidth).default(0.7),
  clip: z.number().finite().min(0).max(1).default(1),
  profile: HedgeProfile.default('box'),
  species: HedgePlantName.default('default'),
  leafSize: z
    .number()
    .finite()
    .min(HEDGE_LIMITS.minLeafSize)
    .max(HEDGE_LIMITS.maxLeafSize)
    .default(0.09),
  leafColor: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .default('#4c8a32'),
  // The body under the leaves, where this hedge sets it; left out, a shade of its leaf colour.
  bodyColor: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .optional(),
  colorVariation: z.number().finite().min(0).max(1).default(0),
  // The time of year and the weather it is shown in, where this hedge sets them; left out, a dry summer.
  season: z.enum(HEDGE_SEASONS).optional(),
  weather: z.enum(HEDGE_WEATHERS).optional(),
  leafDensity: z
    .number()
    .finite()
    .min(HEDGE_LIMITS.minLeafDensity)
    .max(HEDGE_LIMITS.maxLeafDensity)
    .default(1),
  // Which way the leaves point, where this hedge sets it; left out, its plant's own (`HEDGE_FOLIAGE`).
  leafTilt: z.number().finite().min(0).max(HEDGE_LIMITS.maxLeafTilt).optional(),
  leafLean: z
    .number()
    .finite()
    .min(HEDGE_LIMITS.minLeafLean)
    .max(HEDGE_LIMITS.maxLeafLean)
    .optional(),
  leafWander: z.number().finite().min(0).max(HEDGE_LIMITS.maxLeafWander).optional(),
  stilts: z.boolean().default(false),
  trunkHeight: z
    .number()
    .finite()
    .min(HEDGE_LIMITS.minTrunkHeight)
    .max(HEDGE_LIMITS.maxTrunkHeight)
    .default(1.8),
  trunkSpacing: z
    .number()
    .finite()
    .min(HEDGE_LIMITS.minTrunkSpacing)
    .max(HEDGE_LIMITS.maxTrunkSpacing)
    .default(1.5),
  edging: HedgeEdging.default('none'),
  edgingWidth: z
    .number()
    .finite()
    .min(HEDGE_LIMITS.minEdgingWidth)
    .max(HEDGE_LIMITS.maxEdgingWidth)
    .default(0.25),
  edgingOffset: z.number().finite().min(0).max(HEDGE_LIMITS.maxEdgingOffset).default(0.1),
  gaps: z.array(HedgeGap).max(HEDGE_LIMITS.maxGaps).default([]),
  seed: z.number().int().default(1),
  gen: z.literal(1).default(1),
}).describe(
  'Hedge: a planted run along a line on the Site ground (Site metres). path is its centreline (2 to 64 points; closed rings back to the first; curve bends it smoothly through the points, otherwise sides are straight and corners rounded), height and width its size, profile its clipped section (box, tapered, rounded or arched), clip 0 left to grow to 1 freshly clipped, species the plant it is grown from (default, boxwood, yew, privet, laurel, beech, copperBeech, hornbeam or leylandii), which shapes and arranges its leaves, leafSize and leafColor its foliage, bodyColor the body seen between the leaves (left out, a shade of leafColor), leafDensity how many leaves it carries over the usual count of its plant (0.25 to 3, 1 the usual), leafTilt (0 sprigs flat on the face to 0.9 nearly level), leafLean (-1 drooping to 2 straight up) and leafWander (0 all one way to 2 every way) which way its leaves point (left out, those of the plant), colorVariation 0 one even colour to 1 each plant along the line a clearly lighter, darker, yellower or bluer green, season the time of year its leaves are coloured for (spring, summer, autumn or winter; left out, summer; picking one sets leafColor to the colour its plant shows in that season), weather none, rain (wet and glossy) or snow (settled on what faces the sky; left out, none), stilts raises the leafy part on bare trunks trunkHeight above the ground (height is then the leafy part alone), one trunk every trunkSpacing, edging lines the foot (none, stone, brick, gravel or mulch) in a band edgingWidth wide, edgingOffset out from the sides, gaps the openings left along the line (at = metres from the start, width), seed fixes the irregular form.',
)

export type HedgeNode = z.infer<typeof HedgeNode>
export type HedgeGap = z.infer<typeof HedgeGap>
export type HedgeProfile = z.infer<typeof HedgeProfile>
export type HedgeEdging = z.infer<typeof HedgeEdging>
