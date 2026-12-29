import { AgentRefusal } from '../agent-tools/refusal'
import { resolveSiteTerrainVersion } from '../lib/terrain-version'
import { queryNodes } from '../runtime/node-queries'
import { writesOf } from './apply-changes'
import type { AgentOperation, NodeWrite, SceneNodes } from './types'

/** Tools whose only work is ground a version 1 site cannot hold. Terrain reads serve both versions. */
export const TERRAIN_V2_TOOLS = [
  'add_ramp',
  'add_terrain_break',
  'shape_site_terrain',
  'carve_terrain_pad',
  'grade_around_house',
  'seat_house',
  'set_terrain_plane',
  'grade_along_line',
  'add_terraces',
] as const

const V2_KINDS: ReadonlySet<unknown> = new Set(['terrain-tile', 'terrain-break', 'ramp'])
const V2_SITE_FIELDS = ['terrainZones', 'terrainGenOverlay', 'terrainRoads', 'slots'] as const

const requiresV2 = (what: string, details: Record<string, unknown>) =>
  new AgentRefusal(
    'requires_terrain_v2',
    `Requires Terrain v2: ${what}. This site is on Terrain v1, a single sculpted heightfield; nothing was changed. Terrain reads, its lot, water and planting work as they are.`,
    details,
  )

/** What a written record holds that only version 2 draws, in words; null when it holds nothing so. */
function v2Content(type: unknown, data: Readonly<Record<string, unknown>>): string | null {
  if (V2_KINDS.has(type)) return `a ${type} is part of it`
  if (type === 'slab' && data.terrainMode === 'draped')
    return 'a slab draped over the ground is part of it'
  if (type !== 'site') return null
  if (data.terrainVersion === 2) return 'a site moves to it from the editor, not by an edit'
  const field = V2_SITE_FIELDS.find((name) => data[name] != null)
  return field ? `a site's ${field} are part of it` : null
}

/** A scene with no site has no ground to version: each tool says so itself. */
const onTerrainV1 = (nodes: SceneNodes) =>
  queryNodes(nodes, { type: 'site' }).length > 0 && resolveSiteTerrainVersion(nodes) === 1

/** The refusal of a write that would bring Terrain v2 into a version 1 scene; null when none does. */
export function terrainWriteRefusal(
  nodes: SceneNodes,
  writes: readonly NodeWrite[],
): AgentRefusal | null {
  for (const write of writes) {
    if (write.op === 'delete') continue
    const id = write.op === 'create' ? write.node.id : write.id
    const what =
      write.op === 'create'
        ? v2Content(write.node.type, write.node)
        : v2Content(write.data.type ?? nodes[id]?.type, write.data)
    if (what && onTerrainV1(nodes)) return requiresV2(what, { id })
  }
  return null
}

/** Operations by tool name, each refused where it needs, or would write, Terrain v2 on a version 1 site. */
export const keepingTerrainVersion = <Operations extends Record<string, AgentOperation<never>>>(
  operations: Operations,
  asTheyAre: readonly (keyof Operations)[],
): Operations => {
  const authoring: readonly string[] = TERRAIN_V2_TOOLS
  return Object.fromEntries(
    Object.entries(operations).map(([name, operation]) => [
      name,
      asTheyAre.includes(name)
        ? operation
        : (((nodes, input, context) => {
            if (authoring.includes(name) && onTerrainV1(nodes))
              throw requiresV2(`${name} shapes ground with tiles, breaks and ramps`, { tool: name })
            const outcome = operation(nodes, input, context)
            const refusal = outcome.changes && terrainWriteRefusal(nodes, writesOf(outcome.changes))
            if (refusal) throw refusal
            return outcome
          }) satisfies AgentOperation<never>),
    ]),
  ) as Operations
}
