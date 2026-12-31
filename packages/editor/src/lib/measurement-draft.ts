import {
  type AnyNode,
  type AnyNodeId,
  areMeasurementPointsCoplanar,
  MEASUREMENT_PLANAR_TOLERANCE,
  type MeasurementAnchor,
  type MeasurementFeatureAnchor,
  MeasurementNode,
  type MeasurementPayload,
  type MeasurementSnapKind,
  measurementDistance,
  measurementNormal,
} from '@pascal-app/core'
import type { CreatableMeasurementKind } from './measurement-kind'

export type MeasurementKind = CreatableMeasurementKind
export type MeasurementDraftOwner = '2d' | '3d'
export type MeasurementDraftStage = 'collecting' | 'extruding' | 'ready'
export type MeasurementAxis = 'x' | 'y' | 'z'
export type MeasurementPoint = [number, number, number]

export type MeasurementAxisGuide = {
  axis: MeasurementAxis
  from: MeasurementPoint
  to: MeasurementPoint
  snapped: boolean
  proximity?: boolean
}

export type MeasurementSurfacePoint = {
  point: MeasurementPoint
  normal: MeasurementPoint
  targetNodeId: string | null
  anchor?: MeasurementFeatureAnchor
  semantic?: {
    label: string
    length: number | null
    snapKind: MeasurementSnapKind
  }
}

export type MeasurementVertexDrag = {
  owner: MeasurementDraftOwner
  index: number
  originalPoint: MeasurementPoint
  originalAnchor: MeasurementFeatureAnchor | null
  inserted: boolean
}

export type MeasurementDraft = {
  kind: MeasurementKind
  owner: MeasurementDraftOwner | null
  levelId: string | null
  stage: MeasurementDraftStage
  points: MeasurementPoint[]
  anchors: Array<MeasurementFeatureAnchor | null>
  hover: MeasurementSurfacePoint | null
  hoverOwner: MeasurementDraftOwner | null
  axisGuide: MeasurementAxisGuide | null
  vertexDrag: MeasurementVertexDrag | null
  collectionPlane: { point: MeasurementPoint; normal: MeasurementPoint } | null
  baseNormal: MeasurementPoint | null
  extrusionHeight: number
  error: string | null
}

const MIN_EXTRUSION = 0.001

const clonePoint = (point: MeasurementPoint): MeasurementPoint => [...point]

function normalizePoint(point: MeasurementPoint | undefined): MeasurementPoint | null {
  if (!point?.every(Number.isFinite)) return null
  const length = Math.hypot(...point)
  return length > 1e-9 ? [point[0] / length, point[1] / length, point[2] / length] : null
}

export function projectPointToPlane(
  point: MeasurementPoint,
  plane: { point: MeasurementPoint; normal: MeasurementPoint } | null,
): MeasurementPoint {
  if (!plane) return clonePoint(point)
  const distance =
    (point[0] - plane.point[0]) * plane.normal[0] +
    (point[1] - plane.point[1]) * plane.normal[1] +
    (point[2] - plane.point[2]) * plane.normal[2]
  return [
    point[0] - plane.normal[0] * distance,
    point[1] - plane.normal[1] * distance,
    point[2] - plane.normal[2] * distance,
  ]
}

function anchorWithFallback(
  anchor: MeasurementFeatureAnchor | undefined,
  fallback: MeasurementPoint,
): MeasurementFeatureAnchor | null {
  return anchor ? { ...anchor, fallback: clonePoint(fallback) } : null
}

export function standingMeasurementPlane({ collectionPlane }: MeasurementDraft) {
  return !!collectionPlane && Math.abs(collectionPlane.normal[1]) <= 1e-6
}

