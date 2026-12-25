import { nodeRegistry } from '../registry'
import type { AnyNode, AnyNodeId } from '../schema'
import { linkPorts, linksOf, portLinkMatcher } from './port-links'
import { isPortNode, portDistributionRole } from './ports'

/**
 * Connectivity-aware editing for port-bearing distribution kinds
 * (HVAC ductwork AND DWV plumbing).
 *
 * Stored, symmetric `linked` records define the joints. Proximity is consulted
 * only by legacy ingress and placement, never by an edit. Pure core evaluators
 * supply built-in port positions; plugin definitions may supply their own.
 *
 * ## Propagation model
 *
 * The joint graph is snapshotted once at drag start (`analyzePortConnectivity`)
 * and walked every frame (`resolveConnectivityUpdates`) given the moved node's
 * live transform. Deltas flow outward from the moved node through linked
 * ports:
 *
 * - **Fitting** (rigid): a collar pushed by delta `d` translates the whole
 *   fitting by `d`; every other collar carries that same `d` onward.
 * - **Run** (stretch + slide): an endpoint pushed by delta `d` is
 *   split against the run's own axis. The *parallel* part slides only that
 *   endpoint (the run lengthens / shortens); the *perpendicular* part
 *   translates the entire run (so its direction is preserved). The far
 *   endpoint therefore moves by just the perpendicular part, and that part
 *   propagates onward to whatever is mated to the far endpoint. A run whose
 *   far endpoint is held, by another moved node or by one that stays (a
 *   terminal, a trap), keeps both ends instead: what the legs in between
 *   cannot take up by stretching turns the last of them.
 *
 * Propagation walks the whole connected component so a joint stays welded all
 * the way down the chain. A node reached along several paths averages the
 * pushes it receives per port. In a closed loop whose legs split a push
 * differently (e.g. one sloped leg), every averaging round re-broadcasts
 * through both collars of each fitting, so each joint edge holds only its
 * newest pending push and the walk has a fixed step budget. A follow that
 * still leaves a joint open resolves to `null`, so the edit holds its last
 * welded frame instead of committing the split.
 */

type Point = readonly [number, number, number]

/** Below this (meters) a propagated delta is treated as zero — stops the
 *  walk from chasing sub-millimeter perpendicular residue. */
const DELTA_EPS_M = 1e-4
const PROPAGATION_EPS_M = 1e-9

/** Walk steps per joint edge, pooled across the component. Loops settle within
 *  a few steps per edge; this only bounds one whose averaging never gets below
 *  `PROPAGATION_EPS_M`. */
const MAX_WALKS_PER_EDGE = 64

/** Widest a joint may open (meters) and still count as welded: above
 *  `DELTA_EPS_M`, the residue the walk stops chasing, and well inside
 *  the legacy coincidence tolerance. */
const WELD_EPS_M = 1e-3

/** A node carried by the edit, plus the snapshot needed to revert it. Kept
 *  deliberately small: the move tools read only `kind` + `nodeId` and the
 *  matching start snapshot to revert before the single tracked commit. */
export type PortConnection =
  | {
      /** A fitting mated collar-to-collar: it translates rigidly. */
      kind: 'rigid-node'
      nodeId: AnyNodeId
      /** Node's `position` at edit-start. */
      startPosition: Point
    }
  | {
      /** A run whose endpoint(s) ride the edit: it stretches and/or
       *  translates, never skews. */
      kind: 'run'
      nodeId: AnyNodeId
      /** The run's full `path` at edit-start. */
      startPath: Point[]
    }

/** One node in the snapshotted joint graph (everything reachable from the
 *  moved node, excluding the moved node itself). */
type GraphNode = {
  id: AnyNodeId
  role: 'run' | 'fitting'
  ports: ReadonlyArray<{ id: string; position: Point; system?: string }>
  startPath?: Point[]
  startPosition?: Point
}

/** Who else sits on a given node's port, keyed `nodeId` → `portId` → mates. */
type Adjacency = Record<string, Record<string, Array<{ nodeId: AnyNodeId; portId: string }>>>

