import {
  type AnyNode,
  type AnyNodeId,
  linkPorts,
  type PlacementEditPlan,
  type WallNode,
} from '@pascal-app/core'
import {
  createRunWallAttachment,
  findRunBodyCrossingSurface,
  type RunBodyHit,
  type RunConnection,
  type RunPoint,
  type RunSurfaceTarget,
  type ScenePort,
} from '@pascal-app/editor/distribution'
import { Vector3 } from 'three'
import { MAX_TURN_RAD } from './auto-fitting'
import { runEndCapEdits } from './automatic-run-end-cap'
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

export function junctions<F extends AnyNode>(
  input: RunInput,
  kind: string,
  fitting: string,
  margin: number,
  connect: boolean,
  tap: (hit: RunBodyHit, away: RunPoint, ids: SplitIds) => Tap<F> | null,
  through: (hit: RunBodyHit, away: RunPoint, ids: SplitIds) => Cross<F> | null,
) {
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
  if (end && a?.nodeId === end.nodeId && back.angleTo(new Vector3(...end.direction)) > MAX_TURN_RAD)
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
  return {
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
        creates: ordered.map((node) => ({ node, parentId: input.parentId })),
        changes: [...changes, ...splits.map((s) => s.update), ...caps.changes],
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
