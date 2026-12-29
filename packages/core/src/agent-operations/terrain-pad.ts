import { z } from 'zod'
import { isAgentRefusal, refuse } from '../agent-tools/refusal'
import { carveTerrainPadTool } from '../agent-tools/terrain'
import { validateTerrainBreak } from '../lib/terrain-break-checks'
import {
  DEFAULT_TERRAIN_SPACING,
  heightAt,
  quantize,
  slopeAt,
  type TerrainField,
} from '../lib/terrain-field'
import { persistedTerrainFieldOf } from '../lib/terrain-source-persisted'
import type { SiteNode } from '../schema'
import { pointInPolygon, polygonArea, polygonBounds, type Vec2 } from '../services/plan-geometry'
import useLiveTerrain from '../store/use-live-terrain'
import {
  edgeSamples,
  flatFieldOver,
  footprintOf,
  gridFor,
  groundOf,
  interiorSamples,
  parseInput,
  polygonEdges,
  samplingOf,
  segmentPoints,
  segmentSteps,
  type TerrainSample,
} from './terrain'
import { addTerrainBreak } from './terrain-break'
import {
  depthInsideArea,
  editingField,
  type FieldSample,
  fieldSamplesIn,
  insideArea,
  metresOf,
  propertyOf,
  requireInsideProperty,
  requireLatticeBudget,
  type ShapingArea,
  terrainWriteOutcome,
} from './terrain-editing'
import type { AgentOperation, SceneNodes } from './types'

const padInput = z.strictObject(carveTerrainPadTool.input)

function retainingHeights(field: TerrainField, pad: Vec2[], padHeightM: number) {
  return polygonEdges(pad).map(([from, to]) => {
    const points = segmentPoints(from, to, segmentSteps(from, to, field.spacing))
    const highest = Math.max(...points.map((point) => heightAt(field, point[0], point[1])))
    return { from, to, heightM: Math.max(0, highest - padHeightM) }
  })
}

function steepestBlendSlopeDeg(
  after: TerrainField,
  padArea: ShapingArea,
  ring: FieldSample[],
): number {
  const outside = ring.filter((sample) => !insideArea(padArea, sample.point))
  const points = outside.length
    ? outside.map((sample) => sample.point)
    : polygonEdges(padArea.kind === 'polygon' ? padArea.polygon : []).flatMap(([from, to]) =>
        segmentPoints(from, to, segmentSteps(from, to, after.spacing)),
      )
  if (!points.length) return 0
  return points.reduce(
    (max, point) => Math.max(max, (slopeAt(after, point[0], point[1]) * 180) / Math.PI),
    0,
  )
}

/** Samples in the pad plus its blend ring, clipped to the property. */
function padRingSamples(
  field: TerrainField,
  padArea: { kind: 'polygon'; polygon: Vec2[] },
  blendM: number,
  property: Vec2[] | null,
) {
  const bounds = polygonBounds(padArea.polygon)
  const ring = fieldSamplesIn(field, {
    minX: bounds.minX - blendM,
    minZ: bounds.minZ - blendM,
    maxX: bounds.maxX + blendM,
    maxZ: bounds.maxZ + blendM,
  }).filter((sample) => !property || pointInPolygon(sample.point, property))
  const padSamples = ring.filter((sample) => insideArea(padArea, sample.point))
  if (!padSamples.length)
    refuse(
      'pad_too_small',
      'No field sample falls inside the pad; at this spacing the pad cannot be levelled.',
    )
  return { ring, padSamples }
}

/** The carved field plus its earthwork, integrated sample by sample. */
function carvedHeights(
  field: TerrainField,
  padArea: ShapingArea,
  ring: FieldSample[],
  targetQ: number,
  blendM: number,
  property: Vec2[],
) {
  const padHeightM = metresOf(field, targetQ)
  const heights = new Int16Array(field.heights)
  const cellM2 = field.spacing * field.spacing
  let cutVolumeM3 = 0
  let fillVolumeM3 = 0
  let changedSamples = 0
  for (const sample of ring) {
    const beforeQ = field.heights[sample.index] ?? 0
    let nextQ = beforeQ
    if (insideArea(padArea, sample.point)) {
      nextQ = targetQ
    } else if (blendM > 0) {
      const depth = depthInsideArea(padArea, sample.point)
      if (depth > -blendM) {
        const weight = 1 + depth / blendM
        const blendedQ = quantize(
          field,
          metresOf(field, beforeQ) + (padHeightM - metresOf(field, beforeQ)) * weight,
        )
        // The ring only cuts: a sample below pad height would be raised by
        // the lerp, and raising ground outside the pad — filling a dip the
        // pad never asked about — is not this tool's to do.
        nextQ = Math.min(beforeQ, blendedQ)
      }
    }
    heights[sample.index] = nextQ
    const movedM = metresOf(field, nextQ - beforeQ)
    if (movedM !== 0) changedSamples++
    if (pointInPolygon(sample.point, property)) {
      if (movedM < 0) cutVolumeM3 += -movedM * cellM2
      else fillVolumeM3 += movedM * cellM2
    }
  }
  return { heights, cutVolumeM3, fillVolumeM3, changedSamples }
}

