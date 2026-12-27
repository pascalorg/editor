import { resolveLevelId } from '../lib/node-ancestry'
import { area, intersection, type MultiPolygon, union } from '../lib/polygon-boolean'
import { queryNodes } from '../runtime/node-queries'
import type { AnyNode, AnyNodeId, CeilingNode, SlabNode, SurfaceHoleMetadata } from '../schema'
import { isNativeSlab } from '../schema/element-base-kinds'

type Point2D = [number, number]
export type OpeningSurface = SlabNode | CeilingNode
export function isOpeningSurface(node: AnyNode | undefined): node is OpeningSurface {
  return isNativeSlab(node) || node?.type === 'ceiling'
}
export function openingEnvironment(node: AnyNode | undefined) {
  return node?.type === 'level' || node?.type === 'building' || isOpeningSurface(node)
}

export const openingSurfaces = (nodes: Readonly<Record<string, AnyNode>>) =>
  queryNodes(nodes, { type: ['slab', 'ceiling'] }).filter(isOpeningSurface)

export const sideOf = (surface: { type?: string }): 'floor' | 'ceiling' =>
  isNativeSlab(surface) ? 'floor' : 'ceiling'

/** What a storey has of floor and ceiling, by outline. */
export function storeyOutline(nodes: Readonly<Record<string, AnyNode>>, levelId: string) {
  const surfaces = openingSurfaces(nodes).filter((surface) => surface.parentId === levelId)
  return union(surfaces.map((surface) => surface.polygon))
}

/** An opening's outline as the storey shows it: what goes past the edge opens nothing. */
export function openingWithin(ring: Point2D[], storey: MultiPolygon): Point2D[][] {
  const parts = intersection(ring, storey).filter((part) => area([part]) > 1e-6)
  const whole = !parts.length || area(parts) > area([{ outer: ring, holes: [] }]) - 1e-6
  return whole ? [ring] : parts.map((part) => part.outer)
}

function pointsEqual(a: Point2D, b: Point2D, tolerance = 1e-5) {
  const dx = a[0] - b[0]
  const dz = a[1] - b[1]
  return dx * dx + dz * dz <= tolerance * tolerance
}

function polygonsEqual(left: Point2D[][], right: Point2D[][]) {
  if (left.length !== right.length) return false
  return left.every((polygon, polygonIndex) => {
    const other = right[polygonIndex]
    if (!(other && polygon.length === other.length)) return false
    return polygon.every((point, pointIndex) => {
      const otherPoint = other[pointIndex]
      if (!otherPoint) return false
      return pointsEqual(point, otherPoint)
    })
  })
}

function metadataEqual(left: SurfaceHoleMetadata[], right: SurfaceHoleMetadata[]) {
  if (left.length !== right.length) return false
  return left.every(
    (entry, index) =>
      entry.source === right[index]?.source &&
      (entry.elevatorId ?? null) === (right[index]?.elevatorId ?? null) &&
      (entry.stairId ?? null) === (right[index]?.stairId ?? null) &&
      (entry.openingId ?? null) === (right[index]?.openingId ?? null),
  )
}

/** Project the same owner cuts into the existing preview and historical migration format.
 * Preserve manual holes and keep the order manual, lift, stair on both sides of a storey. */
export function automaticOpenings<T extends { id: string }>(
  nodes: Record<string, AnyNode>,
  source: 'stair' | 'elevator',
  candidates: (levelId: string, ceiling: boolean) => readonly T[],
  outline: (owner: T, host: OpeningSurface, levelId: string) => Point2D[][] | null,
  covered: (holes: Point2D[][], ring: Point2D[]) => boolean,
) {
  const updates: Array<{ id: AnyNodeId; data: Partial<OpeningSurface> }> = []
  for (const host of openingSurfaces(nodes)) {
    const level = resolveLevelId(host, nodes)
    const floor = sideOf(host) === 'floor'
    const existing = (host.holes ?? []).map((polygon, i) => ({
      polygon,
      metadata: host.holeMetadata?.[i] ?? { source: 'manual' as const },
    }))
    const kept = existing.filter((e) => e.metadata.source !== source)
    const rings = kept.map((e) => e.polygon)
    const additions = candidates(level, !floor).flatMap((owner) => {
      const polygons = outline(owner, host, level)
      if (!polygons)
        return existing.filter(
          (e) =>
            e.metadata.source === source &&
            (e.metadata.stairId ?? e.metadata.elevatorId) === owner.id,
        )
      const metadata: SurfaceHoleMetadata =
        source === 'stair' ? { source, stairId: owner.id } : { source, elevatorId: owner.id }
      return polygons.filter((p) => !covered(rings, p)).map((p) => ({ polygon: p, metadata }))
    })
    const rows = [
      ...kept.filter((e) => e.metadata.source !== 'stair'),
      ...additions,
      ...kept.filter((e) => e.metadata.source === 'stair'),
    ]
    const holes = rows.map((e) => e.polygon),
      holeMetadata = rows.map((e) => e.metadata)
    if (
      !polygonsEqual(host.holes ?? [], holes) ||
      !metadataEqual(
        existing.map((e) => e.metadata),
        holeMetadata,
      )
    )
      updates.push({ id: host.id, data: { holes, holeMetadata } })
  }
  return updates
}
