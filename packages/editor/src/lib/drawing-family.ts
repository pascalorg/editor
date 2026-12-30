import {
  type AnyNode,
  bestJoin,
  type DrawingPlan,
  type DrawnOutline,
  type DrawnRunBase,
  type EditGesture,
  type GridEvent,
  generateId,
  defaultI18n as i18n,
  linkPorts,
  MIN_OUTLINE_AREA,
  nodeRegistry,
  type PlacementDefinition,
  type PlacementEditPlan,
  placementEditChanges,
  placementEditPreview,
  placementEditSelection,
  pointInPolygon2D,
  remoteSceneChanges,
  surfacesOf,
  TUNING,
  useScene,
  withPortPlacementLinks,
} from '@pascal-app/core'
import type { RootState } from '@react-three/fiber'
import { commitOrSay } from './commit-or-say'
import { portReach } from './dragged-port'
import { type OutlineSource, pickDrawingOutline, rectangleRing } from './drawing-outline'
import {
  clearDrawingContinuation,
  type DrawingEdit,
  type LegInput,
  type LegNext,
  type LegRecipe,
  type LegSample,
} from './drawing-recipe'
import { type drawingSnapTargets, snapDrawingPoint, turnLeg } from './drawing-snap'
import { worldRayOf } from './family-surface-point'
import { same, samePointer } from './gesture-changes'
import { getGridEventScreenProjection } from './grid-event-presentation'
import { nodeWith } from './node-with'
import { type PlacePointer, poseOf } from './placement-scene'
import { quantize } from './placement-snap'
import { pickLeg, type RunGuide, stepDirection, verticalRoute } from './run/run-pick'
import { type PreviewGesture, type RunningGesture, runGesture } from './run-gesture'
import { sayChanged } from './say-changed'
import { triggerSFX } from './sfx-bus'
import { editKey } from './shown-edit'
import { clearSurfacePlanSnapFeedback } from './surface-plan-snap'

export type DrawingDefinition = Extract<
  PlacementDefinition,
  { family: 'draw-along-path' | 'draw-area' }
>
export type DrawingPoint = [number, number, number]
export type DrawingInput = {
  point: DrawingPoint
  event?: GridEvent
  canvas?: Pick<RootState, 'camera' | 'gl'>
  sample?: LegSample
  modifiers?: LegInput<unknown>['modifiers']
  screen?: [number, number]
  screenY?: number
  gridStep: number
  angleSnap: boolean
  alt?: boolean
  length?: number | null
  /** A typed direction for the next leg, in radians from +x towards +z. */
  heading?: number | null
  supportElevation?: number | null
  /** What the storey itself stands on there: `supportElevation` where nothing is built on it. */
  storeyElevation?: number | null
  magnetic?: boolean
  /** The pointer itself, in the parent's frame: what it is on, at any height. */
  pointer?: PlacePointer
  targets?: ReturnType<typeof drawingSnapTargets>
  /** The surface the pointer points at, for what may stand no higher; level-local. */
  cap?: number | null
}
export type DrawingPreview = {
  guide?: RunGuide
  sample?: LegSample
  points: DrawingPoint[]
  cursor: DrawingPoint | null
  /** Whether what is drawn closes on itself. */
  area: boolean
  /** Whether it runs through its points as one curve. */
  curve?: boolean
  /** What the drawing would make; none until its kind could build it. */
  nodes: AnyNode[]
  /** The node the points are measured from. */
  parentId: string | null
  /** What each node's plan creates besides it: drawn with it, committed with it. */
  drafts: AnyNode[]
  overrides: Record<string, Partial<AnyNode>>
  /** How high what the pointer is on lies, where that is not what the drawing stands on. */
  pointed?: number | null
  /** How high the drafted nodes stand over the parent's plan, before the kind settles them. */
  lift?: number
  /** The ring being drawn when it is not the clicked points: a rectangle, a room or an arc. */
  outline?: DrawingPoint[]
  /** The nodes a picked boundary comes from. */
  targetIds?: string[]
  valid: boolean
  reason?: string
}
const distance = (a: DrawingPoint, b: DrawingPoint) => Math.hypot(...a.map((v, i) => v - b[i]!))
/** Two points this near are one. */
const SAME = 0.01
/** How near a corner already drawn the pointer lands on it, where the kind has no reach of its own. */
const REACH = 0.05
const plan = (p: DrawingPoint): [number, number] => [p[0], p[2]]
const area = (ring: DrawingPoint[]) =>
  Math.abs(
    ring.reduce((sum, p, i) => {
      const next = ring[(i + 1) % ring.length]!
      return sum + p[0] * next[2] - next[0] * p[2]
    }, 0),
  ) / 2

