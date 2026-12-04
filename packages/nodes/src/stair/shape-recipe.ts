import {
  computeSegmentTransforms,
  rotateXZ,
  type StairNode,
  type StairSegmentNode,
  stairArcSliceCount,
} from '@pascal-app/core'
import * as THREE from 'three'
import { stairBufferGeometry } from './buffer-geometry'

const STAIR_TREAD_MATERIAL_INDEX = 0
const STAIR_SIDE_MATERIAL_INDEX = 1
type StairRailPathSide = 'left' | 'right' | 'front'

type StairRailSidePath = {
  side: StairRailPathSide
  points: [number, number, number][]
}

type StairSegmentRailPath = {
  layout: StairRailLayout
  sidePaths: StairRailSidePath[]
  connectFromPrevious: boolean
}

type StairRailLayout = {
  center: [number, number]
  elevation: number
  rotation: number
  segment: StairSegmentNode
}

type LandingChainNextStair = {
  nextStairLayout?: StairRailLayout
  isTerminalLandingBeforeStair: boolean
}

export function buildCurvedStepGeometry(
  innerRadius: number,
  outerRadius: number,
  startAngle: number,
  authoredEndAngle: number,
  height: number,
  bottomDelta = 0,
  surfaceRole: 'body' | 'tread' | 'mixed' = 'mixed',
) {
  const clampedHeight = Math.max(height, Number.EPSILON)
  const y0 = 0
  const y1 = clampedHeight
  const endAngle =
    startAngle +
    Math.sign(authoredEndAngle - startAngle || 1) *
      Math.min(Math.abs(authoredEndAngle - startAngle), Math.PI * 2)
  const sweepAngle = endAngle - startAngle
  const sweepDirection = Math.sign(sweepAngle) || 1
  const segmentCount = stairArcSliceCount(innerRadius, outerRadius, sweepAngle)

  const positions: number[] = []
  const normals: number[] = []
  const uvs: number[] = []
  const triangleMaterialIndices: number[] = []

  const pointOnArc = (radius: number, angle: number, y: number) =>
    new THREE.Vector3(Math.cos(angle) * radius, y, Math.sin(angle) * radius)

  const pushUv = (point: THREE.Vector3, normal: THREE.Vector3) => {
    if (normal.y > 0.999999) {
      uvs.push(point.x, point.z)
    } else if (normal.y < -0.000001) {
      // Each faceted underside triangle has its own physical plane.
      const u = new THREE.Vector3(1, 0, 0).addScaledVector(normal, -normal.x).normalize()
      const v = new THREE.Vector3().crossVectors(normal, u).normalize()
      uvs.push(point.dot(u), point.dot(v))
    } else {
      const u = new THREE.Vector3(normal.z, 0, -normal.x).normalize()
      uvs.push(point.dot(u), point.y)
    }
  }

  const pushTriangle = (
    a: THREE.Vector3,
    b: THREE.Vector3,
    c: THREE.Vector3,
    normal: THREE.Vector3,
    materialIndex: number,
  ) => {
    const edgeAB = b.clone().sub(a)
    const edgeAC = c.clone().sub(a)
    const faceNormal = edgeAB.cross(edgeAC)
    const ordered = faceNormal.dot(normal) >= 0 ? [a, b, c] : [a, c, b]
    for (const point of ordered) {
      positions.push(point.x, point.y, point.z)
      const shadingNormal =
        normal.y < 0
          ? faceNormal.normalize().multiplyScalar(faceNormal.dot(normal) < 0 ? -1 : 1)
          : normal
      normals.push(shadingNormal.x, shadingNormal.y, shadingNormal.z)
      pushUv(point, shadingNormal)
    }
    triangleMaterialIndices.push(
      surfaceRole === 'mixed'
        ? materialIndex
        : surfaceRole === 'tread'
          ? STAIR_TREAD_MATERIAL_INDEX
          : STAIR_SIDE_MATERIAL_INDEX,
    )
  }

  const pushQuad = (
    a: THREE.Vector3,
    b: THREE.Vector3,
    c: THREE.Vector3,
    d: THREE.Vector3,
    normal: THREE.Vector3,
    materialIndex: number,
  ) => {
    pushTriangle(a, b, c, normal, materialIndex)
    pushTriangle(a, c, d, normal, materialIndex)
  }

  const upNormal = new THREE.Vector3(0, 1, 0)
  const downNormal = new THREE.Vector3(0, -1, 0)

  for (let index = 0; index < segmentCount; index++) {
    const t0 = index / segmentCount
    const t1 = (index + 1) / segmentCount
    const segStart = startAngle + sweepAngle * t0
    const segEnd = startAngle + sweepAngle * t1
    const midAngle = (segStart + segEnd) / 2

    const innerStartBottom = pointOnArc(innerRadius, segStart, y0 + bottomDelta * t0)
    const innerEndBottom = pointOnArc(innerRadius, segEnd, y0 + bottomDelta * t1)
    const outerStartBottom = pointOnArc(outerRadius, segStart, y0 + bottomDelta * t0)
    const outerEndBottom = pointOnArc(outerRadius, segEnd, y0 + bottomDelta * t1)
    const innerStartTop = pointOnArc(innerRadius, segStart, y1)
    const innerEndTop = pointOnArc(innerRadius, segEnd, y1)
    const outerStartTop = pointOnArc(outerRadius, segStart, y1)
    const outerEndTop = pointOnArc(outerRadius, segEnd, y1)

    const outerNormal = new THREE.Vector3(Math.cos(midAngle), 0, Math.sin(midAngle)).normalize()
    const innerNormal = new THREE.Vector3(-Math.cos(midAngle), 0, -Math.sin(midAngle)).normalize()

    pushQuad(
      innerStartTop,
      outerStartTop,
      outerEndTop,
      innerEndTop,
      upNormal,
      STAIR_TREAD_MATERIAL_INDEX,
    )
    pushQuad(
      innerStartBottom,
      innerEndBottom,
      outerEndBottom,
      outerStartBottom,
      downNormal,
      STAIR_SIDE_MATERIAL_INDEX,
    )
    pushQuad(
      innerStartBottom,
      innerStartTop,
      innerEndTop,
      innerEndBottom,
      innerNormal,
      STAIR_SIDE_MATERIAL_INDEX,
    )
    pushQuad(
      outerStartBottom,
      outerEndBottom,
      outerEndTop,
      outerStartTop,
      outerNormal,
      STAIR_SIDE_MATERIAL_INDEX,
    )
  }

  const startInnerBottom = pointOnArc(innerRadius, startAngle, y0)
  const startOuterBottom = pointOnArc(outerRadius, startAngle, y0)
  const startInnerTop = pointOnArc(innerRadius, startAngle, y1)
  const startOuterTop = pointOnArc(outerRadius, startAngle, y1)
  const endInnerBottom = pointOnArc(innerRadius, endAngle, y0 + bottomDelta)
  const endOuterBottom = pointOnArc(outerRadius, endAngle, y0 + bottomDelta)
  const endInnerTop = pointOnArc(innerRadius, endAngle, y1)
  const endOuterTop = pointOnArc(outerRadius, endAngle, y1)
  const startNormal = new THREE.Vector3(
    sweepDirection * Math.sin(startAngle),
    0,
    -sweepDirection * Math.cos(startAngle),
  ).normalize()
  const endNormal = new THREE.Vector3(
    -sweepDirection * Math.sin(endAngle),
    0,
    sweepDirection * Math.cos(endAngle),
  ).normalize()

  pushQuad(
    startInnerBottom,
    startOuterBottom,
    startOuterTop,
    startInnerTop,
    startNormal,
    STAIR_SIDE_MATERIAL_INDEX,
  )
  pushQuad(
    endInnerBottom,
    endInnerTop,
    endOuterTop,
    endOuterBottom,
    endNormal,
    STAIR_SIDE_MATERIAL_INDEX,
  )

  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3))
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2))
  geometry.clearGroups()

  let currentMaterial = triangleMaterialIndices[0]
  let groupStart = 0

  for (let triangleIndex = 1; triangleIndex < triangleMaterialIndices.length; triangleIndex++) {
    const materialIndex = triangleMaterialIndices[triangleIndex]
    if (materialIndex === currentMaterial) continue

    geometry.addGroup(groupStart * 3, (triangleIndex - groupStart) * 3, currentMaterial)
    groupStart = triangleIndex
    currentMaterial = materialIndex
  }

  if (triangleMaterialIndices.length > 0) {
    geometry.addGroup(
      groupStart * 3,
      (triangleMaterialIndices.length - groupStart) * 3,
      currentMaterial ?? STAIR_SIDE_MATERIAL_INDEX,
    )
  }
  geometry.setAttribute('uv2', new THREE.Float32BufferAttribute(uvs.slice(), 2))
  geometry.computeVertexNormals()
  return stairBufferGeometry(geometry)
}

