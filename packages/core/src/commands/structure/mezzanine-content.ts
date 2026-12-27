import { resolvedFootprintPlane } from '../../lib/floor-foundation-datum'
import { area, difference } from '../../lib/polygon-boolean'
import { mezzanineCeiling } from '../../lib/room-volume'
import type { ZoneNode } from '../../schema'
import { getStoredLevelHeight } from '../../services/storey'
import { roomFace, type StructureNodes } from './shared'

export function containedMezzanines(nodes: StructureNodes, host: ZoneNode): ZoneNode[] {
  if (host.floor?.support === 'open') return []
  const face = roomFace(nodes, host)
  const footprint = {
    outer: face?.referencePolygon ?? host.polygon,
    holes: face?.holes ?? host.holes,
  }
  return Object.values(nodes).filter(
    (node): node is ZoneNode =>
      node.type === 'zone' &&
      node.floor?.support === 'open' &&
      node.parentId === host.parentId &&
      area(difference({ outer: node.polygon, holes: node.holes }, footprint)) <= 1e-6,
  )
}

/** How high a mezzanine may be: at least 0.3 m under what is over the room it is in. */
export function mezzanineMaxElevation(nodes: StructureNodes, zone: ZoneNode): number {
  const level = zone.parentId ? nodes[zone.parentId] : undefined
  if (level?.type !== 'level') return 0
  const plane = resolvedFootprintPlane(nodes, zone, getStoredLevelHeight(level))
  return Math.round((mezzanineCeiling(nodes, zone, plane) - 0.3) * 1e6) / 1e6
}

export function mezzanineElevationConflict(nodes: StructureNodes, zone: ZoneNode) {
  const thickness = zone.floor?.thickness ?? 0.2
  const elevation = zone.floor?.elevation
  const maximum = mezzanineMaxElevation(nodes, zone)
  return elevation === undefined ||
    !Number.isFinite(elevation) ||
    elevation <= thickness ||
    elevation > maximum
    ? {
        code: 'mezzanine-elevation',
        nodeIds: [zone.id],
        message: `Mezzanine elevation must be greater than thickness (${thickness} m) and at most ${maximum} m.`,
      }
    : undefined
}
