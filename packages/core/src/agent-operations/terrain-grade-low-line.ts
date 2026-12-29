import { pointInPolygon, type Vec2 } from '../services/plan-geometry'
import type { GradePad, GradeRetain } from './terrain-grade'

/**
 * The line water follows round the high side of a pad instead of running to the walls: a level
 * bottom `widthM` wide (a lattice cell and a half: it survives sampling) that falls along its
 * length from its summit to where it comes out on lower ground. Beside a pad it starts at the
 * pad's edge and the pad falls to it; before held ground it stands `offM` beyond the face,
 * `depthM` under the ground that is there, and the ground between falls to it.
 */
export type GradeLowLine = {
  widthM: number
  /** Fall along the line, metres per metre. */
  fallPerM: number
  /** Beside a pad: how far under the pad's edge the line's summit stands. */
  underPadM: number
  /** Held ground only: the line's near edge from the face, its depth under the ground, the fall of the ground from the face to it. */
  offM: number
  depthM: number
  faceFallPerM: number
  /** How far past the last ground that rises the line is carried down to find lower ground. */
  daylightM: number
}

export type LowLineFacts = {
  lengthM: number
  /** Its highest and lowest bottom, metres above datum. */
  summitM: number
  lowestM: number
  /** The deepest it stands under the ground that was there. */
  deepestCutM: number
  /** Ends that came out on lower ground, and ends that did not within `daylightM`. */
  outlets: number
  blindEnds: number
  /** The ground rises on every side: the line is a ring with nowhere to run to. */
  closed: boolean
}

const LOW_STATION_M = 0.25
/** The most corners and stations an outline may have for a low line to be solved round it. */
export const MAX_LOW_LINE_CORNERS = 256
const MAX_LOW_LINE_STATIONS = 4000
/** The most stations a line is carried along the house past the end of a stretch. */
const MAX_CARRY_STEPS = 64

type LowLine = {
  /** Per edge of the outline: its first station and how many it holds. */
  edges: { first: number; count: number }[]
  /** The bottom of the line at each station round the outline; NaN where there is none. */
  bottoms: Float64Array
  /** Stations where an earlier seating's line lies: the ground there is left as it is. */
  kept: boolean[]
  /** Where a stretch ends the line leaves the house and runs down the ground to come out. */
  tails: LowTail[]
  /** Absent when every stretch was already there. */
  facts: LowLineFacts | undefined
}

/** A straight run from `from` along the unit `way`, `lengthM` long, its bottom `fromM` falling `fallPerM`. */
type LowTail = { from: Vec2; way: Vec2; lengthM: number; fromM: number; fallPerM: number }

/** The nearest point of an outline: how far (negative inside), on which edge, how far along it (0..1). */
export function nearestOnOutline(point: Vec2, outline: Vec2[]) {
  let distance = Number.POSITIVE_INFINITY
  let edge = 0
  let along = 0
  for (let i = 0; i < outline.length; i++) {
    const from = outline[i] as Vec2
    const to = outline[(i + 1) % outline.length] as Vec2
    const dx = to[0] - from[0]
    const dz = to[1] - from[1]
    const lengthSq = dx * dx + dz * dz
    const t =
      lengthSq === 0
        ? 0
        : Math.max(
            0,
            Math.min(1, ((point[0] - from[0]) * dx + (point[1] - from[1]) * dz) / lengthSq),
          )
    const d = Math.hypot(point[0] - from[0] - dx * t, point[1] - from[1] - dz * t)
    if (d < distance) {
      distance = d
      edge = i
      along = t
    }
  }
  return { distance: pointInPolygon(point, outline, true) ? -distance : distance, edge, along }
}

/**
 * The low line round a pad's high side. Stations stand every quarter metre round the outline;
 * each reads the ground on the line's centre. Where that ground rises over the pad the line
 * exists: at the pad's edge height beside a pad, `depthM` under the ground before held ground.
 * Each stretch then falls from its summit both ways and is carried on down past its ends until
 * the ground is lower than it.
 */
