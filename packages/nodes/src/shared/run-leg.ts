import {
  type AnyNode,
  type AnyNodeId,
  linkPorts,
  type PlacementEditPlan,
  type WallNode,
} from '@pascal-app/core'
import type { LegRecipe, LegSample } from '@pascal-app/editor'
import {
  atRunJunction,
  createRunWallAttachment,
  findRunBodyCrossingSurface,
  type RunBodyHit,
  type RunConnection,
  type RunPoint,
  type RunSurfaceTarget,
  type ScenePort,
  wallForStart,
} from '@pascal-app/editor/distribution'
import { Vector3 } from 'three'
import { MAX_TURN_RAD } from './auto-fitting'
import { isRunEndCapPort, runEndCapEdits } from './automatic-run-end-cap'
import { FITTING_CLEARANCE_MESSAGE, hasFittingClearance } from './fitting-clearance'

type Anchor = RunConnection & { point: RunPoint }
export type RunInput<O = unknown, F = unknown> = {
  nodes: Readonly<Record<string, AnyNode>>
  parentId: string | null
  start: Anchor
  sample: Anchor
  surface: RunSurfaceTarget | null
  options: O
  promotion?: F | null
  id: (kind: string, role: string) => string
}

type RunChange = { id: AnyNodeId; data: Partial<AnyNode> }
export type RunPlan<R extends AnyNode, F extends AnyNode> = {
  runs: R[]
  fittings: F[]
  validationMessage: string | null
  edit?: Omit<PlacementEditPlan, 'node'>
  preview?: PlacementEditPlan
  next: Anchor | null
  fixedStart?: boolean
}

export function refusal(validationMessage = FITTING_CLEARANCE_MESSAGE) {
  return { validationMessage, runs: [], fittings: [], next: null }
}

export function alongCollar(start: RunPoint, end: RunPoint, port: ScenePort): RunPoint {
  const axis = new Vector3(...port.direction).normalize()
  const distance = Math.max(0, new Vector3(...end).sub(new Vector3(...start)).dot(axis))
  return new Vector3(...start).addScaledVector(axis, distance).toArray()
}

export function trimBend<F extends AnyNode>(
  splits: Cut[],
  owner: Path,
  port: ScenePort,
  bend: { fitting: F; collarPoint: RunPoint; trimmedPortPoint: RunPoint } | null,
  minimum: number,
) {
  if (!bend) return null
  // A return to the tapped run trims the new piece that still carries that port.
  const split = splits.find((s) => s.update.id === port.nodeId)
  const path = split ? (port.id === 'end' ? split.tail : split.update.data).path : [...owner.path]
  const i = port.id === 'start' ? 0 : path.length - 1
  const neighbor = path[i === 0 ? 1 : i - 1]!
  const direction = new Vector3(...path[i]!).sub(new Vector3(...neighbor)).toArray()
  path[i] = bend.trimmedPortPoint
  return {
    ...bend,
    hasClearance: hasFittingClearance(neighbor, path[i], direction, minimum),
    trim: split ? [] : [{ id: port.nodeId, data: { path } as Partial<AnyNode> }],
  }
}

type Path = { path: RunPoint[] }
type Cut = { tail: AnyNode & Path; update: { id: AnyNodeId; data: Path } }
type SplitIds = { fitting: string; tail: string }
type Split<F> = { fitting: F } & (
  | { trunkTail: Cut['tail']; trunkUpdate: Cut['update'] }
  | { runTail: Cut['tail']; runUpdate: Cut['update'] }
)

type Tap<F> = Split<F> & { branchCollar: RunPoint }
type Cross<F> = Split<F> & { branchCollarNear: RunPoint; branchCollarFar: RunPoint }
export type RunJunctions<F extends AnyNode> = {
  dir: RunPoint
  reverse: RunPoint
  first: Tap<F> | null | undefined
  last: Tap<F> | null | undefined
  splits: { fitting: F; tail: Cut['tail']; update: Cut['update'] }[]
  spans: (from: RunPoint, to: RunPoint, minimum: number) => [RunPoint, RunPoint][]
}

