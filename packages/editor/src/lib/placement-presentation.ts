import { type AnyNode, findLevelAncestorId, getLevelElevations, worldPoses } from '@pascal-app/core'
import { getLevelPresentationY, useViewer } from '@pascal-app/viewer'
import useEditor from '../store/use-editor'
import { visibleScene } from '../store/view-layout'

/** Presentation offsets never enter authored placement coordinates. */
export function placementPresentationOffset(
  parentId: string | null | undefined,
  nodes: Readonly<Record<string, AnyNode>>,
): [number, number, number] {
  if (useViewer.getState().levelMode !== 'exploded' || visibleScene(useEditor.getState()) === '2d')
    return [0, 0, 0]
  const levelId = parentId ? findLevelAncestorId(parentId, nodes) : null
  if (!levelId) return [0, 0, 0]
  const delta =
    getLevelPresentationY(levelId, nodes, useViewer.getState().levelMode) -
    (getLevelElevations(nodes).get(levelId)?.baseY ?? 0)
  const pose = worldPoses(nodes, { explicitParents: true }).pose(levelId)
  return pose ? (pose.axes[1].map((v) => v * delta) as [number, number, number]) : [0, delta, 0]
}

export function authoredPlacementPoint(
  point: [number, number, number],
  parentId: string | null | undefined,
  nodes: Readonly<Record<string, AnyNode>>,
): [number, number, number] {
  const offset = placementPresentationOffset(parentId, nodes)
  return point.map((v, i) => v - offset[i]!) as [number, number, number]
}

export function presentedPlacementPoint(
  point: [number, number, number],
  parentId: string | null | undefined,
  nodes: Readonly<Record<string, AnyNode>>,
): [number, number, number] {
  const offset = placementPresentationOffset(parentId, nodes)
  return point.map((v, i) => v + offset[i]!) as [number, number, number]
}
