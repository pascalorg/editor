import { z } from 'zod'
import { refuse } from '../agent-tools/refusal'
import { shapeSiteTerrainTool } from '../agent-tools/terrain'
import { COAST_VERBS, type CoastVerb } from '../agent-tools/terrain-coast'
import { diffuseHeights, RAISE_METRES_PER_STROKE } from '../lib/terrain-brush'
import { quantize, type TerrainField } from '../lib/terrain-field'
import type { SiteNode, SiteTerrainZone } from '../schema'
import { pointInPolygon } from '../services/plan-geometry'
import { groundOf, parseInput, samplingOf } from './terrain'
import { isCoastVerb, shapeCoast } from './terrain-coastal'
import {
  areaBounds,
  depthInsideArea,
  editingField,
  type FieldSample,
  fieldSamplesIn,
  insideArea,
  metresOf,
  propertyOf,
  requireInsideProperty,
  type ShapingArea,
  shapingAreaOf,
  terrainWriteOutcome,
} from './terrain-editing'
import type { AgentOperation } from './types'

export const shapeInput = z.strictObject(shapeSiteTerrainTool.input)

type SculptVerb = Exclude<z.infer<typeof shapeInput>['verb'], 'paint' | CoastVerb>

function shapedHeight(
  verb: SculptVerb,
  currentM: number,
  weight: number,
  heightM: number,
  smoothedM: number,
): number {
  switch (verb) {
    case 'flatten':
      return currentM + (heightM - currentM) * weight
    case 'raise':
      return currentM + heightM * weight
    case 'lower':
      return currentM - heightM * weight
    case 'smooth':
      return currentM + (smoothedM - currentM) * weight
  }
}

/**
 * The height a shaping verb works with, validated: flatten's target height
 * (required), or the metres raise/lower move — direction comes from the verb,
 * so a negative distance is meaningless. Defaults to the sculpt stroke's metre.
 */
function shapeHeightMOf(input: z.infer<typeof shapeInput>): number {
  if (input.verb === 'flatten' && input.heightM === undefined)
    refuse('invalid_input', 'flatten needs heightM, the height to flatten to.')
  if (
    (input.verb === 'raise' || input.verb === 'lower') &&
    input.heightM !== undefined &&
    input.heightM < 0
  )
    refuse(
      'invalid_input',
      'heightM for raise/lower is the metres to move, 0 or more; the verb gives the direction.',
    )
  return input.heightM ?? RAISE_METRES_PER_STROKE
}

/** Deterministic multi-octave geological value noise in [-1, +1] for rugged coastal hills & cliffs. */
function hash2(ix: number, iz: number, seed: number): number {
  let h =
    Math.imul(ix | 0, 374761393) ^ Math.imul(iz | 0, 668265263) ^ Math.imul(seed | 0, 1442695041)
  h = Math.imul(h ^ (h >>> 13), 1274126177)
  return (((h ^ (h >>> 16)) >>> 0) / 0x1_0000_0000) * 2 - 1
}

function valueNoise2D(x: number, z: number, seed: number): number {
  const ix = Math.floor(x)
  const iz = Math.floor(z)
  const fx = x - ix
  const fz = z - iz
  const ux = fx * fx * (3 - 2 * fx)
  const uz = fz * fz * (3 - 2 * fz)
  const a = hash2(ix, iz, seed)
  const b = hash2(ix + 1, iz, seed)
  const c = hash2(ix, iz + 1, seed)
  const d = hash2(ix + 1, iz + 1, seed)
  return (a + (b - a) * ux) * (1 - uz) + (c + (d - c) * ux) * uz
}

function terrainNoiseAt(x: number, z: number, seed: number): number {
  const n1 = valueNoise2D(x / 16, z / 16, seed)
  const n2 = valueNoise2D(x / 7, z / 7, seed + 31)
  const n3 = valueNoise2D(x / 3, z / 3, seed + 97)
  // Combine broad undulating ridges with sharper medium/fine rocky outcrops.
  const ridge = 1 - Math.abs(n1) * 1.4
  return Math.max(-1, Math.min(1, ridge * 0.45 + n2 * 0.35 + n3 * 0.2))
}

