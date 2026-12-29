// lib/scenegraph/schema/nodes/site.ts

import dedent from 'dedent'
import { z } from 'zod'
import { AssetUrl } from '../asset-url'
import { BaseNode, nodeType, objectId } from '../base'
import { SitePresentation } from '../site-presentation'
import { TerrainData } from '../terrain'
import { WallTypeDefinition } from '../wall-type'
import { SiteAddress, SiteParcel, SiteSetbacks } from './site-facts'

export const SiteSurroundDem = z
  .object({
    origin: z.tuple([z.number().finite(), z.number().finite()]),
    spacingM: z.number().finite().positive(),
    cols: z.number().int().min(3).max(65),
    rows: z.number().int().min(3).max(65),
    /** Row-major elevations in metres in the site frame (relative to the site datum). */
    heights: z.array(z.number().finite()),
  })
  .refine((grid) => grid.heights.length === grid.cols * grid.rows, {
    message: 'Expected one elevation per DEM cell',
  })
export type SiteSurroundDem = z.infer<typeof SiteSurroundDem>

// 2D Polygon
const PropertyLineData = z.object({
  type: z.literal('polygon'),
  points: z.array(z.tuple([z.number(), z.number()])),
})

export const SHORE_DIRECTIONS = [
  'north',
  'northeast',
  'east',
  'southeast',
  'south',
  'southwest',
  'west',
  'northwest',
] as const
export type ShoreDirection = (typeof SHORE_DIRECTIONS)[number]

export const WATER_EXTENTS = [
  'coast',
  'peninsula',
  'bay',
  'lake',
  'river',
  'island',
  'lot',
  'polygon',
  'horizon',
] as const
export type WaterExtent = (typeof WATER_EXTENTS)[number]

export const SHORE_STYLES = ['auto', 'cliff', 'beach', 'bank'] as const
export type ShoreStyle = (typeof SHORE_STYLES)[number]

export const SURROUND_PROFILES = [
  'auto',
  'flat',
  'hills',
  'mountain',
  'canyon',
  'real-dem',
] as const
export type SurroundProfile = (typeof SURROUND_PROFILES)[number]

export const ENVIRONMENT_BIOMES = [
  'default',
  'temperate',
  'mediterranean',
  'alpine',
  'desert',
  'tropical',
] as const
export type EnvironmentBiome = (typeof ENVIRONMENT_BIOMES)[number]

/**
 * Composable off-lot horizon topography and biome settings, orthogonal to `site.water`:
 * any water geography (`coast`, `peninsula`, `bay`, `lake`, `river`, `island`, or none) can combine
 * freely with any surround relief (`flat`, `hills`, `mountain`, `canyon`, `real-dem`) and climate
 * biome (`temperate`, `mediterranean`, `alpine`, `desert`, `tropical`).
 */
export const SiteEnvironment = z.object({
  surround: z.string().optional(),
  biome: z.string().optional(),
  /** Macro relief amplitude in metres for procedural horizons (0 = flat). */
  reliefM: z.number().finite().nonnegative().optional(),
  /** Optional real-world wide-area DEM grid sampled around a geocoded address. */
  surroundDem: SiteSurroundDem.optional(),
})
export type SiteEnvironment = z.infer<typeof SiteEnvironment>

/**
 * Optional water / ocean / lake / river surface rendered on and around the site:
 * - `coast`: ocean/sea on `shoreDirection` (or `azimuthDeg`) out to the horizon, with continuous
 *   mainland coastline and hills extending left, right, and inland.
 * - `peninsula`: promontory / headland jutting into open water on 3 sides (~240–270°), connected
 *   to mainland hills behind (`-shoreDirection`).
 * - `bay`: cove / inlet / fjord ahead framed by two curving headlands wrapping forward left & right.
 * - `lake`: bounded freshwater basin extending `reachM` metres along `shoreDirection` with visible
 *   curving side banks and far shoreline rising back into hills.
 * - `river`: continuous meandering river / canal of width `widthM` flowing horizon-to-horizon
 *   across the front of the lot with an opposite bank rising into surrounding terrain.
 * - `island` (or legacy `horizon`): 360° open water surrounding the landmass out to the horizon.
 * - `polygon`: explicit custom `[x, z]` water footprint (creek, irregular pond, canal).
 * - `lot`: water clipped strictly inside the site's lot polygon.
 */
