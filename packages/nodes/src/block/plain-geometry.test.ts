import { expect, test } from 'bun:test'

import { BlockNode as ContractNode } from '@pascal-app/core'
import { buildPlainBlockGeometry as contractBuilder } from '../geometry'
import { expectRecipeContract } from '../shared/__tests__/recipe-contract'

test('block preserves vertex count, bounds, area and source identity', () => {
  expectRecipeContract(
    contractBuilder,
    ContractNode.parse({
      path: [
        [0, 2, 0],
        [3, 2, 0],
        [3, 3, 2],
      ],
    }),
    { vertices: 36, area: 27.200000762939453, bounds: [-1, 0, -1, 1, 2.4000000953674316, 1] },
  )
})

test('block appearance, slot names, and slot key order do not change geometryHash', () => {
  const base = ContractNode.parse({})
  const topology = {
    ...base.topology,
    faces: base.topology.faces.map((face, i) => ({
      ...face,
      materialSlot: i === 0 ? 'trim' : i === 1 ? 'accent' : 'body',
    })),
  }
  const unpainted = contractBuilder({
    node: { ...base, topology, slots: undefined, slotNames: undefined },
    deps: {},
    detail: 'high',
    depsVersion: 'test',
  })
  const paintedA = contractBuilder({
    node: {
      ...base,
      topology,
      slots: { accent: '#ff0000', trim: '#00ff00', body: '#0000ff' },
      slotNames: { accent: 'Accent', trim: 'Trim', unused: 'Unused' },
    },
    deps: {},
    detail: 'high',
    depsVersion: 'test',
  })
  const paintedB = contractBuilder({
    node: {
      ...base,
      topology,
      slots: { trim: '#111111', body: '#222222', accent: '#333333' },
      slotNames: { trim: 'Renamed Trim' },
    },
    deps: {},
    detail: 'high',
    depsVersion: 'test',
  })
  expect(paintedA.geometryHash).toBe(unpainted.geometryHash)
  expect(paintedB.geometryHash).toBe(unpainted.geometryHash)
})
