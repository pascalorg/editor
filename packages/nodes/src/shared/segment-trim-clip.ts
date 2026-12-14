import { normalizeRoofSegmentTrim, type RoofSegmentNode } from '@pascal-app/core'
import { clipGeometryBySegmentTrim } from '@pascal-app/viewer/geometry'
import { type BufferGeometry, Matrix4 } from 'three'

export function segmentHasTrim(segment: RoofSegmentNode | null | undefined): boolean {
  if (!segment) return false
  const t = normalizeRoofSegmentTrim(segment)
  return (
    t.left > 0 ||
    t.right > 0 ||
    t.front > 0 ||
    t.back > 0 ||
    t.frontLeftX > 0 ||
    t.frontLeftZ > 0 ||
    t.frontRightX > 0 ||
    t.frontRightZ > 0 ||
    t.backLeftX > 0 ||
    t.backLeftZ > 0 ||
    t.backRightX > 0 ||
    t.backRightZ > 0
  )
}

export function segmentTrimKey(segment: RoofSegmentNode | undefined): string {
  if (!segment) return 'none'
  const t = normalizeRoofSegmentTrim(segment)
  return JSON.stringify([
    segment.width,
    segment.depth,
    t.left,
    t.right,
    t.front,
    t.back,
    t.frontLeftX,
    t.frontLeftZ,
    t.frontRightX,
    t.frontRightZ,
    t.backLeftX,
    t.backLeftZ,
    t.backRightX,
    t.backRightZ,
  ])
}

/**
 * Pure helper clipping an accessory-local BufferGeometry by its host roof
 * segment's trim prisms. Returns `null` when the segment has no trim or the
 * clip produces no change; otherwise returns a fresh owned BufferGeometry in
 * accessory-local space. Never disposes or mutates `geometry`.
 */
export function clipGeometryByHostSegmentTrim(
  geometry: BufferGeometry,
  segment: RoofSegmentNode | undefined,
  localToSegment: Matrix4,
): BufferGeometry | null {
  if (!segment || !segmentHasTrim(segment)) return null
  const baked = geometry.clone()
  baked.applyMatrix4(localToSegment)
  const result = clipGeometryBySegmentTrim(baked, segment)
  if (!result) {
    baked.dispose()
    return null
  }
  if (result !== baked) baked.dispose()
  const position = result.getAttribute('position')
  const count = result.index?.count ?? position?.count ?? 0
  // `clipGeometryBySegmentTrim` pads empty CSG outputs with a 3-vertex zero
  // triangle via `ensureRenderableGeometryAttributes`; mark it as a placeholder
  // before inverting so plain builders emit no geometry and bounds stay clean.
  const isDegenerateEmpty =
    !position ||
    count === 0 ||
    (!result.index &&
      position.count === 3 &&
      position.getX(0) === 0 &&
      position.getY(0) === 0 &&
      position.getZ(0) === 0 &&
      position.getX(1) === 0 &&
      position.getY(1) === 0 &&
      position.getZ(1) === 0 &&
      position.getX(2) === 0 &&
      position.getY(2) === 0 &&
      position.getZ(2) === 0)
  if (isDegenerateEmpty) {
    result.userData.placeholder = true
    return result
  }
  const inverse = new Matrix4().copy(localToSegment).invert()
  result.applyMatrix4(inverse)
  result.computeVertexNormals()
  const maxSlot = geometry.groups.reduce((m, g) => Math.max(m, g.materialIndex ?? 0), 0)
  for (const g of result.groups) {
    if ((g.materialIndex ?? 0) > maxSlot) g.materialIndex = maxSlot
  }
  if (geometry.userData?.plainGroups) {
    result.userData.plainGroups = true
  }
  return result
}
