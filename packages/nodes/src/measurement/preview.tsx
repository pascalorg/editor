'use client'

import {
  buildMeasurementAngleArcPoints,
  formatAngleRadians,
  formatAreaLabel,
  formatLinearMeasurement,
  type LinearUnit,
  measurementAngle,
  measurementArea,
  measurementDistance,
  measurementPerimeter,
  sceneRegistry,
  usePascalI18n,
  useScene,
} from '@pascal-app/core'
import {
  clearQuickMeasurementHudSource,
  EDITOR_LAYER,
  localNormalToPreviewFrame,
  localToPreviewFrame,
  type MeasurementAxis,
  type MeasurementAxisSurfaceIntersection,
  type MeasurementDraft,
  type MeasurementPoint,
  type MeasurementSurfaceQuerySession,
  measurementPolygonMidpoints,
  measurementVertexSnapAnchors,
  NO_RAYCAST,
  type PickControls,
  type PickFrame,
  publishQuickMeasurementHudSource,
  resolveQuickMeasurementReport,
  standingMeasurementPlane,
  useEditor,
  useFloorplanRender,
  visibleScene,
} from '@pascal-app/editor'
import {
  MEASUREMENT_ACTIVE_COLOR,
  measurementPolygonLabelAnchor,
  useViewer,
} from '@pascal-app/viewer'
import { resolveFloorplanLabelAngle } from '@pascal-app/viewer/ui'
import { Html } from '@react-three/drei'
import { memo, type RefObject, useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import {
  BufferGeometry,
  DoubleSide,
  Float32BufferAttribute,
  type Group,
  Quaternion,
  Vector3,
} from 'three'
import { MeshBasicNodeMaterial } from 'three/webgpu'
import { useScreenSizedGroup } from '../shared/screen-size'
import { ExtrusionHeight } from './height'

const AXIS_GUIDE_HALF_LENGTH = 20
const AXIS_INTERSECTION_MARKER_RADIUS_PX = 8
const SURFACE_RETICLE_RADIUS_PX = 16
const MAX_DRAFT_DASH_SEGMENTS = 512
const DRAFT_COLOR = MEASUREMENT_ACTIVE_COLOR
const GUIDE_COLORS: Record<MeasurementAxis, string> = {
  x: '#ef4444',
  y: '#22c55e',
  z: '#3b82f6',
}
const RETICLE_PLANE_NORMAL = new Vector3(0, 0, 1)
const RETICLE_NORMAL_POINTS = [new Vector3(0, 0, 0), new Vector3(0, 0, 0.9)]

const AXIS_GUIDE_HALF_LENGTH_PX = 1_200

type Props = PickFrame<MeasurementDraft | null> & PickControls
type DraftProps = { state: MeasurementDraft; height: PickControls['height'] }
function draftGeometry(
  state: MeasurementDraft,
  unit: LinearUnit,
  metricNotation: 'meters' | 'millimeters',
) {
  const { kind, points, stage, vertexDrag, hover } = state
  const livePoints =
    stage === 'collecting' && hover && !vertexDrag ? [...points, hover.point] : points
  const polygon = kind !== 'angle' && kind !== 'distance'
  const midpointHandles =
    polygon && stage === 'collecting' && !vertexDrag ? measurementPolygonMidpoints(points) : []
  const activeEdges: Array<[MeasurementPoint, MeasurementPoint]> = vertexDrag
    ? measurementVertexSnapAnchors(points, vertexDrag.index, polygon).map((neighbor) => [
        neighbor,
        points[vertexDrag.index]!,
      ])
    : []
  const angleArc =
    kind === 'angle' && livePoints.length >= 3
      ? buildMeasurementAngleArcPoints(livePoints[0]!, livePoints[1]!, livePoints[2]!)
      : []
  const center = stage === 'extruding' ? measurementPolygonLabelAnchor(points) : null
  let label: {
    point: MeasurementPoint
    angle: number
    screenUpright: boolean
    text: string
  } | null = null
  if (kind === 'distance' && livePoints.length >= 2) {
    const start = livePoints[0]!
    const end = livePoints[livePoints.length - 1]!
    label = {
      angle: Math.atan2(end[2] - start[2], end[0] - start[0]),
      point: midpoint(start, end),
      screenUpright: false,
      text: formatLinearMeasurement(measurementDistance(start, end), unit, metricNotation),
    }
  } else if (kind === 'angle' && livePoints.length >= 3) {
    const anglePoints = livePoints.slice(0, 3) as [
      MeasurementPoint,
      MeasurementPoint,
      MeasurementPoint,
    ]
    label = {
      angle: 0,
      point: angleArc[Math.floor(angleArc.length / 2)] ?? anglePoints[1],
      screenUpright: true,
      text: formatAngleRadians(measurementAngle(...anglePoints)),
    }
  } else if ((kind === 'area' || kind === 'perimeter') && livePoints.length >= 3) {
    const liveCenter = measurementPolygonLabelAnchor(livePoints)
    if (liveCenter) {
      label = {
        angle: 0,
        point: liveCenter,
        screenUpright: true,
        text:
          kind === 'area'
            ? `A ${formatAreaLabel(measurementArea(livePoints), unit)}`
            : `P ${formatLinearMeasurement(measurementPerimeter(livePoints), unit, metricNotation)}`,
      }
    }
  }
  return { livePoints, midpointHandles, activeEdges, angleArc, center, label }
}

function midpoint(start: MeasurementPoint, end: MeasurementPoint): MeasurementPoint {
  return [(start[0] + end[0]) / 2, (start[1] + end[1]) / 2, (start[2] + end[2]) / 2]
}

export function buildMeasurementDraftLinePositions(
  points: readonly Vector3[],
  dashSize = 0,
  gapSize = 0,
): number[] {
  const positions: number[] = []
  const isFiniteFloat32 = (value: number) => Number.isFinite(Math.fround(value))
  const pushSegment = (start: Vector3, end: Vector3) => {
    const coordinates = [start.x, start.y, start.z, end.x, end.y, end.z]
    if (!coordinates.every(isFiniteFloat32)) return
    positions.push(...coordinates)
  }
  const dashed =
    Number.isFinite(dashSize) &&
    dashSize > 0 &&
    Number.isFinite(gapSize) &&
    gapSize >= 0 &&
    dashSize + gapSize > 0

  for (let index = 0; index < points.length - 1; index++) {
    const start = points[index]!
    const end = points[index + 1]!
    if (
      !isFiniteFloat32(start.x) ||
      !isFiniteFloat32(start.y) ||
      !isFiniteFloat32(start.z) ||
      !isFiniteFloat32(end.x) ||
      !isFiniteFloat32(end.y) ||
      !isFiniteFloat32(end.z)
    ) {
      continue
    }

    const delta = end.clone().sub(start)
    if (delta.lengthSq() <= 1e-18) continue
    if (!dashed) {
      pushSegment(start, end)
      continue
    }

    const length = delta.length()
    if (!Number.isFinite(length) || length <= 1e-9) continue
    const direction = delta.multiplyScalar(1 / length)
    const requestedStride = dashSize + gapSize
    const requestedCount = Math.ceil(length / requestedStride)
    const dashCount = Math.min(requestedCount, MAX_DRAFT_DASH_SEGMENTS)
    const stride = requestedCount > dashCount ? length / dashCount : requestedStride
    const effectiveDashSize = stride * (dashSize / requestedStride)

    for (let dashIndex = 0; dashIndex < dashCount; dashIndex++) {
      const offset = dashIndex * stride
      const segmentEnd = Math.min(offset + effectiveDashSize, length)
      if (segmentEnd <= offset) break
      const from = start.clone().addScaledVector(direction, offset)
      const to = start.clone().addScaledVector(direction, segmentEnd)
      pushSegment(from, to)
    }
  }

  return positions
}

function DraftLine({
  color,
  dashSize = 0,
  gapSize = 0,
  lineWidth = 1,
  opacity = 1,
  points,
}: {
  color: string
  dashSize?: number
  gapSize?: number
  lineWidth?: number
  opacity?: number
  points: readonly Vector3[]
}) {
  const geometry = useMemo(() => {
    const next = new BufferGeometry()
    next.setAttribute(
      'position',
      new Float32BufferAttribute(buildMeasurementDraftLinePositions(points, dashSize, gapSize), 3),
    )
    return next
  }, [dashSize, gapSize, points])

  useEffect(() => () => geometry.dispose(), [geometry])
  if (geometry.getAttribute('position').count < 2) return null

  return (
    <lineSegments
      frustumCulled={false}
      geometry={geometry}
      layers={EDITOR_LAYER}
      raycast={NO_RAYCAST}
      renderOrder={1001}
      userData={{ measurementSurface: false }}
    >
      <lineBasicNodeMaterial
        color={color}
        depthTest={false}
        depthWrite={false}
        linewidth={lineWidth}
        opacity={opacity}
        transparent
      />
    </lineSegments>
  )
}

function AxisSurfaceIntersectionMarker({
  active,
  axis,
  locked,
  normal,
  position,
}: {
  active: boolean
  axis: MeasurementAxis
  locked: boolean
  normal: Vector3
  position: Vector3
}) {
  const emphasis = locked ? 1.35 : active ? 1.16 : 1
  const ref = useRef<Group>(null)
  useScreenSizedGroup(ref, AXIS_INTERSECTION_MARKER_RADIUS_PX * emphasis, 0.002, 0.32)
  const rotation = useMemo(
    () =>
      new Quaternion().setFromUnitVectors(
        RETICLE_PLANE_NORMAL,
        normal.lengthSq() > 1e-12 ? normal.clone().normalize() : RETICLE_PLANE_NORMAL,
      ),
    [normal],
  )
  const materials = useMemo(
    () => ({
      halo: new MeshBasicNodeMaterial({
        color: '#f8fafc',
        depthTest: true,
        depthWrite: false,
        opacity: active ? 0.95 : 0.78,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -2,
        side: DoubleSide,
        transparent: true,
      }),
      target: new MeshBasicNodeMaterial({
        color: GUIDE_COLORS[axis],
        depthTest: true,
        depthWrite: false,
        opacity: active ? 1 : 0.86,
        polygonOffset: true,
        polygonOffsetFactor: -3,
        polygonOffsetUnits: -3,
        side: DoubleSide,
        transparent: true,
      }),
    }),
    [active, axis],
  )

  useEffect(
    () => () => {
      materials.halo.dispose()
      materials.target.dispose()
    },
    [materials],
  )

  return (
    <group
      position={position}
      quaternion={rotation}
      ref={ref}
      userData={{ measurementSurface: false }}
    >
      <mesh layers={EDITOR_LAYER} material={materials.halo} raycast={NO_RAYCAST} renderOrder={1002}>
        <ringGeometry args={[0.48, 1, 40]} />
      </mesh>
      <mesh
        layers={EDITOR_LAYER}
        material={materials.target}
        raycast={NO_RAYCAST}
        renderOrder={1003}
      >
        <ringGeometry args={[0.62, 0.86, 40]} />
      </mesh>
    </group>
  )
}

function SurfaceReticle({
  activeAxis,
  axisDirections,
  normal,
  position,
  snappedAxis,
}: {
  activeAxis: MeasurementAxis | null
  axisDirections: Record<MeasurementAxis, Vector3>
  normal: Vector3
  position: Vector3
  snappedAxis: MeasurementAxis | null
}) {
  const ref = useRef<Group>(null)
  useScreenSizedGroup(ref, SURFACE_RETICLE_RADIUS_PX, 0.002, 0.5)
  const rotation = useMemo(
    () =>
      new Quaternion().setFromUnitVectors(
        RETICLE_PLANE_NORMAL,
        normal.lengthSq() > 1e-12 ? normal.clone().normalize() : RETICLE_PLANE_NORMAL,
      ),
    [normal],
  )
  const counterRotation = useMemo(() => rotation.clone().invert(), [rotation])
  const axisPoints = useMemo(
    () =>
      Object.fromEntries(
        (['x', 'y', 'z'] as const).map((axis) => {
          const direction = axisDirections[axis].clone().normalize().multiplyScalar(0.68)
          return [axis, [direction.clone().negate(), direction]]
        }),
      ) as Record<MeasurementAxis, Vector3[]>,
    [axisDirections],
  )
  const color = snappedAxis ? GUIDE_COLORS[snappedAxis] : DRAFT_COLOR
  const materials = useMemo(
    () => ({
      center: new MeshBasicNodeMaterial({
        color,
        depthTest: false,
        depthWrite: false,
        side: DoubleSide,
      }),
      inner: new MeshBasicNodeMaterial({
        color,
        depthTest: false,
        depthWrite: false,
        opacity: 0.72,
        side: DoubleSide,
        transparent: true,
      }),
      outer: new MeshBasicNodeMaterial({
        color,
        depthTest: false,
        depthWrite: false,
        opacity: 0.95,
        side: DoubleSide,
        transparent: true,
      }),
    }),
    [color],
  )

  useEffect(
    () => () => {
      materials.center.dispose()
      materials.inner.dispose()
      materials.outer.dispose()
    },
    [materials],
  )

  return (
    <group
      position={position}
      quaternion={rotation}
      ref={ref}
      userData={{ measurementSurface: false }}
    >
      <mesh
        layers={EDITOR_LAYER}
        material={materials.outer}
        raycast={NO_RAYCAST}
        renderOrder={1003}
      >
        <ringGeometry args={[0.78, 1, 48]} />
      </mesh>
      <mesh
        layers={EDITOR_LAYER}
        material={materials.inner}
        raycast={NO_RAYCAST}
        renderOrder={1003}
      >
        <ringGeometry args={[0.42, 0.54, 48]} />
      </mesh>
      <mesh
        layers={EDITOR_LAYER}
        material={materials.center}
        raycast={NO_RAYCAST}
        renderOrder={1004}
      >
        <circleGeometry args={[0.12, 24]} />
      </mesh>
      <group quaternion={counterRotation}>
        {(Object.keys(GUIDE_COLORS) as MeasurementAxis[]).map((axis) => (
          <DraftLine
            color={GUIDE_COLORS[axis]}
            key={`measurement-reticle-${axis}`}
            lineWidth={activeAxis === axis ? (snappedAxis === axis ? 3 : 2.25) : 1.1}
            opacity={activeAxis === axis ? 1 : 0.52}
            points={axisPoints[axis]}
          />
        ))}
      </group>
      <DraftLine color={color} lineWidth={1.5} points={RETICLE_NORMAL_POINTS} />
    </group>
  )
}

function DraftLabel({
  position,
  children,
  appearance = 'plate',
  offset = false,
  tone = 'primary',
}: {
  position: Vector3
  children: React.ReactNode
  appearance?: 'plate' | 'outlined'
  offset?: boolean
  tone?: 'primary' | 'secondary' | 'error'
}) {
  return (
    <Html center position={position} style={{ pointerEvents: 'none' }} zIndexRange={[90, 0]}>
      <div
        className={`whitespace-nowrap text-[11px] ${offset ? '-translate-y-4' : ''} ${
          appearance === 'outlined'
            ? 'font-medium text-white'
            : `rounded-full border bg-background/95 px-2.5 py-1 font-mono font-semibold tabular-nums shadow-sm backdrop-blur ${
                tone === 'error'
                  ? 'border-red-700/70 text-red-700 dark:border-red-400/70 dark:text-red-400'
                  : tone === 'secondary'
                    ? 'border-border/50 text-muted-foreground'
                    : 'border-indigo-400/70 text-foreground'
              }`
        }`}
        style={
          appearance === 'outlined'
            ? {
                textShadow: `-1px -1px 0 ${DRAFT_COLOR}, 1px -1px 0 ${DRAFT_COLOR}, -1px 1px 0 ${DRAFT_COLOR}, 1px 1px 0 ${DRAFT_COLOR}`,
              }
            : undefined
        }
      >
        {children}
      </div>
    </Html>
  )
}

export function measurementPreviewState({
  draft,
  hover,
  view,
  guide,
}: PickFrame<MeasurementDraft | null>): MeasurementDraft | null {
  const state = draft?.state
  if (!state) return null
  return { ...state, hover, hoverOwner: hover ? view : null, axisGuide: guide }
}

export function CanvasMeasurementPreview(props: Props & { query: MeasurementSurfaceQuerySession }) {
  if (props.inspect) return <CanvasInspection inspect={props.inspect} />
  const state = measurementPreviewState(props)
  if (!state) return null
  return <CanvasDraft state={state} height={props.height} surfaceQuery={props.query} />
}
function CanvasDraft({
  state,
  height,
  surfaceQuery,
}: DraftProps & { surfaceQuery: MeasurementSurfaceQuerySession }) {
  const split = useEditor(visibleScene) === 'split'
  const levelId = useViewer((s) => s.selection.levelId)
  const buildingId = useViewer((s) => s.selection.buildingId)
  const nodes = useScene((s) => s.nodes)
  const unit = useViewer((state) => state.unit)
  const metricNotation = useViewer((state) => state.metricNotation)
  const axisIntersectionCache = useRef<{
    intersections: MeasurementAxisSurfaceIntersection[]
    key: string
    nodes: object
    timestamp: number
  } | null>(null)
  const draftPointMaterial = useMemo(
    () =>
      new MeshBasicNodeMaterial({
        color: DRAFT_COLOR,
        depthTest: false,
        depthWrite: false,
      }),
    [],
  )
  const draftActivePointMaterial = useMemo(
    () =>
      new MeshBasicNodeMaterial({
        color: '#f8fafc',
        depthTest: false,
        depthWrite: false,
      }),
    [],
  )
  const draftMidpointMaterial = useMemo(
    () =>
      new MeshBasicNodeMaterial({
        color: '#a3e635',
        depthTest: false,
        depthWrite: false,
        opacity: 0.9,
        transparent: true,
      }),
    [],
  )

  useEffect(
    () => () => {
      draftPointMaterial.dispose()
      draftActivePointMaterial.dispose()
      draftMidpointMaterial.dispose()
    },
    [draftActivePointMaterial, draftMidpointMaterial, draftPointMaterial],
  )

  const preview = useMemo(() => {
    const {
      points,
      hover,
      hoverOwner,
      stage,
      axisGuide,
      vertexDrag,
      baseNormal,
      extrusionHeight,
      levelId: capturedLevelId,
    } = state
    if (capturedLevelId && capturedLevelId !== levelId) return null
    const previewLevelId = capturedLevelId ?? levelId
    const levelObject = previewLevelId ? sceneRegistry.nodes.get(previewLevelId) : null
    if (!levelObject) return null
    const buildingObject = buildingId ? (sceneRegistry.nodes.get(buildingId) ?? null) : null
    levelObject.updateWorldMatrix(true, false)
    buildingObject?.updateWorldMatrix(true, false)

    const {
      livePoints,
      angleArc: arc,
      midpointHandles: middles,
      activeEdges: edges,
      label: metric,
      center,
    } = draftGeometry(state, unit, metricNotation)
    const world = (point: MeasurementPoint) =>
      localToPreviewFrame(levelObject, buildingObject, point)
    const worldPoints = livePoints.map(world)
    const worldBase = points.map(world)
    const angleArc = arc.map(world)
    const midpointHandles = middles.map(({ edgeIndex, point }) => ({
      edgeIndex,
      position: world(point),
    }))
    const activeEdges = edges.map(([a, b]) => [world(a), world(b)] as const)
    const label = metric ? { position: world(metric.point), text: metric.text } : null
    const extrusionControlPosition = center ? world(center) : null
    const closedBase = worldBase.length >= 3 ? [...worldBase, worldBase[0]!] : worldBase
    const normal = baseNormal ? new Vector3(...baseNormal) : null
    const topPoints =
      normal && stage !== 'collecting'
        ? points.map((point) =>
            localToPreviewFrame(levelObject, buildingObject, [
              point[0] + normal.x * extrusionHeight,
              point[1] + normal.y * extrusionHeight,
              point[2] + normal.z * extrusionHeight,
            ]),
          )
        : []
    const closedTop = topPoints.length >= 3 ? [...topPoints, topPoints[0]!] : topPoints
    const verticals = worldBase.map((point, index) => [point, topPoints[index]!] as const)
    const guide = axisGuide
      ? {
          ...axisGuide,
          fromWorld: localToPreviewFrame(levelObject, buildingObject, axisGuide.from),
          toWorld: localToPreviewFrame(levelObject, buildingObject, axisGuide.to),
        }
      : null
    const guideAnchor =
      vertexDrag && axisGuide
        ? axisGuide.from
        : (points.at(-1) ?? (hoverOwner === '3d' ? hover?.point : undefined))
    let axisSurfaceIntersections: Array<{
      axis: MeasurementAxis
      normal: Vector3
      position: Vector3
    }> = []
    if (guideAnchor) {
      const cacheKey = `${sceneRegistry.revision}:${previewLevelId}:${guideAnchor.join(':')}:${levelObject.matrixWorld.elements
        .map((value) => value.toFixed(5))
        .join(':')}`
      const now = performance.now()
      if (
        !axisIntersectionCache.current ||
        axisIntersectionCache.current.nodes !== nodes ||
        axisIntersectionCache.current.key !== cacheKey ||
        now - axisIntersectionCache.current.timestamp > 250
      ) {
        axisIntersectionCache.current = {
          intersections: surfaceQuery.collectAxisIntersections({
            levelObject,
            anchor: guideAnchor,
            maxDistance: AXIS_GUIDE_HALF_LENGTH,
          }),
          nodes,
          key: cacheKey,
          timestamp: now,
        }
      }
      axisSurfaceIntersections = axisIntersectionCache.current.intersections.map(
        ({ axis, normal: intersectionNormal, point }) => ({
          axis,
          normal: localNormalToPreviewFrame(levelObject, buildingObject, intersectionNormal),
          position: localToPreviewFrame(levelObject, buildingObject, point),
        }),
      )
    }
    const axisTriad = guideAnchor
      ? (['x', 'y', 'z'] as const).map((axis) => {
          const axisIndex = axis === 'x' ? 0 : axis === 'y' ? 1 : 2
          const from: MeasurementPoint = [...guideAnchor]
          const to: MeasurementPoint = [...guideAnchor]
          from[axisIndex] -= AXIS_GUIDE_HALF_LENGTH
          to[axisIndex] += AXIS_GUIDE_HALF_LENGTH
          return {
            axis,
            fromWorld: localToPreviewFrame(levelObject, buildingObject, from),
            toWorld: localToPreviewFrame(levelObject, buildingObject, to),
          }
        })
      : []
    const reticle =
      hover && hoverOwner === '3d'
        ? {
            axisDirections: {
              x: localNormalToPreviewFrame(levelObject, buildingObject, [1, 0, 0]),
              y: localNormalToPreviewFrame(levelObject, buildingObject, [0, 1, 0]),
              z: localNormalToPreviewFrame(levelObject, buildingObject, [0, 0, 1]),
            },
            normal: localNormalToPreviewFrame(levelObject, buildingObject, hover.normal),
            position: localToPreviewFrame(levelObject, buildingObject, hover.point),
            snappedAxis: axisGuide?.snapped ? axisGuide.axis : null,
          }
        : null

    const errorPosition = worldPoints[worldPoints.length - 1] ?? worldBase[worldBase.length - 1]
    return {
      angleArc,
      closedBase,
      closedTop,
      errorPosition,
      extrusionControlPosition,
      guide,
      axisSurfaceIntersections,
      axisTriad,
      label,
      livePoints,
      activeEdges,
      midpointHandles,
      reticle,
      verticals,
      worldBase,
      worldPoints,
    }
  }, [state, buildingId, levelId, metricNotation, surfaceQuery, unit, nodes])

  const { kind, stage, axisGuide, vertexDrag, error, extrusionHeight } = state
  if (!preview) return null
  const isPolygon = kind === 'area' || kind === 'perimeter' || kind === 'volume'
  const liveClosed =
    isPolygon && preview.worldPoints.length >= 3
      ? [...preview.worldPoints, preview.worldPoints[0]!]
      : preview.worldPoints
  const distanceStrokeColor =
    kind === 'distance' && axisGuide?.snapped ? GUIDE_COLORS[axisGuide.axis] : DRAFT_COLOR

  return (
    <group>
      {preview.axisTriad.map((guide) => {
        const active = axisGuide?.axis === guide.axis
        const locked = active && Boolean(axisGuide?.snapped)
        return (
          <DraftLine
            color={GUIDE_COLORS[guide.axis]}
            dashSize={locked ? 0 : 0.16}
            gapSize={locked ? 0 : 0.07}
            key={`measurement-axis-${guide.axis}`}
            lineWidth={active ? (locked ? 4 : 2.75) : 1.5}
            opacity={active ? (locked ? 1 : 0.92) : 0.48}
            points={[guide.fromWorld, guide.toWorld]}
          />
        )
      })}
      {preview.axisSurfaceIntersections.map(({ axis, normal, position }) => (
        <AxisSurfaceIntersectionMarker
          active={axisGuide?.axis === axis}
          axis={axis}
          key={`measurement-axis-surface-${axis}-${position.toArray().join(':')}`}
          locked={axisGuide?.axis === axis && Boolean(axisGuide.snapped)}
          normal={normal}
          position={position}
        />
      ))}
      {liveClosed.length >= 2 && stage === 'collecting' ? (
        <DraftLine color={distanceStrokeColor} lineWidth={2} opacity={0.95} points={liveClosed} />
      ) : null}
      {preview.angleArc.length >= 2 ? (
        <DraftLine color={DRAFT_COLOR} lineWidth={3} points={preview.angleArc} />
      ) : null}
      {stage !== 'collecting' && preview.closedBase.length >= 2 ? (
        <DraftLine color={DRAFT_COLOR} lineWidth={2} points={preview.closedBase} />
      ) : null}
      {preview.activeEdges.map(([from, to], index) => (
        <DraftLine
          color="#f8fafc"
          key={`measurement-active-edge-${index}`}
          lineWidth={3}
          opacity={0.95}
          points={[from, to]}
        />
      ))}
      {preview.closedTop.length >= 2 && Math.abs(extrusionHeight) > 0 ? (
        <DraftLine color={DRAFT_COLOR} lineWidth={2} points={preview.closedTop} />
      ) : null}
      {Math.abs(extrusionHeight) > 0
        ? preview.verticals.map(([from, to], index) => (
            <DraftLine
              color={DRAFT_COLOR}
              key={`measurement-extrusion-${index}`}
              lineWidth={1.5}
              opacity={0.75}
              points={[from, to]}
            />
          ))
        : null}
      {preview.guide ? (
        <>
          <DraftLine
            color="#f8fafc"
            lineWidth={4.5}
            opacity={preview.guide.snapped ? 0.78 : 0.38}
            points={[preview.guide.fromWorld, preview.guide.toWorld]}
          />
          <DraftLine
            color={GUIDE_COLORS[preview.guide.axis]}
            dashSize={preview.guide.snapped ? 0 : 0.08}
            gapSize={preview.guide.snapped ? 0 : 0.05}
            lineWidth={preview.guide.snapped ? 3 : 2}
            opacity={preview.guide.snapped ? 1 : 0.84}
            points={[preview.guide.fromWorld, preview.guide.toWorld]}
          />
        </>
      ) : null}
      {preview.worldBase.map((point, index) => (
        <mesh
          key={`measurement-point-${index}`}
          layers={EDITOR_LAYER}
          material={vertexDrag?.index === index ? draftActivePointMaterial : draftPointMaterial}
          position={point}
        >
          <sphereGeometry args={[vertexDrag?.index === index ? 0.045 : 0.035, 12, 12]} />
        </mesh>
      ))}
      {preview.midpointHandles.map(({ edgeIndex, position }) => (
        <mesh
          key={`measurement-midpoint-${edgeIndex}`}
          layers={EDITOR_LAYER}
          material={draftMidpointMaterial}
          position={position}
        >
          <sphereGeometry args={[0.022, 12, 12]} />
        </mesh>
      ))}
      {preview.reticle ? (
        <SurfaceReticle
          activeAxis={axisGuide?.axis ?? null}
          axisDirections={preview.reticle.axisDirections}
          normal={preview.reticle.normal}
          position={preview.reticle.position}
          snappedAxis={preview.reticle.snappedAxis}
        />
      ) : null}
      {preview.label ? (
        <DraftLabel
          appearance="outlined"
          offset={kind === 'distance'}
          position={preview.label.position}
        >
          {preview.label.text}
        </DraftLabel>
      ) : null}
      {(!split || state.owner === '3d') && preview.extrusionControlPosition ? (
        <Html
          center
          position={preview.extrusionControlPosition}
          style={{ pointerEvents: 'auto' }}
          zIndexRange={[100, 0]}
        >
          <ExtrusionHeight state={state} height={height} />
        </Html>
      ) : null}
      {error && preview.errorPosition ? (
        <DraftLabel position={preview.errorPosition} tone="error">
          {error}
        </DraftLabel>
      ) : null}
    </group>
  )
}

function FloorplanDraftLabel({
  angle = 0,
  appearance = 'plate',
  background,
  border,
  offsetPx = 0,
  point,
  sceneRotationDeg,
  screenUpright = false,
  text,
  textColor,
  unitsPerPixel,
}: {
  angle?: number
  appearance?: 'plate' | 'outlined'
  background: string
  border: string
  offsetPx?: number
  point: MeasurementPoint
  sceneRotationDeg: number
  screenUpright?: boolean
  text: string
  textColor: string
  unitsPerPixel: number
}) {
  const labelUnitsPerPixel = Math.max(unitsPerPixel, 1e-6)
  const fontSize = labelUnitsPerPixel * (appearance === 'outlined' ? 12 : 10)
  const padX = labelUnitsPerPixel * 6
  const padY = labelUnitsPerPixel * 3
  const plateWidth = text.length * labelUnitsPerPixel * 6.2 + padX * 2
  const plateHeight = fontSize + padY * 2
  const localAngleDeg = resolveFloorplanLabelAngle(angle, sceneRotationDeg, screenUpright)

  return (
    <g
      pointerEvents="none"
      transform={`translate(${point[0]} ${point[2]}) rotate(${localAngleDeg}) translate(0 ${-offsetPx * labelUnitsPerPixel})`}
    >
      {appearance === 'outlined' ? null : (
        <rect
          fill={background}
          height={plateHeight}
          opacity={0.94}
          rx={labelUnitsPerPixel * 4}
          ry={labelUnitsPerPixel * 4}
          stroke={border}
          strokeWidth={labelUnitsPerPixel * 0.7}
          vectorEffect="non-scaling-stroke"
          width={plateWidth}
          x={-plateWidth / 2}
          y={-plateHeight / 2}
        />
      )}
      <text
        dominantBaseline="middle"
        fill={appearance === 'outlined' ? '#ffffff' : textColor}
        fontFamily={
          appearance === 'outlined'
            ? 'system-ui, -apple-system, sans-serif'
            : 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace'
        }
        fontSize={fontSize}
        fontWeight={appearance === 'outlined' ? '500' : '600'}
        paintOrder={appearance === 'outlined' ? 'stroke' : undefined}
        stroke={appearance === 'outlined' ? border : undefined}
        strokeLinecap={appearance === 'outlined' ? 'round' : undefined}
        strokeLinejoin={appearance === 'outlined' ? 'round' : undefined}
        strokeWidth={appearance === 'outlined' ? fontSize * 0.35 : undefined}
        textAnchor="middle"
      >
        {text}
      </text>
    </g>
  )
}

export function MeasurementPreview(props: Props) {
  if (props.inspect) return <PlanInspection inspect={props.inspect} />
  const state = measurementPreviewState(props)
  if (!state) return null
  return <PlanDraft state={state} height={props.height} />
}
function PlanDraft({ state, height }: DraftProps) {
  const split = useEditor(visibleScene) === 'split'
  const i18n = usePascalI18n()
  const { points, hover, hoverOwner, kind, stage, axisGuide, vertexDrag, error } = state
  const unit = useViewer((s) => s.unit)
  const metricNotation = useViewer((s) => s.metricNotation)
  const renderContext = useFloorplanRender()
  const preview = useMemo(() => {
    const { points, hover, kind, stage, axisGuide, vertexDrag } = state
    const { livePoints, angleArc, activeEdges, center, midpointHandles, label } = draftGeometry(
      state,
      unit,
      metricNotation,
    )
    const planPoints = livePoints.map((point) => ({ x: point[0], y: point[2] }))
    const polygonPoints = planPoints.map((point) => `${point.x},${point.y}`).join(' ')
    const angleArcPoints = angleArc.map((point) => `${point[0]},${point[2]}`).join(' ')
    const first = planPoints[0]
    const last = planPoints[planPoints.length - 1]

    let segmentLabel: { angle: number; point: MeasurementPoint; text: string } | null = null
    if (kind !== 'distance' && stage === 'collecting') {
      const segmentEnd = vertexDrag ? points[vertexDrag.index] : hover?.point
      const segmentStart = vertexDrag
        ? (axisGuide?.from ?? points[(vertexDrag.index - 1 + points.length) % points.length])
        : points.at(-1)
      if (segmentStart && segmentEnd && measurementDistance(segmentStart, segmentEnd) > 1e-6) {
        segmentLabel = {
          angle: Math.atan2(segmentEnd[2] - segmentStart[2], segmentEnd[0] - segmentStart[0]),
          point: [
            (segmentStart[0] + segmentEnd[0]) / 2,
            (segmentStart[1] + segmentEnd[1]) / 2,
            (segmentStart[2] + segmentEnd[2]) / 2,
          ],
          text: formatLinearMeasurement(
            measurementDistance(segmentStart, segmentEnd),
            unit,
            metricNotation,
          ),
        }
      }
    }

    return {
      activeEdges,
      angleArcPoints,
      center,
      first,
      label,
      last,
      livePoints,
      midpointHandles: standingMeasurementPlane(state) ? [] : midpointHandles,
      planPoints,
      polygonPoints,
      segmentLabel,
    }
  }, [state, unit, metricNotation])
  const unitsPerPixel = renderContext?.unitsPerPixel ?? 0.01
  const sceneRotationDeg = renderContext?.sceneRotationDeg ?? 0
  const anchorRadius = 4.5 * unitsPerPixel
  const labelFontSize = 12 * unitsPerPixel
  const reticleRadius = 16 * unitsPerPixel
  const reticleInnerRadius = 9 * unitsPerPixel
  const cornerSnap = hover?.semantic?.snapKind === 'endpoint'
  const guideColor = axisGuide?.axis === 'x' ? GUIDE_COLORS.x : GUIDE_COLORS.z
  const reticleColor = axisGuide?.snapped
    ? axisGuide.axis === 'y'
      ? DRAFT_COLOR
      : guideColor
    : hover?.semantic
      ? '#22c55e'
      : DRAFT_COLOR
  const distanceStrokeColor = kind === 'distance' && axisGuide?.snapped ? guideColor : DRAFT_COLOR
  const guideAnchor = vertexDrag && axisGuide ? axisGuide.from : points.at(-1)
  const guideHalfLength = AXIS_GUIDE_HALF_LENGTH_PX * unitsPerPixel
  const labelBackground = renderContext?.palette.measurementLabelBackground ?? '#0f172a'
  const labelText = renderContext?.palette.measurementLabelText ?? '#f8fafc'

  return (
    <g>
      {guideAnchor ? (
        <g pointerEvents="none">
          <line
            stroke={GUIDE_COLORS.x}
            strokeDasharray={axisGuide?.axis === 'x' && axisGuide.snapped ? undefined : '6 5'}
            strokeOpacity={axisGuide?.axis === 'x' ? (axisGuide.snapped ? 1 : 0.8) : 0.28}
            strokeWidth={axisGuide?.axis === 'x' ? (axisGuide.snapped ? 3.5 : 2) : 1}
            vectorEffect="non-scaling-stroke"
            x1={guideAnchor[0] - guideHalfLength}
            x2={guideAnchor[0] + guideHalfLength}
            y1={guideAnchor[2]}
            y2={guideAnchor[2]}
          />
          <line
            stroke={GUIDE_COLORS.z}
            strokeDasharray={axisGuide?.axis === 'z' && axisGuide.snapped ? undefined : '6 5'}
            strokeOpacity={axisGuide?.axis === 'z' ? (axisGuide.snapped ? 1 : 0.8) : 0.28}
            strokeWidth={axisGuide?.axis === 'z' ? (axisGuide.snapped ? 3.5 : 2) : 1}
            vectorEffect="non-scaling-stroke"
            x1={guideAnchor[0]}
            x2={guideAnchor[0]}
            y1={guideAnchor[2] - guideHalfLength}
            y2={guideAnchor[2] + guideHalfLength}
          />
        </g>
      ) : null}
      {kind === 'distance' && preview.planPoints.length >= 2 ? (
        <line
          stroke={distanceStrokeColor}
          strokeLinecap="round"
          strokeWidth={2}
          vectorEffect="non-scaling-stroke"
          x1={preview.planPoints[0]!.x}
          x2={preview.planPoints[preview.planPoints.length - 1]!.x}
          y1={preview.planPoints[0]!.y}
          y2={preview.planPoints[preview.planPoints.length - 1]!.y}
        />
      ) : null}
      {kind === 'angle' && preview.planPoints.length >= 2 ? (
        <>
          <polyline
            fill="none"
            points={preview.polygonPoints}
            stroke={DRAFT_COLOR}
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
            vectorEffect="non-scaling-stroke"
          />
          {preview.angleArcPoints ? (
            <polyline
              fill="none"
              points={preview.angleArcPoints}
              stroke={DRAFT_COLOR}
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={3}
              vectorEffect="non-scaling-stroke"
            />
          ) : null}
        </>
      ) : null}
      {(kind === 'area' || kind === 'perimeter' || kind === 'volume') &&
      preview.planPoints.length >= 2 ? (
        <>
          {kind !== 'perimeter' && preview.planPoints.length >= 3 ? (
            <polygon fill={DRAFT_COLOR} fillOpacity={0.12} points={preview.polygonPoints} />
          ) : null}
          <polyline
            fill="none"
            points={preview.polygonPoints}
            stroke={DRAFT_COLOR}
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
            vectorEffect="non-scaling-stroke"
          />
          {preview.first && preview.last ? (
            <line
              stroke={DRAFT_COLOR}
              strokeDasharray="5 4"
              strokeOpacity={0.65}
              strokeWidth={1.5}
              vectorEffect="non-scaling-stroke"
              x1={preview.last.x}
              x2={preview.first.x}
              y1={preview.last.y}
              y2={preview.first.y}
            />
          ) : null}
        </>
      ) : null}
      {preview.activeEdges.map(([start, end], index) => (
        <line
          key={`measurement-active-edge-${index}`}
          stroke="#f8fafc"
          strokeLinecap="round"
          strokeOpacity={0.95}
          strokeWidth={3}
          vectorEffect="non-scaling-stroke"
          x1={start[0]}
          x2={end[0]}
          y1={start[2]}
          y2={end[2]}
        />
      ))}
      {axisGuide ? (
        <g pointerEvents="none">
          <line
            stroke="#f8fafc"
            strokeOpacity={axisGuide.snapped ? 0.8 : 0.35}
            strokeWidth={4}
            vectorEffect="non-scaling-stroke"
            x1={axisGuide.from[0]}
            x2={axisGuide.to[0]}
            y1={axisGuide.from[2]}
            y2={axisGuide.to[2]}
          />
          <line
            stroke={guideColor}
            strokeDasharray={axisGuide.snapped ? undefined : '5 4'}
            strokeOpacity={axisGuide.snapped ? 1 : 0.72}
            strokeWidth={axisGuide.snapped ? 2.5 : 1.75}
            vectorEffect="non-scaling-stroke"
            x1={axisGuide.from[0]}
            x2={axisGuide.to[0]}
            y1={axisGuide.from[2]}
            y2={axisGuide.to[2]}
          />
          <text
            dominantBaseline="central"
            fill={guideColor}
            fontSize={labelFontSize}
            fontWeight="700"
            textAnchor="middle"
            transform={`rotate(${-sceneRotationDeg} ${axisGuide.to[0]} ${axisGuide.to[2]})`}
            x={axisGuide.to[0]}
            y={axisGuide.to[2] - 24 * unitsPerPixel}
          >
            {axisGuide.proximity
              ? i18n._({
                  id: 'node.measurement.align',
                  message: 'ALIGN {axis}',
                  values: { axis: axisGuide.axis.toUpperCase() },
                })
              : axisGuide.axis.toUpperCase()}
          </text>
          {axisGuide.snapped ? (
            <>
              <circle
                cx={axisGuide.to[0]}
                cy={axisGuide.to[2]}
                fill={labelBackground}
                r={6 * unitsPerPixel}
                stroke={guideColor}
                strokeWidth={3}
                vectorEffect="non-scaling-stroke"
              />
              <circle
                cx={axisGuide.to[0]}
                cy={axisGuide.to[2]}
                fill={guideColor}
                r={2 * unitsPerPixel}
              />
            </>
          ) : null}
          {axisGuide.proximity && axisGuide.snapped ? (
            <circle
              cx={axisGuide.from[0]}
              cy={axisGuide.from[2]}
              fill={labelBackground}
              r={5 * unitsPerPixel}
              stroke={guideColor}
              strokeWidth={2}
              vectorEffect="non-scaling-stroke"
            />
          ) : null}
        </g>
      ) : null}
      {points.map((point, index) => (
        <circle
          cx={point[0]}
          cy={point[2]}
          fill={vertexDrag?.index === index ? '#f8fafc' : DRAFT_COLOR}
          key={`measurement-draft-point-${index}`}
          pointerEvents="none"
          r={vertexDrag?.index === index ? anchorRadius * 1.2 : anchorRadius}
          stroke="white"
          strokeWidth={1}
          vectorEffect="non-scaling-stroke"
        />
      ))}
      {preview.midpointHandles.map(({ edgeIndex, point }) => (
        <circle
          cx={point[0]}
          cy={point[2]}
          fill="#a3e635"
          key={`measurement-draft-midpoint-${edgeIndex}`}
          pointerEvents="none"
          r={3 * unitsPerPixel}
          stroke="white"
          strokeWidth={1}
          vectorEffect="non-scaling-stroke"
        />
      ))}
      {hover && hoverOwner === '2d' ? (
        <g pointerEvents="none">
          {cornerSnap ? (
            <circle
              cx={hover.point[0]}
              cy={hover.point[2]}
              fill="none"
              r={reticleRadius + 6 * unitsPerPixel}
              stroke="#a3e635"
              strokeOpacity={0.9}
              strokeWidth={3}
              vectorEffect="non-scaling-stroke"
            />
          ) : null}
          <circle
            cx={hover.point[0]}
            cy={hover.point[2]}
            fill="none"
            r={reticleRadius}
            stroke={reticleColor}
            strokeWidth={2}
            vectorEffect="non-scaling-stroke"
          />
          <circle
            cx={hover.point[0]}
            cy={hover.point[2]}
            fill="none"
            r={reticleInnerRadius}
            stroke={reticleColor}
            strokeOpacity={0.72}
            strokeWidth={1.5}
            vectorEffect="non-scaling-stroke"
          />
          <line
            stroke={GUIDE_COLORS.x}
            strokeWidth={2}
            vectorEffect="non-scaling-stroke"
            x1={hover.point[0] - reticleInnerRadius}
            x2={hover.point[0] + reticleInnerRadius}
            y1={hover.point[2]}
            y2={hover.point[2]}
          />
          <line
            stroke={GUIDE_COLORS.z}
            strokeWidth={2}
            vectorEffect="non-scaling-stroke"
            x1={hover.point[0]}
            x2={hover.point[0]}
            y1={hover.point[2] - reticleInnerRadius}
            y2={hover.point[2] + reticleInnerRadius}
          />
        </g>
      ) : null}
      {hover && hoverOwner === '2d' && hover.semantic ? (
        <FloorplanDraftLabel
          background={labelBackground}
          border="#22c55e"
          offsetPx={30}
          point={hover.point}
          sceneRotationDeg={sceneRotationDeg}
          screenUpright
          text={`${hover.semantic.label}${
            hover.semantic.length === null
              ? ''
              : ` · ${formatLinearMeasurement(hover.semantic.length, unit, metricNotation)}`
          }`}
          textColor={labelText}
          unitsPerPixel={unitsPerPixel}
        />
      ) : null}
      {preview.label ? (
        <FloorplanDraftLabel
          angle={preview.label.angle}
          appearance="outlined"
          background={labelBackground}
          border={DRAFT_COLOR}
          offsetPx={preview.label.screenUpright ? 0 : 14}
          point={preview.label.point}
          sceneRotationDeg={sceneRotationDeg}
          screenUpright={preview.label.screenUpright}
          text={preview.label.text}
          textColor={labelText}
          unitsPerPixel={unitsPerPixel}
        />
      ) : null}
      {preview.segmentLabel ? (
        <FloorplanDraftLabel
          angle={preview.segmentLabel.angle}
          background={labelBackground}
          border={DRAFT_COLOR}
          offsetPx={12}
          point={preview.segmentLabel.point}
          sceneRotationDeg={sceneRotationDeg}
          text={preview.segmentLabel.text}
          textColor={labelText}
          unitsPerPixel={unitsPerPixel}
        />
      ) : null}
      {error && preview.last ? (
        <FloorplanDraftLabel
          background={labelBackground}
          border="var(--destructive)"
          offsetPx={-16}
          point={[preview.last.x, 0, preview.last.y]}
          sceneRotationDeg={sceneRotationDeg}
          screenUpright
          text={error}
          textColor="var(--destructive)"
          unitsPerPixel={unitsPerPixel}
        />
      ) : null}

      {(!split || state.owner === '2d') && preview.center && (
        <g
          transform={`translate(${preview.center[0]} ${preview.center[2]}) rotate(${-sceneRotationDeg}) scale(${unitsPerPixel})`}
        >
          <foreignObject
            data-measurement-extrusion-control
            height={72}
            width={260}
            overflow="visible"
            pointerEvents="auto"
            x={-130}
            y={-36}
          >
            <ExtrusionHeight state={state} height={height} plan />
          </foreignObject>
        </g>
      )}
    </g>
  )
}

type Inspection = NonNullable<PickControls['inspect']>
function useReport(inspect: Inspection, view: '2d' | '3d') {
  const nodes = useScene((s) => s.nodes)
  const pin = inspect.pinned?.targetNodeId
  const id = inspect.live?.targetNodeId ?? null
  const live = useMemo(() => resolveQuickMeasurementReport(id, nodes), [id, nodes])
  const report = useMemo(
    () => live ?? resolveQuickMeasurementReport(pin ?? null, nodes),
    [live, pin, nodes],
  )
  const pinned = !live || id === pin
  useEffect(() => {
    publishQuickMeasurementHudSource(
      view,
      report ? { report, lensState: pinned ? 'pinned' : 'live' } : null,
    )
  }, [view, pinned, report])
  useEffect(() => () => clearQuickMeasurementHudSource(view), [view])
}
function PlanInspection({ inspect }: { inspect: Inspection }) {
  useReport(inspect, '2d')
  const scale = Math.max(useFloorplanRender()?.unitsPerPixel ?? 0.01, 1e-6)
  const ref = useRef<SVGGElement>(null)
  useLayoutEffect(() => {
    inspect.mark = (hit) => {
      if (!hit) return ref.current?.setAttribute('display', 'none')
      ref.current?.setAttribute('transform', `translate(${hit.point[0]} ${hit.point[2]})`)
      ref.current?.removeAttribute('display')
    }
    inspect.mark(inspect.live)
    return () => {
      inspect.mark = undefined
    }
  }, [inspect])
  const pin = inspect.pinned?.point
  return (
    <g pointerEvents="none">
      {pin && (
        <g transform={`translate(${pin[0]} ${pin[2]})`}>
          <circle
            fill="none"
            r={11 * scale}
            stroke="#0e7490"
            strokeWidth={2.5}
            vectorEffect="non-scaling-stroke"
          />
          <circle r={2.75 * scale} fill="#0e7490" />
        </g>
      )}
      <g ref={ref}>
        <circle
          fill="none"
          r={8 * scale}
          stroke="#0891b2"
          strokeWidth={2}
          vectorEffect="non-scaling-stroke"
        />
      </g>
    </g>
  )
}
function CanvasInspection({ inspect }: { inspect: Inspection }) {
  useReport(inspect, '3d')
  const levelId = useViewer((s) => s.selection.levelId)
  const buildingId = useViewer((s) => s.selection.buildingId)
  const ref = useRef<Group>(null)
  const level = levelId ? sceneRegistry.nodes.get(levelId) : null
  const building = buildingId ? (sceneRegistry.nodes.get(buildingId) ?? null) : null
  useLayoutEffect(() => {
    inspect.mark = (hit) => {
      const marker = ref.current
      if (!marker) return
      marker.visible = !!(level && hit)
      if (!level || !hit) return
      marker.position.copy(localToPreviewFrame(level, building, hit.point))
      marker.quaternion.setFromUnitVectors(
        MARKER_NORMAL,
        localNormalToPreviewFrame(level, building, hit.normal),
      )
    }
    inspect.mark(inspect.live)
    return () => {
      inspect.mark = undefined
    }
  }, [inspect, level, building])
  const pin = inspect.pinned
  return (
    <group>
      {pin && level && (
        <SmartSurfaceMarker
          pinned
          position={localToPreviewFrame(level, building, pin.point)}
          normal={localNormalToPreviewFrame(level, building, pin.normal)}
        />
      )}
      <SmartSurfaceMarker markerRef={ref} pinned={false} />
    </group>
  )
}
const MARKER_NORMAL = new Vector3(0, 0, 1)
const MARKER_ORIGIN = new Vector3()
const MARKER_USER_DATA = { measurementSurface: false }
const HALO_RING_ARGS: [number, number, number] = [0.5, 1, 48]
const LIVE_TARGET_RING_ARGS: [number, number, number] = [0.64, 0.84, 48]
const PINNED_TARGET_RING_ARGS: [number, number, number] = [0.48, 0.84, 48]
const PINNED_CENTER_ARGS: [number, number] = [0.22, 32]

const SmartSurfaceMarker = memo(function SmartSurfaceMarker({
  position,
  normal,
  pinned,
  markerRef,
}: {
  position?: Vector3
  normal?: Vector3
  pinned: boolean
  markerRef?: RefObject<Group | null>
}) {
  const localRef = useRef<Group>(null)
  const ref = markerRef ?? localRef
  const rotation = useMemo(
    () =>
      new Quaternion().setFromUnitVectors(
        MARKER_NORMAL,
        normal && normal.lengthSq() > 1e-12 ? normal.clone().normalize() : MARKER_NORMAL,
      ),
    [normal],
  )
  const materials = useMemo(
    () => ({
      halo: new MeshBasicNodeMaterial({
        color: '#f8fafc',
        depthTest: true,
        depthWrite: false,
        opacity: 0.96,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -2,
        side: DoubleSide,
        transparent: true,
      }),
      target: new MeshBasicNodeMaterial({
        color: pinned ? '#0e7490' : '#0891b2',
        depthTest: true,
        depthWrite: false,
        polygonOffset: true,
        polygonOffsetFactor: -3,
        polygonOffsetUnits: -3,
        side: DoubleSide,
      }),
      center: new MeshBasicNodeMaterial({
        color: '#0e7490',
        depthTest: true,
        depthWrite: false,
        polygonOffset: true,
        polygonOffsetFactor: -4,
        polygonOffsetUnits: -4,
        side: DoubleSide,
      }),
    }),
    [pinned],
  )

  useLayoutEffect(() => {
    if (!position && ref.current) ref.current.visible = false
  }, [position, ref])

  useEffect(
    () => () => {
      materials.halo.dispose()
      materials.target.dispose()
      materials.center.dispose()
    },
    [materials],
  )

  useScreenSizedGroup(ref, 13, 0.003, 0.42)

  return (
    <group
      position={position ?? MARKER_ORIGIN}
      quaternion={rotation}
      ref={ref}
      userData={MARKER_USER_DATA}
    >
      <mesh layers={EDITOR_LAYER} material={materials.halo} raycast={NO_RAYCAST} renderOrder={1002}>
        <ringGeometry args={HALO_RING_ARGS} />
      </mesh>
      <mesh
        layers={EDITOR_LAYER}
        material={materials.target}
        raycast={NO_RAYCAST}
        renderOrder={1003}
      >
        <ringGeometry args={pinned ? PINNED_TARGET_RING_ARGS : LIVE_TARGET_RING_ARGS} />
      </mesh>
      {pinned ? (
        <mesh
          layers={EDITOR_LAYER}
          material={materials.center}
          raycast={NO_RAYCAST}
          renderOrder={1004}
        >
          <circleGeometry args={PINNED_CENTER_ARGS} />
        </mesh>
      ) : null}
    </group>
  )
})
