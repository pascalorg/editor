import { test } from 'bun:test'

import { DuctTerminalNode as ContractNode } from '@pascal-app/core'
import { buildPlainDuctTerminalGeometry as contractBuilder } from '../geometry'
import { expectRecipeContract } from '../shared/__tests__/recipe-contract'

test('duct-terminal preserves vertex count, bounds, area and source identity', () => {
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
      vertices: 244,
      area: 0.2560248004861833,
      bounds: [
        -0.15000000596046448, -0.11999999865889549, -0.0812000036239624, 0.15000000596046448,
        0.026686889785784908, 0.0812000036239624,
      ],
    },
  )
})
