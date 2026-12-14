import { surfaceHostOf } from '../registry/surface-host'
import { computeGutterEaveY, GUTTER_EAVE_TUCK_INWARD } from '../schema/nodes/gutter'
import { getRidgeVentLinesForSegment } from '../schema/nodes/ridge-vent'
import { getRoofSegmentVisibleTopBounds, type RoofSegmentNode } from '../schema/nodes/roof-segment'
import { getRoofShapeEaveOverhang, getRoofShapeEaveSides } from '../schema/nodes/roof-segment-shape'
import type { AnyNode } from '../schema/types'

export type RoofSurfaceLine = {
  feature: string
  start: [number, number]
  end: [number, number]
  rotation: number
  elevation?: number
}

const lineCache = new WeakMap<RoofSegmentNode, RoofSurfaceLine[]>()

/** Semantic line identities are independent of tessellation and survive host edits. */
export function roofSurfaceLines(segment: AnyNode): RoofSurfaceLine[] {
  return surfaceHostOf(segment)?.lines?.(segment) ?? []
}
export function roofSegmentLines(segment: RoofSegmentNode): RoofSurfaceLine[] {
  if (segment.roofSystem === 'glazed') return []
  const cached = lineCache.get(segment)
  if (cached) return cached
  const bounds = getRoofSegmentVisibleTopBounds(segment)
  const ridges =
    segment.roofType === 'shed'
      ? [
          {
            name: 'high-eave',
            start: [bounds.minX, bounds.minZ] as [number, number],
            end: [bounds.maxX, bounds.minZ] as [number, number],
          },
        ]
      : getRidgeVentLinesForSegment(segment)
  const lines: RoofSurfaceLine[] = ridges.map((line) => ({
    ...line,
    feature: `ridge:${line.name === 'Ridge Vent' ? 'main' : line.name === 'high-eave' ? 'high-eave' : `${line.name === 'Slope Ridge Vent' ? 'lower' : 'hip'}:${(line.start[0] + line.end[0]) < 0 ? 'left' : 'right'}:${(line.start[1] + line.end[1]) < 0 ? 'back' : 'front'}`}`,
    rotation: Math.atan2(line.start[1] - line.end[1], line.end[0] - line.start[0]),
  }))
  const overhang = getRoofShapeEaveOverhang(segment)
  const x = Math.max(segment.width / 2, segment.width / 2 + overhang - GUTTER_EAVE_TUCK_INWARD)
  const z = Math.max(segment.depth / 2, segment.depth / 2 + overhang - GUTTER_EAVE_TUCK_INWARD)
  for (const side of getRoofShapeEaveSides(segment.roofType)) {
    const alongX = side.endsWith('Z')
    const sign = side.startsWith('+') ? 1 : -1
    lines.push({
      feature: `eave:${side}`,
      start: alongX ? [-x, sign * z] : [sign * x, -z],
      end: alongX ? [x, sign * z] : [sign * x, z],
      rotation: alongX ? (sign > 0 ? 0 : Math.PI) : (sign * Math.PI) / 2,
      elevation: computeGutterEaveY(segment),
    })
  }
  lineCache.set(segment, lines)
  return lines
}

export function roofLineCoordinates(line: RoofSurfaceLine, point: readonly number[]) {
  const dx = line.end[0] - line.start[0]
  const dz = line.end[1] - line.start[1]
  const length = Math.hypot(dx, dz)
  return {
    u: length ? ((point[0]! - line.start[0]) * dx + (point[2]! - line.start[1]) * dz) / length : 0,
    length,
    dx: length ? dx / length : 1,
    dz: length ? dz / length : 0,
  }
}
