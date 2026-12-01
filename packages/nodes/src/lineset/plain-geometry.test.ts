import { test } from 'bun:test'

import { LinesetNode as ContractNode } from '@pascal-app/core'
import { buildPlainLinesetGeometry as contractBuilder } from '../geometry'
import { expectRecipeContract } from '../shared/__tests__/recipe-contract'

test('lineset preserves vertex count, bounds, area and source identity', () => {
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
      vertices: 1522,
      area: 1.0812714933656884,
      bounds: [
        -0.02111249975860119, 1.9788875002413986, -0.02111249975860119, 3.021112499758601,
        3.021112499758601, 2.021112499758601,
      ],
    },
  )
})
