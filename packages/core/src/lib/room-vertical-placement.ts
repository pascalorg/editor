import { queryNodes } from '../runtime/node-queries'
import type { AnyNode, ZoneNode } from '../schema'
import { isNativeWall } from '../schema/element-base-kinds'
import { DEFAULT_SLAB_ELEVATION } from '../schema/nodes/slab'
import type { PlateRoom } from './floor-plates'
import { connectedHouseFootprint } from './house-footprint'
import { isLevelAtSiteDatum, levelBaseElevationAt } from './terrain-support-query'
import { resolveSiteTerrainVersion } from './terrain-version'

/** The floorless wings that stand with a house: they stand on ground Terrain v2 can grade. */
function floorlessWings(nodes: Readonly<Record<string, AnyNode>>, levelId?: string | null) {
  if (!levelId) return []
  const floorless = queryNodes<ZoneNode>(nodes, { type: 'zone', parentId: levelId }).filter(
    (zone) =>
      zone.spaceRole === 'room' && zone.hasFloor === false && zone.floor?.support !== 'open',
  )
  return floorless.length &&
    isLevelAtSiteDatum(nodes, levelId) &&
    resolveSiteTerrainVersion(nodes) === 2
    ? floorless
    : []
}

/**
 * Automatic floor datum per room: 0.05 m above the highest ground (terrain +
 * `supportOffset`) under its boundary walls.
 *
 * Manual slabs are deliberately not supports here. Load migration explicitly
 * associates a retained authored floor with its room. Other manual slabs are
 * separate terraces, pads or platforms and must not elect the house datum.
 */
export function autoRoomVerticalPlacements(
  rooms: Pick<PlateRoom, 'zone' | 'spans'>[],
  nodes: Readonly<Record<string, AnyNode>>,
) {
  const floorless = floorlessWings(nodes, rooms[0]?.zone.parentId)
  const boundaryIds = new Set(rooms.flatMap((room) => room.spans.map((span) => span.boundaryId)))
  for (const room of floorless) for (const id of room.boundaryWallIds) boundaryIds.add(id)
  const bases = new Map<string, number>()
  for (const id of boundaryIds) {
    const wall = nodes[id]
    if (!isNativeWall(wall) || wall.parentId !== rooms[0]?.zone.parentId) continue
    bases.set(
      wall.id,
      levelBaseElevationAt(nodes, wall.parentId!, wall.start[0], wall.start[1]) +
        (wall.supportOffset ?? 0),
    )
  }
  const topOf = (ids: readonly string[]) => {
    const heights = ids.flatMap((id) => bases.get(id) ?? [])
    return (heights.length ? Math.max(...heights) : 0) + DEFAULT_SLAB_ELEVATION
  }
  const placements = new Map(
    rooms.map((room) => [room.zone.id, topOf(room.spans.map((span) => span.boundaryId))]),
  )
  if (!floorless.length) return placements
  const shared = rooms.filter(
    (room) => !room.zone.floor?.footprint && room.zone.floor?.support !== 'open',
  )
  const own = new Map(placements)
  const footprints = shared.map(({ zone }) => ({ outer: zone.polygon, holes: zone.holes }))
  for (const [index, { zone }] of shared.entries()) {
    const house = connectedHouseFootprint(footprints[index]!, floorless, footprints)
    placements.set(
      zone.id,
      Math.max(
        own.get(zone.id)!,
        ...house.connectedFootprintIndices.map((each) => own.get(shared[each]!.zone.id)!),
        ...house.floorlessRooms.flatMap((wing) =>
          wing.boundaryWallIds.some((id) => bases.has(id)) ? [topOf(wing.boundaryWallIds)] : [],
        ),
      ),
    )
  }
  return placements
}
