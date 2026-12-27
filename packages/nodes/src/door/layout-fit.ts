import {
  type AnyNode,
  type AnyNodeId,
  type DoorNode,
  getDoorOpeningSize,
  getWallCurveLength,
  isNativeWall,
  openingFitsWall,
  openingHostFacing,
} from '@pascal-app/core'
import {
  clampDoorToWall,
  doorStandsUnderWallTop,
  doorWallEnvelope,
  findWallChildOverlap,
  wallChildSpace,
} from '@pascal-app/core/building'

type Nodes = Readonly<Record<AnyNodeId, AnyNode>>

/** The station of a door's cutout centre along its wall. */
const cutoutCentre = (door: DoorNode) =>
  door.position[0] - getDoorOpeningSize(door).leafOffsetX * openingHostFacing(door)

/** What the door would newly run into on its wall; what it already overlapped does not count. */
function runsInto(door: DoorNode, wallId: string, nodes: Nodes, ignored: readonly string[]) {
  const size = getDoorOpeningSize(door)
  return findWallChildOverlap(
    wallId,
    nodes,
    cutoutCentre(door),
    door.position[1] - door.height / 2 + size.height / 2,
    size.width,
    size.height,
    ignored,
    door,
  )
}

/**
 * A change of what a door is, with the door slid along its wall the least that gives it room, clear
 * of what else is on the wall. Null when the wall has none.
 */
export function withRoomOnWall(
  door: DoorNode,
  change: Partial<DoorNode>,
  nodes: Nodes,
): Partial<DoorNode> | null {
  const wall = nodes[(door.parentId ?? '') as AnyNodeId]
  if (!isNativeWall(wall) || !('width' in change)) return change
  const next = { ...door, ...change } as DoorNode
  const at = (x: number): DoorNode => {
    const placed = { ...next, position: [x, next.position[1], next.position[2]] } as DoorNode
    const { transomHeight } = clampDoorToWall(wall, x, next.width, next.height, placed, nodes)
    return transomHeight === undefined ? placed : { ...placed, transomHeight }
  }
  const ignored: string[] = [door.id]
  for (let hit = runsInto(door, wall.id, nodes, ignored); hit; ) {
    ignored.push(hit.id)
    hit = runsInto(door, wall.id, nodes, ignored)
  }
  // One already too tall for its wall is let be, as its other rows let it.
  const under = doorStandsUnderWallTop(wall, door, nodes)
  const fits = (placed: DoorNode) =>
    openingFitsWall(placed, nodes) &&
    (!under || doorStandsUnderWallTop(wall, placed, nodes)) &&
    !runsInto(placed, wall.id, nodes, ignored)
  const here = next.position[0]
  if (fits(at(here))) return change

  // The nearest room is where the door is, or where one of its edges meets an end of the wall or
  // the edge of something on it.
  const edges = [0, getWallCurveLength(wall)]
  for (const id of wall.children) {
    const child = nodes[id as AnyNodeId]
    if (!child || ignored.includes(id)) continue
    for (const rect of wallChildSpace(child) ?? []) if (rect) edges.push(rect.left, rect.right)
  }
  const offset = here - cutoutCentre(next)
  const stations = edges.flatMap((edge) =>
    doorWallEnvelope(next).flatMap((part) => [
      edge - part.left + offset,
      edge - part.right + offset,
    ]),
  )
  const found = [here, ...stations]
    .map((x) => at(clampDoorToWall(wall, x, next.width, next.height, next, nodes).clampedX))
    .sort((a, b) => Math.abs(a.position[0] - here) - Math.abs(b.position[0] - here))
    .find(fits)
  return found ? { ...change, position: found.position } : null
}
