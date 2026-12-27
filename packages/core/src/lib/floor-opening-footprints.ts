import type { AnyNode, DoorNode, WallNode, WindowNode } from '../schema'
import { isNativeDoor, isNativeWindow } from '../schema/element-base-kinds'
import { getWallCurveFrameAt, getWallCurveLength, isCurvedWall } from '../systems/wall/wall-curve'
import { getDoorOpeningSize } from './door-opening'
import type { PlateRoom } from './floor-plates'
import { openingHostFacing } from './opening-casing'
import { openingFitsAtDatum } from './opening-floor-datum'
import { difference, intersection, type MultiPolygon, type Ring, union } from './polygon-boolean'

export function isFloorAnchoredOpening(
  opening: Pick<DoorNode | WindowNode, 'position' | 'height'> &
    Partial<Pick<DoorNode | WindowNode, 'verticalAnchor'>>,
) {
  if (opening.verticalAnchor) return opening.verticalAnchor === 'floor'
  return opening.position[1] - opening.height / 2 <= 0.01
}

/**
 * The wall's `from`–`to` span as a plan band reaching well past both faces
 * (and any justification offset). A wall cutter must overshoot the body it
 * removes: a cutter whose sides coincide with the wall faces leaves the CSG
 * subtraction coplanar, which silently drops the cut.
 */
export function wallOpeningBand(wall: WallNode, from: number, to: number): Ring {
  if (to <= from) return []
  const count = isCurvedWall(wall) ? Math.max(2, Math.ceil((to - from) * 96)) : 1
  const width = Math.max(wall.thickness ?? 0.15, 0.15) * 2
  const sides = [1, -1].map((sign) =>
    Array.from({ length: count + 1 }, (_, i): [number, number] => {
      const frame = getWallCurveFrameAt(wall, from + ((to - from) * i) / count)
      return [
        frame.point.x + frame.normal.x * width * sign,
        frame.point.y + frame.normal.y * width * sign,
      ]
    }),
  )
  return [...sides[0]!, ...sides[1]!.reverse()]
}

export function wallOpeningFootprint(
  wall: WallNode,
  footprint: Ring,
  from: number,
  to: number,
): MultiPolygon {
  if (to <= from || !footprint.length) return []
  return intersection(footprint, wallOpeningBand(wall, from, to))
}

function ringBoundsOverlap(
  ring: Ring,
  minX: number,
  maxX: number,
  minZ: number,
  maxZ: number,
): boolean {
  let rMinX = Number.POSITIVE_INFINITY
  let rMaxX = Number.NEGATIVE_INFINITY
  let rMinZ = Number.POSITIVE_INFINITY
  let rMaxZ = Number.NEGATIVE_INFINITY
  for (let i = 0; i < ring.length; i++) {
    const p = ring[i]!
    if (p[0] < rMinX) rMinX = p[0]
    if (p[0] > rMaxX) rMaxX = p[0]
    if (p[1] < rMinZ) rMinZ = p[1]
    if (p[1] > rMaxZ) rMaxZ = p[1]
  }
  return rMaxX >= minX && rMinX <= maxX && rMaxZ >= minZ && rMinZ <= maxZ
}

export function openingApertureForBounds(
  wall: WallNode,
  opening: Pick<DoorNode | WindowNode, 'position' | 'width'> &
    Partial<
      Pick<
        DoorNode,
        'height' | 'rotation' | 'sidelightLeft' | 'sidelightRight' | 'transomHeight' | 'doorType'
      >
    >,
  hostFootprint: Ring,
  nearbyFootprints: (minX: number, maxX: number, minZ: number, maxZ: number) => Ring[],
): MultiPolygon {
  const length = getWallCurveLength(wall)
  if (length < 1e-9) return []
  const size = getDoorOpeningSize({ ...opening, height: opening.height ?? 0 })
  const centerX = opening.position[0] - size.leafOffsetX * openingHostFacing(opening)
  const from = Math.max(0, (centerX - size.width / 2) / length)
  const to = Math.min(1, (centerX + size.width / 2) / length)
  const aperture = wallOpeningFootprint(wall, hostFootprint, from, to)
  if (aperture.length === 0) return []
  let minX = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let minZ = Number.POSITIVE_INFINITY
  let maxZ = Number.NEGATIVE_INFINITY
  for (let i = 0; i < aperture.length; i++) {
    const outer = aperture[i]!.outer
    for (let j = 0; j < outer.length; j++) {
      const p = outer[j]!
      if (p[0] < minX) minX = p[0]
      if (p[0] > maxX) maxX = p[0]
      if (p[1] < minZ) minZ = p[1]
      if (p[1] > maxZ) maxZ = p[1]
    }
  }
  if (!Number.isFinite(minX)) return aperture
  minX -= 0.0001
  maxX += 0.0001
  minZ -= 0.0001
  maxZ += 0.0001
  const candidates = nearbyFootprints(minX, maxX, minZ, maxZ)
  const neighbours: Ring[] = []
  for (let i = 0; i < candidates.length; i++) {
    const ring = candidates[i]!
    if (ring.length > 0 && ringBoundsOverlap(ring, minX, maxX, minZ, maxZ)) {
      neighbours.push(ring)
    }
  }
  return difference(aperture, neighbours.length ? union(neighbours) : [])
}

