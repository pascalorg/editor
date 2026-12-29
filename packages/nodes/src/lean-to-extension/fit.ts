import { isNativeWall, type LeanToExtensionNode, type PlacedDefinition } from '@pascal-app/core'
import { resolveLeanToEdgeSnapTargets, resolveLeanToMoveProposal } from './layout'
import { leanToManagedPreviewOverrides } from './managed-preview'
import { moveLeanToAlongSlabEdge, resolveLeanToPlanPosition } from './placement'
import { leanToPlacementConflicts, resolveLeanToEndAbutments } from './placement-validation'

export const leanToPlacement: PlacedDefinition<LeanToExtensionNode> = {
  goesOn: (node) =>
    node.hostKind === 'wall'
      ? [{ facing: 'side', takes: 'fixing' }]
      : [{ facing: 'up', takes: 'load' }],
  fit(_, { from, host, surface, nodes, point, height, gridStep, free, turned, pointer }) {
    const refused = { node: from, refused: { reason: '' } }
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
      if (from.hostKind !== 'wall' || !isNativeWall(host) || host.id !== from.parentId || !surface)
        return refused
      const { centerX, highEdgeHeight, lowEdgeHeight } = resolveLeanToMoveProposal({
        node: from,
        wall: host,
        rawLocalX: surface.at(point).u,
        rawHighEdgeHeight: Math.max(0.8, Math.min(10, from.highEdgeHeight + (height ?? 0))),
        snapStep: gridStep,
        edgeSnapTargets: free && !gridStep ? [] : resolveLeanToEdgeSnapTargets(from, host, nodes),
      })
      if (
        !pointer &&
        Math.abs(centerX - from.position[0]) < 1e-6 &&
        Math.abs(highEdgeHeight - from.highEdgeHeight) < 1e-6
      )
        return { node: from }
      const connectionOffset =
        from.connectionMode === 'auto'
          ? Math.max(-1, Math.min(1, from.connectionOffset + highEdgeHeight - from.highEdgeHeight))
          : from.connectionOffset
      node = resolveLeanToEndAbutments(
        {
          ...from,
          autoSpan: false,
          position: [centerX, from.position[1], from.position[2]],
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
      changes: leanToManagedPreviewOverrides(from, node, nodes).map(([id, data]) => ({ id, data })),
    }
  },
}
