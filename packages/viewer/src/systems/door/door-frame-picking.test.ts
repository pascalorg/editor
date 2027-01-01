import { expect, test } from 'bun:test'
import { DoorNode } from '@pascal-app/core'
import { validateGeometryResult } from '@pascal-app/core/geometry'
import { Mesh, Raycaster, Vector3 } from 'three'
import { disposeObject3DResources } from '../../lib/dispose-object3d'
import { plainGeometryToObject3D } from '../../lib/plain-geometry'
import { buildPlainDoorGeometry } from './door-recipe'

function buildFrame(openingShape: 'rectangle' | 'arch' | 'rounded') {
  const node = DoorNode.parse({
    id: 'door_picking',
    openingShape,
    width: 0.9,
    height: 2.1,
    frameThickness: 0.05,
    threshold: true,
    thresholdHeight: 0.02,
  })
  const result = buildPlainDoorGeometry({ node, detail: 'high', deps: {}, depsVersion: '1' })
  validateGeometryResult(result)
  const parts = result.parts.filter((part) => part.materialSlot === 'frame')
  expect(parts).toHaveLength(1)
  return { result, ranges: parts[0]!.pickRanges }
}

test('local frame member hits survive merging and reflection without splitting the draw', () => {
  const { result, ranges } = buildFrame('rectangle')
  const group = plainGeometryToObject3D(result, 'door_picking', { textures: false })
  try {
    const mesh = group.children.find((child) => child.userData.slotId === 'frame')
    if (!(mesh instanceof Mesh)) throw new Error('Missing frame')
    expect(mesh.userData.pickRanges).toEqual(ranges)
    const hit = (x: number, y: number) => {
      const ray = new Raycaster(new Vector3(x, y, -1), new Vector3(0, 0, 1))
      const index = ray.intersectObject(mesh)[0]?.faceIndex
      if (index == null) throw new Error('Missing frame face')
      const offset = 3 * index
      return ranges
        ?.filter((r) => offset >= r.start && offset < r.start + r.count)
        .map((r) => r.subId)
    }
    for (const sign of [1, -1]) {
      group.scale.x = sign
      group.updateMatrixWorld(true)
      expect(hit(-sign * 0.425, 0)).toEqual(['jamb.l'])
      expect(hit(sign * 0.425, 0)).toEqual(['jamb.r'])
      expect(hit(0, 1.025)).toEqual(['head'])
      expect(hit(-sign * 0.394, 0)).toEqual(['jamb.l.stop'])
      expect(hit(sign * 0.394, 0)).toEqual(['jamb.r.stop'])
      expect(hit(0, 0.994)).toEqual(['head.stop'])
      expect(hit(0, -1.04)).toEqual(['threshold'])
    }
  } finally {
    disposeObject3DResources(group)
  }
})

test('only separately built members get ranges on shaped frames', () => {
  expect(
    buildFrame('arch')
      .ranges?.map((r) => r.subId)
      .sort(),
  ).toEqual(['head', 'jamb.l', 'jamb.r', 'threshold'])
  expect(buildFrame('rounded').ranges?.map((r) => r.subId)).toEqual(['threshold'])
})
