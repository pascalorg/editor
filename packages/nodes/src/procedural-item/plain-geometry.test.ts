import { expect, test } from 'bun:test'
import { ProceduralItemNode, shelfRecipe } from '@pascal-app/core/procedural-items'
import { expectWaveTwoContract, measurePlain } from '../shared/__tests__/wave-two-contract'
import { buildPlainProceduralGeometry } from './plain-geometry'

test('declarative recipe retains original vertices, area, bounds and detachable part ranges', () => {
  const node = ProceduralItemNode.parse({ recipe: shelfRecipe })
  const input = { node, deps: {}, detail: 'high' as const, depsVersion: 'test' }
  const result = buildPlainProceduralGeometry(input),
    measured = measurePlain(result)
  expect(measured.vertices).toBe(252)
  expect(measured.area).toBeCloseTo(11.336160321966702, 6)
  const bounds = [
    -0.6000000238418579, 0, -0.20000000298023224, 0.6000000238418579, 1.7999999523162842,
    0.20000000298023224,
  ]
  bounds.forEach((value, i) => {
    expect(measured.bounds[i]).toBeCloseTo(value, 6)
  })
  expectWaveTwoContract(result)
  expect(result.parts.every((part) => part.pickRanges?.length)).toBe(true)
  const paint = buildPlainProceduralGeometry({
    ...input,
    node: { ...node, slots: { [shelfRecipe.slots[0]!.id]: '#ff0000' } },
  })
  expect(paint.geometryHash).toBe(result.geometryHash)
  expect(paint.parts.map((part) => part.pickRanges)).toEqual(
    result.parts.map((part) => part.pickRanges),
  )
})
