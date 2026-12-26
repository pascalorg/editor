import type { AnyNode } from '../schema/types'
import { editPaths, presentReferences } from '../utils/declared-references'
import { readPath, readReferenceIds } from '../utils/scene-reference-fields'
import { capabilityOf } from './registry'
import type { NodePlace } from './types'

type Point = readonly number[]
type Carry = (point: [number, number]) => readonly [number, number]

const isPoint = (value: unknown): value is number[] =>
  Array.isArray(value) && value.length > 1 && value.every((v) => typeof v === 'number')

/**
 * Where a kind that declares no `place` keeps it: a position, two ends with the path between them,
 * a path alone, or an outline with what is painted in it. The first point of a row tells it.
 */
const USUAL: readonly NodePlace[] = [
  { points: ['position'], yaw: 'rotation' },
  { points: ['start', 'end', 'path[]'] },
  { points: ['polygon[]', 'holes[][]'], painted: ['regions[].polygon[]'] },
  { points: ['path[]'] },
  { points: ['outline[]', 'center'], painted: ['strokes[].points[]'] },
]

const pointsAt = (node: AnyNode, { points }: NodePlace): Point[] =>
  points.flatMap((path) => readPath(node, path).filter(isPoint))

/** Where a node keeps its place on its level, or undefined where nothing says so. */
export function placeOf(node: AnyNode): NodePlace | undefined {
  return (
    capabilityOf(node, 'place') ??
    USUAL.find(({ points: [first] }) => readPath(node, first!).some(isPoint))
  )
}

/** Every point of its level the node is stored at: `[x, z]` or `[x, y, z]`. */
export function placedPoints(node: AnyNode): Point[] {
  const place = placeOf(node)
  return place ? pointsAt(node, place) : []
}

/** The nodes its points are bound to: one that stays behind holds its point there. */
export function placeHolders(node: AnyNode): string[] {
  const points = placeOf(node)?.points ?? []
  return presentReferences(node).flatMap(({ namespace, path }) =>
    namespace === 'node' && points.some((point) => path.startsWith(`${point}.`))
      ? readReferenceIds(node, path)
      : [],
  )
}

/**
 * The stored fields of a node taken elsewhere on its level, whole; its yaw too when it is
 * turned.
 */
export function carriedPlace(
  node: AnyNode,
  carry: Carry,
  turn?: (yaw: number) => number,
): Partial<AnyNode> {
  const place = placeOf(node)
  if (!place) return {}
  const { vectors = [], painted = [] } = place
  const points = [...place.points, ...painted]
  const yaw = !turn || !place.yaw ? [] : [place.yaw]
  const fields = new Set([...points, ...vectors, ...yaw].map((path) => /^\w+/.exec(path)![0]))
  const patch = structuredClone(
    Object.fromEntries(Object.entries(node).filter(([field]) => fields.has(field))),
  ) as unknown as AnyNode
  const [ox, oz] = carry([0, 0])
  const moved = (value: unknown, x0: number, z0: number) => {
    if (!isPoint(value)) return value
    const [x, z] = carry([value[0]!, value.at(-1)!])
    return value.length === 2 ? [x - x0, z - z0] : [x - x0, value[1], z - z0]
  }
  editPaths(patch, points, (value) => moved(value, 0, 0))
  editPaths(patch, vectors, (value) => moved(value, ox, oz))
  editPaths(patch, yaw, (value) => {
    if (Array.isArray(value)) return [value[0], turn!(value[1]), value[2]]
    return typeof value === 'number' ? turn!(value) : value
  })
  return patch
}
