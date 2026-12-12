import { BufferAttribute, type BufferGeometry, Matrix3, type Matrix4 } from 'three'

// Use component accessors so normalized, interleaved and half-float attributes
// are decoded before transforming them. The destination can be a bucket slice.
export function bakeAttribute(
  name: string,
  source: ReturnType<BufferGeometry['getAttribute']>,
  data: Float32Array,
  matrix: Matrix4,
) {
  const { count, itemSize } = source
  if (source.array instanceof Float32Array && !('isInterleavedBufferAttribute' in source)) {
    data.set(source.array)
  } else {
    for (let i = 0; i < count; i++) {
      const offset = i * itemSize
      data[offset] = source.getX(i)
      if (itemSize >= 2) data[offset + 1] = source.getY(i)
      if (itemSize >= 3) data[offset + 2] = source.getZ(i)
      if (itemSize >= 4) data[offset + 3] = source.getW(i)
    }
  }
  const attribute = new BufferAttribute(data, itemSize)
  if (name === 'position') attribute.applyMatrix4(matrix)
  if (name === 'normal') attribute.applyNormalMatrix(new Matrix3().getNormalMatrix(matrix))
  if (name === 'tangent') {
    attribute.transformDirection(matrix)
    if (itemSize === 4 && matrix.determinant() < 0) {
      for (let i = 3; i < data.length; i += 4) data[i] = -data[i]!
    }
  }
  return attribute
}
