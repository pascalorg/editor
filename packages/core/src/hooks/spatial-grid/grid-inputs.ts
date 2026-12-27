import { coreDefinitions } from '../../registry/core-definitions'
import { capabilityOf, getRegistryVersion, nodeRegistry } from '../../registry/registry'
import type { Capabilities } from '../../registry/types'
import type { AnyNode } from '../../schema/types'

type Grid = NonNullable<Capabilities['grid']>
export function gridOf(node: AnyNode): Grid | undefined {
  return capabilityOf(node, 'grid')
}

// Rebuild on plugin registration only. The live and detached grids use the
// same query selections; no scene traversal is needed to discover participants.
let version = -1
let inputs: ReturnType<typeof collect>
function collect() {
  const defs = new Map(Object.entries(coreDefinitions))
  for (const [kind, def] of nodeRegistry.kindEntries()) {
    const core = defs.get(kind)
    defs.set(kind, core ? { ...core, ...def.capabilities } : def.capabilities)
  }
  const indexed: string[] = [],
    hosts: string[] = [],
    consumers: string[] = [],
    support: string[] = []
  for (const [kind, { grid, floorPlaced }] of defs) {
    if (grid?.changes?.placement) {
      indexed.push(kind)
      if (!floorPlaced) hosts.push(kind)
    }
    if (floorPlaced || grid?.follows?.includes('floor')) consumers.push(kind)
    if (floorPlaced || grid?.changes?.outline || grid?.follows?.includes('covering'))
      support.push(kind)
  }
  return { indexed, hosts, consumers, support }
}
export function gridInputs() {
  if (version !== getRegistryVersion()) {
    inputs = collect()
    version = getRegistryVersion()
  }
  return inputs
}
export function gridChanged(
  before: AnyNode | undefined,
  after: AnyNode | undefined,
  part: keyof NonNullable<Grid['changes']>,
) {
  if (before === after) return false
  const prior = before && gridOf(before)?.changes?.[part]
  const next = after && gridOf(after)?.changes?.[part]
  if (!prior || !next || !before || !after || before.type !== after.type) return !!(prior || next)
  return next.some((key) => {
    const a = (before as Record<string, unknown>)[key],
      b = (after as Record<string, unknown>)[key]
    if (a === b) return false
    // Compare position and rotation tuples by value. Polygon rings and hole
    // lists follow the immutable geometry reference, even for empty lists.
    if (part === 'placement' && Array.isArray(a) && typeof a[0] === 'number' && Array.isArray(b))
      return a.length !== b.length || a.some((v, i) => v !== b[i])
    if (key === 'slope') {
      const sa = a as { direction?: number; pitch?: number } | undefined
      const sb = b as { direction?: number; pitch?: number } | undefined
      const pa =
        typeof sa?.pitch === 'number' && Number.isFinite(sa.pitch) && sa.pitch > 1e-6 ? sa.pitch : 0
      const pb =
        typeof sb?.pitch === 'number' && Number.isFinite(sb.pitch) && sb.pitch > 1e-6 ? sb.pitch : 0
      if (pa === 0 && pb === 0) return false
      return pa !== pb || sa?.direction !== sb?.direction
    }
    return true
  })
}
