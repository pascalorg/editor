import { isNode } from '../runtime/node-queries'
import { type AnyNode, CeilingNode, type ZoneFloorScript, ZoneNode } from '../schema'
import type { CeilingFrameConfig, CeilingMedallionConfig } from '../schema/nodes/ceiling-ornament'
import type { SurfacePaintRegion } from '../schema/nodes/surface-paint-region'
import { type FloorScriptInputs, floorScriptInputsKey } from './floor-script'
import {
  area,
  difference,
  intersection,
  type MultiPolygon,
  type Ring,
  union,
} from './polygon-boolean'

/**
 * Who paints which part of a ceiling's underside. A ceiling draws its own
 * finish (`slots.surface`) except where a paint region covers it; regions later
 * in the list win. An automatic ceiling is rebuilt from its room, so the room
 * holds its regions (`zone.ceiling.regions`); a manual ceiling holds its own
 * (`ceiling.regions`). Pure 2D in level XZ — the renderer triangulates the
 * cells, the paint path reads the roles.
 */

export const CEILING_SURFACE_ROLE = 'surface'
/** Slightly below the ceiling underside so a scripted ceiling finish never z-fights with it. */
export const CEILING_SCRIPT_DROP = 0.001
const CEILING_NODE_KIND = CeilingNode.shape.type.unwrap().value
const ROUND_SCALE = 1e4
const MIN_CELL_AREA = 1e-6
const round = (value: number) => Math.round(value * ROUND_SCALE) / ROUND_SCALE
const roundRing = (ring: readonly [number, number][]): [number, number][] =>
  ring.map(([x, z]) => [round(x), round(z)])

export function ceilingRegionRole(regionId: string): string {
  return `region:${regionId}`
}

export function parseCeilingRegionRole(role: string): string | null {
  return role.startsWith('region:') && role.length > 'region:'.length
    ? role.slice('region:'.length)
    : null
}

/** Whether a ceiling's regions live on its room (an automatic ceiling) rather than on itself. */
export function ceilingRegionsOwner(
  ceiling: Pick<CeilingNode, 'id' | 'boundary' | 'zoneId'>,
): { kind: 'zone'; id: string } | { kind: 'ceiling'; id: string } {
  return ceiling.boundary === 'auto' && ceiling.zoneId
    ? { kind: 'zone', id: ceiling.zoneId }
    : { kind: 'ceiling', id: ceiling.id }
}

/** The paint regions a ceiling draws: its room's for an automatic ceiling, its own otherwise. */
export function ceilingPaintRegions(
  ceiling: Pick<CeilingNode, 'id' | 'boundary' | 'zoneId' | 'regions'>,
  nodes: Readonly<Record<string, AnyNode | undefined>>,
): readonly SurfacePaintRegion[] {
  const owner = ceilingRegionsOwner(ceiling)
  if (owner.kind === 'ceiling') return ceiling.regions ?? []
  const zone = nodes[owner.id]
  return zone?.type === 'zone' ? (zone.ceiling?.regions ?? []) : []
}

export type CeilingOrnaments = {
  medallion?: CeilingMedallionConfig
  frame?: CeilingFrameConfig
}

/**
 * The sculpted ceiling medallion and moulded frame a ceiling draws: its room's
 * for an automatic ceiling (`zone.ceiling`), falling back to its own fields on
 * manual ceilings. Disabled ornaments (`enabled === false`) resolve to absent.
 */
export function ceilingOrnaments(
  ceiling: Pick<CeilingNode, 'id' | 'boundary' | 'zoneId' | 'medallion' | 'frame'>,
  nodes: Readonly<Record<string, AnyNode | undefined>>,
): CeilingOrnaments {
  const owner = ceilingRegionsOwner(ceiling)
  const zone = owner.kind === CEILING_NODE_KIND ? undefined : nodes[owner.id]
  const zoneCeiling = isNode(zone, ZoneNode) ? zone.ceiling : undefined
  const rawMedallion = zoneCeiling?.medallion ?? ceiling.medallion
  const rawFrame = zoneCeiling?.frame ?? ceiling.frame
  return {
    ...(rawMedallion && rawMedallion.enabled !== false ? { medallion: rawMedallion } : {}),
    ...(rawFrame && rawFrame.enabled !== false ? { frame: rawFrame } : {}),
  }
}

export type CeilingSurfaceCell = {
  /** `surface` (the ceiling's own finish) or `region:<id>`. */
  role: string
  /** The region's finish; absent for the ceiling's own `surface`. */
  finish?: SurfacePaintRegion['finish']
  polygons: MultiPolygon
}

/**
 * Disjoint cells covering the ceiling (outline minus `holes`): each region
 * takes what the later ones left, and `surface` is the rest. Regions that miss
 * the ceiling produce no cell.
 */
