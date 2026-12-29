import { z } from 'zod'
import { refuse } from '../agent-tools/refusal'
import { gradeAlongLineTool } from '../agent-tools/terraforming'
import { heightAt, quantize, type TerrainField } from '../lib/terrain-field'
import { closedHollows } from '../lib/terrain-hollows'
import { pointInPolygon, polygonBounds, type Vec2 } from '../services/plan-geometry'
import { requireNearLot, requireSampleBudget, round } from './terraforming'
import { groundOf, parseInput, pointOf, samplingOf } from './terrain'
import { editingField, fieldSamplesIn, propertyOf, terrainWriteOutcome } from './terrain-editing'
import type { AgentOperation } from './types'

const lineInput = z.strictObject(gradeAlongLineTool.input)

const LINE_STATION_M = 0.5
/** The longest line a strip is graded along: its stations are bounded by this before any is made. */
const MAX_LINE_M = 2000
/** The farthest a strip with its batters may reach to a side. */
const MAX_STRIP_REACH_M = 40

type Station = { s: number; point: Vec2; ground: number; height: number }

/** The breakpoints of a profile: the stations a straight line through their kept neighbours misses by 2 cm. */
function breakpoints(stations: Station[]): Station[] {
  const keep = new Set<number>([0, stations.length - 1])
  const visit = (a: number, b: number) => {
    let worst = 0
    let index = -1
    const from = stations[a] as Station
    const to = stations[b] as Station
    for (let i = a + 1; i < b; i++) {
      const each = stations[i] as Station
      const t = (each.s - from.s) / (to.s - from.s)
      const miss = Math.max(
        Math.abs(each.height - (from.height + (to.height - from.height) * t)),
        Math.abs(each.ground - (from.ground + (to.ground - from.ground) * t)),
      )
      if (miss > worst) {
        worst = miss
        index = i
      }
    }
    if (index >= 0 && worst > 0.02) {
      keep.add(index)
      visit(a, index)
      visit(index, b)
    }
  }
  visit(0, stations.length - 1)
  return [...keep].sort((a, b) => a - b).map((i) => stations[i] as Station)
}

/**
 * `grade_along_line`: a strip of ground along a line, level across, standing `offsetM` over the
 * ground that was there and, with a slope limit, eased so no stretch is steeper. The eased profile
 * is the mean of the gentlest profiles lying over and under the ground, held between the cones
 * the limit allows from each end: it cuts the rises and fills the dips in like measure.
 */
