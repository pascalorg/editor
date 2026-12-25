import {
  type AnyNodeId,
  type WallLevel as CoreWallLevel,
  readWallLevel as coreWallLevel,
  isNativeWall,
  type WallLine,
  type WallNode,
} from '@pascal-app/core'
import { isFreshPlacementMetadata, isUnplaced } from '@pascal-app/editor'

export type Nodes = CoreWallLevel['nodes']
export type Line = WallLine

/** What an edit of one wall reads of its level. */
export type WallLevel = CoreWallLevel & {
  wall: WallNode
  /** It is a copy still in hand. */
  inHand: boolean
}

export function readWallLevel(id: AnyNodeId, nodes: Nodes): WallLevel | null {
  const wall = nodes[id]
  if (!isNativeWall(wall)) return null
  const inHand = isFreshPlacementMetadata(wall.metadata) && isUnplaced(id)
  const level = coreWallLevel(nodes, wall.parentId, { fresh: new Set(inHand ? [id] : []) })
  return { ...level, wall, inHand }
}

/** The place nearest `far` that fits, from one that does. */
export function lastThatFits<T>(at: (t: number) => T, fits: (place: T) => boolean): T {
  let near = 0
  let far = 1
  while (far - near > 1e-5) {
    const middle = (near + far) / 2
    if (fits(at(middle))) near = middle
    else far = middle
  }
  return at(near)
}
