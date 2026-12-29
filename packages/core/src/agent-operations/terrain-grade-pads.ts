import type { z } from 'zod'
import { refuse } from '../agent-tools/refusal'
import { intersection, area as sharedArea } from '../lib/polygon-boolean'
import { classifyEdges, edgeLength, outwardNormal, resolveFrontEdge } from '../lib/setback-envelope'
import { queryNodes } from '../runtime/node-queries'
import type { SiteNode } from '../schema'
import { TerrainBreakNode } from '../schema/nodes/terrain-break'
import { polygonArea, type Vec2 } from '../services/plan-geometry'
import { footprintOf } from './terrain'
import type { GradePad } from './terrain-grade'
import type { gradeInput } from './terrain-grade-house'
import { houseLevelId, largestSlabOn, siteFrameFootprint } from './terrain-house'
import type { SceneNodes } from './types'
import type { SlabSurface } from './unguarded-drop-observations'

export const GRADE_DEFAULTS = { padBelowSlabM: 0.15, marginM: 1, run: 2, reachM: 15 } as const

export type GradeInput = z.infer<typeof gradeInput>
export type ResolvedPad = {
  levelId?: string
  slabId?: string
  slabTopM?: number
  outline: Vec2[]
  heightM: number
  marginM: number
}

/** One pad: a level's largest slab, or a given footprint with its height. */
export function resolveGradePad(
  nodes: SceneNodes,
  surfaces: () => SlabSurface[],
  want: {
    levelId?: string
    footprint?: number[][]
    padHeightM?: number
    padBelowSlabM?: number
    marginM?: number
  },
  defaults: { padBelowSlabM: number; marginM: number },
): ResolvedPad {
  if (want.levelId !== undefined && want.footprint !== undefined)
    refuse('invalid_input', 'Give a levelId or a footprint, not both.')
  const marginM = want.marginM ?? defaults.marginM
  if (want.footprint !== undefined) {
    if (want.padHeightM === undefined)
      refuse(
        'invalid_input',
        'A given footprint has no slab to take the pad height from; give padHeightM.',
      )
    return { outline: footprintOf(want.footprint), heightM: want.padHeightM, marginM }
  }
  const all = surfaces()
  const levelId = houseLevelId(nodes, all, want.levelId)
  const surface = largestSlabOn(all, levelId)
  const framed = siteFrameFootprint(nodes, surface)
  return {
    levelId,
    slabId: surface.slab.id,
    slabTopM: framed.slabTopM,
    outline: framed.footprint,
    heightM: want.padHeightM ?? framed.slabTopM - (want.padBelowSlabM ?? defaults.padBelowSlabM),
    marginM,
  }
}

/** Two outlines sharing more than this share of the smaller one stand one over the other. */
const STACKED_PADS_SHARE = 0.1

/**
 * Pads are the levels of a split-level house, side by side. Storeys one over the other are not:
 * a sample follows the nearest outline, so the upper storey's pad would win over the whole plan
 * and the ground floor would be buried under a platform at the upper floor's height.
 */
export function requirePadsSideBySide(pads: ResolvedPad[]): void {
  for (const [index, pad] of pads.entries())
    for (const other of pads.slice(index + 1)) {
      const shared = sharedArea(intersection(pad.outline, other.outline))
      const smaller = Math.min(polygonArea(pad.outline), polygonArea(other.outline))
      if (shared > STACKED_PADS_SHARE * smaller) {
        const name = (each: ResolvedPad) => each.levelId ?? 'a footprint'
        refuse(
          'invalid_input',
          `The outlines of ${name(pad)} and ${name(other)} stand one over the other (${shared.toFixed(1)} m2 in common): pads are the levels of a split-level house, side by side. Storeys one over the other share one seat, the level of the building that stands on the ground.`,
        )
      }
    }
}

const alongOf = (point: Vec2, normal: Vec2) => point[0] * normal[0] + point[1] * normal[1]

