import type { StructuralGridNode } from '../schema/nodes/structural-grid'
import type { AnyNode } from '../schema/types'

/** Pure feature declarations, shared by authoring, validation and snapping. */
export const DATUM_REGISTRY: Readonly<Record<string, readonly string[]>> = Object.freeze({
  slab: Object.freeze(['surface']),
  level: Object.freeze(['elevation', 'top']),
  roof: Object.freeze(['underside']),
  'structural-grid': Object.freeze(['axis']),
})
export function datumFeatures(node: Pick<AnyNode, 'type'> | undefined): readonly string[] {
  return (node && DATUM_REGISTRY[node.type]) ?? []
}
export type AxisDatum = { p: [number, number]; d: [number, number]; n: [number, number] }
export function axisDatum(node: AnyNode | undefined): AxisDatum {
  if (node?.type !== 'structural-grid') throw new Error('Binding target does not offer an axis')
  const dx = node.end[0] - node.start[0],
    dz = node.end[1] - node.start[1]
  const length = Math.hypot(dx, dz)
  if (length < 1e-9) throw new Error('Binding axis has zero length')
  return { p: node.start, d: [dx / length, dz / length], n: [-dz / length, dx / length] }
}
export function axisAlong(axis: AxisDatum, position: readonly number[]): number {
  return (position[0]! - axis.p[0]) * axis.d[0] + (position[2]! - axis.p[1]) * axis.d[1]
}
export function axisOffset(axis: AxisDatum, position: readonly number[]): number {
  return (position[0]! - axis.p[0]) * axis.n[0] + (position[2]! - axis.p[1]) * axis.n[1]
}
export const MIN_AXIS_SINE = Math.sin(Math.PI / 180)

export const dependencyFeatures = [
  ...new Set(Object.values(DATUM_REGISTRY).flat()),
  'frame',
  'parameters',
  'support',
  '*',
]

/** Plan display only: bindings and export use the building datum regardless of this list. */
export function gridAxisShownOnLevel(axis: StructuralGridNode, levelId: string): boolean {
  return (
    axis.visible !== false && (!axis.showOnLevels || axis.showOnLevels.some((id) => id === levelId))
  )
}
export function gridAxesOnLevel(
  nodes: Readonly<Record<string, AnyNode>>,
  levelId: string | null | undefined,
): StructuralGridNode[] {
  const level = levelId ? nodes[levelId] : undefined
  if (level?.type !== 'level' || !level.parentId) return []
  return Object.values(nodes).filter(
    (node): node is StructuralGridNode =>
      node.type === 'structural-grid' &&
      node.parentId === level.parentId &&
      gridAxisShownOnLevel(node, level.id),
  )
}
