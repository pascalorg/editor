import type { DoorNode, WindowNode } from '@pascal-app/core'

// Local opening meshes have no placement identity. The host has already resolved wall
// thickness, casing, corners and operation state. Depth offset and facing still affect shape.
export function openingShape(node: DoorNode | WindowNode) {
  const {
    id,
    parentId,
    wallId,
    hostedBy,
    position,
    name,
    visible,
    metadata,
    slots,
    material,
    ...shape
  } = node
  // The parser and a spread update can insert the same named fields in different orders.
  const fields = Object.fromEntries(
    Object.entries(shape).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  )
  return { shape: fields, depth: position[2] }
}
