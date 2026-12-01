import { test } from 'bun:test'

import { PipeFittingNode as ContractNode } from '@pascal-app/core'
import { buildPlainPipeFittingGeometry as contractBuilder } from '../geometry'
import { expectRecipeContract } from '../shared/__tests__/recipe-contract'

test('pipe-fitting preserves vertex count, bounds, area and source identity', () => {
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
      vertices: 1649,
      area: 0.05037332200091818,
      bounds: [
        -0.07050000000000002, -0.03417570143938064, -0.034175701439380646, 0.034175701439380646,
        0.03417570143938064, 0.07050000000000001,
      ],
    },
  )
})
