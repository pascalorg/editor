import { nodeRegistry } from '../registry/registry'
import { queryNodes } from '../runtime/node-queries'
import { isGeneralElement } from '../schema/element-classes'
import type { PortLink } from '../schema/port-link'
import { PortLinks } from '../schema/port-link'
import type { AnyNode, AnyNodeId } from '../schema/types'
import { isDrain, validateDrainage } from '../systems/roof/relationships'
import { jointFits, mayJoin } from './joins'
import { corePorts, isPortNode, PORT_NODE_KINDS } from './ports'

/** Built-ins evaluate without registration; plugins keep their declared pure evaluator. */
export function linkPorts(node: AnyNode) {
  if (isGeneralElement(node)) return undefined
  return nodeRegistry.forNode(node)?.ports?.(node) ?? corePorts(node)
}
export function supportsPortLinks(node: AnyNode): boolean {
  return !isGeneralElement(node) && (isPortNode(node) || Boolean(nodeRegistry.forNode(node)?.ports))
}

export type PortLinkUpdate = { id: AnyNodeId; data: { links: PortLink[] } }
export function linksOf(node: AnyNode | undefined): readonly PortLink[] {
  return node && 'links' in node && supportsPortLinks(node) ? (node.links ?? []) : []
}

type LinkWrite = [
  get: (id: string) => AnyNode | undefined,
  id: string,
  port: string,
  target: string,
  targetPort: string,
  mode: PortLink['mode'],
]
/**
 * Both halves are authored together, including when switching an end to free. One connection has one
 * joint: nothing is written where either has another, or where the two lie on each other.
 */
export function setPortLink(...link: LinkWrite): PortLinkUpdate[] {
  const [get, id, port, target, targetPort, mode] = link
  const updates = writePortLink(...link)
  return mode === 'free' || jointFits(get(id)!, port, get(target)!, targetPort, get) ? updates : []
}
function writePortLink(...[get, id, port, target, targetPort, mode]: LinkWrite): PortLinkUpdate[] {
  const a = get(id),
    b = get(target)
  if (!a || !b || a.id === b.id || !supportsPortLinks(a) || !supportsPortLinks(b))
    throw new Error('Invalid port link endpoints')
  return [
    {
      id: a.id,
      data: {
        links: [
          ...linksOf(a).filter(
            (l) => !(l.port === port && l.target === target && l.targetPort === targetPort),
          ),
          { port, target, targetPort, mode },
        ],
      },
    },
    {
      id: b.id,
      data: {
        links: [
          ...linksOf(b).filter(
            (l) => !(l.port === targetPort && l.target === id && l.targetPort === port),
          ),
          { port: targetPort, target: id, targetPort: port, mode },
        ],
      },
    },
  ]
}

/** Only the declaring half is validated. Partial collaboration batches are inert. */
export function validatePortLinkChanges(
  changed: Iterable<string>,
  get: (id: string) => AnyNode | undefined,
  previous: (id: string) => AnyNode | undefined,
): void {
  for (const id of changed) {
    const node = get(id)
    const old = previous(id)
    if (isDrain(old))
      for (const link of old.links ?? []) {
        const peer = get(link.target)
        if (isDrain(peer)) validateDrainage(peer, get)
      }
    if (isDrain(node)) validateDrainage(node, get)
    if (!node || !supportsPortLinks(node)) continue
    const links = PortLinks.parse('links' in node ? node.links : undefined)
    if (!links.length) continue
    const ports = new Set((linkPorts(node) ?? []).map((port) => port.id))
    for (const link of links) {
      if (isDrain(get(link.target)) || !ports.has(link.port) || id === link.target)
        throw new Error('Invalid port link')
    }
  }
}

/** Index once per snapshot, including hubs with many halves. */
export function portLinkIndex(nodes: Iterable<AnyNode>) {
  const keys = new Set<string>()
  for (const node of nodes)
    for (const link of linksOf(node))
      keys.add(JSON.stringify([node.id, link.port, link.target, link.targetPort, link.mode]))
  return (node: AnyNode, link: PortLink) =>
    keys.has(JSON.stringify([link.target, link.targetPort, node.id, link.port, link.mode]))
}

