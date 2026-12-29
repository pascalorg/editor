import {
  type AnyNode,
  defaultI18n,
  LAWN_LIMITS,
  LawnBuildError,
  LawnNode,
  type LawnPlanMemo,
  LawnStroke,
  planLawn,
  plantingContains,
  queryNodes,
} from '@pascal-app/core'
import type { DrawingRecipe, DrawingRecipeReply } from '@pascal-app/editor'
import { create } from 'zustand'
import { lawnNearBudgetMessage, lawnRefusalMessage } from './refusal'

type Point = [number, number]
type Nodes = Readonly<Record<string, AnyNode>>
type FlowerSpecies = LawnNode['flowers'][number]['species']
type LawnBrushSettings = Pick<LawnStroke, 'radiusM' | 'effect' | 'strength'> & {
  flowerSpecies?: 'existing' | FlowerSpecies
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

type Path = { points: Point[]; pending: Point[] }
const startPath = (first: Point): Path => ({ points: [[...first]], pending: [[...first]] })

/** Bound error against the actual pointer samples, not an already simplified path. */
function extendPath(path: Path, point: Point, radius: number): Path {
  let { points, pending } = path
  const tolerance = Math.min(0.01, radius * 0.02)
  const anchor = points.at(-2)
  if (
    anchor &&
    pending.length < 128 &&
    pending.every((sample) => segmentDistance(sample, anchor, point) <= tolerance)
  ) {
    points = [...points.slice(0, -1), [...point]]
  } else {
    // Finalize the last valid segment before its raw-sample window can grow unbounded.
    pending = points.slice(-1)
    points = [...points, [...point]]
  }
  // Exactly straight samples need no transient history either.
  const a = pending.at(-2),
    b = pending.at(-1)
  if (a && b && segmentDistance(b, a, point) <= 1e-10) pending = pending.slice(0, -1)
  return { points, pending: [...pending, [...point]] }
}

type LawnStrokeState = {
  node: LawnNode
  stroke: LawnStroke
  flowers: FlowerPatch
  /** Segments closed by a camera move; the stroke resumes as a new segment, never a bridge. */
  segments: Point[][]
  path: Path
  /** A camera move ended the current segment; the next sample starts another. */
  detached: boolean
  savedPointCount: number
  /** The parts of the plan no stroke can change, worked out once a stroke. */
  memo: LawnPlanMemo
}

/** Whether nobody has changed what the stroke paints since it began. */
function isCurrent({ node }: LawnStrokeState, nodes: Nodes): boolean {
  const live = nodes[node.id]
  return (
    live?.type === 'lawn' &&
    live.parentId === node.parentId &&
    live.strokes === node.strokes &&
    live.outline === node.outline &&
    live.flowers === node.flowers &&
    live.flowerDensity === node.flowerDensity
  )
}

const patchOf = ({ node, stroke, flowers, segments, path }: LawnStrokeState) => ({
  ...flowers,
  strokes: [
    ...node.strokes,
    ...[...segments, path.points].map((points) => ({ ...stroke, points })),
  ],
})
const pointCount = ({ savedPointCount, segments, path }: LawnStrokeState) =>
  segments.reduce((count, segment) => count + segment.length, savedPointCount) + path.points.length

/** Why the lawn cannot take the stroke so far, checked against the whole lawn's budgets. */
function strokeRefusal(state: LawnStrokeState, nodes: Nodes): LawnBrushRefusal | null {
  if (pointCount(state) > LAWN_LIMITS.maxStrokePoints) return 'point-budget'
  const live = nodes[state.node.id]
  if (!isCurrent(state, nodes)) return 'changed'
  if ((live?.parentId ? nodes[live.parentId] : undefined)?.type !== 'site') return 'no_site'
  const parsed = LawnNode.safeParse({ ...live, ...patchOf(state) })
  if (!parsed.success) return 'invalid-stroke'
  try {
    planLawn(parsed.data, nodes, state.memo)
    return null
  } catch (error) {
    if (!(error instanceof LawnBuildError)) throw error
    return error.code
  }
}

/** The single lawn a press lands in. */
function lawnAt(point: Point, siteId: string | null, nodes: Nodes): LawnNode | null {
  const lawns = queryNodes<LawnNode>(nodes, {
    type: 'lawn',
    ...(siteId ? { parentId: siteId } : {}),
  }).filter((node) => node.visible !== false && plantingContains(node.outline, point[0], point[1]))
  return lawns.length === 1 ? lawns[0]! : null
}

const refuse = (code: LawnBrushRefusal, full = false): DrawingRecipeReply<LawnStrokeState> => ({
  accepted: false,
  refusal: lawnRefusalMessage(code, defaultI18n),
  full,
})
const ignored = { accepted: false } as const

function keep(state: LawnStrokeState): DrawingRecipeReply<LawnStrokeState> {
  return {
    accepted: true,
    edit: { changes: [{ id: state.node.id, data: patchOf(state) }] },
    next: { state },
    ...(pointCount(state) >= LAWN_LIMITS.maxStrokePoints * 0.9 && {
      notice: lawnNearBudgetMessage(defaultI18n),
    }),
  }
}

/**
 * Lawn painting: a press inside one lawn starts a Site-space vector stroke, samples are compressed
 * against the raw pointer path and preflighted through `planLawn`, a sample that does not fit a
 * budget ends the stroke with what was painted so far, and a camera move ends the current segment
 * so painting resumes where the pointer lands, never bridged. The release writes the stroke list
 * once; hand and agent strokes share one saved representation.
 */
export const lawnStroke: DrawingRecipe<LawnStrokeState> = (input) => {
  const { action, point, nodes, state } = input
  if (!state) {
    const { shiftKey, ctrlKey, metaKey } = input.modifiers
    if (shiftKey || ctrlKey || metaKey) return ignored
    const node = lawnAt(point, input.parentId, nodes)
    if (!node) return refuse('target')
    const { radiusM, effect, strength, flowerSpecies, flowerDensity } = input.options
    const parsed = LawnStroke.safeParse({
      ...{ radiusM: Number(radiusM), effect, strength: Number(strength) },
      points: [point],
    })
    if (!parsed.success || !validPoint(point)) return refuse('invalid-stroke')
    const savedPointCount = node.strokes.reduce((count, saved) => count + saved.points.length, 0)
    const flowers =
      effect === 'more-flowers' && flowerSpecies && flowerSpecies !== 'existing'
        ? {
            flowers: [{ species: flowerSpecies as FlowerSpecies, share: 1 }],
            flowerDensity: Number(flowerDensity),
          }
        : {}
    if (savedPointCount >= LAWN_LIMITS.maxStrokePoints) return refuse('point-budget')
    const configured = LawnNode.safeParse({ ...node, ...flowers })
    if (!configured.success) return refuse('invalid-stroke')
    if (
      effect === 'more-flowers' &&
      (!configured.data.flowers.length || configured.data.flowerDensity <= 0)
    )
      return refuse('flowers-required')
    const started: LawnStrokeState = {
      ...{ node, stroke: parsed.data, flowers, savedPointCount, path: startPath(point) },
      ...{ segments: [], detached: false, memo: {} },
    }
    const refusal = strokeRefusal(started, nodes)
    return refusal ? refuse(refusal) : keep(started)
  }
  if (action === 'finish') return ignored
  if (action === 'interrupt') return keep({ ...state, detached: true })
  if (action === 'replan') return isCurrent(state, nodes) ? keep(state) : ignored
  let next = state
  if (action === 'sample') {
    if (!validPoint(point)) return refuse('invalid-stroke')
    const last = state.path.points.at(-1)!
    if (state.detached)
      // After a camera move the ground under the pointer is somewhere else: start a new segment.
      next = {
        ...state,
        segments: [...state.segments, state.path.points],
        path: startPath(point),
        detached: false,
      }
    else if (last[0] === point[0] && last[1] === point[1]) return ignored
    else next = { ...state, path: extendPath(state.path, point, state.stroke.radiusM) }
  }
  // Out of budget: keep what was painted and take no more samples. The release asks once more, of
  // the ground as it is by then.
  const refusal = strokeRefusal(next, nodes)
  return refusal ? refuse(refusal, true) : keep(next)
}
