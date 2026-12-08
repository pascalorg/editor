import {
  type AnyNodeId,
  type FloorplanMoveTarget,
  type FloorplanMoveTargetSession,
  type StructuralGridNode,
  useLiveNodeOverrides,
} from '@pascal-app/core'
import { isGridSnapActive, useEditor } from '@pascal-app/editor'
import { createFloorplanCursorResolver } from '../shared/floorplan-cursor'

/**
 * 2D floor-plan drag handler for structural grid axes.
 * Publishes `{ start, end }` transiently via `useLiveNodeOverrides` during the drag
 * so reverse-index followers highlight and rigid followers translate without
 * rebuilding geometry; commits `{ start, end }` once on drop.
 */
export const structuralGridFloorplanMoveTarget: FloorplanMoveTarget<StructuralGridNode> = ({
  node,
  sceneApi,
}) => {
  const axisId = node.id as AnyNodeId
  const originalStart: [number, number] = [node.start[0], node.start[1]]
  const originalEnd: [number, number] = [node.end[0], node.end[1]]
  const originalCenter: [number, number] = [
    (originalStart[0] + originalEnd[0]) / 2,
    (originalStart[1] + originalEnd[1]) / 2,
  ]
  const resolveCursor = createFloorplanCursorResolver({
    original: originalCenter,
    metadata: node.metadata,
  })
  let lastStart: [number, number] = originalStart
  let lastEnd: [number, number] = originalEnd

  const session: FloorplanMoveTargetSession = {
    affectedIds: [axisId],
    apply({ planPoint }) {
      const snap = (value: number) => {
        if (!isGridSnapActive()) return value
        const step = useEditor.getState().gridSnapStep
        return Math.round(value / step) * step
      }
      const nextCenter = resolveCursor(planPoint, { snap })
      const dx = nextCenter[0] - originalCenter[0]
      const dz = nextCenter[1] - originalCenter[1]
      lastStart = [originalStart[0] + dx, originalStart[1] + dz]
      lastEnd = [originalEnd[0] + dx, originalEnd[1] + dz]
      useLiveNodeOverrides.getState().set(axisId, {
        start: lastStart,
        end: lastEnd,
      })
    },
    canCommit() {
      const live = sceneApi?.get<StructuralGridNode>(axisId)
      if (live?.type !== 'structural-grid') return false
      return !(lastStart[0] === originalStart[0] && lastStart[1] === originalStart[1])
    },
    commit() {
      useLiveNodeOverrides.getState().clear(axisId)
      sceneApi?.update(axisId, { start: lastStart, end: lastEnd })
    },
  }
  return session
}
