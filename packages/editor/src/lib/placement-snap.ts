import {
  type AlignmentAnchor,
  type AlignmentGuide,
  type AnyNode,
  bestJoin,
  type JoinSide,
  type JoinTarget,
  linkPorts,
  nodeAlignmentAnchors,
  nodeRegistry,
  resolveAlignment,
  type Surface,
  type SurfaceBinding,
  type SurfaceFacing,
  surfaceCoordinates,
  TUNING,
} from '@pascal-app/core'
import { portReach } from './dragged-port'
import type { SurfacePoint } from './placement-room'
import {
  along,
  between,
  dot,
  less,
  type Nodes,
  nearby,
  type PlacePointer,
  type Point,
} from './placement-scene'

type Placed = AnyNode & { position: Point; surfaceBinding?: SurfaceBinding }

/** What the pointer took from `from` to `value` and a rule put at `put` never goes back past it. */
export const onward = (value: number, put: number, from?: number) => {
  if (from === undefined) return put
  if (Math.abs(value - from) < 1e-6) return from
  return value > from ? Math.max(from, put) : Math.min(from, put)
}
export const quantize = (value: number, step: number, from?: number) =>
  step > 0 ? onward(value, Math.round(value / step) * step, from) : value

/** The grid of a surface, laid on it in metres; a roof's own coordinates are those of its plan. */
export function onGrid(
  surface: Surface,
  { u, v }: SurfacePoint,
  step: number,
  from?: SurfacePoint,
): SurfacePoint {
  if (surface.facing !== 'slope' || step <= 0)
    return { u: quantize(u, step, from?.u), v: quantize(v, step, from?.v) }
  const origin = surface.frame(0, 0)
  const along = (axis: readonly number[]) => {
    const reach = (at: SurfacePoint) =>
      surface
        .frame(at.u, at.v)
        .position.reduce((sum, n, i) => sum + axis[i]! * (n - origin.position[i]!), 0)
    return quantize(reach({ u, v }), step, from && reach(from))
  }
  const [a, b] = [along(origin.axes[0]), along(origin.axes[2])]
  return surface.at(
    origin.position.map((n, i) => n + a * origin.axes[0][i]! + b * origin.axes[2][i]!) as Point,
  )
}

/** Where a bound node is on its surface, once a snap has moved it in its parent. */
function follow(next: Placed, host: AnyNode | undefined, nodes: Nodes) {
  const binding = next.surfaceBinding
  if (!binding || !host) return
  const at = between(next.position, next.parentId, host.id, nodes)
  const { u, v } = surfaceCoordinates(host, binding.feature, at, (id) => nodes[id])
  next.surfaceBinding = { ...binding, u, v }
}

/** Lines a node up with what else is on its surface; the guides are in the plan of `levelId`. */
export function alignOnSurface(
  next: Placed,
  host: AnyNode,
  surface: Surface,
  levelId: string | null,
  nodes: Nodes,
): { at: SurfacePoint | null; guides: AlignmentGuide[] } {
  const binding = next.surfaceBinding!
  const candidates = ('children' in host ? (host.children as string[]) : []).flatMap((id) => {
    const on = nodes[id] && 'surfaceBinding' in nodes[id] ? nodes[id].surfaceBinding : undefined
    return id !== next.id && on?.target === host.id && on.feature === binding.feature
      ? [{ nodeId: id, kind: 'center' as const, x: on.u, z: on.v }]
      : []
  })
  const { snap, guides } = resolveAlignment({
    moving: [{ nodeId: next.id, kind: 'center', x: binding.u, z: binding.v }],
    candidates,
    threshold: TUNING.line.align,
  })
  const project = ({ x, z }: { x: number; z: number }) => {
    const at = between(surface.frame(x, z).position, host.id, levelId, nodes)
    return { x: at[0], z: at[2] }
  }
  return {
    at: snap ? { u: binding.u + snap.dx, v: binding.v + snap.dz } : null,
    guides: guides.map((guide) => ({
      ...guide,
      from: project(guide.from),
      to: project(guide.to),
      anchor: project(guide.anchor),
    })),
  }
}

/** Lines a node up with what stands on its storey. */
export function alignOnStorey(
  next: Placed,
  host: AnyNode | undefined,
  alignment: { candidates: readonly AlignmentAnchor[]; magnetic: boolean },
  nodes: Nodes,
): AlignmentGuide[] {
  const { snap, guides } = resolveAlignment({
    moving: nodeAlignmentAnchors(next, nodes),
    candidates: alignment.candidates,
    threshold: TUNING.line.align,
  })
  if (alignment.magnetic && snap) {
    const [x, y, z] = next.position
    next.position = [x + snap.dx, y, z + snap.dz]
    follow(next, host, nodes)
  }
  return guides
}

type Sized = { position: Point; width: number; height: number }

