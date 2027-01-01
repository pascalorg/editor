import type { AnyNode } from '@pascal-app/core'
import {
  type DoorNode,
  getWallCurveFrameAt,
  getWallLocalFaceZ,
  getWallMiterBoundaryPoints,
  getWallTrimFaces,
  getWallTrimSlotId,
  isCurvedWall,
  lowestWallTop,
  openingCasingBoards,
  resolveOpeningCasingHost,
  resolveWallTopLine,
  WALL_CHAIR_RAIL_DEFAULT,
  WALL_CROWN_DEFAULT,
  WALL_SKIRTING_DEFAULT,
  type WallFace,
  type WallNode,
  type WallTopLine,
  type WallTrimConfig,
  type WallTrimKind,
  type WallTrimProfile,
  type WindowNode,
  wallDoorStepRuns,
  wallFaceBaseOffset,
  wallFaceScriptSkirtingGap,
  wallTrimRanges,
} from '@pascal-app/core'
import * as THREE from 'three'
import { mergeGeometries as mergeBufferGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js'
import { wallBand } from './band'
import { skirtingFloorOpeningRanges } from './skirting-floor-gaps'
import { treatmentMiterDataForProud, type WallTreatmentLevelData } from './treatment-level-data'

const CURVE_SEGMENTS = 24
const MIN_SLICE_PROUD = 0.0005
const EPS = 1e-6

type OpeningLike = {
  type: string
  width?: number
  height?: number
  position?: [number, number, number]
  casingFaceA?: boolean
  casingFaceB?: boolean
  casingWidth?: number
}

type TrimKind = WallTrimKind
type WallSide = WallFace
type Point2 = { x: number; z: number }
type TrimProfileDefinition = {
  samples: number
  proudAt: (t: number) => number
}

function clamp01(value: number) {
  return Math.max(0, Math.min(1, value))
}

function eased(value: number) {
  const t = clamp01(value)
  return t * t * (3 - 2 * t)
}

const TRIM_PROFILES: Record<TrimKind, Partial<Record<WallTrimProfile, TrimProfileDefinition>>> = {
  skirting: {
    flat: {
      samples: 8,
      proudAt: (t) => (t < 0.72 ? 0.62 : 0.9),
    },
    bevel: {
      samples: 10,
      proudAt: (t) => 0.48 + 0.42 * eased(t),
    },
    triangle: {
      samples: 10,
      proudAt: (t) => 0.32 + 0.68 * (1 - t),
    },
    cove: {
      samples: 12,
      proudAt: (t) => 0.45 + 0.42 * Math.sin(t * Math.PI * 0.5),
    },
    bullnose: {
      samples: 12,
      proudAt: (t) => 0.35 + 0.65 * Math.sin(Math.PI * t),
    },
    'base-modern': {
      samples: 10,
      proudAt: (t) => {
        if (t < 0.16) return 0.85
        if (t < 0.72) return 0.58
        if (t < 0.9) return 1
        return 0.62
      },
    },
    'base-colonial': {
      samples: 14,
      proudAt: (t) => {
        if (t < 0.16) return 0.82
        if (t < 0.55) return 0.52
        const capT = (t - 0.55) / 0.45
        return 0.58 + 0.4 * Math.sin(capT * Math.PI)
      },
    },
    'base-shoe': {
      samples: 14,
      proudAt: (t) => {
        const quarterRound = Math.sqrt(Math.max(0, 1 - t * t))
        return 0.28 + 0.72 * quarterRound
      },
    },
    'base-ogee': {
      samples: 16,
      proudAt: (t) => {
        const ogee = 0.5 - 0.5 * Math.cos(Math.PI * t)
        const bead = 0.16 * Math.sin(2 * Math.PI * t)
        return clamp01(0.42 + 0.5 * ogee + bead)
      },
    },
  },
  crown: {
    flat: {
      samples: 8,
      proudAt: (t) => (t < 0.2 ? 0.52 : t < 0.82 ? 0.78 : 1),
    },
    bevel: {
      samples: 10,
      proudAt: (t) => 0.45 + 0.55 * eased(t),
    },
    triangle: {
      samples: 10,
      proudAt: (t) => 0.35 + 0.65 * t,
    },
    cove: {
      samples: 14,
      proudAt: (t) => 0.46 + 0.45 * Math.sin(t * Math.PI * 0.5),
    },
    bullnose: {
      samples: 14,
      proudAt: (t) => 0.38 + 0.62 * Math.sin(Math.PI * t * 0.5),
    },
    'crown-cove': {
      samples: 16,
      proudAt: (t) => {
        if (t < 0.12) return 0.48
        if (t > 0.9) return 1
        return 0.46 + 0.48 * Math.sin(((t - 0.12) / 0.78) * Math.PI * 0.5)
      },
    },
    'crown-ogee': {
      samples: 18,
      proudAt: (t) => {
        const sCurve = 0.5 - 0.5 * Math.cos(Math.PI * t)
        const reverse = 0.18 * Math.sin(2 * Math.PI * (t - 0.12))
        return clamp01(0.42 + 0.55 * sCurve + reverse)
      },
    },
    'crown-craftsman': {
      samples: 10,
      proudAt: (t) => {
        if (t < 0.16) return 0.48
        if (t < 0.4) return 0.88
        if (t < 0.78) return 0.64
        return 1
      },
    },
    'crown-layered': {
      samples: 14,
      proudAt: (t) => {
        if (t < 0.12) return 0.46
        if (t < 0.28) return 0.82
        if (t < 0.48) return 0.56
        if (t < 0.72) return 0.9
        return 1
      },
    },
  },
  chairRail: {
    flat: {
      samples: 8,
      proudAt: (t) => (t < 0.18 || t > 0.82 ? 0.58 : 0.95),
    },
    bevel: {
      samples: 10,
      proudAt: (t) => 0.45 + 0.45 * Math.sin(Math.PI * t),
    },
    triangle: {
      samples: 10,
      proudAt: (t) => 0.35 + 0.65 * (1 - Math.abs(2 * t - 1)),
    },
    cove: {
      samples: 12,
      proudAt: (t) => 0.42 + 0.42 * Math.sin(Math.PI * t),
    },
    bullnose: {
      samples: 14,
      proudAt: (t) => 0.34 + 0.66 * Math.sin(Math.PI * t),
    },
    'rail-rounded': {
      samples: 14,
      proudAt: (t) => 0.34 + 0.66 * Math.sin(Math.PI * t),
    },
    'rail-ogee': {
      samples: 16,
      proudAt: (t) => {
        const center = Math.sin(Math.PI * t)
        const twist = 0.14 * Math.sin(2 * Math.PI * t)
        return clamp01(0.36 + 0.58 * center + twist)
      },
    },
    'rail-picture': {
      samples: 12,
      proudAt: (t) => {
        if (t < 0.18) return 0.48
        if (t < 0.4) return 0.92
        if (t < 0.74) return 0.58
        return 1
      },
    },
    'rail-stepped': {
      samples: 10,
      proudAt: (t) => {
        if (t < 0.22) return 0.55
        if (t < 0.78) return 1
        return 0.62
      },
    },
  },
}

const TRIM_KIND_CONFIG: Record<TrimKind, { defaultConfig: WallTrimConfig }> = {
  skirting: { defaultConfig: WALL_SKIRTING_DEFAULT },
  crown: { defaultConfig: WALL_CROWN_DEFAULT },
  chairRail: { defaultConfig: WALL_CHAIR_RAIL_DEFAULT },
}

function resolveTrimProfile(kind: TrimKind, trim: WallTrimConfig) {
  const defaultProfile = TRIM_KIND_CONFIG[kind].defaultConfig.profile
  return (
    TRIM_PROFILES[kind][trim.profile] ??
    TRIM_PROFILES[kind][defaultProfile] ??
    TRIM_PROFILES[kind].flat
  )
}

export function hasWallTreatments(node: WallNode): boolean {
  return !!(
    (node.skirting?.enabled ?? WALL_SKIRTING_DEFAULT.enabled) ||
    (node.crown?.enabled ?? WALL_CROWN_DEFAULT.enabled) ||
    (node.chairRail?.enabled ?? WALL_CHAIR_RAIL_DEFAULT.enabled)
  )
}

export function wallTreatmentProudOffsets(node: WallNode): number[] {
  const offsets = new Set<number>()
  const configs: Array<[TrimKind, WallTrimConfig | undefined]> = [
    ['skirting', node.skirting],
    ['crown', node.crown],
    ['chairRail', node.chairRail],
  ]

  for (const [kind, rawConfig] of configs) {
    const trim = { ...TRIM_KIND_CONFIG[kind].defaultConfig, ...(rawConfig ?? {}) }
    if (!trim.enabled) continue
    const profile = resolveTrimProfile(kind, trim)
    if (!profile) continue
    for (let index = 0; index < profile.samples; index += 1) {
      const t = (index + 0.5) / profile.samples
      offsets.add(Math.max(MIN_SLICE_PROUD, trim.proud * profile.proudAt(t)))
    }
  }

  return [...offsets]
}

// Face a is the wall's left (+normal), face b its right.
function resolveTreatmentSideSign(_node: WallNode, side: WallSide) {
  return side === 'a' ? 1 : -1
}

function wallToLocalTransform(node: WallNode) {
  const dx = node.end[0] - node.start[0]
  const dz = node.end[1] - node.start[1]
  const angle = Math.atan2(dz, dx)
  const cosA = Math.cos(-angle)
  const sinA = Math.sin(-angle)
  return (worldX: number, worldZ: number): Point2 => {
    const px = worldX - node.start[0]
    const pz = worldZ - node.start[1]
    return {
      x: px * cosA - pz * sinA,
      z: px * sinA + pz * cosA,
    }
  }
}

function buildSidePolyline(node: WallNode, side: WallSide, offset: number): Point2[] {
  const sideSign = resolveTreatmentSideSign(node, side)
  const toLocal = wallToLocalTransform(node)
  const sampleCount = isCurvedWall(node) ? CURVE_SEGMENTS : 1
  const points: Point2[] = []

  for (let index = 0; index <= sampleCount; index += 1) {
    const frame = getWallCurveFrameAt(node, index / sampleCount)
    const worldX = frame.point.x + frame.normal.x * offset * sideSign
    const worldZ = frame.point.y + frame.normal.y * offset * sideSign
    points.push(toLocal(worldX, worldZ))
  }

  return points
}

function buildMiteredSidePolyline(
  node: WallNode,
  levelData: WallTreatmentLevelData,
  side: WallSide,
  offset: number,
): Point2[] {
  if (isCurvedWall(node)) return buildSidePolyline(node, side, offset)

  const sideSign = resolveTreatmentSideSign(node, side)
  const toLocal = wallToLocalTransform(node)
  const proud = offset - getWallLocalFaceZ(node, sideSign > 0 ? 'a' : 'b') * sideSign
  const boundarySource = treatmentMiterDataForProud(levelData, proud)
  if (!boundarySource) return buildSidePolyline(node, side, offset)
  const boundary = getWallMiterBoundaryPoints(node, boundarySource, proud)

  if (!boundary) return buildSidePolyline(node, side, offset)

  const start = sideSign > 0 ? boundary.startLeft : boundary.startRight
  const end = sideSign > 0 ? boundary.endLeft : boundary.endRight
  return [toLocal(start.x, start.y), toLocal(end.x, end.y)]
}

function clipPolyline(points: Point2[], x0?: number, x1?: number): Point2[] {
  if (points.length < 2 || (x0 !== undefined && x1 !== undefined && x1 - x0 <= EPS)) return []
  const out: Point2[] = []
  for (let index = 0; index < points.length - 1; index += 1) {
    const a = points[index]
    const b = points[index + 1]
    if (!(a && b)) continue
    const minX = Math.min(a.x, b.x)
    const maxX = Math.max(a.x, b.x)
    if ((x0 !== undefined && maxX < x0 - EPS) || (x1 !== undefined && minX > x1 + EPS)) {
      continue
    }

    const pushPointAt = (x: number) => {
      if (Math.abs(b.x - a.x) <= EPS) {
        return { x, z: a.z }
      }
      const t = (x - a.x) / (b.x - a.x)
      return {
        x,
        z: a.z + (b.z - a.z) * t,
      }
    }

    const start = x0 !== undefined && minX < x0 ? pushPointAt(x0) : a
    const end = x1 !== undefined && maxX > x1 ? pushPointAt(x1) : b
    if (
      out.length === 0 ||
      Math.hypot(out[out.length - 1]!.x - start.x, out[out.length - 1]!.z - start.z) > EPS
    ) {
      out.push(start)
    }
    out.push(end)
  }
  return out
}

function subtractOpeningRanges(ranges: Array<[number, number]>, openings: Array<[number, number]>) {
  let next = ranges.slice()
  for (const [gap0, gap1] of openings) {
    const updated: Array<[number, number]> = []
    for (const [a, b] of next) {
      const start = Math.max(a, gap0)
      const end = Math.min(b, gap1)
      if (end - start <= EPS) {
        updated.push([a, b])
        continue
      }
      if (start - a > EPS) updated.push([a, start])
      if (b - end > EPS) updated.push([end, b])
    }
    next = updated
  }
  return next
}

/**
 * Where a trim on `face`, from `yBottom` to `height` above it, breaks for the wall's doors and
 * windows: across each opening it reaches, and across each casing board on that face it reaches
 * (the legs beside the cutout, the head over it, a window's bottom board under it), so a skirting
 * or chair rail stops against the casing instead of running through it. A face the opening is not
 * cased on breaks at the cutout only.
 */
function trimOpeningRanges(
  node: WallNode,
  face: WallFace,
  childrenNodes: OpeningLike[],
  yBottom: number,
  height: number,
  slope = 0,
  nodes: Readonly<Record<string, AnyNode>> = { [node.id]: node },
) {
  const yTop = yBottom + height
  // The band rises `slope` per metre along the wall, so a box cuts it only over
  // the stretch where the two overlap.
  const cut = (x0: number, x1: number, bottom: number, top: number): Array<[number, number]> => {
    if (Math.abs(slope) <= EPS) return top > yBottom + EPS && bottom < yTop - EPS ? [[x0, x1]] : []
    const a = (top - yBottom) / slope
    const b = (bottom - yTop) / slope
    const from = Math.max(x0, Math.min(a, b))
    const to = Math.min(x1, Math.max(a, b))
    return to - from > EPS ? [[from, to]] : []
  }
  return childrenNodes
    .filter((child) => child.type === 'door' || child.type === 'window')
    .flatMap((child) => {
      const width = child.width ?? 0
      const childHeight = child.height ?? 0
      const position = child.position ?? [0, 0, 0]
      const childBottom = position[1] - childHeight / 2
      const ranges = cut(
        position[0] - width / 2,
        position[0] + width / 2,
        childBottom,
        childBottom + childHeight,
      )
      const opening = { ...child, position } as DoorNode | WindowNode
      const host = resolveOpeningCasingHost(opening, nodes, node)
      if (!host) return ranges
      for (const board of openingCasingBoards(opening, host)) {
        const [x, y] = [position[0] + board.center[0], position[1] + board.center[1]]
        if (board.face === face)
          ranges.push(
            ...cut(
              x - board.size[0] / 2,
              x + board.size[0] / 2,
              y - board.size[1] / 2,
              y + board.size[1] / 2,
            ),
          )
      }
      return ranges
    })
}

function buildPlanPolygon(outer: Point2[], inner: Point2[]) {
  if (outer.length < 2 || inner.length < 2) return null
  const shape = new THREE.Shape()
  shape.moveTo(outer[0]!.x, -outer[0]!.z)
  for (let index = 1; index < outer.length; index += 1) {
    shape.lineTo(outer[index]!.x, -outer[index]!.z)
  }
  for (let index = inner.length - 1; index >= 0; index -= 1) {
    shape.lineTo(inner[index]!.x, -inner[index]!.z)
  }
  shape.closePath()
  return shape
}

function applyWorldScaleUvs(geometry: THREE.BufferGeometry) {
  const position = geometry.getAttribute('position') as THREE.BufferAttribute | undefined
  if (!position) return
  const normal = geometry.getAttribute('normal') as THREE.BufferAttribute | undefined
  const uv = new Float32Array(position.count * 2)

  for (let index = 0; index < position.count; index += 1) {
    const x = position.getX(index)
    const y = position.getY(index)
    const z = position.getZ(index)
    const nx = Math.abs(normal?.getX(index) ?? 0)
    const ny = Math.abs(normal?.getY(index) ?? 0)
    const nz = Math.abs(normal?.getZ(index) ?? 0)
    const offset = index * 2

    if (ny >= nx && ny >= nz) {
      uv[offset] = x
      uv[offset + 1] = z
    } else if (nz >= nx) {
      uv[offset] = x
      uv[offset + 1] = y
    } else {
      uv[offset] = z
      uv[offset + 1] = y
    }
  }

  geometry.setAttribute('uv', new THREE.BufferAttribute(uv, 2))
}

function buildTrimSliceGeometry(
  outer: Point2[],
  inner: Point2[],
  extrudeHeight: number,
  translateY: number,
  slope = 0,
  slopeStart = 0,
) {
  const shape = buildPlanPolygon(outer, inner)
  if (!shape) return null
  const geometry = new THREE.ExtrudeGeometry(shape, {
    depth: extrudeHeight,
    bevelEnabled: false,
    steps: 1,
    curveSegments: 1,
  })
  geometry.rotateX(-Math.PI / 2)
  geometry.translate(0, translateY, 0)
  if (slope !== 0) {
    const positions = geometry.getAttribute('position')
    for (let i = 0; i < positions.count; i++)
      positions.setY(i, positions.getY(i) + (positions.getX(i) - slopeStart) * slope)
  }
  geometry.computeVertexNormals()
  applyWorldScaleUvs(geometry)
  return geometry
}

function mergeGeometries(geometries: THREE.BufferGeometry[]) {
  if (geometries.length === 0) return null
  const merged = mergeBufferGeometries(geometries, false)
  if (merged) return merged
  return null
}

export function buildTrimGeometry(
  node: WallNode,
  side: WallSide,
  trim: WallTrimConfig,
  kind: TrimKind,
  childrenNodes: OpeningLike[],
  levelData: WallTreatmentLevelData,
  nodes: Readonly<Record<string, AnyNode>> = { [node.id]: node },
  top: WallTopLine = resolveWallTopLine(node, node.height ?? 2.5, 0),
  band?: readonly [number, number],
) {
  const height = trim.height
  const minWallHeight = lowestWallTop(top)

  const chairRailOffsetY = trim.offsetY ?? WALL_CHAIR_RAIL_DEFAULT.offsetY ?? 0.9
  const requiredWallHeight = kind === 'chairRail' ? chairRailOffsetY + height : height
  if (minWallHeight < requiredWallHeight - EPS) {
    return null
  }

  const yBottom =
    kind === 'chairRail' ? Math.max(0, Math.min(minWallHeight - height, chairRailOffsetY)) : 0

  const faceOffset =
    getWallLocalFaceZ(node, resolveTreatmentSideSign(node, side) > 0 ? 'a' : 'b') *
    resolveTreatmentSideSign(node, side)
  const inner = buildMiteredSidePolyline(node, levelData, side, faceOffset)
  if (inner.length < 2) return null

  const wallLength = Math.hypot(node.end[0] - node.start[0], node.end[1] - node.start[1])
  if (wallLength < EPS) return null
  const support = kind === 'skirting' ? levelData.supports?.get(node.id) : undefined
  const bases = support?.faceDatum[resolveTreatmentSideSign(node, side) > 0 ? 'a' : 'b'] ?? [
    { start: 0, end: 1, elevation: yBottom },
  ]
  const stationX = (t: number) => {
    if (!isCurvedWall(node)) return t * wallLength
    const frame = getWallCurveFrameAt(node, t)
    return wallToLocalTransform(node)(frame.point.x, frame.point.y).x
  }
  const face = resolveTreatmentSideSign(node, side) > 0 ? 'a' : 'b'
  const faceScript = kind === 'skirting' ? node.finishScripts?.[face] : undefined
  const floorGaps =
    kind === 'skirting' ? skirtingFloorOpeningRanges(node, face, levelData.voids) : []
  // Where the trim runs: along each floor under the wall, or under each piece of the wall's top.
  const stretches: { from: number; to: number; bottom: number; slope: number }[] =
    kind === 'crown'
      ? top.slice(1).map((end, i) => {
          const start = top[i]!
          const [from, to] = [start.t * wallLength, end.t * wallLength]
          return {
            from,
            to,
            bottom: start.height - height,
            slope: (end.height - start.height) / (to - from),
          }
        })
      : bases.map((base) => {
          const [from, to] = [stationX(base.start), stationX(base.end)]
          return {
            from,
            to,
            bottom: support ? base.elevation - support.elevation : yBottom,
            slope:
              base.endElevation === undefined
                ? 0
                : (base.endElevation - base.elevation) / (to - from),
          }
        })
  const bounds = wallTrimRanges(trim, side, wallLength)
  const runs = stretches.flatMap(({ from, to, bottom, slope }) => {
    const bounded = bounds.flatMap(([a, b]): [number, number][] => {
      const [start, end] = [Math.max(from, a), Math.min(to, b)]
      return end - start > EPS ? [[start, end]] : []
    })
    const openingRanges = [
      ...(kind === 'crown'
        ? trimOpeningRanges(node, face, childrenNodes, bottom - slope * from, height, slope, nodes)
        : trimOpeningRanges(node, face, childrenNodes, bottom, height, 0, nodes)),
      ...floorGaps,
    ]
    if (support)
      for (const child of childrenNodes) {
        for (const run of wallDoorStepRuns(node, child, support.faceDatum, support.elevation))
          if (run.bottom < bottom + height && run.top > bottom)
            openingRanges.push([run.start, run.end])
      }
    const scripted = faceScript
      ? wallFaceScriptSkirtingGap(
          faceScript,
          bottom + height - (support ? wallFaceBaseOffset(support, face) : 0),
        )
      : null
    if (scripted) openingRanges.push(scripted)
    return subtractOpeningRanges(bounded, openingRanges).map(([start, end]) => ({
      start,
      end,
      bottom,
      slopeStart: from,
      slope,
    }))
  })
  if (runs.length === 0) return null

  const slices: THREE.BufferGeometry[] = []
  const profile = resolveTrimProfile(kind, trim)
  if (!profile) return null
  const sliceHeight = height / profile.samples

  for (const { start: runStart, end: runEnd, bottom, slope, slopeStart } of runs) {
    const clipStart = runStart > EPS ? runStart : undefined
    const clipEnd = runEnd < wallLength - EPS ? runEnd : undefined
    const innerRun = clipPolyline(inner, clipStart, clipEnd)
    if (innerRun.length < 2) continue
    for (let index = 0; index < profile.samples; index += 1) {
      const t = (index + 0.5) / profile.samples
      const proud = Math.max(MIN_SLICE_PROUD, trim.proud * profile.proudAt(t))
      const outerRun = buildMiteredSidePolyline(node, levelData, side, faceOffset + proud)
      const outerClipped = clipPolyline(outerRun, clipStart, clipEnd)
      if (outerClipped.length < 2) continue
      const slice = buildTrimSliceGeometry(
        outerClipped,
        innerRun,
        sliceHeight,
        bottom + index * sliceHeight,
        slope,
        slopeStart,
      )
      if (!slice) continue
      if (!band) slices.push(slice)
      else {
        const clipped = wallBand(slice, band)
        slice.dispose()
        if (clipped.getAttribute('position')?.count) slices.push(clipped)
        else clipped.dispose()
      }
    }
  }

  if (slices.length === 0) return null
  const merged = mergeGeometries(slices)
  for (const slice of slices) slice.dispose()
  return merged
}

export function* trimSolids(
  node: WallNode,
  children: AnyNode[],
  data: WallTreatmentLevelData,
  nodes: Readonly<Record<string, AnyNode>>,
  top?: WallTopLine,
  band?: readonly [number, number],
) {
  for (const kind of ['skirting', 'crown', 'chairRail'] as const) {
    const trim = { ...TRIM_KIND_CONFIG[kind].defaultConfig, ...node[kind] }
    if (!trim.enabled) continue
    for (const side of getWallTrimFaces(trim.sides)) {
      const geometry = buildTrimGeometry(
        node,
        side,
        trim,
        kind,
        children as OpeningLike[],
        data,
        nodes,
        top,
        band,
      )
      if (geometry) yield { slotId: getWallTrimSlotId(side, kind), geometry }
    }
  }
}
