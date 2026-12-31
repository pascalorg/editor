import {
  type AnyNode,
  type AnyNodeId,
  bestJoin,
  findLevelAncestorId,
  getRegistryVersion,
  isGeneralElement,
  type JoinPlace,
  type JoinPointer,
  type JoinSide,
  type JoinTarget,
  mayJoin,
  type NodePort,
  nodeRegistry,
  portDistributionRole,
  useScene,
} from '@pascal-app/core'
import { dot, less } from '../placement-scene'
import type { RunSurfaceTarget } from './distribution-run-contract'

/** A port plus the scene node that owns it. */
export type ScenePort = NodePort & { nodeId: AnyNodeId }

/**
 * Filter narrowing which ports a tool will snap to.
 *   - `excludeNodeId` skips the node currently being drawn/placed so a
 *     tool doesn't snap to its own preview.
 *   - `systems` keeps only ports on the listed distribution loops — duct
 *     tools pass the air loops so they ignore refrigerant service ports;
 *     the lineset tool passes `'refrigerant'` so it ignores duct collars.
 *     A port with no `system` matches any filter.
 */
export type PortFilter = {
  levelId?: AnyNodeId
  excludeNodeId?: AnyNodeId
  systems?: readonly string[]
}

// All pointer queries share the immutable scene snapshot. Rebuild only when
// the scene or registered providers change, including late plugin loading.
type Candidates = {
  revision: number
  owners: AnyNode[]
  runs: AnyNode[]
  junctions: { node: AnyNode; center: readonly number[]; radius: number; system?: string }[]
}
const snapshots = new WeakMap<Readonly<Record<AnyNodeId, AnyNode>>, Candidates>()
function candidates(nodes: Readonly<Record<AnyNodeId, AnyNode>>): Candidates {
  const revision = getRegistryVersion()
  const existing = snapshots.get(nodes)
  if (existing?.revision === revision) return existing
  const result: Candidates = { revision, owners: [], runs: [], junctions: [] }
  for (const node of Object.values(nodes)) {
    if (!node || isGeneralElement(node)) continue
    const def = nodeRegistry.forNode(node)
    if (def?.ports) result.owners.push(node)
    if ('position' in node && portDistributionRole(node) === 'fitting') {
      const ports = def?.ports?.(node)
      const center = node.position
      if (ports && ports.length >= 3 && center.length === 3)
        result.junctions.push({
          node,
          center,
          system: ports[0]?.system,
          radius: Math.min(...ports.map((p) => Math.hypot(...less(p.position, center)))),
        })
    }
    if ('path' in node) result.runs.push(node)
  }
  snapshots.set(nodes, result)
  return result
}

export function atRunJunction(
  nodes: Readonly<Record<AnyNodeId, AnyNode>>,
  parent: string | null,
  match: string | readonly string[],
  point: readonly number[],
) {
  return candidates(nodes).junctions.some(
    ({ node, center, radius, system }) =>
      node.parentId === parent &&
      (typeof match === 'string'
        ? nodeRegistry.forNode(node)?.kind === match
        : !system || match.includes(system)) &&
      Math.hypot(...less(point, center)) < radius - 1e-6,
  )
}

/**
 * Gather every typed port in the scene by asking each node's registered
 * `def.ports`. Positions are level-local meters (the kind applies its own
 * transform inside `def.ports`).
 */
export function collectScenePorts(
  filter: PortFilter = {},
  sceneNodes?: Readonly<Record<AnyNodeId, AnyNode>>,
): ScenePort[] {
  const { excludeNodeId, systems, levelId } = filter
  const nodes = sceneNodes ?? useScene.getState().nodes
  const result: ScenePort[] = []
  for (const node of candidates(nodes).owners) {
    if (
      !mayJoin({ part: { id: excludeNodeId } }, { part: node }, { nodes }) ||
      (levelId && findLevelAncestorId(node.id, nodes) !== levelId)
    )
      continue
    const ports = nodeRegistry.forNode(node)?.ports?.(node)
    if (!ports) continue
    for (const port of ports) {
      const end = { position: port.position, system: systems }
      if (mayJoin({ end }, { part: node, end: port }, { nodes }))
        result.push({ ...port, nodeId: node.id })
    }
  }
  return result
}

// ─── Run-body hits ───────────────────────────────────────────────────

/** Closest-point hit on a run's centerline (not its end ports). */
export type RunBodyHit = {
  nodeId: AnyNodeId
  /** Polyline segment hit — between `path[segmentIndex]` and `path[segmentIndex + 1]`. */
  segmentIndex: number
  /** Closest point on the centerline, level-local meters (Y interpolated). */
  point: [number, number, number]
}

type RunFilter = {
  excludeNodeId?: AnyNodeId
  kinds: readonly string[]
  levelId?: AnyNodeId
  /** What points at it, and at what. */
  pointer?: JoinPointer
  over?: string
}

