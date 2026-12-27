import type { AnyNode } from '../schema'
import { sceneRoles } from '../schema/types'
import type { SceneEntry } from './scene-index'

type Nodes = Readonly<Record<string, AnyNode>>
type Group = { id: string; name: string; basis: NonNullable<SceneEntry['groupBasis']> }
type Reference = { nodeId?: string; port?: number; gapM?: number }
type Port = { id?: number; connections?: Reference[] }
type Evidence = {
  category?: string
  host?: string
  sourceId?: string
  circuit?: string
  network?: string
  serves?: string
  deviceRef?: string
  basis?: string
  ports?: Port[]
  step?: number
}
function evidence(n: AnyNode) {
  return (n.metadata?.bim ?? {}) as Evidence
}
const pretty = (s: string) =>
  s
    .replace(/^sys-(?:hvac|plumbing|electrical|lowvoltage)-/, '')
    .replace(/[-_]/g, ' ')
    .replace(/^\w/, (v) => v.toUpperCase())
    .replace(/\bahu\b/gi, 'AHU')
    .replace(/\bdwv\b/gi, 'DWV')

function recorded(name: string, circuit: boolean): Group {
  return {
    id: `system:${name}`,
    name: circuit ? `Circuit ${name}` : pretty(name),
    basis: 'Recorded system',
  }
}

// Keep the imported source assembly separate from a native duct's functional
// role ("supply" alone can include several independent air handlers).
function origin(r: SceneEntry, n: AnyNode, d: Evidence): Group | undefined {
  const family = typeof d.sourceId === 'string' ? /^(sys-[^/]+)\//.exec(d.sourceId)?.[1] : undefined
  if (
    family &&
    !n.distribution?.system?.trim() &&
    !d.network &&
    !d.circuit &&
    r.discipline === 'HVAC'
  ) {
    const ahu = /^(sys-hvac-ahu-\d+)(?:-supply-(?:flex|trunk)|-boots)?$/.exec(family)?.[1]
    const assembly =
      ahu && (!r.system || r.system === 'supply')
        ? ahu
        : family === 'sys-hvac-returns-roof' && (!r.system || r.system === 'return')
          ? family
          : undefined
    if (assembly)
      return { id: `family:${assembly}`, name: pretty(assembly), basis: 'Source family' }
  }
  if (r.system)
    return recorded(
      r.system,
      r.discipline === 'Electrical' && (r.system === d.circuit || /^[A-Z]{1,3}\d+$/.test(r.system)),
    )
  if (family) {
    const label = pretty(family)
    return {
      id: `family:${family}`,
      name: family.startsWith('sys-lowvoltage-') ? `Low voltage · ${label}` : label,
      basis: 'Source family',
    }
  }
}

function assign(r: SceneEntry, group: Group) {
  r.systemGroupId = group.id
  r.systemGroup = group.name
  r.groupBasis = group.basis
}

// The source IFC can omit the electrical system entirely. Preserve the
// distinction between joining conduit by explicit reciprocal port pairs and
// claiming knowledge of a circuit, wire or a connection after later edits.
function carrierGroups(rows: Map<string, SceneEntry>, nodes: Nodes, scope: Map<string, string>) {
  const carriers = new Map<string, Port[]>()
  for (const row of rows.values()) {
    if (row.systemGroup || !['cable-carrier-segment', 'cable-carrier-fitting'].includes(row.kind))
      continue
    const d = evidence(nodes[row.id]!)
    if (d.basis === 'IFC4' && Array.isArray(d.ports)) carriers.set(row.id, d.ports)
  }
  const seen = new Set<string>()
  const close = (ref: Reference) =>
    typeof ref?.gapM === 'number' && ref.gapM >= 0 && ref.gapM <= 0.001
  for (const start of carriers.keys()) {
    if (seen.has(start)) continue
    const queue = [start]
    seen.add(start)
    for (const id of queue)
      for (const port of carriers.get(id)!) {
        if (!Number.isSafeInteger(port?.id) || !Array.isArray(port.connections)) continue
        for (const ref of port.connections) {
          const target = ref?.nodeId
          if (
            !target ||
            seen.has(target) ||
            !Number.isSafeInteger(ref.port) ||
            !close(ref) ||
            scope.get(id) !== scope.get(target)
          )
            continue
          const mate = carriers.get(target)?.find((p) => p?.id === ref.port)
          if (
            !Array.isArray(mate?.connections) ||
            !mate.connections.some(
              (back) => back?.nodeId === id && back.port === port.id && close(back),
            )
          )
            continue
          seen.add(target)
          queue.push(target)
        }
      }
    if (queue.length < 2) continue
    const first = queue.slice().sort()[0]!
    const reference = evidence(nodes[first]!).step ?? first
    const group: Group = {
      id: `ports:${first}`,
      name: `IFC conduit · ${reference}`,
      basis: 'IFC ports',
    }
    for (const id of queue) assign(rows.get(id)!, group)
  }
}

/** Derive the same non-persistent group for the tree, search and quantity queries.
 * No spatial inference, cross-trade inheritance or writes to the scene graph. */