export type PortConnectivity = {
  customResolver?: (preview: AnyNode) => { id: AnyNodeId; data: Partial<AnyNode> }[]
  /** The moved nodes' port positions at edit-start, by node and port id —
   *  the reference each frame's deltas are measured from. */
  startMovedPorts: Record<string, Record<string, Point>>
  /** The ports of reachable runs that sit on something that stays where it is. */
  held: Record<string, ReadonlySet<string>>
  /** Reachable run/fitting nodes (excludes the moved node), keyed by id. */
  graph: Record<string, GraphNode>
  /** Stored joint edges across the moved node + every graph node. */
  adjacency: Adjacency
  /** Flat list of carried nodes for the move tools' revert + "anything to
   *  follow?" check. Derived from `graph`. */
  connections: PortConnection[]
}

function portsOf(
  node: AnyNode,
): ReadonlyArray<{ id: string; position: Point; system?: string }> | undefined {
  return linkPorts(node) as
    | ReadonlyArray<{ id: string; position: Point; system?: string }>
    | undefined
}

/** A node's distribution role from the registry (run / fitting / …). */
function roleOf(node: AnyNode): string | undefined {
  return isPortNode(node)
    ? portDistributionRole(node)
    : nodeRegistry.forNode(node)?.distributionRole
}

/**
 * Snapshot the joint graph reachable from the moved node's ports (or those of
 * several nodes moved together), taken at the
 * start of a move/resize. Call once before the drag; feed the result to
 * `resolveConnectivityUpdates` on every frame.
 *
 * Only `run`-role partners (segments) and `fitting`-role partners are walked —
 * terminals and equipment usually mount to a surface and shouldn't be yanked
 * off it when an adjacent fitting nudges. Fittings that declare
 * `portConnectivityFollow: false` are anchored fixtures (e.g. pipe-trap) and
 * are skipped, so a connected run stretches against them instead.
 */
export function analyzePortConnectivity(
  moved: AnyNode | readonly AnyNode[],
  nodes: Record<string, AnyNode>,
): PortConnectivity {
  const movedNodes = 'id' in moved ? [moved] : moved
  const [movedNode] = movedNodes
  const custom =
    movedNode && movedNodes.length === 1 && nodeRegistry.forNode(movedNode)?.connectedMove
  if (custom) {
    const resolve = (preview: AnyNode) => custom(movedNode, preview, nodes)
    const initial = resolve(movedNode)
    return {
      customResolver: resolve,
      startMovedPorts: {},
      held: {},
      graph: {},
      adjacency: {},
      connections: initial.flatMap((update) => {
        const path = (nodes[update.id] as unknown as { path?: Point[] })?.path
        if (path)
          return [
            {
              kind: 'run' as const,
              nodeId: update.id,
              startPath: path.map((p) => [...p] as Point),
            },
          ] as PortConnection[]
        const position = (nodes[update.id] as unknown as { position?: Point })?.position
        return position
          ? [
              {
                kind: 'rigid-node' as const,
                nodeId: update.id,
                startPosition: [...position] as Point,
              },
            ]
          : []
      }),
    }
  }

  const startMovedPorts: Record<string, Record<string, Point>> = {}
  for (const node of movedNodes)
    startMovedPorts[node.id] = Object.fromEntries(
      (portsOf(node) ?? []).map(({ id, position }) => [id, position]),
    )

  const matches = portLinkMatcher((id) => nodes[id])
  const adjacency: Adjacency = {}
  const graph: Record<string, GraphNode> = {}
  const held: Record<string, Set<string>> = {}
  const visited = new Set<string>(movedNodes.map(({ id }) => id))
  const queue = movedNodes.map((node) => nodes[node.id] ?? node)
  for (let i = 0; i < queue.length; i++) {
    const node = queue[i]!
    for (const link of linksOf(node)) {
      if (link.mode !== 'linked' || !matches(node, link)) continue
      const other = nodes[link.target]
      if (!other) continue
      const role = roleOf(other)
      const isMoved = other.id in startMovedPorts
      const follows =
        (role === 'run' || role === 'fitting') &&
        nodeRegistry.forNode(other)?.portConnectivityFollow !== false
      if (!isMoved && !follows) {
        const ports = held[node.id] ?? new Set()
        held[node.id] = ports.add(link.port)
        continue
      }
      // Both go where they are taken.
      if (isMoved && node.id in startMovedPorts) continue
      const ports = portsOf(other)
      if (!ports) continue
      const startPath =
        role === 'run'
          ? (other as unknown as { path: Point[] }).path?.map((p) => [...p] as Point)
          : undefined
      const startPosition =
        role === 'fitting' ? (other as unknown as { position: Point }).position : undefined
      if (!isMoved && (role === 'run' ? !startPath || startPath.length < 2 : !startPosition))
        continue
      const byPort = adjacency[node.id] ?? {}
      adjacency[node.id] = byPort
      const mates = byPort[link.port] ?? []
      byPort[link.port] = mates
      if (!mates.some((m) => m.nodeId === other.id && m.portId === link.targetPort))
        mates.push({ nodeId: other.id, portId: link.targetPort })
      // The moved node may be anchored equipment, so retain its reverse edge explicitly.
      const reverse = adjacency[other.id] ?? {}
      adjacency[other.id] = reverse
      const reverseMates = reverse[link.targetPort] ?? []
      reverse[link.targetPort] = reverseMates
      if (!reverseMates.some((m) => m.nodeId === node.id && m.portId === link.port))
        reverseMates.push({ nodeId: node.id, portId: link.port })
      if (!visited.has(other.id)) {
        visited.add(other.id)
        graph[other.id] = {
          id: other.id,
          role: role as 'run' | 'fitting',
          ports,
          startPath,
          startPosition,
        }
        queue.push(other)
      }
    }
  }

  const connections: PortConnection[] = Object.values(graph).map((g) =>
    g.role === 'fitting'
      ? { kind: 'rigid-node', nodeId: g.id, startPosition: g.startPosition! }
      : { kind: 'run', nodeId: g.id, startPath: g.startPath! },
  )

  return {
    startMovedPorts,
    held,
    graph,
    adjacency,
    connections,
  }
}

