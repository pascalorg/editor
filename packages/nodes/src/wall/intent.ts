import {
  type AnyNode,
  GROUND_SUPPORT_ID,
  getWallBaseElevationForNodes,
  getWallCurveFrameAt,
  getWallEffectiveHeightForNodes,
  getWallTopLineForNodes,
  highestWallTop,
  type IntentTopConfig,
  isCurvedWall,
  MIN_WALL_HEIGHT,
  releaseTop,
  terrainSupportLift,
  type WallNode,
} from '@pascal-app/core'

const WALL_HEIGHT_HANDLE_OFFSET = 0.26
const WALL_INSPECTOR_MIN_HEIGHT = 0.1
const WALL_MAX_HEIGHT = 1000

/**
 * Base half of the plane-bound repair: a stamped draft offset goes, and a
 * ground host is dropped unless sculpted terrain actually supports it — a
 * terrain-less ground host (regression-era data) pins the base at the level
 * floor and buries the wall in any later slab.
 */
export function wallBaseRepairPatch(
  wall: WallNode,
  nodes: Readonly<Record<string, AnyNode | undefined>>,
): Partial<WallNode> {
  const terrainSupported =
    wall.parentId != null &&
    terrainSupportLift(
      nodes as Record<string, AnyNode>,
      wall.parentId,
      wall.start[0],
      wall.start[1],
    ) != null
  return {
    supportOffset: undefined,
    ...(wall.supportSlabId === GROUND_SUPPORT_ID && !terrainSupported
      ? { supportSlabId: undefined }
      : {}),
  }
}

export function wallFollowsLevelPatch(
  wall: WallNode,
  nodes: Readonly<Record<string, AnyNode | undefined>>,
): Partial<WallNode> {
  return { ...releaseTop(wall, 'storey'), ...wallBaseRepairPatch(wall, nodes) }
}

export const wallTopIntent: IntentTopConfig<WallNode> &
  Required<Pick<IntentTopConfig<WallNode>, 'currentHeight'>> = {
  baseElevation: (wall, nodes) =>
    getWallBaseElevationForNodes(wall, nodes as Record<string, AnyNode>),
  currentHeight: (wall, nodes) =>
    wall.topProfile
      ? highestWallTop(getWallTopLineForNodes(wall, nodes as Record<string, AnyNode>))
      : getWallEffectiveHeightForNodes(wall, nodes as Record<string, AnyNode>, 0),
  heightRange: () => ({ min: WALL_INSPECTOR_MIN_HEIGHT, max: WALL_MAX_HEIGHT }),
  handleHeightRange: () => ({ min: MIN_WALL_HEIGHT, max: WALL_MAX_HEIGHT }),
  patchHeight: (_wall, height) => ({ height }),
  planAnchor: (wall) => {
    if (isCurvedWall(wall)) {
      const frame = getWallCurveFrameAt(wall, 0.5)
      return {
        center: [frame.point.x, frame.point.y],
        direction: [frame.tangent.x, frame.tangent.y],
      }
    }
    const dx = wall.end[0] - wall.start[0]
    const dz = wall.end[1] - wall.start[1]
    const len = Math.hypot(dx, dz)
    return {
      center: [(wall.start[0] + wall.end[0]) / 2, (wall.start[1] + wall.end[1]) / 2],
      direction: len > 1e-6 ? [dx / len, dz / len] : [1, 0],
    }
  },
  handlePlacement: {
    position: (wall, api) => {
      const dx = wall.end[0] - wall.start[0]
      const dz = wall.end[1] - wall.start[1]
      const chordLength = Math.hypot(dx, dz)
      const midHeight = getWallEffectiveHeightForNodes(
        wall,
        api.nodes() as Record<string, AnyNode>,
        0.5,
      )
      const handleY = midHeight + WALL_HEIGHT_HANDLE_OFFSET
      if (!isCurvedWall(wall) || chordLength < 1e-6) {
        return [chordLength / 2, handleY, 0]
      }
      const frame = getWallCurveFrameAt(wall, 0.5)
      const angle = Math.atan2(dz, dx)
      const rx = frame.point.x - wall.start[0]
      const rz = frame.point.y - wall.start[1]
      const cos = Math.cos(angle)
      const sin = Math.sin(angle)
      // Inverse of mesh.rotation.y = -angle: map level-local offset into wall-local coords.
      const localX = rx * cos + rz * sin
      const localZ = -rx * sin + rz * cos
      return [localX, handleY, localZ]
    },
    rotationY: (wall) => {
      if (!isCurvedWall(wall)) return 0
      const chordAngle = Math.atan2(wall.end[1] - wall.start[1], wall.end[0] - wall.start[0])
      const frame = getWallCurveFrameAt(wall, 0.5)
      const tangentAngle = Math.atan2(frame.tangent.y, frame.tangent.x)
      return chordAngle - tangentAngle
    },
  },
  measureLabel: 'height',
  gridSnap: false,
  inspectorSection: 'dimensions',
  showInspectorRow: (wall) => wall.wallType !== 'railing' || wall.top != null,
  resetToDefault: (wall, nodes) => {
    if (wall.wallType === 'railing' || (wall.top == null && wall.height == null)) return null
    return {
      label: /* i18n */ { id: 'node.wall.panel.followsLevel', message: 'Follows level' },
      patch: wallFollowsLevelPatch(wall, nodes),
    }
  },
}
