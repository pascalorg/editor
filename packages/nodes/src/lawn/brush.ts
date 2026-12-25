import {
  type AnyNode,
  LAWN_LIMITS,
  LawnBuildError,
  LawnNode,
  type LawnPlanMemo,
  LawnStroke,
  planLawn,
  plantingContains,
  useScene,
} from '@pascal-app/core'
import type { BrushConsumer } from '@pascal-app/editor'
import { create } from 'zustand'
import { beginLawnStroke, endLawnStroke, lawnStrokeCatchUpMs } from './stroke-rebuild'

type Point = [number, number]
export type LawnBrushSettings = Pick<LawnStroke, 'radiusM' | 'effect' | 'strength'> & {
  flowerSpecies?: 'existing' | LawnNode['flowers'][number]['species']
  flowerDensity?: number
}
export type LawnBrushRefusal =
  | LawnBuildError['code']
  | 'invalid-stroke'
  | 'point-budget'
  | 'flowers-required'
  | 'changed'
  | 'no_site'
  | 'target'
type Refuse = (code: LawnBrushRefusal) => void
type FlowerPatch = Partial<Pick<LawnNode, 'flowers' | 'flowerDensity'>>
export const LAWN_BRUSH_EFFECTS = [
  'bare',
  'grass',
  'taller',
  'shorter',
  'more-flowers',
  'fewer-flowers',
] as const
export const useLawnAuthoring = create<LawnBrushSettings & { mode: 'area' | 'brush' }>(() => ({
  mode: 'area',
  radiusM: 0.5,
  effect: 'bare',
  strength: 1,
  flowerSpecies: 'existing',
  flowerDensity: 0.5,
}))
export const lawnBrushColor: Record<LawnStroke['effect'], string> = {
  bare: '#a07650',
  grass: '#617c36',
  taller: '#27845a',
  shorter: '#a5b75d',
  'more-flowers': '#b78dcc',
  'fewer-flowers': '#80728a',
}
const validPoint = (point: Point) =>
  point.every((value) => Number.isFinite(value) && Math.abs(value) <= LAWN_LIMITS.maxCoordinate)

function segmentDistance(point: Point, a: Point, b: Point): number {
  const dx = b[0] - a[0],
    dz = b[1] - a[1]
  const lengthSquared = dx * dx + dz * dz
  const t = lengthSquared
    ? Math.max(0, Math.min(1, ((point[0] - a[0]) * dx + (point[1] - a[1]) * dz) / lengthSquared))
    : 0
  return Math.hypot(point[0] - a[0] - t * dx, point[1] - a[1] - t * dz)
}

/** Bound error against the actual pointer samples, not an already simplified path. */
function strokePath(first: Point, radius: number) {
  let points: Point[] = [[...first]]
  let pending: Point[] = [[...first]]
  const tolerance = Math.min(0.01, radius * 0.02)
  return (point: Point): Point[] => {
    const anchor = points.at(-2)
    if (
      anchor &&
      pending.length < 128 &&
      pending.every((sample) => segmentDistance(sample, anchor, point) <= tolerance)
    ) {
      points = [...points.slice(0, -1), [...point]]
    } else {
      // Finalize the last valid segment before its raw-sample window can grow unbounded.
      const last = points.at(-1)
      pending = last ? [last] : []
      points = [...points, [...point]]
    }
    // Exactly straight samples need no transient history either.
    const a = pending.at(-2),
      b = pending.at(-1)
    if (a && b && segmentDistance(b, a, point) <= 1e-10) pending.pop()
    pending.push([...point])
    return points
  }
}

function currentLawn(node: LawnNode): LawnNode | null {
  const live = useScene.getState().nodes[node.id]
  return live?.type === 'lawn' &&
    live.parentId === node.parentId &&
    live.strokes === node.strokes &&
    live.outline === node.outline &&
    live.flowers === node.flowers &&
    live.flowerDensity === node.flowerDensity
    ? live
    : null
}

function preflight(
  node: LawnNode,
  patch: Partial<LawnNode>,
  refuse: Refuse,
  memo: LawnPlanMemo,
): LawnNode | null {
  const nodes: Readonly<Record<string, AnyNode | undefined>> = useScene.getState().nodes
  const site = node.parentId ? nodes[node.parentId] : undefined
  if (site?.type !== 'site') {
    refuse('no_site')
    return null
  }
  const parsed = LawnNode.safeParse({ ...node, ...patch })
  if (!parsed.success) {
    refuse('invalid-stroke')
    return null
  }
  try {
    planLawn(parsed.data, useScene.getState().nodes, memo)
    return parsed.data
  } catch (error) {
    if (!(error instanceof LawnBuildError)) throw error
    refuse(error.code)
    return null
  }
}

export type LawnBrushState = {
  node: LawnNode
  stroke: LawnStroke
  flowers: FlowerPatch
  /** Segments closed by a camera move; the stroke resumes as a new segment, never a bridge. */
  segments: Point[][]
  points: Point[]
  append: (point: Point) => Point[]
  /** A camera move ended the current segment; the next sample starts another. */
  detached: boolean
  savedPointCount: number
  /** The parts of the plan no stroke can change, worked out once a stroke. */
  memo: LawnPlanMemo
  catchUp?: ReturnType<typeof setTimeout>
}

const strokesWith = (state: LawnBrushState, points: Point[], segments = state.segments) => [
  ...state.node.strokes,
  ...[...segments, points].map((segment) => ({ ...state.stroke, points: segment })),
]
const pointCount = (state: LawnBrushState, points: Point[], segments = state.segments) =>
  state.savedPointCount +
  segments.reduce((count, segment) => count + segment.length, 0) +
  points.length

