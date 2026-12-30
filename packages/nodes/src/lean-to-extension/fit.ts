import { getWallLocalFaceZ, isNativeWall, type LeanToExtensionNode } from '@pascal-app/core'
import { isViewVisible, type LegMove, useEditor } from '@pascal-app/editor'
import { resolveLeanToEdgeSnapTargets, resolveLeanToMoveProposal } from './layout'
import { leanToManagedPreviewOverrides } from './managed-preview'
import { moveLeanToAlongSlabEdge, resolveLeanToPlanPosition } from './placement'
import { leanToPlacementConflicts, resolveLeanToEndAbutments } from './placement-validation'

export const leanToPlacement: LegMove<LeanToExtensionNode> = {
  goesOn: (node) =>
    node.hostKind === 'wall'
      ? [{ facing: 'side', takes: 'fixing' }]
      : [{ facing: 'up', takes: 'load' }],
  fit(
    _,
    { from, host, surface, nodes, point, contact, view, over, gridStep, free, turned, pointer },
  ) {
    const preview = (node: LeanToExtensionNode) => () => {
      const visible = isViewVisible(useEditor.getState(), '2d')
      return {
        draftNodes: [],
        overrides: {
          [node.id]: { ...node, visible },
          ...(visible && Object.fromEntries(leanToManagedPreviewOverrides(from, node, nodes))),
        },
      }
    }
    const refused = { node: from, selection: [], refused: { reason: '' }, preview: preview(from) }
    const [x, , z] = point
    let node: LeanToExtensionNode
    let conflict = false
    if (from.hostKind === 'freestanding') {
      const snap = (value: number) => (gridStep ? Math.round(value / gridStep) * gridStep : value)
      node = { ...from, rotation: [0, turned(from.rotation[1]), 0] }
      // A grip has already carried the origin. A menu pickup carries the middle.
      node.position = pointer
        ? resolveLeanToPlanPosition(node, [snap(x), snap(z)])
        : [
            from.position[0] + snap(x - from.position[0]),
            from.position[1],
            from.position[2] + snap(z - from.position[2]),
          ]
    } else if (from.hostKind === 'slab-edge') {
      const moved = moveLeanToAlongSlabEdge(from, [x, z], nodes)
      if (!moved) return refused
      const { hostSlabEdgeT, position, rotation, span, highEdgeHeight, lowEdgeHeight } = moved
      node = { ...from, hostSlabEdgeT, position, rotation, span, highEdgeHeight, lowEdgeHeight }
    } else {
      if (view === '3d' && over !== from.parentId) return refused
      if (from.hostKind !== 'wall' || !isNativeWall(host) || host.id !== from.parentId || !surface)
        return refused
      const { centerX, highEdgeHeight, lowEdgeHeight } = resolveLeanToMoveProposal({
        node: from,
        wall: host,
        rawLocalX: surface.at(point).u,
        rawHighEdgeHeight: Math.max(
          0.8,
          Math.min(
            10,
            from.highEdgeHeight + (view === '3d' && contact ? point[1] - contact[1] : 0),
          ),
        ),
        snapStep: gridStep,
        edgeSnapTargets: free ? [] : resolveLeanToEdgeSnapTargets(from, host, nodes),
      })
      if (
        !pointer &&
        Math.abs(centerX - from.position[0]) < 1e-6 &&
        Math.abs(highEdgeHeight - from.highEdgeHeight) < 1e-6
      )
        return { node: from, selection: [] }
      const connectionOffset =
        from.connectionMode === 'auto'
          ? Math.max(-1, Math.min(1, from.connectionOffset + highEdgeHeight - from.highEdgeHeight))
          : from.connectionOffset
      node = resolveLeanToEndAbutments(
        {
          ...from,
          autoSpan: false,
          position: [
            centerX,
            from.position[1],
            getWallLocalFaceZ(host, Math.cos(from.rotation[1]) < 0 ? 'b' : 'a'),
          ],
          highEdgeHeight,
          lowEdgeHeight,
          connectionOffset,
        },
        host,
        nodes,
      )
      conflict = leanToPlacementConflicts(node, host, nodes).length > 0
    }
    return {
      node,
      guides: [],
      refused: conflict ? { reason: '', alt: true } : undefined,
      selection: [],
      preview: preview(node),
    }
  },
}
