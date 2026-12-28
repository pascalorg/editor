'use client'

import {
  type AlignmentAnchor,
  buildMeasurementAngleArcPoints,
  collectAlignmentAnchors,
  emitter,
  formatAngleRadians,
  formatAreaLabel,
  formatLinearMeasurement,
  formatVolumeLabel,
  getLinearUnitLabel,
  type LinearUnit,
  measurementAngle,
  measurementArea,
  measurementCentroid,
  measurementDistance,
  measurementPerimeter,
  measurementPrismVolume,
  metersToLinearUnit,
  parseLinearMeasurementInput,
  sceneRegistry,
  TUNING,
  useLocale,
  useScene,
} from '@pascal-app/core'
import {
  commitMeasurementDraft,
  EDITOR_LAYER,
  finishMeasurementDraft,
  type HeldPress,
  handleMeasurementDraftEscape,
  holdMeasurementPoint,
  isAlignmentGuideActive,
  isGridSnapActive,
  type MeasurementAxis,
  type MeasurementKind,
  type MeasurementPoint,
  markToolCancelConsumed,
  measurementPolygonMidpoints,
  measurementVertexSnapAnchors,
  NO_RAYCAST,
  useEditor,
  useInteractionScope,
  useMeasurementDraft,
} from '@pascal-app/editor'
import {
  MEASUREMENT_ACTIVE_COLOR,
  measurementPolygonLabelAnchor,
  setSurfaceRaycastLayers,
  useViewer,
} from '@pascal-app/viewer'
import { Html } from '@react-three/drei'
import { useThree } from '@react-three/fiber'
import { type FC, useEffect, useMemo, useRef, useState } from 'react'
import {
  BufferGeometry,
  type Camera,
  DoubleSide,
  Float32BufferAttribute,
  type Group,
  type Object3D,
  Quaternion,
  Raycaster,
  Vector2,
  Vector3,
} from 'three'
import { MeshBasicNodeMaterial } from 'three/webgpu'
import { useScreenSizedGroup } from '../shared/screen-size'
import {
  associateSurfaceHit,
  createMeasurementSurfaceQuerySession,
  localNormalToPreviewFrame,
  localToPreviewFrame,
  type MeasurementAxisSurfaceIntersection,
  type MeasurementSurfacePreference,
  type MeasurementSurfaceQuerySession,
  SURFACE_VERIFY_TOLERANCE,
  selectClosestMeasurementVertexIndex,
  setRayFromPointer,
  worldPointScreenDistance,
} from './surface-query'

const AXIS_GUIDE_HALF_LENGTH = 20
const AXIS_INTERSECTION_MARKER_RADIUS_PX = 8
const SURFACE_RETICLE_RADIUS_PX = 16
const MAX_DRAFT_DASH_SEGMENTS = 512
const DRAFT_COLOR = MEASUREMENT_ACTIVE_COLOR
const RETICLE_COLOR = MEASUREMENT_ACTIVE_COLOR
const GUIDE_COLORS: Record<MeasurementAxis, string> = {
  x: '#ef4444',
  y: '#22c55e',
  z: '#3b82f6',
}
const RETICLE_PLANE_NORMAL = new Vector3(0, 0, 1)
const RETICLE_NORMAL_POINTS = [new Vector3(0, 0, 0), new Vector3(0, 0, 0.9)]

function isMeasurementKind(
  value: unknown,
): value is 'distance' | 'angle' | 'area' | 'perimeter' | 'volume' {
  return (
    value === 'distance' ||
    value === 'angle' ||
    value === 'area' ||
    value === 'perimeter' ||
    value === 'volume'
  )
}

export function measurementPolygonSurfacePreference(
  kind: MeasurementKind,
  plane: { point: MeasurementPoint; normal: MeasurementPoint } | null,
  applyMagneticSnap: boolean,
): MeasurementSurfacePreference | null {
  if (kind !== 'area' && kind !== 'perimeter' && kind !== 'volume') return null
  return plane
    ? { kind: 'plane', point: plane.point, normal: plane.normal }
    : applyMagneticSnap
      ? { kind: 'horizontal' }
      : null
}

