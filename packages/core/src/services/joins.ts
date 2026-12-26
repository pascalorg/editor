import type { AnyNode } from '../schema/types'
import { TUNING } from '../tuning'
import { linkedPortLinks, PORTS_MEET_M, supportsPortLinks } from './port-links'

type Nodes = Readonly<Record<string, AnyNode>>

/** What is pointed with, in the storey's frame: a ray in 3D, a point seen from above in plan. */
export type JoinPointer =
  | { origin: readonly number[]; direction: readonly number[] }
  | { at: readonly number[] }

/** What joins: of the part whatever is known yet, of its end where that stands or would stand. */
export type JoinSide = {
  part?: AnyNode | { id?: string; parentId?: string | null }
  /** Its connection. One without an id is a place along the part, where any number can join. */
  end?: { id?: string; position: readonly number[]; system?: string | readonly string[] }
}
/** Without its part it is one whose part was asked about when it was gathered. */
export type JoinTarget = { part?: AnyNode; end?: JoinSide['end'] }

export type JoinPlace = {
  nodes: Nodes
  /** How far the join reaches; without it only whether the two can join at all is asked. */
  within?: number
  pointer?: JoinPointer | null
  /** The node that is pointed at. */
  over?: string
  /** How near and how deep it is, where the road measures that itself. */
  seen?: { gap: number; depth: number }
}

/** How good a join is; the lower of two is the better one. */
type JoinRank = readonly [tier: 0 | 1, by: number]

/** Whether a node is seen: not hidden, and on nothing that is. */
export function isShown(node: AnyNode, nodes: Nodes): boolean {
  const seen = new Set<string>()
  for (
    let at: AnyNode | undefined = node;
    at && !seen.has(at.id);
    at = at.parentId ? nodes[at.parentId] : undefined
  ) {
    if (at.visible === false) return false
    seen.add(at.id)
  }
  return true
}

/** Whether a connection already has its joint, other than the one with `but`. A cap only closes it. */
export function portTaken(
  part: AnyNode,
  port: string,
  get: (id: string) => AnyNode | undefined,
  but?: { id: string; port?: string },
): boolean {
  return linkedPortLinks(part, get).some((link) => {
    if (link.port !== port) return false
    if (link.target === but?.id && (!but.port || link.targetPort === but.port)) return false
    const other = get(link.target)
    return !(other && 'fittingType' in other && other.fittingType === 'end-cap')
  })
}

const distance = (a: readonly number[], b: readonly number[]) =>
  Math.hypot(...a.map((v, i) => v - b[i]!))

const systemsOf = (end: JoinSide['end']) =>
  end?.system === undefined ? undefined : [end.system].flat()

const lineOf = (part: object): number[][] => {
  if ('path' in part && Array.isArray(part.path)) return part.path
  return 'position' in part && Array.isArray(part.position) ? [part.position] : []
}
/** Whether a point is on a line of any number of points, one included. */
const isOn = (line: readonly number[][], point: readonly number[]) =>
  line.some((a, i) => {
    const along = (line[i + 1] ?? a).map((v, k) => v - a[k]!)
    const size = along.reduce((sum, v) => sum + v * v, 0)
    const t = size ? along.reduce((sum, v, k) => sum + v * (point[k]! - a[k]!), 0) / size : 0
    const nearest = a.map((v, k) => v + along[k]! * Math.min(Math.max(t, 0), 1))
    return distance(nearest, point) < PORTS_MEET_M
  })
/** Two of a kind on the same line in space lie on each other; a joint is between two places. */
function onEachOther(a: NonNullable<JoinSide['part']>, b: AnyNode): boolean {
  if (!('type' in a) || a.type !== b.type) return false
  const [one, other] = [lineOf(a), lineOf(b)]
  if (!one.length || !other.length) return false
  return one.every((point) => isOn(other, point)) && other.every((point) => isOn(one, point))
}

