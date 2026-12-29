import { heightAt, quantize, type TerrainField } from '../lib/terrain-field'
import type { Vec2 } from '../services/plan-geometry'
import { batterRise, EPS_M, outlineDistance } from './terrain-grade-geometry'
import {
  type GradeLowLine,
  type LowLineFacts,
  lowLineBottom,
  lowLineKept,
  nearestOnOutline,
  solveLowLine,
} from './terrain-grade-low-line'

/**
 * Ground as a function of the distance to a house: a pad at the house's height as far as `marginM` from
 * its outline, then a batter, 1 metre of height for every `run` metres, to the ground that was there (the
 * daylight line) or to a stated lawn level. Distance is Euclidean to the outline, so the batter's contours
 * are the outline's offsets, rounded at convex corners and straight along walls: a curved house gets a
 * curved slope with no further rule.
 *
 * Several pads (one per level of a split-level house) each have their own height and margin; a sample
 * follows the pad whose outline is nearest. A band replaces the ring by a straight edge: the outline
 * extended across the lot along that edge, so the wall and bank run its whole width.
 */
export type GradePad = {
  /** The house outline of this pad in the site frame. */
  outline: Vec2[]
  /** Height of the pad, metres above datum. */
  heightM: number
  /** The pad reaches this far beyond its outline. */
  marginM: number
  /**
   * The pad and its batter only cut: ground that already lies under them is left as it is. The
   * high side of a house whose low side walks out: the hill is cut back where it stands over the
   * floor and keeps its own slope where it does not.
   */
  cutOnly?: boolean
}

/** The strip a band grades: the outline's extent along `normal`, unbounded across it. */
export type GradeBand = {
  /** Unit vector pointing from the house toward the edge. */
  normal: Vec2
  /** The strip's front: the outline's least distance along `normal`. */
  frontM: number
  /** The strip's edge: the line the wall and bank stand beyond, along `normal`. */
  edgeM: number
}

export type GradeSettings = {
  pads: GradePad[]
  /** Grade across the lot along one edge instead of around the outline; takes exactly one pad. */
  band?: GradeBand
  /** Horizontal metres per metre of height in the batter (2 is 1:2). */
  run: number
  /** The batter is looked for this far beyond the pad; the ground beyond is not touched (a lawn aside). */
  reachM: number
  /** Terraces: the batter in steps of this riser, each tread `run` times as wide as the riser is tall. */
  riserM?: number
  /** A retaining wall: the ground beyond the pad edge starts this much above (or below) the pad. */
  wallM?: number
  /** After the bank, a flat lawn at this level: the ground is raised or cut to it. */
  upperLevelM?: number
  /** The lawn holds out to the edge of the written region; false stops it at `reachM`. */
  lawnToEdge?: boolean
  /** The wall is an exact terrain break: the pad side is its numeric plane. Its face is not read from the tiles. */
  exactWall?: boolean
  /**
   * The pad falls away from the outline by this many metres per metre, out to its margin: water
   * leaves the walls, and under a rising bank the pad's edge is the low line that carries it round.
   * The batter and the wall start from the pad's edge height. Default 0, a level pad.
   */
  padFallPerM?: number
  /** The rectangle the batter may write in; default each pad's outline out to its margin and `reachM`. */
  region?: { minX: number; minZ: number; maxX: number; maxZ: number }
  /**
   * The first pad's high side is held, not battered back: ground that stands over the pad stays
   * against a face `atM` beyond the outline, as high as `heightM` over the pad; above that it is
   * cut back at the batter. Ground under the pad is filled to it as without. One pad, no band.
   */
  retain?: GradeRetain
  /** A low line between the first pad and the ground that rises beyond it. One pad, no band. */
  lowLine?: GradeLowLine
}

export type GradeRetain = { atM: number; heightM: number }

export type GradeOutcome = {
  heights: Int16Array
  changedSamples: number
  cutVolumeM3: number
  fillVolumeM3: number
  padAreaM2: number
  /** Per pad, the area of the ground it levelled. */
  padAreasM2: number[]
  /** The farthest a changed sample lies from the pad edge. */
  farthestChangeM: number
  /** Samples the batter would have changed beyond the property, which were left as they were. */
  outsideLotSamples: number
  /** The most one of them would have moved: the step the ground makes at the property line. */
  outsideLotMaxM: number
  /** The ground a lawn holds at its level, inside the property. */
  lawnAreaM2: number
  steepestSlopeDeg: number
  lowLine?: LowLineFacts
}

type Governing = {
  pad: number
  /** Distance beyond the pad edge (negative inside the pad). */
  u: number
  /** The sample lies beyond the band's edge, not before its front. */
  onEdgeSide: boolean
}

/**
 * The ground the pads, batter, wall and lawn make over `field`. `inside` keeps the write on the property: a
 * sample outside it is left as it was, and counted when the rule would have moved it.
 */