/** The edge or middle of a sibling that one of the node's own is nearest to, along one axis. */
export function alignEdges(at: number, node: AnyNode, host: AnyNode, axis: number, nodes: Nodes) {
  const halfOf = (value: AnyNode) => (value as AnyNode & Sized)[axis === 0 ? 'width' : 'height'] / 2
  const half = halfOf(node)
  let result = at
  let distance: number = TUNING.line.align
  for (const id of 'children' in host ? (host.children as string[]) : []) {
    const sibling = nodes[id]
    if (!sibling || id === node.id || !('position' in sibling) || !(halfOf(sibling) > 0)) continue
    for (const edge of [-1, 0, 1])
      for (const own of [-1, 0, 1]) {
        const candidate = sibling.position[axis]! + edge * halfOf(sibling) - own * half
        if (Math.abs(candidate - at) >= distance) continue
        distance = Math.abs(candidate - at)
        result = candidate
      }
  }
  return result
}

/** Seen from above, a pointer passes over what hangs this high over what it is on. */
const OVERHEAD = 4

/** What a node's own ends or its middle can reach, on the way of the pointer to `at` too. */
function siblingsOf(node: Placed, at: readonly number[], nodes: Nodes, pointer?: PlacePointer) {
  const own = (linkPorts(node) ?? []).map(({ position }) =>
    Math.hypot(...less(position, node.position)),
  )
  let reach = TUNING.host.connection + Math.max(TUNING.host.axis, ...own)
  let middle = at as Point
  if (pointer && 'origin' in pointer) {
    const back = less(pointer.origin, at)
    const way = along([0, 0, 0], back, Math.min(1, OVERHEAD / Math.max(back[1], 1e-6)) / 2)
    middle = along(at, way, 1)
    reach += Math.max(Math.abs(way[0]), Math.abs(way[2]))
  }
  return nearby(node.parentId, middle, reach, nodes).filter(({ id }) => id !== node.id)
}

/** Takes a node onto the line or the point of a member drawn near the pointer. */
export function snapToAxis(
  next: Placed,
  host: AnyNode | undefined,
  raw: readonly number[],
  nodes: Nodes,
) {
  let distance: number = TUNING.host.axis
  for (const sibling of siblingsOf(next, raw, nodes)) {
    const shape = sibling as { start?: number[]; end?: number[]; position?: number[] }
    const snap = nodeRegistry.forNode(sibling)?.drawingSnap
    const start =
      snap === 'point' && shape.position ? [shape.position[0]!, shape.position[2]!] : shape.start
    const end = snap === 'point' ? start : shape.end
    if (!snap || start?.length !== 2 || end?.length !== 2) continue
    const dx = end[0]! - start[0]!
    const dz = end[1]! - start[1]!
    const length = dx * dx + dz * dz
    const t = length
      ? Math.max(0, Math.min(1, ((raw[0]! - start[0]!) * dx + (raw[2]! - start[1]!) * dz) / length))
      : 0
    const x = start[0]! + dx * t
    const z = start[1]! + dz * t
    const away = Math.hypot(raw[0]! - x, raw[2]! - z)
    if (away >= distance) continue
    distance = away
    next.position = [x, next.position[1], z]
  }
  follow(next, host, nodes)
}

/** Mates a port of the node with one near the pointer: from there on the port holds it. */
export function snapToPort(
  next: Placed,
  raw: readonly number[],
  pointer: PlacePointer | undefined,
  nodes: Nodes,
  /** The node as its kind has it on what faces that way. */
  facing: (way: SurfaceFacing) => AnyNode,
): Placed {
  const offers: { a: JoinSide; b: JoinTarget; candidate: AnyNode; at: Point }[] = []
  for (const sibling of siblingsOf(next, raw, nodes, pointer))
    for (const target of linkPorts(sibling) ?? []) {
      const [, up] = target.direction
      const oriented = facing(Math.abs(up) <= 0.9 ? 'side' : up > 0 ? 'up' : 'down') as Placed
      for (const port of linkPorts(oriented) ?? []) {
        if (target.system !== port.system) continue
        let candidate = oriented
        const level = (direction: readonly number[]) => Math.hypot(direction[0]!, direction[2]!)
        if (
          'rotation' in candidate &&
          level(port.direction) > 0.1 &&
          level(target.direction) > 0.1
        ) {
          const turn =
            Math.atan2(-target.direction[0], -target.direction[2]) -
            Math.atan2(port.direction[0], port.direction[2])
          const { rotation } = candidate
          candidate = {
            ...(candidate as object),
            rotation:
              typeof rotation === 'number'
                ? rotation + turn
                : [rotation![0], rotation![1] + turn, rotation![2]],
          } as Placed
        }
        const mating = linkPorts(candidate)?.find((p) => p.id === port.id)
        if (!mating || dot(mating.direction, target.direction) > -0.95) continue
        const at = next.position.map(
          (value, i) => value + target.position[i]! - mating.position[i]!,
        ) as Point
        // Its own end, as it stands with the pointer on it, to the one it would plug into.
        const end = raw.map((value, i) => value + mating.position[i]! - next.position[i]!)
        offers.push({
          a: { part: next, end: { ...port, position: end } },
          b: { part: sibling, end: target },
          candidate,
          at,
        })
      }
    }
  const joined = bestJoin(offers, { nodes, pointer, within: portReach(TUNING.host.connection) })
  if (!joined) return next
  const result = { ...(joined.candidate as object), position: joined.at } as Placed
  delete result.surfaceBinding
  if ('planBinding' in result) delete result.planBinding
  return result
}
