import { GROUND_SUPPORT_ID } from '../hooks/spatial-grid/support-host-id'
import { hidesDescendants } from '../lib/node-visibility'
import { getOpeningFloorDatum, wallSupportForNodes } from '../lib/opening-floor-datum'
import { resolveSelectionProxyId } from '../lib/selection-proxy'
import { queryNodes } from '../runtime/node-queries'
import {
  type AnyNode,
  type AnyNodeId,
  DoorNode,
  LevelNode,
  SlabNode,
  WallNode,
  WindowNode,
} from '../schema'
import { isMoveLocked } from '../services/movement'
import { getWallCurveLength, isCurvedWall } from '../systems/wall/wall-curve'
import { clampWindowToWall, findWallChildOverlap, wallOpeningCeilingOver } from './wall-openings'

/**
 * Keep the door handle at the same relative height when the door is resized:
 * scale it by the height ratio, then clamp to the panel's slider bounds
 * [0.5, height - 0.1] so it never lands outside the (possibly shrunk) door.
 * Used by both the height-resize arrow and the panel's Height slider so the
 * handle tracks the door whichever way it's resized.
 */
export function scaleHandleHeight(
  handleHeight: number,
  oldHeight: number,
  newHeight: number,
): number {
  const ratio = oldHeight > 0 ? newHeight / oldHeight : 1
  return Math.min(Math.max(handleHeight * ratio, 0.5), Math.max(0.5, newHeight - 0.1))
}

// The same profiles back the built-in floorplan contributions and headless review.
export const openingRules = {
  window: { role: 'opening', sill: true, minWidth: 0.3, minHeight: 0.3 },
  door: { role: 'opening', sill: false, minWidth: 0.5, minHeight: 1, scaleHandleHeight },
} as const

type Nodes = Readonly<Record<string, AnyNode>>
type Opening = DoorNode | WindowNode

/** Explicit nominal targets in metres. Relative input is resolved once, before review. */
export type OpeningEdit = { id: string; width?: number; height?: number; sill?: number }
export type OpeningIssue =
  | 'unsupported'
  | 'locked'
  | 'invalid'
  | 'bounds'
  | 'overlap'
  | 'stale'
  | 'readOnly'
  | 'unchanged'

type OpeningRow = {
  id: string
  before: Opening | null
  after: Opening | null
  issue: OpeningIssue | null
}

export type OpeningReview = {
  nodes: Nodes
  edits: readonly Readonly<OpeningEdit>[]
  rows: (OpeningRow & { wallId: WallNode['id'] | null })[]
  updates: {
    id: AnyNodeId
    data: Pick<Opening, 'width' | 'height' | 'position'> & { handleHeight?: number }
  }[]
  canApply: boolean
}

const EPSILON = 1e-9

// The agent runtime can load schema-only scenes without registering editor components.
// Narrow already parsed nodes by the canonical schema, without reparsing or applying defaults.
function matches<K extends AnyNode['type']>(
  node: AnyNode | undefined,
  schema: { shape: { type: { unwrap(): { value: K } } } },
): node is Extract<AnyNode, { type: K }> {
  return node?.type === schema.shape.type.unwrap().value
}

export function isOpening(node: AnyNode | undefined): node is Opening {
  return matches(node, WindowNode) || matches(node, DoorNode)
}

function wallHost(node: Opening, nodes: Nodes) {
  const wall = nodes[node.parentId ?? '']
  if (
    !matches(wall, WallNode) ||
    (node.wallId !== undefined && node.wallId !== wall.id) ||
    node.roofSegmentId ||
    (matches(node, WindowNode) && node.dormerId)
  )
    return null
  return wall
}

/** An inconsistent parent or two different walls claiming one child has no direct host. */
export function directOpeningHosts(nodes: Nodes) {
  const owners = new Map<string, WallNode | null>()
  for (const wall of queryNodes<WallNode>(nodes, { type: 'wall' })) {
    if (!Array.isArray(wall.children)) continue
    for (const id of wall.children) {
      const opening = nodes[id]
      if (!isOpening(opening)) continue
      const unique =
        (!owners.has(id) || owners.get(id) === wall) && wallHost(opening, nodes) === wall
      owners.set(id, unique ? wall : null)
    }
  }
  return owners
}

