import { z } from 'zod'
import { refuse } from '../agent-tools/refusal'
import { setTerrainPlaneTool } from '../agent-tools/terraforming'
import { readTerrainFactsTool } from '../agent-tools/terrain-facts'
import { groundLevelOf } from '../lib/ground-level'
import { quantize } from '../lib/terrain-field'
import { queryNodes } from '../runtime/node-queries'
import type { AnyNode, AnyNodeId, BuildingNode } from '../schema'
import { pointInPolygon, polygonBounds, type Vec2 } from '../services/plan-geometry'
import { footprintOf, groundOf, parseInput, pointOf, samplingOf } from './terrain'
import {
  areaBounds,
  depthInsideArea,
  editingField,
  fieldSamplesIn,
  insideArea,
  propertyOf,
  requireInsideProperty,
  type ShapingArea,
  terrainWriteOutcome,
} from './terrain-editing'
import { terrainFacts } from './terrain-facts'
import { houseOutline } from './terrain-house'
import type { AgentOperation, SceneNodes } from './types'

const factsInput = z.strictObject(readTerrainFactsTool.input)
const planeInput = z.strictObject(setTerrainPlaneTool.input)

/** How far from the property a point of a ground tool may lie, whatever its scope. */
const NEAR_LOT_M = 500
/** The most terrain samples one of these edits may visit: bounded before any is read or allocated. */
const MAX_SAMPLES = 400_000
/** The most point-against-edge tests against a house's own outline, which a seat grades against up to fifteen times. */
export const MAX_OUTLINE_TESTS = 2_000_000

/** Points are finite and near the property: nothing is sized from a coordinate before this. */
export function requireNearLot(points: Vec2[], property: Vec2[], what: string): void {
  const bounds = polygonBounds(property)
  for (const [x, z] of points)
    if (
      !(Number.isFinite(x) && Number.isFinite(z)) ||
      x < bounds.minX - NEAR_LOT_M ||
      x > bounds.maxX + NEAR_LOT_M ||
      z < bounds.minZ - NEAR_LOT_M ||
      z > bounds.maxZ + NEAR_LOT_M
    )
      refuse(
        'invalid_input',
        `${what} has a point that is not finite or lies more than ${NEAR_LOT_M} m from the property.`,
      )
}

/** The samples a rectangle holds at the write lattice: refused over the limit, before the field is built. */
export function requireSampleBudget(
  bounds: { minX: number; minZ: number; maxX: number; maxZ: number },
  haloM: number,
): void {
  const count =
    (Math.ceil((bounds.maxX - bounds.minX + 2 * haloM) / 0.5) + 2) *
    (Math.ceil((bounds.maxZ - bounds.minZ + 2 * haloM) / 0.5) + 2)
  if (!Number.isFinite(count) || count > MAX_SAMPLES)
    refuse(
      'sampling_limit',
      `The edit would visit more than ${MAX_SAMPLES.toLocaleString('en-US')} terrain samples; use a smaller area or a shorter line.`,
    )
}

export const round = (value: number, digits = 2) => {
  const k = 10 ** digits
  return Math.round(value * k) / k
}

/** `read_terrain_facts`: how what is built meets the ground (terrain-facts.ts), refused where there is no one ground. */
export const readTerrainFacts: AgentOperation<z.infer<typeof factsInput>> = (nodes, raw) => {
  const input = parseInput(factsInput, raw)
  groundOf(nodes)
  const section = input.section
    ? { from: pointOf(input.section.from), to: pointOf(input.section.to) }
    : undefined
  const facts = terrainFacts(nodes, {
    ...(section ? { section } : {}),
    ...(input.waterLevelM === undefined ? {} : { waterLevelM: input.waterLevelM }),
  })
  if (!facts) refuse('no_site', 'The scene has no site to read the ground from.')
  return { result: facts }
}

/** Ground samples under an outline: its corners and a grid across it, half a metre or 200 lines a side. */
export function groundUnder(outline: Vec2[], ground: (x: number, z: number) => number) {
  const bounds = polygonBounds(outline)
  const stepX = Math.max(0.5, (bounds.maxX - bounds.minX) / 200)
  const stepZ = Math.max(0.5, (bounds.maxZ - bounds.minZ) / 200)
  let lowest = Number.POSITIVE_INFINITY
  let highest = Number.NEGATIVE_INFINITY
  let sum = 0
  let count = 0
  const take = (height: number) => {
    lowest = Math.min(lowest, height)
    highest = Math.max(highest, height)
    sum += height
    count++
  }
  for (const [x, z] of outline) take(ground(x, z))
  for (let x = bounds.minX + stepX / 2; x < bounds.maxX; x += stepX)
    for (let z = bounds.minZ + stepZ / 2; z < bounds.maxZ; z += stepZ)
      if (pointInPolygon([x, z], outline)) take(ground(x, z))
  return { lowest, highest, mean: sum / count }
}

/** The level a house is seated by: the one asked for, else the ground level of the scene's one building. */
export function seatLevel(nodes: SceneNodes, levelId: string | undefined) {
  if (levelId !== undefined) return houseOutline(nodes, levelId)
  const record = nodes as Record<AnyNodeId, AnyNode>
  const buildings = queryNodes<BuildingNode>(nodes, { type: 'building' })
  const ground = buildings.length === 1 ? groundLevelOf(record, buildings[0]?.id as string) : null
  return houseOutline(nodes, ground?.level.id)
}

