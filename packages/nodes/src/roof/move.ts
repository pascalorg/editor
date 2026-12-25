import {
  type AnyNode,
  type AnyNodeId,
  type HandlePlacement,
  isNativeRoof,
  type PointHandle,
  type RoofNode,
  type RoofSegmentNode,
} from '@pascal-app/core'
import { isGridSnapActive, isMagneticSnapActive, useEditor } from '@pascal-app/editor'
import { commitSeatedRoofEdit } from './roof-level-target'
import {
  bearingWallThickness,
  catchRoofOnWalls,
  placeRoofOnWalls,
  type RoofCatchLine,
  type RoofWallLine,
  roofCatchWalls,
  segmentWallLine,
} from './wall-catch'

type Nodes = Readonly<Record<AnyNodeId, AnyNode>>
type Point = [number, number]
type Moved = RoofNode | RoofSegmentNode

/** How far a plane goes for its edges, not its middle, to stand on the grid. */
function gridShift({ center, angle, hw, hd }: RoofWallLine, step: number): Point {
  const turned = Math.abs(Math.sin(angle)) > 0.9
  const shift = (middle: number, half: number) => {
    const edge = middle - half
    return Math.round(edge / step) * step - edge
  }
  return [shift(center[0], turned ? hd : hw), shift(center[1], turned ? hw : hd)]
}

/** The walls of a level are read once per scene: a drag asks on every move. */
const catchLines = new WeakMap<object, Map<string, RoofCatchLine[]>>()
function wallsUnder(nodes: Nodes, levelId: string | null | undefined): RoofCatchLine[] {
  if (!levelId) return []
  const levels = catchLines.get(nodes) ?? new Map<string, RoofCatchLine[]>()
  const lines = levels.get(levelId) ?? roofCatchWalls(nodes, levelId)
  catchLines.set(nodes, levels.set(levelId, lines))
  return lines
}

/** The roof as `node` puts it, and the planes that move with it. */
function planesOf(node: Moved, nodes: Nodes): { roof: RoofNode; planes: RoofSegmentNode[] } | null {
  if (node.type === 'roof-segment') {
    const roof = node.parentId ? nodes[node.parentId as AnyNodeId] : undefined
    return isNativeRoof(roof) ? { roof, planes: [node] } : null
  }
  return {
    roof: node,
    planes: (node.children ?? [])
      .map((id) => nodes[id as AnyNodeId])
      .filter((child): child is RoofSegmentNode => child?.type === 'roof-segment'),
  }
}

/**
 * Where a roof or one of its planes goes when dragged to `raw` (in its parent's frame): its wall
 * line onto the walls under it, in grid and lines, else onto the grid. `free` holds it at `raw`.
 */
export function movedRoofPosition(
  node: Moved,
  raw: readonly [number, number, number],
  nodes: Nodes,
  free = false,
): [number, number, number] {
  const at: [number, number, number] = [raw[0], raw[1], raw[2]]
  const placed = planesOf(node, nodes)
  if (free || !placed) return at
  const { roof } = placed
  const segment = node.type === 'roof-segment'
  // A plane's place is in its roof's frame; the walls and the grid are in the level's plan.
  const cos = Math.cos(-roof.rotation)
  const sin = Math.sin(-roof.rotation)
  const toPlan = ([x, z]: Point): Point =>
    segment ? [roof.position[0] + x * cos - z * sin, roof.position[2] + x * sin + z * cos] : [x, z]
  const fromPlan = ([x, z]: Point): Point => {
    if (!segment) return [x, z]
    const dx = x - roof.position[0]
    const dz = z - roof.position[2]
    return [dx * cos + dz * sin, -dx * sin + dz * cos]
  }
  const plan = toPlan([raw[0], raw[2]])
  const step = isGridSnapActive() ? useEditor.getState().gridSnapStep : 0
  const moved = planesOf({ ...node, position: at } as Moved, nodes)!
  const lines = moved.planes.map((plane) => segmentWallLine(moved.roof, plane))
  const [dx, dz] = step > 0 && lines[0] ? gridShift(lines[0], step) : [0, 0]
  let snapped: Point = [plan[0] + dx, plan[1] + dz]
  if (isGridSnapActive() || isMagneticSnapActive()) {
    const angle = -(roof.rotation + (segment ? node.rotation : 0))
    const caught = catchRoofOnWalls({
      lines,
      walls: wallsUnder(nodes, roof.parentId),
      angle,
    })
    snapped = placeRoofOnWalls(plan, snapped, caught, angle)
  }
  const [x, z] = fromPlan(snapped)
  return [x, at[1], z]
}

/** Put down on the walls that carry them, planes take their thickness for their gable and heel walls. */
function bearingWrites(node: Moved, nodes: Nodes): [AnyNodeId, Partial<AnyNode>][] {
  const placed = planesOf(node, nodes)
  if (!placed) return []
  const walls = wallsUnder(nodes, placed.roof.parentId)
  return placed.planes.flatMap((plane): [AnyNodeId, Partial<AnyNode>][] => {
    const wallThickness = bearingWallThickness(segmentWallLine(placed.roof, plane), walls)
    return wallThickness === null || wallThickness === plane.wallThickness
      ? []
      : [[plane.id as AnyNodeId, { wallThickness } as Partial<AnyNode>]]
  })
}

/** Everything a move writes: the node's own fields first, then the planes it changes. */
function moveWrites(
  node: Moved,
  patch: Partial<AnyNode>,
  nodes: Nodes,
): [AnyNodeId, Partial<AnyNode>][] {
  const own = node.id as AnyNodeId
  const followers = bearingWrites({ ...node, ...patch } as Moved, nodes)
  const mine = followers.find(([id]) => id === own)?.[1]
  return [
    [own, { ...patch, ...mine } as Partial<AnyNode>],
    ...followers.filter(([id]) => id !== own),
  ]
}

/** The grip a roof and its planes move by, in both views and from Move: one path to the walls. */
export function roofMoveHandle<N extends Moved>(placement: HandlePlacement<N>): PointHandle<N> {
  return {
    kind: 'point',
    placement,
    apply: (node, raw, scene, modifiers) =>
      ({
        position: movedRoofPosition(node, raw, scene.nodes(), modifiers?.altKey),
        rotation: node.rotation,
        // Lifted off the walls it followed, a roof keeps the height it was given.
        ...('support' in node &&
          node.support?.kind === 'walls' &&
          Math.abs(raw[1] - node.position[1]) > 1e-4 && { support: { kind: 'level' } }),
      }) as Partial<N>,
    writes: (node, patch, scene) => moveWrites(node, patch as Partial<AnyNode>, scene.nodes()),
    // Dropped on the walls that carry it, a roof goes to the level above them.
    commit: (node, patch, scene) =>
      commitSeatedRoofEdit(
        moveWrites(node, patch as Partial<AnyNode>, scene.nodes()).map(([id, data]) => ({
          id,
          data,
        })),
        node.id as AnyNodeId,
      ),
  }
}