export function gradeGround(
  field: TerrainField,
  settings: GradeSettings,
  inside: (point: Vec2) => boolean = () => true,
): GradeOutcome {
  const {
    pads,
    band,
    run,
    reachM,
    riserM = 0,
    wallM = 0,
    upperLevelM,
    exactWall = false,
  } = settings
  const lawnToEdge = settings.lawnToEdge ?? false
  const padFallPerM = settings.padFallPerM ?? 0
  const riser = riserM || undefined
  const governing = (point: Vec2): Governing => {
    if (band) {
      const pad = pads[0] as GradePad
      const along = point[0] * band.normal[0] + point[1] * band.normal[1]
      const rear = along - band.edgeM - pad.marginM
      const front = band.frontM - along - pad.marginM
      return {
        pad: 0,
        u: Math.max(rear, front),
        onEdgeSide: rear >= front,
      }
    }
    let inZone: Governing | undefined
    let inZoneD = Number.POSITIVE_INFINITY
    let nearest: Governing | undefined
    pads.forEach((pad, index) => {
      const distance = outlineDistance(point, pad.outline)
      const u = distance - pad.marginM
      if (u <= 0 && distance < inZoneD) {
        inZoneD = distance
        inZone = { pad: index, u, onEdgeSide: true }
      }
      if (!nearest || u < nearest.u) nearest = { pad: index, u, onEdgeSide: true }
    })
    return (inZone ?? nearest) as Governing
  }
  const span = Math.max(...pads.map((pad) => pad.marginM)) + reachM + field.spacing
  const region = settings.region ?? {
    minX: Math.min(...pads.flatMap((pad) => pad.outline.map((p) => p[0]))) - span,
    minZ: Math.min(...pads.flatMap((pad) => pad.outline.map((p) => p[1]))) - span,
    maxX: Math.max(...pads.flatMap((pad) => pad.outline.map((p) => p[0]))) + span,
    maxZ: Math.max(...pads.flatMap((pad) => pad.outline.map((p) => p[1]))) + span,
  }
  const col0 = Math.max(0, Math.floor((region.minX - field.origin[0]) / field.spacing))
  const col1 = Math.min(field.cols - 1, Math.ceil((region.maxX - field.origin[0]) / field.spacing))
  const row0 = Math.max(0, Math.floor((region.minZ - field.origin[1]) / field.spacing))
  const row1 = Math.min(field.rows - 1, Math.ceil((region.maxZ - field.origin[1]) / field.spacing))
  const heights = new Int16Array(field.heights)
  const reached = new Float32Array(field.heights.length).fill(Number.NaN)
  const cell = field.spacing * field.spacing
  const padSamples = pads.map(() => 0)
  const first = pads[0] as GradePad
  const retain = band ? undefined : settings.retain
  /** Ground the first pad's face holds: as it was, cut back only over what the face can hold. */
  const low = settings.lowLine
  // Over the face the cut starts past the low line, so the line is its foot and not the face's top.
  const heldFromM = retain ? retain.atM + (low && !band ? low.offM + low.widthM : 0) : 0
  const held = (beforeM: number, distance: number) =>
    retain
      ? Math.min(
          beforeM,
          first.heightM +
            retain.heightM +
            batterRise(Math.max(0, distance - heldFromM), run, riser),
        )
      : beforeM
  const line =
    low && !band
      ? solveLowLine(first, low, padFallPerM, retain, (point, distance) =>
          held(heightAt(field, point[0], point[1]), distance),
        )
      : undefined
  /** The most the ground may stand at a point beside the first pad for the low line to run there. */
  const lowLineCap = (point: Vec2): number => {
    if (!line || !low) return Number.POSITIVE_INFINITY
    const { distance, edge, along } = nearestOnOutline(point, first.outline)
    const near = retain ? retain.atM + low.offM : first.marginM
    // The pad itself, and an areaway before a face, are as they were made.
    if (distance <= (retain ? retain.atM : near)) return Number.POSITIVE_INFINITY
    let cap = Number.POSITIVE_INFINITY
    const bottom = lowLineBottom(line, edge, along)
    if (!Number.isNaN(bottom))
      cap =
        distance < near
          ? bottom + (near - distance) * low.faceFallPerM
          : distance <= near + low.widthM
            ? bottom
            : bottom + batterRise(distance - near - low.widthM, run, riser)
    for (const tail of line.tails) {
      const dx = point[0] - tail.from[0]
      const dz = point[1] - tail.from[1]
      const along = dx * tail.way[0] + dz * tail.way[1]
      if (along < 0 || along > tail.lengthM) continue
      const beside = Math.abs(dx * tail.way[1] - dz * tail.way[0]) - low.widthM / 2
      cap = Math.min(
        cap,
        tail.fromM - tail.fallPerM * along + (beside > 0 ? batterRise(beside, run, riser) : 0),
      )
    }
    return cap
  }
  let changedSamples = 0
  let cutVolumeM3 = 0
  let fillVolumeM3 = 0
  let farthestChangeM = 0
  let outsideLotSamples = 0
  let outsideLotMaxM = 0
  let lawnSamples = 0
  const changed: number[] = []
  for (let row = row0; row <= row1; row++) {
    for (let col = col0; col <= col1; col++) {
      const index = row * field.cols + col
      const point: Vec2 = [
        field.origin[0] + col * field.spacing,
        field.origin[1] + row * field.spacing,
      ]
      const { pad: padIndex, u, onEdgeSide } = governing(point)
      const lawn = upperLevelM !== undefined && onEdgeSide
      if (u > reachM && !(lawn && lawnToEdge)) continue
      reached[index] = u
      const pad = pads[padIndex] as GradePad
      // The pad's height at its edge, where the batter and the wall start.
      const padHeightM = pad.heightM - padFallPerM * pad.marginM
      const beforeQ = field.heights[index] ?? 0
      const beforeM = beforeQ * field.step
      const rise = () => batterRise(u, run, riser)
      let target = beforeM
      // Beside a pad that holds its high side: ground over the pad's own surface stays, held.
      const distance = u + pad.marginM
      const surfaceM =
        u <= 0 ? pad.heightM - padFallPerM * Math.max(0, distance) : padHeightM - rise()
      if (retain && padIndex === 0 && distance > 0 && beforeM > surfaceM + EPS_M)
        target = distance <= retain.atM ? pad.heightM : held(beforeM, distance)
      else if (u <= 0) target = pad.heightM - padFallPerM * Math.max(0, u + pad.marginM)
      else if (lawn)
        target =
          upperLevelM >= padHeightM
            ? Math.min(upperLevelM, padHeightM + wallM + rise())
            : Math.max(upperLevelM, padHeightM - wallM - rise())
      else if (beforeM > padHeightM + EPS_M) target = Math.min(beforeM, padHeightM + wallM + rise())
      else if (beforeM < padHeightM - EPS_M) target = Math.max(beforeM, padHeightM - wallM - rise())
      if (pad.cutOnly && target > beforeM) target = beforeM
      if (line && low && padIndex === 0) {
        target = Math.min(target, lowLineCap(point))
        // A line already there is not filled back in.
        const near = retain ? retain.atM + low.offM : pad.marginM
        if (target > beforeM && distance > near - 0.01 && distance < near + low.widthM + 2) {
          const { edge, along } = nearestOnOutline(point, first.outline)
          if (lowLineKept(line, edge, along)) target = beforeM
        }
      }
      const nextQ = quantize(field, target)
      const here = inside(point)
      if (here && u <= 0) padSamples[padIndex] = (padSamples[padIndex] ?? 0) + 1
      if (nextQ === beforeQ) {
        if (here && lawn && u > 0 && nextQ === quantize(field, upperLevelM)) lawnSamples++
        continue
      }
      if (!here) {
        outsideLotSamples++
        outsideLotMaxM = Math.max(outsideLotMaxM, Math.abs(nextQ - beforeQ) * field.step)
        continue
      }
      heights[index] = nextQ
      changedSamples++
      changed.push(index)
      if (lawn && u > 0 && nextQ === quantize(field, upperLevelM)) lawnSamples++
      if (u > 0) farthestChangeM = Math.max(farthestChangeM, u)
      const movedM = (nextQ - beforeQ) * field.step
      if (movedM < 0) cutVolumeM3 += -movedM * cell
      else fillVolumeM3 += movedM * cell
    }
  }
  return {
    heights,
    changedSamples,
    cutVolumeM3,
    fillVolumeM3,
    padAreaM2: padSamples.reduce((sum, count) => sum + count, 0) * cell,
    padAreasM2: padSamples.map((count) => count * cell),
    farthestChangeM,
    outsideLotSamples,
    outsideLotMaxM,
    lawnAreaM2: lawnSamples * cell,
    steepestSlopeDeg: steepestSlope(field, heights, changed, exactWall ? reached : undefined),
    ...(line?.facts ? { lowLine: line.facts } : {}),
  }
}

