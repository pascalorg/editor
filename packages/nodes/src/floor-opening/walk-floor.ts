import type { AnyNode, FloorOpeningNode } from '@pascal-app/core'
import type { WalkFloor } from '@pascal-app/viewer'

/** A void that an author cut, and not the shaft of a lift or a stair, opens the storey. */
export function floorOpeningWalkFloor(node: AnyNode): WalkFloor | null {
  const { source, cutsPrimary } = node as FloorOpeningNode
  return source !== 'elevator' && source !== 'stair' && cutsPrimary ? { open: true } : null
}