/** The straight edge a band grades along: its normal (from the house toward it) and where it stands. */
export function resolveGradeEdge(
  site: SiteNode,
  property: Vec2[],
  outline: Vec2[],
  edge: NonNullable<GradeInput['edge']>,
) {
  if ([edge.facing, edge.direction, edge.line].filter((given) => given !== undefined).length !== 1)
    refuse('invalid_input', 'Give exactly one of facing, direction or line for an edge.')
  let normal: Vec2
  let role: string | undefined
  let lineOffsetM: number | undefined
  if (edge.facing !== undefined) {
    const roles = classifyEdges(
      property,
      resolveFrontEdge(property, site.frontEdge, site.northRotation),
      site.streetEdges,
    )
    const longest = roles
      .map((edgeRole, index) => ({ edgeRole, index }))
      .filter(({ edgeRole }) => edgeRole === edge.facing)
      .sort((a, b) => edgeLength(property, b.index) - edgeLength(property, a.index))[0]
    if (!longest) refuse('invalid_input', `The lot has no ${edge.facing} edge.`)
    const [x, z] = outwardNormal(property, longest.index)
    normal = [x, z]
    role = edge.facing
  } else if (edge.direction !== undefined) {
    const [dx, dz] = edge.direction as [number, number]
    const length = Math.hypot(dx, dz)
    if (length < 1e-9)
      refuse('invalid_input', 'The edge direction needs two coordinates that are not both zero.')
    normal = [dx / length, dz / length]
  } else {
    const [from, to] = edge.line as [number[], number[]]
    const dx = (to[0] as number) - (from[0] as number)
    const dz = (to[1] as number) - (from[1] as number)
    const length = Math.hypot(dx, dz)
    if (length < 1e-9) refuse('invalid_input', 'The edge line needs two different points.')
    const perpendicular: Vec2 = [-dz / length, dx / length]
    const centroid: Vec2 = [
      outline.reduce((sum, p) => sum + p[0], 0) / outline.length,
      outline.reduce((sum, p) => sum + p[1], 0) / outline.length,
    ]
    const offset = alongOf([from[0] as number, from[1] as number], perpendicular)
    normal =
      alongOf(centroid, perpendicular) > offset
        ? [-perpendicular[0], -perpendicular[1]]
        : perpendicular
    lineOffsetM = alongOf([from[0] as number, from[1] as number], normal)
  }
  const frontM = Math.min(...outline.map((point) => alongOf(point, normal)))
  const supportM = Math.max(...outline.map((point) => alongOf(point, normal)))
  if (lineOffsetM !== undefined && lineOffsetM < supportM - 1e-6)
    refuse(
      'invalid_input',
      'The edge line cuts across the house; it must lie on or beyond the outline.',
    )
  return { normal, frontM, edgeM: lineOffsetM ?? supportM, role }
}

export const GRADE_WALL_SOURCE = 'grade_around_house'

/** The ring of a convex outline offset by `marginM`: straight beside each edge, an arc at each corner. */
function offsetRing(hull: Vec2[], marginM: number): Vec2[] {
  if (marginM <= 0) return hull
  const count = hull.length
  const normalOf = (index: number): Vec2 => {
    const from = hull[index] as Vec2
    const to = hull[(index + 1) % count] as Vec2
    const length = Math.hypot(to[0] - from[0], to[1] - from[1])
    return [(to[1] - from[1]) / length, -(to[0] - from[0]) / length]
  }
  const ring: Vec2[] = []
  for (let i = 0; i < count; i++) {
    const before = normalOf((i + count - 1) % count)
    const after = normalOf(i)
    const start = Math.atan2(before[1], before[0])
    let end = Math.atan2(after[1], after[0])
    while (end < start) end += 2 * Math.PI
    const steps = Math.max(1, Math.ceil((end - start) / (Math.PI / 12)))
    const corner = hull[i] as Vec2
    for (let k = 0; k <= steps; k++) {
      const angle = start + ((end - start) * k) / steps
      ring.push([corner[0] + marginM * Math.cos(angle), corner[1] + marginM * Math.sin(angle)])
    }
  }
  return ring
}

/** The faces a grading of this outline left on the site: the breaks it tagged with the outline. */
export function gradeWallsOf(nodes: SceneNodes, site: SiteNode, footprint: Vec2[]): string[] {
  const source = `${GRADE_WALL_SOURCE}:${gradeWallKey({ outline: footprint, heightM: 0, marginM: 0 })}`
  return queryNodes(nodes, { type: 'terrain-break', parentId: site.id })
    .filter((node) => node.metadata?.source === source)
    .map((node) => node.id)
}

