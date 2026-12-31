/**
 * Architectural assemblies that physically span multiple storeys of a building (or multiple
 * buildings / building-to-site, like a museum dome over pavilions and water) and therefore live
 * directly under `BuildingNode` or `SiteNode` rather than a single `LevelNode`:
 * - `shaft`: vertical chimney flue, service chase, stair/atrium core (shown on traversed floors in Solo)
 * - `structure`: cliff buttresses, deep piers, multi-storey structural cores (hidden in Solo interior)
 * - `envelope`: continuous folded roof-facade shells, overarching domes, double-height curtain walls
 */
export const TRANSVERSAL_KINDS = ['shaft', 'structure', 'envelope'] as const
export type TransversalKind = (typeof TRANSVERSAL_KINDS)[number]

export const TRANSVERSAL_HOSTS = ['building', 'site'] as const
export type TransversalHost = (typeof TRANSVERSAL_HOSTS)[number]
