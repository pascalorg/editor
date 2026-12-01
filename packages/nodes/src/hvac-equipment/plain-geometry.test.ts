import { test } from 'bun:test'

import { HvacEquipmentNode as ContractNode } from '@pascal-app/core'
import { buildPlainHvacEquipmentGeometry as contractBuilder } from '../geometry'
import { expectRecipeContract } from '../shared/__tests__/recipe-contract'

test('hvac-equipment preserves vertex count, bounds, area and source identity', () => {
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
      vertices: 2995,
      area: 8.986852647563765,
      bounds: [
        -0.4000000008940697, 2.2351741811588166e-10, -0.35499999977648256, 0.40000000014901166,
        1.2200000008940697, 0.4046000002324581,
      ],
    },
  )
})