function add(a: Point, b: Point): Point {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
}

function sub(a: Point, b: Point): Point {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}

function lenSq(v: Point): number {
  return v[0] * v[0] + v[1] * v[1] + v[2] * v[2]
}

/** Split `delta` into the component along unit `axis` and the remainder. */
function decompose(delta: Point, axis: Point): { parallel: Point; perp: Point } {
  const dot = delta[0] * axis[0] + delta[1] * axis[1] + delta[2] * axis[2]
  const parallel: Point = [axis[0] * dot, axis[1] * dot, axis[2] * dot]
  return { parallel, perp: sub(delta, parallel) }
}

function scale(v: Point, scalar: number): Point {
  return [v[0] * scalar, v[1] * scalar, v[2] * scalar]
}

function average(deltas: Point[]): Point {
  const sum = deltas.reduce<Point>((acc, delta) => add(acc, delta), [0, 0, 0])
  return scale(sum, 1 / deltas.length)
}

function nearlyEqual(a: Point, b: Point): boolean {
  return lenSq(sub(a, b)) <= DELTA_EPS_M * DELTA_EPS_M
}

function propagationEqual(a: Point, b: Point): boolean {
  return lenSq(sub(a, b)) <= PROPAGATION_EPS_M * PROPAGATION_EPS_M
}

function effectivePortDeltas(
  constraints: Record<string, Record<string, Point>>,
): Record<string, Point> {
  return Object.fromEntries(
    Object.entries(constraints).map(([portId, bySource]) => [
      portId,
      average(Object.values(bySource)),
    ]),
  )
}

/** Unit direction of the run's segment adjacent to its `start` / `end` tip. */
function endpointAxis(path: Point[], portId: string): Point {
  const n = path.length
  const [a, b] = portId === 'start' ? [path[1]!, path[0]!] : [path[n - 2]!, path[n - 1]!]
  const dir = sub(b, a)
  const l2 = lenSq(dir)
  if (l2 < 1e-12) return [0, 0, 0]
  const l = Math.sqrt(l2)
  return [dir[0] / l, dir[1] / l, dir[2] / l]
}

function runPathFromSinglePortDelta(
  startPath: Point[],
  portId: 'start' | 'end',
  delta: Point,
): Point[] {
  const nearIdx = portId === 'start' ? 0 : startPath.length - 1
  const axis = endpointAxis(startPath, portId)
  const { parallel, perp } = decompose(delta, axis)
  const path = startPath.map((p) => add(p, perp))
  path[nearIdx] = add(path[nearIdx]!, parallel)
  return path
}