/** Cache each visited neighbour once; disconnected scene records are never read. */
export function portLinkMatcher(get: (id: string) => AnyNode | undefined) {
  const cache = new Map<string, Set<string>>()
  return (node: AnyNode, link: PortLink) => {
    let keys = cache.get(link.target)
    if (!keys) {
      keys = new Set(
        linksOf(get(link.target)).map((l) =>
          JSON.stringify([l.port, l.target, l.targetPort, l.mode]),
        ),
      )
      cache.set(link.target, keys)
    }
    return keys.has(JSON.stringify([link.targetPort, node.id, link.port, link.mode]))
  }
}

export function matchingPortLinks(node: AnyNode, get: (id: string) => AnyNode | undefined) {
  return linksOf(node).filter((link) =>
    linksOf(get(link.target)).some(
      (other) =>
        other.port === link.targetPort &&
        other.target === node.id &&
        other.targetPort === link.port &&
        other.mode === link.mode,
    ),
  )
}
/** Every joint of a node let go of, on both sides, with what else is written on the node. */
export function freedPortLinks(
  node: AnyNode,
  get: (id: string) => AnyNode | undefined,
  data: Partial<AnyNode> = {},
): { id: AnyNodeId; data: Partial<AnyNode> }[] {
  const updates = new Map([[node.id as AnyNodeId, data]])
  const now = (id: string) => {
    const at = get(id)
    return at && ({ ...at, ...updates.get(at.id) } as AnyNode)
  }
  for (const { port, target, targetPort } of matchingPortLinks(node, get))
    for (const { id, data } of setPortLink(now, node.id, port, target, targetPort, 'free'))
      updates.set(id, { ...updates.get(id), ...data } as Partial<AnyNode>)
  return [...updates].flatMap(([id, data]) => (Object.keys(data).length ? [{ id, data }] : []))
}
export function linkedPortLinks(node: AnyNode, get: (id: string) => AnyNode | undefined) {
  return matchingPortLinks(node, get).filter((link) => link.mode === 'linked')
}

/** Port or system edits retire invalid pairs, including free pairs, in the same write. */
export function pruneChangedPortLinks(
  nodes: Record<string, AnyNode>,
  previous: Readonly<Record<string, AnyNode>>,
  changed: Iterable<string>,
): string[] {
  const touched = new Set<string>()
  for (const id of changed) {
    const node = nodes[id],
      old = previous[id]
    if (!node || !old || !supportsPortLinks(node)) continue
    const ports = new Map((linkPorts(node) ?? []).map((p) => [p.id, p]))
    const oldPorts = new Map((linkPorts(old) ?? []).map((p) => [p.id, p]))
    const invalid = new Set(
      [...oldPorts]
        .filter(([key, p]) => !ports.has(key) || ports.get(key)?.system !== p.system)
        .map(([key]) => key),
    )
    if (!invalid.size) continue
    for (const link of linksOf(old)) {
      if (!invalid.has(link.port)) continue
      const target = nodes[link.target]
      if (target && supportsPortLinks(target)) {
        nodes[target.id] = {
          ...target,
          links: linksOf(target).filter((l) => !(l.target === id && l.targetPort === link.port)),
        } as AnyNode
        touched.add(target.id)
      }
    }
    nodes[id] = {
      ...nodes[id],
      links: linksOf(nodes[id]).filter((l) => !invalid.has(l.port)),
    } as AnyNode
    touched.add(id)
  }
  return [...touched]
}

export function removeDeletedPortLinks(
  nodes: Record<string, AnyNode>,
  deleted: ReadonlySet<string>,
  candidates?: Iterable<AnyNode>,
): string[] {
  if (!deleted.size) return []
  const touched: string[] = []
  const kinds = [
    ...PORT_NODE_KINDS,
    ...[...nodeRegistry.kindEntries()].filter(([, def]) => def.ports).map(([kind]) => kind),
  ]
  for (const node of candidates ?? queryNodes(nodes, { type: kinds })) {
    if (deleted.has(node.id)) continue
    const links = linksOf(node).filter((link) => !deleted.has(link.target))
    if (links.length === linksOf(node).length) continue
    nodes[node.id] = { ...node, links } as AnyNode
    touched.push(node.id)
  }
  return touched
}

export function remapPortLinks<T extends AnyNode>(
  node: T,
  ids: ReadonlyMap<string, string>,
  stripExternal = true,
): T {
  const links = isDrain(node) ? node.links : supportsPortLinks(node) ? linksOf(node) : undefined
  if (!links) return node
  return {
    ...node,
    links: links.flatMap((l) =>
      ids.has(l.target) ? [{ ...l, target: ids.get(l.target)! }] : stripExternal ? [] : [l],
    ),
  }
}

