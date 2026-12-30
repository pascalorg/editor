import {
  type AnyNode,
  type AnyNodeId,
  collectAlignmentAnchors,
  TUNING,
  useScene,
} from '@pascal-app/core'
import { snapPointToGrid } from '../components/tools/wall/wall-drafting'
import useEditor, { isGridSnapActive, isMagneticSnapActive } from '../store/use-editor'
import { clientToPlan } from './floorplan/plan-coords'
import type { MeasurementAxisGuide, MeasurementPoint } from './measurement-draft'
import {
  associateSurfaceHit,
  isMeasurementOverlay,
  selectClosestMeasurementVertexIndex,
} from './surface-pick'
import { queryPlanWallSnap } from './surface-plan-snap'

type Nodes = Record<AnyNodeId, AnyNode>
type PlanPointer = Pick<MouseEvent, 'clientX' | 'clientY' | 'target' | 'altKey'>
type PlanPoint = { x: number; z: number }
type ProjectedSnapPoint = PlanPoint & { nodeId: string }
type ProjectedSnapSegment = {
  start: ProjectedSnapPoint
  end: ProjectedSnapPoint
  nodeId: string
}

type ProjectedFloorplanSnap = {
  kind: 'vertex' | 'edge'
  nodeId: string
  point: PlanPoint
}

const MAX_REGISTERED_SNAP_ELEMENTS = 512
const MAX_REGISTERED_SNAP_SEGMENTS = 4096
const MAX_SAMPLED_PATH_SEGMENTS = 48

function closestPointOnScreenSegment(
  point: PlanPoint,
  start: PlanPoint,
  end: PlanPoint,
): PlanPoint {
  const dx = end.x - start.x
  const dz = end.z - start.z
  const lengthSquared = dx * dx + dz * dz
  if (lengthSquared < 1e-9) return { ...start }
  const t = Math.max(
    0,
    Math.min(1, ((point.x - start.x) * dx + (point.z - start.z) * dz) / lengthSquared),
  )
  return { x: start.x + dx * t, z: start.z + dz * t }
}

export function resolveProjectedFloorplanSnap(
  pointer: PlanPoint,
  vertices: readonly ProjectedSnapPoint[],
  segments: readonly ProjectedSnapSegment[],
  vertexThreshold = TUNING.measure.cornerPx,
  edgeThreshold = TUNING.measure.edgePx,
): ProjectedFloorplanSnap | null {
  let nearestVertex: { candidate: ProjectedSnapPoint; distance: number } | null = null
  for (const candidate of vertices) {
    const distance = Math.hypot(pointer.x - candidate.x, pointer.z - candidate.z)
    if (distance <= vertexThreshold && (!nearestVertex || distance < nearestVertex.distance)) {
      nearestVertex = { candidate, distance }
    }
  }
  if (nearestVertex) {
    return {
      kind: 'vertex',
      nodeId: nearestVertex.candidate.nodeId,
      point: { x: nearestVertex.candidate.x, z: nearestVertex.candidate.z },
    }
  }

  let nearestEdge: { nodeId: string; point: PlanPoint; distance: number } | null = null
  for (const segment of segments) {
    const projected = closestPointOnScreenSegment(pointer, segment.start, segment.end)
    const distance = Math.hypot(pointer.x - projected.x, pointer.z - projected.z)
    if (distance <= edgeThreshold && (!nearestEdge || distance < nearestEdge.distance)) {
      nearestEdge = { nodeId: segment.nodeId, point: projected, distance }
    }
  }
  return nearestEdge ? { kind: 'edge', nodeId: nearestEdge.nodeId, point: nearestEdge.point } : null
}

export function isProjectedFloorplanAxisPointVerified(
  candidate: PlanPoint,
  nodeId: string,
  vertices: readonly ProjectedSnapPoint[],
  segments: readonly ProjectedSnapSegment[],
  tolerance = 1.5,
): boolean {
  const resolved = resolveProjectedFloorplanSnap(
    candidate,
    vertices.filter((vertex) => vertex.nodeId === nodeId),
    segments.filter((segment) => segment.nodeId === nodeId),
    tolerance,
    tolerance,
  )
  return Boolean(
    resolved &&
      resolved.nodeId === nodeId &&
      Math.hypot(candidate.x - resolved.point.x, candidate.z - resolved.point.z) <= tolerance,
  )
}

function screenPointForElement(
  element: SVGGeometryElement,
  nodeId: string,
  x: number,
  z: number,
): ProjectedSnapPoint | null {
  const matrix = element.getScreenCTM()
  if (!matrix) return null
  const point = new DOMPoint(x, z).matrixTransform(matrix)
  return { x: point.x, z: point.y, nodeId }
}

