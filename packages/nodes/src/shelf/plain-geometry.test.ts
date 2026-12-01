import { test } from 'bun:test'

import { ShelfNode as ContractNode } from '@pascal-app/core'
import { buildPlainShelfGeometry as contractBuilder } from '../geometry'
import { expectRecipeContract } from '../shared/__tests__/recipe-contract'

test('shelf preserves vertex count, bounds, area and source identity', () => {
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
      vertices: 72,
      area: 1.7508799941790127,
      bounds: [
        -0.6000000238418579, 1.1920928966180355e-8, -0.14900000393390656, 0.6000000238418579,
        0.9399999995529652, 0.14900000393390656,
      ],
    },
  )
})
