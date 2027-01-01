import type { AnyNode, ZoneNode } from '@pascal-app/core'
import type { WalkFloor } from '@pascal-app/viewer'

/** A zone names the place that a walker is in. */
export function zoneWalkFloor(node: AnyNode): WalkFloor | null {
  const { polygon: outline, name } = node as ZoneNode
  return outline.length < 3 ? null : { room: { outline, name } }
}
