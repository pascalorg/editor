import { SerializedPlainGeometry } from '@pascal-app/core/element-schema'
import {
  type GeometryDetail,
  geometryBounds,
  type PlainGeometryResult,
  type PlainMeshPart,
  validateGeometryResult,
} from '@pascal-app/core/geometry'

/** Persisted artifacts are authoritative; decoding never consults a compiler or artifact map. */
export function decodeElementGeometry(
  stored: SerializedPlainGeometry,
  detail: GeometryDetail,
): PlainGeometryResult {
  const parsed = SerializedPlainGeometry.safeParse(stored)
  if (!parsed.success) {
    if (parsed.error.issues.some((issue) => issue.path.includes('indices')))
      throw new Error('Invalid persisted geometry index')
    throw parsed.error
  }
  stored = parsed.data
  const parts = stored.parts.map((part): PlainMeshPart => {
    const count = part.positions.length / 3
    if (count > 0 && part.indices?.length === 0) throw new Error('Empty persisted geometry indices')
    if (part.indices?.some((i) => !Number.isSafeInteger(i) || i < 0 || i >= count))
      throw new Error('Invalid persisted geometry index')
    const decoded: PlainMeshPart = {
      partId: part.partId,
      materialSlot: part.materialSlot,
      positions: new Float32Array(part.positions),
      normals: new Float32Array(part.normals),
      uvs: part.uvs ? new Float32Array(part.uvs) : undefined,
      indices: part.indices
        ? count > 65535
          ? new Uint32Array(part.indices)
          : new Uint16Array(part.indices)
        : undefined,
      localMatrix: part.localMatrix ? new Float64Array(part.localMatrix) : undefined,
      bounds: [0, 0, 0, 0, 0, 0],
    }
    decoded.bounds = geometryBounds([{ ...decoded, localMatrix: undefined }])
    return decoded
  })
  const result = {
    parts,
    bounds: geometryBounds(parts),
    materialSlots: structuredClone(stored.materialSlots),
    geometryHash: stored.geometryHash,
    detail,
    depsVersion: '',
  }
  validateGeometryResult(result)
  return result
}
