import {
  type AnyNode,
  cornerPair,
  getOpeningWallCut,
  hasNativeTrait,
  isNativeWindow,
  type LevelNode,
  resolveWallTopLine,
  resolveWallTopProfile,
  type WallMiterData,
  type WallNode,
  type WallSlabSupport,
} from '@pascal-app/core'
import type { ResolvedWallCuts } from '@pascal-app/viewer/geometry'

/** Everything that shapes a wall's body and is read from the scene: its tops and its openings. */
export function resolveWallCuts(
  wall: WallNode,
  children: readonly AnyNode[],
  nodes: Readonly<Record<string, AnyNode>>,
  level: LevelNode | undefined,
  levelId: string,
  support: WallSlabSupport,
  planeTop: number,
  miters: WallMiterData | undefined,
): ResolvedWallCuts {
  const cuts: ResolvedWallCuts = {
    top: resolveWallTopLine(wall, planeTop, support.elevation, level?.height ?? null, planeTop),
    topProfile: resolveWallTopProfile(wall, levelId, nodes, planeTop),
    openings: {},
    corners: {},
    cutters: {},
  }
  for (const child of children) {
    if (!hasNativeTrait(child, 'wallCut')) continue
    cuts.openings[child.id] = getOpeningWallCut(wall, child, nodes, support, miters)
    const corner = isNativeWindow(child) && cornerPair(nodes, child)
    if (corner) cuts.corners[child.id] = corner.end
  }
  return cuts
}
