import { expect, test } from 'bun:test'
import {
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  InterleavedBuffer,
  InterleavedBufferAttribute,
} from 'three'
import { geometryShapeHash, sameGeometryShape } from './geometry-shape-hash'

const triangle = (values: number[], interleaved = false) => {
  const geometry = new BufferGeometry()
  const array = new Float32Array(values)
  const attribute = interleaved
    ? new InterleavedBufferAttribute(new InterleavedBuffer(array, 3), 3, 0)
    : new BufferAttribute(array, 3)
  return geometry.setAttribute('position', attribute)
}

test('equal shapes hash equally regardless of uuid or signed zero; shape changes differ', () => {
  expect(geometryShapeHash(new BoxGeometry(1, 2, 3))).toBe(
    geometryShapeHash(new BoxGeometry(1, 2, 3)),
  )
  expect(sameGeometryShape(new BoxGeometry(1, 2, 3), new BoxGeometry(1, 2, 4))).toBe(false)
  expect(sameGeometryShape(triangle([-0, 1, 2]), triangle([0, 1, 2]))).toBe(true)
  expect(sameGeometryShape(triangle([0, 0, 1], true), triangle([0, 0, 2], true))).toBe(false)
  const grouped = new BoxGeometry()
  grouped.clearGroups()
  grouped.addGroup(0, 18, 0)
  grouped.addGroup(18, 18, 1)
  expect(sameGeometryShape(grouped, new BoxGeometry())).toBe(false)
  const placeholder = new BufferGeometry()
  placeholder.userData.placeholder = true
  const otherPlaceholder = new BoxGeometry()
  otherPlaceholder.userData.placeholder = true
  expect(sameGeometryShape(placeholder, otherPlaceholder)).toBe(true)
  expect(sameGeometryShape(placeholder, grouped)).toBe(false)
})

test('the cached hash is invalidated when an attribute version bumps', () => {
  const a = triangle([0, 1, 2])
  const before = geometryShapeHash(a)
  const position = a.getAttribute('position') as BufferAttribute
  position.setX(0, 99)
  position.needsUpdate = true
  expect(geometryShapeHash(a)).not.toBe(before)
})

test('a shape turned or mirrored about its middle is another shape', () => {
  // A seat, its back at one side: as many vertices whichever way it faces.
  const chair = new BoxGeometry(0.5, 0.9, 0.1).translate(0.1, 0.45, 0.2)
  const turned = [
    [-1, 1, -1],
    [-1, -1, 1],
    [1, -1, -1],
    [-1, 1, 1],
    [1, -1, 1],
    [1, 1, -1],
    [-1, -1, -1],
  ].map(([x, y, z]) => {
    const geometry = chair.clone()
    for (const name of ['position', 'normal']) {
      const { array } = geometry.getAttribute(name)
      for (let i = 0; i < array.length; i++) array[i]! *= [x!, y!, z!][i % 3]!
    }
    return geometry
  })
  const shapes = [chair, ...turned]
  expect(new Set(shapes.map(geometryShapeHash)).size).toBe(shapes.length)
  expect(sameGeometryShape(chair, chair.clone().rotateY(Math.PI))).toBe(false)
})