/** Whether a joint can be written: neither connection has one, and the two are in two places. */
export function jointFits(
  a: AnyNode,
  port: string,
  b: AnyNode,
  targetPort: string,
  get: (id: string) => AnyNode | undefined,
): boolean {
  return (
    !portTaken(a, port, get, { id: b.id, port: targetPort }) &&
    !portTaken(b, targetPort, get, { id: a.id, port }) &&
    !onEachOther(a, b)
  )
}

/** How far along the pointer something is, and how far beside it. In plan the topmost comes first. */
function seenFrom(pointer: JoinPointer, to: readonly number[]) {
  if ('at' in pointer)
    return {
      depth: -to[1]!,
      beside: Math.hypot(to[0]! - pointer.at[0]!, to[2]! - pointer.at[2]!),
    }
  const { origin, direction } = pointer
  const size = Math.hypot(...direction)
  const depth = to.reduce((sum, v, i) => sum + ((v - origin[i]!) * direction[i]!) / size, 0)
  return {
    depth,
    beside: distance(
      to,
      origin.map((v, i) => v + (direction[i]! / size) * depth),
    ),
  }
}

/**
 * May A join B here? Every road that joins two parts asks this and nothing else: what is drawn,
 * placed, copied, moved or edited. Null says no, otherwise how good the join is.
 *
 * - B is shown, on the same storey, and not behind what is pointed at.
 * - They carry the same system. One connection joins one other: neither has its joint already, and
 *   two of a kind that lie on each other are not joined.
 * - It is within reach: from end to end, or from the pointer once that is right on B. Of all that
 *   is reached the one seen first is the best, then the nearest.
 */
export function mayJoin(
  { part, end }: JoinSide,
  target: JoinTarget,
  { nodes, within, pointer, over, seen }: JoinPlace,
): JoinRank | null {
  const { part: other, end: to } = target
  const [carries, theirs] = [systemsOf(end), systemsOf(to)]
  if (carries && theirs && !carries.some((system) => theirs.includes(system))) return null
  if (other) {
    if (part?.id === other.id || !isShown(other, nodes)) return null
    if (part?.parentId !== undefined && part.parentId !== other.parentId) return null
    const get = (id: string) => nodes[id]
    const own = part?.id ? { id: part.id, port: end?.id } : undefined
    if (to?.id && portTaken(other, to.id, get, own)) return null
    const stored = part?.id ? nodes[part.id] : undefined
    if (end?.id && stored && portTaken(stored, end.id, get, { id: other.id, port: to?.id }))
      return null
    if (part && onEachOther(part, other)) return null
  }
  if (!end || !to) return [0, 0]

  let near = seen?.gap ?? distance(end.position, to.position)
  let depth = seen?.depth ?? 0
  if (pointer) {
    const aimed = seenFrom(pointer, to.position)
    if (!('at' in pointer) && (!other || over !== other.id)) {
      // What has connections itself hides all that is behind it; a wall or a floor holds some.
      const hides = !!over && !!nodes[over] && supportsPortLinks(nodes[over])
      const past = aimed.depth - seenFrom(pointer, end.position).depth
      if (aimed.depth < 0 || past > (hides ? TUNING.wall.touch : TUNING.host.connection))
        return null
    }
    depth = aimed.depth
    if (!seen && aimed.beside <= TUNING.wall.touch) near = Math.min(near, aimed.beside)
  }
  if (within !== undefined && near > within) return null
  return near <= TUNING.wall.touch ? [0, depth + near] : [1, near]
}

/** The best of the joins on offer. Each brings its two sides, and its gap where it measures its own. */
export function bestJoin<T extends { a: JoinSide; b: JoinTarget; seen?: JoinPlace['seen'] }>(
  offers: Iterable<T>,
  place: Omit<JoinPlace, 'seen'>,
): T | null {
  let best: T | null = null
  let rank: JoinRank | null = null
  for (const offer of offers) {
    const next = mayJoin(offer.a, offer.b, { ...place, seen: offer.seen })
    if (!next || (rank && (next[0] - rank[0] || next[1] - rank[1]) >= 0)) continue
    best = offer
    rank = next
  }
  return best
}