export const SiteWater = z.object({
  levelM: z.number().finite(),
  color: z.string().optional(),
  deepColor: z.string().optional(),
  opacity: z.number().min(0.1).max(1).optional(),
  extent: z.enum(WATER_EXTENTS).optional(),
  shoreDirection: z.enum(SHORE_DIRECTIONS).optional(),
  azimuthDeg: z.number().finite().min(0).max(360).optional(),
  shoreOffsetM: z.number().finite().optional(),
  reachM: z.number().finite().min(10).max(4000).optional(),
  widthM: z.number().finite().min(4).max(4000).optional(),
  shoreStyle: z.string().optional(),
  polygon: z
    .array(z.tuple([z.number().finite(), z.number().finite()]))
    .min(3)
    .max(512)
    .optional(),
})
export type SiteWater = z.infer<typeof SiteWater>

/** Named secondary bounded water body (e.g. hilltop pond, courtyard basin, upper creek) layered independently of `site.water`. */
export const SiteWaterBody = SiteWater.extend({
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(120).optional(),
})
export type SiteWaterBody = z.infer<typeof SiteWaterBody>

/** Ground material surface kinds paintable directly onto sculpted terrain slopes via `shape_site_terrain(verb: 'paint')`. */
export const TERRAIN_SURFACE_KINDS = [
  'grass',
  'gravel',
  'sand',
  'earth',
  'mulch',
  'rock',
  'moss',
  'snow',
] as const
export type TerrainSurfaceKind = (typeof TERRAIN_SURFACE_KINDS)[number]

export const SiteTerrainZoneArea = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('polygon'),
    polygon: z.array(z.tuple([z.number().finite(), z.number().finite()])).min(3),
  }),
  z.object({
    kind: z.literal('circle'),
    x: z.number().finite(),
    z: z.number().finite(),
    radiusM: z.number().finite().positive(),
  }),
])
export type SiteTerrainZoneArea = z.infer<typeof SiteTerrainZoneArea>

/** Soft-feathered ground material zone painted over sculpted terrain (gravel, sand, earth, mulch, rock, etc.). */
export const SiteTerrainZone = z.object({
  id: z.string(),
  surface: z.string(),
  area: SiteTerrainZoneArea,
  color: z.string().optional(),
  softnessM: z.number().finite().nonnegative().optional(),
  strength: z.number().finite().min(0).max(1).optional(),
})
export type SiteTerrainZone = z.infer<typeof SiteTerrainZone>

/** A context building past the lot, drawn as plain massing around the buildable site. */
export const SiteSurroundingBuilding = z.object({
  id: z.string(),
  footprint: z
    .array(z.tuple([z.number().finite(), z.number().finite()]))
    .min(3)
    .max(64),
  baseElevationM: z.number().finite(),
  heightM: z.number().finite().positive().max(600),
  roofStyle: z.enum(['flat', 'gabled']).optional(),
  roofPitchDeg: z.number().finite().min(0).max(60).optional(),
  wallColorHex: z.string().optional(),
  roofColorHex: z.string().optional(),
  floorHeightM: z.number().finite().positive().optional(),
  windowRatio: z.number().finite().min(0).max(0.85).optional(),
})
export type SiteSurroundingBuilding = z.infer<typeof SiteSurroundingBuilding>

/** Persistable generated terrain world-space texture overlay (ortho albedo, erosion, biome splat, fog mask). */
export const SiteTerrainGenOverlay = z.object({
  originX: z.number().finite(),
  originZ: z.number().finite(),
  spanX: z.number().finite().positive(),
  spanZ: z.number().finite().positive(),
  width: z.number().int().min(1).max(2048),
  height: z.number().int().min(1).max(2048),
  albedoUrl: AssetUrl.optional(),
  erosionUrl: AssetUrl.optional(),
  biomeSplatUrl: AssetUrl.optional(),
  fogMaskUrl: AssetUrl.optional(),
  albedoStrength: z.number().finite().min(0).max(1).optional(),
  erosionStrength: z.number().finite().min(0).max(1).optional(),
  undergrowthStrength: z.number().finite().min(0).max(1).optional(),
  snowStrength: z.number().finite().min(0).max(1).optional(),
  microGrainStrength: z.number().finite().min(0).max(0.6).optional(),
  fogParams: z
    .object({
      fogColorHex: z.string().optional(),
      sunScatterHex: z.string().optional(),
      sunDirection: z
        .tuple([z.number().finite(), z.number().finite(), z.number().finite()])
        .optional(),
      intensity: z.number().finite().min(0).max(1).optional(),
      startDistanceM: z.number().finite().min(0).optional(),
      endDistanceM: z.number().finite().positive().optional(),
      altitudeBaseM: z.number().finite().optional(),
      altitudeFalloff: z.number().finite().positive().optional(),
    })
    .optional(),
})
export type SiteTerrainGenOverlay = z.infer<typeof SiteTerrainGenOverlay>

