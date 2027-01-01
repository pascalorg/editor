import { queryNodes } from '../runtime/node-queries'
import type { AnyNode, AnyNodeId, CeilingNode, ZoneFloorScript } from '../schema'
import type { CeilingFrameConfig, CeilingMedallionConfig } from '../schema/nodes/ceiling-ornament'
import type { SurfacePaintRegion } from '../schema/nodes/surface-paint-region'
import { resolveCeilingHeight } from '../services/level-height'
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
const MIN_CELL_AREA = 1e-6
const round = (value: number) => Math.round(value * 1e4) / 1e4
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
  const zone = owner.kind === 'zone' ? nodes[owner.id] : undefined
  const zoneCeiling = zone?.type === 'zone' ? zone.ceiling : undefined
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
  for (const node of queryNodes<CeilingNode>(nodes, { type: 'ceiling' })) {
    if (node.zoneId !== zone.id) continue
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
  if (owner.kind === 'ceiling') return ceiling.surfaceScript
  const zone = nodes[owner.id]
  return zone?.type === 'zone' ? zone.ceiling?.script : undefined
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
  if (target?.type === 'ceiling') {
    if (target.polygon.length < 3) return null
    return {
      polygon: roundRing(target.polygon),
      holes: (target.holes ?? []).filter((hole) => hole.length >= 3).map(roundRing),
    }
  }
  if (target?.type === 'zone') {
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

type Point = readonly [number, number]

/** A ceiling's curve with every default settled. Offsets are metres from the crown, never above it. */
export type CeilingVaultShape =
  | {
      kind: 'barrel'
      /** Middle of the vault in plan; `span` and `along` are its unit axes. */
      origin: Point
      span: Point
      along: Point
      halfSpan: number
      halfLength: number
      drop: number
      segments: number
      ribs?: { spacing: number; width: number; depth: number }
    }
  | {
      kind: 'coved'
      outline: readonly Point[]
      /** How far the cove reaches in from the wall. */
      reach: number
      drop: number
      segments: number
    }

function frameAlong(outline: readonly Point[], span: Point) {
  const along: Point = [-span[1], span[0]]
  const extent = (axis: Point) => {
    let min = Number.POSITIVE_INFINITY
    let max = Number.NEGATIVE_INFINITY
    for (const [x, z] of outline) {
      const at = x * axis[0] + z * axis[1]
      min = Math.min(min, at)
      max = Math.max(max, at)
    }
    return { mid: (min + max) / 2, half: (max - min) / 2 }
  }
  const across = extent(span)
  const length = extent(along)
  return {
    origin: [
      span[0] * across.mid + along[0] * length.mid,
      span[1] * across.mid + along[1] * length.mid,
    ] as Point,
    span,
    along,
    halfSpan: across.half,
    halfLength: length.half,
  }
}

/** The tightest frame around a room, turned with its walls only when that fits clearly better. */
function roomFrame(outline: readonly Point[]) {
  const narrow = (span: Point) => {
    const frame = frameAlong(outline, span)
    return frame.halfSpan <= frame.halfLength + 1e-6
      ? frame
      : frameAlong(outline, [-span[1], span[0]])
  }
  let best = narrow([1, 0])
  for (let i = 0; i < outline.length; i += 1) {
    const [ax, az] = outline[i]!
    const [bx, bz] = outline[(i + 1) % outline.length]!
    const length = Math.hypot(bx - ax, bz - az)
    if (length < 1e-6) continue
    const frame = narrow([(bx - ax) / length, (bz - az) / length])
    if (frame.halfSpan * frame.halfLength < best.halfSpan * best.halfLength * 0.98) best = frame
  }
  return best
}

/** The curve a ceiling follows, or null when it is flat. */
export function resolveCeilingVault(
  ceiling: Pick<CeilingNode, 'polygon' | 'vault'>,
): CeilingVaultShape | null {
  const { polygon, vault } = ceiling
  if (!vault || polygon.length < 3 || (vault.kind !== 'barrel' && vault.kind !== 'coved'))
    return null
  if (vault.kind === 'coved') {
    const { halfSpan } = roomFrame(polygon)
    if (halfSpan < 1e-3) return null
    const drop = vault.drop ?? 0.35
    // A quarter round, squeezed in a room too narrow for two of them.
    const reach = Math.min(drop, halfSpan * 0.95)
    return { kind: 'coved', outline: polygon, reach, drop, segments: vault.segments ?? 8 }
  }
  const frame =
    vault.axis === 'x' || vault.axis === 'z'
      ? frameAlong(polygon, vault.axis === 'x' ? [1, 0] : [0, 1])
      : roomFrame(polygon)
  if (frame.halfSpan < 1e-3) return null
  const drop = vault.drop ?? Math.min(0.9, Math.max(0.3, frame.halfSpan * 0.7))
  // A patch can leave ribs with only the sizes it named: the defaults are settled here.
  const ribs = vault.ribs && {
    spacing: vault.ribs.spacing ?? 1.3,
    width: vault.ribs.width ?? 0.14,
    depth: vault.ribs.depth ?? 0.1,
  }
  return {
    kind: 'barrel',
    ...frame,
    drop,
    segments: vault.segments ?? 16,
    ...(ribs ? { ribs } : {}),
  }
}

/** How far a vault hangs below its crown at a plan point: 0 at the crown, `-drop` at the walls. */
export function ceilingVaultOffsetAt(shape: CeilingVaultShape, x: number, z: number): number {
  const fromCrown =
    shape.kind === 'barrel'
      ? Math.abs((x - shape.origin[0]) * shape.span[0] + (z - shape.origin[1]) * shape.span[1]) /
        shape.halfSpan
      : 1 - outlineDistance(shape.outline, x, z) / shape.reach
  const t = Math.min(1, Math.max(0, fromCrown))
  return t === 0 ? 0 : shape.drop * (Math.sqrt(1 - t * t) - 1)
}

function outlineDistance(outline: readonly Point[], x: number, z: number): number {
  let best = Number.POSITIVE_INFINITY
  for (let i = 0; i < outline.length; i += 1) {
    const [ax, az] = outline[i]!
    const [bx, bz] = outline[(i + 1) % outline.length]!
    const dx = bx - ax
    const dz = bz - az
    const t = Math.min(1, Math.max(0, ((x - ax) * dx + (z - az) * dz) / (dx * dx + dz * dz || 1)))
    best = Math.min(best, Math.hypot(x - ax - t * dx, z - az - t * dz))
  }
  return best
}

/**
 * Height above the level of a ceiling's finished underside at a plan point: the
 * crown on a flat ceiling, the curve on a vault. `nodes` settles a ceiling that
 * follows its level's top; one with its own `height` needs none.
 */
export function ceilingSurfaceHeightAt(
  ceiling: Pick<CeilingNode, 'polygon' | 'vault' | 'height' | 'parentId'>,
  x: number,
  z: number,
  nodes: Readonly<Record<string, AnyNode>> = {},
): number {
  const crown = resolveCeilingHeight(ceiling, nodes as Record<AnyNodeId, AnyNode>)
  const shape = resolveCeilingVault(ceiling)
  return shape ? crown + ceilingVaultOffsetAt(shape, x, z) : crown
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
    node?.type === 'ceiling' &&
    role === CEILING_SURFACE_ROLE &&
    ceilingSurfaceScript(node, nodes)
  )
    return {
      status: 'refused',
      code: 'ceiling-built-by-script',
      message: `${node.name?.trim() || 'This ceiling'}'s surface is built by a script, which owns its colours. Remove the script to paint the ceiling.`,
    }
}