function runEndpointDeltas(startPath: Point[], path: Point[]): Record<string, Point> {
  return {
    start: sub(path[0]!, startPath[0]!),
    end: sub(path[path.length - 1]!, startPath[startPath.length - 1]!),
  }
}

/** Both ends go exactly where they are taken; each leg takes up what it can along itself. */
function runPathBetweenHeldEnds(startPath: Point[], start: Point, end: Point): Point[] {
  const path = startPath.map((p) => add(p, end))
  let left = sub(start, end)
  for (let i = 0; i < path.length - 1; i++) {
    path[i] = add(path[i]!, left)
    left = decompose(left, endpointAxis([startPath[i]!, startPath[i + 1]!], 'end')).perp
  }
  return path
}

function runPathFromPortDeltas(startPath: Point[], portDeltas: Record<string, Point>): Point[] {
  const startDelta = portDeltas.start
  const endDelta = portDeltas.end
  if (startDelta && endDelta) {
    if (startPath.length === 2) {
      return [add(startPath[0]!, startDelta), add(startPath[1]!, endDelta)]
    }

    if (nearlyEqual(startDelta, endDelta)) {
      return startPath.map((p) => add(p, startDelta))
    }

    // A fitting that follows only this run's far end pushes that end's move
    // back. Driving the run from one end alone already satisfies such a push;
    // the compromise below would shift the end again, and the fitting would
    // echo every shift.
    for (const [driven, far] of [
      ['start', 'end'],
      ['end', 'start'],
    ] as const) {
      const path = runPathFromSinglePortDelta(startPath, driven, portDeltas[driven]!)
      if (nearlyEqual(runEndpointDeltas(startPath, path)[far]!, portDeltas[far]!)) return path
    }

    const startParts = decompose(startDelta, endpointAxis(startPath, 'start'))
    const endParts = decompose(endDelta, endpointAxis(startPath, 'end'))
    const commonPerp = average([startParts.perp, endParts.perp])
    const path = startPath.map((p) => add(p, commonPerp))
    path[0] = add(path[0]!, startParts.parallel)
    path[path.length - 1] = add(path[path.length - 1]!, endParts.parallel)
    return path
  }

  return runPathFromSinglePortDelta(
    startPath,
    startDelta ? 'start' : 'end',
    (startDelta ?? endDelta)!,
  )
}

/**
 * Given the moved node in its live (in-drag) transform, produce the patches
 * that keep every connected node attached. `previewNode` is the moved node
 * with its current drag position/rotation applied so its ports recompute.
 *
 * Walks the snapshotted graph, propagating each port delta outward: fittings
 * translate rigidly, runs stretch along their axis and translate across it
 * (never skew when driven from one end), and effective port movement carries on
 * to neighbouring joints. Port-level output guards stop consistent cycles;
 * coalesced edge pushes and the step budget bound loops that keep averaging,
 * while a looped/shared run still accepts constraints at both endpoints.
 *
 * Returns `null` when the result would leave any snapshotted joint open by more
 * than `WELD_EPS_M` (pushes the followers cannot all satisfy, or a walk that ran
 * out of budget). Callers hold their last welded frame or refuse the edit.
 */
export function resolveConnectivityUpdates(
  connectivity: PortConnectivity,
  previewNode: AnyNode,
): { id: AnyNodeId; data: Partial<AnyNode> }[] | null {
  if (connectivity.customResolver) return connectivity.customResolver(previewNode)
  const [id = previewNode.id] = Object.keys(connectivity.startMovedPorts)
  const { results, apart } = solvePorts(connectivity, [{ ...previewNode, id } as AnyNode])
  return apart.size ? null : Object.values(results)
}

type PortUpdate = { id: AnyNodeId; data: Partial<AnyNode> }

