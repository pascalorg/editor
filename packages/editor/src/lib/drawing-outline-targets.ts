import {
  type AlignmentAnchor,
  type AnyNode,
  getLevelBelow,
  isCurvedWall,
  isOutdoorRoomType,
  type LevelNode,
  nodeAlignmentAnchors,
  outdoorRoomRoofOutline,
  polygonAnchors,
  queryNodes,
  queryWalls,
  type SeparatorNode,
  useScene,
  type WallNode,
  wallDraftFields,
  wallSegmentAnchors,
  type ZoneNode,
} from '@pascal-app/core'
import type { drawingSnapTargets } from './drawing-snap'

const AXIS_ALIGNMENT_EPSILON = 1e-4

/** Whether a wall runs along a side of a rectangle drawn square to the level. */
export function isAxisAlignedWall(wall: Pick<WallNode, 'start' | 'end' | 'curveOffset'>): boolean {
  if (isCurvedWall(wall)) return false
  const deltaX = Math.abs(wall.end[0] - wall.start[0])
  const deltaZ = Math.abs(wall.end[1] - wall.start[1])
  return deltaX <= AXIS_ALIGNMENT_EPSILON || deltaZ <= AXIS_ALIGNMENT_EPSILON
}

/** A room's edge as the wall snap reads a wall: its ends, its middle and its run catch a point. */
function edgeReference(
  id: string,
  parentId: string | null,
  start: [number, number],
  end: [number, number],
): WallNode {
  return {
    object: 'node',
    id: id as WallNode['id'],
    ...wallDraftFields(),
    type: 'wall',
    parentId,
    visible: true,
    metadata: {},
    children: [],
    start,
    end,
    frontSide: 'unknown',
    backSide: 'unknown',
  }
}

/** The levels' invisible walls, and their porches', decks' and patios' outside edges. */
function levelEdges(nodes: Readonly<Record<string, AnyNode>>, levelIds: readonly string[]) {
  return levelIds.map((parentId) => {
    const walls = queryWalls(nodes, parentId)
    const separators = queryNodes<SeparatorNode>(nodes, { type: 'separator', parentId })
    const rooms = queryNodes<ZoneNode>(nodes, { type: 'zone', parentId })
      .filter((zone) => isOutdoorRoomType(zone.roomType) && zone.polygon.length >= 3)
      .map((zone) => ({ zone, ...outdoorRoomRoofOutline(zone, walls, separators) }))
    return { levelId: parentId, separators, rooms }
  })
}

/**
 * The rooms' edges on `levelIds` an outline drawn over them snaps to, as it snaps to walls (their corners,
 * middles, crossings and runs): each invisible wall's line, and each railing round a porch, deck
 * or patio at its outside face, from post corner to post corner (`outdoorRoomRoofOutline`), so one
 * drawn over the room reaches its outside edge as one drawn over the house reaches its walls'.
 * `faced` holds those railings: their faces stand in for their centre lines.
 */
export function outlineSnapEdges(
  nodes: Readonly<Record<string, AnyNode>>,
  levelIds: readonly string[],
): { references: WallNode[]; faced: Set<string> } {
  const references: WallNode[] = []
  const faced = new Set<string>()
  for (const { levelId, separators, rooms } of levelEdges(nodes, levelIds)) {
    for (const separator of separators)
      references.push(edgeReference(separator.id, levelId, separator.start, separator.end))
    for (const { polygon, edges } of rooms)
      edges.forEach((edge, index) => {
        if (edge?.kind !== 'railing') return
        faced.add(edge.id)
        const next = polygon[(index + 1) % polygon.length]!
        references.push(edgeReference(edge.id, levelId, polygon[index]!, next))
      })
  }
  return { references, faced }
}

/**
 * The rooms' edges on `levelIds` as alignment anchors for an outline drawn over them: each straight
 * invisible wall's ends and middle (as a wall's), and each porch's, deck's or patio's outside
 * corners, railings' post corners included.
 */
export function outlineEdgeAnchors(
  nodes: Readonly<Record<string, AnyNode>>,
  levelIds: readonly string[],
): AlignmentAnchor[] {
  return levelEdges(nodes, levelIds).flatMap(({ separators, rooms }) => [
    ...separators
      .filter((separator) => isAxisAlignedWall(separator))
      .flatMap((separator) => wallSegmentAnchors(separator.id, separator.start, separator.end)),
    ...rooms.flatMap(({ zone, polygon }) => polygonAnchors(zone.id, polygon)),
  ])
}

/**
 * What an outline standing on walls snaps to, captured once per scene: the walls, invisible walls
 * and porch, deck and patio edges of its level and of the level below, which share one plan. A
 * rectangle is square to the level, so only the walls along its sides hold it.
 */
export function outlineSnapTargets(levelId: string): ReturnType<typeof drawingSnapTargets> {
  const nodes = useScene.getState().nodes
  const below = getLevelBelow(levelId as LevelNode['id'], nodes)
  const levelIds = below ? [levelId, below.id] : [levelId]
  const wallsOf = (parentId: string) =>
    queryWalls(nodes, parentId).filter((wall) => wall.visible !== false)
  const walls = levelIds.flatMap(wallsOf)
  const edges = outlineSnapEdges(nodes, levelIds)
  const askew = new Set<string>(
    walls.filter((wall) => !isAxisAlignedWall(wall)).map(({ id }) => id),
  )
  const siblings = useScene.document
    .byParent(levelId)
    .filter((node) => node.visible !== false && !askew.has(node.id))
  return {
    lines: [],
    walls: [
      ...walls.filter((wall) => !askew.has(wall.id) && !edges.faced.has(wall.id)),
      ...edges.references.filter(isAxisAlignedWall),
    ],
    bands: [],
    candidates: [
      ...siblings.flatMap((node) => nodeAlignmentAnchors(node, nodes)),
      ...(below ? wallsOf(below.id) : [])
        .filter((wall) => !askew.has(wall.id))
        .flatMap((wall) =>
          wallSegmentAnchors(wall.id, wall.start, wall.end, wall.thickness, wall.justification),
        ),
      ...outlineEdgeAnchors(nodes, levelIds),
    ],
    nodes,
    // The walls already come from the levels they should: no level filter.
    levelId: null,
    ports: [],
  }
}
