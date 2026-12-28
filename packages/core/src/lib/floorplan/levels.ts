import { verticalLevelIndexes } from '../../intent/graph'
import { spatialOwner } from '../../registry/element-host'
import type { GeometryContext } from '../../registry/types'
import { nodeRecordVersion } from '../../runtime/record-edits'
import type { AnyNode, WallNode } from '../../schema'
import { isNativeDoor, isNativeWall, isNativeWindow } from '../../schema/element-base-kinds'
import { isElementNode } from '../../schema/element-classes'
import { sceneRoles } from '../../schema/types'
import { getLevelElevations } from '../../services/storey'
import { getOpeningFloorDatum } from '../opening-floor-datum'
import { createFloorplanContextExtensions, readFloorplanContext } from './context'

/** The plan projects the band from its floor up to the conventional 1.2 m cut. */
export const FLOORPLAN_CUT_HEIGHT = 1.2

export function openingIntersectsPlan(
  opening: AnyNode,
  wall: WallNode,
  levelId: string,
  nodes: Record<string, AnyNode>,
): boolean {
  if (!isNativeDoor(opening) && !isNativeWindow(opening)) return true
  const elevations = getLevelElevations(nodes)
  const floor = elevations.get(levelId)?.baseY ?? 0
  const bottom =
    (elevations.get(wall.parentId ?? '')?.baseY ?? 0) +
    getOpeningFloorDatum(wall, opening, nodes) +
    opening.position[1] -
    opening.height / 2
  return bottom < floor + FLOORPLAN_CUT_HEIGHT && bottom + opening.height > floor
}

type LevelProjection = { entries: AnyNode[]; indexes: ReturnType<typeof verticalLevelIndexes> }
const cache = new WeakMap<
  object,
  { version: number | undefined; levels: Map<string, LevelProjection> }
>()
/** Plan membership only: ownership, rooms, export and compiled storeys retain physical membership. */
export function floorplanLevelNodes(nodes: Record<string, AnyNode>, levelId: string): AnyNode[] {
  return projectLevel(nodes, levelId).entries
}

function projectLevel(nodes: Record<string, AnyNode>, levelId: string): LevelProjection {
  const version = nodeRecordVersion(nodes)
  let cached = cache.get(nodes)
  if (!cached || version === undefined || cached.version !== version) {
    cached = { version, levels: new Map() }
    cache.set(nodes, cached)
  }
  const found = cached.levels.get(levelId)
  if (found) return found
  const indexes = verticalLevelIndexes(nodes)
  const result: AnyNode[] = [],
    seen = new Set<string>()
  const visit = (id: string) => {
    if (seen.has(id)) return
    seen.add(id)
    const node = nodes[id]
    if (
      !node ||
      ('showOnLevels' in node &&
        node.showOnLevels &&
        !node.showOnLevels.includes(levelId as `level_${string}`))
    )
      return
    const host = node.parentId ? nodes[node.parentId] : undefined
    if (
      isNativeWall(host) &&
      (indexes.members.get(host.id)?.crossed.length || host.showOnLevels) &&
      !openingIntersectsPlan(node, host, levelId, nodes)
    )
      return
    result.push(node)
    if ('children' in node) for (const child of node.children ?? []) visit(child)
  }
  visit(levelId)
  // Unbound legacy walls have physical envelopes, but only an explicit display list
  // projects them onto another plan until the wall renderer switches to bands.
  for (const id of indexes.crossedLevels.get(levelId) ?? []) {
    const node = nodes[id]
    // What the building owns is no part of a storey: each plan draws it from the building.
    if (node && spatialOwner(nodes[node.parentId ?? ''], 'building')) continue
    if (node && 'top' in node && node.top) visit(id)
  }
  for (const id of indexes.shownLevels.get(levelId) ?? []) visit(id)
  const projection = { entries: result, indexes }
  cached.levels.set(levelId, projection)
  return projection
}

/** Supplies the active plan without replacing an opening's actual host. */
export function floorplanLevelContext(
  ctx: GeometryContext,
  node: AnyNode,
  nodes: Record<string, AnyNode>,
  levelId: string,
): GeometryContext {
  return planContext(
    ctx,
    node,
    nodes,
    levelId,
    sceneRoles.wall.node(node) || isElementNode(node) ? projectLevel(nodes, levelId) : undefined,
  )
}

/** Reuse membership only within one synchronous render. Detached records can change between renders. */
export function prepareFloorplanLevel(nodes: Record<string, AnyNode>, levelId: string) {
  const projection = projectLevel(nodes, levelId)
  const byType = new Map<string, AnyNode[]>()
  for (const entry of projection.entries) {
    if (!sceneRoles.wall.node(entry) && !isElementNode(entry)) continue
    const group = byType.get(entry.type)
    if (group) group.push(entry)
    else byType.set(entry.type, [entry])
  }
  return {
    entries: projection.entries,
    context: (ctx: GeometryContext, node: AnyNode) =>
      planContext(ctx, node, nodes, levelId, projection, byType.get(node.type) ?? []),
  }
}

function planContext(
  ctx: GeometryContext,
  node: AnyNode,
  nodes: Record<string, AnyNode>,
  levelId: string,
  projection: LevelProjection | undefined,
  entries = projection?.entries ?? [],
): GeometryContext {
  const filterChildren =
    isNativeWall(node) &&
    (projection?.indexes.members.get(node.id)?.crossed.length || node.showOnLevels)
  return {
    ...ctx,
    children: filterChildren
      ? ctx.children.filter((child) => openingIntersectsPlan(child, node, levelId, nodes))
      : ctx.children,
    siblings:
      isNativeWall(node) || isElementNode(node)
        ? entries.filter((other) => other.type === node.type && other.id !== node.id)
        : ctx.siblings,
    extensions: {
      ...ctx.extensions,
      ...createFloorplanContextExtensions({ ...readFloorplanContext(ctx), levelId }),
    },
  }
}

export function wallBelowPlanCut(wall: WallNode, ctx: GeometryContext): boolean {
  const levelId = readFloorplanContext(ctx).levelId
  const nodes = ctx.sceneNodes
  if (!levelId || !nodes || levelId === wall.parentId) return false
  const elevations = getLevelElevations(nodes)
  const top =
    (elevations.get(wall.parentId ?? '')?.baseY ?? 0) +
    (wall.top?.value ?? wall.height ?? 0) +
    Math.max(0, wall.endHeightOffset ?? 0)
  return top < (elevations.get(levelId)?.baseY ?? 0) + FLOORPLAN_CUT_HEIGHT
}

/** Display membership inherited by hosted children, independent of physical ownership. */
export function floorplanNodeLevelIds(
  node: AnyNode,
  nodes: Record<string, AnyNode>,
): readonly string[] {
  const seen = new Set<string>()
  let current: AnyNode | undefined = node
  while (current && !seen.has(current.id)) {
    seen.add(current.id)
    if (current.type === 'level') return [current.id]
    if (isNativeWall(current) || isElementNode(current)) {
      if (current.showOnLevels) return current.showOnLevels
      const member = verticalLevelIndexes(nodes).members.get(current.id)
      if (current.top && member) return [member.baseLevel, ...member.crossed]
    }
    current = current.parentId ? nodes[current.parentId] : undefined
  }
  return []
}