export function measurementPolygonMidpoints(
  points: readonly MeasurementPoint[],
): Array<{ edgeIndex: number; point: MeasurementPoint }> {
  if (points.length < 3) return []
  return points.map((start, edgeIndex) => {
    const end = points[(edgeIndex + 1) % points.length]!
    return {
      edgeIndex,
      point: [(start[0] + end[0]) / 2, (start[1] + end[1]) / 2, (start[2] + end[2]) / 2],
    }
  })
}

export function emptyMeasurement(kind: MeasurementKind): MeasurementDraft {
  return {
    kind,
    owner: null,
    levelId: null,
    stage: 'collecting',
    points: [],
    anchors: [],
    hover: null,
    hoverOwner: null,
    axisGuide: null,
    vertexDrag: null,
    collectionPlane: null,
    baseNormal: null,
    extrusionHeight: 0,
    error: null,
  }
}

export function measurementAnchors({ points, anchors }: MeasurementDraft): MeasurementAnchor[] {
  return points.map((p, i) => anchors[i] ?? p)
}

export function measurementPayload(draft: MeasurementDraft): MeasurementPayload | null {
  const { kind, stage, baseNormal, extrusionHeight } = draft
  if (stage !== 'ready') return null
  const base = measurementAnchors(draft)
  if (kind === 'distance') return { kind, points: [base[0]!, base[1]!] }
  if (kind === 'angle') return { kind, points: [base[0]!, base[1]!, base[2]!] }
  if (kind !== 'volume') return { kind, base }
  if (!baseNormal) return null
  return { kind, base, extrusion: baseNormal.map((n) => n * extrusionHeight) as MeasurementPoint }
}

export function createMeasurementNode(
  measurement: MeasurementPayload,
  nodes: Record<AnyNodeId, AnyNode>,
  parentId: string,
  id?: string,
) {
  const node = MeasurementNode.parse({ id, parentId, measurement })
  const count = Object.values(nodes).filter((other) => other.type === node.type).length
  node.name = `Measurement ${count + 1}`
  return node
}

type Action =
  | {
      type: 'add'
      point: MeasurementPoint
      anchor?: MeasurementFeatureAnchor
      normal?: MeasurementPoint
      levelId: string
    }
  | { type: 'close'; preferred?: MeasurementPoint }
  | { type: 'height'; height: number }
  | { type: 'finish' | 'back' | 'release' | 'cancel' }
  | { type: 'grip'; index: number; insert: boolean }
  | { type: 'move'; hit: MeasurementSurfacePoint; guide?: MeasurementAxisGuide | null }

