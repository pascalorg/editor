import { cross, dot, subtract, unit } from '../intent/surfaces'
import type { Vec3 } from '../procedural-items/recipe'
import { frame } from '../procedural-items/spatial'
import type { SurfaceHost } from '../registry/surface-host'
import {
  getRoofSegmentSurfaceY,
  getRoofSegmentVisibleTopBounds,
  getSegmentSlopeFrame,
  type RoofSegmentNode,
} from '../schema/nodes/roof-segment'
import { getRoofModuleFaces, getRoofShapeRatios } from '../schema/nodes/roof-segment-shape'
import {
  getRoofSegmentWallFaces,
  getRoofWallFaceFrame,
  type RoofWallFaceId,
  segmentPointToRoofWallFace,
} from '../schema/nodes/roof-segment-walls'
import type { AnyNode } from '../schema/types'
import { roofLineCoordinates, roofSegmentLines } from './roof-segment-lines'

type Plane = { feature: string; origin: Vec3; normal: Vec3; elevation: number; points: Vec3[] }
const roofPlanesCache = new WeakMap<RoofSegmentNode, Plane[]>()
function roofPlanes(node: RoofSegmentNode): Plane[] {
  const cached = roofPlanesCache.get(node)
  if (cached) return cached
  const slope = getSegmentSlopeFrame(node)
  if (slope.activeRh === 0 && node.roofType !== 'flat') {
    const result = roofPlanes({ ...node, pitch: 1 }).map((plane) => ({
      ...plane,
      origin: [0, node.wallHeight, 0] as Vec3,
      normal: [0, 1, 0] as Vec3,
    }))
    roofPlanesCache.set(node, result)
    return result
  }
  const faces = getRoofModuleFaces({
    type: node.roofType,
    w: node.width,
    d: node.depth,
    wh: node.wallHeight,
    rh: slope.activeRh,
    baseY: node.wallHeight - 1,
    baseW: node.width,
    baseD: node.depth,
    tanTheta: slope.tanTheta,
    insets: {},
    shapeRatios: getRoofShapeRatios(node),
  })
  const candidates: Plane[] = []
  for (const face of faces) {
    if (face.length < 3 || face.some((p) => p.y < node.wallHeight - 1e-8)) continue
    const points = face.map((p) => [p.x, p.y, p.z] as Vec3)
    let normal = cross(subtract(points[1]!, points[0]!), subtract(points[2]!, points[0]!))
    if (Math.abs(normal[1]) < 1e-9) continue
    normal = unit(normal[1] < 0 ? (normal.map((n) => -n) as Vec3) : normal)
    const side =
      Math.abs(normal[0]) > Math.abs(normal[2])
        ? normal[0] < 0
          ? 'left'
          : 'right'
        : normal[2] < 0
          ? 'back'
          : 'front'
    const role = Math.hypot(normal[0], normal[2]) < 1e-8 ? 'top' : side
    candidates.push({
      feature: `slope:${role}`,
      origin: points[0]!,
      points,
      normal,
      elevation: Math.min(...points.map((p) => p[1])),
    })
  }
  const groups = new Map<string, Plane[]>()
  for (const plane of candidates) {
    const group = groups.get(plane.feature) ?? []
    group.push(plane)
    groups.set(plane.feature, group)
  }
  const result = [...groups.values()].flatMap((group) => {
    if (group.length === 1) return group
    return group
      .sort((a, b) => a.elevation - b.elevation)
      .map((plane, i) => ({ ...plane, feature: `${plane.feature}:${i === 0 ? 'lower' : 'upper'}` }))
  })
  roofPlanesCache.set(node, result)
  return result
}
export const roofSegmentSurfaceHost: SurfaceHost<Extract<AnyNode, { type: 'roof-segment' }>> = {
  features: (node, get) => {
    if (node.roofType === 'barrel' || node.roofType === 'conical')
      return [
        `slope:${node.roofType}`,
        'edge:perimeter',
        ...roofSegmentLines(node).map((line) => line.feature),
      ]
    return [
      ...roofPlanes(node).map((p) => p.feature),
      ...(node.roofSystem === 'glazed' ? ['edge:perimeter'] : []),
      ...roofSegmentLines(node).map((line) => line.feature),
    ]
  },
  evaluate: (node, feature, u, v, get) => {
    if (feature === 'edge:perimeter') return frame([u, node.wallHeight, v], [0, 0, 0])
    const line = roofSegmentLines(node).find((line) => line.feature === feature)
    if (line) {
      const { dx, dz } = roofLineCoordinates(line, [0, 0, 0])
      const x = line.start[0] + u * dx
      const z = line.start[1] + u * dz
      return frame(
        [x, line.elevation ?? getRoofSegmentSurfaceY(node, x, z), z],
        [0, line.rotation, 0],
      )
    }
    let y: number, normal: Vec3
    if (node.roofType === 'barrel' || node.roofType === 'conical') {
      y = getRoofSegmentSurfaceY(node, u, v)
      const e = 1e-5
      normal = unit([
        -(getRoofSegmentSurfaceY(node, u + e, v) - getRoofSegmentSurfaceY(node, u - e, v)) /
          (2 * e),
        1,
        -(getRoofSegmentSurfaceY(node, u, v + e) - getRoofSegmentSurfaceY(node, u, v - e)) /
          (2 * e),
      ])
    } else {
      const plane = roofPlanes(node).find((p) => p.feature === feature)!
      normal = plane.normal
      y =
        plane.origin[1] -
        (normal[0] * (u - plane.origin[0]) + normal[2] * (v - plane.origin[2])) / normal[1]
    }
    const tangent = unit(
      Math.abs(normal[2]) + Math.abs(normal[0]) > 1e-9 ? cross([0, 1, 0], normal) : [1, 0, 0],
    )
    return { position: [u, y, v], axes: [tangent, normal, cross(tangent, normal)] }
  },
  coordinates: (node, feature, point, get, evaluateSurface) => {
    const line = roofSegmentLines(node).find((line) => line.feature === feature)
    if (line) {
      const { u } = roofLineCoordinates(line, point)
      const f = evaluateSurface(node, feature, u, 0, get)
      return { u, v: 0, offset: point[1] - f.position[1] }
    }
    const f = evaluateSurface(node, feature, point[0], point[2], get)
    return { u: point[0], v: point[2], offset: dot(subtract(point, f.position), f.axes[1]) }
  },
  boundary: (node, feature, get, evaluateSurface) => {
    const plane = roofPlanes(node).find((p) => p.feature === feature)
    if (plane) {
      const bounds = getRoofSegmentVisibleTopBounds(node)
      return plane.points.map((p) => {
        const x =
          Math.abs(p[0] + node.width / 2) < 1e-6
            ? bounds.minX
            : Math.abs(p[0] - node.width / 2) < 1e-6
              ? bounds.maxX
              : p[0]
        const z =
          Math.abs(p[2] + node.depth / 2) < 1e-6
            ? bounds.minZ
            : Math.abs(p[2] - node.depth / 2) < 1e-6
              ? bounds.maxZ
              : p[2]
        return evaluateSurface(node, feature, x, z, get).position
      })
    }
    const line = roofSegmentLines(node).find((l) => l.feature === feature)
    if (line)
      return [
        evaluateSurface(node, feature, 0, 0).position,
        evaluateSurface(node, feature, roofLineCoordinates(line, [0, 0, 0]).length, 0).position,
      ]
  },
  featureAt: (host, point, { surfaceFeatures, surfaceCoordinates }) => {
    if (host.roofSystem === 'glazed') return
    const bounds = getRoofSegmentVisibleTopBounds(host)
    if (
      point[0] < bounds.minX ||
      point[0] > bounds.maxX ||
      point[2] < bounds.minZ ||
      point[2] > bounds.maxZ
    )
      return
    const at: Vec3 = [point[0], getRoofSegmentSurfaceY(host, point[0], point[2]), point[2]]
    return surfaceFeatures(host)
      .filter((f) => f.startsWith('slope:'))
      .reduce<string | undefined>(
        (best, f) =>
          !best ||
          Math.abs(surfaceCoordinates(host, f, at).offset) <
            Math.abs(surfaceCoordinates(host, best, at).offset)
            ? f
            : best,
        undefined,
      )
  },
  lines: roofSegmentLines,
  category: 'roof',
  acceptsCut: (node, feature) => node.roofSystem !== 'glazed' && feature.startsWith('slope:'),
  opening: {
    features: (node) => getRoofSegmentWallFaces(node).map((face) => face.id),
    coordinates: (node, feature, point) => {
      const { u, v, dist } = segmentPointToRoofWallFace(node, feature as RoofWallFaceId, point)
      return [u, v, dist]
    },
    evaluate: (node, feature, u, v) => {
      const { origin, yaw } = getRoofWallFaceFrame(node, feature as RoofWallFaceId)
      const tangent: [number, number, number] = [Math.cos(yaw), 0, -Math.sin(yaw)]
      const normal: [number, number, number] = [Math.sin(yaw), 0, Math.cos(yaw)]
      return {
        position: [origin[0] + u * tangent[0], origin[1] + v, origin[2] + u * tangent[2]],
        axes: [tangent, normal, [0, -1, 0]],
      }
    },
    fields: (node, feature) => ({
      roofSegmentId: node.id,
      ...(feature?.startsWith('slope:') ? {} : { roofFace: feature as RoofWallFaceId }),
    }),
    outside: () => 1,
  },
}