/**
 * The nearest place along a run of the given kinds within `radius` of `point`: how a branch taps
 * the side of a trunk. `inPlan` measures as a plan shows it, where runs hang above the pointer and
 * a riser is a point; the place found has the run's own height either way.
 */
export function findNearestRunBody(
  point: readonly [number, number, number],
  radius: number,
  { excludeNodeId, kinds, levelId, pointer, over }: RunFilter,
  sceneNodes?: Readonly<Record<AnyNodeId, AnyNode>>,
  inPlan = false,
): RunBodyHit | null {
  const nodes = sceneNodes ?? useScene.getState().nodes
  const offers: { a: JoinSide; b: JoinTarget; seen?: JoinPlace['seen']; hit: RunBodyHit }[] = []
  for (const node of candidates(nodes).runs) {
    if (!kinds.includes(node.type)) continue
    if (levelId && findLevelAncestorId(node.id, nodes) !== levelId) continue
    const path = (node as { path?: Array<readonly [number, number, number]> }).path ?? []
    for (let i = 0; i < path.length - 1; i++) {
      const a = path[i]!
      const along = path[i + 1]!.map((v, axis) => v - a[axis]!)
      const measured = inPlan ? [along[0]!, 0, along[2]!] : along
      const lengthSq = measured.reduce((sum, v) => sum + v * v, 0)
      if (lengthSq < 1e-8) continue
      const t = point.reduce((sum, v, axis) => sum + (v - a[axis]!) * measured[axis]!, 0) / lengthSq
      const at = a.map(
        (v, axis) => v + along[axis]! * Math.min(1, Math.max(0, t)),
      ) as RunBodyHit['point']
      const gap = Math.hypot(at[0] - point[0], inPlan ? 0 : at[1] - point[1], at[2] - point[2])
      if (gap > radius) continue
      offers.push({
        a: { part: { id: excludeNodeId }, end: { position: point } },
        b: { part: node, end: { position: at } },
        seen: { gap, depth: inPlan ? -at[1] : 0 },
        hit: { nodeId: node.id, segmentIndex: i, point: at },
      })
    }
  }
  return bestJoin(offers, { nodes, pointer, over })?.hit ?? null
}

/** Surface-local crossing for wall drafting. Intersects projected U/V lines
 * and ignores runs that are not coplanar with the selected wall. */
export function findRunBodyCrossingSurface(
  start: readonly [number, number, number],
  end: readonly [number, number, number],
  endMargin: number,
  surface: RunSurfaceTarget,
  filter: { excludeNodeId?: AnyNodeId; kinds: readonly string[]; tapped?: readonly AnyNodeId[] },
  nodes: Readonly<Record<AnyNodeId, AnyNode>> = useScene.getState().nodes,
): RunBodyHit | null {
  const project = (p: readonly [number, number, number]): [number, number, number] => {
    const { origin, tangent, bitangent, normal } = surface.frame
    const d = less(p, origin)
    return [dot(d, tangent), dot(d, bitangent), dot(d, normal)]
  }
  const s0 = project(start),
    s1 = project(end)
  const dx = s1[0] - s0[0],
    dy = s1[1] - s0[1]
  const drawnLen = Math.hypot(dx, dy)
  if (drawnLen < 1e-8) return null
  const drawnPad = Math.min(0.45, endMargin / drawnLen)
  const { kinds } = filter
  let best: RunBodyHit | null = null
  let bestScore = Number.POSITIVE_INFINITY
  for (const node of candidates(nodes).runs) {
    if (
      filter.tapped?.includes(node.id) ||
      !kinds.includes(node.type) ||
      !mayJoin(
        { part: { id: filter.excludeNodeId, parentId: surface.levelId } },
        { part: node },
        { nodes },
      )
    )
      continue
    const path = (node as { path?: Array<readonly [number, number, number]> }).path
    if (!path) continue
    for (let i = 0; i < path.length - 1; i++) {
      const a = path[i]!,
        b = path[i + 1]!,
        pa = project(a),
        pb = project(b)
      const ex = pb[0] - pa[0],
        ey = pb[1] - pa[1],
        runLen = Math.hypot(ex, ey)
      const denom = dx * ey - dy * ex
      if (runLen < 1e-8 || Math.abs(denom) < 1e-9) continue
      const wx = pa[0] - s0[0],
        wy = pa[1] - s0[1]
      const s = (wx * ey - wy * ex) / denom,
        t = (wx * dy - wy * dx) / denom
      if (Math.abs(pa[2] + t * (pb[2] - pa[2]) - (s0[2] + s * (s1[2] - s0[2]))) > 0.01) continue
      const runPad = Math.min(0.45, endMargin / runLen)
      if (s <= drawnPad || s >= 1 - drawnPad || t <= runPad || t >= 1 - runPad || s >= bestScore)
        continue
      bestScore = s
      best = {
        nodeId: node.id,
        segmentIndex: i,
        point: [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t],
      }
    }
  }
  return best
}
