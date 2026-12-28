import { expect, test } from 'bun:test'
import { ElementNode } from '@pascal-app/core'
import { buildPlainElementGeometry } from './plain-geometry'

function layer(kind: string, thickness: number) {
  const node = ElementNode.parse({
    id: 'element_surface',
    containedIn: null,
    bimClass: kind === 'IfcSlab' ? 'slab' : 'building-element-proxy',
    metadata: { bim: { kind } },
    shapeSource: {
      kind: 'mesh',
      plainGeometry: {
        geometryHash: 'floor',
        bounds: [0, -thickness, 0, 4, 0, 3],
        parts: [
          {
            partId: 'body',
            materialSlot: 'surface',
            positions: [0, 0, 0, 0, 0, 3, 4, 0, 0, 0, -thickness, 0],
            indices: [0, 1, 2, 0, 3, 1],
            normals: [0, 1, 0, 0, 1, 0, 0, 1, 0, 0, -1, 0],
          },
        ],
        materialSlots: [
          { slotId: 'surface', default: { color: '#ffffff', roughness: 0.6, metalness: 0 } },
        ],
      },
    },
  })
  return buildPlainElementGeometry({ node, deps: {}, detail: 'high', depsVersion: '1' })
}
test('thin slab finishes get a depth tie break without changing geometry identity or coordinates', () => {
  const finish = layer('IfcSlab', 0.0127),
    raw = layer('IfcFurniture', 0.0127)
  expect(finish.materialSlots[0]!.variant).toBe('surface-finish')
  expect(finish.geometryHash).toBe(raw.geometryHash)
  expect(finish.parts[0]!.positions).toEqual(raw.parts[0]!.positions)
  expect(raw.materialSlots[0]!.variant).toBeUndefined()
  expect(layer('IfcSlab', 0.3048).materialSlots[0]!.variant).toBeUndefined()
  expect(layer('IfcCovering', 0.02).materialSlots[0]!.variant).toBe('surface-finish')
})