/** Where every reachable node goes, and those a joint of which would open. */
function solvePorts(
  { graph, adjacency, startMovedPorts, held }: PortConnectivity,
  previews: readonly AnyNode[],
): { results: Record<string, PortUpdate>; apart: Set<string> } {
  const apart = new Set<string>()
  if (Object.keys(graph).length === 0) return { results: {}, apart }

  const movedBy: Record<string, Record<string, Point>> = {}
  for (const node of previews) {
    const start = startMovedPorts[node.id] ?? {}
    movedBy[node.id] = Object.fromEntries(
      (portsOf(node) ?? []).flatMap(({ id, position }) =>
        start[id] ? [[id, sub(position, start[id]!)]] : [],
      ),
    )
  }

  // Each pending push drives a node's port by a delta ("this collar / endpoint
  // must move by this much"). Keyed per directed joint edge: a newer push along
  // an edge replaces the queued one, since only the latest per source counts.
  const queue: string[] = []
  const pending = new Map<
    string,
    { nodeId: AnyNodeId; portId: string; delta: Point; sourceKey: string }
  >()
  const results: Record<string, PortUpdate> = {}
  const constrainedPorts: Record<string, Record<string, Record<string, Point>>> = {}
  const propagatedPorts: Record<string, Record<string, Point>> = {}

  const enqueueMates = (nodeId: string, portId: string, delta: Point) => {
    const byPort = propagatedPorts[nodeId] ?? {}
    propagatedPorts[nodeId] = byPort
    const previous = byPort[portId]
    if (previous && propagationEqual(previous, delta)) return
    byPort[portId] = delta

    const sourceKey = `${nodeId}:${portId}`
    for (const mate of adjacency[nodeId]?.[portId] ?? []) {
      if (mate.nodeId in startMovedPorts) continue
      const edgeKey = `${mate.nodeId}:${mate.portId}<${sourceKey}`
      const queued = pending.get(edgeKey)
      if (queued) {
        queued.delta = delta
        continue
      }
      pending.set(edgeKey, { nodeId: mate.nodeId, portId: mate.portId, delta, sourceKey })
      queue.push(edgeKey)
    }
  }

  const acceptPortDelta = (
    nodeId: AnyNodeId,
    portId: string,
    sourceKey: string,
    delta: Point,
  ): boolean => {
    const byPort = constrainedPorts[nodeId] ?? {}
    constrainedPorts[nodeId] = byPort
    const bySource = byPort[portId] ?? {}
    byPort[portId] = bySource
    const existing = bySource[sourceKey]
    if (existing && propagationEqual(existing, delta)) {
      return false
    }
    bySource[sourceKey] = delta
    return true
  }

  // Where a run's end is held: by a moved node, or by one that stays.
  const heldEnds = (node: GraphNode): Record<string, Point> => {
    const ends: Record<string, Point> = {}
    for (const port of held[node.id] ?? []) ends[port] = [0, 0, 0]
    for (const [port, mates] of Object.entries(adjacency[node.id] ?? {}))
      for (const mate of mates) {
        const delta = movedBy[mate.nodeId]?.[mate.portId]
        if (delta) ends[port] = delta
      }
    return ends
  }

  // Seed from the moved nodes' live port deltas.
  for (const [nodeId, deltas] of Object.entries(movedBy))
    for (const [portId, delta] of Object.entries(deltas))
      if (lenSq(delta) > DELTA_EPS_M * DELTA_EPS_M) enqueueMates(nodeId, portId, delta)

  let edgeCount = 0
  for (const byPort of Object.values(adjacency)) {
    for (const mates of Object.values(byPort)) edgeCount += mates.length
  }
  let budget = MAX_WALKS_PER_EDGE * edgeCount

  while (queue.length > 0 && budget > 0) {
    budget -= 1
    const edgeKey = queue.shift()!
    const { nodeId, portId, delta, sourceKey } = pending.get(edgeKey)!
    pending.delete(edgeKey)
    const node = graph[nodeId]
    if (!node) continue
    if (!acceptPortDelta(nodeId, portId, sourceKey, delta)) continue
    const portDeltas = effectivePortDeltas(constrainedPorts[nodeId]!)

    if (node.role === 'fitting') {
      const start = node.startPosition!
      const effectiveDelta = average(Object.values(portDeltas))
      results[nodeId] = {
        id: nodeId,
        data: { position: add(start, effectiveDelta) } as Partial<AnyNode>,
      }
      // Rigid: every collar carries the effective body translation onward.
      for (const p of node.ports) {
        enqueueMates(nodeId, p.id, effectiveDelta)
      }
    } else {
      const startPath = node.startPath!
      const holds = heldEnds(node)
      const ends = { ...portDeltas, ...holds }
      let path = runPathFromPortDeltas(startPath, ends)
      if (Object.keys(holds).length && ends.start && ends.end) {
        const now = runEndpointDeltas(startPath, path)
        if (!(nearlyEqual(now.start!, ends.start) && nearlyEqual(now.end!, ends.end)))
          path = runPathBetweenHeldEnds(startPath, ends.start, ends.end)
      }
      results[nodeId] = { id: nodeId, data: { path } as Partial<AnyNode> }
      for (const [nextPortId, nextDelta] of Object.entries(runEndpointDeltas(startPath, path))) {
        if (lenSq(nextDelta) <= DELTA_EPS_M * DELTA_EPS_M) continue
        enqueueMates(nodeId, nextPortId, nextDelta)
      }
    }
  }

  const portDelta = (nodeId: string, portId: string): Point => {
    if (nodeId in startMovedPorts) return movedBy[nodeId]?.[portId] ?? [0, 0, 0]
    const node = graph[nodeId]
    const data = results[nodeId]?.data as { position?: Point; path?: Point[] } | undefined
    if (!node || !data) return [0, 0, 0]
    if (node.role === 'fitting') return sub(data.position!, node.startPosition!)
    return runEndpointDeltas(node.startPath!, data.path!)[portId === 'start' ? 'start' : 'end']!
  }
  for (const [nodeId, byPort] of Object.entries(adjacency)) {
    for (const [portId, mates] of Object.entries(byPort)) {
      const delta = portDelta(nodeId, portId)
      for (const mate of mates) {
        const gap = sub(delta, portDelta(mate.nodeId, mate.portId))
        if (lenSq(gap) > WELD_EPS_M * WELD_EPS_M) apart.add(nodeId).add(mate.nodeId)
      }
    }
  }
  for (const [nodeId, ports] of Object.entries(held))
    if (graph[nodeId])
      for (const portId of ports)
        if (lenSq(portDelta(nodeId, portId)) > WELD_EPS_M * WELD_EPS_M) apart.add(nodeId)

  return { results, apart }
}

