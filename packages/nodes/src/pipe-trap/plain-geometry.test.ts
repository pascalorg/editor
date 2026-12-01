import { test } from 'bun:test'

import { PipeTrapNode as ContractNode } from '@pascal-app/core'
import { buildPlainPipeTrapGeometry as contractBuilder } from '../geometry'
import { expectRecipeContract } from '../shared/__tests__/recipe-contract'

test('pipe-trap preserves vertex count, bounds, area and source identity', () => {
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
      vertices: 1167,
      area: 0.07156731816558715,
      bounds: [
        -0.02844800055027008, -0.025400001809597013, -0.02844800055027008, 0.1625600002539158,
        0.10668000090479851, 0.02844800055027008,
      ],
    },
  )
})
