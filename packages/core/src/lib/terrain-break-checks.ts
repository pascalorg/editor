import { refuse } from '../agent-tools/refusal'
import type { TerrainBreakNode } from '../schema/nodes/terrain-break'
import { segmentsIntersect } from './polygon-relations'
import {
  type BreakShape,
  EPS,
  edgesOf,
  type Point,
  rayEndpointsOf,
  signedArea,
  type TerrainBreakHeightValue,
  terrainBreakIsClosed,
  terrainBreakIsStraightOpen,
} from './terrain-break-line'

function validateSideHeight(
  value: TerrainBreakHeightValue,
  lineLength: number,
  closed: boolean,
): void {
  if (value === 'ground') return
  if (typeof value === 'number') {
    if (!Number.isFinite(value))
      refuse('invalid_input', 'Terrain-break side heights must be finite numbers or ground.')
    return
  }
  if (!Array.isArray(value) || value.length !== lineLength || !value.every(Number.isFinite)) {
    refuse(
      'invalid_input',
      `Per-vertex terrain-break heights must be an array of ${lineLength} finite numbers matching line.length.`,
    )
  }
  if (closed && Math.abs((value[0] ?? 0) - (value.at(-1) ?? 0)) > 1e-6) {
    refuse(
      'invalid_input',
      'A closed terrain break with per-vertex heights must repeat the first height at the closing vertex.',
    )
  }
}

export function validateTerrainBreak(boundary: BreakShape): void {
  const line = boundary.line
  if (
    !Array.isArray(line) ||
    line.length < 2 ||
    line.length > 513 ||
    line.some((p) => !Array.isArray(p) || p.length !== 2 || !p.every(Number.isFinite))
  )
    refuse('invalid_input', 'A terrain break needs 2 to 513 finite [x,z] points.')
  if (boundary.left === 'ground' && boundary.right === 'ground')
    refuse('invalid_input', 'At least one terrain-break side must have a numeric height.')
  if (
    boundary.batterDeg !== undefined &&
    (!Number.isFinite(boundary.batterDeg) || boundary.batterDeg < 0 || boundary.batterDeg > 60)
  )
    refuse('invalid_input', 'Terrain-break batterDeg must be between 0 and 60 degrees.')
  const closed = terrainBreakIsClosed(boundary)
  validateSideHeight(boundary.left, line.length, closed)
  validateSideHeight(boundary.right, line.length, closed)
  const edges = edgesOf(boundary)
  if (edges.some(([a, b]) => !Number.isFinite(Math.hypot(b[0] - a[0], b[1] - a[1]))))
    refuse('invalid_input', 'Terrain-break edge lengths must be finite.')
  if (edges.some(([a, b]) => Math.hypot(b[0] - a[0], b[1] - a[1]) <= EPS))
    refuse('unsupported_geometry', 'A terrain break cannot have a collapsed edge.')

  // Reject 180° fold-back reversals at consecutive segments for both open and closed lines.
  for (let i = 1; i < edges.length; i++) {
    const [a, b] = edges[i - 1] as [Point, Point]
    const [, c] = edges[i] as [Point, Point]
    const dx1 = b[0] - a[0]
    const dz1 = b[1] - a[1]
    const dx2 = c[0] - b[0]
    const dz2 = c[1] - b[1]
    const dot = dx1 * dx2 + dz1 * dz2
    const cr = dx1 * dz2 - dz1 * dx2
    if (dot < 0 && Math.abs(cr) <= EPS * Math.hypot(dx1, dz1) * Math.hypot(dx2, dz2)) {
      refuse('unsupported_geometry', 'A terrain break cannot fold back onto itself.')
    }
  }

  // Non-adjacent edges may never intersect.
  for (let i = 0; i < edges.length; i++) {
    for (let j = i + 2; j < edges.length; j++) {
      if (closed && i === 0 && j === edges.length - 1) continue
      const a = edges[i]
      const b = edges[j]
      if (a && b && segmentsIntersect(a[0], a[1], b[0], b[1]))
        refuse('unsupported_geometry', 'A terrain break cannot intersect itself.')
    }
  }

  if (!closed) {
    if (edges.length > 1 && !terrainBreakIsStraightOpen(boundary)) {
      // Ensure the extended start/end rays do not cross each other or interior polyline segments.
      const { startFar, endFar } = rayEndpointsOf(line)
      const p0 = line[0] as Point
      const pk = line.at(-1) as Point
      if (segmentsIntersect(startFar, p0, pk, endFar))
        refuse(
          'unsupported_geometry',
          'An open polyline terrain break cannot have converging end rays that intersect.',
        )
      for (let i = 1; i < edges.length; i++) {
        const [a, b] = edges[i] as [Point, Point]
        if (segmentsIntersect(startFar, p0, a, b))
          refuse(
            'unsupported_geometry',
            'An open polyline terrain break cannot loop across its start extension.',
          )
      }
      for (let i = 0; i < edges.length - 1; i++) {
        const [a, b] = edges[i] as [Point, Point]
        if (segmentsIntersect(pk, endFar, a, b))
          refuse(
            'unsupported_geometry',
            'An open polyline terrain break cannot loop across its end extension.',
          )
      }
    }
    return
  }

  if (line.length < 4)
    refuse('unsupported_geometry', 'A closed terrain break needs a simple CCW ring.')
  const area = signedArea(line)
  if (Math.abs(area) <= EPS)
    refuse('unsupported_geometry', 'A closed terrain break must enclose area.')
  if (area < 0)
    refuse(
      'unsupported_geometry',
      'Closed terrain breaks must be wound counterclockwise (left side inside).',
    )
}

