export const GEOMETRY_WAIT_TIMEOUT = 2

/** Suspended tabs must not consume the geometry grace period in a single frame. */
export function advanceGeometryWait(elapsed: number, dt: number): number {
  return Math.min(GEOMETRY_WAIT_TIMEOUT, elapsed + Math.min(dt, 0.1))
}
