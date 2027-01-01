import type { AnyNode, RampNode, Ring } from '@pascal-app/core'
import { isAgentRefusal } from '@pascal-app/core/agent-tools'
import { rampDeckAt, rampGroundRing } from '../ramp/ground-opening'

/** The roadway's structure where it meets the ground along a cut's rim, at one rim point. */
export type RampRimStructure = {
  /** The highest the roadway's own side stands: the wall's top, or the deck without a wall. */
  top: number
  /** The underside of the deck. */
  bottom: number
}

/**
 * A graded ramp's footprint on the ground: the ring its roadway replaces, and what stands at
 * that ring, so the ground's cut edge can be closed against the roadway.
 */
export type RampGroundCut = {
  ramp: RampNode
  ring: Ring
  structureAt: (x: number, z: number) => RampRimStructure | null
}

function structureOf(ramp: RampNode) {
  return (x: number, z: number): RampRimStructure | null => {
    try {
      const deck = rampDeckAt(ramp, x, z)
      return {
        top: deck + (ramp.retainingHeight > 0 ? ramp.retainingHeight : 0),
        bottom: deck - ramp.thickness,
      }
    } catch (error) {
      if (isAgentRefusal(error)) return null
      throw error
    }
  }
}

export function getRampGroundCuts(nodes: Record<string, AnyNode>, siteId: string): RampGroundCut[] {
  return Object.values(nodes).flatMap((node) => {
    if (node.type !== 'ramp' || node.parentId !== siteId) return []
    const ring = rampGroundRing(node)
    return ring ? [{ ramp: node, ring, structureAt: structureOf(node) }] : []
  })
}

export function getRampGroundHoles(nodes: Record<string, AnyNode>, siteId: string): Ring[] {
  return getRampGroundCuts(nodes, siteId).map((cut) => cut.ring)
}
