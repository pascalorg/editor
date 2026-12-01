import { test } from 'bun:test'
import { ImportedMeshNode } from '@pascal-app/core'
import { buildPlainImportedMeshGeometry } from '../geometry'
import { expectRecipeContract } from '../shared/__tests__/recipe-contract'

test('imported triangles preserve area, bounds, normals and source identity', () => {
  const node = ImportedMeshNode.parse({
    primitives: [
      {
        positions: [0, 0, 0, 1, 0, 0, 1, 0, 1, 0, 0, 1],
        indices: [0, 2, 1, 0, 3, 2],
        color: '#abcdef',
      },
    ],
  })
  expectRecipeContract(buildPlainImportedMeshGeometry, node, {
    vertices: 4,
    area: 1,
    bounds: [0, 0, 0, 1, 0, 1],
  })
})
