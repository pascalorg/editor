import { along, meetPlane } from '../placement-scene'
import type { RunPoint, RunSurfaceFrame } from './distribution-run-contract'

export function intersectRunPlane(
  ray: { origin: RunPoint; direction: RunPoint },
  frame: RunSurfaceFrame,
): RunPoint | null {
  return meetPlane(ray, frame.origin, frame.normal)?.point ?? null
}

export function resolveRunCursorPlane({
  hit,
  working,
  ray,
  fallback,
  clearance,
}: {
  hit: { point: RunPoint; frame: RunSurfaceFrame } | null
  working: RunSurfaceFrame | null
  ray?: { origin: RunPoint; direction: RunPoint }
  fallback: RunPoint
  clearance: number
}): { point: RunPoint; frame: RunSurfaceFrame } {
  if (hit) {
    const offset = (point: RunPoint): RunPoint => along(point, hit.frame.normal, clearance)
    return { point: offset(hit.point), frame: { ...hit.frame, origin: offset(hit.frame.origin) } }
  }
  if (!working) throw new Error('A cursor requires a surface or a working plane')
  return { point: ray ? (intersectRunPlane(ray, working) ?? fallback) : fallback, frame: working }
}
