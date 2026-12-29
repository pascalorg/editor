import {
  buildLawn,
  type GeometryContext,
  LAWN_LIMITS,
  LawnBuildError,
  type LawnNode,
} from '@pascal-app/core'
import { lawnContextNodes } from './context'

/**
 * Clamp legacy persisted finite `edgeFade` values into `[0, LAWN_LIMITS.maxEdgeFade]` at the
 * render/plan adapter boundary so older scenes (e.g. `edgeFade: 4`) render cleanly while schema
 * validation on new authoring remains strict.
 */
export function sanitizeLawnForRender(node: LawnNode): LawnNode {
  if (typeof node.edgeFade === 'number' && Number.isFinite(node.edgeFade)) {
    const clamped = Math.min(LAWN_LIMITS.maxEdgeFade, Math.max(0, node.edgeFade))
    if (clamped !== node.edgeFade) return { ...node, edgeFade: clamped }
  }
  return node
}

export function buildVisibleLawn(node: LawnNode, ctx?: Partial<GeometryContext>) {
  const safeNode = sanitizeLawnForRender(node)
  try {
    return buildLawn(safeNode, lawnContextNodes(safeNode, ctx))
  } catch (error) {
    // A later owner can cover an existing lawn; only new authoring must refuse empty coverage.
    if (error instanceof LawnBuildError && error.code === 'lawn_empty') return null
    throw error
  }
}
