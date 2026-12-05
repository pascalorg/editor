import { useScene } from '@pascal-app/core'
import { getLevelPresentationY, useViewer } from '@pascal-app/viewer'

/**
 * The height a level sits at in the building frame, where the ToolManager mounts registry tools.
 * A placement ghost resolved in level-local space (Y from the floor, 0 plus any slab) must be
 * lifted by this, or on an upper floor it previews on the ground floor while the placed node
 * lands on its level.
 */
export function levelPreviewOffsetY(levelId: string | null | undefined): number {
  if (!levelId) return 0
  return getLevelPresentationY(levelId, useScene.getState().nodes, useViewer.getState().levelMode)
}

/** A level-local point lifted into the building frame the tool's ghost is drawn in. */
export function liftToLevelPreview(
  position: readonly [number, number, number],
  levelId: string | null | undefined,
): [number, number, number] {
  return [position[0], position[1] + levelPreviewOffsetY(levelId), position[2]]
}
