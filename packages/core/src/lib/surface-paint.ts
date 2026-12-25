import { queryNodes } from '../runtime/node-queries'
import type { AnyNode, AnyNodeId, ZoneNode } from '../schema'
import type { SurfacePaintRegion } from '../schema/nodes/surface-paint-region'
import { areSemanticValuesEqual } from '../utils/semantic-equal'
import { area, difference, intersection, type MultiPolygon, type Ring } from './polygon-boolean'

/**
 * What is painted on parts of floors and ceilings. One place has one record: painting it takes it
 * out of every older one, also where that lies hidden under the floor of another room. So what is
 * seen after rooms are divided or joined never hangs on which of two records comes first.
 */

type Side = 'floor' | 'ceiling'

/** The outlines of an area, each without holes: one that goes round something is cut through it. */
function outlinesOf(area: MultiPolygon): Ring[] {
  return area.flatMap((part): Ring[] => {
    const [hole] = part.holes
    if (!hole) return [part.outer]
    const at = hole.reduce((sum, [x]) => sum + x, 0) / hole.length
    const [xs, zs] = [part.outer.map(([x]) => x), part.outer.map(([, z]) => z)]
    const [top, bottom] = [Math.min(...zs) - 1, Math.max(...zs) + 1]
    const halves = [
      [Math.min(...xs) - 1, at],
      [at, Math.max(...xs) + 1],
    ] as const
    return halves.flatMap(([from, to]) =>
      outlinesOf(
        intersection(part, [
          [from, top],
          [to, top],
          [to, bottom],
          [from, bottom],
        ]),
      ),
    )
  })
}

/** Less of a painted area than this (m²) is nothing. */
const NOTHING = 1e-6

/** What is left of records once an area is painted over. */
export function without(regions: readonly SurfacePaintRegion[], painted: MultiPolygon) {
  const ids = new Set(regions.map(({ id }) => id))
  return regions.flatMap((region) => {
    if (area(intersection(region.polygon, painted)) <= NOTHING) return [region]
    return asRecords(region, difference(region.polygon, painted), ids)
  })
}

/** The parts of a record that are left, each a record of its own. */
export function asRecords(region: SurfacePaintRegion, left: MultiPolygon, ids: Set<string>) {
  let count = 1
  return outlinesOf(left.filter((part) => area([part]) > NOTHING)).map((polygon, index) => {
    let { id } = region
    while (index > 0 && ids.has(id)) id = `${region.id}_${++count}`
    ids.add(id)
    return { ...region, id, polygon }
  })
}

/**
 * The records of a room or a drawn ceiling as `next`, the later over the earlier, and those of the
 * other rooms of the storey without what is newly painted: one update for each node that changes.
 */
export function paintRegions(
  nodes: Readonly<Record<string, AnyNode>>,
  id: string,
  side: Side,
  next: readonly SurfacePaintRegion[],
): { id: AnyNodeId; data: Partial<AnyNode> }[] {
  const owner = nodes[id]
  if (owner?.type === 'ceiling')
    return [{ id: owner.id, data: { regions: layered(next) } as Partial<AnyNode> }]
  if (owner?.type !== 'zone') return []
  const current = owner[side]?.regions ?? []
  const others = queryNodes(nodes, { type: 'zone', parentId: owner.parentId as AnyNodeId }).filter(
    (node): node is ZoneNode =>
      node.type === 'zone' &&
      node.id !== owner.id &&
      node.spaceRole === 'room' &&
      node.floor?.support === owner.floor?.support,
  )
  const elsewhere = others
    .filter(({ enclosureStatus }) => enclosureStatus !== 'open')
    .map(({ polygon, holes }) => ({ outer: polygon, holes: holes ?? [] }))
  const ids = new Set(next.map((region) => region.id))
  const painted: MultiPolygon = []
  const own = next.flatMap((region) => {
    if (current.some((one) => areSemanticValuesEqual(one, region))) return [region]
    // It is on the floor of its own room, not on that of the one beside it.
    const outside = area(intersection(region.polygon, elsewhere)) > NOTHING
    const pieces = outside
      ? asRecords(region, difference(region.polygon, elsewhere), ids)
      : [region]
    painted.push(...pieces.map(({ polygon }) => ({ outer: polygon, holes: [] })))
    return pieces
  })
  const updates = [
    { id: owner.id as AnyNodeId, data: { [side]: { ...owner[side], regions: layered(own) } } },
  ]
  if (painted.length)
    for (const room of others) {
      const regions = room[side]?.regions
      if (!regions?.length) continue
      const left = without(regions, painted)
      if (!areSemanticValuesEqual(left, regions))
        updates.push({ id: room.id, data: { [side]: { ...room[side], regions: left } } })
    }
  return updates as { id: AnyNodeId; data: Partial<AnyNode> }[]
}

/** The records as they show: each over those before it, none under another. */
export const layered = (regions: readonly SurfacePaintRegion[]) =>
  regions.reduce<SurfacePaintRegion[]>(
    (below, region) => [...without(below, [{ outer: region.polygon, holes: [] }]), region],
    [],
  )
