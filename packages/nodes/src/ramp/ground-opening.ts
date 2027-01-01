import {
  type AnyNode,
  type RampNode,
  type Ring,
  rampHeightAt,
  rampOutline,
  rampProjectPoint,
  rampStepForSag,
} from '@pascal-app/core'
import { isAgentRefusal } from '@pascal-app/core/agent-tools'
import type { GroundOpening, GroundOpeningContext } from '@pascal-app/viewer'

/** How far the clipped edge may lie off the corridor's true edge, metres. */
const EDGE_SAG_M = 0.005

/**
 * The ground that the roadway of a graded ramp replaces. Null for a ramp that leaves the ground as it
 * is, and for a refused legacy one: coherence reports its geometry, and the Site is drawn without it.
 */
export function rampGroundRing(ramp: RampNode): Ring | null {
  if (ramp.visible === false || ramp.terrainMode !== 'cut-fill') return null
  try {
    // Finer than the default on a tight arc, so a chord of the clipped edge stays within
    // `EDGE_SAG_M` of the true curve however tightly the road turns.
    return rampOutline(ramp, rampStepForSag(ramp, EDGE_SAG_M))
  } catch (error) {
    if (isAgentRefusal(error)) return null
    throw error
  }
}

/** The top of the deck, Site-local, at the station a place in the corridor lies beside. */
export function rampDeckAt(ramp: RampNode, x: number, z: number): number {
  return rampHeightAt(ramp, rampProjectPoint(ramp, [x, z]).distance)
}

/**
 * Graded ground reaches over the edges of the roadway: its samples lie up to a cell apart, and the
 * ones past the corridor are not lowered with it. A walker stands on the deck instead.
 */
export function rampGroundOpenings(
  node: AnyNode,
  { bottomOf }: GroundOpeningContext,
): GroundOpening[] {
  const ramp = node as RampNode
  const ring = rampGroundRing(ramp)
  // Without its deck there is nothing in the opening to land on.
  if (!ring || bottomOf(ramp.id) === null) return []
  return [{ outline: ring, floor: (x, z) => rampDeckAt(ramp, x, z) }]
}