/** The first pick sets the plane and winding convention. Only a held grip belongs to a view. */
export function changeMeasurement(
  draft: MeasurementDraft,
  view: MeasurementDraftOwner,
  action: Action,
): MeasurementDraft {
  const { kind, stage, points, anchors, collectionPlane, vertexDrag: drag } = draft
  const clean = { ...draft, hover: null, hoverOwner: null, axisGuide: null, error: null }
  if (drag) {
    if (drag.owner !== view) return draft
    const { index, inserted, originalPoint, originalAnchor } = drag
    if (action.type === 'release') return { ...clean, vertexDrag: null }
    if (action.type === 'cancel') {
      const restored = points.slice()
      const refs = anchors.slice()
      restored.splice(index, 1, ...(inserted ? [] : [originalPoint]))
      refs.splice(index, 1, ...(inserted ? [] : [originalAnchor]))
      return { ...clean, points: restored, anchors: refs, vertexDrag: null }
    }
    if (action.type !== 'move') return draft
    const { hit, guide } = action
    if (![...hit.point, ...hit.normal].every(Number.isFinite)) return draft
    const point = projectPointToPlane(hit.point, collectionPlane)
    const anchor = anchorWithFallback(hit.anchor, point)
    const refs = anchors.slice()
    refs[index] = anchor
    return {
      ...clean,
      points: points.map((p, i) => (i === index ? point : p)),
      anchors: refs,
      hover: { ...hit, point, anchor: anchor ?? undefined },
      hoverOwner: view,
      axisGuide: guide ?? null,
    }
  }
  if (action.type === 'back' && points.length)
    return points.length === 1
      ? emptyMeasurement(kind)
      : {
          ...clean,
          points: points.slice(0, -1),
          anchors: anchors.slice(0, -1),
          stage: 'collecting',
          baseNormal: null,
          extrusionHeight: 0,
        }
  if (stage === 'extruding') {
    if (action.type === 'height' && Number.isFinite(action.height))
      return { ...clean, extrusionHeight: action.height }
    if (action.type === 'finish' && Math.abs(draft.extrusionHeight) >= MIN_EXTRUSION)
      return { ...clean, stage: 'ready' }
  }
  if (stage !== 'collecting') return draft
  const ring = kind !== 'distance' && kind !== 'angle'
  if (action.type === 'grip') {
    const { index, insert } = action
    if (!Number.isInteger(index) || !points[index]) return draft
    const midpoint = insert && ring ? measurementPolygonMidpoints(points)[index]?.point : null
    if (insert && !midpoint) return draft
    const slot = insert ? index + 1 : index
    return {
      ...clean,
      points: midpoint ? [...points.slice(0, slot), midpoint, ...points.slice(slot)] : points,
      anchors: midpoint ? [...anchors.slice(0, slot), null, ...anchors.slice(slot)] : anchors,
      vertexDrag: {
        owner: view,
        index: slot,
        originalPoint: midpoint ?? points[index]!,
        originalAnchor: insert ? null : (anchors[index] ?? null),
        inserted: insert,
      },
    }
  }
  if (action.type === 'add') {
    if (draft.levelId && draft.levelId !== action.levelId)
      return { ...draft, error: 'The active level changed. Start a new measurement.' }
    const point = projectPointToPlane(action.point, collectionPlane)
    if (kind === 'distance' && points[0] && measurementDistance(points[0], point) <= 1e-9)
      return draft
    const normal = ring && !points.length ? normalizePoint(action.normal) : null
    const ready =
      (kind === 'distance' && points.length === 1) || (kind === 'angle' && points.length === 2)
    return {
      ...clean,
      owner: draft.owner ?? view,
      levelId: action.levelId,
      points: [...points, point],
      anchors: [...anchors, anchorWithFallback(action.anchor, point)],
      collectionPlane: normal ? { point, normal } : collectionPlane,
      stage: ready ? 'ready' : 'collecting',
    }
  }
  if (action.type !== 'close' || !ring || points.length < 3) return draft
  let normal = measurementNormal(points)
  if (!normal) return { ...clean, error: 'Measurement points must enclose an area.' }
  if (!areMeasurementPointsCoplanar(points, MEASUREMENT_PLANAR_TOLERANCE))
    return { ...clean, error: 'Measurement points must be on one plane.' }
  const { preferred } = action
  if (
    preferred &&
    normal[0] * preferred[0] + normal[1] * preferred[1] + normal[2] * preferred[2] < 0
  )
    normal = normal.map((n) => (n === 0 ? 0 : -n)) as MeasurementPoint
  return { ...clean, baseNormal: normal, stage: kind === 'volume' ? 'extruding' : 'ready' }
}

/** The points a dragged one may line up with: those next to it. */
export function measurementVertexSnapAnchors(
  points: readonly MeasurementPoint[],
  index: number,
  polygon: boolean,
): MeasurementPoint[] {
  if (!Number.isInteger(index) || index < 0 || index >= points.length || points.length < 2)
    return []
  const neighborIndices =
    polygon && points.length >= 3
      ? [(index - 1 + points.length) % points.length, (index + 1) % points.length]
      : [index - 1, index + 1]
  return Array.from(new Set(neighborIndices))
    .filter(
      (neighborIndex) =>
        neighborIndex >= 0 && neighborIndex < points.length && neighborIndex !== index,
    )
    .map((neighborIndex) => [...points[neighborIndex]!] as MeasurementPoint)
}
