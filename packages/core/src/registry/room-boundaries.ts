import type { BoundaryNode } from '../lib/room-topology-index'
import type { AnyNode } from '../schema/types'
import { capabilityOf, kindsWith, perRegistry } from './registry'

export function roomBoundaryMode(node: AnyNode | null | undefined) {
  return node && capabilityOf(node, 'boundsRooms')
}

export const isRoomBoundary = (node: AnyNode | null | undefined): node is BoundaryNode =>
  !!roomBoundaryMode(node)

const boundaryKinds = perRegistry(() => ({
  all: kindsWith('boundsRooms', () => true),
  body: kindsWith('boundsRooms', (bounds) => bounds === 'body'),
  line: kindsWith('boundsRooms', (bounds) => bounds === 'line'),
}))
/** Asked for every storey that is read. */
export const roomBoundaryKinds = (mode: 'all' | 'body' | 'line' = 'all') => boundaryKinds()[mode]
