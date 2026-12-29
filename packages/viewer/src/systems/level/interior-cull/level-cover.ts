import {
  type AnyNode,
  type AnyNodeId,
  containsPoint,
  type LevelNode,
  resolveLinkedLevelPrototype,
} from '@pascal-app/core'
import {
  type CutawayView,
  inverseTransformLinkedLevelPoint,
  isCoveredUnderCut,
  isPointInsideSlabHoleOnly,
} from '../cutaway-cover-cache'
import type { InteriorCullViewerState } from './cull-view'
import { getLevelCullMetadata, type LevelCullMetadata } from './level-metadata'

function isUpperLevelCoveringXZ(
  upper: LevelNode,
  pt: [number, number],
  nodes: Readonly<Record<string, AnyNode>>,
  meta: LevelCullMetadata,
  showCeilingTops: boolean,
): boolean {
  if (showCeilingTops) {
    const upperCeilings = meta.ceilingEnclosures.get(upper.id)
    if (upperCeilings && containsPoint(upperCeilings, pt)) {
      return true
    }
  }
  const cover = meta.upperFloorCoverByLevelId.get(upper.id)
  if (cover && containsPoint(cover, pt) && !isPointInsideSlabHoleOnly(upper.id, pt, meta)) {
    return true
  }
  if (upper.instanceOf) {
    const resolved = resolveLinkedLevelPrototype(nodes, upper)
    if (resolved) {
      const protoPt = inverseTransformLinkedLevelPoint(
        pt[0],
        pt[1],
        resolved.rotationDeg,
        resolved.mirrorAxis,
      )
      if (showCeilingTops) {
        const protoCeilings = meta.ceilingEnclosures.get(resolved.prototype.id)
        if (protoCeilings && containsPoint(protoCeilings, protoPt)) {
          return true
        }
      }
      const protoCover = meta.upperFloorCoverByLevelId.get(resolved.prototype.id)
      if (
        protoCover &&
        containsPoint(protoCover, protoPt) &&
        !isPointInsideSlabHoleOnly(resolved.prototype.id, protoPt, meta)
      ) {
        return true
      }
    }
  }
  return false
}

export function isEntireLevelOpenFromAbove(
  levelId: string,
  nodes: Readonly<Record<string, AnyNode>>,
  viewer: Pick<
    InteriorCullViewerState,
    'hideLevelsAboveSelection' | 'showCeilingTops' | 'selection'
  >,
  meta: LevelCullMetadata,
): boolean {
  const level = nodes[levelId] as LevelNode | undefined
  if (level?.type !== 'level') return true

  if (viewer.hideLevelsAboveSelection && viewer.selection?.levelId) {
    const selected = nodes[viewer.selection.levelId as AnyNodeId]
    if (selected?.type === 'level' && level.level >= selected.level) {
      if (!viewer.showCeilingTops) return true
      const ceilings = meta.ceilingEnclosures.get(levelId)
      if (!ceilings || ceilings.length === 0) return true
    }
  }
  return false
}

/** Returns true when `levelPosXZ` has opaque floor slab, ceiling, or roof coverage under the cut. */
export function isPositionCoveredUnderCut(
  levelId: string,
  levelPosXZ: readonly [number, number],
  nodes: Readonly<Record<string, AnyNode>>,
  viewer: CutawayView,
): boolean {
  const meta = getLevelCullMetadata(nodes)
  return isCoveredUnderCut(levelId, levelPosXZ[0], levelPosXZ[1], nodes, viewer, meta)
}

export function isPositionOpenFromAbove(
  levelId: string,
  levelPosXZ: readonly [number, number],
  nodes: Readonly<Record<string, AnyNode>>,
  viewer: Pick<
    InteriorCullViewerState,
    'hideLevelsAboveSelection' | 'showCeilingTops' | 'selection'
  >,
  meta: LevelCullMetadata = getLevelCullMetadata(nodes),
): boolean {
  const level = nodes[levelId] as LevelNode | undefined
  if (level?.type !== 'level') return true

  const pt: [number, number] = [levelPosXZ[0], levelPosXZ[1]]
  const ceilings = meta.ceilingEnclosures.get(levelId)
  const coveredByCeiling =
    viewer.showCeilingTops &&
    Boolean(ceilings && ceilings.length > 0 && containsPoint(ceilings, pt))

  // Case A: Edit mode (`hideLevelsAboveSelection`) hides levels above the selected floor globally
  // across all buildings; only spots explicitly covered by a visible ceiling cap remain enclosed.
  let maxVisibleLevelNumber = Number.POSITIVE_INFINITY
  if (viewer.hideLevelsAboveSelection && viewer.selection?.levelId) {
    const selected = nodes[viewer.selection.levelId as AnyNodeId]
    if (selected?.type === 'level') {
      if (level.level >= selected.level) {
        if (!viewer.showCeilingTops) return true
        return !coveredByCeiling
      }
      maxVisibleLevelNumber = selected.level
    }
  }

  // Case B: Preview mode (or levels below the Edit-mode cut plane).
  if (coveredByCeiling) return false

  const buildingId = meta.buildingByLevelId.get(levelId) ?? null
  const scopeKey = buildingId ? `b:${buildingId}` : `p:${level.parentId ?? ''}`
  const siblings = meta.siblingsByScope.get(scopeKey) ?? []

  for (let i = 0; i < siblings.length; i++) {
    const upper = siblings[i]!
    if (upper.level <= level.level || upper.level > maxVisibleLevelNumber) continue
    if (isUpperLevelCoveringXZ(upper, pt, nodes, meta, Boolean(viewer.showCeilingTops))) {
      return false
    }
  }

  const roofSources = meta.roofSourcesByScope.get(scopeKey)
  if (roofSources) {
    for (let i = 0; i < roofSources.length; i++) {
      const roof = roofSources[i]!
      if (roof.levelId !== null && roof.levelNumber > maxVisibleLevelNumber) continue
      if (buildingId !== null) {
        if (roof.levelNumber < level.level) continue
      } else {
        const coversStandalone =
          roof.levelId === null || roof.levelId === levelId || roof.levelNumber > level.level
        if (!coversStandalone) continue
      }
      if (roof.unbounded || (roof.polygons.length > 0 && containsPoint(roof.polygons, pt))) {
        return false
      }
    }
  }

  return true
}