/** Ends this near are at one place: a joint is written there, and one that is there is kept. */
export const PORTS_MEET_M = 1e-3
/** Legacy migration tolerance. New placements require an exact snap. */
export const PORT_COINCIDENCE_M = 0.05
export function portsCoincide(
  a: { position: readonly number[]; system?: string },
  b: { position: readonly number[]; system?: string },
  tolerance = PORT_COINCIDENCE_M,
): boolean {
  if (a.system && b.system && a.system !== b.system) return false
  return a.position.reduce((sum, v, i) => sum + (v - b.position[i]!) ** 2, 0) <= tolerance ** 2
}

/** Streaming spatial hash, yielding per port so progressive ingress stays within its budget. */
export function* derivePortLinksSteps(
  nodes: Iterable<AnyNode>,
  tolerance = PORT_COINCIDENCE_M,
): Generator<void, Map<string, PortLink[]>> {
  type Entry = { node: string; port: NonNullable<ReturnType<typeof corePorts>>[number] }
  const cells = new Map<string, Entry[]>()
  const links = new Map<string, PortLink[]>()
  for (const node of nodes) {
    yield
    if (!supportsPortLinks(node)) continue
    links.set(node.id, [])
    for (const port of linkPorts(node) ?? []) {
      yield
      const [x, y, z] = port.position.map((v) => Math.floor(v / tolerance)) as [
        number,
        number,
        number,
      ]
      for (let dx = -1; dx <= 1; dx++)
        for (let dy = -1; dy <= 1; dy++)
          for (let dz = -1; dz <= 1; dz++) {
            for (const entry of cells.get(`${x + dx},${y + dy},${z + dz}`) ?? []) {
              yield
              if (entry.node === node.id || !portsCoincide(port, entry.port, tolerance)) continue
              links.get(node.id)!.push({
                port: port.id,
                target: entry.node,
                targetPort: entry.port.id,
                mode: 'linked',
              })
              links
                .get(entry.node)!
                .push({ port: entry.port.id, target: node.id, targetPort: port.id, mode: 'linked' })
            }
          }
      const key = `${x},${y},${z}`
      const bucket = cells.get(key) ?? []
      bucket.push({ node: node.id, port })
      cells.set(key, bucket)
    }
  }
  return links
}
export function derivePortLinks(
  nodes: Iterable<AnyNode>,
  tolerance = PORT_COINCIDENCE_M,
): Map<string, PortLink[]> {
  const steps = derivePortLinksSteps(nodes, tolerance)
  let step = steps.next()
  while (!step.done) step = steps.next()
  return step.value
}

/** Placement-only connection authoring. Existing free pairs are never reattached by proximity. */
function authorPortChanges<
  T extends {
    create?: { node: AnyNode; parentId?: AnyNodeId }[]
    update?: { id: AnyNodeId; data: Partial<AnyNode> }[]
    delete?: AnyNodeId[]
  },
