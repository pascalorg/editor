import {
  MEASUREMENT_PLANAR_TOLERANCE,
  type MeasurementPoint,
  measurementCentroid,
  measurementDistance,
} from '@pascal-app/core'
import {
  changeMeasurement,
  createMeasurementNode,
  emptyMeasurement,
  type MeasurementDraft,
  type MeasurementKind,
  type MeasurementSurfacePreference,
  measurementAnchors,
  measurementPayload,
  normalizeCreatableMeasurementKind,
  type PickRecipe,
  projectPointToPlane,
} from '@pascal-app/editor'
import { resolveMeasurementAnchor } from './resolve'

export function measurementPolygonSurfacePreference(
  kind: MeasurementKind,
  plane: {
    point: readonly [number, number, number]
    normal: readonly [number, number, number]
  } | null,
  applyMagneticSnap: boolean,
): MeasurementSurfacePreference | null {
  if (kind === 'distance' || kind === 'angle') return null
  return plane
    ? { kind: 'plane', point: [...plane.point], normal: [...plane.normal] }
    : applyMagneticSnap
      ? { kind: 'horizontal' }
      : null
}

type Recipe = PickRecipe<MeasurementDraft | null>
type Input = Parameters<Recipe>[0]
function request(state: MeasurementDraft): NonNullable<Input['draft']> {
  const anchors = measurementAnchors(state)
  if (state.stage === 'extruding' && state.baseNormal) {
    const point = measurementCentroid(state.points)
    if (point) return { state, anchors, need: 'pull', point, normal: state.baseNormal }
  }
  const preference = measurementPolygonSurfacePreference(state.kind, state.collectionPlane, true)
  return {
    state,
    anchors,
    need: 'surface',
    preference,
    grips: preference ? 'ring' : state.kind === 'angle' ? 'vertex' : undefined,
  }
}

function close(draft: MeasurementDraft, view: Input['view']) {
  return changeMeasurement(draft, view, {
    type: 'close',
    preferred: draft.owner === '2d' ? [0, 1, 0] : undefined,
  })
}

function resolveDraft(state: MeasurementDraft, { nodes, view }: Input) {
  const { points, anchors, collectionPlane } = state
  if (!anchors.some(Boolean)) return state
  const next = { ...state, points: points.slice(), anchors: anchors.slice() }
  for (const [index, anchor] of anchors.entries()) {
    if (!anchor) continue
    const { point, dangling, normal } = resolveMeasurementAnchor(anchor, (id) => nodes[id], nodes)
    if (dangling) {
      next.anchors[index] = null
      continue
    }
    if (index === 0 && collectionPlane) {
      const n = collectionPlane.normal
      // A top pick can bind to a side feature. Only a standing plane follows its face normal.
      next.collectionPlane = {
        point,
        normal: normal && Math.abs(n[1]) < 1e-6 && Math.abs(normal[1]) < 1e-6 ? normal : n,
      }
    }
    const fallback = projectPointToPlane(point, next.collectionPlane)
    next.points[index] = fallback
    next.anchors[index] =
      measurementDistance(point, fallback) <= MEASUREMENT_PLANAR_TOLERANCE
        ? { ...anchor, fallback }
        : null
  }
  if (state.stage !== 'extruding') return next
  const base = close({ ...next, stage: 'collecting', baseNormal: null }, view)
  return { ...base, extrusionHeight: base.stage === 'extruding' ? state.extrusionHeight : 0 }
}

export const measurementOptions = ({ kind }: Record<string, unknown>) => ({
  kind: kind === 'smart' ? ('smart' as const) : normalizeCreatableMeasurementKind(kind),
})

export const measurementRecipe: Recipe = (input) => {
  const { options, draft, hover, guide, action, view, parentId, nodes, id } = input
  const refuse = { accepted: false } as const
  const leave = { accepted: true, leave: true, next: null } as const
  const { kind } = measurementOptions(options)
  if (kind === 'smart')
    return action === 'escape'
      ? leave
      : action === 'replan'
        ? { accepted: true, next: { need: 'inspect', anchors: [], state: null } }
        : refuse
  const empty = () => emptyMeasurement(kind)
  const current = draft?.state ?? empty()
  let next = current
  if (action === 'replan') next = resolveDraft(current, input)
  else if (action === 'history' || (action === 'escape' && !current.points.length)) {
    if (!current.points.length) return leave
    next = empty()
  } else if (typeof action === 'object')
    next = changeMeasurement(
      current,
      view,
      'height' in action ? { type: 'height', ...action } : { type: 'grip', ...action },
    )
  else if ((action === 'move' || action === 'click') && hover && current.stage === 'collecting') {
    const drag = current.vertexDrag
    let hit = hover
    if (view === '2d' && drag) {
      const [x, , z] = hover.point
      const y = drag.originalPoint[1]
      const point: MeasurementPoint = [x, y, z]
      hit = { ...hover, point }
    }
    if (hit.anchor && (current.collectionPlane || drag)) {
      const { point, dangling } = resolveMeasurementAnchor(hit.anchor, (id) => nodes[id], nodes)
      const projected = projectPointToPlane(hit.point, current.collectionPlane)
      if (dangling || measurementDistance(point, projected) > MEASUREMENT_PLANAR_TOLERANCE)
        hit = { ...hit, anchor: undefined }
    }
    next = changeMeasurement(
      current,
      view,
      action === 'move' ? { type: 'move', hit, guide } : { type: 'add', ...hit, levelId: parentId },
    )
  } else if (action === 'back' || action === 'release' || action === 'cancel')
    next = changeMeasurement(current, view, { type: action })
  else if (action === 'finish' || action === 'escape' || action === 'click') {
    next =
      current.stage === 'extruding'
        ? changeMeasurement(current, view, { type: 'finish' })
        : close(current, view)
    if (
      action === 'escape' &&
      (next === current || next.error) &&
      !(kind === 'area' && current.points.length >= 3)
    )
      next = empty()
  }
  if (next === current && action !== 'replan') return refuse
  const measurement = measurementPayload(next)
  if (!measurement) return { accepted: true, next: request(next) }
  const node = createMeasurementNode(measurement, nodes, parentId, id())
  return { accepted: true, next: request(empty()), edit: { node } }
}
