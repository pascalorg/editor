import { test } from 'bun:test'

import { DuctFittingNode as ContractNode } from '@pascal-app/core'
import { buildPlainDuctFittingGeometry as contractBuilder } from '../geometry'
import { expectRecipeContract } from '../shared/__tests__/recipe-contract'

test('duct-fitting preserves vertex count, bounds, area and source identity', () => {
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
      vertices: 108,
      area: 0.9858235271531148,
      bounds: [
        -0.19779999554157257, -0.12160000205039978, -0.19779999554157257, 0.19779999554157257,
        0.12160000205039978, 0.19779999554157257,
      ],
    },
  )
})
