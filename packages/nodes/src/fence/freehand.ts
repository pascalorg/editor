import { getFenceSplineLength, TUNING } from '@pascal-app/core'
import type { DrawingRecipe } from '@pascal-app/editor'
import { draftFence, type FencePlanPoint, planDrawnFence } from './drafting'

const FREEHAND_MAX_CONTROL_POINTS = 64

function simplifyFreehandPath(
  points: FencePlanPoint[],
  tolerance = TUNING.fence.freehandSmooth,
): FencePlanPoint[] {
  if (points.length <= 2) return points

  let threshold = tolerance * tolerance
  while (true) {
    const keep = new Uint8Array(points.length)
    keep[0] = 1
    keep[points.length - 1] = 1
    const ranges: Array<[number, number]> = [[0, points.length - 1]]

    while (ranges.length > 0) {
      const [start, end] = ranges.pop()!
      const a = points[start]!
      const b = points[end]!
      const dx = b[0] - a[0]
      const dz = b[1] - a[1]
      const lengthSquared = dx * dx + dz * dz
      let farthestIndex = -1
      let farthestDistanceSquared = threshold

      for (let index = start + 1; index < end; index += 1) {
        const point = points[index]!
        const t =
          lengthSquared > 1e-9
            ? Math.max(
                0,
                Math.min(1, ((point[0] - a[0]) * dx + (point[1] - a[1]) * dz) / lengthSquared),
              )
            : 0
        const offsetX = point[0] - (a[0] + dx * t)
        const offsetZ = point[1] - (a[1] + dz * t)
        const distanceSquared = offsetX * offsetX + offsetZ * offsetZ
        if (distanceSquared > farthestDistanceSquared) {
          farthestDistanceSquared = distanceSquared
          farthestIndex = index
        }
      }

      if (farthestIndex >= 0) {
        keep[farthestIndex] = 1
        ranges.push([start, farthestIndex], [farthestIndex, end])
      }
    }

    const simplified = points.filter((_, index) => keep[index] === 1)
    if (simplified.length <= FREEHAND_MAX_CONTROL_POINTS) return simplified
    threshold *= 2.25
  }
}

const apart = (a: FencePlanPoint, b: FencePlanPoint) => Math.hypot(a[0] - b[0], a[1] - b[1])

/** Where the pointer was sampled, and the few of those points the curve goes through. */
type FreehandStroke = { samples: FencePlanPoint[]; points: FencePlanPoint[] }

/** A fence drawn by dragging. Every other one is drawn by the shared path tool (`placement`). */
export const freehandFence: DrawingRecipe<FreehandStroke> = (input) => {
  const { action, parentId, point, nodes } = input
  // A camera move does not interrupt it: the next sample goes on from the last.
  if (!parentId || action === 'interrupt') return { accepted: false }
  let stroke = input.state ?? { samples: [point], points: [point] }
  const ends = action === 'release' || action === 'finish'
  if (
    action !== 'finish' &&
    apart(point, stroke.samples.at(-1)!) >=
      (ends ? TUNING.fence.freehandMove : TUNING.fence.freehandSample)
  ) {
    const samples = [...stroke.samples, point]
    stroke = { samples, points: simplifyFreehandPath(samples) }
  }
  // Until it is let go, the curve also reaches the pointer.
  const { points } = stroke
  const path = ends || !apart(point, points.at(-1)!) ? points : [...points, point]
  const next = ends ? null : { state: stroke, points }
  if (path.length < 2 || (ends && getFenceSplineLength(path) < 0.01))
    return { accepted: true, next }
  const id = input.id('fence') as `fence_${string}`
  const node = draftFence({ id, parentId, path }, nodes)
  return { accepted: true, next, edit: ends ? planDrawnFence(node, nodes) : { node }, leave: true }
}
