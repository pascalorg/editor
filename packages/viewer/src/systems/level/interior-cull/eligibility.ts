import {
  type AnyNode,
  type AnyNodeId,
  containsPoint,
  findLevelAncestorId,
  type LevelNode,
  type MultiPolygon,
} from '@pascal-app/core'
import useViewer from '../../../store/use-viewer'
import type { InteriorCullViewerState } from './cull-view'
import {
  declaredMaxExtent,
  INTERIOR_CULL_NODE_TYPES,
  PROTECTED_EXTERIOR_ROLES,
} from './furnishings'
import { isLevelGlazingProtected } from './glazing'
import { isPositionOpenFromAbove } from './level-cover'
import { getLevelCullMetadata } from './level-metadata'
import { resolveNodeLevelXZ } from './level-position'
import { INTERIOR_CULL_MAX_EXTENT_M } from './thresholds'

export type InteriorCullEligibilityOptions = {
  maxExtentM?: number
  measuredMaxExtent?: number
  resolvedLevelPosition?: readonly [number, number]
  viewer?: Pick<
    InteriorCullViewerState,
    'hideLevelsAboveSelection' | 'showCeilingTops' | 'selection'
  >
}

function isIndoorAtLevelXZ(
  levelPosXZ: readonly [number, number],
  enclosures: MultiPolygon | undefined,
  openZones: MultiPolygon | undefined,
): boolean {
  // Fail-closed: bare roof-decks or levels without indoor enclosures must never cull exterior props.
  if (!enclosures || enclosures.length === 0) return false
  const pt: [number, number] = [levelPosXZ[0], levelPosXZ[1]]
  if (openZones && openZones.length > 0 && containsPoint(openZones, pt)) return false
  return containsPoint(enclosures, pt)
}

export function isEligibleInteriorCullNodeInternal(
  node: AnyNode | undefined,
  nodes: Readonly<Record<string, AnyNode>>,
  options: InteriorCullEligibilityOptions,
  precheckedLevelProtected?: { levelId: string; allowPrototype: boolean },
): boolean {
  if (!node || !INTERIOR_CULL_NODE_TYPES.has(node.type)) return false
  if ((node as { transversal?: unknown }).transversal) return false

  const role = (node.metadata as { role?: unknown } | undefined)?.role
  if (typeof role === 'string' && PROTECTED_EXTERIOR_ROLES.has(role)) return false

  const levelId =
    precheckedLevelProtected?.levelId ??
    findLevelAncestorId(node.id as AnyNodeId, nodes as Record<AnyNodeId, AnyNode>)
  if (!levelId) return false

  const levelNode = nodes[levelId as AnyNodeId] as LevelNode | undefined
  if (levelNode?.type !== 'level' || levelNode.instanceOf) return false

  const meta = getLevelCullMetadata(nodes)
  if (!precheckedLevelProtected?.allowPrototype && meta.linkedPrototypeLevelIds.has(levelId))
    return false

  const viewer = options.viewer ?? useViewer.getState()
  if (!precheckedLevelProtected && isLevelGlazingProtected(levelId, meta)) {
    return false
  }

  const maxExtentM = options.maxExtentM ?? INTERIOR_CULL_MAX_EXTENT_M
  if (declaredMaxExtent(node) > maxExtentM) return false
  if (options.measuredMaxExtent !== undefined && options.measuredMaxExtent > maxExtentM) {
    return false
  }

  const levelPosXZ = resolveNodeLevelXZ(node, levelId, nodes, options.resolvedLevelPosition)
  if (!levelPosXZ) return false

  const [x, z] = levelPosXZ
  const cut = viewer.hideLevelsAboveSelection ? (viewer.selection?.levelId ?? null) : null
  const tops = !!viewer.showCeilingTops
  const old = meta.indoor.get(node)
  if (
    old &&
    old.levelId === levelId &&
    old.x === x &&
    old.z === z &&
    old.cut === cut &&
    old.tops === tops
  )
    return old.result
  const result =
    isIndoorAtLevelXZ(levelPosXZ, meta.enclosures.get(levelId), meta.openZones.get(levelId)) &&
    !isPositionOpenFromAbove(levelId, levelPosXZ, nodes, viewer, meta)
  meta.indoor.set(node, { levelId, x, z, cut, tops, result })
  return result
}

/**
 * Pure semantic check for whether a node is an interior prop eligible for distant culling.
 * Protects transversal assemblies, site/building-direct items, linked levels & their prototypes,
 * open/roofless levels, open/outdoor zones, levels with open doors or unsealed glazing,
 * architectural metadata roles, open-air outdoor / bare-level items, and oversized (> 8 m) pieces.
 */
export function isEligibleInteriorCullNode(
  node: AnyNode | undefined,
  nodes: Readonly<Record<string, AnyNode>>,
  options: InteriorCullEligibilityOptions = {},
): boolean {
  return isEligibleInteriorCullNodeInternal(node, nodes, options)
}