export function buildStairRailPaths(
  segments: StairSegmentNode[],
  railingMode: StairNode['railingMode'],
): StairSegmentRailPath[] {
  if (!segments.length || railingMode === 'none') return []

  const layouts = computeStairRailLayouts(segments)
  const landingInset = 0.08

  if (railingMode === 'both') {
    const isStraightLineDoubleLandingLayout =
      layouts.length === 4 &&
      layouts[0]?.segment.segmentType === 'stair' &&
      layouts[1]?.segment.segmentType === 'landing' &&
      layouts[2]?.segment.segmentType === 'stair' &&
      layouts[2]?.segment.attachmentSide === 'front' &&
      layouts[3]?.segment.segmentType === 'landing' &&
      layouts[3]?.segment.attachmentSide === 'front'

    return layouts.map((layout, index) => {
      const previousLayout = index > 0 ? layouts[index - 1] : undefined
      const nextLayout = layouts[index + 1]
      const { nextStairLayout, isTerminalLandingBeforeStair } = resolveLandingChainNextStair(
        layouts,
        index,
      )
      const hideLandingRailing =
        layout.segment.segmentType === 'landing' &&
        previousLayout?.segment.segmentType === 'stair' &&
        nextLayout?.segment.segmentType === 'stair'
      const visualTurnSide =
        isTerminalLandingBeforeStair && nextStairLayout?.segment.attachmentSide
          ? nextStairLayout.segment.attachmentSide
          : nextLayout?.segment.attachmentSide
      const sideCandidates =
        isTerminalLandingBeforeStair && layout.segment.segmentType === 'landing'
          ? visualTurnSide === 'left'
            ? (['front', 'right'] as const)
            : visualTurnSide === 'right'
              ? (['front', 'left'] as const)
              : (['left', 'right'] as const)
          : hideLandingRailing
            ? visualTurnSide === 'left'
              ? (['front', 'right'] as const)
              : visualTurnSide === 'right'
                ? (['front', 'left'] as const)
                : (['left', 'right'] as const)
            : layout.segment.segmentType === 'landing'
              ? nextLayout?.segment.segmentType === 'landing' && visualTurnSide === 'left'
                ? (['front', 'right'] as const)
                : nextLayout?.segment.segmentType === 'landing' && visualTurnSide === 'right'
                  ? (['front', 'left'] as const)
                  : visualTurnSide === 'left'
                    ? (['right'] as const)
                    : visualTurnSide === 'right'
                      ? (['left'] as const)
                      : (['left', 'right'] as const)
              : (['left', 'right'] as const)

      return {
        layout,
        sidePaths:
          isStraightLineDoubleLandingLayout && index === 1
            ? (['left', 'right'] as const).map((side) =>
                buildSegmentRailPath(layouts, index, side, landingInset),
              )
            : sideCandidates.map((side) =>
                buildSegmentRailPath(layouts, index, side, landingInset),
              ),
        connectFromPrevious:
          index > 0 &&
          !(
            previousLayout?.segment.segmentType === 'landing' &&
            layout.segment.segmentType === 'landing'
          ),
      }
    })
  }

  const isStraightLineDoubleLandingLayout =
    layouts.length === 4 &&
    layouts[0]?.segment.segmentType === 'stair' &&
    layouts[1]?.segment.segmentType === 'landing' &&
    layouts[2]?.segment.segmentType === 'stair' &&
    layouts[2]?.segment.attachmentSide === 'front' &&
    layouts[3]?.segment.segmentType === 'landing' &&
    layouts[3]?.segment.attachmentSide === 'front'

  return layouts.map((layout, index) => {
    const previousLayout = index > 0 ? layouts[index - 1] : undefined
    const nextLayout = layouts[index + 1]
    const { nextStairLayout, isTerminalLandingBeforeStair } = resolveLandingChainNextStair(
      layouts,
      index,
    )
    const isMiddleLandingBetweenFlights =
      layout.segment.segmentType === 'landing' &&
      previousLayout?.segment.segmentType === 'stair' &&
      nextLayout?.segment.segmentType === 'stair'
    const nextAttachmentSide = nextLayout?.segment.attachmentSide
    const terminalNextAttachmentSide = nextStairLayout?.segment.attachmentSide
    const suppressMiddleLandingOnPreferredTurnSide =
      isMiddleLandingBetweenFlights &&
      nextAttachmentSide != null &&
      nextAttachmentSide !== 'front' &&
      nextAttachmentSide === railingMode
    const suppressLandingRailing =
      (layout.segment.segmentType === 'landing' &&
        nextLayout?.segment.segmentType === 'landing' &&
        nextAttachmentSide === railingMode) ||
      suppressMiddleLandingOnPreferredTurnSide
    const landingContinuesOnPreferredSide =
      layout.segment.segmentType === 'landing'
        ? nextAttachmentSide == null ||
          nextAttachmentSide === 'front' ||
          nextAttachmentSide === railingMode
        : true

    const sideCandidates = suppressLandingRailing
      ? ([] as StairRailPathSide[])
      : layout.segment.segmentType !== 'landing'
        ? [railingMode]
        : isTerminalLandingBeforeStair
          ? railingMode === 'left'
            ? terminalNextAttachmentSide === 'right'
              ? (['front', 'left'] as const)
              : terminalNextAttachmentSide === 'front' || terminalNextAttachmentSide == null
                ? (['left'] as const)
                : ([] as StairRailPathSide[])
            : railingMode === 'right'
              ? terminalNextAttachmentSide === 'left'
                ? (['front', 'right'] as const)
                : terminalNextAttachmentSide === 'front' || terminalNextAttachmentSide == null
                  ? (['right'] as const)
                  : ([] as StairRailPathSide[])
              : [railingMode]
          : isStraightLineDoubleLandingLayout
            ? [railingMode]
            : isMiddleLandingBetweenFlights && railingMode === 'left'
              ? nextAttachmentSide === 'right'
                ? (['front', 'left'] as const)
                : (['left'] as const)
              : isMiddleLandingBetweenFlights && railingMode === 'right'
                ? nextAttachmentSide === 'left'
                  ? (['front', 'right'] as const)
                  : (['right'] as const)
                : nextLayout?.segment.segmentType === 'landing' &&
                    nextAttachmentSide != null &&
                    nextAttachmentSide !== 'front' &&
                    nextAttachmentSide !== railingMode
                  ? (['front', railingMode] as StairRailPathSide[])
                  : [railingMode]

    return {
      layout,
      sidePaths: sideCandidates.map((side) =>
        buildSegmentRailPath(layouts, index, side, landingInset),
      ),
      connectFromPrevious:
        index > 0 &&
        !suppressLandingRailing &&
        sideCandidates.length > 0 &&
        (layout.segment.segmentType === 'landing' ? landingContinuesOnPreferredSide : true),
    }
  })
}