export function closestMeasurementExtrusionHeight(
  rayOrigin: MeasurementPoint,
  rayDirection: MeasurementPoint,
  axisOrigin: MeasurementPoint,
  axisDirection: MeasurementPoint,
): number | null {
  const originDelta = new Vector3(...rayOrigin).sub(new Vector3(...axisOrigin))
  const ray = new Vector3(...rayDirection).normalize()
  const axis = new Vector3(...axisDirection).normalize()
  const b = ray.dot(axis)
  const denominator = 1 - b * b
  if (Math.abs(denominator) < 1e-6) return null
  const d = ray.dot(originDelta)
  const e = axis.dot(originDelta)
  const height = (e - b * d) / denominator
  return Number.isFinite(height) ? height : null
}

export function parseMeasurementExtrusionHeight(
  value: string,
  unit: LinearUnit,
  locale = 'en',
): number | null {
  return parseLinearMeasurementInput(value, unit, locale)
}

function extrusionHeightFromPointer(
  event: MouseEvent | PointerEvent,
  camera: Camera,
  canvas: HTMLCanvasElement,
  raycaster: Raycaster,
  pointer: Vector2,
  levelObject: Object3D,
  base: MeasurementPoint[],
  normal: MeasurementPoint,
): number | null {
  const centroid = measurementCentroid(base)
  if (!centroid) return null

  setRayFromPointer(raycaster, pointer, event, camera, canvas)
  const axisOrigin = levelObject.localToWorld(new Vector3(...centroid))
  const levelRotation = levelObject.getWorldQuaternion(new Quaternion())
  const axisDirection = new Vector3(...normal).applyQuaternion(levelRotation).normalize()
  let height = closestMeasurementExtrusionHeight(
    [raycaster.ray.origin.x, raycaster.ray.origin.y, raycaster.ray.origin.z],
    [raycaster.ray.direction.x, raycaster.ray.direction.y, raycaster.ray.direction.z],
    [axisOrigin.x, axisOrigin.y, axisOrigin.z],
    [axisDirection.x, axisDirection.y, axisDirection.z],
  )
  if (height === null) return null

  if (isGridSnapActive()) {
    const step = useEditor.getState().gridSnapStep
    if (step > 0) height = Math.round(height / step) * step
  }
  return height
}

function shouldIgnoreKeyboardTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable ||
      target instanceof HTMLInputElement ||
      target instanceof HTMLTextAreaElement)
  )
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
  const color = snappedAxis ? GUIDE_COLORS[snappedAxis] : RETICLE_COLOR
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