export function solveLowLine(
  pad: GradePad,
  low: GradeLowLine,
  padFallPerM: number,
  retain: GradeRetain | undefined,
  ground: (point: Vec2, distance: number) => number,
): LowLine | undefined {
  const outline = pad.outline
  const count = outline.length
  // The line is solved station by station round the outline: an outline of more corners or more
  // stations than a house has is not walked.
  if (count < 3 || count > MAX_LOW_LINE_CORNERS) return undefined
  let perimeter = 0
  for (let i = 0; i < count; i++) {
    const from = outline[i] as Vec2
    const to = outline[(i + 1) % count] as Vec2
    perimeter += Math.max(LOW_STATION_M, Math.hypot(to[0] - from[0], to[1] - from[1]))
  }
  if (perimeter / LOW_STATION_M > MAX_LOW_LINE_STATIONS) return undefined
  const signed = outline.reduce((sum, a, i) => {
    const b = outline[(i + 1) % count] as Vec2
    return sum + a[0] * b[1] - b[0] * a[1]
  }, 0)
  const turn = signed >= 0 ? 1 : -1
  const normalOf = (i: number): Vec2 => {
    const from = outline[i] as Vec2
    const to = outline[(i + 1) % count] as Vec2
    const length = Math.hypot(to[0] - from[0], to[1] - from[1]) || 1
    return [(turn * (to[1] - from[1])) / length, (-turn * (to[0] - from[0])) / length]
  }
  const padEdgeM = pad.heightM - padFallPerM * pad.marginM
  const nearM = retain ? retain.atM + low.offM : pad.marginM
  const centreM = nearM + low.widthM / 2
  const edges: LowLine['edges'] = []
  const natural: number[] = []
  const spacing: number[] = []
  const centres: Vec2[] = []
  const normals: Vec2[] = []
  const tails: LowTail[] = []
  const beyond: number[] = []
  const kept: boolean[] = []
  for (let i = 0; i < count; i++) {
    const from = outline[i] as Vec2
    const to = outline[(i + 1) % count] as Vec2
    const length = Math.hypot(to[0] - from[0], to[1] - from[1])
    const stations = Math.max(1, Math.ceil(length / LOW_STATION_M))
    edges.push({ first: natural.length, count: stations })
    const normal = normalOf(i)
    const before = normalOf((i + count - 1) % count)
    for (let k = 0; k < stations; k++) {
      // The corner station looks out along the bisector of the two walls that meet there.
      let [nx, nz] = normal
      if (k === 0) {
        const bx = normal[0] + before[0]
        const bz = normal[1] + before[1]
        const b = Math.hypot(bx, bz)
        if (b > 1e-6) [nx, nz] = [bx / b, bz / b]
      }
      const x = from[0] + ((to[0] - from[0]) * k) / stations + nx * centreM
      const z = from[1] + ((to[1] - from[1]) * k) / stations + nz * centreM
      const here = ground([x, z], centreM)
      natural.push(here)
      spacing.push(length / stations)
      centres.push([x, z])
      normals.push([nx, nz])
      // A line an earlier seating left: the ground on the centre lower than on both sides of it
      // (and, beside a pad, no higher than this pad would put it). It is kept as it lies.
      const side = (distance: number) =>
        ground([x + nx * (distance - centreM), z + nz * (distance - centreM)], distance)
      // Past the lattice cell at the face, where the tiles under a face's plane still show.
      const inner = side(retain ? retain.atM + 0.55 : nearM - 0.3)
      const outer = side(nearM + low.widthM + 1.5)
      beyond.push(outer)
      kept.push(
        here < outer - 0.1 &&
          here < inner - 0.005 &&
          (retain !== undefined || here <= padEdgeM - low.underPadM + 0.015),
      )
    }
  }
  const total = natural.length
  // A gap of a station or three in a line that is there (a corner the lattice reads badly) is the line too.
  for (let index = 0; index < total; index++) {
    if (kept[index] || !kept[(index + total - 1) % total]) continue
    let gap = 1
    while (gap <= 3 && !kept[(index + gap) % total]) gap++
    if (gap <= 3) for (let k = 0; k < gap; k++) kept[(index + k) % total] = true
  }
  // Where the line is wanted, and the height it starts from before it is made to fall.
  const start = natural.map((height, index) =>
    kept[index]
      ? Number.NaN
      : retain
        ? height > pad.heightM + 0.05
          ? Math.min(
              height - low.depthM,
              // Under ground cut back to what the face holds, the line is the foot of that cut.
              pad.heightM + retain.heightM - low.faceFallPerM * low.offM,
            )
          : Number.NaN
        : // Beside a pad: wherever the ground on the line, or past it, stands over the pad's edge.
          Math.max(height, beyond[index] as number) > padEdgeM + 0.03
          ? padEdgeM - low.underPadM
          : Number.NaN,
  )
  const wanted = start.map((height) => !Number.isNaN(height))
  if (!wanted.some(Boolean) && !kept.some(Boolean)) return undefined
  const bottoms = new Float64Array(total).fill(Number.NaN)
  const facts: LowLineFacts = {
    lengthM: 0,
    summitM: Number.NEGATIVE_INFINITY,
    lowestM: Number.POSITIVE_INFINITY,
    deepestCutM: 0,
    outlets: 0,
    blindEnds: 0,
    closed: wanted.every(Boolean),
  }
  if (!wanted.some(Boolean)) return { edges, bottoms, kept, tails, facts: undefined }
  const lower = (index: number, height: number) => {
    const held = bottoms[index] as number
    bottoms[index] = Number.isNaN(held) ? height : Math.min(held, height)
  }
  if (facts.closed) for (let index = 0; index < total; index++) lower(index, start[index] as number)
  else {
    // Each stretch of stations that want the line, the first after one that does not.
    for (let first = 0; first < total; first++) {
      if (!wanted[first] || wanted[(first + total - 1) % total]) continue
      let length = 1
      while (wanted[(first + length) % total]) length++
      const at = (k: number) => (first + k + total) % total
      // The summit: the highest start, the middle of the stations that share it.
      let top = Number.NEGATIVE_INFINITY
      for (let k = 0; k < length; k++) top = Math.max(top, start[at(k)] as number)
      const tops: number[] = []
      for (let k = 0; k < length; k++) if ((start[at(k)] as number) > top - 0.005) tops.push(k)
      const summit = tops[Math.floor(tops.length / 2)] as number
      lower(at(summit), start[at(summit)] as number)
      for (const way of [1, -1] as const) {
        let height = start[at(summit)] as number
        let k = summit
        // Down the stretch: never above its start, never flatter than the fall.
        for (;;) {
          const next = k + way
          if (next < 0 || next >= length) break
          height = Math.min(
            start[at(next)] as number,
            height - low.fallPerM * (spacing[at(way === 1 ? k : next)] as number),
          )
          lower(at(next), height)
          k = next
        }
        // Past its end the line is carried on along the house while the ground there still runs
        // back to it, and leaves the house where the ground falls away: straight down the ground,
        // falling as it goes, until the ground is lower than it.
        let carried = 0
        let out = false
        for (let step = 0; step < Math.min(total, MAX_CARRY_STEPS); step++) {
          const index = at(k + way * step)
          const from = centres[index] as Vec2
          const slopeX =
            (ground([from[0] + 1, from[1]], centreM) - ground([from[0] - 1, from[1]], centreM)) / 2
          const slopeZ =
            (ground([from[0], from[1] + 1], centreM) - ground([from[0], from[1] - 1], centreM)) / 2
          const slope = Math.hypot(slopeX, slopeZ)
          const downhill: Vec2 = slope > 1e-6 ? [-slopeX / slope, -slopeZ / slope] : [0, 0]
          const outward = normals[index] as Vec2
          if (slope > 0.005 && downhill[0] * outward[0] + downhill[1] * outward[1] >= 0) {
            for (let run = LOW_STATION_M; run <= low.daylightM - carried; run += LOW_STATION_M) {
              const there: Vec2 = [from[0] + downhill[0] * run, from[1] + downhill[1] * run]
              if (ground(there, centreM) > height - low.fallPerM * run + 0.01) continue
              out = true
              tails.push({
                from,
                way: downhill,
                lengthM: run,
                fromM: height,
                fallPerM: low.fallPerM,
              })
              facts.lengthM += run
              facts.lowestM = Math.min(facts.lowestM, height - low.fallPerM * run)
              break
            }
            break
          }
          const next = at(k + way * (step + 1))
          // It meets the line an earlier seating left: that line is its way out.
          if (kept[next]) {
            out = true
            break
          }
          const run = spacing[way === 1 ? index : next] as number
          carried += run
          height -= low.fallPerM * run
          if ((natural[next] as number) <= height + 0.01) {
            out = true
            break
          }
          if (carried > low.daylightM || wanted[next]) break
          lower(next, height)
        }
        if (out) facts.outlets++
        else facts.blindEnds++
      }
    }
  }
  for (let index = 0; index < total; index++) {
    const bottom = bottoms[index] as number
    if (Number.isNaN(bottom)) continue
    facts.lengthM += spacing[index] as number
    facts.summitM = Math.max(facts.summitM, bottom)
    facts.lowestM = Math.min(facts.lowestM, bottom)
    facts.deepestCutM = Math.max(facts.deepestCutM, (natural[index] as number) - bottom)
  }
  return { edges, bottoms, kept, tails, facts }
}

/** The line's bottom abreast of a point of the outline, between its two stations there. */
export function lowLineBottom(line: LowLine, edge: number, along: number): number {
  const { first, count } = line.edges[edge] as LowLine['edges'][number]
  const u = Math.max(0, Math.min(1, along)) * count
  const k = Math.min(count - 1, Math.floor(u))
  const a = line.bottoms[first + k] as number
  const b = line.bottoms[(first + k + 1) % line.bottoms.length] as number
  if (Number.isNaN(a)) return b
  if (Number.isNaN(b)) return a
  return a + (b - a) * (u - k)
}

/** Whether the line an earlier seating left runs abreast of a point of the outline. */
export function lowLineKept(line: LowLine, edge: number, along: number): boolean {
  const { first, count } = line.edges[edge] as LowLine['edges'][number]
  const k = Math.min(count - 1, Math.floor(Math.max(0, Math.min(1, along)) * count))
  return (
    (line.kept[first + k] as boolean) || (line.kept[(first + k + 1) % line.kept.length] as boolean)
  )
}
