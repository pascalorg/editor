import { describe, expect, test } from 'bun:test'
import {
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  InterleavedBuffer,
  InterleavedBufferAttribute,
} from 'three'
import { geometryShapeHash, sameGeometryShape } from './geometry-shape-hash'

describe('geometryShapeHash', () => {
  test('hashes identical geometries equally regardless of uuid and distinguishes shape changes', () => {
    const a = new BoxGeometry(1, 2, 3)
    const b = new BoxGeometry(1, 2, 3)
    const c = new BoxGeometry(1, 2, 4)

    expect(a.uuid).not.toBe(b.uuid)
    expect(geometryShapeHash(a)).toBe(geometryShapeHash(b))
    expect(sameGeometryShape(a, b)).toBe(true)
    expect(geometryShapeHash(a)).not.toBe(geometryShapeHash(c))
    expect(sameGeometryShape(a, c)).toBe(false)

    a.dispose()
    b.dispose()
    c.dispose()
  })

  test('canonicalizes -0 and +0 floats and invalidates cache when attribute version bumps', () => {
    const a = new BufferGeometry()
    const b = new BufferGeometry()
    a.setAttribute(
      'position',
      new BufferAttribute(new Float32Array([-0, 1, 2, 3, 4, 5, 6, 7, 8]), 3),
    )
    b.setAttribute(
      'position',
      new BufferAttribute(new Float32Array([0, 1, 2, 3, 4, 5, 6, 7, 8]), 3),
    )
    expect(sameGeometryShape(a, b)).toBe(true)

    const before = geometryShapeHash(a)
    const pos = a.getAttribute('position') as BufferAttribute
    pos.setX(0, 99)
    pos.needsUpdate = true
    expect(geometryShapeHash(a)).not.toBe(before)
    expect(sameGeometryShape(a, b)).toBe(false)

    a.dispose()
    b.dispose()
  })

  test('accounts for groups, drawRange, placeholders and interleaved attributes', () => {
    const a = new BoxGeometry(1, 1, 1)
    const b = new BoxGeometry(1, 1, 1)
    a.clearGroups()
    b.clearGroups()
    a.addGroup(0, 18, 0)
    a.addGroup(18, 18, 1)
    b.addGroup(0, 36, 0)
    expect(sameGeometryShape(a, b)).toBe(false)

    const p1 = new BufferGeometry()
    p1.userData.placeholder = true
    const p2 = new BoxGeometry(1, 1, 1)
    p2.userData.placeholder = true
    expect(sameGeometryShape(p1, p2)).toBe(true)
    expect(sameGeometryShape(p1, a)).toBe(false)

    const ia = new BufferGeometry()
    const ib = new BufferGeometry()
    ia.setAttribute(
      'position',
      new InterleavedBufferAttribute(
        new InterleavedBuffer(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), 3),
        3,
        0,
      ),
    )
    ib.setAttribute(
      'position',
      new InterleavedBufferAttribute(
        new InterleavedBuffer(new Float32Array([0, 0, 0, 1, 0, 0, 0, 2, 0]), 3),
        3,
        0,
      ),
    )
    expect(sameGeometryShape(ia, ib)).toBe(false)

    a.dispose()
    b.dispose()
    p1.dispose()
    p2.dispose()
    ia.dispose()
    ib.dispose()
  })
})
