import {
  type AnyNode,
  type AnyNodeId,
  type DoorNode,
  hidesDescendants,
  isNodeKindEnabled,
  isRegistrySelectable,
  type WallNode,
  type WindowNode,
  type ZoneNode,
} from '@pascal-app/core'
import { directOpeningHosts, openingSill } from '@pascal-app/core/building'
import type { Phase } from '../../store/use-editor'
import {
  doorSchedule,
  type OpeningScheduleRow,
  type ScheduleUnit,
  windowSchedule,
} from '../floorplan/schedules'
import { resolveCanvasSelectionNode } from '../selection-routing'
import { liveSessionGroups, type SessionSelectionGroup } from '../session-groups'
import { dataRole, hasHandle, hasSill, isHost, isLevel, isOpening, isSpace } from './roles'

type Nodes = Readonly<Record<string, AnyNode>>
type RowNode = WindowNode | DoorNode | WallNode | ZoneNode

export type LevelRow = {
  id: AnyNodeId
  node: RowNode
  mark: string
  host: WallNode | null
  schedule: OpeningScheduleRow | null
  sill?: number
  head?: number
}

function visibleLevel(nodes: Nodes, levelId: string | null) {
  const level = levelId ? nodes[levelId] : undefined
  if (!isLevel(level)) return null
  let current: AnyNode | undefined = level
  const seen = new Set<string>()
  while (current) {
    if (seen.has(current.id) || (current.visible === false && hidesDescendants(current)))
      return null
    seen.add(current.id)
    if (!current.parentId) break
    const parent: AnyNode | undefined = nodes[current.parentId]
    if (
      !parent ||
      !('children' in parent) ||
      !Array.isArray(parent.children) ||
      !parent.children.some((id) => id === current?.id)
    )
      return null
    current = parent
  }
  return level
}

// A schedule action names exact objects. Never expand one member to an unrelated
// group or substitute a different object through a selection proxy.
export function levelEligibleIds(
  nodes: Nodes,
  levelId: string | null,
  phase: Phase,
  groups: readonly SessionSelectionGroup[],
  installedPlugins?: readonly string[],
): Set<string> {
  const ids = new Set<string>()
  const level = visibleLevel(nodes, levelId)
  if (!level || phase !== 'building') return ids
  const grouped = new Set(
    groups.length
      ? liveSessionGroups(groups, new Set(Object.keys(nodes))).flatMap((group) => group.memberIds)
      : [],
  )
  const seen = new Set<string>()
  function visit(id: string, parentId: string) {
    const node = nodes[id]
    if (
      !node ||
      node.parentId !== parentId ||
      node.visible === false ||
      node.metadata?.isTransient ||
      seen.has(id)
    )
      return
    seen.add(id)
    if (
      dataRole(node) &&
      isRegistrySelectable(node.type) &&
      isNodeKindEnabled(node.type, installedPlugins) &&
      !grouped.has(id) &&
      resolveCanvasSelectionNode({ node, nodes, selectedIds: [] }).id === id
    ) {
      ids.add(id)
    }
    if ('children' in node && Array.isArray(node.children)) {
      for (const child of node.children) visit(child, node.id)
    }
  }
  for (const child of level.children) visit(child, level.id)
  return ids
}

export function buildLevelRows(
  nodes: Nodes,
  levelId: string | null,
  eligibleIds: ReadonlySet<string>,
  unit: ScheduleUnit,
): LevelRow[] {
  const level = visibleLevel(nodes, levelId)
  if (!level || !eligibleIds.size) return []
  const owners = directOpeningHosts(nodes)
  const rows = new Map<string, LevelRow>()
  const options = { unit, group: false }
  // Resolve marks against the whole level first. Filtering out an ineligible
  // window before numbering would make every later tag disagree with the plan.
  for (const schedule of [
    ...doorSchedule(nodes, level.id, options).rows,
    ...windowSchedule(nodes, level.id, options).rows,
  ]) {
    const node = nodes[schedule.id]
    if (!eligibleIds.has(schedule.id) || !isOpening(node)) continue
    const host = owners.get(node.id) ?? null
    const sill = hasSill(node) && host ? openingSill(node, nodes) : undefined
    const head = sill === undefined ? undefined : sill + schedule.height
    rows.set(node.id, { id: node.id, node, mark: schedule.mark, host, schedule, sill, head })
  }
  for (const id of level.children) {
    const node = nodes[id]
    if (
      !eligibleIds.has(id) ||
      !node ||
      node.visible === false ||
      node.parentId !== level.id ||
      (!isHost(node) && !isSpace(node))
    )
      continue
    const mark = isSpace(node) ? node.roomNumber : ''
    rows.set(id, { id, node, mark, host: null, schedule: null })
  }
  return [...rows.values()]
}

