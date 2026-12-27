import {
  type AnyNode,
  isNativeDoor,
  isNativeWall,
  isNativeWindow,
  type PortLink,
  readWallJoins,
  type WallNode,
} from '@pascal-app/core'
import { text } from './export/ifc-model'
import type { StepValue } from './export/step'

// Path membership is an IFC relationship. Keep only editable recipe parameters
// here. Never let a product property override identity or containment.
const fields = {
  wall: 'justification thickness height endHeightOffset topProfile curveOffset frontSide backSide assembly layerSet untypedBody wallType curtainWall railing supportOffset supportSlabId underpinning faceRegions skirting crown chairRail slots',
  door: 'position rotation side width height doorCategory doorType leafCount openingShape frameThickness frameDepth sidelightLeft sidelightRight transomHeight hingesSide swingDirection swingAngle threshold thresholdHeight casingFaceA casingFaceB casingWidth slots',
  window:
    'position rotation side width height windowType openingShape frameThickness frameDepth rowRatios columnRatios corner sill sillDepth sillThickness sillWidth sillProjection sillExtension casingFaceA casingFaceB casingWidth slots',
}
type Kind = keyof typeof fields
function picked(kind: Kind, values: Record<string, unknown>) {
  return Object.fromEntries(
    fields[kind]
      .split(' ')
      .filter((key) => Object.hasOwn(values, key))
      .map((key) => [key, values[key]]),
  )
}
export function wallProperties(node: AnyNode): Array<[string, StepValue]> {
  if (!(isNativeWall(node) || isNativeWindow(node) || isNativeDoor(node))) return []
  return [['PathConstruction', text(JSON.stringify(picked(node.type, node)))]]
}
export function wallRecipe(kind: Kind, values?: Record<string, unknown>) {
  if (typeof values?.PathConstruction !== 'string') return
  try {
    const source = JSON.parse(values.PathConstruction)
    if (source && typeof source === 'object' && !Array.isArray(source)) return picked(kind, source)
  } catch {
    /* A foreign property is never a source of relationships. */
  }
}
export const connection = { start: 'ATSTART', end: 'ATEND', through: 'ATPATH' } as const
export type PathConnection = [number, string, number, string]
const port = (key: string) =>
  Object.keys(connection).find((p) => connection[p as keyof typeof connection] === key)

/** A Pascal product with no IfcRelConnectsPathElements has two free ends.
 * Foreign products keep the importer's repaired joins when no paths were supplied. */
export function restorePathConnections(
  nodes: Record<string, AnyNode>,
  ids: ReadonlyMap<number, string>,
  authored: Set<string>,
  paths: PathConnection[],
) {
  const explicit = new Map<string, PortLink[]>()
  const add = (key: string, value: PortLink) => {
    const row = explicit.get(key) ?? []
    if (
      !row.some(
        (l) =>
          l.target === value.target && l.port === value.port && l.targetPort === value.targetPort,
      )
    )
      row.push(value)
    explicit.set(key, row)
  }
  for (const [from, a, to, b] of paths) {
    const left = ids.get(from),
      right = ids.get(to),
      p = port(a),
      q = port(b)
    if (!left || !right || !p || !q || !isNativeWall(nodes[left]) || !isNativeWall(nodes[right]))
      continue
    if (!authored.has(left) && !authored.has(right)) continue
    add(left, { port: p, target: right, targetPort: q, mode: 'linked' })
    add(right, { port: q, target: left, targetPort: p, mode: 'linked' })
  }
  for (const level of Object.values(nodes)) {
    if (level.type !== 'level') continue
    const walls: WallNode[] = level.children.map((id) => nodes[id]).filter(isNativeWall)
    if (!walls.some((w) => authored.has(w.id))) continue
    const rows = new Map<string, PortLink[]>()
    for (const wall of walls) {
      const row = authored.has(wall.id) ? [] : wall.links.filter((l) => !authored.has(l.target))
      row.push(...(explicit.get(wall.id) ?? []))
      row.sort((a, b) => {
        for (const key of ['port', 'target', 'targetPort'] as const)
          if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1
        return 0
      })
      rows.set(wall.id, row)
    }
    readWallJoins(walls, rows)
    for (const w of walls) nodes[w.id] = { ...w, links: rows.get(w.id)! }
  }
}