/** The schedule measures from the wall's elected support, including any floor lift. */
export function openingSill(node: Opening, nodes: Nodes): number {
  const wall = wallHost(node, nodes)
  if (!wall || !node.position || !wall.start || !wall.end) return Number.NaN
  const support = wallSupportForNodes(wall, nodes)
  const lift = getOpeningFloorDatum(wall, node, nodes, support) - support.elevation
  return node.position[1] - node.height / 2 + lift
}

function ancestryIssue(node: AnyNode, nodes: Nodes): OpeningIssue | null {
  const seen = new Set<string>()
  let current = node
  while (true) {
    if (seen.has(current.id)) return 'unsupported'
    seen.add(current.id)
    if (
      (current.visible === false && hidesDescendants(current)) ||
      current.metadata?.isTransient ||
      current.metadata?.locked === true ||
      isMoveLocked(current)
    )
      return 'locked'
    if (current.parentId == null) return null
    const parent = nodes[current.parentId]
    if (
      !parent ||
      !('children' in parent) ||
      !Array.isArray(parent.children) ||
      !(parent.children as string[]).includes(current.id)
    )
      return 'unsupported'
    current = parent
  }
}

function propose(nodes: Nodes, edit: OpeningEdit, wall: WallNode | null | undefined): OpeningRow {
  const { id } = edit
  const before = nodes[id]
  if (!before || before.id !== id || !isOpening(before)) {
    return { id, before: null, after: null, issue: 'stale' }
  }
  const blocked = (issue: OpeningIssue): OpeningRow => ({ id, before, after: null, issue })
  const level = nodes[wall?.parentId ?? '']
  if (
    !wall ||
    resolveSelectionProxyId(before, nodes) !== id ||
    !matches(level, LevelNode) ||
    !wall.start ||
    !wall.end ||
    isCurvedWall(wall) ||
    (wall.wallType && wall.wallType !== 'standard') ||
    (wall.top && (wall.top.value === undefined || !nodes[wall.top.target])) ||
    (wall.supportSlabId &&
      wall.supportSlabId !== GROUND_SUPPORT_ID &&
      !matches(nodes[wall.supportSlabId], SlabNode)) ||
    before.source ||
    (before.openingShape && before.openingShape !== 'rectangle') ||
    before.metadata?.curvedWindowMaster ||
    (matches(before, WindowNode) && before.corner) ||
    (matches(before, DoorNode) &&
      (edit.sill !== undefined ||
        before.sidelightLeft ||
        before.sidelightRight ||
        before.transomHeight))
  )
    return blocked('unsupported')
  const issue = ancestryIssue(before, nodes)
  if (issue) return blocked(issue)
  const length = getWallCurveLength(wall)
  if (!Number.isFinite(length) || length <= 0) return blocked('invalid')

  const limits = openingRules[before.type]
  const width = edit.width ?? before.width
  const height = edit.height ?? before.height
  const sill = openingSill(before, nodes)
  const targetSill = edit.sill ?? sill
  if (
    ![width, height, sill, targetSill].every(Number.isFinite) ||
    !before.position?.every(Number.isFinite) ||
    width <= 0 ||
    height <= 0 ||
    (edit.width !== undefined && width < limits.minWidth) ||
    (edit.height !== undefined && height < limits.minHeight)
  )
    return blocked('invalid')
  const [x, y, z] = before.position
  const center = y + (height - before.height) / 2 + (targetSill - sill)
  const after: Opening = { ...before, width, height, position: [x, center, z] }
  if (
    !limits.sill &&
    matches(before, DoorNode) &&
    matches(after, DoorNode) &&
    height !== before.height
  ) {
    after.handleHeight = limits.scaleHandleHeight(before.handleHeight, before.height, height)
    if (!Number.isFinite(after.handleHeight)) return blocked('invalid')
  }
  const left = x - width / 2
  const right = x + width / 2
  const ceiling = wallOpeningCeilingOver(wall, nodes, left, right)
  // Raising an implicitly floor-seated window can switch it to the wall datum.
  // Rebase an explicit sill request once and verify the resolved result below.
  let actualSill = openingSill(after, nodes)
  if (edit.sill !== undefined && Math.abs(actualSill - targetSill) > EPSILON) {
    after.position[1] += targetSill - actualSill
    actualSill = openingSill(after, nodes)
  }
  // If the proposed size loses floor support, its fallback elevation is not the
  // requested geometry. Do not display that fallback as a valid after value.
  if (!Number.isFinite(actualSill) || Math.abs(targetSill - actualSill) > EPSILON)
    return blocked('bounds')
  // Both the stored placement and the resolved elevation must fit. A floor
  // lift can otherwise conceal an invalid placement that jumps on the next drag.
  // Placement already accounts for walls extending down by a sunken slab.
  const lowerSill = Math.min(actualSill, after.position[1] - height / 2)
  const belowWall =
    lowerSill < -EPSILON &&
    clampWindowToWall(wall, x, lowerSill, width, 0, nodes).clampedY > lowerSill + EPSILON
  if (
    !Number.isFinite(ceiling) ||
    left < -EPSILON ||
    right > length + EPSILON ||
    belowWall ||
    targetSill + height > ceiling + EPSILON
  )
    return { id, before, after, issue: 'bounds' }
  const unchanged =
    before.width === width && before.height === height && Math.abs(y - after.position[1]) < EPSILON
  return { id, before, after, issue: unchanged ? 'unchanged' : null }
}

