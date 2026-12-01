import type { PlainMeshPart } from '@pascal-app/core/geometry'
import type { BufferGeometry, Matrix4 } from 'three'

/** Copy the legacy builder's buffers so disposing or transferring either side is independent. */
export function copyPlainMeshPart(
  geometry: BufferGeometry,
  partId: string,
  materialSlot: string,
  matrix?: Matrix4,
): PlainMeshPart {
  const copyAttribute = (name: string, size: number) => {
    const attribute = geometry.getAttribute(name)
    if (!attribute) return undefined
    const values = new Float32Array(attribute.count * size)
    for (let i = 0; i < attribute.count; i++) {
      values[i * size] = attribute.getX(i)
      values[i * size + 1] = attribute.getY(i)
      if (size === 3) values[i * size + 2] = attribute.getZ(i)
    }
    return values
  }
  const positions = copyAttribute('position', 3)
  const normals = copyAttribute('normal', 3)
  if (!positions || !normals) throw new Error('Plain mesh requires positions and normals')
  geometry.computeBoundingBox()
  const bounds = geometry.boundingBox!
  const index = geometry.getIndex()
  return {
    partId,
    materialSlot,
    positions,
    normals,
    colors: copyAttribute('color', 3),
    uvs: copyAttribute('uv', 2),
    uvs2: copyAttribute('uv2', 2),
    indices: index
      ? index.array instanceof Uint32Array
        ? new Uint32Array(index.array)
        : new Uint16Array(index.array)
      : undefined,
    bounds: [bounds.min.x, bounds.min.y, bounds.min.z, bounds.max.x, bounds.max.y, bounds.max.z],
    localMatrix: matrix ? new Float64Array(matrix.elements) : undefined,
    side: 'front',
  }
}
