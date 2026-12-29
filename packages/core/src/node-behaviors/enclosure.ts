import { isDeckSlab } from '../lib/deck-framing'
import { isOperationDoorType } from '../lib/door-operation'
import { isOutdoorRoom } from '../lib/outdoor-room-types'
import type { EnclosesCapability } from '../registry/enclosure'
import type { CeilingNode, DoorNode, SlabNode, WallNode, ZoneNode } from '../schema'

export const OUTDOOR_ZONE_RE =
  /terrace|terrasse|balcony|balcon|patio|porch|porche|deck|courtyard|(?<![\p{L}])cour(?![\p{L}])|garden|jardin|carport|auvent|pergola|loggia|veranda|véranda|exterior|exterieur|extérieur|outdoor/iu

/** Whether a room is outdoors or open to it: said by its fields, or by what it is called. */
export function isOpenOrOutdoorZone(zone: ZoneNode): boolean {
  if (zone.enclosureStatus === 'open') return true
  if ((zone as { open?: unknown }).open === true) return true
  if ((zone as { outdoor?: unknown }).outdoor === true) return true
  if (isOutdoorRoom(zone)) return true
  const record = zone as ZoneNode & { role?: unknown; category?: unknown; occupancy?: unknown }
  const meta = zone.metadata as { role?: unknown; category?: unknown } | undefined
  for (const candidate of [
    zone.name,
    record.role,
    record.category,
    record.occupancy,
    meta?.role,
    meta?.category,
  ]) {
    if (typeof candidate === 'string' && OUTDOOR_ZONE_RE.test(candidate)) return true
  }
  return false
}

/** An outline read from a document, or null when it bounds nothing. */
function ring(value: unknown): [number, number][] | null {
  return Array.isArray(value) && value.length >= 3 ? value : null
}

export const ceilingEncloses: EnclosesCapability = (node) => {
  const ceiling = node as CeilingNode
  const polygon = ring(ceiling.polygon)
  if (!polygon) return null
  const plain = !ceiling.children?.length && !ceiling.surfaceScript && !ceiling.openingIds?.length
  return {
    part: 'ceiling',
    polygon,
    holes: ceiling.holes ?? [],
    plate: plain ? ceiling : null,
  }
}

export const slabEncloses: EnclosesCapability = (node, nodes) => {
  const slab = node as SlabNode
  const polygon = ring(slab.polygon)
  if (!polygon) return null
  const clear =
    slab.materialPreset === 'glass' ||
    slab.material?.preset === 'glass' ||
    !!slab.material?.properties?.transparent ||
    !!slab.material?.properties?.transmission
  const opacity = (slab.material?.properties as { opacity?: unknown } | undefined)?.opacity
  const plain =
    !clear &&
    slab.thickness > 0 &&
    !slab.recessed &&
    slab.support !== 'open' &&
    slab.floorHeight === undefined &&
    !slab.surfaceScript &&
    // Light passes between the boards of a deck.
    !isDeckSlab(slab, (id) => nodes[id])
  return {
    part: 'floor',
    polygon,
    holes: slab.holes ?? [],
    opaque: !clear && (typeof opacity !== 'number' || opacity >= 0.99),
    plate: plain ? slab : null,
  }
}

export const zoneEncloses: EnclosesCapability = (node) => {
  const zone = node as ZoneNode
  const polygon = ring(zone.polygon)
  if (!polygon) return null
  const open = isOpenOrOutdoorZone(zone)
  const overVoid = zone.floor?.support === 'open'
  return {
    part: 'room',
    polygon,
    holes: zone.holes ?? [],
    open,
    floored: zone.hasFloor !== false && !overVoid,
    enclosed: !open && zone.enclosureStatus === 'enclosed',
    outdoors: isOutdoorRoom(zone) || zone.metadata?.role === 'outdoor',
    openPlan: zone.enclosureStatus === 'open',
    overVoid,
    ceiled: zone.hasCeiling !== false,
    walls: zone.boundaryWallIds ?? [],
    fromWalls: !!zone.autoFromWalls,
    parted: !!zone.boundarySeparatorIds?.length,
  }
}

export const wallEncloses: EnclosesCapability = (node) => {
  const wall = node as WallNode
  return {
    part: 'boundary',
    exterior: wall.frontSide !== 'interior' || wall.backSide !== 'interior',
    open: wall.wallType === 'curtain' || wall.wallType === 'railing',
    height: wall.height,
  }
}

export const doorEncloses: EnclosesCapability = (node) => {
  const door = node as DoorNode
  const amount = isOperationDoorType(door.doorType)
    ? (door.operationState ?? 0)
    : (door.swingAngle ?? 0)
  const glazed =
    Array.isArray(door.segments) &&
    door.segments.some((segment) => segment?.type === 'empty' || segment?.type === 'glass')
  return {
    part: 'opening',
    open: door.openingKind === 'opening' || Math.abs(amount) > 0 || glazed,
    portal: 'door',
  }
}

/** Even a closed pane transmits 3–5% at the distant daylight target. */
export const windowEncloses: EnclosesCapability = () => ({
  part: 'opening',
  open: true,
  portal: 'glass',
})

export const roofEncloses: EnclosesCapability = (node) => {
  const { polygon, holes } = node as { polygon?: unknown; holes?: unknown }
  return {
    part: 'roof',
    polygon: ring(polygon),
    holes: Array.isArray(holes) ? holes : [],
  }
}