function collectRegisteredFloorplanSnapGeometry(
  svg: SVGSVGElement,
  nodes: Nodes,
): {
  vertices: ProjectedSnapPoint[]
  segments: ProjectedSnapSegment[]
} {
  const vertices: ProjectedSnapPoint[] = []
  const segments: ProjectedSnapSegment[] = []
  const entries = svg.querySelectorAll<SVGGElement>(
    '.floorplan-registry-base .floorplan-registry-entry[data-node-id]',
  )
  let elementCount = 0

  const addSegment = (start: ProjectedSnapPoint | null, end: ProjectedSnapPoint | null) => {
    if (!(start && end) || segments.length >= MAX_REGISTERED_SNAP_SEGMENTS) return
    segments.push({ start, end, nodeId: start.nodeId })
  }

  for (const entry of entries) {
    const nodeId = entry.dataset.nodeId
    const node = nodeId ? nodes[nodeId as AnyNodeId] : null
    if (!nodeId || !node || node.visible === false || isMeasurementOverlay(node)) continue

    const geometry = entry.querySelectorAll<SVGGeometryElement>(
      'line, polyline, polygon, rect, path, circle, ellipse',
    )
    for (const element of geometry) {
      if (elementCount >= MAX_REGISTERED_SNAP_ELEMENTS) break
      elementCount += 1
      const tag = element.tagName.toLowerCase()

      if (tag === 'line') {
        const line = element as SVGLineElement
        const start = screenPointForElement(
          element,
          nodeId,
          line.x1.baseVal.value,
          line.y1.baseVal.value,
        )
        const end = screenPointForElement(
          element,
          nodeId,
          line.x2.baseVal.value,
          line.y2.baseVal.value,
        )
        if (start) vertices.push(start)
        if (end) vertices.push(end)
        addSegment(start, end)
        continue
      }

      if (tag === 'polyline' || tag === 'polygon') {
        const poly = element as SVGPolylineElement | SVGPolygonElement
        const points: ProjectedSnapPoint[] = []
        for (let index = 0; index < poly.points.numberOfItems; index += 1) {
          const item = poly.points.getItem(index)
          const point = screenPointForElement(element, nodeId, item.x, item.y)
          if (point) points.push(point)
        }
        vertices.push(...points)
        for (let index = 1; index < points.length; index += 1) {
          addSegment(points[index - 1]!, points[index]!)
        }
        if (tag === 'polygon' && points.length >= 3) addSegment(points.at(-1)!, points[0]!)
        continue
      }

      if (tag === 'rect') {
        const rect = element as SVGRectElement
        const x = rect.x.baseVal.value
        const z = rect.y.baseVal.value
        const width = rect.width.baseVal.value
        const height = rect.height.baseVal.value
        const points = [
          screenPointForElement(element, nodeId, x, z),
          screenPointForElement(element, nodeId, x + width, z),
          screenPointForElement(element, nodeId, x + width, z + height),
          screenPointForElement(element, nodeId, x, z + height),
        ].filter((point): point is ProjectedSnapPoint => point !== null)
        vertices.push(...points)
        if (points.length === 4) {
          for (let index = 0; index < points.length; index += 1) {
            addSegment(points[index]!, points[(index + 1) % points.length]!)
          }
        }
        continue
      }

      let length = 0
      try {
        length = element.getTotalLength()
      } catch {
        continue
      }
      if (!(Number.isFinite(length) && length > 0)) continue
      const segmentCount = Math.min(
        MAX_SAMPLED_PATH_SEGMENTS,
        Math.max(8, Math.ceil(length / 0.25)),
      )
      let previous: ProjectedSnapPoint | null = null
      for (let index = 0; index <= segmentCount; index += 1) {
        const sample = element.getPointAtLength((length * index) / segmentCount)
        const point = screenPointForElement(element, nodeId, sample.x, sample.y)
        if (previous && point) addSegment(previous, point)
        if (tag === 'path' && (index === 0 || index === segmentCount) && point) {
          vertices.push(point)
        }
        previous = point
      }
    }
    if (elementCount >= MAX_REGISTERED_SNAP_ELEMENTS) break
  }

  return { vertices, segments }
}

