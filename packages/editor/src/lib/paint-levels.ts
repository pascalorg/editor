import { type AnyNode, resolveLevelId, sceneRegistry, useScene } from '@pascal-app/core'
import { heldReasons } from '@pascal-app/viewer'
import type { Object3D } from 'three'

/**
 * Paint is not bound to the selected level: whatever the view shows can be
 * painted, on any floor. A level is shown when its object and every parent are
 * visible and solo has not turned it into a shadow caster — hidden levels still
 * answer raycasts, so their hits must not paint.
 */
export function isLevelShownForPaint(levelId: string): boolean {
  const level = sceneRegistry.nodes.get(levelId)
  if (!level) return false
  for (let at: Object3D | null = level; at; at = at.parent) if (!at.visible) return false
  return !heldReasons(level)?.has('shadow-only')
}

/** The levels a paint gesture can reach: every level the view shows. */
export function paintableLevelIds(): string[] {
  return [...(sceneRegistry.byType.level ?? [])].filter((id) => isLevelShownForPaint(id))
}

/** Whether a paint click may land on `node`: it stands on a shown level, or on none. */
export function isNodePaintableLevel(node: AnyNode): boolean {
  const levelId = resolveLevelId(node, useScene.getState().nodes)
  if (!levelId || levelId === 'default') return true
  return isLevelShownForPaint(levelId)
}