/**
 * The steepest central-difference slope, in degrees, over the changed samples and their neighbours. With an
 * exact wall the face between the pad and the bank is not ground the tiles describe: samples within a cell
 * of the pad edge are left out.
 */
function steepestSlope(
  field: TerrainField,
  heights: Int16Array,
  changed: number[],
  reached?: Float32Array,
): number {
  const clamp = (col: number, row: number) =>
    Math.max(0, Math.min(field.rows - 1, row)) * field.cols +
    Math.max(0, Math.min(field.cols - 1, col))
  const at = (col: number, row: number) => (heights[clamp(col, row)] ?? 0) * field.step
  const nearPadEdge = (col: number, row: number) =>
    [
      [0, 0],
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ].some(([dc, dr]) => {
      const u = reached?.[clamp(col + (dc as number), row + (dr as number))]
      return u === undefined || Number.isNaN(u) || u <= 0
    })
  let steepest = 0
  for (const index of changed) {
    const col = index % field.cols
    const row = Math.floor(index / field.cols)
    if (reached && nearPadEdge(col, row)) continue
    const dhdx = (at(col + 1, row) - at(col - 1, row)) / (2 * field.spacing)
    const dhdz = (at(col, row + 1) - at(col, row - 1)) / (2 * field.spacing)
    steepest = Math.max(steepest, Math.atan(Math.hypot(dhdx, dhdz)))
  }
  return (steepest * 180) / Math.PI
}