/** Project just the children of edited walls into the same vertical reference. */
function wallChildren(
  wall: WallNode,
  nodes: Nodes,
  proposals: Map<string, Opening>,
  projected: Record<string, AnyNode>,
) {
  for (const id of wall.children) {
    const child = proposals.get(id) ?? nodes[id]
    if (!child || child.parentId !== wall.id) return false
    if (isOpening(child)) {
      const sill = openingSill(child, nodes)
      if (!Number.isFinite(sill) || !Number.isFinite(child.width)) return false
      const [x, , z] = child.position
      projected[id] = { ...child, position: [x, sill + child.height / 2, z] }
    } else projected[id] = child
  }
  projected[wall.id] = wall
  return true
}

export function prepareOpeningEdits(nodes: Nodes, edits: readonly OpeningEdit[]): OpeningReview {
  const hosts = directOpeningHosts(nodes)
  const targets = Object.freeze(edits.map((edit) => Object.freeze({ ...edit })))
  const seen = new Set<string>()
  const rows = targets.map((edit) => {
    const row = propose(nodes, edit, hosts.get(edit.id))
    if (seen.has(edit.id)) row.issue = 'invalid'
    seen.add(edit.id)
    return { ...row, wallId: hosts.get(edit.id)?.id ?? null }
  })
  const proposals = new Map<string, Opening>()
  for (const { id, issue, after } of rows) {
    if (!issue && after) proposals.set(id, after)
  }
  const projected: Record<string, AnyNode> = {}
  const updates: OpeningReview['updates'] = []
  for (const row of rows) {
    const { after } = row
    if (!after || row.issue) continue
    const wall = hosts.get(after.id)!
    if (!projected[wall.id] && !wallChildren(wall, nodes, proposals, projected)) {
      row.issue = 'unsupported'
      continue
    }
    const { width, height, position } = after
    const [x, y] = (projected[after.id] as Opening).position
    if (findWallChildOverlap(wall.id, projected, x, y, width, height, after.id)) {
      row.issue = 'overlap'
    } else {
      updates.push({
        id: after.id,
        data: {
          width,
          height,
          position,
          ...(matches(after, DoorNode) && row.before?.height !== height
            ? { handleHeight: after.handleHeight }
            : {}),
        },
      })
    }
  }
  const canApply = updates.length > 0 && rows.every(({ issue }) => !issue || issue === 'unchanged')
  return { nodes, edits: targets, rows, updates, canApply }
}
