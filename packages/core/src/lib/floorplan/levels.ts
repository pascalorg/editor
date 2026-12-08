import { verticalLevelIndexes } from '../../intent/graph'
import type { GeometryContext } from '../../registry/types'
import { nodeRecordVersion } from '../../runtime/record-edits'
import type { AnyNode, WallNode } from '../../schema'
import { isElementNode } from '../../schema/element-classes'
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
  if (opening.type !== 'door' && opening.type !== 'window') return true
  const elevations = getLevelElevations(nodes)
  const floor = elevations.get(levelId)?.baseY ?? 0
  const bottom =
    (elevations.get(wall.parentId ?? '')?.baseY ?? 0) +
    getOpeningFloorDatum(wall, opening, nodes) +
    opening.position[1] -
    opening.height / 2
  return bottom < floor + FLOORPLAN_CUT_HEIGHT && bottom + opening.height > floor
}

const cache = new WeakMap<object, { version: number | undefined; levels: Map<string, AnyNode[]> }>()
/** Plan membership only: ownership, rooms, export and compiled storeys retain physical membership. */
export function floorplanLevelNodes(nodes: Record<string, AnyNode>, levelId: string): AnyNode[] {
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
      host?.type === 'wall' &&
      (indexes.members.get(host.id)?.crossed.length || host.showOnLevels) &&
      !openingIntersectsPlan(node, host, levelId, nodes)
    )
      return
    result.push(node)
    if ('children' in node) for (const child of node.children ?? []) visit(child)
  }
  visit(levelId)
  for (const id of indexes.crossedLevels.get(levelId) ?? []) visit(id)
  for (const id of indexes.shownLevels.get(levelId) ?? []) visit(id)
  cached.levels.set(levelId, result)
  return result
}

/** Supplies the active plan without replacing an opening's actual host. */
export function floorplanLevelContext(
  ctx: GeometryContext,
  node: AnyNode,
  nodes: Record<string, AnyNode>,
  levelId: string,
): GeometryContext {
  const entries = floorplanLevelNodes(nodes, levelId)
  const indexes = verticalLevelIndexes(nodes)
  const filterChildren =
    node.type === 'wall' && (indexes.members.get(node.id)?.crossed.length || node.showOnLevels)
  return {
    ...ctx,
    children: filterChildren
      ? ctx.children.filter((child) => openingIntersectsPlan(child, node, levelId, nodes))
      : ctx.children,
    siblings:
      node.type === 'wall' || isElementNode(node)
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
    if (current.type === 'wall' || isElementNode(current)) {
      if (current.showOnLevels) return current.showOnLevels
      const member = verticalLevelIndexes(nodes).members.get(current.id)
      if (member) return [member.baseLevel, ...member.crossed]
    }
    current = current.parentId ? nodes[current.parentId] : undefined
  }
  return []
}
