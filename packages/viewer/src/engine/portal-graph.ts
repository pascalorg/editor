import type { TemplateBounds } from './compiler/types'
import type { SceneEpoch } from './stream-contracts'

/** Reserved exterior cell. All other identifiers refer to physical occurrences. */
export const EXTERIOR = ''
export type WorldBox = TemplateBounds
export type PortalCell = {
  kind: 'cell'
  id: string
  bounds: WorldBox
  /** All openings, including voids, are accounted for. Missing certification fails open. */
  complete: boolean
  open?: boolean
  /** The bounds reach past the room itself, so an eye within them may stand outside it. */
  loose?: boolean
}
export type Aperture = {
  kind: 'glass' | 'door' | 'opening' | 'void'
  from: string
  to: string
  bounds?: WorldBox
  directed?: boolean
  /**
   * The plane `[x, y, z, distance]` of the opening, facing out of the cell it leads to. No straight
   * ray enters through it from an eye behind that plane.
   */
  outward?: readonly [number, number, number, number]
  /** A closed door must also be certified opaque over the entire aperture. */
  closedOpaque?: boolean
  /** Openings whose leaves or panes fill the entire aperture. Whether they are shut is read live. */
  openings?: readonly string[]
}
export type StructuralRecord = PortalCell | Aperture | { kind: 'shaft'; bounds: WorldBox }
export type PortalGraph = {
  epoch: number | SceneEpoch
  cells: ReadonlyMap<string, PortalCell>
  links: ReadonlyMap<string, readonly Aperture[]>
  /** Broad phase sorted by actual base elevation. Prefix maxima include overlapping tall rooms. */
  byElevation: readonly { cell: PortalCell; maxTop: number }[]
  complete: boolean
}

export function hasMeasuredPortals({ links }: PortalGraph) {
  for (const list of links.values()) if (list.some(({ bounds }) => bounds)) return true
  return false
}

export function validBounds(b: WorldBox) {
  return b.length === 6 && b.every(Number.isFinite) && b[0] <= b[3] && b[1] <= b[4] && b[2] <= b[5]
}

export function overlaps(a: WorldBox, b: WorldBox) {
  return (
    a[0] <= b[3] && a[3] >= b[0] && a[1] <= b[4] && a[4] >= b[1] && a[2] <= b[5] && a[5] >= b[2]
  )
}

/** World-space inputs let rotated, mirrored and offset occurrences share the same traversal. */
export function buildPortalGraph(
  epoch: PortalGraph['epoch'],
  structuralRecords: readonly StructuralRecord[],
): PortalGraph {
  const cells = new Map<string, PortalCell>()
  const links = new Map<string, Aperture[]>([[EXTERIOR, []]])
  let complete = true
  for (const cell of structuralRecords) {
    if (cell.kind !== 'cell') continue
    if (!cell.id || cells.has(cell.id) || !validBounds(cell.bounds) || !cell.complete)
      complete = false
    cells.set(cell.id, cell)
    links.set(cell.id, [])
  }
  function connect(edge: Aperture) {
    const { from, to } = edge
    if (!links.has(from) || !links.has(to) || (edge.bounds && !validBounds(edge.bounds))) {
      complete = false
      return
    }
    links.get(from)!.push(edge)
    if (!edge.directed) links.get(to)!.push({ ...edge, from: to, to: from })
  }
  for (const record of structuralRecords) {
    if (record.kind === 'cell') {
      if (record.open) connect({ kind: 'opening', from: record.id, to: EXTERIOR })
    } else if (record.kind === 'shaft') {
      if (!validBounds(record.bounds)) complete = false
      // An open volume joins every room touching its full XYZ span, including opposite galleries.
      const adjacent = [...cells.values()].filter((cell) => overlaps(record.bounds, cell.bounds))
      if (adjacent.length < 2) complete = false
      for (let i = 1; i < adjacent.length; i++) {
        connect({ kind: 'void', from: adjacent[0]!.id, to: adjacent[i]!.id, bounds: record.bounds })
      }
    } else connect(record)
  }
  let maxTop = -Infinity
  const byElevation = [...cells.values()]
    .sort((a, b) => a.bounds[1] - b.bounds[1])
    .map((cell) => {
      maxTop = Math.max(cell.bounds[4], maxTop)
      return { cell, maxTop }
    })
  return { epoch, cells, links, byElevation, complete: complete && cells.size > 0 }
}