function closedCounterclockwise(pad: Vec2[]): Vec2[] {
  const signedArea = pad.reduce((sum, from, index) => {
    const to = pad[(index + 1) % pad.length]
    return to ? sum + from[0] * to[1] - to[0] * from[1] : sum
  }, 0)
  const ordered = signedArea >= 0 ? pad : [...pad].reverse()
  const first = ordered[0]
  return first ? [...ordered, first] : ordered
}

function sharpPadEarthwork(samples: TerrainSample[], property: Vec2[], padHeightM: number) {
  const lotSamples = samples.filter((sample) => pointInPolygon([sample.x, sample.z], property))
  const cutVolumeM3 = lotSamples.reduce(
    (sum, sample) => sum + Math.max(0, sample.yM - padHeightM) * sample.areaM2,
    0,
  )
  const fillVolumeM3 = lotSamples.reduce(
    (sum, sample) => sum + Math.max(0, padHeightM - sample.yM) * sample.areaM2,
    0,
  )
  return {
    cutVolumeM3,
    fillVolumeM3,
    netM3: cutVolumeM3 - fillVolumeM3,
    sampleCount: lotSamples.length,
  }
}

function sharpPadEdgeHeights(field: TerrainField, pad: Vec2[], padHeightM: number) {
  return polygonEdges(pad).map(([from, to]) => ({
    from,
    to,
    heightM: Math.max(
      ...segmentPoints(from, to, segmentSteps(from, to, field.spacing)).map(([x, z]) =>
        Math.abs(heightAt(field, x, z) - padHeightM),
      ),
    ),
  }))
}

type PadEdgeKind = 'cliff' | 'retaining' | 'soil'

function sharpPadOutcome(
  nodes: SceneNodes,
  input: z.infer<typeof padInput>,
  site: SiteNode,
  pad: Vec2[],
  context: Parameters<typeof addTerrainBreak>[2],
  kind: PadEdgeKind,
) {
  if (input.blendM) refuse('invalid_input', 'Sharp pad edges cannot also have a blendM slope.')
  const field = persistedTerrainFieldOf(site, nodes) ?? flatFieldOver(pad)
  const samples = interiorSamples(field, pad, gridFor(pad, DEFAULT_TERRAIN_SPACING))
  const boundary = edgeSamples(field, pad, DEFAULT_TERRAIN_SPACING)
  const highestM = Math.max(
    ...samples.map((sample) => sample.yM),
    ...boundary.samples.map((sample) => sample.yM),
  )
  const padHeightM = input.padHeightM ?? highestM - (input.padFromHighestM ?? 0)
  const { sampleCount, ...earthwork } = sharpPadEarthwork(samples, propertyOf(site), padHeightM)
  const retainingHeightM = sharpPadEdgeHeights(field, pad, padHeightM)
  // The lattice write refuses a pad that moves nothing, to the half centimetre of its height step;
  // the face of a pad that stands on the ground would be a break of no height.
  if (
    kind === 'soil' &&
    earthwork.cutVolumeM3 + earthwork.fillVolumeM3 < 0.005 * polygonArea(pad) &&
    retainingHeightM.every((edge) => edge.heightM <= 0.005)
  )
    refuse('no_change', 'The ground already stands at the pad height; nothing was written.')
  const outcome = addTerrainBreak(
    nodes,
    {
      line: closedCounterclockwise(pad),
      kind,
      left: padHeightM,
      right: 'ground',
      scope: input.scope,
    },
    context,
  )
  useLiveTerrain.getState().end(site.id)
  return {
    ...outcome,
    result: {
      ...earthwork,
      padAreaM2: polygonArea(pad),
      padHeightM,
      maxSlopeIntoPadDeg: retainingHeightM.some((edge) => edge.heightM > 0) ? 90 : 0,
      retainingHeightM,
      changedSamples: 0,
      breaks: [outcome.result],
      sampling: samplingOf(field, 'midpoint_plan_area_integral', sampleCount),
    },
  }
}

/** The write lattice has a sample in the pad: the contract of a pad, whatever its edge. */
function padHoldsLatticeSample(pad: Vec2[]): boolean {
  const bounds = polygonBounds(pad)
  requireLatticeBudget(bounds, pad.length)
  const step = DEFAULT_TERRAIN_SPACING
  for (let ix = Math.ceil(bounds.minX / step); ix <= Math.floor(bounds.maxX / step); ix++)
    for (let iz = Math.ceil(bounds.minZ / step); iz <= Math.floor(bounds.maxZ / step); iz++)
      if (pointInPolygon([ix * step, iz * step], pad)) return true
  return false
}

