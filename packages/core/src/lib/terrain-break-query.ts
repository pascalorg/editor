import { refuse } from '../agent-tools/refusal'
import { queryNodes } from '../runtime/node-queries'
import type { TerrainBreakNode } from '../schema/nodes/terrain-break'
import { segmentsIntersect } from './polygon-relations'
import { validateTerrainBreak } from './terrain-break-checks'
import {
  cross,
  EPS,
  edgesOf,
  type Point,
  rayEndpointsOf,
  signedArea,
  terrainBreakIsClosed,
  terrainBreakIsStraightOpen,
} from './terrain-break-line'
import type { TerrainNodes, TerrainSite } from './terrain-tiles'

function extendedSegmentsOf(boundary: TerrainBreakNode): [Point, Point][] {
  const edges = edgesOf(boundary)
  if (terrainBreakIsClosed(boundary)) return edges
  const { startFar, endFar } = rayEndpointsOf(boundary.line)
  return [[startFar, boundary.line[0] as Point], ...edges, [boundary.line.at(-1) as Point, endFar]]
}

function breaksCross(a: TerrainBreakNode, b: TerrainBreakNode): boolean {
  if (terrainBreakIsStraightOpen(a) && terrainBreakIsStraightOpen(b)) {
    const [p, q] = edgesOf(a)[0] as [Point, Point]
    const [r, s] = edgesOf(b)[0] as [Point, Point]
    const determinant = (q[0] - p[0]) * (s[1] - r[1]) - (q[1] - p[1]) * (s[0] - r[0])
    return Math.abs(determinant) > EPS || Math.abs(cross(p, q, r)) <= EPS
  }
  if (terrainBreakIsStraightOpen(a) && terrainBreakIsClosed(b)) {
    const [p, q] = edgesOf(a)[0] as [Point, Point]
    const signs = b.line.map((point) => cross(p, q, point))
    return Math.min(...signs) <= EPS && Math.max(...signs) >= -EPS
  }
  if (terrainBreakIsStraightOpen(b) && terrainBreakIsClosed(a)) {
    const [p, q] = edgesOf(b)[0] as [Point, Point]
    const signs = a.line.map((point) => cross(p, q, point))
    return Math.min(...signs) <= EPS && Math.max(...signs) >= -EPS
  }
  const ae = extendedSegmentsOf(a)
  const be = extendedSegmentsOf(b)
  return ae.some(([p, q]) => be.some(([r, s]) => segmentsIntersect(p, q, r, s)))
}

function ringArea(boundary: TerrainBreakNode): number {
  return Math.abs(signedArea(boundary.line))
}

/** The breaks of a site, open ones first, then wider rings: the order they shape the ground in. */
export function terrainBreaksOf(
  site: Pick<TerrainSite, 'id'> | null | undefined,
  nodes?: TerrainNodes,
): TerrainBreakNode[] {
  if (!site?.id || !nodes) return []
  const breaks = queryNodes<TerrainBreakNode>(nodes, { type: 'terrain-break', parentId: site.id })
  for (const boundary of breaks) validateTerrainBreak(boundary)
  breaks.sort(
    (a, b) =>
      Number(terrainBreakIsClosed(a)) - Number(terrainBreakIsClosed(b)) ||
      ringArea(b) - ringArea(a) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  )
  for (const [i, boundary] of breaks.entries()) {
    if (breaks.slice(0, i).some((other) => breaksCross(boundary, other)))
      refuse(
        'crossing_breaks',
        'Terrain breaks may not cross, touch or share a supporting open line.',
      )
  }
  if (
    breaks.length > 1 &&
    breaks.some((boundary) => terrainBreakIsClosed(boundary) && boundary.right !== 'ground')
  )
    refuse(
      'conflicting_breaks',
      'A closed break with a numeric exterior cannot be combined with other breaks.',
    )
  return breaks
}
