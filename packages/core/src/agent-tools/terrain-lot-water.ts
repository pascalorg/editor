import { z } from 'zod'
import { measurement } from './measurement'
import { point, polygonArea, samplingOutput } from './terrain'

export const setSiteLotTool = {
  name: 'set_site_lot',
  title: 'Set site lot',
  description:
    'With an open terrain break, the new lot crossing must remain covered by its authored endpoints; otherwise refuses unsupported_geometry. Extend the break endpoints before enlarging the lot. ' +
    'Set the property polygon without rewriting existing ground, setbacks or street-edge indices. Give polygon, or both widthM and depthM for an axis-aligned rectangle centred at anchor (default the current lot bounds centre). Coordinates are site-frame [x,z] metres. New land reads the same continuous ground: authored tiles, then the frozen legacy field, then its border slope decaying over 64 metres to a horizontal context plane. That plane is the lower of datum zero and the frozen legacy minimum, or zero without a legacy field; it is an inferred continuation, not surveyed ground. Painted ground is not rewritten either: ground laid over the whole lot (Environment lay_ground with site) carries over onto new land, as grass of the same tint and height or the same surface; ground laid over part of the lot, or before that was kept, does not, and new land there stays unpainted until it is laid. Tiled ground has no fixed lot-size ceiling; facts use a bounded sampling resolution for large lots. Returns siteId, polygon, areaM2 and the sampled minM/maxM height range with resolution. Refusals: no_site, ambiguous_site, invalid_input, invalid_polygon, footprint_empty, no_terrain (unreadable persisted ground). One undo step.',
  input: {
    polygon: polygonArea.optional(),
    widthM: measurement('length', 'm', {
      positive: true,
      description: 'Rectangle width in metres; give with depthM instead of polygon.',
    }).optional(),
    depthM: measurement('length', 'm', {
      positive: true,
      description: 'Rectangle depth in metres; give with widthM instead of polygon.',
    }).optional(),
    anchor: point.optional().describe('Rectangle centre [x,z]; default current lot bounds centre.'),
  },
}

export const siteLotOutput = {
  siteId: z.string(),
  polygon: z.array(point),
  areaM2: z.number(),
  minM: z.number(),
  maxM: z.number(),
  sampling: samplingOutput,
}