export function resolveFloorplanMeasurementAxisSnap(
  raw: MeasurementPoint,
  anchor: MeasurementPoint,
  xAxisScreenDistance: number,
  zAxisScreenDistance: number,
  threshold = TUNING.measure.axisPx,
  lockedAxis: 'x' | 'z' | null = null,
  releaseThreshold = TUNING.measure.axisHeldPx,
  proximity = false,
): { point: MeasurementPoint; guide: MeasurementAxisGuide } {
  const held =
    lockedAxis &&
    (lockedAxis === 'x' ? xAxisScreenDistance : zAxisScreenDistance) <= releaseThreshold
  const axis = held ? lockedAxis : zAxisScreenDistance < xAxisScreenDistance ? 'z' : 'x'
  const snapped = !!held || Math.min(xAxisScreenDistance, zAxisScreenDistance) <= threshold
  const to: MeasurementPoint =
    axis === 'x' ? [raw[0], anchor[1], anchor[2]] : [anchor[0], anchor[1], raw[2]]
  return {
    point: snapped ? [...to] : [...raw],
    guide: { axis, from: [...anchor], to, snapped, ...(proximity ? { proximity: true } : {}) },
  }
}

function planPointToClient(group: SVGGElement, point: MeasurementPoint): DOMPoint | null {
  const matrix = group.getScreenCTM()
  if (!matrix) return null
  return new DOMPoint(point[0], point[2]).matrixTransform(matrix)
}

function screenDistanceToPlanPoint(
  group: SVGGElement,
  point: MeasurementPoint,
  clientX: number,
  clientY: number,
): number {
  const screen = planPointToClient(group, point)
  return screen ? Math.hypot(clientX - screen.x, clientY - screen.y) : Number.POSITIVE_INFINITY
}

function registryTargetNodeId(target: EventTarget | null, nodes: Nodes): string | null {
  if (!(target instanceof Element)) return null
  const id = target.closest<SVGGElement>('.floorplan-registry-entry[data-node-id]')?.dataset.nodeId
  const node = id && nodes[id as AnyNodeId]
  return node && node.visible !== false ? node.id : null
}

export function closestPlanVertexIndex(
  group: SVGGElement,
  event: MouseEvent,
  points: readonly MeasurementPoint[],
  threshold = TUNING.measure.pointPx,
) {
  return selectClosestMeasurementVertexIndex(
    points.map((point) => screenDistanceToPlanPoint(group, point, event.clientX, event.clientY)),
    threshold,
  )
}

function snapPlanPoint(
  group: SVGGElement,
  event: PlanPointer,
  raw: MeasurementPoint,
  anchors: readonly MeasurementPoint[],
  proximityAnchors: readonly MeasurementPoint[],
  locked: MeasurementAxisGuide | null,
  pull: boolean,
) {
  const distance = (point: MeasurementPoint) =>
    screenDistanceToPlanPoint(group, point, event.clientX, event.clientY)
  let best: ReturnType<typeof resolveFloorplanMeasurementAxisSnap> | null = null
  let bestDistance = Number.POSITIVE_INFINITY
  let held = false
  for (const proximity of [false, true]) {
    for (const anchor of proximity ? proximityAnchors : anchors) {
      const x = distance([raw[0], anchor[1], anchor[2]])
      const z = distance([anchor[0], anchor[1], raw[2]])
      if (proximity && Math.min(x, z) > TUNING.measure.guidePx) continue
      const axis =
        pull &&
        locked?.snapped &&
        locked.axis !== 'y' &&
        Boolean(locked.proximity) === proximity &&
        anchor.every((value, i) => Math.abs(value - locked.from[i]!) <= 1e-9)
          ? locked.axis
          : null
      if (!axis && (held || (best && Math.min(x, z) >= bestDistance))) continue
      const snap = resolveFloorplanMeasurementAxisSnap(
        raw,
        anchor,
        x,
        z,
        pull ? TUNING.measure.axisPx : -1,
        axis,
        TUNING.measure.axisHeldPx,
        proximity,
      )
      const keepLock = snap.guide.snapped && snap.guide.axis === axis
      const next = snap.guide.axis === 'x' ? x : z
      if (!best || (keepLock !== held ? keepLock : next < bestDistance)) {
        best = snap
        bestDistance = next
        held = keepLock
      }
    }
  }
  return best ?? { point: raw, guide: null }
}

