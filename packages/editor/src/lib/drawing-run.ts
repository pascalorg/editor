import {
  type AnyNode,
  type AnyNodeId,
  type DrawnOutline,
  type DrawnRunBase,
  type EditGesture,
  generateId,
  type HandleEditPlan,
  type PlacementEditPlan,
  placementEditChanges,
  placementEditSelection,
  TUNING,
  useScene,
} from '@pascal-app/core'
import { isSnappingOff } from '../store/use-editor'
import { clearHandleReadout, useHandleReadout } from '../store/use-handle-readout'
import type { DrawingInput, DrawingPoint, DrawingPreview } from './drawing-family'
import { rectangleRing } from './drawing-outline'
import { clearJoinedEndFeedback, joinedEndRadius } from './joined-end-snap'
import { nodeWith } from './node-with'
import { type RunningGesture, runGesture } from './run-gesture'
import { triggerSFX } from './sfx-bus'
import { editKey } from './shown-edit'
import { wallRunDirection } from './wall-run-snap'

type PlanPoint = [number, number]
type Nodes = Readonly<Record<string, AnyNode>>
export type RunSource = Extract<DrawnOutline['source'], 'line' | 'polygon' | 'rectangle'>

const MAX_POINTS = 64
/** The shortest leg a click places. */
const MIN_LEG = 0.01
/** What a click would write, as every drag shows its own. */
const editOf = (plan: PlacementEditPlan): HandleEditPlan => ({
  changes: placementEditChanges(plan),
  writes: [],
  drafts: [],
  get rooms() {
    return plan.rooms
  },
})
/** All a plan makes, whatever ids and running numbers it gives it. */
const lookOf = (
  { plan, reason }: { plan: PlacementEditPlan | null; reason?: string },
  nodes: Nodes,
) => {
  if (!plan) return reason
  const { create, ...changes } = placementEditChanges(plan)
  const unnamed = create.map(({ node, ...op }) => ({ ...op, node: { ...node, name: '' } }))
  return editKey({ changes: { ...changes, create: unnamed }, rooms: plan.rooms }, nodes)
}
/** How near its first point an outline closes. */
const closeBy = (alt: boolean) => (alt || isSnappingOff() ? TUNING.wall.touch : TUNING.wall.join)
const apart = (a: PlanPoint, b: PlanPoint) => Math.hypot(a[0] - b[0], a[1] - b[1])

/**
 * The draft of a kind whose ends join what they land on. The pointer only moves the sides it
 * draws; the whole drawing is planned once, by the click that places it, in one undo step. A
 * pulled run is the exception: it places leg by leg, each one from the last one's end.
 */