export function computeCeilingSurfaceCells(
  outline: readonly [number, number][],
  holes: readonly (readonly [number, number][])[],
  regions: readonly SurfacePaintRegion[],
): CeilingSurfaceCell[] {
  const surface: MultiPolygon = [
    {
      outer: outline.map(([x, z]) => [x, z]) as Ring,
      holes: holes.map((hole) => [...hole] as Ring),
    },
  ]
  let remaining = holes.length ? union([surface]) : surface
  const cells: CeilingSurfaceCell[] = []
  for (let index = regions.length - 1; index >= 0; index -= 1) {
    const region = regions[index]!
    if (region.polygon.length < 3 || !remaining.length) continue
    const part = intersection(union([region.polygon as Ring]), remaining)
    if (area(part) < MIN_CELL_AREA) continue
    cells.push({ role: ceilingRegionRole(region.id), finish: region.finish, polygons: part })
    remaining = difference(remaining, part)
  }
  if (area(remaining) >= MIN_CELL_AREA)
    cells.push({ role: CEILING_SURFACE_ROLE, polygons: remaining })
  return cells.reverse()
}

/** What the partition of one ceiling depends on — its outline, holes and regions. */
export function ceilingSurfaceSignature(
  ceiling: Pick<CeilingNode, 'polygon' | 'holes'>,
  regions: readonly SurfacePaintRegion[],
): string {
  return JSON.stringify([ceiling.polygon, ceiling.holes ?? [], regions])
}

/** Finds the ceiling node linked to a room (`zoneId === zone.id`), preferring the same level. */
export function findRoomCeiling(
  nodes: Readonly<Record<string, AnyNode | undefined>>,
  zone: { id: string; parentId?: string | null },
): CeilingNode | undefined {
  let fallback: CeilingNode | undefined
  for (const node of Object.values(nodes)) {
    if (!isNode(node, CeilingNode) || node.zoneId !== zone.id) continue
    if (!zone.parentId || node.parentId === zone.parentId) return node
    fallback ??= node
  }
  return fallback
}

/**
 * The finish script a ceiling draws on its underside: its room's (`zone.ceiling.script`) for an
 * automatic ceiling, or its own (`ceiling.surfaceScript`) for a manual ceiling.
 */
export function ceilingSurfaceScript(
  ceiling: Pick<CeilingNode, 'id' | 'boundary' | 'zoneId' | 'surfaceScript'>,
  nodes: Readonly<Record<string, AnyNode | undefined>>,
): ZoneFloorScript | undefined {
  const owner = ceilingRegionsOwner(ceiling)
  if (owner.kind === CEILING_NODE_KIND) return ceiling.surfaceScript
  const zone = nodes[owner.id]
  return isNode(zone, ZoneNode) ? zone.ceiling?.script : undefined
}

/**
 * What a ceiling finish script is built for, in metres: the ceiling's outline and holes (for a
 * ceiling node directly, or a room's ceiling — falling back to the room polygon when its ceiling
 * node has not been created yet). Null when the room's ceiling is off or the outline is invalid.
 */
export function ceilingScriptInputs(
  nodes: Readonly<Record<string, AnyNode | undefined>>,
  targetId: string,
): FloorScriptInputs | null {
  const target = nodes[targetId]
  if (isNode(target, CeilingNode)) {
    if (target.polygon.length < 3) return null
    return {
      polygon: roundRing(target.polygon),
      holes: (target.holes ?? []).filter((hole) => hole.length >= 3).map(roundRing),
    }
  }
  if (isNode(target, ZoneNode)) {
    if (target.hasCeiling === false) return null
    const ceiling = findRoomCeiling(nodes, target)
    if (ceiling && ceiling.polygon.length >= 3) {
      return {
        polygon: roundRing(ceiling.polygon),
        holes: (ceiling.holes ?? []).filter((hole) => hole.length >= 3).map(roundRing),
      }
    }
    if (target.polygon.length < 3) return null
    return {
      polygon: roundRing(target.polygon),
      holes: (target.holes ?? []).filter((hole) => hole.length >= 3).map(roundRing),
    }
  }
  return null
}

/** The key a ceiling finish script keeps of the outline it was built for (`ZoneFloorScript.inputs`). */
export function ceilingScriptInputsKey(inputs: FloorScriptInputs): string {
  return floorScriptInputsKey(inputs)
}

export type CeilingScriptPaintRefusal = {
  status: 'refused'
  code: 'ceiling-built-by-script'
  message: string
}

/** Why a ceiling's underside cannot be painted: a finish script builds it and owns its colours. */
export function ceilingScriptPaintRefusal(
  nodes: Readonly<Record<string, AnyNode | undefined>>,
  node: AnyNode | undefined,
  role: string,
): CeilingScriptPaintRefusal | undefined {
  if (
    isNode(node, CeilingNode) &&
    role === CEILING_SURFACE_ROLE &&
    ceilingSurfaceScript(node, nodes)
  )
    return {
      status: 'refused',
      code: 'ceiling-built-by-script',
      message: `${node.name?.trim() || 'This ceiling'}'s surface is built by a script, which owns its colours. Remove the script to paint the ceiling.`,
    }
}