function DraftExtrusionControl({ position }: { position: Vector3 }) {
  const unit = useViewer((state) => state.unit)
  const locale = useLocale()
  const extrusionHeight = useMeasurementDraft((state) => state.extrusionHeight)
  const points = useMeasurementDraft((state) => state.points)
  const baseNormal = useMeasurementDraft((state) => state.baseNormal)
  const [value, setValue] = useState(() =>
    extrusionHeight === 0 ? '' : String(metersToLinearUnit(extrusionHeight, unit)),
  )
  const isEditing = useRef(false)

  useEffect(() => {
    if (isEditing.current) return
    setValue(
      extrusionHeight === 0
        ? ''
        : String(Number(metersToLinearUnit(extrusionHeight, unit).toFixed(3))),
    )
  }, [extrusionHeight, unit])

  const updateHeight = (next: string) => {
    setValue(next)
    useMeasurementDraft
      .getState()
      .setExtrusionHeight('3d', parseMeasurementExtrusionHeight(next, unit, locale) ?? 0)
  }

  const commit = () => {
    const height = parseMeasurementExtrusionHeight(value, unit, locale)
    if (height === null) {
      useMeasurementDraft.getState().setExtrusionHeight('3d', 0)
      return
    }
    const draft = useMeasurementDraft.getState()
    draft.setExtrusionHeight('3d', height)
    if (draft.finishExtrusion('3d')) commitMeasurementDraft('3d')
  }
  const extrusion: MeasurementPoint = baseNormal
    ? [
        baseNormal[0] * extrusionHeight,
        baseNormal[1] * extrusionHeight,
        baseNormal[2] * extrusionHeight,
      ]
    : [0, 0, 0]
  const volumeLabel = formatVolumeLabel(measurementPrismVolume(points, extrusion), unit)

  return (
    <Html center position={position} style={{ pointerEvents: 'auto' }} zIndexRange={[100, 0]}>
      <div
        className="flex w-[300px] translate-y-9 items-center gap-1.5 rounded-md border border-border/70 bg-background/95 p-1.5 text-foreground shadow-lg"
        data-measurement-extrusion-control
        onClick={(event) => {
          event.stopPropagation()
          event.nativeEvent.stopImmediatePropagation()
        }}
        onPointerDown={(event) => {
          event.stopPropagation()
          event.nativeEvent.stopImmediatePropagation()
        }}
      >
        <label className="sr-only" htmlFor="measurement-3d-extrusion-height">
          Extrusion height
        </label>
        <div className="relative min-w-0 flex-1">
          <span className="pointer-events-none absolute inset-y-0 left-2 flex items-center font-medium text-muted-foreground text-xs">
            H
          </span>
          <input
            aria-label="Extrusion height"
            className="h-8 w-full rounded-md border border-border bg-background pr-7 pl-6 text-sm outline-none focus:border-indigo-400"
            id="measurement-3d-extrusion-height"
            inputMode="decimal"
            onBlur={() => {
              isEditing.current = false
              const height = useMeasurementDraft.getState().extrusionHeight
              setValue(
                height === 0 ? '' : String(Number(metersToLinearUnit(height, unit).toFixed(3))),
              )
            }}
            onChange={(event) => updateHeight(event.target.value)}
            onFocus={() => {
              isEditing.current = true
            }}
            onKeyDown={(event) => {
              event.stopPropagation()
              if (event.key === 'Enter') {
                event.preventDefault()
                commit()
              }
            }}
            placeholder="0"
            step="0.1"
            type="text"
            value={value}
          />
          <span className="pointer-events-none absolute inset-y-0 right-2 flex items-center text-muted-foreground text-xs">
            {getLinearUnitLabel(unit)}
          </span>
        </div>
        <span className="shrink-0 font-mono font-semibold text-[11px] tabular-nums text-foreground">
          V {volumeLabel}
        </span>
        <button
          className="h-8 shrink-0 rounded-full bg-indigo-500 px-3 font-medium text-white text-xs disabled:cursor-not-allowed disabled:opacity-40"
          disabled={Math.abs(extrusionHeight) < 0.001}
          onClick={commit}
          type="button"
        >
          Create
        </button>
      </div>
    </Html>
  )
}

