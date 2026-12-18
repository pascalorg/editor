import { expect, test } from 'bun:test'
import { Box3, Matrix4, OrthographicCamera, Vector3 } from 'three'
import {
  acquireLod0Lock,
  levelForPixels,
  lod0Locked,
  projectedLevel,
  registerVisualOwner,
} from './visual-lod'

test('hysteresis is stable at both threshold pairs', () => {
  expect([79, 80, 111, 112, 113].map((px) => levelForPixels(px, 1))).toEqual([1, 1, 1, 1, 0])
  expect([79, 80, 81].map((px) => levelForPixels(px, 0))).toEqual([1, 0, 0])
  expect([15, 16, 24, 25].map((px) => levelForPixels(px, 2))).toEqual([2, 2, 2, 1])
  expect(levelForPixels(16, 1)).toBe(1)
  expect(levelForPixels(15, 1)).toBe(2)
})
test('frustum precedes projection in CSS pixels', () => {
  const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 100)
  const local = new Box3(new Vector3(-0.5, -0.5, -3), new Vector3(0.5, 0.5, -2))
  expect(projectedLevel(local, new Matrix4(), camera, 200, 0)).toEqual(0)
  expect(projectedLevel(local, new Matrix4(), camera, 100, 0)).toEqual(1)
  expect(projectedLevel(local, new Matrix4().makeTranslation(3, 0, 0), camera, 200, 0)).toEqual(2)
})
test('overlapping captures await publication and release independently', async () => {
  const gate = Promise.withResolvers<void>()
  const off = registerVisualOwner(() => gate.promise)
  let ready = false
  const a = acquireLod0Lock().then((release) => {
    ready = true
    return release
  })
  const b = acquireLod0Lock()
  await Promise.resolve()
  expect(ready).toBe(false)
  gate.resolve()
  const release = await a
  release()
  release()
  expect(lod0Locked()).toBe(true)
  ;(await b)()
  expect(lod0Locked()).toBe(false)
  off()
})

test('compiled asset primitives preserve InstancedMesh instance matrices and triangle counts', async () => {
  const { BoxGeometry, Group, InstancedMesh, MeshStandardMaterial } = await import('three')
  const { compileAssetPrimitives } = await import('./compiled-asset')
  const geometry = new BoxGeometry(1, 1, 1)
  const material = new MeshStandardMaterial({ color: 0xcccccc })
  const instanced = new InstancedMesh(geometry, material, 3)
  const translations: [number, number, number][] = [
    [0, 0, 0],
    [4, 0, 0],
    [-3, 2, 1],
  ]
  translations.forEach(([x, y, z], index) => {
    instanced.setMatrixAt(index, new Matrix4().makeTranslation(x, y, z))
  })
  instanced.instanceMatrix.needsUpdate = true
  const root = new Group()
  root.add(instanced)
  const primitives = compileAssetPrimitives(
    root,
    { id: 'item_instanced', parentId: 'level_0', type: 'item', visible: true } as never,
    'level_0',
    new Matrix4(),
  )
  try {
    expect(primitives).toHaveLength(3)
    const keys = new Set(primitives.map((p) => p.key))
    expect(keys.size).toBe(3)
    const totalTriangles = primitives.reduce(
      (sum, p) => sum + (p.part.indices?.length ?? p.part.positions.length) / 3,
      0,
    )
    expect(totalTriangles).toBe(36)
    expect(
      primitives.map((p) => [p.matrix.elements[12], p.matrix.elements[13], p.matrix.elements[14]]),
    ).toEqual(translations)
  } finally {
    geometry.dispose()
    material.dispose()
  }
})
