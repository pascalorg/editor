import type { SlabNode } from '../schema'

type OutdoorSlab = Partial<
  Pick<SlabNode, 'terrainMode' | 'plateRole' | 'boundary' | 'autoFromWalls' | 'recessed'>
>

/** An outdoor surface drawn by hand that follows the ground: a floor plate or a pit never does. */
export function isDrapedSurface(slab: OutdoorSlab): boolean {
  return (
    slab.terrainMode === 'draped' &&
    !slab.plateRole &&
    slab.boundary !== 'auto' &&
    !slab.autoFromWalls &&
    !slab.recessed
  )
}

/**
 * Whether a node is flatwork the site's works laid on a level (`add_site_surface`: a lawn, a
 * driveway, a path, a patio, marked `metadata.flatwork`) or a surface draped on the ground. It stands on the building's level for its
 * elevation, but it is outdoors and not a floor of the building: it takes no part in where the
 * building stands against the ground (a lot-wide lawn under a hill is not a floor buried by it), in
 * what covers a basement (a lawn does not), or in the box the level's rooms stand in.
 */
export function isSiteFlatwork(node: { metadata?: unknown } & OutdoorSlab): boolean {
  return flatworkKind(node) !== undefined || isDrapedSurface(node)
}

const PAVING: readonly unknown[] = ['walk', 'path', 'driveway', 'patio']

/** Flatwork nothing grows through: any but a lawn. A draped surface nobody named is paving. */
export function isPavedFlatwork(node: { metadata?: unknown } & OutdoorSlab): boolean {
  const kind = flatworkKind(node)
  return kind === undefined ? isDrapedSurface(node) : PAVING.includes(kind)
}

function flatworkKind(node: { metadata?: unknown }): unknown {
  const metadata = node.metadata
  return typeof metadata === 'object' && metadata !== null && 'flatwork' in metadata
    ? metadata.flatwork
    : undefined
}
