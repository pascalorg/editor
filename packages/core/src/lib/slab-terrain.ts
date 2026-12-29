import type { AnyNode, AnyNodeId, SiteNode, SlabNode } from '../schema'
import { DEFAULT_SLAB_ELEVATION } from '../schema/nodes/slab'
import { getLevelElevations, type LevelElevation } from '../services/storey'
import { surfaceHeightAt, type TerrainField } from './terrain-field'
import { persistedTerrainFieldOf } from './terrain-source-persisted'

export type SlabTerrainFrame = {
  field: TerrainField | null
  baseY: number
  toSite: (x: number, z: number) => [number, number]
}

type SiteFieldReader = (
  site: SiteNode,
  nodes: Readonly<Record<string, AnyNode>>,
) => TerrainField | null

/** An outdoor surface drawn by hand that follows the ground: a floor plate or a pit never does. */
export function isDrapedSurface(slab: SlabNode): boolean {
  return (
    slab.terrainMode === 'draped' &&
    !slab.plateRole &&
    slab.boundary !== 'auto' &&
    !slab.autoFromWalls &&
    !slab.recessed
  )
}

/** `fieldOf` reads the site's ground: the stored one, or `terrainFieldOf` for a stroke in progress. */
export function slabTerrainFrameOf(
  slab: SlabNode,
  nodes: Readonly<Record<string, AnyNode>>,
  fieldOf: SiteFieldReader = persistedTerrainFieldOf,
  levelElevations?:
    | ReadonlyMap<string, LevelElevation>
    | (() => ReadonlyMap<string, LevelElevation>),
): SlabTerrainFrame | null {
  if (!isDrapedSurface(slab)) return null
  const level = slab.parentId ? nodes[slab.parentId] : undefined
  const building = level?.parentId ? nodes[level.parentId] : undefined
  const site = building?.parentId ? nodes[building.parentId] : undefined
  if (level?.type !== 'level' || building?.type !== 'building' || site?.type !== 'site') return null
  if (Math.abs(building.rotation[0]) > 1e-9 || Math.abs(building.rotation[2]) > 1e-9) return null
  const angle = building.rotation[1]
  const cosine = Math.cos(angle)
  const sine = Math.sin(angle)
  const elevations =
    typeof levelElevations === 'function'
      ? levelElevations()
      : (levelElevations ?? getLevelElevations(nodes as Record<AnyNodeId, AnyNode>))
  const baseY = building.position[1] + (elevations.get(level.id)?.baseY ?? 0)
  return {
    field: fieldOf(site, nodes),
    baseY,
    toSite: (x, z) => [
      cosine * x + sine * z + building.position[0],
      -sine * x + cosine * z + building.position[2],
    ],
  }
}

export function slabTerrainHeightForFrame(
  frame: SlabTerrainFrame | null,
  slabElevation: number,
  x: number,
  z: number,
): number {
  if (!frame) return slabElevation
  const [siteX, siteZ] = frame.toSite(x, z)
  return (
    (frame.field ? surfaceHeightAt(frame.field, siteX, siteZ) : 0) - frame.baseY + slabElevation
  )
}

export function slabTerrainHeightAt(
  slab: SlabNode,
  nodes: Readonly<Record<string, AnyNode>>,
  x: number,
  z: number,
  fieldOf: SiteFieldReader = persistedTerrainFieldOf,
): number {
  return slabTerrainHeightForFrame(
    slabTerrainFrameOf(slab, nodes, fieldOf),
    slab.elevation ?? DEFAULT_SLAB_ELEVATION,
    x,
    z,
  )
}

/** Each slab's height under one plan point of its level: what stands there rests on it. */
export function slabElevationUnder(
  nodes: Readonly<Record<string, AnyNode>>,
  [x, , z]: readonly [number, number, number],
): (slab: SlabNode) => number {
  return (slab) => slabTerrainHeightAt(slab, nodes, x, z)
}