export function createRunController<Base extends DrawnRunBase>(args: {
  source: RunSource
  /** The armed kind's node, defaults included; read again for every plan. */
  seed: () => AnyNode
  create: (
    node: AnyNode,
    nodes: Readonly<Record<string, AnyNode>>,
    drawn: DrawnOutline,
  ) => PlacementEditPlan
  /** The drafted sides' own fields, such as the thickness they are drawn at. */
  look?: (node: AnyNode) => Partial<AnyNode>
  snap: (
    input: DrawingInput,
    points: readonly PlanPoint[],
    run: { start: PlanPoint; reference: PlanPoint | null } | undefined,
  ) => { point: PlanPoint; targetIds: string[] }
  /** Whether a leg only goes along what already stands, so that it moves on without building. */
  covered: (start: PlanPoint, end: PlanPoint) => boolean
  /** Where a drawing started at a point stands. */
  baseAt: (point: PlanPoint, targetIds: readonly string[]) => Base
  /** Read again at each input: the node it is pulled from can be moved or taken away meanwhile. */
  pull?: () => {
    start: PlanPoint
    reference: PlanPoint
    base: Base
    startFrom: (start: PlanPoint, reference: PlanPoint) => void
    goOn: (legId: AnyNodeId) => void
    end: () => void
  } | null
  onPreview: (preview: DrawingPreview | null) => void
}) {
  const { source } = args
  let pull = args.pull?.() ?? null
  let seed = args.seed()
  let points: PlanPoint[] = pull ? [pull.start] : []
  let base: Base | null = pull?.base ?? null
  let reference: PlanPoint | null = pull?.reference ?? null
  let cursor: PlanPoint | null = null
  let input: DrawingInput | null = null
  let reason: string | undefined
  let placed: string[] = []
  /** Where a pulled run began: the first leg's own start, once that stands. */
  let first: string | null = null
  let running: RunningGesture<DrawingInput> | null = null
  let pending: PlacementEditPlan | null = null
  let preview: DrawingPreview | null = null
  const identities: string[] = []
  /** The scene the drawing is shown in, and what it makes there. */
  let seen: Nodes | null = null
  let planned: {
    nodes: Nodes
    place: string
    plan: PlacementEditPlan | null
    reason?: string
  } | null = null

  const origin = (): PlanPoint => {
    const leg = first ? useScene.getState().nodes[first as AnyNodeId] : undefined
    return leg && 'start' in leg ? (leg.start as PlanPoint) : (pull?.start ?? points[0]!)
  }
  const height = () => base?.elevation ?? 0
  const lift = ([x, z]: PlanPoint): DrawingPoint => [x, height(), z]
  const sides = (vertices: readonly PlanPoint[]): AnyNode[] =>
    vertices.slice(1).flatMap((end, index) => {
      const start = vertices[index]!
      if (apart(start, end) < MIN_LEG) return []
      identities[index] ??= generateId(seed.type)
      return [nodeWith(seed, args.look?.(seed), { id: identities[index], start, end })]
    })
  const publish = () => {
    const ring =
      source === 'rectangle' && points[0] && cursor ? rectangleRing(points[0], cursor) : null
    const vertices = ring ? [...ring, ring[0]!] : cursor ? [...points, cursor] : points
    preview = {
      points: points.map(lift),
      cursor: cursor && lift(cursor),
      area: false,
      nodes: points.length ? sides(vertices) : [],
      parentId: seed.parentId,
      drafts: [],
      overrides: {},
      lift: height(),
      ...(ring && { outline: ring.map(lift) }),
      valid: !reason,
      reason,
    }
    args.onPreview(preview)
    const plan = points.length && cursor && !reason ? (planned?.plan ?? null) : null
    useHandleReadout.setState({ edit: plan && outline() ? editOf(plan) : null })
  }
  const reset = () => {
    clearJoinedEndFeedback()
    clearHandleReadout()
    points = []
    base = null
    reference = null
    cursor = null
    reason = undefined
    placed = []
    first = null
    preview = null
    args.onPreview(null)
  }
  const edit: EditGesture<DrawingInput> = {
    begin() {},
    preview(next) {
      input = next
      seen = useScene.getState().nodes
      const before = cursor
      const run =
        points.length && (pull || source === 'polygon') ? { start: origin(), reference } : undefined
      const caught = args.snap(next, points, run)
      cursor = caught.point
      if (!points.length) base = args.baseAt(cursor, caught.targetIds)
      else if (before && apart(before, cursor) > 1e-9) triggerSFX('sfx:grid-snap')
      planOutline()
      publish()
      return {}
    },
    commit(tx) {
      if (!pending) return
      const changes = placementEditChanges(pending)
      tx.applyNodeChanges({ ...changes, delete: changes.delete.filter((id) => tx.get(id)) })
    },
    cancel: reset,
  }
  /** Nothing of a pull is drawn from where the leg before it no longer ends. */
  const follow = () => {
    if (!pull) return true
    const now = args.pull!()
    if (!now) {
      cancel()
      return false
    }
    pull = now
    points = [now.start]
    reference = now.reference
    // The run stays on what its first leg stands on.
    if (!placed.length) base = now.base
    return true
  }
  const move = (next: DrawingInput) => {
    if (!follow()) return
    if (!running?.active)
      running = runGesture(edit, {
        kind: 'family-draw',
        keepSelection: true,
        hovering: () => points.length === 0,
      })
    running.preview(next)
  }
  const planOf = (
    vertices: PlanPoint[],
    open: boolean,
    nodes: Nodes = useScene.getState().nodes,
  ) => {
    seed = args.seed()
    try {
      const plan = args.create(seed, nodes, {
        source,
        polygon: vertices,
        open,
        turned: false,
        run: {
          joinRadius: joinedEndRadius(!!input?.alt),
          base: base!,
          cap: input?.cap ?? null,
          placed,
        },
      })
      return { plan, reason: undefined }
    } catch (error) {
      return { plan: null, reason: error instanceof Error ? error.message : String(error) }
    }
  }
  /** What a click where the pointer is would build; null while it only starts or adds a corner. */
  const outline = (): [vertices: PlanPoint[], open: boolean] | null => {
    const last = points.at(-1)
    if (!last || !cursor || source === 'polygon') return null
    if (source === 'rectangle') return [rectangleRing(last, cursor), false]
    return apart(cursor, last) < MIN_LEG ? null : [[last, cursor], true]
  }
  /** Plans what is shown, once for each place and each scene: a click there builds this plan. */
  const planOutline = (): PlacementEditPlan | null => {
    const of = outline()
    if (!of) {
      reason = undefined
      return null
    }
    const { nodes } = useScene.getState()
    const { id: _id, ...fields } = args.seed()
    const place = JSON.stringify([of, base, input?.alt, input?.cap, fields])
    if (planned?.nodes !== nodes || planned.place !== place)
      planned = { nodes, place, ...planOf(...of) }
    reason = planned.reason
    return planned.plan
  }
  /** Written to since it was shown, the scene can take the drawing otherwise: that is shown first. */
  const asShown = (): boolean => {
    const before = seen
    const { nodes } = useScene.getState()
    if (!input || !cursor || !points.length || !before || before === nodes) return true
    const look = (nodes: Nodes) =>
      lookOf(planOf(...(outline() ?? [[...points, cursor!], true]), nodes), nodes)
    const was = look(before)
    move(input)
    return !!cursor && was === look(nodes)
  }
  const tell = ({ plan, reason: refused }: ReturnType<typeof planOf>) => {
    reason = refused
    if (refused) publish()
    return plan
  }
  const place = (plan: PlacementEditPlan | null): string[] => {
    if (!plan || !running?.active) return []
    pending = plan
    running.commit()
    running = null
    pending = null
    triggerSFX('sfx:structure-build')
    return placementEditSelection(plan)
  }
  /** A pulled run ends the same way however it stops. */
  const over = <T>(result: T): T => {
    reset()
    pull?.end()
    return result
  }
  const cancel = () => {
    const drawn = points.length > 0
    running?.cancel()
    running = null
    over(undefined)
    return drawn
  }
  const finish = (): string[] => {
    // An unfinished line or rectangle is dropped; an open polygon keeps the sides it has.
    if (source !== 'polygon' || points.length < 2) {
      cancel()
      return []
    }
    if (!asShown()) return []
    const ids = place(tell(planOf(points, true)))
    if (ids.length) reset()
    return ids
  }
  const click = (next: DrawingInput, double = false): string[] => {
    if (double && points.length) return finish()
    if (!asShown()) return []
    move(next)
    if (!running?.active || !cursor) return []
    const point = cursor
    const last = points.at(-1)
    if (!last) {
      points = [point]
      input = { ...next, length: null, heading: null }
      triggerSFX('sfx:structure-build-start')
      publish()
      return []
    }
    if (source === 'rectangle') {
      const ids = place(planOutline())
      if (ids.length) reset()
      return ids
    }
    if (apart(point, last) < MIN_LEG) return []
    if (source === 'line') {
      const plan = planOutline()
      const ids = place(plan)
      if (!ids.length) {
        // Nothing to build along what stands: the leg measures out where the next one branches off.
        if (plan || !args.covered(last, point)) return []
        points = [point]
        input = { ...next, length: null, heading: null }
        reason = undefined
        const along = wallRunDirection(last, point)
        if (along) pull?.startFrom(point, along)
        clearJoinedEndFeedback()
        triggerSFX('sfx:grid-snap')
        publish()
        return []
      }
      const leg = plan!.node as AnyNode & { start: PlanPoint; end: PlanPoint }
      placed = [...placed, ...ids]
      if (!pull || plan!.complete || apart(leg.end, origin()) <= closeBy(false)) return over(ids)
      first ??=
        ids.find((id) => {
          const side = useScene.getState().nodes[id as AnyNodeId]
          return side && 'start' in side && apart(side.start as PlanPoint, last) < MIN_LEG
        }) ?? leg.id
      identities.length = 0
      input = { ...next, length: null, heading: null }
      pull.goOn(leg.id as AnyNodeId)
      if (running?.active !== true) move(input)
      return ids
    }
    const closes = points.length >= 3 && apart(point, points[0]!) <= closeBy(!!next.alt)
    // Only asking: a refusal is no reason to stop a run that still goes on.
    const plan = closes ? tell(planOf(points, false)) : planOf([...points, point], true).plan
    if (closes || plan?.complete) {
      const ids = place(plan)
      if (ids.length) reset()
      return ids
    }
    if (points.length >= MAX_POINTS) return []
    reference = wallRunDirection(last, point)
    points = [...points, point]
    input = { ...next, length: null, heading: null }
    triggerSFX('sfx:structure-build-start')
    publish()
    return []
  }
  return {
    move,
    click,
    finish,
    cancel,
    leave() {
      if (!cursor) return
      cursor = null
      input = null
      clearJoinedEndFeedback()
      publish()
    },
    refresh() {
      if (input) move(input)
    },
    /** Takes the last corner back; a leg already placed stays, undo has it. */
    backspace() {
      if (points.length < 2) {
        if (!pull && points.length) cancel()
        return
      }
      points = points.slice(0, -1)
      reference = points.length > 1 ? wallRunDirection(points.at(-2)!, points.at(-1)!) : null
      if (input) move(input)
      else publish()
    },
    cycleRay() {},
    rising: () => false,
    toggleVertical() {},
    /** Where the drawing under way stands; null before its first point. */
    base: () => (points.length ? base : null),
    preview: () => preview,
  }
}