>(before: Readonly<Record<string, AnyNode>>, changes: T, topologyOnly: boolean): T {
  const hasPorts = (node: AnyNode | undefined) => !!node && supportsPortLinks(node)
  if (
    !(
      changes.create?.some(({ node }) => hasPorts(node)) ||
      changes.update?.some(
        ({ id, data }) =>
          hasPorts(before[id]) || (before[id] && hasPorts({ ...before[id], ...data } as AnyNode)),
      ) ||
      changes.delete?.some((id) => hasPorts(before[id]))
    )
  )
    return changes
  const nodes = { ...before }
  const touched = new Set<string>()
  for (const id of changes.delete ?? []) delete nodes[id]
  for (const update of changes.update ?? []) {
    if (nodes[update.id]) nodes[update.id] = { ...nodes[update.id], ...update.data } as AnyNode
    touched.add(update.id)
  }
  for (const { node, parentId } of changes.create ?? []) {
    const placed = parentId
      ? ({ ...node, parentId, ...(isPortNode(node) ? { containedIn: parentId } : {}) } as AnyNode)
      : node
    // Split planners copy the source run; its endpoint links belong to that source id.
    nodes[node.id] = supportsPortLinks(placed) ? ({ ...placed, links: [] } as AnyNode) : placed
    touched.add(node.id)
  }
  const updates = new Map<string, PortLinkUpdate>()
  const transfers: { owner: string; link: PortLink }[] = []
  // Consumed end caps disappear in this same placement commit. Do not reintroduce
  // their mirrors when appending the new joint to a surviving run.
  const deleted = new Set(changes.delete ?? [])
  if (deleted.size)
    for (const [id, node] of Object.entries(nodes)) {
      const links = linksOf(node).filter((link) => !deleted.has(link.target as AnyNodeId))
      if (links.length === linksOf(node).length) continue
      nodes[id] = { ...node, links } as AnyNode
      updates.set(id, { id: node.id, data: { links } })
    }
  // A touched lone half has no joint to preserve. Repair its known collar if
  // it still exists at the same point, otherwise retire the declaring half.
  for (const id of touched) {
    const node = nodes[id]
    if (!node) continue
    const matches = new Set(matchingPortLinks(node, (key) => nodes[key]))
    for (const link of linksOf(node)) {
      if (matches.has(link)) continue
      const target = nodes[link.target]
      const a = linkPorts(node)?.find((p) => p.id === link.port)
      const b = target && linkPorts(target)?.find((p) => p.id === link.targetPort)
      const repaired =
        a && b && target?.parentId === node.parentId && samePlannedPort(a, b)
          ? setPortLink((key) => nodes[key], id, link.port, link.target, link.targetPort, link.mode)
          : []
      if (repaired.length) {
        for (const update of repaired) {
          nodes[update.id] = { ...nodes[update.id], ...update.data } as AnyNode
          updates.set(update.id, update)
        }
      } else {
        const value = nodes[id]!
        const links = linksOf(value).filter((l) => l !== link)
        nodes[id] = { ...value, links } as AnyNode
        updates.set(id, { id: value.id, data: { links } })
      }
    }
  }
  // A placement can trim or split an existing run. Release its old collar before
  // attaching the new tail, rather than leaving a mirror on the wrong endpoint.
  for (const id of touched) {
    const node = nodes[id]
    if (!node) continue
    for (const link of matchingPortLinks(node, (key) => nodes[key])) {
      if (jointHolds(id, link, before, nodes)) continue
      const oldPort = before[id] && linkPorts(before[id]!)?.find((p) => p.id === link.port)
      let transferred = false
      if (oldPort)
        for (const op of changes.create ?? []) {
          const tail = nodes[op.node.id]!
          if (tail.type !== node.type || tail.parentId !== node.parentId) continue
          const port = linkPorts(tail)?.find((p) => samePlannedPort(p, oldPort))
          if (port) {
            transferred = true
            transfers.push({ owner: tail.id, link: { ...link, port: port.id } })
            break
          }
        }
      if (link.mode === 'free' && !transferred) continue
      for (const [owner, port, other, otherPort] of [
        [id, link.port, link.target, link.targetPort],
        [link.target, link.targetPort, id, link.port],
      ] as const) {
        const value = nodes[owner]
        if (!value) continue
        const links = linksOf(value).filter(
          (l) => !(l.port === port && l.target === other && l.targetPort === otherPort),
        )
        nodes[owner] = { ...value, links } as AnyNode
        updates.set(owner, { id: value.id, data: { links } })
      }
    }
  }
  for (const { owner, link } of transfers) {
    if (!nodes[link.target]) continue
    // What the end had goes along with it, whatever that was.
    for (const update of writePortLink(
      (key) => nodes[key],
      owner,
      link.port,
      link.target,
      link.targetPort,
      link.mode,
    )) {
      nodes[update.id] = { ...nodes[update.id], ...update.data } as AnyNode
      updates.set(update.id, update)
    }
  }
  // Existing topology is read from stored halves. Only newly planned collars and
  // displaced endpoints are candidates when a route creates replacement parts.
  const candidates = new Set(touched)
  if (topologyOnly)
    for (const id of touched) {
      const old = before[id]
      if (old)
        for (const link of linkedPortLinks(old, (key) => before[key])) candidates.add(link.target)
    }
  const derived = topologyOnly
    ? plannedPortPairs([...candidates].flatMap((id) => (nodes[id] ? [nodes[id]!] : [])))
    : derivePortLinks(Object.values(nodes), PORTS_MEET_M)
  for (const id of touched) {
    const node = nodes[id]
    if (!node || !supportsPortLinks(node)) continue
    for (const link of derived.get(id) ?? []) {
      const target = nodes[link.target]!
      if (
        linksOf(node).some(
          (l) =>
            l.port === link.port && l.target === link.target && l.targetPort === link.targetPort,
        )
      )
        continue
      // A route's own collars are planned pairs; anything else that coincides is asked.
      if (
        !topologyOnly &&
        !mayJoin(
          { part: node, end: linkPorts(node)?.find((p) => p.id === link.port) },
          { part: target, end: linkPorts(target)?.find((p) => p.id === link.targetPort) },
          { nodes },
        )
      )
        continue
      if (node.parentId !== target.parentId) continue
      for (const update of setPortLink(
        (key) => nodes[key],
        id,
        link.port,
        link.target,
        link.targetPort,
        'linked',
      )) {
        nodes[update.id] = { ...nodes[update.id], ...update.data } as AnyNode
        updates.set(update.id, update)
      }
    }
  }
  return {
    ...changes,
    create: changes.create?.map((op) => ({ ...op, node: nodes[op.node.id]! })),
    update: [
      ...(changes.update ?? []).map((u) => ({
        ...u,
        data: { ...u.data, ...updates.get(u.id)?.data },
      })),
      ...[...updates.values()].filter(
        (u) =>
          !changes.create?.some((op) => op.node.id === u.id) &&
          !changes.update?.some((op) => op.id === u.id),
      ),
    ],
  }
}