export const gradeAlongLine: AgentOperation<z.infer<typeof lineInput>> = (nodes, raw) => {
  const input = parseInput(lineInput, raw)
  const { site, field: persisted } = groundOf(nodes)
  const property = propertyOf(site)
  const line = input.line.map(pointOf)
  const widthM = input.widthM ?? 1.2
  const offsetM = input.offsetM ?? 0
  const run = input.run ?? 2
  if (
    (input.startHeightM !== undefined || input.endHeightM !== undefined) &&
    input.maxSlopePercent === undefined
  )
    refuse(
      'invalid_input',
      'A stated end height needs maxSlopePercent: the strip is eased from that height to the ground within it.',
    )
  // Bounds first: nothing below is sized from a coordinate, a length or a height before these.
  requireNearLot(line, property, 'The line')
  if (input.scope !== 'context' && !line.every((point) => pointInPolygon(point, property)))
    refuse('outside_property', 'The line reaches outside the site polygon; nothing was written.')
  const segments = line.slice(1).map((to, index) => {
    const from = line[index] as Vec2
    const length = Math.hypot(to[0] - from[0], to[1] - from[1])
    if (length < 1e-6) refuse('invalid_input', 'Two consecutive points of the line coincide.')
    return { from, to, length, count: Math.max(1, Math.ceil(length / LINE_STATION_M)), first: 0 }
  })
  const totalLengthM = segments.reduce((sum, segment) => sum + segment.length, 0)
  if (totalLengthM > MAX_LINE_M)
    refuse(
      'sampling_limit',
      `The line is ${totalLengthM.toFixed(0)} m long; a strip is graded along at most ${MAX_LINE_M} m.`,
    )
  const ground = (x: number, z: number) => (persisted ? heightAt(persisted, x, z) : 0)

  // Stations along the line, the corners of the line among them: at most MAX_LINE_M / LINE_STATION_M + 64.
  const stations: Station[] = []
  let travelled = 0
  segments.forEach((segment, index) => {
    const { from, to, length, count } = segment
    segment.first = index === 0 ? 0 : stations.length - 1
    for (let i = index === 0 ? 0 : 1; i <= count; i++) {
      const point: Vec2 = [
        from[0] + ((to[0] - from[0]) * i) / count,
        from[1] + ((to[1] - from[1]) * i) / count,
      ]
      const height = ground(point[0], point[1])
      stations.push({
        s: travelled + (length * i) / count,
        point,
        ground: height,
        height: height + offsetM,
      })
    }
    travelled += length
  })
  const first = stations[0] as Station
  const last = stations[stations.length - 1] as Station
  const lengthM = last.s
  if (input.startHeightM !== undefined) first.height = input.startHeightM
  if (input.endHeightM !== undefined) last.height = input.endHeightM
  if (input.maxSlopePercent !== undefined) {
    const slope = input.maxSlopePercent / 100
    const rise = Math.abs(last.height - first.height)
    if (rise > slope * lengthM + 1e-6)
      refuse(
        'slope_limit_unreachable',
        `The ends differ by ${rise.toFixed(2)} m over ${lengthM.toFixed(1)} m (${((rise / lengthM) * 100).toFixed(1)} %): ${input.maxSlopePercent} % needs a line of at least ${(rise / slope).toFixed(1)} m between them, or other end heights.`,
        { riseM: rise, lengthM, neededLengthM: rise / slope },
      )
    const under = stations.map((station) => station.height)
    const over = [...under]
    for (let i = 1; i < stations.length; i++) {
      const reach = slope * ((stations[i] as Station).s - (stations[i - 1] as Station).s)
      under[i] = Math.max(under[i] as number, (under[i - 1] as number) - reach)
      over[i] = Math.min(over[i] as number, (over[i - 1] as number) + reach)
    }
    for (let i = stations.length - 2; i >= 0; i--) {
      const reach = slope * ((stations[i + 1] as Station).s - (stations[i] as Station).s)
      under[i] = Math.max(under[i] as number, (under[i + 1] as number) - reach)
      over[i] = Math.min(over[i] as number, (over[i + 1] as number) + reach)
    }
    stations.forEach((station, i) => {
      const fromStart = slope * station.s
      const fromEnd = slope * (lengthM - station.s)
      const low = Math.max(first.height - fromStart, last.height - fromEnd)
      const high = Math.min(first.height + fromStart, last.height + fromEnd)
      const eased = ((under[i] as number) + (over[i] as number)) / 2
      station.height = Math.max(low, Math.min(high, eased))
    })
  }
  const deviation = Math.max(
    ...stations.map((station) => Math.abs(station.height - station.ground)),
  )
  const half = widthM / 2
  const haloM = half + run * deviation + 1
  if (haloM > MAX_STRIP_REACH_M)
    refuse(
      'invalid_input',
      `The strip stands up to ${deviation.toFixed(2)} m off the ground: with its batters it would reach ${haloM.toFixed(0)} m to a side, over the ${MAX_STRIP_REACH_M} m a strip may. Give end heights nearer the ground, a steeper side batter or a gentler slope limit.`,
    )

  const bounds = polygonBounds(line)
  requireSampleBudget(bounds, haloM + 0.5)
  const field: TerrainField = editingField(
    site,
    nodes,
    {
      kind: 'polygon',
      polygon: [
        [bounds.minX, bounds.minZ],
        [bounds.maxX, bounds.minZ],
        [bounds.maxX, bounds.maxZ],
        [bounds.minX, bounds.maxZ],
      ],
    },
    haloM + 0.5,
  )
  const samples = fieldSamplesIn(field, {
    minX: bounds.minX - haloM,
    minZ: bounds.minZ - haloM,
    maxX: bounds.maxX + haloM,
    maxZ: bounds.maxZ + haloM,
  }).filter((sample) => input.scope === 'context' || pointInPolygon(sample.point, property))
  const heights = new Int16Array(field.heights)
  const cellM2 = field.spacing * field.spacing
  let cutVolumeM3 = 0
  let fillVolumeM3 = 0
  let changedSamples = 0
  /** The strip's height `t` of the way along a segment of the line, between its two stations there. */
  const heightOn = (segment: (typeof segments)[number], t: number) => {
    const along = Math.max(0, Math.min(1, t)) * segment.count
    const index = Math.min(segment.count - 1, Math.floor(along))
    const a = stations[segment.first + index] as Station
    const b = stations[segment.first + index + 1] as Station
    return a.height + (b.height - a.height) * (along - index)
  }
  for (const sample of samples) {
    // The nearest point of the line that is not beyond one of its ends: one test per segment of
    // the line (64 points at most), not per station.
    let nearest = Number.POSITIVE_INFINITY
    let heightM = 0
    for (let i = 0; i < segments.length; i++) {
      const segment = segments[i] as (typeof segments)[number]
      const dx = segment.to[0] - segment.from[0]
      const dz = segment.to[1] - segment.from[1]
      const t =
        ((sample.point[0] - segment.from[0]) * dx + (sample.point[1] - segment.from[1]) * dz) /
        (segment.length * segment.length)
      if ((i === 0 && t < 0) || (i + 1 === segments.length && t > 1)) continue
      const clamped = Math.max(0, Math.min(1, t))
      const distance = Math.hypot(
        sample.point[0] - (segment.from[0] + dx * clamped),
        sample.point[1] - (segment.from[1] + dz * clamped),
      )
      if (distance < nearest) {
        nearest = distance
        heightM = heightOn(segment, clamped)
      }
    }
    if (nearest > haloM) continue
    const beforeQ = field.heights[sample.index] ?? 0
    const beforeM = beforeQ * field.step
    let target = beforeM
    if (nearest <= half) target = heightM
    else if (beforeM > heightM + 0.005) target = Math.min(beforeM, heightM + (nearest - half) / run)
    else if (beforeM < heightM - 0.005) target = Math.max(beforeM, heightM - (nearest - half) / run)
    const nextQ = quantize(field, target)
    if (nextQ === beforeQ) continue
    heights[sample.index] = nextQ
    changedSamples++
    const movedM = (nextQ - beforeQ) * field.step
    if (movedM < 0) cutVolumeM3 += -movedM * cellM2
    else fillVolumeM3 += movedM * cellM2
  }

  const steepest = (read: (station: Station) => number) =>
    stations.slice(1).reduce((max, station, i) => {
      const previous = stations[i] as Station
      return Math.max(max, Math.abs(read(station) - read(previous)) / (station.s - previous.s))
    }, 0) * 100
  // The strip's outline: its left side out, its right side back.
  const side = (sign: number) =>
    stations.map((station, i): Vec2 => {
      const a = stations[Math.max(0, i - 1)] as Station
      const b = stations[Math.min(stations.length - 1, i + 1)] as Station
      const length = Math.hypot(b.point[0] - a.point[0], b.point[1] - a.point[1]) || 1
      return [
        round(station.point[0] - (sign * half * (b.point[1] - a.point[1])) / length, 3),
        round(station.point[1] + (sign * half * (b.point[0] - a.point[0])) / length, 3),
      ]
    })
  const corners = new Set(breakpoints(stations).map((station) => station.s))
  line.forEach((point) => {
    const at = stations.find(
      (station) => station.point[0] === point[0] && station.point[1] === point[1],
    )
    if (at) corners.add(at.s)
  })
  const kept = stations
    .map((station, i) => ({ station, i }))
    .filter(({ station }) => corners.has(station.s))
  const left = side(1)
  const right = side(-1)
  // A strip lowered into the ground is a swale: where it leads. Its lowest bottom, and the
  // deepest closed hollow the strip leaves within a metre of it (none where it comes out).
  let drains:
    | { lowestAt: 'start' | 'end' | 'between'; lowestM: number; standingWaterM: number }
    | undefined
  if (offsetM < 0) {
    let lowest = first
    for (const station of stations) if (station.height < lowest.height - 1e-9) lowest = station
    const after: TerrainField = { ...field, heights }
    const reach = half + 1
    const [hollow] = closedHollows((x, z) => heightAt(after, x, z), {
      bounds: {
        minX: bounds.minX - haloM,
        minZ: bounds.minZ - haloM,
        maxX: bounds.maxX + haloM,
        maxZ: bounds.maxZ + haloM,
      },
      within: (x, z) =>
        segments.some((segment) => {
          const dx = segment.to[0] - segment.from[0]
          const dz = segment.to[1] - segment.from[1]
          const t = Math.max(
            0,
            Math.min(
              1,
              ((x - segment.from[0]) * dx + (z - segment.from[1]) * dz) /
                (segment.length * segment.length),
            ),
          )
          return Math.hypot(x - segment.from[0] - dx * t, z - segment.from[1] - dz * t) <= reach
        }),
    })
    drains = {
      lowestAt: lowest.s < 0.26 ? 'start' : lowest.s > lengthM - 0.26 ? 'end' : 'between',
      lowestM: round(lowest.height),
      standingWaterM: round(hollow?.depthM ?? 0),
    }
  }
  return terrainWriteOutcome(site, nodes, field, heights, {
    lengthM: round(lengthM),
    startM: round(first.height),
    endM: round(last.height),
    steepestPercent: round(
      steepest((station) => station.height),
      1,
    ),
    groundSteepestPercent: round(
      steepest((station) => station.ground),
      1,
    ),
    profile: breakpoints(stations).map((station) => ({
      sM: round(station.s),
      heightM: round(station.height),
      groundM: round(station.ground),
    })),
    outline: [
      ...kept.map(({ i }) => left[i] as Vec2),
      ...kept.reverse().map(({ i }) => right[i] as Vec2),
    ],
    cutVolumeM3,
    fillVolumeM3,
    netM3: cutVolumeM3 - fillVolumeM3,
    ...(drains ? { drains } : {}),
    deepestCutM: round(Math.max(0, ...stations.map((station) => station.ground - station.height))),
    highestFillM: round(Math.max(0, ...stations.map((station) => station.height - station.ground))),
    changedSamples,
    sampling: samplingOf(field, 'field_samples_along_line', samples.length),
  })
}
