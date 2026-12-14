import { z } from 'zod'
import {
  HEDGE_EDGINGS,
  HEDGE_LIMITS,
  HEDGE_PLANTS,
  HEDGE_PROFILES,
} from '../schema/nodes/hedge-limits'
import { measurement } from './measurement'
import { NodeId } from './node-id'

const point = z.array(measurement('length', 'm')).length(2)

/** A hedge longer than this is refused: plant it as several. */
export const HEDGE_MAX_LENGTH_M = 400

export const addHedgeTool = {
  name: 'add_hedge',
  title: 'Add or change a hedge',
  description:
    "Add a hedge planted along a line on a Site's ground, or change one by hedgeId. The line is points in order, or a side of the lot (boundary). The hedge follows the Site ground and ground-storey slabs, steps across changes of support height, and is stored as its line and numbers, never as a mesh; its irregular form follows from them and seed. Site frame, metres. Returns facts: the length of the smoothed line and the length planted, every opening asked for with where it was left or why it was not, the ground under it, and its triangle count. Refuses, before building anything: neither or both of points and boundary (hedge_line_required), two points closer than 10 cm (hedge_side_too_short), a line over 400 m (hedge_too_long), a lot with no such side (hedge_no_boundary) or a side of more than 64 corners (hedge_too_many_points), openings that leave nothing planted (hedge_all_open), an unknown hedgeId, Site or building, changing an existing hedge's Site (hedge_site_mismatch), or a building on another Site (building_site_mismatch).",
  input: {
    hedgeId: NodeId.optional().describe(
      'A hedge to change; omit to add one. Only the fields you give change.',
    ),
    siteId: NodeId.optional().describe('Owning Site id; omit when the scene has one Site.'),
    buildingId: NodeId.optional().describe(
      "Give points and openings in this building's plan frame (the one its walls and fences use) instead of the Site's; they are stored in the Site's frame.",
    ),
    name: z.string().min(1).max(120).optional(),
    points: z
      .array(point)
      .min(HEDGE_LIMITS.minPoints)
      .max(HEDGE_LIMITS.maxPoints)
      .optional()
      .describe('Centreline points [x, z] in metres, in order: 2 to 64. Give points or boundary.'),
    boundary: z
      .strictObject({
        side: z
          .enum(['front', 'rear', 'left', 'right', 'all'])
          .describe(
            "The lot's edges with that role (front is the street); all is the whole outline, closed.",
          ),
        insetM: measurement('length', 'm', { min: 0, max: 1000 })
          .optional()
          .describe(
            'How far inside the lot line the centreline stands (default half the width: the outer face on the lot line).',
          ),
      })
      .optional()
      .describe('Plant along a side of the lot instead of points.'),
    closed: z
      .boolean()
      .optional()
      .describe('Ring back to the first point (3 points or more). Default false.'),
    curve: z
      .boolean()
      .optional()
      .describe(
        'true bends the line smoothly through the points; false (default) keeps the sides straight and rounds the corners.',
      ),
    height: measurement('length', 'm', {
      min: HEDGE_LIMITS.minHeight,
      max: HEDGE_LIMITS.maxHeight,
    })
      .optional()
      .describe('Height above the ground (default 1.2 m).'),
    width: measurement('length', 'm', { min: HEDGE_LIMITS.minWidth, max: HEDGE_LIMITS.maxWidth })
      .optional()
      .describe('Width across (default 0.7 m).'),
    clip: z
      .number()
      .min(0)
      .max(1)
      .optional()
      .describe(
        '0 left to grow (uneven outline, rounded, shoots above the top) to 1 freshly clipped (straight sides, flat top). Default 1.',
      ),
    profile: z
      .enum(HEDGE_PROFILES)
      .optional()
      .describe(
        'The clipped section: box (flat top, upright sides; default), tapered (narrower at the top), rounded (domed top on upright sides) or arched (one arch from foot to crown). Left to grow, every profile loosens toward an arch.',
      ),
    species: z
      .enum(HEDGE_PLANTS)
      .optional()
      .describe(
        'The plant it is grown from, stored: it shapes and arranges the leaves (needles in two ranks for yew, small paired leaves for boxwood, level shingled sprays for beech and hornbeam, long glossy leaves for laurel, feathery fronds for leylandii). A plant also sets leafSize, leafColor and profile to its usual ones (height and width stay as they are), and points its leaves its own way (clearing leafTilt, leafLean and leafWander); any of those you also give wins. default (the one a new hedge gets) is plain foliage and changes nothing else.',
      ),
    leafSize: measurement('length', 'm', {
      min: HEDGE_LIMITS.minLeafSize,
      max: HEDGE_LIMITS.maxLeafSize,
    })
      .optional()
      .describe('Length of a leaf (default 0.09 m).'),
    leafColor: z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/)
      .optional()
      .describe('Leaf colour as #rrggbb (default #4c8a32).'),
    bodyColor: z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/)
      .nullable()
      .optional()
      .describe(
        'Colour of the body seen between the leaves, #rrggbb. Left out, a shade of the leaf colour that follows it; null goes back to that.',
      ),
    colorVariation: z
      .number()
      .min(0)
      .max(1)
      .optional()
      .describe(
        '0 one even colour (default) to 1 each plant along the line a clearly lighter, darker, yellower or bluer green, as a hedge of many plants grows.',
      ),
    leafDensity: z
      .number()
      .min(HEDGE_LIMITS.minLeafDensity)
      .max(HEDGE_LIMITS.maxLeafDensity)
      .optional()
      .describe(
        "Leaves over the plant's own count: 0.25 sparse to 3 dense, 1 its own (default). Kept when the plant changes. A very dense hedge is thinned to the leaf cap.",
      ),
    leafTilt: z
      .number()
      .min(0)
      .max(HEDGE_LIMITS.maxLeafTilt)
      .optional()
      .describe(
        "How far each sprig stands out of the face toward level: 0 flat on the face to 0.9 nearly level, like shingles. Left out, the plant's own (beech about 0.65, boxwood 0.04). No effect on the default plant.",
      ),
    leafLean: z
      .number()
      .min(HEDGE_LIMITS.minLeafLean)
      .max(HEDGE_LIMITS.maxLeafLean)
      .optional()
      .describe(
        "How strongly sprigs turn up: -1 drooping, 0.5 a little up, 2 straight up (privet 1). Left out, the plant's own. No effect on the default plant.",
      ),
    leafWander: z
      .number()
      .min(0)
      .max(HEDGE_LIMITS.maxLeafWander)
      .optional()
      .describe(
        "How far sprigs stray at random from outward and up: 0 all one way to 2 every which way (boxwood 1.6, beech 0.9). Left out, the plant's own. No effect on the default plant.",
      ),
    stilts: z
      .boolean()
      .optional()
      .describe(
        'Raise the leafy part on bare trunks, as a pleached or stilt hedge: height is then the leafy part alone. Default false.',
      ),
    trunkHeight: measurement('length', 'm', {
      min: HEDGE_LIMITS.minTrunkHeight,
      max: HEDGE_LIMITS.maxTrunkHeight,
    })
      .optional()
      .describe('On stilts, the clear trunk from the ground to the leafy part (default 1.8 m).'),
    trunkSpacing: measurement('length', 'm', {
      min: HEDGE_LIMITS.minTrunkSpacing,
      max: HEDGE_LIMITS.maxTrunkSpacing,
    })
      .optional()
      .describe('On stilts, about how far apart the trunks stand (default 1.5 m).'),
    edging: z
      .enum(HEDGE_EDGINGS)
      .optional()
      .describe(
        'What lines the foot of the hedge: none (default), stone or brick blocks, or a strip of gravel or mulch, round both sides and the ends.',
      ),
    edgingWidth: measurement('length', 'm', {
      min: HEDGE_LIMITS.minEdgingWidth,
      max: HEDGE_LIMITS.maxEdgingWidth,
    })
      .optional()
      .describe('Width of the edging band (default 0.25 m).'),
    edgingOffset: measurement('length', 'm', { min: 0, max: HEDGE_LIMITS.maxEdgingOffset })
      .optional()
      .describe('Bare ground left between the hedge and its edging (default 0.1 m).'),
    gaps: z
      .array(
        z.strictObject({
          at: point.describe(
            'Where the opening is centred, [x, z]: the nearest place on the line is opened.',
          ),
          width: measurement('length', 'm', {
            min: HEDGE_LIMITS.minGapWidth,
            max: HEDGE_LIMITS.maxGapWidth,
          }).describe('Clear width of the opening along the line.'),
        }),
      )
      .max(HEDGE_LIMITS.maxGaps)
      .optional()
      .describe(
        'Openings left for gates and paths, at most 16. Given on a change, they replace the openings the hedge had.',
      ),
    seed: z
      .number()
      .int()
      .optional()
      .describe('Fixes the irregular form; another seed, another hedge of the same numbers.'),
  },
}
