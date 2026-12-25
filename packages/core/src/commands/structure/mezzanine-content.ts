import { resolvedFootprintPlane } from '../../lib/floor-foundation-datum'
import { area, difference } from '../../lib/polygon-boolean'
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

export function mezzanineElevationConflict(nodes: StructureNodes, zone: ZoneNode) {
  const level = zone.parentId ? nodes[zone.parentId] : undefined
  const thickness = zone.floor?.thickness ?? 0.2
  const elevation = zone.floor?.elevation
  const maximum =
    level?.type === 'level'
      ? resolvedFootprintPlane(nodes, zone, getStoredLevelHeight(level)) - 0.3
      : 0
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