const MeasurementDraftPreview: FC<{
  buildingId: string | null
  levelId: string | null
  surfaceQuery: MeasurementSurfaceQuerySession
}> = ({ buildingId, levelId, surfaceQuery }) => {
  const capturedLevelId = useMeasurementDraft((state) => state.levelId)
  const points = useMeasurementDraft((state) => state.points)
  const hover = useMeasurementDraft((state) => state.hover)
  const hoverOwner = useMeasurementDraft((state) => state.hoverOwner)
  const kind = useMeasurementDraft((state) => state.kind)
  const stage = useMeasurementDraft((state) => state.stage)
  const axisGuide = useMeasurementDraft((state) => state.axisGuide)
  const vertexDrag = useMeasurementDraft((state) => state.vertexDrag)
  const baseNormal = useMeasurementDraft((state) => state.baseNormal)
  const extrusionHeight = useMeasurementDraft((state) => state.extrusionHeight)
  const error = useMeasurementDraft((state) => state.error)
  const unit = useViewer((state) => state.unit)
  const metricNotation = useViewer((state) => state.metricNotation)
  const axisIntersectionCache = useRef<{
    intersections: MeasurementAxisSurfaceIntersection[]
    key: string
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
    if (capturedLevelId && capturedLevelId !== levelId) return null
    const previewLevelId = capturedLevelId ?? levelId
    const levelObject = previewLevelId ? sceneRegistry.nodes.get(previewLevelId) : null
    if (!levelObject) return null
    const buildingObject = buildingId ? (sceneRegistry.nodes.get(buildingId) ?? null) : null
    levelObject.updateWorldMatrix(true, false)
    buildingObject?.updateWorldMatrix(true, false)

    const livePoints =
      stage === 'collecting' && hover && !vertexDrag ? [...points, hover.point] : points
    const worldPoints = livePoints.map((point) =>
      localToPreviewFrame(levelObject, buildingObject, point),
    )
    const angleArc =
      kind === 'angle' && livePoints.length >= 3
        ? buildMeasurementAngleArcPoints(livePoints[0]!, livePoints[1]!, livePoints[2]!).map(
            (point) => localToPreviewFrame(levelObject, buildingObject, point),
          )
        : []
    const worldBase = points.map((point) => localToPreviewFrame(levelObject, buildingObject, point))
    const polygon = kind === 'area' || kind === 'perimeter' || kind === 'volume'
    const midpointHandles =
      polygon && stage === 'collecting' && !vertexDrag
        ? measurementPolygonMidpoints(points).map(({ edgeIndex, point }) => ({
            edgeIndex,
            position: localToPreviewFrame(levelObject, buildingObject, point),
          }))
        : []
    const activeEdges: Array<[Vector3, Vector3]> = vertexDrag
      ? measurementVertexSnapAnchors(points, vertexDrag.index, polygon).map((neighbor) => [
          localToPreviewFrame(levelObject, buildingObject, neighbor),
          worldBase[vertexDrag.index]!,
        ])
      : []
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
      const cacheKey = `${previewLevelId}:${guideAnchor.join(':')}:${levelObject.matrixWorld.elements
        .map((value) => value.toFixed(5))
        .join(':')}`
      const now = performance.now()
      if (
        !axisIntersectionCache.current ||
        axisIntersectionCache.current.key !== cacheKey ||
        now - axisIntersectionCache.current.timestamp > 250
      ) {
        axisIntersectionCache.current = {
          intersections: surfaceQuery.collectAxisIntersections({
            levelObject,
            anchor: guideAnchor,
            maxDistance: AXIS_GUIDE_HALF_LENGTH,
          }),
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

    let label: { position: Vector3; text: string } | null = null
    let extrusionControlPosition: Vector3 | null = null
    if (kind === 'distance' && livePoints.length >= 2) {
      const start = livePoints[0]!
      const end = livePoints[livePoints.length - 1]!
      label = {
        position: localToPreviewFrame(levelObject, buildingObject, midpoint(start, end)),
        text: formatLinearMeasurement(measurementDistance(start, end), unit, metricNotation),
      }
    } else if (kind === 'angle' && livePoints.length >= 3) {
      const anglePoints = livePoints.slice(0, 3) as [
        MeasurementPoint,
        MeasurementPoint,
        MeasurementPoint,
      ]
      label = {
        position:
          angleArc[Math.floor(angleArc.length / 2)] ??
          localToPreviewFrame(levelObject, buildingObject, anglePoints[1]),
        text: formatAngleRadians(measurementAngle(...anglePoints)),
      }
    } else if ((kind === 'area' || kind === 'perimeter') && livePoints.length >= 3) {
      const center = measurementPolygonLabelAnchor(livePoints)
      if (center) {
        label = {
          position: localToPreviewFrame(levelObject, buildingObject, center),
          text:
            kind === 'area'
              ? `A ${formatAreaLabel(measurementArea(livePoints), unit)}`
              : `P ${formatLinearMeasurement(
                  measurementPerimeter(livePoints),
                  unit,
                  metricNotation,
                )}`,
        }
      }
    } else if (kind === 'volume' && points.length >= 3 && baseNormal) {
      const center = measurementPolygonLabelAnchor(points)
      const extrusion: MeasurementPoint = [
        baseNormal[0] * extrusionHeight,
        baseNormal[1] * extrusionHeight,
        baseNormal[2] * extrusionHeight,
      ]
      if (center) {
        if (stage === 'extruding') {
          extrusionControlPosition = localToPreviewFrame(levelObject, buildingObject, center)
        }
        if (stage !== 'extruding') {
          label = {
            position: localToPreviewFrame(levelObject, buildingObject, [
              center[0] + extrusion[0] / 2,
              center[1] + extrusion[1] / 2,
              center[2] + extrusion[2] / 2,
            ]),
            text: `V ${formatVolumeLabel(measurementPrismVolume(points, extrusion), unit)}`,
          }
        }
      }
    }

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
  }, [
    axisGuide,
    baseNormal,
    buildingId,
    capturedLevelId,
    extrusionHeight,
    hover,
    hoverOwner,
    kind,
    levelId,
    metricNotation,
    points,
    stage,
    surfaceQuery,
    unit,
    vertexDrag,
  ])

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
      {preview.extrusionControlPosition ? (
        <DraftExtrusionControl position={preview.extrusionControlPosition} />
      ) : null}
      {error && preview.errorPosition ? (
        <DraftLabel position={preview.errorPosition} tone="error">
          {error}
        </DraftLabel>
      ) : null}
    </group>
  )
}

