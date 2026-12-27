import type { AnyNode, AnyNodeId, ParametricDescriptor } from '@pascal-app/core'
import { unwrapCorner } from '@pascal-app/core/building'
import { windowInspector } from './inspector'
import type { WindowNode } from './schema'

/** `groups` are the fields several windows share; one window shows the `target` rows. */
export const windowParametrics: ParametricDescriptor<WindowNode> = {
  // One side of a corner window deleted: the other is a plain window again, framed at the corner.
  onDelete: (node, nodes) =>
    Object.entries(unwrapCorner(nodes, node.id)).map(([id, data]) => ({
      id: id as AnyNodeId,
      data: data as Partial<AnyNode>,
    })),
  groups: [
    {
      label: 'Dimensions',
      fields: [
        { key: 'width', kind: 'number', unit: 'm', min: 0.3, max: 1000, step: 0.05 },
        { key: 'height', kind: 'number', unit: 'm', min: 0.3, max: 1000, step: 0.05 },
      ],
    },
  ],
  target: windowInspector,
}