export function junctions<F extends AnyNode>(
  input: RunInput,
  kind: string,
  fitting: string,
  margin: number,
  connect: boolean,
  tap: (hit: RunBodyHit, away: RunPoint, ids: SplitIds) => Tap<F> | null,
  through: (hit: RunBodyHit, away: RunPoint, ids: SplitIds) => Cross<F> | null,
): RunJunctions<F> | null {
  const { start, sample, nodes, surface, id } = input
  const axis = new Vector3(...sample.point).sub(new Vector3(...start.point))
  if (axis.length() < 1e-4) return null
  const dir = axis.normalize().toArray()
  const back = axis.negate()
  const reverse = back.toArray()
  const ids = (role: string) => ({ fitting: id(fitting, role), tail: id(kind, `${role}-tail`) })
  const a = start.body,
    b = sample.body?.nodeId === a?.nodeId ? null : sample.body
  const end = sample.port
  // A junction centre is not an open collar. Never cap a new leg inside it.
  if (
    (!end && !b && atRunJunction(nodes, input.parentId, fitting, sample.point)) ||
    (!start.port && !a && atRunJunction(nodes, input.parentId, fitting, start.point))
  )
    return null
  const first = a && tap(a, dir, ids('start-tee'))
  const last = b && tap(b, reverse, ids('end-tee'))
  const hit =
    surface && connect
      ? findRunBodyCrossingSurface(
          start.point,
          sample.point,
          margin,
          surface,
          {
            kinds: [kind],
            tapped: [a, b].flatMap((body) => (body ? [body.nodeId] : [])),
          },
          nodes,
        )
      : null
  // Neither end can fold back beyond a bend on a piece split by this same leg.
  for (const [port, body, toward] of [
    [start.port, b, dir],
    [end, a, reverse],
  ] as const) {
    if (!port || (port.nodeId !== body?.nodeId && port.nodeId !== hit?.nodeId)) continue
    if (new Vector3(...toward).angleTo(new Vector3(...port.direction)) > MAX_TURN_RAD) return null
  }
  const cross = hit && through(hit, dir, ids('cross'))
  if ((a && !first) || (b && !last) || (hit && !cross)) return null
  const splits = [first, last, cross].flatMap((split) => {
    if (!split) return []
    const { fitting } = split
    const tail = 'trunkTail' in split ? split.trunkTail : split.runTail
    const update = 'trunkUpdate' in split ? split.trunkUpdate : split.runUpdate
    return [{ fitting, tail, update }]
  })
  return {
    dir,
    reverse,
    first,
    last,
    splits,
    spans(from: RunPoint, to: RunPoint, minimum: number) {
      const pairs: [RunPoint, RunPoint][] = cross
        ? [
            [from, cross.branchCollarNear],
            [cross.branchCollarFar, to],
          ]
        : [[from, to]]
      return pairs.every(([a, b]) => hasFittingClearance(a, b, dir, minimum)) ? pairs : []
    },
  }
}

export function attachment(
  surface: RunSurfaceTarget | null,
  start: RunPoint,
  end: RunPoint,
  offset: number,
) {
  return surface?.kind === 'wall'
    ? createRunWallAttachment(
        surface.hostId as WallNode['id'],
        surface.side,
        start,
        end,
        surface,
        offset,
      )
    : undefined
}

export function runCaps<R extends AnyNode, F extends AnyNode>(
  { start, sample, id }: RunInput,
  runs: R[],
  kind: string,
  make: (run: R, endpoint: 'start' | 'end', id: string) => F | null,
) {
  const caps: F[] = []
  for (const [anchor, run, end] of [
    [start, runs[0]!, 'start'],
    [sample, runs.at(-1)!, 'end'],
  ] as const) {
    if (anchor.port || anchor.body) continue
    const cap = make(run, end, id(kind, `${end}-cap`))
    if (cap) caps.push(cap)
  }
  return caps
}

export function finishRun<R extends AnyNode, F extends AnyNode>(
  input: RunInput,
  runs: R[],
  fittings: F[],
  ordered: AnyNode[],
  changes: RunChange[],
  splits: Cut[],
  fitting: F['type'] & ('pipe-fitting' | 'duct-fitting'),
  fixedStart: boolean,
): RunPlan<R, F> {
  const outgoing = runs.at(-1)!
  const port = linkPorts(outgoing)?.find((p) => p.id === 'end')
  if (!port) return refusal()
  const creates = ordered.map((node) => ({ node, parentId: input.parentId }))
  const preview = {
    node: { ...outgoing, parentId: input.parentId } as AnyNode,
    creates: creates.filter(({ node }) => node !== outgoing),
    changes: [...changes, ...splits.map((s) => s.update)],
  }
  return {
    preview,
    runs,
    fittings,
    fixedStart,
    validationMessage: null,
    // Ghosts need the new parts only. Resolve existing caps once, against the commit snapshot.
    get edit() {
      const caps = runEndCapEdits(
        input.nodes,
        [input.start.port, input.sample.port].filter((p) => p != null),
        splits.map(({ update, tail }) => ({
          from: update.id,
          to: tail.id,
          endpoint: 'end',
          nextEndpoint: 'end',
        })),
        fitting,
      )
      return {
        creates,
        changes: [...preview.changes, ...caps.changes],
        removals: caps.removals,
        selection: [],
      }
    },
    next: input.sample.body
      ? null
      : {
          point: [...port.position],
          port: { ...port, nodeId: outgoing.id },
          body: null,
        },
  }
}