export const SiteTerrainRoadSegment = z.object({
  id: z.string().optional(),
  widthM: z.number().finite().positive().max(64).default(6),
  kind: z.enum(['avenue', 'street', 'path']).default('street'),
  sidewalk: z.boolean().optional(),
  points: z.array(z.tuple([z.number().finite(), z.number().finite()])).min(2),
})
export type SiteTerrainRoadSegment = z.infer<typeof SiteTerrainRoadSegment>

export const SiteTerrainRoadIntersection = z.object({
  x: z.number().finite(),
  z: z.number().finite(),
  radiusM: z.number().finite().positive().max(64).default(4),
  arms: z
    .array(
      z.object({
        angle: z.number().finite(),
        widthM: z.number().finite().positive(),
      }),
    )
    .optional(),
})
export type SiteTerrainRoadIntersection = z.infer<typeof SiteTerrainRoadIntersection>

export const SiteTerrainRoads = z.object({
  roads: z.array(SiteTerrainRoadSegment).max(256),
  intersections: z.array(SiteTerrainRoadIntersection).max(256).optional(),
})
export type SiteTerrainRoads = z.infer<typeof SiteTerrainRoads>

/**
 * What the site keeps of a Pascal Map location dossier
 * (https://map.pascal.app/api/docs): when it was assembled, the point and
 * address it was evaluated at, every section's status / summary / source,
 * and the geometry-free data of the sections the plan set acts on. Loose
 * records on purpose — the platform adds fields without a version bump and
 * the plan set ignores what it does not know. A section that did not answer
 * (`not_covered` / `not_available`) is recorded as such: never a negative
 * finding.
 */
const DossierSectionRecord = z
  .object({
    status: z.string(),
    summary: z.string().optional(),
    reason: z.string().optional(),
    source: z
      .object({
        name: z.string().optional(),
        kind: z.string().optional(),
        vintage: z.string().optional(),
        attribution: z.string().optional(),
      })
      .optional(),
  })
  .passthrough()
const Facts = z.record(z.string(), z.unknown())
export const SiteDossier = z
  .object({
    provider: z.string(),
    asOf: z.string(),
    point: z
      .object({
        lat: z.number().optional(),
        lng: z.number().optional(),
        source: z.string().optional(),
      })
      .optional(),
    address: z
      .object({ formatted: z.string().optional(), precision: z.string().optional() })
      .optional(),
    sections: z.record(z.string(), DossierSectionRecord),
    parcel: Facts.optional(),
    flood: Facts.optional(),
    codeBasis: Facts.optional(),
    zoning: Facts.optional(),
    utilities: Facts.optional(),
    soils: Facts.optional(),
    wetlands: Facts.optional(),
    structures: Facts.optional(),
    elevation: Facts.optional(),
    boundaries: Facts.optional(),
  })
  .passthrough()
export type SiteDossier = z.infer<typeof SiteDossier>