/** The shaped field plus the height range it moved, over the touched samples. */
function applyShaping(
  field: TerrainField,
  area: ShapingArea,
  samples: FieldSample[],
  input: z.infer<typeof shapeInput> & { verb: SculptVerb },
  heightM: number,
) {
  const strength = input.strength ?? 1
  const softness = input.softness ?? 0
  const noiseM = input.noiseM ?? 0
  const seed = input.seed ?? 1
  const smoothed = input.verb === 'smooth' ? diffuseHeights(field) : null
  const heights = new Int16Array(field.heights)
  let beforeMin = Infinity
  let beforeMax = -Infinity
  let afterMin = Infinity
  let afterMax = -Infinity
  let changedSamples = 0
  for (const sample of samples) {
    const beforeQ = field.heights[sample.index] ?? 0
    const edgeWeight =
      softness > 0 ? Math.max(0, Math.min(1, depthInsideArea(area, sample.point) / softness)) : 1
    const weight = strength * edgeWeight
    const baseNextM = shapedHeight(
      input.verb,
      metresOf(field, beforeQ),
      weight,
      heightM,
      metresOf(field, smoothed?.[sample.index] ?? beforeQ),
    )
    const nextM =
      noiseM > 0
        ? baseNextM + terrainNoiseAt(sample.point[0], sample.point[1], seed) * noiseM * weight
        : baseNextM
    const nextQ = quantize(field, nextM)
    heights[sample.index] = nextQ
    if (nextQ !== beforeQ) changedSamples++
    beforeMin = Math.min(beforeMin, metresOf(field, beforeQ))
    beforeMax = Math.max(beforeMax, metresOf(field, beforeQ))
    afterMin = Math.min(afterMin, metresOf(field, nextQ))
    afterMax = Math.max(afterMax, metresOf(field, nextQ))
  }
  return {
    heights,
    changedSamples,
    beforeMinMaxM: { minM: beforeMin, maxM: beforeMax },
    afterMinMaxM: { minM: afterMin, maxM: afterMax },
  }
}

function paintTerrainZone(site: SiteNode, input: z.infer<typeof shapeInput>, area: ShapingArea) {
  const existing = site.terrainZones ?? []
  const surface = input.surface
  if (!surface) {
    refuse(
      'invalid_input',
      'verb "paint" requires surface (grass, gravel, sand, earth, mulch, rock, moss, snow, or clear).',
    )
  }
  if (surface === 'clear' || input.strength === 0) {
    if (!input.zoneId) {
      refuse('invalid_input', 'Clearing a painted terrain zone requires zoneId.')
    }
    const next = existing.filter((zone) => zone.id !== input.zoneId)
    if (next.length === existing.length) {
      refuse('no_change', `No terrain paint zone found with zoneId "${input.zoneId}".`)
    }
    return {
      result: {
        siteId: site.id,
        zoneId: input.zoneId,
        surface: 'clear' as const,
        zonesCount: next.length,
        terrainZones: next,
      },
      changes: {
        update: [{ id: site.id, data: { terrainZones: next.length ? next : undefined } }],
      },
    }
  }
  const zoneId = input.zoneId ?? `zone_${existing.length + 1}`
  const zoneArea: SiteTerrainZone['area'] =
    area.kind === 'polygon'
      ? { kind: 'polygon', polygon: area.polygon.map(([x, z]) => [x, z] as [number, number]) }
      : { kind: 'circle', x: area.center[0], z: area.center[1], radiusM: area.radiusM }
  const zone: SiteTerrainZone = {
    id: zoneId,
    surface,
    area: zoneArea,
    ...(input.color !== undefined ? { color: input.color } : {}),
    softnessM: input.softness ?? 1,
    strength: input.strength ?? 1,
  }
  const replaced = existing.some((entry) => entry.id === zoneId)
  const next = replaced
    ? existing.map((entry) => (entry.id === zoneId ? zone : entry))
    : [...existing, zone]
  if (next.length > 64) {
    refuse('invalid_input', 'A site supports at most 64 painted terrain material zones.')
  }
  return {
    result: {
      siteId: site.id,
      zoneId,
      surface,
      zonesCount: next.length,
      terrainZones: next,
    },
    changes: {
      update: [{ id: site.id, data: { terrainZones: next } }],
    },
  }
}

export const shapeSiteTerrain: AgentOperation<z.infer<typeof shapeInput>> = (nodes, raw) => {
  const input = parseInput(shapeInput, raw)
  const { site } = groundOf(nodes)
  const property = propertyOf(site)
  const area = shapingAreaOf(input.area)
  if (input.scope !== 'context') requireInsideProperty(area, property)
  const verb = input.verb
  if (isCoastVerb(verb)) return shapeCoast(nodes, site, { ...input, verb }, area, property)
  if (input.coast)
    refuse(
      'invalid_input',
      `coast holds the settings of ${COAST_VERBS.join(', ')}, not of ${verb}.`,
    )
  if (verb === 'paint') return paintTerrainZone(site, input, area)
  const field = editingField(site, nodes, area, verb === 'smooth' ? 4 : 0.5)
  const heightM = shapeHeightMOf(input)
  const samples = fieldSamplesIn(field, areaBounds(area)).filter(
    (sample) =>
      insideArea(area, sample.point) &&
      (input.scope === 'context' || pointInPolygon(sample.point, property)),
  )
  if (!samples.length)
    refuse(
      'no_change',
      'The area holds no terrain sample inside the property; nothing was written.',
    )
  const shaped = applyShaping(field, area, samples, { ...input, verb }, heightM)
  return terrainWriteOutcome(site, nodes, field, shaped.heights, {
    changedSamples: shaped.changedSamples,
    beforeMinMaxM: shaped.beforeMinMaxM,
    afterMinMaxM: shaped.afterMinMaxM,
    touchedM2: samples.length * field.spacing * field.spacing,
    sampling: samplingOf(field, 'field_samples_in_area', samples.length),
  })
}
