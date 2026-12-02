import { expect, test } from 'bun:test'

import { DuctSegmentNode as ContractNode } from '@pascal-app/core'
import { buildPlainDuctSegmentGeometry as contractBuilder } from '../geometry'
import { expectRecipeContract } from '../shared/__tests__/recipe-contract'

test('duct-segment preserves vertex count, bounds, area and source identity', () => {
  expectRecipeContract(
    contractBuilder,
    ContractNode.parse({
      path: [
        [0, 2, 0],
        [3, 2, 0],
        [3, 3, 2],
      ],
    }),
    {
      vertices: 621,
      area: 2.643828739697301,
      bounds: [
        4.440892098500626e-16, 1.9237999990582464, -0.07620000094175339, 3.0762000009417534,
        3.0681553601376264, 2.0340776910804674,
      ],
    },
  )
})

test('translated detailed ducts reuse geometry including their helix seams', () => {
  const node = ContractNode.parse({
    path: [
      [0, 2, 0],
      [2, 2, 0],
    ],
    seamDetail: true,
  })
  const input = { node, deps: {}, detail: 'high' as const, depsVersion: 'test' }
  const first = contractBuilder(input)
  const second = contractBuilder({
    ...input,
    node: { ...node, path: node.path.map(([x, y, z]) => [x + 10, y + 20, z + 30]) },
  })
  expect(first.parts.some((part) => part.name?.includes('seam'))).toBe(true)
  expect(second.geometryHash).toBe(first.geometryHash)
  expect(second.parts.map((part) => part.positions)).toEqual(
    first.parts.map((part) => part.positions),
  )
  expect(second.bounds).not.toEqual(first.bounds)
})

test('integer-translated fractional runs keep identical geometryHash and rotated helix ducts share buffers', () => {
  const base = ContractNode.parse({
    path: [
      [0, 2, 0],
      [4.2, 2, 0],
    ],
    ductMaterial: 'spiral',
    seamDetail: true,
  })
  const shifted = ContractNode.parse({
    ...base,
    path: [
      [3, 2, 0],
      [7.2, 2, 0],
    ],
  })
  const rotated = ContractNode.parse({
    ...base,
    path: [
      [0, 2, 0],
      [0, 2, 4.2],
    ],
  })
  const a = contractBuilder({ node: base, deps: {}, detail: 'high', depsVersion: 'test' })
  const b = contractBuilder({ node: shifted, deps: {}, detail: 'high', depsVersion: 'test' })
  const c = contractBuilder({ node: rotated, deps: {}, detail: 'high', depsVersion: 'test' })

  expect(b.geometryHash).toBe(a.geometryHash)

  const seamA = a.parts.find((p) => p.name?.includes('seam'))!
  const seamC = c.parts.find((p) => p.name?.includes('seam'))!
  expect(seamA).toBeDefined()
  expect(seamC).toBeDefined()
  expect(seamC.positions).toEqual(seamA.positions)
  expect(seamC.normals).toEqual(seamA.normals)
})