export const MeasurementTool: FC = () => {
  const { camera, gl, scene } = useThree()
  const currentBuildingId = useViewer((state) => state.selection.buildingId)
  const currentLevelId = useViewer((state) => state.selection.levelId)
  const storedKind = useEditor((state) => state.toolDefaults.measurement?.kind)
  const kind = isMeasurementKind(storedKind) ? storedKind : 'distance'
  const raycaster = useRef(new Raycaster())
  const pointer = useRef(new Vector2())
  const heldPoint = useRef<HeldPress | null>(null)
  const surfaceQuery = useMemo(() => createMeasurementSurfaceQuerySession(scene), [scene])

  useEffect(() => {
    setSurfaceRaycastLayers(raycaster.current.layers)
  }, [])

  useEffect(() => () => surfaceQuery.dispose(), [surfaceQuery])

  useEffect(() => {
    heldPoint.current?.cancel()
    useMeasurementDraft.getState().setKind(kind)
  }, [kind])

  useEffect(() => {
    const draft = useMeasurementDraft.getState()
    if (draft.levelId && draft.levelId !== currentLevelId) {
      heldPoint.current?.cancel()
      draft.reset()
    }
  }, [currentLevelId])

  useEffect(() => {
    useViewer.getState().setSelection({ selectedIds: [] })
    const scope = useInteractionScope.getState()
    scope.begin({ kind: 'drafting', tool: 'measurement' })
    return () => {
      useMeasurementDraft.getState().reset()
      useInteractionScope
        .getState()
        .endIf((active) => active.kind === 'drafting' && active.tool === 'measurement')
    }
  }, [])

  useEffect(() => {
    const onCancel = () => {
      const draft = useMeasurementDraft.getState()
      const owner = draft.owner
      if (!owner) return
      markToolCancelConsumed()
      heldPoint.current?.cancel()
      handleMeasurementDraftEscape(owner, owner === '2d' ? [0, 1, 0] : undefined)
    }
    emitter.on('tool:cancel', onCancel)
    return () => emitter.off('tool:cancel', onCancel)
  }, [])

  useEffect(() => {
    const canvas = gl.domElement
    let planarProximityAnchors: AlignmentAnchor[] = []
    let planarProximityAnchorsTimestamp = Number.NEGATIVE_INFINITY

    const getPlanarProximityAnchors = () => {
      const now = performance.now()
      if (now - planarProximityAnchorsTimestamp > 120) {
        planarProximityAnchors = collectAlignmentAnchors(
          useScene.getState().nodes,
          '',
          currentLevelId,
        )
        planarProximityAnchorsTimestamp = now
      }
      return planarProximityAnchors
    }

    const getLevelObject = () =>
      currentLevelId ? (sceneRegistry.nodes.get(currentLevelId) ?? null) : null

    const consume = (event: MouseEvent | PointerEvent) => {
      event.preventDefault()
      event.stopPropagation()
      event.stopImmediatePropagation()
    }

    const closestVertexIndex = (
      event: MouseEvent | PointerEvent,
      levelObject: Object3D,
      points: readonly MeasurementPoint[],
      threshold = TUNING.measure.pointPx,
    ) =>
      selectClosestMeasurementVertexIndex(
        points.map((point) =>
          worldPointScreenDistance(
            levelObject.localToWorld(new Vector3(...point)),
            event,
            camera,
            canvas,
          ),
        ),
        threshold,
      )

    const onPointerDown = (event: PointerEvent) => {
      if (event.button !== 0 || useViewer.getState().cameraDragging) return
      const draft = useMeasurementDraft.getState()
      if (draft.owner !== '3d' || draft.stage !== 'collecting' || draft.vertexDrag) return
      if (draft.kind === 'distance') return
      const levelObject = getLevelObject()
      if (!levelObject) return
      const threshold = event.pointerType === 'touch' ? 22 : TUNING.measure.pointPx
      const vertexIndex = closestVertexIndex(event, levelObject, draft.points, threshold)
      const midpointIndex =
        vertexIndex === null
          ? closestVertexIndex(
              event,
              levelObject,
              measurementPolygonMidpoints(draft.points).map((midpoint) => midpoint.point),
              event.pointerType === 'touch' ? 18 : TUNING.measure.middlePx,
            )
          : null
      if (vertexIndex === null && midpointIndex === null) return
      consume(event)
      heldPoint.current = holdMeasurementPoint({
        owner: '3d',
        press: event,
        source: vertexIndex !== null ? 'vertex' : 'midpoint',
        index: vertexIndex ?? midpointIndex!,
        read: (move, anchorOrAnchors) => {
          const { kind, collectionPlane, axisGuide } = useMeasurementDraft.getState()
          const applyMagneticSnap = !move.altKey
          const resolved = surfaceQuery.resolvePointer({
            event: move,
            camera,
            canvas,
            levelObject,
            anchorOrAnchors,
            lockedGuide: applyMagneticSnap && axisGuide?.snapped ? axisGuide : null,
            planarProximityAnchors: getPlanarProximityAnchors(),
            surfacePreference: measurementPolygonSurfacePreference(
              kind,
              collectionPlane,
              applyMagneticSnap,
            ),
            applyMagneticSnap,
            showAlignmentGuides: isAlignmentGuideActive(),
          })
          return (
            resolved && {
              hit: associateSurfaceHit(
                resolved.hit,
                applyMagneticSnap ? TUNING.measure.feature : SURFACE_VERIFY_TOLERANCE,
              ),
              guide: resolved.guide,
            }
          )
        },
      })
    }

    const onPointerMove = (event: PointerEvent) => {
      const draft = useMeasurementDraft.getState()
      if (draft.owner && draft.owner !== '3d') return
      const levelObject = getLevelObject()
      if (!levelObject) return

      if (heldPoint.current?.active) return

      if (draft.owner === '3d' && draft.stage === 'extruding' && draft.baseNormal) {
        const height = extrusionHeightFromPointer(
          event,
          camera,
          canvas,
          raycaster.current,
          pointer.current,
          levelObject,
          draft.points,
          draft.baseNormal,
        )
        if (height !== null) draft.setExtrusionHeight('3d', height)
        return
      }

      if (draft.stage !== 'collecting') return
      const applyMagneticSnap = !event.altKey
      const resolved = surfaceQuery.resolvePointer({
        event,
        camera,
        canvas,
        levelObject,
        anchorOrAnchors: draft.points[draft.points.length - 1] ?? null,
        lockedGuide: applyMagneticSnap && draft.axisGuide?.snapped ? draft.axisGuide : null,
        planarProximityAnchors: getPlanarProximityAnchors(),
        surfacePreference: measurementPolygonSurfacePreference(
          draft.kind,
          draft.collectionPlane,
          applyMagneticSnap,
        ),
        applyMagneticSnap,
        showAlignmentGuides: isAlignmentGuideActive(),
      })
      draft.setHover(
        '3d',
        resolved
          ? associateSurfaceHit(
              resolved.hit,
              applyMagneticSnap ? TUNING.measure.feature : SURFACE_VERIFY_TOLERANCE,
            )
          : null,
        resolved?.guide ?? null,
      )
    }

    const onPointerLeave = () => {
      if (heldPoint.current?.active) return
      const draft = useMeasurementDraft.getState()
      if (draft.stage !== 'collecting') return
      if (!draft.owner || draft.owner === '3d') draft.setHover('3d', null)
    }

    const onClick = (event: MouseEvent) => {
      if (event.button !== 0 || useViewer.getState().cameraDragging) return
      const draft = useMeasurementDraft.getState()
      if (draft.owner && draft.owner !== '3d') return
      consume(event)
      if (event.detail > 1) return

      if (draft.owner === '3d' && draft.stage === 'extruding') {
        finishMeasurementDraft('3d')
        return
      }
      if (draft.stage !== 'collecting') return

      const levelObject = getLevelObject()
      if (!levelObject) return
      const vertexIndex =
        draft.kind === 'distance' ? null : closestVertexIndex(event, levelObject, draft.points)
      if (vertexIndex !== null) {
        if (vertexIndex === 0 && draft.points.length >= 3 && draft.kind !== 'angle') {
          finishMeasurementDraft('3d')
        }
        return
      }
      const applyMagneticSnap = !event.altKey
      const resolved = surfaceQuery.resolvePointer({
        event,
        camera,
        canvas,
        levelObject,
        anchorOrAnchors: draft.points[draft.points.length - 1] ?? null,
        lockedGuide: applyMagneticSnap && draft.axisGuide?.snapped ? draft.axisGuide : null,
        planarProximityAnchors: getPlanarProximityAnchors(),
        surfacePreference: measurementPolygonSurfacePreference(
          draft.kind,
          draft.collectionPlane,
          applyMagneticSnap,
        ),
        applyMagneticSnap,
        showAlignmentGuides: isAlignmentGuideActive(),
      })
      if (!resolved) return
      const hit = associateSurfaceHit(
        resolved.hit,
        applyMagneticSnap ? TUNING.measure.feature : SURFACE_VERIFY_TOLERANCE,
      )
      if (!draft.addPoint('3d', hit.point, hit.anchor, hit.normal)) return
      if (useMeasurementDraft.getState().stage === 'ready') commitMeasurementDraft('3d')
    }

    const onDoubleClick = (event: MouseEvent) => {
      const draft = useMeasurementDraft.getState()
      if (draft.owner !== '3d' || draft.stage !== 'collecting') return
      if (draft.kind === 'distance' || draft.kind === 'angle') return
      consume(event)
      finishMeasurementDraft('3d')
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (shouldIgnoreKeyboardTarget(event.target)) return
      const draft = useMeasurementDraft.getState()
      if (!draft.owner) return

      if (event.key === 'Backspace') {
        event.preventDefault()
        event.stopImmediatePropagation()
        draft.removeLast(draft.owner)
      } else if (event.key === 'Enter') {
        event.preventDefault()
        event.stopImmediatePropagation()
        finishMeasurementDraft(draft.owner, draft.owner === '2d' ? [0, 1, 0] : undefined)
      }
    }

    canvas.addEventListener('pointerdown', onPointerDown, true)
    canvas.addEventListener('pointermove', onPointerMove, true)
    canvas.addEventListener('pointerleave', onPointerLeave, true)
    canvas.addEventListener('click', onClick, true)
    canvas.addEventListener('dblclick', onDoubleClick, true)
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      heldPoint.current?.cancel('unmount')
      canvas.removeEventListener('pointerdown', onPointerDown, true)
      canvas.removeEventListener('pointermove', onPointerMove, true)
      canvas.removeEventListener('pointerleave', onPointerLeave, true)
      canvas.removeEventListener('click', onClick, true)
      canvas.removeEventListener('dblclick', onDoubleClick, true)
      document.removeEventListener('keydown', onKeyDown, true)
    }
  }, [camera, currentLevelId, gl, surfaceQuery])

  return (
    <MeasurementDraftPreview
      buildingId={currentBuildingId}
      levelId={currentLevelId}
      surfaceQuery={surfaceQuery}
    />
  )
}

export default MeasurementTool