function padIsConvex(pad: Vec2[]): boolean {
  try {
    validateTerrainBreak({ line: closedCounterclockwise(pad), left: 0, right: 'ground' })
    return true
  } catch {
    return false
  }
}

const LATTICE_EDGE_NOTE =
  'blendM is 0, so the pad edge is a vertical step; this pad could not be written as an exact soil face, so the step is written on the 0.5 m lattice: the ground between the pad height and the original passes through lattice triangles up to one cell wide, not along the pad line. A convex pad that crosses no other terrain break gets an exact soil face.'

/**
 * A zero-run slope is a vertical earth face: a convex pad with blendM 0 is written as an exact
 * closed break at the pad height, ground outside, with a soil face. A pad that cannot be (not
 * convex, or its break would cross another) keeps the lattice write and says so.
 */
function soilPadOutcome(
  nodes: SceneNodes,
  input: z.infer<typeof padInput>,
  site: SiteNode,
  pad: Vec2[],
  context: Parameters<typeof addTerrainBreak>[2],
): { outcome: ReturnType<typeof sharpPadOutcome> } | { reason: string } {
  if (!padIsConvex(pad)) return { reason: 'non_convex_pad' }
  try {
    return { outcome: sharpPadOutcome(nodes, input, site, pad, context, 'soil') }
  } catch (error) {
    if (!isAgentRefusal(error)) throw error
    // A refusal the lattice write would meet too is its own: it surfaces from there.
    return { reason: error.code }
  }
}

export const carveTerrainPad: AgentOperation<z.infer<typeof padInput>> = (nodes, raw, context) => {
  const input = parseInput(padInput, raw)
  const { site } = groundOf(nodes)
  const property = propertyOf(site)
  const pad = footprintOf(input.pad)
  const padArea: { kind: 'polygon'; polygon: Vec2[] } = { kind: 'polygon', polygon: pad }
  if (input.scope !== 'context') requireInsideProperty(padArea, property)
  if ((input.padHeightM === undefined) === (input.padFromHighestM === undefined))
    refuse('invalid_input', 'Give exactly one of padHeightM or padFromHighestM.')
  if (input.padFromHighestM !== undefined && input.padFromHighestM < 0)
    refuse('invalid_input', 'padFromHighestM is a depth below the highest ground, 0 or more.')
  if (input.edges === 'cliff' || input.edges === 'retaining')
    return sharpPadOutcome(nodes, input, site, pad, context, input.edges)
  const blendM = input.blendM ?? 0
  let latticeEdge: Record<string, unknown> | undefined
  if (blendM === 0) {
    if (!padHoldsLatticeSample(pad))
      refuse(
        'pad_too_small',
        'No field sample falls inside the pad; at this spacing the pad cannot be levelled.',
      )
    const soil = soilPadOutcome(nodes, input, site, pad, context)
    if ('outcome' in soil) return soil.outcome
    latticeEdge = {
      kind: 'lattice_step',
      exact: false,
      reason: soil.reason,
      resolutionM: DEFAULT_TERRAIN_SPACING,
      note: LATTICE_EDGE_NOTE,
    }
  }
  const field = editingField(site, nodes, padArea, blendM + 0.5)
  const { ring, padSamples } = padRingSamples(
    field,
    padArea,
    blendM,
    input.scope === 'context' ? null : property,
  )
  const highestM = padSamples.reduce(
    (max, sample) => Math.max(max, metresOf(field, field.heights[sample.index] ?? 0)),
    -Infinity,
  )
  const targetQ = quantize(field, input.padHeightM ?? highestM - (input.padFromHighestM ?? 0))
  const padHeightM = metresOf(field, targetQ)
  const carved = carvedHeights(field, padArea, ring, targetQ, blendM, property)
  const after = { ...field, heights: carved.heights }
  return terrainWriteOutcome(site, nodes, field, carved.heights, {
    cutVolumeM3: carved.cutVolumeM3,
    fillVolumeM3: carved.fillVolumeM3,
    netM3: carved.cutVolumeM3 - carved.fillVolumeM3,
    padAreaM2: polygonArea(pad),
    padHeightM,
    maxSlopeIntoPadDeg: steepestBlendSlopeDeg(after, padArea, ring),
    retainingHeightM: retainingHeights(field, pad, padHeightM),
    changedSamples: carved.changedSamples,
    sampling: samplingOf(field, 'quantized_sample_integral', ring.length),
    ...(latticeEdge ? { edge: latticeEdge } : {}),
  })
}