type Settings = Readonly<Record<string, unknown>>
type Nodes = RunInput['nodes']
type Section = NonNullable<LegRecipe<unknown>['section']>
const free = { port: null, body: null }
const connect = ({ point, connection }: Pick<LegSample, 'point' | 'connection'>) => ({
  point,
  ...(connection ?? free),
})

/** Picks are already in the parent frame. Only a successful start adopts the connected profile. */
export function runRecipe<R extends AnyNode, F extends AnyNode, O>(
  section: Omit<Section, 'accepts'>,
  seed: (
    settings: Settings,
    nodes: Nodes,
  ) => (RunConnection & { promotedFitting?: F; defaults: Settings }) | null,
  inherit: (connection: RunConnection, nodes: Nodes) => Settings | undefined,
  options: (settings: Settings) => O,
  plan: (input: RunInput<O, F>) => RunPlan<R, F>,
): LegRecipe<{ promotion: F; name?: string } | null> {
  const empty = () => ({})
  return {
    takesLength: true,
    section: { ...section, accepts: (port, nodes) => !isRunEndCapPort(port, nodes) },
    plan(input) {
      const { sample, start, nodes, action, options: settings, state } = input
      if (action === 'arm') {
        const held = seed(settings, nodes)
        const position = held?.port?.position ?? held?.body?.point
        if (!held || !position) return { accepted: false }
        const point: RunPoint = [...position]
        const { port, body, promotedFitting } = held
        return {
          accepted: true,
          next: {
            state: promotedFitting
              ? {
                  promotion: promotedFitting,
                  name: state ? state.name : nodes[promotedFitting.id]?.name,
                }
              : null,
            start: { point, connection: { port, body } },
            points: [point],
          },
          defaults: held.defaults,
        }
      }
      if (!sample) return { accepted: false }
      if (!start) {
        if (action === 'finish') return { accepted: false }
        const { point, connection, surface } = sample
        if (!connection && atRunJunction(nodes, input.parentId, section.systems, point))
          return { accepted: false, preview: empty, refusal: () => FITTING_CLEARANCE_MESSAGE }
        const locked = wallForStart(surface, connection)
        return {
          accepted: true,
          preview: empty,
          next: { state: null, start: { point, connection, surface: locked }, points: [point] },
          defaults: connection && inherit(connection, nodes),
        }
      }
      const distance = new Vector3(...sample.point).distanceTo(new Vector3(...start.point))
      if (input.length === 0 || distance < section.minimum - 1e-8)
        return {
          accepted: false,
          preview: empty,
          refusal: () =>
            input.length === 0
              ? 'Enter a positive length'
              : `Run must be at least ${section.minimum.toFixed(2)} m`,
        }
      // A promotion normally renames the fitting. A concurrent user name wins at write time.
      let promotion = state?.promotion
      if (promotion && (action === 'click' || action === 'finish')) {
        const name = nodes[promotion.id]?.name
        if (name !== state?.name) promotion = { ...promotion, name }
      }
      const result = plan({
        ...input,
        options: options(settings),
        start: connect(start),
        sample: connect(sample),
        promotion,
        surface: sample.surface ?? null,
      })
      if (result.validationMessage)
        return { accepted: false, refusal: () => result.validationMessage!, preview: empty }
      const { next } = result
      const surface = sample.surface && 'bounds' in sample.surface ? sample.surface : null
      return {
        accepted: true,
        get edit() {
          return result.edit
        },
        preview: () => result.preview!,
        next: next
          ? {
              state: null,
              start: {
                point: next.point,
                connection: { port: next.port, body: next.body },
                surface,
              },
              points: [next.point],
            }
          : null,
        defaults:
          result.fixedStart && settings.routingMode === 'vertical'
            ? { routingMode: 'horizontal' }
            : undefined,
      }
    },
  }
}