export function resolveDistributionGroups(entries: SceneEntry[], nodes: Nodes) {
  let buildings = 0
  const rows = new Map<string, SceneEntry>()
  const scope = new Map<string, string>()
  const source = new Map<string, string | null>()
  const references = new Map<string, Group | null>()
  const key = (building: string, trade: string) => JSON.stringify([building, trade.toLowerCase()])
  const link = (target: string, g: Group) => {
    const previous = references.get(target)
    if (previous === undefined) references.set(target, g)
    else if (previous?.id !== g.id) references.set(target, null)
  }
  for (const row of entries) {
    const n = nodes[row.id]!
    if (sceneRoles.building.node(n)) {
      buildings++
      const nets = (n.metadata?.bim as { networks?: unknown })?.networks
      if (Array.isArray(nets))
        for (const net of nets) {
          if (
            !net?.id ||
            typeof net.id !== 'string' ||
            typeof net.system !== 'string' ||
            !Array.isArray(net.nodes)
          )
            continue
          const prefix = key(n.id, net.system)
          for (const point of net.nodes) {
            if (typeof point?.hostNodeId === 'string')
              link(prefix + point.hostNodeId, { ...recorded(net.id, false), basis: 'Network host' })
          }
        }
    }
    if (!row.discipline) continue
    rows.set(row.id, row)
    const level = row.levelId ? nodes[row.levelId] : undefined
    const prefix = key(level?.parentId ?? '', row.discipline)
    scope.set(row.id, prefix)
    const d = evidence(n)
    if (typeof d.sourceId === 'string' && d.sourceId) {
      const ref = prefix + d.sourceId
      source.set(ref, source.has(ref) ? null : row.id)
    }
    const group = origin(row, n, d)
    if (group) assign(row, group)
  }
  if (!rows.size) return
  const target = (row: SceneEntry, d: Evidence) => {
    const prefix = scope.get(row.id)!
    const id = d.serves || (d.deviceRef && source.get(prefix + d.deviceRef))
    return id && prefix === scope.get(id) ? rows.get(id) : undefined
  }
  // The source associates grilles with their air-terminal boxes. An
  // electrical box or unlabelled whip alone cannot establish a circuit.
  for (const r of rows.values()) {
    if (!r.systemGroup) continue
    const d = evidence(nodes[r.id]!)
    if (!r.system && (!r.run || r.run === 'cable') && r.kind !== 'air-terminal-box') continue
    const device = target(r, d)
    if (!device || device === r) continue
    link(scope.get(device.id)! + device.id, {
      id: r.systemGroupId!,
      name: r.systemGroup,
      basis: 'Served device',
    })
  }
  for (const r of rows.values()) {
    if (r.systemGroup) continue
    const group = references.get(scope.get(r.id)! + r.id)
    if (group) assign(r, group)
  }
  // Follow the same explicit reference back to its box or short whip once.
  // Do not propagate across arbitrary chains or overwrite authored systems.
  for (const r of rows.values()) {
    if (r.system || !['junction-box', 'air-terminal-box', 'cable-segment'].includes(r.kind))
      continue
    const other = target(r, evidence(nodes[r.id]!))
    if (
      !other?.systemGroup ||
      other.systemGroupId === r.systemGroupId ||
      !other.systemGroupId?.startsWith('system:')
    )
      continue
    assign(r, { id: other.systemGroupId, name: other.systemGroup, basis: 'Served device' })
  }
  // A light can be a compound item. Its child geometry follows the
  // assembly even though only the assembly ID is wired to the branch.
  for (const r of rows.values()) {
    if (
      !sceneRoles.item.entry(r) ||
      r.systemGroup ||
      r.run ||
      references.has(scope.get(r.id)! + r.id)
    )
      continue
    const id = nodes[r.id]?.parentId
    const parent = id ? rows.get(id) : undefined
    if (
      parent &&
      sceneRoles.item.entry(parent) &&
      parent.systemGroup &&
      parent.groupBasis !== 'Assembly part' &&
      scope.get(parent.id) === scope.get(r.id)
    )
      assign(r, { id: parent.systemGroupId!, name: parent.systemGroup, basis: 'Assembly part' })
  }
  // Insulation belongs to its pipe only while both assembly references agree.
  // A panel door can identify a panel assembly, never its branch circuit.
  for (const r of rows.values()) {
    if (r.systemGroup || references.has(scope.get(r.id)! + r.id)) continue
    const n = nodes[r.id]!
    const d = evidence(n)
    let parent: SceneEntry | undefined
    if (
      r.kind === 'covering' &&
      n.parentId &&
      'partOf' in n &&
      n.partOf?.assemblyId === n.parentId
    ) {
      parent = rows.get(n.parentId)
      if (!parent || !['pipe-segment', 'pipe-fitting'].includes(parent.kind)) continue
    } else if (
      r.kind === 'discrete-accessory' &&
      d.category === 'equipment-detail' &&
      typeof d.host === 'string' &&
      (!r.hostId || r.hostId === d.host)
    ) {
      parent = rows.get(d.host)
      if (
        !parent ||
        !['tank', 'electric-distribution-board', 'hvac-equipment'].includes(parent.kind)
      )
        continue
    } else continue
    if (scope.get(parent.id) !== scope.get(r.id)) continue
    // A shared host (e.g. supply and return) stays independent of each network.
    if (!parent.systemGroup && r.kind === 'discrete-accessory') {
      const label = evidence(nodes[parent.id]!).sourceId
      const unique = label && source.get(scope.get(parent.id)! + label) === parent.id
      assign(parent, {
        id: `equipment:${parent.id}`,
        name: `Equipment · ${parent.name} · ${unique ? label : parent.id}`,
        basis: 'Assembly part',
      })
    }
    if (parent.systemGroup)
      assign(r, { id: parent.systemGroupId!, name: parent.systemGroup, basis: 'Assembly part' })
  }
  carrierGroups(rows, nodes, scope)
  for (const row of rows.values()) {
    if (!row.systemGroup) continue
    if (buildings > 1) {
      const building = row.levelId && nodes[row.levelId]?.parentId
      if (building) row.systemGroup += ` · ${nodes[building]?.name || building}`
    }
    row.search += ` ${row.systemGroup.toLowerCase()}`
  }
}