export function terrainLinePolygonCrossings(from: Point, to: Point, polygon: Point[]): number[] {
  const dx = to[0] - from[0]
  const dz = to[1] - from[1]
  const length2 = dx * dx + dz * dz
  const result: number[] = []
  for (let i = 0; i < polygon.length; i++) {
    const a = polygon[i]
    const b = polygon[(i + 1) % polygon.length]
    if (!a || !b) refuse('invalid_polygon', 'The property has a missing corner.')
    const ex = b[0] - a[0]
    const ez = b[1] - a[1]
    const ax = a[0] - from[0]
    const az = a[1] - from[1]
    const det = dx * ez - dz * ex
    if (Math.abs(det) <= EPS) {
      if (Math.abs(dx * az - dz * ax) <= EPS)
        result.push(
          (ax * dx + az * dz) / length2,
          ((b[0] - from[0]) * dx + (b[1] - from[1]) * dz) / length2,
        )
      continue
    }
    const u = (ax * dz - az * dx) / det
    if (u >= -EPS && u <= 1 + EPS) result.push((ax * ez - az * ex) / det)
  }
  return result.sort((a, b) => a - b)
}

export function validateTerrainBreakLotSpan(boundary: TerrainBreakNode, polygon: Point[]): void {
  if (terrainBreakIsClosed(boundary)) return
  if (polygon.length < 3 || polygon.some((point) => !point.every(Number.isFinite)))
    refuse('invalid_polygon', 'The site needs a finite property polygon.')
  const from = boundary.line[0]
  const to = boundary.line.at(-1)
  if (!from || !to) refuse('invalid_input', 'A terrain break needs two endpoints.')
  if (terrainBreakIsStraightOpen(boundary)) {
    const crossings = terrainLinePolygonCrossings(from, to, polygon)
    if (crossings.some((t) => t < -EPS || t > 1 + EPS))
      refuse(
        'unsupported_geometry',
        'An open terrain break must cover the whole lot crossing; extend its endpoints before enlarging the property.',
      )
    return
  }
  // Multi-segment open polyline: neither end ray may travel through the interior of the lot.
  const firstNext = boundary.line[1] as Point
  const lastPrev = boundary.line.at(-2) as Point
  const startCrossings = terrainLinePolygonCrossings(from, firstNext, polygon)
  const endCrossings = terrainLinePolygonCrossings(lastPrev, to, polygon)
  if (startCrossings.some((t) => t < -EPS) || endCrossings.some((t) => t > 1 + EPS)) {
    refuse(
      'unsupported_geometry',
      'An open terrain break must cover the whole lot crossing; extend its endpoints to the property boundary.',
    )
  }
}