export const SiteNode = BaseNode.extend({
  id: objectId('site'),
  type: nodeType('site'),
  // Specific props
  polygon: PropertyLineData.optional().default({
    type: 'polygon',
    // Default 30x30 square centered at origin
    points: [
      [-15, -15],
      [15, -15],
      [15, 15],
      [-15, 15],
    ],
  }),
  /**
   * Sculpted ground. Absent means flat ground at the datum — the state every
   * scene that predates terrain is in, and the state an untouched site stays in
   * so ~11 KB of base64 zeroes does not land in every saved scene.
   */
  terrain: TerrainData.optional(),
  /** Hide site ground, including sculpted terrain, and the horizon when other geometry supplies them. */
  showGround: z.boolean().optional(),
  presentation: SitePresentation.optional(),
  /**
   * Address + parcel provenance. All optional so every scene that predates
   * the parcel service keeps loading unchanged.
   */
  address: SiteAddress.optional(),
  parcel: SiteParcel.optional(),
  /** Required yards in METRES (the UI takes feet and converts). */
  setbacks: SiteSetbacks.optional(),
  /** Where the setback numbers came from — 'zoning-code', 'manual', a citation. */
  setbacksSource: z.string().optional(),
  /** Zoning district label, e.g. 'RS-60'. */
  zone: z.string().optional(),
  /**
   * Index into `polygon.points` of the edge that faces the street — the edge
   * that takes the FRONT setback. The edge runs from point[frontEdge] to
   * point[(frontEdge + 1) % n]. Undefined = derive the most north-facing edge.
   */
  frontEdge: z.number().int().nonnegative().optional(),
  /** Every edge that fronts a street per the parcel fabric (a corner lot has two or more); the front is one of them. */
  streetEdges: z.array(z.number().int().nonnegative()).optional(),
  /** The corner sight (clear-vision) triangle's leg along each right-of-way line, metres; absent = none drawn. */
  sightTriangle: z.number().nonnegative().optional(),
  /** Rotation of true north relative to plan −z (up), RADIANS, clockwise. */
  northRotation: z.number().optional(),
  /** The Pascal Map dossier the lot was dropped in with — see SiteDossier. */
  dossier: SiteDossier.optional(),
  /**
   * Contour interval for the site plan's terrain lines, in metres.
   * Absent = 12 in; 0 = no contours. The generate panel's terrain setting.
   */
  contourInterval: z.number().nonnegative().optional(),
  /** Draw the contour lines on the 3D ground too (thin, translucent black). Default off. */
  contours3d: z.boolean().optional(),
  /**
   * Surveyed contour lines in the site frame (metres, x east, z south) —
   * the Pascal Map dossier's USGS 3DEP bare-earth 1-ft lines, converted to metres.
   * The site plan draws these when present (at the chosen interval) instead
   * of contouring the heightfield.
   */
  terrainContours: z
    .object({
      datum: z.string(),
      interval: z.number().positive(),
      source: z.string().optional(),
      lines: z.array(
        z.object({
          elevation: z.number(),
          points: z.array(z.tuple([z.number(), z.number()])),
        }),
      ),
    })
    .optional(),
  /**
   * The project's own wall types (`WallTypeDefinition`), listed beside the presets where walls
   * are drafted. Absent = none, the state every scene that predates them loads in.
   */
  wallTypes: z.array(WallTypeDefinition).max(64).optional(),
  /**
   * Which terrain model draws the lot: 1 (or absent) its own heightfield, 2 that field with terrain
   * tiles, breaks and graded ramps over it.
   */
  terrainVersion: z.union([z.literal(1), z.literal(2)]).optional(),
  /** Optional surface finishes on the site (`ground` and `rock` slots). */
  slots: z.record(z.string(), z.string()).optional(),
  /** Optional native water surface (ocean, peninsula, bay, lake, river, island) at world elevation `levelM`. */
  water: SiteWater.optional(),
  /** Optional additional bounded water bodies (e.g. hilltop pond, upper creek) at their own `levelM`, coexisting with `water`. */
  waters: z.array(SiteWaterBody).max(16).optional(),
  /** Optional local ground material zones painted onto terrain slopes (gravel, sand, earth, mulch, rock, moss). */
  terrainZones: z.array(SiteTerrainZone).optional(),
  /** Optional composable off-lot horizon topography (`surround`, `surroundDem`) and climate `biome`. */
  environment: SiteEnvironment.optional(),
  /** Context buildings around the lot, drawn as static massing with a schematic skyline behind them. */
  surroundingBuildings: z.array(SiteSurroundingBuilding).max(512).optional(),
  /** Optional generated terrain world-space overlay textures (ortho albedo, erosion, biome splat, fog mask). */
  terrainGenOverlay: SiteTerrainGenOverlay.optional(),
  /** Optional procedural 3D spline road network with crowned asphalt, sidewalks, and intersection aprons. */
  terrainRoads: SiteTerrainRoads.optional(),
  children: z.array(z.string()).default([]),
}).describe(
  dedent`
  Site node - used to represent a site
  - polygon: polygon data (metres, x east, z south, origin = geocoded point)
  - terrain: optional sculpted heightfield; absent means flat ground
  - showGround: false hides site ground (including sculpted terrain) and horizon in 3D; buildings and parcel lines remain
  - presentation: optional project rendering defaults (theme, lighting, exposure, shading, edges and postprocessing); local viewer choices override them
  - address / parcel: civic address + GIS parcel provenance (optional)
  - setbacks: required yards in metres; setbacksSource / zone cite them
  - frontEdge: index of the street-facing polygon edge
  - northRotation: true north offset from plan up, radians
  - wallTypes: the project's own wall types: { id: 'custom-…', label, assembly } with the layers listed from the exterior face around one core
  - terrainVersion: 1 (or absent) for a lot sculpted as one heightfield, 2 for one with terrain tiles, breaks and ramps
  - slots: optional surface finishes (ground, rock)
  - children: array of child node ids (buildings, items)
  `,
)

export type SiteNode = z.infer<typeof SiteNode>