export function gradeWallKey(pad: ResolvedPad): string {
  return (
    pad.levelId ??
    `footprint:${pad.outline.map((p) => `${p[0].toFixed(2)},${p[1].toFixed(2)}`).join(';')}`
  )
}

/** The part of a convex or concave polygon on one side of a line `along(point) = offset` (Sutherland–Hodgman). */
function clipPolygonAlong(
  polygon: Vec2[],
  normal: Vec2,
  offset: number,
  keep: 'below' | 'above',
): Vec2[] {
  const sign = keep === 'below' ? 1 : -1
  const depth = (point: Vec2) => sign * (alongOf(point, normal) - offset)
  const out: Vec2[] = []
  polygon.forEach((point, i) => {
    const next = polygon[(i + 1) % polygon.length] as Vec2
    const here = depth(point)
    const there = depth(next)
    if (here <= 0) out.push(point)
    if ((here < 0 && there > 0) || (here > 0 && there < 0)) {
      const t = here / (here - there)
      out.push([point[0] + (next[0] - point[0]) * t, point[1] + (next[1] - point[1]) * t])
    }
  })
  return out
}

/** A ring's corners with repeats and the closing repeat dropped, counter-clockwise in the site frame. */
function counterClockwise(ring: Vec2[]): Vec2[] {
  const corners = ring.filter((point, i) => {
    const previous = ring[(i + ring.length - 1) % ring.length] as Vec2
    return Math.hypot(point[0] - previous[0], point[1] - previous[1]) > 1e-9
  })
  const area = corners.reduce((sum, a, i) => {
    const b = corners[(i + 1) % corners.length] as Vec2
    return sum + a[0] * b[1] - b[0] * a[1]
  }, 0)
  return area < 0 ? corners.reverse() : corners
}

/**
 * The wall as a terrain-break. The pad is the numeric side (its whole region is the one plane), the
 * batter side is the ground the tiles describe: the face stands between them where the two heights differ.
 * Around a house the break is a ring (the convex hull, offset). Along a band it is a closed ring around
 * the pad strip, the strip clipped to `clip` (the property, or the written region), so the pad is level
 * across the lot between the strip's front and its edge and nowhere else.
 */
export function gradeWallBreak(
  site: SiteNode,
  clip: Vec2[],
  pad: GradePad,
  key: string,
  band: { normal: Vec2; frontM: number; edgeM: number } | undefined,
): TerrainBreakNode {
  const metadata = { source: `${GRADE_WALL_SOURCE}:${key}` }
  let ring: Vec2[]
  if (!band) {
    if (pad.outline.length < 3)
      refuse(
        'unsupported_geometry',
        'The outline is a line or a point; a wall has no ring to stand on.',
      )
    ring = offsetRing(pad.outline, pad.marginM)
  } else {
    const rear = clipPolygonAlong(clip, band.normal, band.edgeM + pad.marginM, 'below')
    const strip = counterClockwise(
      clipPolygonAlong(rear, band.normal, band.frontM - pad.marginM, 'above'),
    )
    if (strip.length < 3) refuse('invalid_input', 'The pad strip does not cross the property.')
    const convex = strip.every((a, i) => {
      const b = strip[(i + 1) % strip.length] as Vec2
      return strip.every(
        (point) => (b[0] - a[0]) * (point[1] - a[1]) - (b[1] - a[1]) * (point[0] - a[0]) >= -1e-9,
      )
    })
    if (!convex)
      refuse(
        'unsupported_geometry',
        'The pad strip is not convex across this lot, so its wall cannot be one terrain-break ring; grade without exactWall.',
      )
    ring = strip
  }
  return TerrainBreakNode.parse({
    parentId: site.id,
    line: [...ring, ring[0]],
    kind: 'retaining',
    left: pad.heightM,
    right: 'ground',
    metadata,
  })
}

export function lineLengthM(line: number[][]): number {
  return line
    .slice(1)
    .reduce(
      (sum, to, i) =>
        sum +
        Math.hypot(
          (to[0] as number) - (line[i]?.[0] as number),
          (to[1] as number) - (line[i]?.[1] as number),
        ),
      0,
    )
}
