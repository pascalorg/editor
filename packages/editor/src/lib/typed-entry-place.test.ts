import { expect, test } from 'bun:test'
import { Object3D, OrthographicCamera, PerspectiveCamera, Vector3 } from 'three'
import { keepBeforeCamera, typedEntryOffset } from './typed-entry-place'

const pane = { width: 1000, height: 800 }
const box = { width: 240, height: 30 }

test('the entry never covers its point nor leaves the view, wherever the point is', () => {
  for (let x = -400; x <= 1400; x += 50)
    for (let y = -400; y <= 1200; y += 50) {
      const [dx, dy] = typedEntryOffset([x, y], pane, box)
      const [cx, cy] = [x + dx, y + dy]
      expect(cx - box.width / 2).toBeGreaterThanOrEqual(0)
      expect(cx + box.width / 2).toBeLessThanOrEqual(pane.width)
      expect(cy - box.height / 2).toBeGreaterThanOrEqual(0)
      expect(cy + box.height / 2).toBeLessThanOrEqual(pane.height)
      expect(Math.abs(dx) <= box.width / 2 && Math.abs(dy) <= box.height / 2).toBe(false)
    }
})

test('it stands under its point, and over it at the foot of the view', () => {
  expect(typedEntryOffset([500, 300], pane, box)[1]).toBeGreaterThan(0)
  expect(typedEntryOffset([500, 760], pane, box)[1]).toBeLessThan(0)
})

test('a point behind the camera is held at the side it lies on, one in view stays', () => {
  for (const camera of [new PerspectiveCamera(50, 1.25, 0.1, 1000), new OrthographicCamera()]) {
    camera.position.set(0, 2, 5)
    camera.updateMatrixWorld()
    const at = (x: number, z: number) => {
      const anchor = new Object3D()
      anchor.position.set(x, 0, z)
      anchor.updateMatrixWorld()
      keepBeforeCamera(anchor, camera)
      return new Vector3().setFromMatrixPosition(anchor.matrixWorld)
    }
    expect(at(1, 0).toArray()).toEqual([1, 0, 0])
    for (const x of [-30, 0, 30]) {
      const held = at(x, 40)
      expect(held.z).toBeLessThan(5)
      const seen = held.project(camera)
      expect(Math.sign(Math.round(seen.x * 1000))).toBe(Math.sign(x))
      expect(seen.toArray().every(Number.isFinite)).toBe(true)
    }
  }
})
