import { type AnyNode, type AnyNodeId, levelPlaneWorldY, type SlabNode } from '@pascal-app/core'

type Nodes = Readonly<Record<string, AnyNode>>

/** Before the id of a channel between two pools, where the slab stands for that and not for a pool. */
const CONNECTION = 'pool-connection:'

const ownerName = (slab: AnyNode): string | null => {
  const name = (slab.metadata as Record<string, unknown> | undefined)?.poolGroundOpeningFor
  return typeof name === 'string' ? name : null
}

/**
 * Whose opening in the ground the slab stands for, where a plugin keeps one (`poolGroundOpeningFor`
 * of its metadata: a pool, or the channel between two). Such a slab hangs under a level as any, but
 * its outline is in the plan of the Site, where the plugin has already placed it, and its own height
 * says nothing: it lies just under the deck, over a basin of any depth.
 */
export function groundOpeningOwner(slab: AnyNode): string | null {
  const name = ownerName(slab)
  return name?.startsWith(CONNECTION) ? name.slice(CONNECTION.length) : name
}

const levelY = (nodes: Nodes, levelId: string | null) =>
  levelPlaneWorldY(nodes as Record<AnyNodeId, AnyNode>, levelId ?? '') ?? 0

type Owner = Record<string, unknown>

const metres = (owner: Owner, key: string): number | null => {
  const value = owner[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** How far under its own position the floor of a basin lies, as its record says it. */
function basinDepth(pool: Owner): number | null {
  const ends = ['shallowDepth', 'deepDepth'].map((key) => metres(pool, key))
  const sloped = pool.floorProfile === 'shallow-to-deep' && ends.every((end) => end !== null)
  const depth = sloped ? Math.max(...(ends as number[])) : metres(pool, 'depth')
  return depth === null ? null : depth - (metres(pool, 'finishedDeckElevation') ?? 0)
}

/** The same of a channel: of the floor that two basins share, or of the bed the water runs over. */
function channelDepth(connection: Owner): number | null {
  const bed = metres(connection, 'lipThickness')
  return metres(connection, 'commonFloorDepth') ?? (bed === null ? null : bed / 2)
}

/**
 * Height in the world of the lowest floor of the pool or channel that the slab stands for; null where
 * it stands for none, or for one that the scene does not hold or that does not say how deep it is.
 */
export function ownedPitFloorY(nodes: Nodes, slab: AnyNode): number | null {
  const name = ownerName(slab)
  const owner = nodes[groundOpeningOwner(slab) ?? ''] as Owner | undefined
  if (!name || !owner) return null
  const depth = name.startsWith(CONNECTION) ? channelDepth(owner) : basinDepth(owner)
  if (depth === null) return null
  const [, height] = Array.isArray(owner.position) ? (owner.position as unknown[]) : []
  const standing = typeof height === 'number' ? height : 0
  return levelY(nodes, owner.parentId as string | null) + standing - depth
}

/** Height in the world of the floor of a recessed slab, or of the pool that it stands for. */
export const pitFloorY = (nodes: Nodes, slab: SlabNode): number =>
  ownedPitFloorY(nodes, slab) ?? levelY(nodes, slab.parentId) + slab.elevation
