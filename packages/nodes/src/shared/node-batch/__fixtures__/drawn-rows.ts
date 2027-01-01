import { Box3, type Mesh, Vector3 } from 'three'

const point = new Vector3()

/** The nodes that a batch draws right now. */
export const drawnNodeIds = (batch: Mesh): string[] => batch.userData.templateNodeIds

/** Where a merged batch draws a node, in the space of the batch. Empty when it does not. */
export function drawnBox({ geometry, userData }: Mesh, nodeId: string): Box3 {
  const box = new Box3()
  const position = geometry.getAttribute('position')
  const ranges: { nodeId: string; start: number; count: number }[] = userData.templateRanges
  for (const range of ranges) {
    if (range.nodeId !== nodeId) continue
    for (let i = range.start; i < range.start + range.count; i++)
      box.expandByPoint(point.fromBufferAttribute(position, geometry.index!.getX(i)))
  }
  return box
}
