import { isElementNode } from '../schema/element-classes'
/** Move the element payload off the string-valued shape field used by existing node kinds. */
export function migrateElementShape<T extends { type: string }>(node: T): T {
  if (
    (!isElementNode(node) && node.type !== 'element-type') ||
    !('shape' in node) ||
    !node.shape ||
    typeof node.shape !== 'object'
  )
    return node
  const next = {
    ...node,
    shapeSource: 'shapeSource' in node ? node.shapeSource : node.shape,
  }
  Reflect.deleteProperty(next, 'shape')
  return next
}