function resolveLandingChainNextStair(
  layouts: StairRailLayout[],
  index: number,
): LandingChainNextStair {
  const layout = layouts[index]
  if (layout?.segment.segmentType !== 'landing') {
    return { isTerminalLandingBeforeStair: false }
  }

  let cursor = index
  while (cursor + 1 < layouts.length && layouts[cursor + 1]?.segment.segmentType === 'landing') {
    cursor += 1
  }

  const nextStairLayout =
    cursor + 1 < layouts.length && layouts[cursor + 1]?.segment.segmentType === 'stair'
      ? layouts[cursor + 1]
      : undefined

  return {
    nextStairLayout,
    isTerminalLandingBeforeStair: Boolean(nextStairLayout) && cursor === index,
  }
}

function computeStairRailLayouts(segments: StairSegmentNode[]): StairRailLayout[] {
  const transforms = computeSegmentTransforms(segments)
  return segments.map((segment, index) => {
    const transform = transforms[index]!
    const [centerOffsetX, centerOffsetZ] = rotateXZ(0, segment.length / 2, transform.rotation)
    return {
      center: [transform.position[0] + centerOffsetX, transform.position[2] + centerOffsetZ],
      elevation: transform.position[1],
      rotation: transform.rotation,
      segment,
    }
  })
}

