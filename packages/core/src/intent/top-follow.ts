import { polygonInteriorPoint } from '../lib/polygon-label'
import { computeRoomVolume, resolveDefaultRoomBaseElevation } from '../lib/room-volume'
import { canFollowTop, surfaceHostOf } from '../registry/surface-host'
import type { IntentTopConfig } from '../registry/types'
import type { WallNode } from '../schema/nodes/wall'
import type { ZoneNode } from '../schema/nodes/zone'
import type { AnyNode } from '../schema/types'
import { getLevelElevations } from '../services/storey'
import { highestWallTop, releaseTop } from '../systems/wall/wall-top'
import { boundTop } from './bindings'
import { isUnderRoof, roofOverWall } from './roof-top'

/** The height offered at attachment and the independent fields kept on release. */
export type TopFollow<N = AnyNode> = IntentTopConfig<N> & {
  // A snap can be selected once bound. An offer also opens the Attach menu.
  datum: (node: N, target: AnyNode, feature: string) => 'offer' | 'snap' | false
  roofHeight: (node: N, roof: AnyNode, nodes: Readonly<Record<string, AnyNode>>) => number | null
  release: (node: N, nodes: Readonly<Record<string, AnyNode>>) => Partial<N>
  /** Let go to the top of its own storey, where what it followed is over another. */
  toStorey: (node: N) => Partial<N>
}

const wall: TopFollow<WallNode> = {
  datum: (_wall, target, feature) =>
    feature !== 'underside' ? 'snap' : surfaceHostOf(target)?.underside ? 'offer' : false,
  roofHeight: (wall, roof, nodes) => {
    const levels = getLevelElevations(nodes)
    if (wall.top?.target !== roof.id && !isUnderRoof(wall, roof, nodes)) return null
    const line = roofOverWall(wall, roof.id, nodes, levels)
    return line.length ? highestWallTop(line) - (levels.get(wall.parentId ?? '')?.baseY ?? 0) : null
  },
  release: (wall) => releaseTop(wall, 'keep'),
  toStorey: (wall) => releaseTop(wall, 'storey'),
}

const zone: TopFollow<ZoneNode> = {
  datum: (room, target, feature) =>
    feature === 'underside' && surfaceHostOf(target)?.underside
      ? 'offer'
      : room.parentId === target.id && feature === 'top' && 'snap',
  roofHeight: (room, roof, nodes) => {
    const shape = computeRoomVolume(
      { ...room, top: { target: roof.id, feature: 'underside', offset: 0 } },
      nodes,
    )
    // One attached stays so under a roof down at its floor, and while a room below takes its floor.
    const over = shape && (shape.maxClearHeight > 0 || boundTop(room)?.target === roof.id)
    return over ? shape.maxTopY : null
  },
  baseElevation: (room, nodes) =>
    resolveDefaultRoomBaseElevation(room, nodes as Record<string, AnyNode>),
  currentHeight: (room, nodes) =>
    computeRoomVolume(room, nodes as Record<string, AnyNode>)?.maxClearHeight ?? room.ceilingHeight,
  patchHeight: (room, height, nodes) => ({
    top: {
      value: resolveDefaultRoomBaseElevation(room, nodes as Record<string, AnyNode>) + height,
    },
  }),
  heightFieldKey: 'top',
  planAnchor: (room) => ({
    center: room.polygon.length >= 3 ? polygonInteriorPoint(room) : [0, 0],
    direction: [1, 0],
  }),
  release: (room, previous) => {
    const shape = computeRoomVolume(room, previous)
    return { top: shape ? { value: shape.meanTopY } : undefined }
  },
  toStorey: () => ({ top: undefined }),
}

// Beside the surface hosts and not in them: a top is worked out from roofs and rooms, which read
// the hosts themselves.
const follows = { wall, zone }

/** How the top of a kind follows what it is bound to, for one whose `topFields` name a `top`. */
export const topFollowOf = (node: AnyNode): TopFollow | undefined =>
  canFollowTop(node) ? (follows[node.type as keyof typeof follows] as TopFollow) : undefined