function legDraft() {
  const ids = new Map<string, string>()
  return {
    id(kind: string, role: string) {
      const key = JSON.stringify([kind, role])
      if (!ids.has(key)) {
        const minted = nodeRegistry.get(kind)?.schema.shape.id.safeParse(undefined)
        ids.set(key, minted?.success ? minted.data : generateId(kind))
      }
      return ids.get(key)!
    },
    next: null as LegNext<unknown> | null,
    ids,
  }
}

type DrawingSeed =
  | { node: AnyNode; definition: DrawingDefinition; leg?: never }
  | {
      node?: never
      definition?: never
      leg: {
        recipe: LegRecipe<unknown>
        kind: string
        defaults: (patch: Record<string, unknown>) => void
        parentId: string
        options: () => LegInput<unknown>['options']
        placed: (selection: readonly string[] | undefined, leave: boolean) => void
      }
    }

/** A single transient draft, shared by plan and canvas input. */
export function createDrawingFamilyController(
  args: DrawingSeed & {
    hole?: boolean
    /** A draw-area outline other than the polygon; `turned` is read live. */
    outline?: {
      source: Exclude<OutlineSource, 'polygon' | 'line' | 'curve'>
      below: boolean
      turned: () => boolean
      /** What to say at a point where a rectangle can start and another outline would fit. */
      advice?: (point: [number, number]) => string | undefined
    }
    /** Draws one node through all the points instead of one for each leg. */
    curve?: boolean
    /** Whether one leg is a whole drawing; read live. */
    single?: () => boolean
    /** A line of the storey: where its points land, and what one started there stands on. */
    line?: {
      snap: (raw: [number, number], start: [number, number] | undefined, alt: boolean) => number[]
      baseAt: (point: [number, number]) => DrawnRunBase
    }
    onPreview: (preview: DrawingPreview | null) => void
  },
) {
  const { outline, curve, line, leg } = args
  const definition = args.definition
  const least = line ? SAME : REACH
  const close = (a: DrawingPoint, b: DrawingPoint) => distance(a, b) < least
  const typed = (next: DrawingInput | null) => next?.length != null || next?.heading != null
  /**
   * Whether a point lands on a corner drawn before it. A typed one ends where it was typed, and one
   * already placed is where it is.
   */
  const meets = (point: DrawingPoint, corner: DrawingPoint, next = input) =>
    distance(point, corner) < (typed(next) || points.includes(point) ? SAME : least)
  const draft = legDraft()
  let forced: DrawingPoint | undefined
  let snapshot = useScene.getState().nodes
  let locked: { surface?: LegSample['surface']; nodes: typeof snapshot } = { nodes: snapshot }
  // Only the initial handle may supply a synthetic collar. Escape and a successful
  // leg both retire it, even while the same tool stays mounted.
  let armed = leg?.recipe.section && leg.options().continuation
  let points: DrawingPoint[] = []
  let cursor: DrawingPoint | null = null
  let input: DrawingInput | null = null
  let ray: number | null = null
  // Undefined is level. Null is vertical without a pointer height yet.
  let verticalOrigin: number | null | undefined
  let supportElevation: number | null = null
  let storeyElevation: number | null = null
  let base: DrawnRunBase | null = null
  let running: RunningGesture<DrawingInput | null> | null = null
  let preview: DrawingPreview | null = null
  let pending: PlacementEditPlan[] = []
  const identities: string[] = args.node ? [args.node.id] : []
  let committed: string[] = []
  let chainStart: DrawingPoint | null = null
  const isArea = definition?.family === 'draw-area'
  let seed = args.node as AnyNode & Record<string, unknown>
  const perLeg =
    definition?.family === 'draw-along-path' &&
    !curve &&
    ('start' in seed || definition.options.ends === 'ports')
  const heard = isArea || !!line
  /** The most points one shape takes; a curve runs through any number. */
  const most = curve ? Number.POSITIVE_INFINITY : 64
  const picks = !!outline && outline.source !== 'rectangle'
  let closed = false
  let drawn: DrawnOutline | null = null
  /** The outline the cursor would commit: the rectangle to it, or the boundary under it. */
  const readOutline = (): { ring: DrawingPoint[]; targetIds?: string[]; reason?: string } => {
    drawn = null
    if (!outline || !cursor) return { ring: [] }
    const at = plan(cursor)
    const y = cursor[1]
    const lift = (ring: DrawnOutline['polygon']) => ring.map(([x, z]): DrawingPoint => [x, y, z])
    if (outline.source === 'rectangle') {
      const [first] = points
      if (!first) return { ring: [], reason: outline.advice?.(at) }
      const polygon = rectangleRing(plan(first), at)
      drawn = { source: 'rectangle', polygon, turned: outline.turned() }
      return { ring: lift(polygon) }
    }
    const found = pickDrawingOutline(
      outline.source,
      seed.parentId!,
      useScene.getState().nodes,
      at,
      outline.below,
    )
    if ('reason' in found) return { ring: [], reason: found.reason }
    const { targetIds, ...pick } = found.pick
    drawn = { ...pick, turned: outline.turned() }
    return { ring: lift(pick.polygon), targetIds }
  }
  let writing: DrawingEdit | undefined
  const reset = () => {
    if (leg) {
      draft.next = null
      forced = undefined
      draft.ids.clear()
      input = null
      pointer = shown = resting = undefined
    }
    closed = false
    drawn = null
    clearSurfacePlanSnapFeedback()
    points = []
    committed = []
    chainStart = null
    cursor = null
    ray = null
    verticalOrigin = undefined
    supportElevation = null
    storeyElevation = null
    base = null
    preview = null
    args.onPreview(null)
    if (leg && armed) {
      // An inspector can already have handed the next draft a different socket.
      if (leg.options().continuation === armed) clearDrawingContinuation(leg.kind)
      armed = undefined
    }
  }
  const nodesFor = (vertices: DrawingPoint[]): AnyNode[] => {
    const context = { nodes: useScene.getState().nodes, supportElevation, storeyElevation }
    const make = (patch: Record<string, unknown>, index = 0) => {
      identities[index] ??= generateId(seed.type)
      const node = nodeWith(seed, patch, { id: identities[index] })
      return nodeWith(node, definition?.placedFields?.(node, context))
    }
    if (isArea) {
      const polygon = vertices.map(plan)
      if (args.hole) return [nodeWith(seed, { holes: [...(seed.holes as number[][][]), polygon] })]
      return [
        make({
          polygon,
          ...(supportElevation !== null && !definition?.placedFields
            ? { elevation: supportElevation }
            : {}),
        }),
      ]
    }
    if (curve && vertices.length < 2) return []
    if (curve || Array.isArray(seed.path)) {
      const dimensions = curve ? 2 : ((seed.path as number[][])[0]?.length ?? 3)
      const loop =
        closed ||
        (definition?.family === 'draw-along-path' &&
          definition?.options.closable &&
          vertices.length > 3 &&
          meets(vertices.at(-1)!, vertices[0]!))
      const path = loop && meets(vertices.at(-1)!, vertices[0]!) ? vertices.slice(0, -1) : vertices
      return [
        make({
          path: path.map((p) => (dimensions === 2 ? plan(p) : p)),
          ...('closed' in seed ? { closed: loop } : {}),
        }),
      ]
    }
    return vertices.slice(1).map((end, i) =>
      make(
        {
          start: (seed.start as number[])?.length === 3 ? vertices[i] : plan(vertices[i]!),
          end: (seed.end as number[])?.length === 3 ? end : plan(end),
        },
        i,
      ),
    )
  }
  const valid = (vertices: DrawingPoint[]) => {
    if (vertices.length < (isArea ? 3 : 2)) return false
    if (isArea && area(vertices) < MIN_OUTLINE_AREA) return false
    if (
      args.hole &&
      !vertices.every((p) => pointInPolygon2D(plan(p), seed.polygon as [number, number][]))
    )
      return false
    // A picked boundary can follow a curve in steps this fine.
    if (picks) return true
    return vertices.slice(1).every((p, i) => !close(p, vertices[i]!))
  }
  /**
   * Whether the kind's own builders can take a drafted node. The first corners of an area, or corners
   * on one line, are no outline yet: both views show the drawn line and nothing else.
   */
  const buildable = (vertices: DrawingPoint[], node: AnyNode) =>
    (!isArea || valid(vertices)) &&
    nodeRegistry.forNode(node)?.schema.safeParse(node).success !== false
  const snap = (next: DrawingInput): DrawingPoint => {
    clearSurfacePlanSnapFeedback()
    const raw = next.point
    // A picked boundary lies where it lies: the pointer only says which one.
    if (picks) {
      supportElevation = next.supportElevation ?? null
      storeyElevation = next.storeyElevation ?? null
      return [raw[0], next.supportElevation ?? raw[1], raw[2]]
    }
    // A rectangle's second corner sets no direction from the first.
    const start = outline ? undefined : points.at(-1)
    const step = next.alt ? 0 : next.gridStep
    const q = (v: number) => quantize(v, step)
    const y = (start ?? points[0])?.[1] ?? next.supportElevation ?? raw[1]
    if (start && verticalOrigin !== undefined && !next.alt) {
      const rise =
        next.screenY != null && verticalOrigin != null
          ? (verticalOrigin - next.screenY) / 100
          : raw[1] - start[1]
      const y =
        next.length == null ? q(start[1] + rise) : start[1] + (rise < 0 ? -1 : 1) * next.length
      return [start[0], y, start[2]]
    }

    if (
      !next.alt &&
      next.length == null &&
      next.heading == null &&
      definition?.family === 'draw-along-path' &&
      definition.options.ends === 'ports'
    ) {
      const { nodes } = useScene.getState()
      const end = { position: raw, system: linkPorts(seed)?.[0]?.system }
      const offers = (next.targets?.ports ?? []).flatMap((port) => {
        const part = nodes[port.nodeId]
        return part ? [{ a: { end }, b: { part, end: port } }] : []
      })
      const caught = bestJoin(offers, {
        nodes,
        within: portReach(TUNING.host.connection),
        pointer: next.pointer,
      })
      if (caught) return [...caught.b.end.position]
    }
    let result: DrawingPoint = [q(raw[0]), y, q(raw[2])]
    const from = start ? plan(start) : undefined
    const caught =
      line && next.length == null && (next.alt || ray == null)
        ? // A curve goes nowhere straight: its points take no direction from the last.
          line.snap(plan(raw), curve ? undefined : from, !!next.alt)
        : snapDrawingPoint(
            plan(raw),
            plan(result),
            next.alt ? undefined : next.targets,
            next.magnetic ?? false,
            {
              start: from,
              angle: !next.alt && !curve && next.angleSnap,
              ray: next.alt ? null : ray,
              length: next.length,
              kind: seed.type,
            },
          )
    if (line && !start) {
      base = line.baseAt([caught[0]!, caught[1]!])
      return [caught[0]!, base.elevation ?? 0, caught[1]!]
    }
    if (start && next.heading != null) {
      const [x, z] = turnLeg(points.map(plan), [caught[0]!, caught[1]!], next.heading, next.length)
      return [x, y, z]
    }
    result = [caught[0]!, result[1], caught[1]!]
    if (!next.alt && !typed(next)) {
      const targets = chainStart ? [chainStart, ...points] : points
      const target = targets.find((p) => meets(result, p, next))
      if (target) return [...target]
    }
    return result
  }
  const publish = () => {
    const picked = readOutline()
    // Back on its first corner, an area is the ring already drawn: that click closes it.
    const closes = isArea && cursor && points.length >= 3 && meets(cursor, points[0]!)
    const vertices = outline
      ? picked.ring
      : cursor && !closes && (!points.length || !close(cursor, points.at(-1)!))
        ? [...points, cursor]
        : [...points]
    let nodes = nodesFor(vertices)
    const plans: PlacementEditPlan[] = []
    let reason: string | undefined =
      picked.reason ??
      (vertices.length > most && !outline
        ? i18n._({
            id: 'editor.drawing.pointLimit',
            message: 'Limit of 64 points reached. Finish the shape or remove a point.',
          })
        : undefined)
    if (valid(vertices) && !reason) {
      try {
        for (const node of nodes) {
          const plan = planFor(node, vertices)
          if ('selectExisting' in plan) picked.targetIds = [plan.selectExisting]
          else plans.push(plan)
        }
        nodes = plans.map((entry) => entry.node)
        reason =
          nodes
            .map((node) => definition?.validate?.(node, useScene.getState().nodes))
            .find(Boolean) ?? undefined
      } catch (error) {
        reason = error instanceof Error ? error.message : String(error)
      }
    }
    const ready = valid(vertices) && !reason
    if (!ready) nodes = nodes.filter((node) => buildable(vertices, node))
    // One plan per drafted node: its creates join the drafts, its changes the overrides.
    const drafts = ready ? plans.map((entry) => placementEditPreview(entry)) : []
    const planned = new Set(nodes.map((node) => node.id))
    preview = {
      points: [...points],
      cursor,
      area: isArea,
      curve,
      ...(line && { pointed: input?.cap }),
      nodes,
      parentId: seed.parentId,
      drafts: drafts.flatMap((entry) => entry.draftNodes).filter((node) => !planned.has(node.id)),
      overrides: Object.assign({}, ...drafts.map((entry) => entry.overrides)),
      ...(outline && { outline: picked.ring, targetIds: picked.targetIds }),
      valid: ready,
      reason,
    }
    args.onPreview(preview)
    if (!drafts.length) return { draftNodes: preview.nodes }
    return {
      draftNodes: drafts.flatMap((entry) => entry.draftNodes),
      overrides: preview.overrides,
    }
  }
  /** The line itself, with what it stands on, for a kind that plans it. */
  const drawnLine = (vertices: DrawingPoint[]): DrawnOutline | undefined =>
    base
      ? {
          source: curve ? 'curve' : 'polygon',
          polygon: vertices.map(plan),
          open: true,
          turned: false,
          run: { joinRadius: 0, base, cap: null, placed: committed },
        }
      : undefined
  const planFor = (node: AnyNode, vertices: DrawingPoint[]): DrawingPlan =>
    definition?.create?.(node, useScene.getState().nodes, drawn ?? drawnLine(vertices)) ?? { node }
  const commitNode = (node: AnyNode, tx: Parameters<EditGesture<DrawingInput>['commit']>[0]) => {
    if (args.hole) {
      const current = tx.get(seed.id) as typeof seed | undefined
      if (!current || !Array.isArray(current.holes)) return
      tx.updateNode(current.id, {
        holes: [...current.holes, drawn?.polygon ?? points.map(plan)],
        holeMetadata: [
          ...current.holes.map(
            (_, i) => (current.holeMetadata as unknown[] | undefined)?.[i] ?? { source: 'manual' },
          ),
          { source: 'manual' },
        ],
      } as Partial<AnyNode>)
    } else tx.createNode(node)
  }
  const arm = () => ask(null, 'arm').reply
  // The outgoing end is live. A promoted port exists only in the recipe's proposed fitting.
  const follow = () => {
    const { nodes } = useScene.getState()
    if (!nodes[leg!.parentId]) return false
    const start = draft.next?.start
    if (!start || snapshot === nodes) return true
    const { port, body } = start.connection ?? {}
    const id = (port ?? body)?.nodeId ?? start.surface?.hostId ?? committed.at(-1)
    const before = id && snapshot[id],
      now = id && nodes[id]
    // Measured from where the surface was taken up, so small steps add up.
    if (start.surface !== locked.surface) locked = { surface: start.surface, nodes: snapshot }
    if (start.surface?.hostId && hostMoved(start.surface.hostId, locked.nodes))
      draft.next = { ...draft.next!, start: { ...start, surface: null } }
    snapshot = nodes
    if (!id || (!armed && before === now)) return true
    if (!before || !now || before.parentId !== now.parentId) return false
    if (body) return 'path' in before && 'path' in now && same(before.path, now.path)
    if (armed) {
      const reply = arm()
      if (!reply.accepted || !reply.next) return false
      draft.next = reply.next
      points = [...reply.next.points]
    } else if (port) {
      const live = linkPorts(now)?.find((p) => p.id === port.id)
      if (!live) return false
      const point: DrawingPoint = [...live.position]
      const connection = { port: { ...live, nodeId: id }, body: null }
      draft.next = {
        ...draft.next!,
        points: [point],
        start: { ...draft.next!.start, point, connection },
      }
      points = [point]
    } else if (!start.surface) return same({ ...before, name: now.name }, now)
    return true
  }
  const selectDirection = (direction: DrawingPoint) => {
    forced = direction
    if (input) move(input)
  }
  const ask = (next: DrawingInput | null, action: LegInput<unknown>['action']) => {
    const { parentId, recipe, options } = leg!
    const { nodes } = useScene.getState()
    const settings = options()
    const start = draft.next?.start ?? null
    let sample = next?.sample ?? null
    let guide: RunGuide | undefined
    if (next && recipe.section) {
      const vertical = verticalRoute(settings, verticalOrigin, next.alt)
      const screen = sample?.view === '2d' && next.screen
      const source = start?.connection?.port?.direction ?? null
      guide = {
        direction: forced,
        select: vertical ? undefined : selectDirection,
        mode: vertical ? 'vertical' : forced || next.angleSnap ? 'angle' : 'free',
        source: vertical || settings.routingMode === 'horizontal' ? null : source,
        screen: screen ? { x: screen[0], y: screen[1], depth: 0 } : undefined,
      }
      // After placing, wait for a new aim. A vertical target can already be above the start.
      const atTarget =
        verticalOrigin === undefined && start?.point[1] === Number(settings.targetElevation ?? 3)
      if (resting && start && !typed(next) && !forced && (!vertical || atTarget))
        return {
          sample: { ...sample!, point: start.point, surface: null },
          guide,
          reply: { accepted: true as const, next: draft.next },
        }
      sample = pickLeg(
        next,
        recipe.section,
        leg!,
        nodes,
        settings,
        start,
        guide,
        preview,
        verticalOrigin,
      )
    }
    const reply: ReturnType<LegRecipe<unknown>['plan']> =
      !nodes[parentId] || (sample?.host && !nodes[sample.host.id])
        ? { accepted: false }
        : recipe.plan({
            length: next?.length,
            action,
            parentId,
            nodes,
            sample,
            points: next ? points : [],
            start: next ? start : null,
            state: draft.next?.state ?? null,
            options: settings,
            modifiers: next?.modifiers ?? { altKey: !!next?.alt },
            id: draft.id,
          })
    return { reply, sample, guide }
  }
  const proposal = ({ reply, sample }: ReturnType<typeof ask>) =>
    reply.accepted && [sample?.connection, reply.next, reply.preview?.() ?? reply.edit]
  let shown: ReturnType<typeof ask> | undefined
  const pointed = ({ screen, event }: DrawingInput) => ({
    screen,
    ray: event && worldRayOf(event, useScene.getState().nodes),
  })
  type Aim = ReturnType<typeof pointed>
  let pointer:
    | (Aim & { nodes: typeof snapshot; changes: number; shown: ReturnType<typeof ask> })
    | undefined
  const hostMoved = (id?: string | null, from = pointer?.nodes) => {
    const nodes = useScene.getState().nodes
    if (!id || !from || from === nodes) return false
    const [a, b] = [poseOf(id, from), poseOf(id, nodes)]
    if (distance(a.position, b.position) > SAME + 1e-9 || !same(a.axes, b.axes)) return true
    const shape = (s: typeof nodes) =>
      s[id] && surfacesOf(s[id], (key) => s[key]).map((face) => [face.frame(0, 0), face.boundary()])
    return !same(shape(from), shape(nodes))
  }
  const standsElsewhere = ({ sample, reply }: ReturnType<typeof ask>, at: DrawingInput) =>
    [
      sample?.surface?.hostId,
      sample?.host?.id ?? at.sample?.host?.id,
      reply.preview?.().node?.parentId,
    ].some((id) => hostMoved(id))
  let resting: Aim | undefined
  const showLeg = (next: DrawingInput) => {
    if (resting && !samePointer(resting, pointed(next))) resting = undefined
    const asked = ask(next, 'hover')
    shown = asked
    const { reply, sample, guide } = asked
    const aim = reply.accepted ? reply.next?.start : undefined
    cursor = aim?.point ?? sample?.point ?? next.point
    // A recipe can resolve a body at another depth, or leave a nearby end free.
    const resolved = aim && aim !== draft.next?.start && aim.connection !== sample?.connection
    const missed = !reply.accepted && !reply.refusal
    if (guide?.screen && sample && (resolved || missed)) {
      const body = aim?.connection?.body
      const plan = body && next.event && getGridEventScreenProjection(next.event)
      if (body && plan) {
        const [a, b, c, d, e, f] = plan.localToScreen
        const [x, y, z] = body.point
        guide.mode = 'snap'
        guide.port = null
        guide.body = true
        guide.snap = { x: a * x + c * z + e, y: b * x + d * z + f, depth: -y }
      } else if (guide.body || (guide.port && !same(sample.point, cursor))) {
        if (missed) cursor = sample.raw
        guide.port = null
        guide.snap = undefined
        guide.body = false
        guide.mode = forced || next.angleSnap ? 'angle' : 'free'
      }
    }
    const checked: DrawingPreview = {
      points: [...points],
      cursor,
      parentId: leg!.parentId,
      area: false,
      nodes: [],
      drafts: [],
      overrides: {},
      sample: sample ?? undefined,
      guide,
      valid: reply.accepted,
      reason: (reply.accepted ? reply.notice : reply.refusal)?.(i18n),
    }
    preview = checked
    const draw = (plan?: DrawingEdit) => {
      const painted = plan ? placementEditPreview(plan) : { draftNodes: [], overrides: {} }
      checked.nodes = painted.draftNodes.slice(0, 1)
      checked.drafts = painted.draftNodes.slice(1)
      checked.overrides = painted.overrides
      args.onPreview(checked)
      // The run draws its own fittings. Trims of stored neighbours belong to the commit.
      return guide
        ? { draftNodes: painted.draftNodes, inputIds: Object.keys(painted.overrides) }
        : painted
    }
    const picture = reply.preview
    return picture ? () => draw(picture()) : draw(reply.accepted ? reply.edit : undefined)
  }
  const edit: PreviewGesture<DrawingInput | null> = {
    begin() {},
    preview(next) {
      if (!next) return {}
      input = next
      if (leg) return showLeg(next)
      cursor = snap(next)
      return publish()
    },
    commit(tx) {
      if (writing) {
        const changes = placementEditChanges(writing)
        // A recipe with its own connection references detaches those ends itself.
        const kind = nodeRegistry.get(leg!.kind)
        const ownsConnections =
          !kind?.schema.shape.links &&
          kind?.capabilities.refs?.some((ref) => ref.role === 'connection')
        tx.applyNodeChanges(
          ownsConnections ? changes : withPortPlacementLinks(useScene.getState().nodes, changes),
        )
      } else if (definition?.family === 'draw-along-path' && definition.options.ends === 'ports') {
        for (const plan of pending) {
          tx.applyNodeChanges(
            withPortPlacementLinks(useScene.getState().nodes, placementEditChanges(plan)),
          )
        }
      } else if (args.hole && pending[0]) commitNode(pending[0].node, tx)
      else if (pending[0]) {
        const changes = placementEditChanges(pending[0])
        tx.applyNodeChanges({
          ...changes,
          delete: changes.delete.filter((id) => tx.get(id)),
        })
      }
    },
    cancel: reset,
  }
  const begin = () => {
    if (!running?.active)
      running = runGesture(edit, {
        kind: 'family-draw',
        keepSelection: true,
        hovering: () => !!leg || (points.length === 0 && committed.length === 0),
        refresh: leg && refresh,
        stale: leg ? () => !follow() : undefined,
      })
    return running
  }
  const move = (next: DrawingInput) => {
    const gesture = begin()
    const previous = cursor
    gesture.preview(next)
    if (leg && shown)
      pointer = {
        ...pointed(next),
        nodes: useScene.getState().nodes,
        changes: remoteSceneChanges(),
        shown,
      }
    if (
      heard &&
      !picks &&
      !next.alt &&
      (line ? points.length : next.gridStep > 0) &&
      previous &&
      cursor &&
      (previous[0] !== cursor[0] || previous[2] !== cursor[2])
    )
      triggerSFX('sfx:grid-snap')
  }
  const aimFromStart = () => {
    const point = points[0]
    if (point) move({ point, sample: { point, raw: point }, gridStep: 0, angleSnap: false })
  }
  const leave = () => {
    if (!cursor && !input) return
    // The clicked points stay; what the pointer was showing goes, on other nodes too.
    running?.preview(null)
    cursor = null
    input = null
    if (preview)
      preview = {
        ...preview,
        cursor: null,
        valid: true,
        reason: undefined,
        guide: undefined,
        sample: undefined,
        nodes: [],
        drafts: [],
        overrides: {},
        outline: undefined,
        targetIds: [],
      }
    args.onPreview(preview)
  }
  const refresh = () => {
    if (leg && !input?.event)
      return draft.next && verticalRoute(leg.options(), verticalOrigin) ? aimFromStart() : leave()
    if (!input) return
    if (!shown || !standsElsewhere(shown, input)) return running?.preview(input)
    preview = null
    args.onPreview(null)
  }
  const accept = (next: DrawingInput, action: 'click' | 'finish') => {
    if (writing || useScene.getState().readOnly) return []
    const { placed, recipe } = leg!
    // After a leg nothing is drawn until the pointer aims again.
    const drawn = shown?.reply
    if (action === 'finish' && drawn?.accepted && drawn.next === draft.next) return []
    resting = undefined
    const { nodes } = useScene.getState()
    const asked = ask(next, action)
    const { reply, guide } = asked
    const proposed = reply.accepted ? reply.edit : undefined
    // A tap elsewhere can arrive without a preceding move. Check the drawing and anything the
    // live edit would remove against what stood there when the pointer last moved.
    if (pointer && pointer.nodes !== nodes && samePointer(pointer, pointed(next))) {
      const live = recipe.section ? asked : ask(next, 'replan')
      const removed =
        proposed?.removals?.length && placementEditChanges({ removals: proposed.removals })
      const gone = (from: typeof nodes) => removed && editKey({ changes: removed }, from)
      const { sample } = pointer.shown
      const moved = standsElsewhere(pointer.shown, next)
      const tolerance =
        !draft.next && sample?.surface?.hostId && !sample.connection ? SAME + 1e-9 : undefined
      // What went from view is shown again before it is placed.
      const matches = preview && !moved && same(proposal(pointer.shown), proposal(live), tolerance)
      if (!matches || gone(pointer.nodes) !== gone(nodes)) {
        if (pointer.changes !== remoteSceneChanges()) sayChanged()
        if (moved) preview = null
        // Enter brings no new hit: what stood on the old place waits for the pointer.
        if (moved && action === 'finish') leave()
        else move(next)
        return []
      }
    }
    if (!reply.accepted) {
      const still = pointer && samePointer(pointer, pointed(next))
      const theirs = still && pointer!.changes !== remoteSceneChanges()
      if (theirs && preview?.valid && !reply.refusal && action === 'click') sayChanged()
      if (action === 'click' || reply.refusal) move(next)
      return []
    }
    if (proposed) {
      const gesture = begin()
      writing = proposed
      try {
        if (!commitOrSay(() => gesture.commit())) {
          move(next)
          return []
        }
      } finally {
        writing = undefined
      }
      draft.ids.clear()
      triggerSFX(guide ? 'sfx:item-place' : 'sfx:structure-build')
    } else if (!draft.next && reply.next)
      triggerSFX(guide ? 'sfx:grid-snap' : 'sfx:structure-build-start')
    snapshot = useScene.getState().nodes
    if (armed) clearDrawingContinuation(leg!.kind)
    armed = undefined
    forced = undefined
    verticalOrigin = undefined
    committed = proposed?.node && reply.next ? [proposed.node.id] : []
    draft.next = reply.next
    points = [...(reply.next?.points ?? [])]
    pointer = undefined
    resting = guide && reply.next ? pointed(next) : undefined
    if (reply.defaults) leg!.defaults(reply.defaults)
    if (!reply.leave) move({ ...next, length: null, heading: null })
    if (proposed || reply.leave) placed(proposed?.selection, !!reply.leave)
    return []
  }
  const finish = () => {
    if (leg) return input && draft.next ? accept(input, 'finish') : []
    if (perLeg) {
      const ids = [...committed]
      running?.cancel()
      running = null
      reset()
      return ids
    }
    // Release reads the boundary again too: a room can change under a still pointer.
    const vertices = outline ? readOutline().ring : points
    if (!valid(vertices)) return []
    try {
      // Release rechecks every plan against the current revision.
      pending = []
      for (const node of nodesFor(vertices)) {
        const plan = args.hole ? { node } : planFor(node, vertices)
        if ('selectExisting' in plan) {
          running?.end()
          running = null
          reset()
          return plan
        }
        pending.push(plan)
      }
      if (pending.some(({ node }) => definition?.validate?.(node, useScene.getState().nodes)))
        return []
    } catch {
      return []
    }
    if (!running?.active) return []
    running.commit()
    if (heard) triggerSFX('sfx:structure-build')
    running = null
    const ids = pending.flatMap((entry) => placementEditSelection(entry))
    reset()
    return ids
  }
  if (armed) {
    const reply = arm()
    if (reply.accepted && reply.next) {
      draft.next = reply.next
      points = [...reply.next.points]
      if (reply.defaults) leg!.defaults(reply.defaults)
      aimFromStart()
    } else {
      armed = undefined
      clearDrawingContinuation(leg!.kind)
    }
  }
  return {
    hostMoved,
    move,
    leave,
    click(next: DrawingInput, double = false) {
      if (double && preview?.guide) {
        running?.cancel()
        return []
      }
      if (leg) return accept(next, 'click')
      if (double) return finish()
      move(next)
      const point = cursor!
      if (picks || (outline && points.length)) return finish()
      const last = points.at(-1)
      const first = chainStart ?? points[0]
      if (!isArea && last && close(point, last) && committed.length) return finish()
      if (last && close(point, last) && points.length >= (isArea ? 3 : 2)) return finish()
      if (
        first &&
        points.length >= 3 &&
        meets(point, first, next) &&
        (isArea || (!perLeg && definition?.options.closable))
      ) {
        closed = !isArea
        return finish()
      }
      if ((!last || !close(point, last)) && points.length < most) {
        if (!points.length) {
          supportElevation = next.supportElevation ?? next.point[1]
          storeyElevation = next.storeyElevation ?? null
          if (heard) triggerSFX('sfx:structure-build-start')
        }
        points.push(point)
        if (last && !perLeg) verticalOrigin = undefined
        else if (verticalOrigin !== undefined) verticalOrigin = next.screenY ?? null
        ray = null
        input = { ...next, length: null, heading: null }
      }
      publish()
      if (perLeg && points.length === 2) {
        if (!preview?.valid) {
          points.pop()
          publish()
          return []
        }
        pending = preview.nodes.map(
          (node) =>
            definition?.create?.(node, useScene.getState().nodes, drawnLine(points)) ?? { node },
        )
        running?.commit()
        if (heard) triggerSFX('sfx:structure-build')
        running = null
        committed.push(...pending.flatMap((entry) => placementEditSelection(entry)))
        chainStart ??= points[0]!
        const end = points[1]!
        points = [end]
        verticalOrigin = undefined
        identities[0] = generateId(seed.type)
        if (
          definition?.options.single ||
          args.single?.() ||
          (definition?.options.closable && close(end, chainStart))
        )
          return finish()
        move({ ...next, length: null, heading: null })
        return []
      }
      return []
    },
    finish,
    /** Plans the same point again after something besides the pointer changed. */
    refresh,
    /** Draws with other values from here on; the corners placed so far stay. */
    reseed(node: AnyNode) {
      seed = node as typeof seed
      if (input) move(input)
    },
    backspace() {
      if (leg && points.length) running?.cancel()
      if (leg || committed.length) return
      points.pop()
      ray = null
      if (input) move(input)
      // The pointer is elsewhere: only the points are left to show.
      else if (preview) {
        preview = { ...preview, points: [...points] }
        args.onPreview(preview)
      }
    },
    cycleRay(back = false) {
      const guide = preview?.guide
      if (guide?.select && points.length) {
        const dir = stepDirection(guide, back)
        if (dir) selectDirection(dir)
        return
      }
      const start = points.at(-1)
      if (leg || outline || !start || !input) return
      ray =
        ((ray ??
          Math.round(
            Math.atan2(input.point[2] - start[2], input.point[0] - start[0]) / TUNING.turn.step,
          )) +
          1) %
        24
      move(input)
    },
    /** What the drawing stands on, once begun; null before, and for a kind that is told. */
    base: () => (points.length ? base : null),
    /** Whether the next leg goes straight up or down. */
    rising: () => verticalOrigin !== undefined,
    toggleVertical() {
      if (!leg && (definition?.family !== 'draw-along-path' || !definition.options.vertical)) return
      verticalOrigin = verticalOrigin === undefined ? (input?.screenY ?? null) : undefined
      if (leg && !input?.event) refresh()
      else if (input) move(input)
    },
    cancel() {
      const hadDraft = points.length > 0
      if (running?.active) running.cancel()
      else reset()
      running = null
      return hadDraft
    },
    preview: () => preview,
  }
}