type PortChanges = {
  create?: { node: AnyNode; parentId?: AnyNodeId }[]
  update?: { id: AnyNodeId; data: Partial<AnyNode> }[]
  delete?: AnyNodeId[]
}
export function withPortPlacementLinks<T extends PortChanges>(
  before: Readonly<Record<string, AnyNode>>,
  changes: T,
): T {
  return authorPortChanges(before, changes, false)
}
export function withPortTopologyLinks<T extends PortChanges>(
  before: Readonly<Record<string, AnyNode>>,
  changes: T,
): T {
  return authorPortChanges(before, changes, true)
}

/**
 * Whether an edit keeps a joint: its ends still meet. Ends that drifted long ago stay joined through
 * any edit that brings them no further apart.
 */
export function jointHolds(
  id: string,
  { port, target, targetPort }: PortLink,
  before: Readonly<Record<string, AnyNode>>,
  after: Readonly<Record<string, AnyNode>>,
): boolean {
  const gap = (nodes: Readonly<Record<string, AnyNode>>) => {
    const [a, b] = [nodes[id], nodes[target]].map((node) => node && linkPorts(node))
    const from = a?.find((entry) => entry.id === port)?.position
    const to = b?.find((entry) => entry.id === targetPort)?.position
    return from && to ? Math.hypot(...from.map((v, i) => v - to[i]!)) : undefined
  }
  const now = gap(after)
  if (now === undefined) return false
  return now <= PORTS_MEET_M || now <= (gap(before) ?? 0) + 1e-6
}

const sameSystem = (a: { system?: string }, b: { system?: string }) =>
  !a.system || !b.system || a.system === b.system

function samePlannedPort(
  a: { position: readonly number[]; system?: string },
  b: { position: readonly number[]; system?: string },
) {
  return sameSystem(a, b) && a.position.every((v, i) => Math.abs(v - b.position[i]!) < 1e-6)
}

/** Route planners place their collars exactly; this authors those known pairs,
 * without discovering neighbours from the rest of the scene. */
function plannedPortPairs(nodes: AnyNode[]) {
  const cells = new Map<
    string,
    { node: AnyNode; port: NonNullable<ReturnType<typeof linkPorts>>[number] }[]
  >()
  const result = new Map<string, PortLink[]>()
  for (const node of nodes) {
    result.set(node.id, [])
    for (const port of linkPorts(node) ?? []) {
      const key = JSON.stringify([node.parentId, ...port.position.map((v) => Math.round(v * 1e6))])
      const bucket = cells.get(key) ?? []
      for (const other of bucket) {
        if (other.node.id === node.id || !samePlannedPort(port, other.port)) continue
        // A surviving pair can be rewired after an offset dissolves; unrelated
        // existing parts are excluded by the caller's stored-neighbour set.
        result
          .get(node.id)!
          .push({ port: port.id, target: other.node.id, targetPort: other.port.id, mode: 'linked' })
        result
          .get(other.node.id)!
          .push({ port: other.port.id, target: node.id, targetPort: port.id, mode: 'linked' })
      }
      bucket.push({ node, port })
      cells.set(key, bucket)
    }
  }
  return result
}
