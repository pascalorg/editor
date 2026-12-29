import { Box3, Matrix4 } from 'three'
import type {
  SpatialRecord,
  TemplateBounds,
  TemplateEpoch,
  TemplateOccurrence,
  TemplatePart,
  TemplateView,
} from './types'

export type SpatialSnapshot = Readonly<{ epoch: TemplateEpoch; records: readonly SpatialRecord[] }>

/** Bounds use the complete composed transform in double precision, including the presentation offset. */
export function publishSpatialIndex(
  epoch: TemplateEpoch,
  parts: readonly TemplatePart[],
  occurrences: readonly TemplateOccurrence[],
): SpatialSnapshot {
  const records: SpatialRecord[] = []
  const world = new Matrix4()
  const matrix = new Matrix4()
  const box = new Box3()
  const levels = new Set<string>()
  for (const occurrence of occurrences) {
    if (levels.has(occurrence.levelId)) throw new Error('Duplicate template occurrence')
    levels.add(occurrence.levelId)
    if (occurrence.visible === false) continue
    world.fromArray(occurrence.worldMatrix)
    for (const shared of parts) {
      const part =
        occurrence.overrides && Object.hasOwn(occurrence.overrides, shared.key)
          ? occurrence.overrides[shared.key]
          : shared
      if (!part) continue
      matrix.fromArray(part.localMatrix).premultiply(world)
      const determinant = matrix.determinant()
      if (
        !Number.isFinite(determinant) ||
        determinant === 0 ||
        !matrix.elements.every(Number.isFinite)
      )
        throw new Error('Invalid template transform')
      box.min.fromArray(part.bounds)
      box.max.fromArray(part.bounds, 3)
      box.applyMatrix4(matrix)
      const { min, max } = box
      const bounds: TemplateBounds = [min.x, min.y, min.z, max.x, max.y, max.z]
      records.push(
        Object.freeze({
          handle: records.length,
          levelId: occurrence.levelId,
          part,
          matrix: Object.freeze(matrix.toArray()),
          bounds: Object.freeze(bounds),
          mirrored: determinant < 0,
        }),
      )
    }
  }
  const stamp = typeof epoch === 'number' ? epoch : Object.freeze({ ...epoch })
  return Object.freeze({ epoch: stamp, records: Object.freeze(records) })
}

export function intersectsView(bounds: TemplateBounds, planes: TemplateView['planes']): boolean {
  if (planes)
    for (const [x, y, z, w] of planes) {
      if (x * bounds[x < 0 ? 0 : 3] + y * bounds[y < 0 ? 1 : 4] + z * bounds[z < 0 ? 2 : 5] + w < 0)
        return false
    }
  return true
}
