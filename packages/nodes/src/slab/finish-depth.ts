import { area, intersection, isFloorPlate, type SlabNode } from '@pascal-app/core'

function footprint(n: SlabNode) {
  const shape = { outer: n.polygon, holes: n.holes ?? [] }
  let left = Infinity,
    right = -Infinity,
    front = Infinity,
    back = -Infinity
  for (const [x, z] of n.polygon) {
    left = Math.min(left, x)
    right = Math.max(right, x)
    front = Math.min(front, z)
    back = Math.max(back, z)
  }
  return { shape, left, right, front, back, size: area([shape]) }
}
const cache = new WeakMap<SlabNode, ReturnType<typeof footprint>>()
function bounds(n: SlabNode) {
  let entry = cache.get(n)
  if (!entry) {
    entry = footprint(n)
    cache.set(n, entry)
  }
  return entry
}

// Keep both meshes intact for isolation. A local patch takes precedence over a
// floor plate and a smaller inlay takes precedence over a surrounding patch.
export function slabFinishVariant(node: SlabNode, siblings: readonly SlabNode[]) {
  if (
    isFloorPlate(node) ||
    node.recessed ||
    node.materialPreset ||
    !(node.slots?.surface || node.material)
  )
    return
  const a = bounds(node)
  let overPlate = false
  for (const other of siblings) {
    if (
      other.id === node.id ||
      other.parentId !== node.parentId ||
      other.recessed ||
      Math.abs(node.elevation - other.elevation) > 1e-6
    )
      continue
    const b = bounds(other)
    if (a.left >= b.right || a.right <= b.left || a.front >= b.back || a.back <= b.front) continue
    const plate = isFloorPlate(other)
    if (!plate && (b.size < a.size || (b.size === a.size && other.id > node.id))) continue
    if (area(intersection(a.shape, b.shape)) <= 1e-6) continue
    if (!plate) return 'surface-inlay'
    overPlate = true
  }
  return overPlate ? 'surface-finish' : undefined
}
