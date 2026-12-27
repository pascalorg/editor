import { dot, subtract, surfaceParentHeight } from '../intent/surfaces'
import type { Vec3 } from '../procedural-items/recipe'
import type { SurfaceHost } from '../registry/surface-host'
import { resolveWallExteriorSide } from '../systems/wall/wall-assembly'
import {
  getWallCurveFrameAt,
  getWallCurveLength,
  getWallCurveStationAtPoint,
  isCurvedWall,
} from '../systems/wall/wall-curve'
import { getWallFaceOffsets } from '../systems/wall/wall-frame'
import { wallTopShown } from '../systems/wall/wall-top'

type Wall = import('../schema/nodes/wall').WallNode

/** A wall's own space runs along its chord from its start. */
function chordToPlan(node: Wall, point: Vec3): [number, number] {
  const angle = Math.atan2(node.end[1] - node.start[1], node.end[0] - node.start[0])
  return [
    node.start[0] + Math.cos(angle) * point[0] - Math.sin(angle) * point[2],
    node.start[1] + Math.sin(angle) * point[0] + Math.cos(angle) * point[2],
  ]
}

export const wallSurfaceHost: SurfaceHost<Wall> = {
  topFields: ['top', 'endHeightOffset', ...wallTopShown],
  topShown: wallTopShown,
  features: (node, get) => {
    return ['a', 'b']
  },
  evaluate: (node, feature, u, v, get) => {
    const length = getWallCurveLength(node)
    const curve = getWallCurveFrameAt(node, length > 0 ? u / length : 0)
    const angle = Math.atan2(node.end[1] - node.start[1], node.end[0] - node.start[0])
    const c = Math.cos(angle),
      s = Math.sin(angle)
    const local = (x: number, z: number): Vec3 => [c * x + s * z, 0, -s * x + c * z]
    const side = feature === 'a' ? 1 : -1
    const offset = getWallFaceOffsets(node)[feature as 'a' | 'b']
    const position = local(
      curve.point.x - node.start[0] + curve.normal.x * offset,
      curve.point.y - node.start[1] + curve.normal.y * offset,
    )
    position[1] = v
    const normal = local(curve.normal.x * side, curve.normal.y * side)
    const tangent = local(curve.tangent.x * side, curve.tangent.y * side)
    return { position, axes: [tangent, normal, [0, -1, 0]] }
  },
  coordinates: (node, feature, point, get, evaluateSurface) => {
    const u = getWallCurveStationAtPoint(node, chordToPlan(node, point)) * getWallCurveLength(node)
    const f = evaluateSurface(node, feature, u, point[1], get)
    return { u, v: point[1], offset: dot(subtract(point, f.position), f.axes[1]) }
  },
  boundary: (node, feature, get, evaluateSurface) => {
    const parent = node.parentId ? get(node.parentId) : undefined
    const height = node.height ?? node.top?.value ?? surfaceParentHeight(parent) ?? 0
    return [
      [0, 0],
      [getWallCurveLength(node), 0],
      [getWallCurveLength(node), height + (node.endHeightOffset ?? 0)],
      [0, height],
    ].map(([u, v]) => evaluateSurface(node, feature, u!, v!, get).position)
  },
  category: 'wall',
  offers: (node) => ({
    dim: 'surface',
    facing: 'side',
    // A curved face has no straight stretch to cut, and there is no glass to hang in a railing.
    takes: isCurvedWall(node)
      ? ['fixing']
      : node.wallType === 'railing'
        ? ['fixing', 'passage']
        : ['fixing', 'passage', 'light'],
    carries: true,
  }),
  acceptsCut: () => true,
  opening: {
    // Ingress may inspect an opening before validating its host. A malformed
    // path is diagnosed on the host and its dependants follow it into quarantine.
    features: (node) =>
      !Array.isArray(node.start) || !Array.isArray(node.end) || isCurvedWall(node)
        ? []
        : ['a', 'b'],
    fields: (node) => ({ wallId: node.id }),
    distance: (node, point) => {
      const length = getWallCurveLength(node)
      if (!isCurvedWall(node))
        return Math.hypot(point[2], point[0] - Math.max(0, Math.min(length, point[0])))
      const plan = chordToPlan(node, point)
      const { point: at } = getWallCurveFrameAt(node, getWallCurveStationAtPoint(node, plan))
      return Math.hypot(plan[0] - at.x, plan[1] - at.y)
    },
    outside: (node) => resolveWallExteriorSide(node),
  },
}
