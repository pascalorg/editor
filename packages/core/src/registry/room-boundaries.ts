import type { AnyNode } from '../schema/types'
import { coreDefinitions } from './core-definitions'
import { capabilityOf, nodeRegistry } from './registry'

export function roomBoundaryMode(node: AnyNode | null | undefined) {
  return node && capabilityOf(node, 'boundsRooms')
}

export function roomBoundaryKinds(mode?: 'body' | 'line') {
  const kinds = new Set<string>()
  for (const [kind, host] of Object.entries(coreDefinitions))
    if (host.boundsRooms && (!mode || host.boundsRooms === mode)) kinds.add(kind)
  for (const [kind, def] of nodeRegistry.entries())
    if (def.capabilities?.boundsRooms && (!mode || def.capabilities.boundsRooms === mode))
      kinds.add(kind)
  return [...kinds]
}
