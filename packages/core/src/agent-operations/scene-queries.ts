import { roomBoundaryMode } from '../registry/room-boundaries'
import { queryNodes } from '../runtime/node-queries'
import type { AnyNode } from '../schema'
import { isCeilingGeometry, isRoofGeometry, servesAsRoofLevel } from '../services/roof-level'
import type { SceneNodes } from './types'

export { orderedChildIds, queryBoundaries, queryNodes, queryWalls } from '../runtime/node-queries'

export type LevelRole = 'occupied' | 'roof' | 'support'
export type ContentCounts = {
  walls: number
  zones: number
  doors: number
  windows: number
  items: number
  slabs: number
  ceilings: number
  roofs: number
  stairs: number
}

const metadataString = (node: AnyNode, key: string) => {
  const value = (node.metadata as Record<string, unknown> | undefined)?.[key]
  return typeof value === 'string' ? value : undefined
}

/** Every level, in floor order (ties by id). */
export function levelsOf(nodes: SceneNodes): (AnyNode & { type: 'level' })[] {
  return queryNodes<AnyNode & { type: 'level' }>(nodes, { type: 'level' }).sort(
    (a, b) => a.level - b.level || a.id.localeCompare(b.id),
  )
}

/** The level a node sits on, walking up its parents (a level resolves to itself). */
export function levelIdOf(nodes: SceneNodes, id: string): string | null {
  const seen = new Set<string>()
  let current: AnyNode | undefined = nodes[id]
  while (current && !seen.has(current.id)) {
    if (current.type === 'level') return current.id
    seen.add(current.id)
    current = current.parentId ? nodes[current.parentId] : undefined
  }
  return null
}

/** Everything under a node, at any depth, in the order the editor lists it; the node excluded. */
export function descendantsOf(nodes: SceneNodes, id: string): AnyNode[] {
  const found: AnyNode[] = []
  const seen = new Set<string>([id])
  const walk = (parentId: string) => {
    const node = nodes[parentId]
    if (!node || !('children' in node) || !Array.isArray(node.children)) return
    for (const child of node.children as string[]) {
      if (seen.has(child) || !nodes[child]) continue
      seen.add(child)
      found.push(nodes[child])
      walk(child)
    }
  }
  walk(id)
  return found
}

/** Everything on a level, at any depth, in the order the editor lists it. */
export const nodesOnLevel = (nodes: SceneNodes, levelId: string) => descendantsOf(nodes, levelId)

export function contentCounts(content: readonly AnyNode[]): ContentCounts {
  const count = (type: AnyNode['type']) => content.filter((node) => node.type === type).length
  return {
    walls: content.filter((node) => roomBoundaryMode(node) === 'body').length,
    zones: count('zone'),
    doors: count('door'),
    windows: count('window'),
    items: content.filter(
      (node) => node.type === 'item' && !isRoofGeometry(node) && !isCeilingGeometry(node),
    ).length,
    slabs: count('slab'),
    ceilings: content.filter(isCeilingGeometry).length,
    roofs: content.filter(isRoofGeometry).length,
    stairs: count('stair'),
  }
}

/**
 * A level is a storey unless it serves as its building's roof level (`servesAsRoofLevel`, the one
 * rule) or is declared a support.
 */
export function levelRole(nodes: SceneNodes, level: AnyNode) {
  const role: LevelRole =
    level.type === 'level' && servesAsRoofLevel(nodes, level)
      ? 'roof'
      : metadataString(level, 'role') === 'support'
        ? 'support'
        : 'occupied'
  return {
    role,
    metadataRole: metadataString(level, 'role') ?? null,
    referenceLevelId: metadataString(level, 'referenceLevelId') ?? null,
  }
}