const hexColor = z.string().regex(/^#[0-9a-fA-F]{6}$/)

export const setSiteWaterTool = {
  name: 'set_site_water',
  title: 'Set site water & environment geography',
  description:
    'Configure the site water geography and/or surrounding horizon terrain and biome in one call. ' +
    'Water geographies (at world elevation levelM in metres above datum; negative values sit below a plateau at y = 0; pass levelM: null to remove water, or omit levelM to update surround/biome alone): ' +
    'coast (default: open ocean/sea on shoreDirection/azimuthDeg while continuous mainland coastline and hills run left, right and inland), ' +
    'peninsula (promontory/cape with open water on 3 sides and mainland isthmus behind), ' +
    'bay (cove/inlet/fjord ahead framed by two curving headlands left and right), ' +
    'lake (bounded basin extending reachM metres with visible curving banks and far shoreline rising into hills), ' +
    'river (continuous meandering river/canal of width widthM flowing horizon-to-horizon across the front with an opposite bank), ' +
    'island (360° open sea around an island landmass, legacy alias: horizon), ' +
    'polygon (custom world [x,z] outline for a creek/pond), or lot (clipped inside the property). ' +
    'Composable orthogonal axes: shoreStyle (auto, cliff, beach with gentle sand transition, bank), ' +
    'surround (auto, flat plain, hills, mountain alpine peaks, canyon desert mesas, or real-dem from lot_from_address), ' +
    'biome (default, temperate, mediterranean, alpine with altitude snow, desert sandstone, tropical), and reliefM. ' +
    'Multiple water elevations on one site: omit waterId to configure the primary horizon/ocean/lake/river water (`site.water`), or pass waterId (e.g. "hilltop-pond") with extent "polygon" (and polygon outline) or "lot" to add/update/remove a secondary bounded water body at its own levelM without disturbing the primary ocean/water. ' +
    'Returns siteId, water, waters, environment, floodedAreaM2, dryAreaM2 and maxDepthM. Use this instead of authoring custom water items. Refusals: no_site, ambiguous_site, invalid_input. One undo step.',
  input: {
    waterId: z
      .string()
      .min(1)
      .max(64)
      .optional()
      .describe(
        'Omit for the primary site water (ocean/coast/lake/river). Pass a stable id (e.g. "hilltop-pond") to add, update or remove (levelM: null) a secondary bounded water body coexisting at its own elevation.',
      ),
    name: z
      .string()
      .min(1)
      .max(120)
      .optional()
      .describe('Optional display label for a secondary water body (when waterId is given).'),
    levelM: z
      .union([
        measurement('length', 'm', {
          min: -500,
          max: 500,
          description:
            'Water surface elevation in metres above datum (e.g. -35 for ocean below a coastal cliff).',
        }),
        z.null(),
      ])
      .optional()
      .describe(
        'Water surface elevation in metres above datum, null to remove water, or omit to update surround/biome without changing water.',
      ),
    extent: z
      .enum(['coast', 'peninsula', 'bay', 'lake', 'river', 'island', 'lot', 'polygon', 'horizon'])
      .optional()
      .describe(
        'coast (default): mainland coastline; peninsula: 3-sided cape; bay: cove/fjord between headlands; lake: bounded lake with far shore at reachM; river: meandering river of widthM; island: 360° sea; polygon: custom outline; lot: inside property.',
      ),
    shoreDirection: z
      .enum(['north', 'northeast', 'east', 'southeast', 'south', 'southwest', 'west', 'northwest'])
      .optional()
      .describe(
        'Compass direction toward open water for coast/peninsula/bay/lake/river (north = -z, south = +z, east = +x, west = -x). Auto-detected from terrain drop when omitted.',
      ),
    azimuthDeg: measurement('angle', 'deg', {
      min: 0,
      max: 360,
      description:
        'Exact bearing toward open water in degrees clockwise from north (-z = 0°, east = 90°, south = 180°, west = 270°). Overrides shoreDirection.',
    }).optional(),
    shoreOffsetM: measurement('length', 'm', {
      min: -2000,
      max: 2000,
      description:
        'Optional shoreline offset along the water direction from lot centre in metres; auto-detected from terrain contour at levelM when omitted.',
    }).optional(),
    reachM: measurement('length', 'm', {
      min: 10,
      max: 4000,
      description:
        'For lake/bay: distance across the lake to the far shore or depth of the bay in metres (default 450).',
    }).optional(),
    widthM: measurement('length', 'm', {
      min: 4,
      max: 4000,
      description:
        'For river: channel width in metres (default 60); for peninsula/bay/lake: width of the isthmus, bay mouth or lake basin.',
    }).optional(),
    shoreStyle: z
      .enum(['auto', 'cliff', 'beach', 'bank'])
      .optional()
      .describe(
        'Shoreline edge character: auto (follows terrain), cliff (steep rocky drop), beach (gentle sandy foreshore), or bank (soft vegetated slope).',
      ),
    surround: z
      .enum(['auto', 'flat', 'hills', 'mountain', 'canyon', 'real-dem'])
      .optional()
      .describe(
        'Off-lot horizon topography: auto, flat (plain/suburban), hills (rolling countryside), mountain (ridged alpine peaks/valley), canyon (stepped mesas/plateaus), or real-dem (real satellite terrain from lot_from_address).',
      ),
    biome: z
      .enum(['default', 'temperate', 'mediterranean', 'alpine', 'desert', 'tropical'])
      .optional()
      .describe(
        'Climate & surface palette for surrounding terrain and rock: default, temperate, mediterranean (golden grass + limestone), alpine (conifer + granite + snow peaks), desert (sand + terracotta sandstone), tropical.',
      ),
    reliefM: measurement('length', 'm', {
      min: 0,
      max: 400,
      description:
        'Optional macro relief amplitude in metres for procedural horizon hills/mountains.',
    }).optional(),
    polygon: z
      .array(point)
      .min(3)
      .max(512)
      .optional()
      .describe('For polygon: explicit site-frame [x,z] outline of a creek, cove or pond.'),
    color: hexColor.optional().describe('Shallow/surface water colour #rrggbb (default #266882).'),
    deepColor: hexColor.optional().describe('Deep water colour #rrggbb (default #103752).'),
    opacity: z
      .number()
      .min(0.1)
      .max(1)
      .optional()
      .describe('Water surface opacity 0.1..1 (default 0.94).'),
  },
}

export const siteWaterOutput = {
  siteId: z.string(),
  water: z
    .object({
      levelM: z.number(),
      color: z.string().optional(),
      deepColor: z.string().optional(),
      opacity: z.number().optional(),
      extent: z
        .enum(['coast', 'peninsula', 'bay', 'lake', 'river', 'island', 'lot', 'polygon', 'horizon'])
        .optional(),
      shoreDirection: z
        .enum([
          'north',
          'northeast',
          'east',
          'southeast',
          'south',
          'southwest',
          'west',
          'northwest',
        ])
        .optional(),
      azimuthDeg: z.number().optional(),
      shoreOffsetM: z.number().optional(),
      reachM: z.number().optional(),
      widthM: z.number().optional(),
      shoreStyle: z.enum(['auto', 'cliff', 'beach', 'bank']).optional(),
      polygon: z.array(point).optional(),
    })
    .nullable(),
  waters: z
    .array(
      z.object({
        id: z.string(),
        name: z.string().optional(),
        levelM: z.number(),
        color: z.string().optional(),
        deepColor: z.string().optional(),
        opacity: z.number().optional(),
        extent: z
          .enum([
            'coast',
            'peninsula',
            'bay',
            'lake',
            'river',
            'island',
            'lot',
            'polygon',
            'horizon',
          ])
          .optional(),
        polygon: z.array(point).optional(),
      }),
    )
    .optional(),
  environment: z
    .object({
      surround: z.enum(['auto', 'flat', 'hills', 'mountain', 'canyon', 'real-dem']).optional(),
      biome: z
        .enum(['default', 'temperate', 'mediterranean', 'alpine', 'desert', 'tropical'])
        .optional(),
      reliefM: z.number().optional(),
      hasRealDem: z.boolean().optional(),
    })
    .optional(),
  floodedAreaM2: z.number(),
  dryAreaM2: z.number(),
  maxDepthM: z.number(),
}