/** Every sample is checked against the whole lawn's budgets before it is kept. */
function validate(
  state: LawnBrushState,
  points: Point[],
  refuse: Refuse,
  segments = state.segments,
): LawnNode | null {
  if (pointCount(state, points, segments) > LAWN_LIMITS.maxStrokePoints) {
    refuse('point-budget')
    return null
  }
  const live = currentLawn(state.node)
  if (!live) {
    refuse('changed')
    return null
  }
  return preflight(
    live,
    { ...state.flowers, strokes: strokesWith(state, points, segments) },
    refuse,
    state.memo,
  )
}

function flowerPatch(settings: LawnBrushSettings): FlowerPatch {
  return settings.effect === 'more-flowers' &&
    settings.flowerSpecies &&
    settings.flowerSpecies !== 'existing'
    ? {
        flowers: [{ species: settings.flowerSpecies, share: 1 }],
        flowerDensity: settings.flowerDensity,
      }
    : {}
}

/** The single lawn a press lands in, from the kind index rather than a scene scan. */
function lawnAt(point: Point, siteId: string | undefined): LawnNode | null {
  const lawns = useScene.document
    .byKind('lawn')
    .filter(
      (node): node is LawnNode =>
        node.type === 'lawn' &&
        node.visible !== false &&
        (!siteId || node.parentId === siteId) &&
        plantingContains(node.outline, point[0], point[1]),
    )
  return lawns.length === 1 ? lawns[0]! : null
}

/**
 * Lawn painting on the shared brush gesture: a press inside one lawn starts a Site-space vector
 * stroke, samples are compressed against the raw pointer path and preflighted through `planLawn`,
 * a sample that does not fit a budget ends the stroke with what was painted so far, and a camera
 * move ends the current segment so painting resumes where the pointer lands, never bridged. The
 * release writes the stroke list once; hand and agent strokes share one saved representation.
 */
export function lawnBrushConsumer(options: {
  siteId?: string
  settings?: () => LawnBrushSettings
  onRefusal?: Refuse
  onPointCount?: (count: number) => void
}): BrushConsumer<LawnBrushState, Point> {
  const refuse: Refuse = (code) => options.onRefusal?.(code)
  const settingsOf = options.settings ?? (() => useLawnAuthoring.getState())
  return {
    kind: 'lawn-brush',
    scope: 'painting',
    start(first) {
      const node = lawnAt(first, options.siteId)
      if (!node) {
        refuse('target')
        return null
      }
      const settings = settingsOf()
      const parsed = LawnStroke.safeParse({ ...settings, points: [first] })
      if (!parsed.success || !validPoint(first)) {
        refuse('invalid-stroke')
        return null
      }
      const savedPointCount = node.strokes.reduce((count, saved) => count + saved.points.length, 0)
      if (savedPointCount >= LAWN_LIMITS.maxStrokePoints) {
        refuse('point-budget')
        return null
      }
      const flowers = flowerPatch(settings)
      const configured = LawnNode.safeParse({ ...node, ...flowers })
      if (!configured.success) {
        refuse('invalid-stroke')
        return null
      }
      if (
        settings.effect === 'more-flowers' &&
        (!configured.data.flowers.length || configured.data.flowerDensity <= 0)
      ) {
        refuse('flowers-required')
        return null
      }
      const state: LawnBrushState = {
        node,
        stroke: parsed.data,
        flowers,
        segments: [],
        points: [[...first]],
        append: strokePath(first, parsed.data.radiusM),
        detached: false,
        savedPointCount,
        memo: {},
      }
      if (!validate(state, state.points, refuse)) return null
      beginLawnStroke(node.id)
      options.onPointCount?.(savedPointCount + 1)
      return state
    },
    sample(state, point) {
      if (!validPoint(point)) {
        refuse('invalid-stroke')
        return 'skip'
      }
      if (state.detached) {
        // After a camera move the ground under the pointer is somewhere else: start a new segment.
        const segments = [...state.segments, state.points]
        const points: Point[] = [[...point]]
        if (!validate(state, points, refuse, segments)) return 'full'
        state.segments = segments
        state.points = points
        state.append = strokePath(point, state.stroke.radiusM)
        state.detached = false
      } else {
        const last = state.points.at(-1)
        if (last && last[0] === point[0] && last[1] === point[1]) return 'skip'
        const points = state.append(point)
        // Out of budget: keep what was painted and take no more samples.
        if (!validate(state, points, refuse)) return 'full'
        state.points = points
      }
      options.onPointCount?.(pointCount(state, state.points))
      // The lawn skips rebuilds between spaced samples; a pointer that then rests still gets its
      // last samples drawn.
      clearTimeout(state.catchUp)
      const id = state.node.id
      state.catchUp = setTimeout(() => useScene.getState().markDirty(id), lawnStrokeCatchUpMs(id))
      return 'apply'
    },
    preview: (state) => ({
      overrides: {
        [state.node.id]: { ...state.flowers, strokes: strokesWith(state, state.points) },
      },
    }),
    cameraMoved: (state) => {
      state.detached = true
    },
    stale: (state) => !currentLawn(state.node),
    commit(state, tx) {
      // The release rechecks the current ground and budgets before the one write.
      const next = validate(state, state.points, refuse)
      if (next) tx.updateNode(state.node.id, { ...state.flowers, strokes: next.strokes })
    },
    end(state) {
      clearTimeout(state.catchUp)
      endLawnStroke(state.node.id)
    },
  }
}