type Plane = { at: (x: number, z: number) => number; gradient: Vec2 }

/** The plane one, two or three points with heights give. */
function planeThrough(points: { at: Vec2; heightM: number }[]): Plane {
  const [a, b, c] = points
  if (!a) refuse('invalid_input', 'A plane needs at least one point with a height.')
  if (!b) return { at: () => a.heightM, gradient: [0, 0] }
  if (!c) {
    const dx = b.at[0] - a.at[0]
    const dz = b.at[1] - a.at[1]
    const lengthSq = dx * dx + dz * dz
    if (lengthSq < 1e-9) refuse('invalid_input', 'The two points of the plane coincide.')
    const rise = (b.heightM - a.heightM) / lengthSq
    return {
      at: (x, z) => a.heightM + rise * ((x - a.at[0]) * dx + (z - a.at[1]) * dz),
      gradient: [rise * dx, rise * dz],
    }
  }
  const ux = b.at[0] - a.at[0]
  const uz = b.at[1] - a.at[1]
  const vx = c.at[0] - a.at[0]
  const vz = c.at[1] - a.at[1]
  const det = ux * vz - vx * uz
  if (Math.abs(det) < 1e-9)
    refuse('invalid_input', 'The three points of the plane lie in a line; they do not fix a plane.')
  const gx = ((b.heightM - a.heightM) * vz - (c.heightM - a.heightM) * uz) / det
  const gz = ((c.heightM - a.heightM) * ux - (b.heightM - a.heightM) * vx) / det
  return {
    at: (x, z) => a.heightM + gx * (x - a.at[0]) + gz * (z - a.at[1]),
    gradient: [gx, gz],
  }
}

/** `set_terrain_plane`: the ground over an area as one sloping plane, blended back outside it. */
export const setTerrainPlane: AgentOperation<z.infer<typeof planeInput>> = (nodes, raw) => {
  const input = parseInput(planeInput, raw)
  const { site } = groundOf(nodes)
  const property = propertyOf(site)
  const area: ShapingArea = Array.isArray(input.area)
    ? { kind: 'polygon', polygon: footprintOf(input.area) }
    : { kind: 'circle', center: pointOf(input.area.center), radiusM: input.area.radiusM }
  requireNearLot(area.kind === 'polygon' ? area.polygon : [area.center], property, 'The area')
  requireNearLot(
    input.through.map((point) => pointOf(point.at)),
    property,
    'The plane',
  )
  if (input.scope !== 'context') requireInsideProperty(area, property)
  const plane = planeThrough(
    input.through.map((point) => ({ at: pointOf(point.at), heightM: point.heightM })),
  )
  const blendM = input.blendM ?? 0
  const bounds = areaBounds(area)
  requireSampleBudget(bounds, blendM + 0.5)
  const field = editingField(site, nodes, area, blendM + 0.5)
  const samples = fieldSamplesIn(field, {
    minX: bounds.minX - blendM,
    minZ: bounds.minZ - blendM,
    maxX: bounds.maxX + blendM,
    maxZ: bounds.maxZ + blendM,
  }).filter((sample) => input.scope === 'context' || pointInPolygon(sample.point, property))
  const heights = new Int16Array(field.heights)
  const cellM2 = field.spacing * field.spacing
  let cutVolumeM3 = 0
  let fillVolumeM3 = 0
  let changedSamples = 0
  let minM = Number.POSITIVE_INFINITY
  let maxM = Number.NEGATIVE_INFINITY
  for (const sample of samples) {
    const beforeQ = field.heights[sample.index] ?? 0
    const beforeM = beforeQ * field.step
    const onPlane = plane.at(sample.point[0], sample.point[1])
    const inside = insideArea(area, sample.point)
    let target = beforeM
    if (inside) target = onPlane
    else if (blendM > 0) {
      const depth = depthInsideArea(area, sample.point)
      if (depth > -blendM) target = beforeM + (onPlane - beforeM) * (1 + depth / blendM)
    }
    const nextQ = quantize(field, target)
    if (inside) {
      minM = Math.min(minM, nextQ * field.step)
      maxM = Math.max(maxM, nextQ * field.step)
    }
    if (nextQ === beforeQ) continue
    heights[sample.index] = nextQ
    changedSamples++
    const movedM = (nextQ - beforeQ) * field.step
    if (movedM < 0) cutVolumeM3 += -movedM * cellM2
    else fillVolumeM3 += movedM * cellM2
  }
  if (!Number.isFinite(minM))
    refuse(
      'no_change',
      'The area holds no terrain sample inside the property; nothing was written.',
    )
  const slope = Math.hypot(plane.gradient[0], plane.gradient[1])
  return terrainWriteOutcome(site, nodes, field, heights, {
    slopePercent: round(slope * 100, 2),
    fallDirection:
      slope < 1e-9
        ? [0, 0]
        : [round(-plane.gradient[0] / slope, 3), round(-plane.gradient[1] / slope, 3)],
    minM,
    maxM,
    cutVolumeM3,
    fillVolumeM3,
    netM3: cutVolumeM3 - fillVolumeM3,
    changedSamples,
    sampling: samplingOf(field, 'field_samples_in_area', samples.length),
  })
}
