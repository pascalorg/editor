// @ts-expect-error — bun:test is provided by the Bun runtime.
import { expect, test } from 'bun:test'
import { DoorNode } from '@pascal-app/core'
import { Mesh } from 'three'
import { disposeObject3DResources } from '../../lib/dispose-object3d'
import { buildDoorPreviewMesh } from './door-system'

function hingePositions(patch: Partial<DoorNode>) {
  const mesh = buildDoorPreviewMesh(DoorNode.parse(patch))
  const bands = new Map<string, { sign: number; minY: number; maxY: number }>()
  for (const child of mesh.children) {
    if (!(child instanceof Mesh) || child.userData.slotId !== 'hardware') continue
    const pos = child.geometry.getAttribute('position')
    if (!pos) continue
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i)
      const y = pos.getY(i)
      const sign = Math.sign(x)
      const bucketY = Math.round(y * 4) / 4
      const key = `${sign}:${bucketY}`
      const existing = bands.get(key)
      if (existing) {
        existing.minY = Math.min(existing.minY, y)
        existing.maxY = Math.max(existing.maxY, y)
      } else {
        bands.set(key, { sign, minY: y, maxY: y })
      }
    }
  }
  const positions = [...bands.values()]
    .sort((a, b) => a.sign - b.sign || a.minY - b.minY)
    .map(({ sign, minY, maxY }) => [sign, Number(((minY + maxY) / 2).toFixed(3))])
  disposeObject3DResources(mesh)
  return positions
}

for (const hingesSide of ['left', 'right'] as const) {
  test(`${hingesSide} upper hinge disappears when rounding reaches it and returns below that radius`, () => {
    const sign = hingesSide === 'left' ? -1 : 1
    const door = { hingesSide, openingShape: 'rounded' as const }
    expect(hingePositions({ ...door, cornerRadius: 0.3 })).toEqual([
      [sign, -0.8],
      [sign, -0.025],
    ])
    expect(hingePositions({ ...door, cornerRadius: 0.2 })).toEqual([
      [sign, -0.8],
      [sign, -0.025],
      [sign, 0.75],
    ])
  })
}

test('individual rounding only removes hinges on the affected leaf of double doors', () => {
  expect(
    hingePositions({
      doorType: 'double',
      openingShape: 'rounded',
      openingRadiusMode: 'individual',
      openingTopRadii: [0.3, 0],
    }),
  ).toEqual([
    [-1, -0.8],
    [-1, -0.025],
    [1, -0.8],
    [1, -0.025],
    [1, 0.75],
  ])
})
