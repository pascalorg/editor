import {
  type CanonicalHandleDescriptor,
  type PointHandle,
  type RampNode,
  rampStations,
} from '@pascal-app/core'
import { getSegmentGridStep, snapScalarToGrid } from '@pascal-app/editor'
import { moveRampPoint, type PlanPoint, rampSegmentFrames, rampSegmentThrough } from './centreline'
import { editRamp } from './edit'

/** On the roadway at that place. */
function onRamp(ramp: RampNode, [x, z]: PlanPoint): [number, number, number] {
  let nearest = { gap: Number.POSITIVE_INFINITY, height: ramp.startHeight }
  try {
    for (const { point, height } of rampStations(ramp)) {
      const gap = Math.hypot(point[0] - x, point[1] - z)
      if (gap < nearest.gap) nearest = { gap, height }
    }
  } catch {
    // Dragged where no ramp can be, its points still show where they are.
  }
  return [x, nearest.height, z]
}

function rampHandle(
  field: string,
  at: (ramp: RampNode) => PlanPoint | undefined,
  reshape: (ramp: RampNode, point: PlanPoint) => Partial<RampNode>,
  rest: Partial<PointHandle<RampNode>> = {},
): PointHandle<RampNode> {
  /** Why no ramp can be where the pointer is; it stays as it was meanwhile. */
  let refused: string | null = null
  return {
    kind: 'point',
    field,
    ...rest,
    placement: { position: (ramp) => onRamp(ramp, at(ramp) ?? ramp.start) },
    apply: (initial, [x, , z], _scene, modifiers) => {
      const step = modifiers?.altKey ? 0 : getSegmentGridStep()
      try {
        const patch = reshape(initial, [snapScalarToGrid(x, step), snapScalarToGrid(z, step)])
        rampStations({ ...initial, ...patch })
        refused = null
        return patch
      } catch (error) {
        refused = error instanceof Error ? error.message : String(error)
        return {}
      }
    },
    readout: (initial) =>
      refused ? [{ text: refused, at: onRamp(initial, at(initial) ?? initial.start) }] : [],
    // The ground follows once, on release.
    commit: (ramp, patch, scene) => {
      if (Object.keys(patch).length) editRamp(scene, ramp.id, () => patch)
    },
  }
}

/** The ends of every stretch, and its middle: pulled sideways, that bends the stretch into an arc. */
export const rampHandles = (ramp: RampNode): CanonicalHandleDescriptor<RampNode>[] => [
  ...ramp.segments.map((_, index) =>
    rampHandle(
      `segments.${index}.bend`,
      (n) => rampSegmentFrames(n)[index]?.midpoint,
      (n, point) => {
        const bent = rampSegmentFrames(n)[index]
        if (!bent) return {}
        const arc = rampSegmentThrough(bent.start, bent.end, point)
        return { segments: n.segments.map((old, i) => (i === index ? arc : old)) }
      },
      { role: 'quiet' },
    ),
  ),
  ...[ramp.start, ...ramp.segments].map((_, index) =>
    rampHandle(
      index ? `segments.${index - 1}.end` : 'start',
      (n) => (index ? rampSegmentFrames(n)[index - 1]?.end : n.start),
      (n, point) => moveRampPoint(n, index, point),
      index === 0
        ? { endpoint: 'start' }
        : index === ramp.segments.length
          ? { endpoint: 'end' }
          : {},
    ),
  ),
]
