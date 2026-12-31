import type { AnyNode, AnyNodeId, BuildingNode, LevelNode } from '@pascal-app/core'
import { ancestorAt, childrenAt, findLevelAncestorId, nodeAt, useScene } from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import mitt from 'mitt'
import { markLevelSwitch } from './input-marks'

const navigation = mitt<{ level: LevelNode['id'] }>()

// Explicit navigation includes clicking the already-active storey. Selecting
// a part on another storey also changes levelId, but is not navigation.
export function navigateToLevel(
  levelId: LevelNode['id'],
  options: { buildingId?: BuildingNode['id'] | null; timeStamp?: number } = {},
) {
  const { selection, setSelection } = useViewer.getState()
  if (selection.levelId !== levelId) markLevelSwitch(levelId, options.timeStamp)
  const { buildingId } = options
  setSelection(buildingId ? { buildingId, levelId } : { levelId })
  navigation.emit('level', levelId)
}

export function onLevelNavigation(handler: (id: LevelNode['id']) => void) {
  navigation.on('level', handler)
  return () => navigation.off('level', handler)
}

/** The level to show once `levelId` is gone from `nodes`: the one before it, else the one after. */
export function levelInstead(
  levelId: AnyNodeId,
  nodes: Readonly<Record<string, AnyNode>>,
  remains: (id: LevelNode['id']) => boolean = () => true,
): LevelNode['id'] | null {
  const level = nodeAt(nodes, levelId, 'level')
  if (!level?.parentId) return null

  const building = nodeAt(nodes, level.parentId, 'building')
  if (!building) return null

  const siblingLevelIds = childrenAt(nodes, building, 'level').map(({ id }) => id)
  const currentIndex = siblingLevelIds.indexOf(level.id)
  if (currentIndex === -1) return null

  return (
    siblingLevelIds.slice(0, currentIndex).reverse().find(remains) ??
    siblingLevelIds.slice(currentIndex + 1).find(remains) ??
    null
  )
}

export function deleteLevelWithFallbackSelection(levelId: AnyNodeId) {
  const isSelectedLevel = useViewer.getState().selection.levelId === levelId
  const nextLevelId = levelInstead(levelId, useScene.getState().nodes)

  useScene.getState().deleteNode(levelId)

  if (isSelectedLevel && !useScene.getState().nodes[levelId]) {
    useViewer.getState().setSelection({ levelId: nextLevelId })
  }
}

function findBuildingAncestorId(
  nodeId: AnyNodeId,
  nodes: Record<string, AnyNode>,
): BuildingNode['id'] | null {
  return ancestorAt(nodes, nodes[nodeId], 'building')?.id ?? null
}

/**
 * Selects a node a tool just made, on its own level when that is not the one in view: a roof drawn
 * over a storey's walls lands on the level above, which the editor hides while the storey is
 * selected, so selecting it there alone would leave it out of sight. A node parented to the
 * building itself (an elevator) has no level, so the floor in view stays active when it belongs
 * to that building.
 */
export function selectPlacedNode(nodeId: AnyNodeId) {
  const { nodes } = useScene.getState()
  const levelId = findLevelAncestorId(nodeId, nodes) as LevelNode['id'] | null
  const buildingId = findBuildingAncestorId(nodeId, nodes)
  const { selection, setSelection } = useViewer.getState()
  const updates: Partial<typeof selection> = { selectedIds: [nodeId] }
  if (buildingId && buildingId !== selection.buildingId) {
    updates.buildingId = buildingId
    updates.levelId =
      levelId ??
      (selection.levelId && findBuildingAncestorId(selection.levelId, nodes) === buildingId
        ? selection.levelId
        : null)
  } else if (levelId && levelId !== selection.levelId) {
    updates.levelId = levelId
  }
  setSelection(updates)
}