/**
 * What the pipes, ducts and fittings joined to nodes carried together do: solved once, with every
 * moved and every fixed port as constraints. What hangs between the carried nodes alone goes along
 * as it is (`carry`). Where nothing keeps every joint closed, the parts outside stay where they
 * are and the joints open.
 */
export function groupPortMoves(
  members: readonly AnyNode[],
  nodes: Record<string, AnyNode>,
): (
  moved: ReadonlyMap<string, Partial<AnyNode>>,
  carry: (node: AnyNode) => Partial<AnyNode>,
) => PortUpdate[] {
  const own = members.filter((node) => portsOf(node)?.length)
  const custom = own.filter((node) => nodeRegistry.forNode(node)?.connectedMove)
  const alone = custom.map((node) => ({ node, connectivity: analyzePortConnectivity(node, nodes) }))
  const together = own.filter((node) => !custom.includes(node))
  const connectivity = analyzePortConnectivity(together, nodes)
  const { graph, adjacency, held, startMovedPorts } = connectivity
  const seen = new Set<string>()
  const parts = Object.keys(graph).flatMap((from) => {
    if (seen.has(from)) return []
    const part = [from]
    const touched = new Set<string>()
    let closed = true
    seen.add(from)
    for (const id of part) {
      if (held[id]?.size) closed = false
      for (const { id: port } of graph[id]!.ports) {
        const mates = adjacency[id]?.[port] ?? []
        if (!mates.length) closed = false
        for (const { nodeId } of mates) {
          if (nodeId in startMovedPorts) touched.add(nodeId)
          else if (!seen.has(nodeId)) {
            seen.add(nodeId)
            part.push(nodeId)
          }
        }
      }
    }
    return [{ part, between: closed && touched.size > 1 }]
  })
  return (moved, carry) => {
    const at = (node: AnyNode) => ({ ...node, ...moved.get(node.id) }) as AnyNode
    const { results, apart } = solvePorts(connectivity, together.map(at))
    return [
      ...alone.flatMap(
        ({ node, connectivity }) => resolveConnectivityUpdates(connectivity, at(node)) ?? [],
      ),
      ...parts.flatMap(({ part, between }) => {
        if (between) return part.map((id) => ({ id: id as AnyNodeId, data: carry(nodes[id]!) }))
        if (part.some((id) => apart.has(id))) return []
        return part.flatMap((id) => (results[id] ? [results[id]!] : []))
      }),
    ]
  }
}
