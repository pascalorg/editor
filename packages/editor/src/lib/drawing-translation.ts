import type { AnyNode } from '@pascal-app/core'
import { steppedRotation } from '../components/tools/item/placement-math'
import { ownsRotationKey } from './node-rotation'

/** The points a drawn node stores, or null for one that keeps a place instead (a roof). */
export function drawnPoints(node: AnyNode): number[][] | null {
  const source = node as {
    polygon?: number[][]
    path?: number[][]
    outline?: number[][]
    center?: number[]
    start?: number[]
    end?: number[]
  }
  const list = source.polygon ?? source.path ?? source.outline
  // A site keeps its outline in a record of its own.
  if (Array.isArray(list)) return list
  if (Array.isArray(source.center)) return [source.center]
  return source.start && source.end ? [source.start, source.end] : null
}

/** Outline-defined nodes translate their authored points; no mesh transform is read. */
export function translateDrawing(node: AnyNode, dx: number, dz: number): Partial<AnyNode> {
  const source = node as Record<string, unknown>
  const point = (p: number[]) =>
    p.length === 2 ? [p[0]! + dx, p[1]! + dz] : [p[0]! + dx, p[1], p[2]! + dz]
  const patch: Record<string, unknown> = {}
  for (const field of ['start', 'end', 'center', 'position'])
    if (Array.isArray(source[field])) patch[field] = point(source[field] as number[])
  for (const field of ['polygon', 'path', 'outline'])
    if (Array.isArray(source[field])) patch[field] = (source[field] as number[][]).map(point)
  // Site-space brush strokes (a lawn's) are painted on the ground the outline covers.
  if (Array.isArray(source.strokes))
    patch.strokes = (source.strokes as { points: number[][] }[]).map((stroke) => ({
      ...stroke,
      points: stroke.points.map(point),
    }))
  if (Array.isArray(source.holes))
    patch.holes = (source.holes as number[][][]).map((ring) => ring.map(point))
  return patch as Partial<AnyNode>
}

type Ended = { start: [number, number]; end: [number, number] }

/** The two ends of a straight-stored node (a wall): its line is its heading, so R and T turn that. */
function planEnds(node: AnyNode): Ended | null {
  const { start, end, position, path } = node as Partial<Ended> & {
    position?: unknown
    path?: unknown[]
  }
  return start?.length === 2 && end?.length === 2 && !position && !path?.length
    ? { start, end }
    : null
}

export const turnsByEnds = (node: AnyNode): boolean => !!planEnds(node) && !ownsRotationKey(node)

/** One R or T of a node held by its two ends, about its middle: the next 45°, as any other turn. */
export function turnEnds(node: AnyNode, direction: 1 | -1): Partial<AnyNode> {
  const ends = planEnds(node)
  if (!ends) return {}
  const [x, z] = middleOf([ends.start, ends.end])
  const dx = ends.end[0] - x
  const dz = ends.end[1] - z
  const yaw = steppedRotation(Math.atan2(-dz, dx), direction)
  const half = Math.hypot(dx, dz)
  const [cos, sin] = [half * Math.cos(yaw), -half * Math.sin(yaw)]
  return { start: [x - cos, z - sin], end: [x + cos, z + sin] } as Partial<AnyNode>
}

/** The middle of plan or 3D points, in plan. */
export function middleOf(points: readonly (readonly number[])[]): [number, number] {
  return points.reduce<[number, number]>(
    ([x, z], point) => [x + point[0]! / points.length, z + point.at(-1)! / points.length],
    [0, 0],
  )
}