// The action pill only needs identities. Avoid generating marks, sizes and materials on each edit.
export function wallWindowIds(nodes: Nodes, eligible: ReadonlySet<string>, sourceId: string) {
  const source = nodes[sourceId]
  if (!eligible.has(sourceId) || (!isHost(source) && !hasSill(source))) return null
  const hosts = directOpeningHosts(nodes)
  const wall = isHost(source) ? source : hosts.get(source.id)
  if (!wall || !eligible.has(wall.id)) return null
  // Validate ownership before visibility filtering. A hidden or grouped half of a corner
  // must not turn an ambiguous assembly into a single-wall selection.
  const ids = new Set<AnyNodeId>()
  for (const id of wall.children) {
    const window = nodes[id]
    if (!hasSill(window)) continue
    if (window.corner || hosts.get(id)?.id !== wall.id) return null
    if (eligible.has(id)) ids.add(window.id)
  }
  return [...ids]
}

export function similarIds(rows: readonly LevelRow[], sourceId: string): AnyNodeId[] {
  const source = rows.find((row) => row.id === sourceId)?.node
  if (!source || isSpace(source)) return []
  return rows
    .filter(({ node }) => {
      if (isHost(source)) {
        return (
          isHost(node) &&
          source.thickness !== undefined &&
          node.thickness === source.thickness &&
          (node.wallType ?? 'standard') === (source.wallType ?? 'standard')
        )
      }
      if (!isOpening(node)) return false
      if (
        node.width !== source.width ||
        node.height !== source.height ||
        node.openingKind !== source.openingKind
      )
        return false
      return (
        (hasSill(node) && hasSill(source) && node.windowType === source.windowType) ||
        (hasHandle(node) && hasHandle(source) && node.doorType === source.doorType)
      )
    })
    .map((row) => row.id)
}

function matches(row: LevelRow, term: string): boolean {
  const { node, host, mark, schedule } = row
  if (/^[wd]-?\d+$/.test(term)) {
    return mark.toLowerCase().replace('-', '') === term.replace('-', '')
  }
  if (/^(?:door|wall|window|room|zone)s?$/.test(term)) {
    const kind = term.replace(/s$/, '')
    return kind === node.type || (kind === 'room' && isSpace(node) && node.spaceRole === 'room')
  }
  if (term === 'exterior') {
    const wall = isHost(node) ? node : host
    return wall?.frontSide === 'exterior' || wall?.backSide === 'exterior'
  }
  const dimension = /^([+-]?\d+(?:\.\d+)?)(mm|cm|m|in|")$/.exec(term)
  if (dimension) {
    const unit = dimension[2]
    const metres =
      Number(dimension[1]) *
      (unit === 'mm' ? 0.001 : unit === 'cm' ? 0.01 : unit === 'm' ? 1 : 0.0254)
    const values = isHost(node)
      ? [node.thickness]
      : [schedule?.width, schedule?.height, row.sill, row.head]
    return values.some((value) => value !== undefined && Math.abs(value - metres) < 1e-8)
  }
  return [mark, node.name, node.id, host?.name, schedule?.type].some((field) =>
    field?.toLowerCase().includes(term),
  )
}

export function filterLevelRows(rows: readonly LevelRow[], text: string): LevelRow[] {
  const terms = text
    .trim()
    .toLowerCase()
    .replaceAll('−', '-')
    .replace(/(\d)\s+(mm|cm|m|in)\b/g, '$1$2')
    .split(/\s+/)
  return rows.filter((row) => terms.every((term) => matches(row, term)))
}
