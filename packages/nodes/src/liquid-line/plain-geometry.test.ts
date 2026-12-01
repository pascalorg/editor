import { test } from 'bun:test'

import { LiquidLineNode as ContractNode } from '@pascal-app/core'
import { buildPlainLiquidLineGeometry as contractBuilder } from '../geometry'
import { expectRecipeContract } from '../shared/__tests__/recipe-contract'

test('liquid-line preserves vertex count, bounds, area and source identity', () => {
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
      vertices: 761,
      area: 0.15678902379289378,
      bounds: [
        -0.004762500058859587, 1.9952374999411402, -0.004762500058859587, 3.0047625000588596,
        3.0047625000588596, 2.0047625000588596,
      ],
    },
  )
})