export function openingAperture(
  wall: WallNode,
  opening: Pick<DoorNode | WindowNode, 'position' | 'width'> &
    Partial<
      Pick<
        DoorNode,
        'height' | 'rotation' | 'sidelightLeft' | 'sidelightRight' | 'transomHeight' | 'doorType'
      >
    >,
  footprints: ReadonlyMap<string, Ring>,
): MultiPolygon {
  return openingApertureForBounds(
    wall,
    opening,
    footprints.get(wall.id) ?? [],
    (minX, maxX, minZ, maxZ) => {
      const rings: Ring[] = []
      for (const [id, ring] of footprints) {
        if (id !== wall.id && ringBoundsOverlap(ring, minX, maxX, minZ, maxZ)) {
          rings.push(ring)
        }
      }
      return rings
    },
  )
}

export type OpeningLanding = {
  openingId: string
  wallId: string
  zoneId: string
  elevation: number
  polygons: MultiPolygon
  exterior: boolean
}

export function openingLandings(
  rooms: PlateRoom[],
  elevationOf: (room: PlateRoom) => number,
  nodes: Readonly<Record<string, AnyNode>>,
  apertures?: ReadonlyMap<string, MultiPolygon>,
  ownerZoneIds?: ReadonlySet<string>,
): OpeningLanding[] {
  const result: OpeningLanding[] = []
  if (ownerZoneIds && ownerZoneIds.size === 0) return result
  const context = rooms[0]?.context
  if (!context) return result
  const spansByWallId = new Map<
    string,
    Array<{ room: PlateRoom; span: PlateRoom['spans'][number] }>
  >()
  for (let r = 0; r < rooms.length; r += 1) {
    const room = rooms[r]!
    for (let s = 0; s < room.spans.length; s += 1) {
      const span = room.spans[s]!
      let list = spansByWallId.get(span.boundaryId)
      if (!list) {
        list = []
        spansByWallId.set(span.boundaryId, list)
      }
      list.push({ room, span })
    }
  }
  for (const wall of context.walls.values()) {
    if (!wall.children?.length) continue
    const length = getWallCurveLength(wall)
    if (length < 1e-9) continue
    const spans = spansByWallId.get(wall.id)
    if (!spans || spans.length === 0) continue
    for (const id of wall.children) {
      const opening = nodes[id]
      if ((!isNativeDoor(opening) && !isNativeWindow(opening)) || !isFloorAnchoredOpening(opening))
        continue
      const chord = (station: number) => {
        const { point } = getWallCurveFrameAt(wall, station / length)
        const dx = wall.end[0] - wall.start[0],
          dz = wall.end[1] - wall.start[1]
        return (
          ((point.x - wall.start[0]) * dx + (point.y - wall.start[1]) * dz) / (dx * dx + dz * dz)
        )
      }
      const size = getDoorOpeningSize({ ...opening, height: opening.height ?? 0 })
      const centerX = opening.position[0] - size.leafOffsetX * openingHostFacing(opening)
      const from = Math.max(0, chord(centerX - size.width / 2))
      const to = Math.min(1, chord(centerX + size.width / 2))
      const cuts = [
        ...new Set([
          from,
          to,
          ...spans.flatMap(({ span }) => [span.t0, span.t1]).filter((t) => t > from && t < to),
        ]),
      ].sort((a, b) => a - b)
      const facing = spans.filter(
        ({ span }) => Math.min(to, span.t1) - Math.max(from, span.t0) > 1e-7,
      )
      const carried = cuts
        .slice(1)
        .every((end, i) =>
          ['a', 'b'].every((face) =>
            facing.some(
              ({ span }) =>
                span.face === face &&
                span.t0 <= (end + cuts[i]!) / 2 &&
                span.t1 >= (end + cuts[i]!) / 2,
            ),
          ),
        )
      const exterior =
        facing.length > 0 &&
        facing.every(
          ({ room, span }) =>
            room.zone.id === facing[0]!.room.zone.id && span.face === facing[0]!.span.face,
        ) &&
        cuts
          .slice(1)
          .every((end, i) =>
            facing.some(
              ({ span }) => span.t0 <= (end + cuts[i]!) / 2 && span.t1 >= (end + cuts[i]!) / 2,
            ),
          )
      if (!carried && !exterior) continue
      const owner = facing
        .map(({ room }) => room)
        .sort((a, b) => {
          const delta = elevationOf(b) - elevationOf(a)
          return Math.abs(delta) > 0.001 ? delta : a.zone.id.localeCompare(b.zone.id)
        })[0]
      if (!owner) continue
      if (ownerZoneIds && !ownerZoneIds.has(owner.zone.id)) continue
      if (!openingFitsAtDatum(wall, opening, elevationOf(owner), nodes)) continue
      result.push({
        openingId: id,
        wallId: wall.id,
        zoneId: owner.zone.id,
        elevation: elevationOf(owner),
        exterior,
        polygons: apertures?.get(id) ?? openingAperture(wall, opening, context.wallFootprints),
      })
    }
  }
  return result
}

export function floorOpeningFootprints(
  rooms: PlateRoom[],
  elevationOf: (room: PlateRoom) => number,
  nodes: Readonly<Record<string, AnyNode>>,
  ownerZoneIds?: ReadonlySet<string>,
): Map<string, MultiPolygon> {
  const result = new Map<string, MultiPolygon>()
  if (ownerZoneIds && ownerZoneIds.size === 0) return result
  for (const landing of openingLandings(rooms, elevationOf, nodes, undefined, ownerZoneIds)) {
    // Exterior ownership changes paint, not the existing step footprint.
    if (landing.exterior) continue
    result.set(landing.zoneId, union([result.get(landing.zoneId) ?? [], landing.polygons]))
  }
  return result
}