function projectedGeometry(group: SVGGElement, levelId: string | null, nodes: Nodes) {
  const geometry = collectRegisteredFloorplanSnapGeometry(group.ownerSVGElement!, nodes)
  const seen = new Set<string>()
  const sceneAnchors = collectAlignmentAnchors(nodes, '', levelId).map(
    ({ x, z }) => [x, 0, z] as MeasurementPoint,
  )
  const proximityAnchors = [
    ...sceneAnchors,
    ...geometry.vertices.flatMap((vertex) => {
      const plan = clientToPlan(vertex.x, vertex.z, group)
      return plan ? [[plan[0], 0, plan[1]] as MeasurementPoint] : []
    }),
  ].filter((anchor) => {
    const key = `${Math.round(anchor[0] * 1_000)}:${Math.round(anchor[2] * 1_000)}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  return { ...geometry, proximityAnchors }
}

export function createPlanPicker(
  group: SVGGElement,
  levelId: string | null,
  fallback: 'grid' | 'projected',
) {
  let geometry: ReturnType<typeof projectedGeometry> | undefined
  let sampledAt = Number.NEGATIVE_INFINITY
  let sampledNodes: Nodes | undefined
  let transform = ''
  return (
    event: PlanPointer,
    nodes: Nodes,
    anchors: readonly MeasurementPoint[] = [],
    locked: MeasurementAxisGuide | null = null,
    refresh = false,
  ) => {
    const raw = clientToPlan(event.clientX, event.clientY, group)
    if (!raw) return null
    const magnetic = !event.altKey && (fallback === 'projected' || isMagneticSnapActive())
    let fallbackPoint = raw
    let projected: ProjectedFloorplanSnap | null = null
    if (fallback === 'projected') {
      const now = performance.now()
      const m = group.getScreenCTM()
      const key = m ? [m.a, m.b, m.c, m.d, m.e, m.f].join(',') : ''
      if (refresh) geometry = undefined
      if (!geometry || nodes !== sampledNodes || transform !== key || now - sampledAt > 120) {
        sampledNodes = nodes
        transform = key
        geometry = projectedGeometry(group, levelId, nodes)
        sampledAt = now
      }
      projected = resolveProjectedFloorplanSnap(
        { x: event.clientX, z: event.clientY },
        geometry.vertices,
        geometry.segments,
      )
      if (projected && magnetic) {
        fallbackPoint = clientToPlan(projected.point.x, projected.point.z, group) ?? raw
      }
    } else if (!event.altKey && isGridSnapActive()) {
      fallbackPoint = snapPointToGrid(raw, useEditor.getState().gridSnapStep)
    }
    const surface = queryPlanWallSnap({ rawPoint: raw, fallbackPoint, levelId, magnetic, nodes })
    const targetNodeId =
      surface.wallIds[0] ??
      (geometry ? (projected?.nodeId ?? null) : registryTargetNodeId(event.target, nodes))
    const point: MeasurementPoint = [surface.point[0], 0, surface.point[1]]
    let resolved: { point: MeasurementPoint; guide: MeasurementAxisGuide | null } = {
      point,
      guide: null,
    }
    if (geometry) {
      // A corner, midpoint or crossing outranks a locked axis.
      const pull = magnetic && (!surface.wallSnap || surface.wallSnap === 'wall')
      const { proximityAnchors } = geometry
      const snap = (allow: boolean) =>
        snapPlanPoint(group, event, point, anchors, proximityAnchors, locked, allow)
      resolved = snap(pull)
      if (targetNodeId && resolved.guide?.snapped) {
        const candidate = planPointToClient(group, resolved.point)
        if (
          !candidate ||
          !isProjectedFloorplanAxisPointVerified(
            { x: candidate.x, z: candidate.y },
            targetNodeId,
            geometry.vertices,
            geometry.segments,
          )
        )
          resolved = snap(false)
      }
    }
    const hit = associateSurfaceHit(
      { point: resolved.point, normal: [0, 1, 0], targetNodeId },
      magnetic ? TUNING.measure.feature : TUNING.measure.featureFree,
      nodes,
      geometry ? 'label' : 'binding',
    )
    return { hit, guide: resolved.guide, surface }
  }
}

export function inspectPlan(group: SVGGElement, event: PointerEvent, refresh: boolean) {
  const svg = group.ownerSVGElement!
  const { clientX, clientY } = event
  const nodes = useScene.getState().nodes
  let targetNodeId = refresh ? null : registryTargetNodeId(event.target, nodes)
  if (!targetNodeId) {
    for (const element of document.elementsFromPoint(clientX, clientY)) {
      if (svg.contains(element)) targetNodeId = registryTargetNodeId(element, nodes)
      if (targetNodeId) break
    }
  }
  const point = targetNodeId && clientToPlan(clientX, clientY, group)
  return point
    ? {
        targetNodeId,
        point: [point[0], 0, point[1]] as MeasurementPoint,
        normal: [0, 1, 0] as MeasurementPoint,
      }
    : null
}
