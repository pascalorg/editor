import { expect, test } from 'bun:test'
import { DoorNode } from '@pascal-app/core'
import type { Mesh } from 'three'
import { plainGeometryToObject3D } from '../../lib/plain-geometry'
import { buildPlainDoorGeometry } from './door-recipe'

const types = DoorNode.shape.doorType.removeDefault().options
const segments = [
  { type: 'glass', heightRatio: 1, columnRatios: [1] },
  { type: 'panel', heightRatio: 1, columnRatios: [1] },
]

for (const doorType of types)
  test(`the solid parts of a ${doorType} door cast a shadow, its glass does not`, () => {
    const node = DoorNode.parse({ doorType, segments })
    const door = plainGeometryToObject3D(
      buildPlainDoorGeometry({ node, deps: {}, detail: 'high', depsVersion: 'test' } as never),
      node.id,
    )
    const cast: Record<string, boolean[]> = {}
    door.traverse((part) => {
      const { isMesh, castShadow, userData } = part as Mesh
      if (isMesh) cast[userData.slotId] = [...(cast[userData.slotId] ?? []), castShadow]
    })
    const { glass = [], ...solid } = cast
    expect(glass).not.toContain(true)
    expect(Object.keys(solid).length).toBeGreaterThan(1)
    expect(Object.values(solid).flat()).not.toContain(false)
  })
