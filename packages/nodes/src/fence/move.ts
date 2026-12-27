import {
  type AnyNode,
  type AnyNodeId,
  constrainWallMoveDeltaToAxis,
  type FenceNode,
  getPerpendicularWallMoveAxis,
  type HandleEditPlan,
  isCurvedWall,
  isSplineFence,
  type PointHandle,
  sameWallPoint,
} from '@pascal-app/core'
import {
  carriedEdit,
  clearSurfacePlanSnapFeedback,
  getSegmentGridStep,
  isFreshPlacementMetadata,
  isGridSnapActive,
  isMagneticSnapActive,
  isUnplaced,
  lineFollowing,
  linePointSnapper,
  linesMeeting,
  middleOf,
  sameCorner,
  snapPointToGrid,
} from '@pascal-app/editor'
import { handleEdit, type NodeUpdates, nowhere } from '../shared/handle-edit'

type Point = [number, number]
type Nodes = Readonly<Record<string, AnyNode>>
type Level = {
  nodes: Nodes
  fence: FenceNode
  inHand: boolean
  /** The fences that end where it ends. */
  joined: FenceNode[]
  /** What the move takes along: no end lands on it. */
  moving: ReadonlySet<string>
}

function readLevel(id: AnyNodeId, nodes: Nodes): Level | null {
  const fence = nodes[id] as FenceNode | undefined
  if (fence?.type !== 'fence') return null
  const inHand = isFreshPlacementMetadata(fence.metadata) && isUnplaced(id)
  const joined = inHand ? [] : linesMeeting(fence, [fence.start, fence.end], nodes)
  return { nodes, fence, inHand, joined, moving: new Set([id, ...joined.map(({ id }) => id)]) }
}

/**
 * The grip a whole fence moves by, in both views and from Move. A straight one slides square to
 * itself, a curved one goes any way; the fences that meet it follow by their ends. Either end lands
 * on a wall or a fence, else its start on the grid. Alt takes it alone, any way, exactly with the
 * pointer. The gates and passages of each stay on it, or it does not go there.
 */
export function fenceMoveHandle(own: FenceNode): PointHandle<FenceNode> {
  const id = own.id as AnyNodeId
  let level: Level | null = null
  const read = (nodes: Nodes) => {
    if (level?.nodes !== nodes) level = readLevel(id, nodes)
    return level
  }
  const snap = linePointSnapper(own, () => level!.moving)
  let planned: { level: Level; key: string; edit: HandleEditPlan } | null = null
  return {
    kind: 'point',
    visible: () => false,
    planProjection: 'omit',
    placement: { position: () => [0, 0, 0] },
    apply: (initial, [x, , z], scene, modifiers) => {
      const { start, end, path } = initial
      const level = read(scene.nodes())
      const [cx, cz] = middleOf(path ?? [start, end])
      const raw: Point = [x - cx, z - cz]
      if (!level || Math.hypot(...raw) < 1e-6) return { start, end, path }
      const alone = !!modifiers?.altKey
      const axis =
        alone || level.inHand || isSplineFence(initial) || isCurvedWall(initial)
          ? null
          : getPerpendicularWallMoveAxis(start, end)
      const along = ([dx, dz]: Point): Point =>
        axis ? constrainWallMoveDeltaToAxis(dx, dz, axis) : [dx, dz]
      const free = along(raw)
      let by = free
      if (!alone) {
        const step = isGridSnapActive() ? getSegmentGridStep() : 0
        const [gx, gz] = snapPointToGrid([start[0] + free[0], start[1] + free[1]], step)
        by = along([gx - start[0], gz - start[1]])
        if (isMagneticSnapActive()) {
          let nearest = Number.POSITIVE_INFINITY
          for (const point of [start, end]) {
            const at: Point = [point[0] + free[0], point[1] + free[1]]
            const caught = snap(at, false, { align: false }).point
            const away = Math.hypot(caught[0] - at[0], caught[1] - at[1])
            if (away < 1e-6 || away >= nearest) continue
            nearest = away
            by = along([caught[0] - point[0], caught[1] - point[1]])
          }
          clearSurfacePlanSnapFeedback()
        }
      }
      const carried = (point: readonly [number, number]): Point => [
        point[0] + by[0],
        point[1] + by[1],
      ]
      return { start: carried(start), end: carried(end), path: path?.map(carried) }
    },
    plan: (_initial, patch, scene, modifiers) => {
      const level = read(scene.nodes())
      const { start, end } = patch
      if (!level || !start || !end) return null
      const { fence, nodes } = level
      const alone = !!modifiers?.altKey
      const key = `${start},${end},${alone}`
      if (planned?.level === level && planned.key === key) return planned.edit
      const follow = (point: Point) =>
        sameCorner(point, fence.start) ? start : sameCorner(point, fence.end) ? end : point
      const joined = alone ? [] : level.joined
      const still = sameWallPoint(start, fence.start) && sameWallPoint(end, fence.end)
      const followers = still
        ? []
        : joined.map((other) => [other, lineFollowing(other, follow)] as const)
      const moved: NodeUpdates = still ? [] : [{ id, data: patch }]
      for (const [other, data] of followers)
        if (data) moved.push({ id: other.id as AnyNodeId, data })
      const { update, refusal } = carriedEdit(moved, nodes)
      const edit = followers.every(([, data]) => data) ? handleEdit(update, [], refusal) : nowhere
      planned = { level, key, edit }
      return edit
    },
  }
}
