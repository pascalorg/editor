import { queryNodes } from '../runtime/node-queries'
import type { AnyNode, SlabNode, ZoneNode } from '../schema'
import { isNativeSlab } from '../schema/element-base-kinds'
import { area, difference, intersection, type MultiPolygon, union } from './polygon-boolean'
import { type RoomVolumeResult, roomVolumes } from './room-volume'

type Nodes = Readonly<Record<string, AnyNode>>
type Ring = [number, number][]
export type OpenedFloor = { levelId: string; elevation: number; cut: MultiPolygon }

/** Less than this is the edge of an opening that was there already, m². */
const SLIVER = 0.01

const overlaps = (cut: MultiPolygon, { polygon, holes }: ZoneNode | SlabNode) =>
  area(intersection(cut, { outer: polygon, holes })) > SLIVER

/** The floor there is in `nodes` that `sections` take away and no room does yet. */
function newlyOpened(nodes: Nodes, sections: Iterable<readonly [string, Ring[]]>): OpenedFloor[] {
  const was = roomVolumes(nodes).sections()
  return [...sections].flatMap(([levelId, rings]) => {
    const old = was.get(levelId)
    const cut = old ? difference(union(rings), union(old)) : union(rings)
    if (area(cut) < SLIVER) return []
    const floors = queryNodes(nodes, { parentId: levelId }).filter(
      (node): node is SlabNode => isNativeSlab(node) && overlaps(cut, node),
    )
    if (!floors.length) return []
    return { levelId, elevation: Math.max(...floors.map((floor) => floor.elevation)), cut }
  })
}

/** The floor a room of this shape, not yet written, would open. */
export const floorToOpen = (nodes: Nodes, shape: RoomVolumeResult): OpenedFloor[] =>
  newlyOpened(
    nodes,
    shape.crossedLevelIds.map((id) => [id, shape.section(id)] as const),
  )

/**
 * The rooms with floor in `before` that a room below them reaches through in `after`, and did not
 * yet. None of them, but floor that is no room's, is an empty list; no floor opened is null.
 */
export function openedFloor(before: Nodes, after: Nodes): ZoneNode[] | null {
  const opened = newlyOpened(before, roomVolumes(after).sections())
  if (!opened.length) return null
  return opened.flatMap(({ levelId, cut }) =>
    queryNodes<ZoneNode>(before, { type: 'zone', parentId: levelId }).filter(
      (room) => room.spaceRole === 'room' && room.hasFloor !== false && overlaps(cut, room),
    ),
  )
}

/** What of a storey is open to the rooms below, where it has rooms or floor of its own. */
export function openToRoomsBelow(nodes: Nodes, levelId: string): MultiPolygon {
  const rings = roomVolumes(nodes).sections().get(levelId)
  if (!rings) return []
  const storey = queryNodes(nodes, { parentId: levelId }).flatMap((node) =>
    isNativeSlab(node) || (node.type === 'zone' && node.spaceRole === 'room') ? [node.polygon] : [],
  )
  return intersection(union(rings), union(storey))
}
