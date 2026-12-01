import { test } from 'bun:test'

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
