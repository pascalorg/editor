import type { AnyNode, LevelNode } from '@pascal-app/core'
import { type Box3, type Matrix4, Vector3 } from 'three'
import { hasFloorCut, type InteriorCullViewerState } from './interior-cull/cull-view'
import { isPositionCoveredUnderCut } from './interior-cull/level-cover'

/** Conservative cutaway culling distances (m) for covered interior clusters below the active cut. */
export const CUTAWAY_LINKED_CULL_ENTER_M = 72
export const CUTAWAY_LINKED_CULL_EXIT_M = 62

export type CutawayCullPolicy = {
  mode: 'full' | 'cutaway-below' | 'none'
  selectedLevelNumber: number | null
  selectedBuildingId: string | null
}

const _clusterCenter = new Vector3()

/**
 * Resolves whether linked interior culling may run on the current frame:
 * - `'full'`: no cutaway filter active; existing full-building policy applies.
 * - `'cutaway-below'`: editor cutaway with a selected `level` node; only strictly lower covered storeys in the same building may cull.
 * - `'none'`: solo / wall-cut / missing level selection; keep all linked interiors visible.
 */
export function resolveCutawayCullPolicy(
  viewerState: InteriorCullViewerState,
  nodes: Readonly<Record<string, AnyNode>>,
): CutawayCullPolicy {
  if (!hasFloorCut(viewerState)) {
    return { mode: 'full', selectedLevelNumber: null, selectedBuildingId: null }
  }
  if (viewerState.levelMode !== 'stacked' || !viewerState.hideLevelsAboveSelection) {
    return { mode: 'none', selectedLevelNumber: null, selectedBuildingId: null }
  }
  const selectedId = viewerState.selection.levelId
  const selected = selectedId ? nodes[selectedId as keyof typeof nodes] : undefined
  if (selected?.type !== 'level') {
    return { mode: 'none', selectedLevelNumber: null, selectedBuildingId: null }
  }
  return {
    mode: 'cutaway-below',
    selectedLevelNumber: selected.level,
    selectedBuildingId: selected.parentId ?? null,
  }
}

/**
 * Returns true when `level` sits strictly beneath the active cut plane (in the same building when supplied)
 * and the linked cluster center (transformed into physical level XZ) is enclosed from above under or up to the cut.
 */
export function isLevelBelowCutAndCovered(
  levelId: string,
  level: LevelNode,
  bounds: Box3,
  proxyMatrix: Matrix4,
  nodes: Readonly<Record<string, AnyNode>>,
  viewerState: Pick<
    InteriorCullViewerState,
    'hideLevelsAboveSelection' | 'showCeilingTops' | 'selection'
  >,
  selectedLevelNumber: number,
  selectedBuildingId?: string | null,
): boolean {
  if (level.level >= selectedLevelNumber) return false
  if (selectedBuildingId !== undefined && (level.parentId ?? null) !== selectedBuildingId) {
    return false
  }
  bounds.getCenter(_clusterCenter).applyMatrix4(proxyMatrix)
  if (!Number.isFinite(_clusterCenter.x) || !Number.isFinite(_clusterCenter.z)) {
    return false
  }
  return isPositionCoveredUnderCut(
    levelId,
    [_clusterCenter.x, _clusterCenter.z],
    nodes,
    viewerState,
  )
}