function buildSegmentRailPath(
  layouts: StairRailLayout[],
  layoutIndex: number,
  side: StairRailPathSide,
  landingInset: number,
): StairRailSidePath {
  const layout = layouts[layoutIndex]!
  const segment = layout.segment
  const previousLayout = layoutIndex > 0 ? layouts[layoutIndex - 1] : undefined
  const nextLayout = layoutIndex >= 0 ? layouts[layoutIndex + 1] : undefined
  const steps = Math.max(1, segment.segmentType === 'landing' ? 1 : segment.stepCount)
  const stepDepth = segment.length / steps
  const stepHeight = segment.segmentType === 'landing' ? 0 : segment.height / steps
  const flightSideOffset = side === 'left' ? segment.width / 2 - 0.045 : -segment.width / 2 + 0.045
  const flightStartX =
    previousLayout?.segment.segmentType === 'landing'
      ? -segment.length / 2 + landingInset
      : -segment.length / 2
  const flightEndX =
    nextLayout?.segment.segmentType === 'landing'
      ? segment.length / 2 - landingInset
      : segment.length / 2
  const landingFrontX =
    previousLayout?.segment.segmentType === 'stair' &&
    segment.attachmentSide &&
    segment.attachmentSide !== 'front'
      ? -segment.length / 2 + landingInset
      : segment.length / 2 - landingInset

  if (segment.segmentType === 'landing') {
    const backX = -segment.length / 2 + landingInset
    const frontX = segment.length / 2 - landingInset
    const leftZ = segment.width / 2 - landingInset
    const rightZ = -segment.width / 2 + landingInset

    return {
      side,
      points:
        side === 'left'
          ? [
              [backX, 0, leftZ],
              [frontX, 0, leftZ],
            ]
          : side === 'right'
            ? [
                [backX, 0, rightZ],
                [frontX, 0, rightZ],
              ]
            : [
                [landingFrontX, 0, leftZ],
                [landingFrontX, 0, rightZ],
              ],
    }
  }

  return {
    side,
    points: [
      ...(previousLayout?.segment.segmentType === 'landing'
        ? []
        : ([[flightStartX, Math.max(stepHeight, 0), flightSideOffset]] as [
            number,
            number,
            number,
          ][])),
      ...Array.from({ length: steps }).map(
        (_, index) =>
          [
            -segment.length / 2 + stepDepth * index + stepDepth / 2,
            stepHeight * (index + 1),
            flightSideOffset,
          ] as [number, number, number],
      ),
      ...(nextLayout?.segment.segmentType === 'landing'
        ? []
        : ([[flightEndX, segment.height, flightSideOffset]] as [number, number, number][])),
    ],
  }
}

export function toWorldRailPoint(
  layout: StairRailLayout,
  point: [number, number, number],
): [number, number, number] {
  const [localX, localY, localZ] = point
  const [offsetX, offsetZ] = rotateXZ(localZ, localX, layout.rotation)
  return [layout.center[0] + offsetX, layout.elevation + localY, layout.center[1] + offsetZ]
}

export function distance3(a: [number, number, number], b: [number, number, number]) {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
}
