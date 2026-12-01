import { expect, test } from 'bun:test'
import { CabinetModuleNode, CabinetNode } from '@pascal-app/core'
import { validateGeometryResult } from '@pascal-app/core/geometry'
import { disposeObject3DResources, plainGeometryToObject3D } from '@pascal-app/viewer'
import type { Mesh } from 'three'
import { buildPlainCabinetGeometry, createBuiltinGeometryBuilder } from '../geometry'
import { expectRecipeContract } from '../shared/__tests__/recipe-contract'
import { collectCabinetFlameObjects } from './flame-index'
import { animateCabinetFlames } from './system'

test('cabinet-module preserves vertex count, bounds, area and source identity', () => {
  expectRecipeContract(buildPlainCabinetGeometry, CabinetModuleNode.parse({}), {
    vertices: 408,
    area: 6.735018910740935,
    bounds: [
      -0.27000001072883606, -7.450580569168253e-10, -0.30000001192092896, 0.27000001072883606,
      0.9199999997764826, 0.35050000005215404,
    ],
  })
})

test('cabinet runs resolve module and neighbour geometry before the plain build', () => {
  const run = CabinetNode.parse({})
  const module = CabinetModuleNode.parse({ parentId: run.id })
  run.children = [module.id]
  const build = createBuiltinGeometryBuilder({ [run.id]: run, [module.id]: module })
  const result = build(run)!
  validateGeometryResult(result)
  expect(result.parts.length).toBeGreaterThan(0)
  expect(result.parts.some((part) => part.metadata?.slotId === 'countertop')).toBe(true)
  expect(result.parts.some((part) => part.metadata?.slotId === 'plinth')).toBe(true)
})

test('animated cooktop buffers retain colors without changing another source', () => {
  const node = CabinetModuleNode.parse({
    stack: [
      {
        id: 'cooktop',
        type: 'cooktop-gas',
        cooktopActiveBurners: [0],
        cooktopKnobProgress: [1, 0, 0, 0, 0],
      },
    ],
  })
  const result = buildPlainCabinetGeometry({ node, deps: {}, detail: 'high', depsVersion: 'test' })
  validateGeometryResult(result)
  const first = plainGeometryToObject3D(result, 'first')
  const second = plainGeometryToObject3D(result, 'second')
  try {
    const flame = collectCabinetFlameObjects(first).find(
      (object) => object.userData.cabinetFlameJet,
    ) as Mesh
    const other = second.getObjectByName(flame.name) as Mesh
    expect(flame.geometry).not.toBe(other.geometry)
    expect(flame.geometry.getAttribute('color').count).toBe(
      flame.geometry.getAttribute('position').count,
    )
    const before = Array.from(other.geometry.getAttribute('position').array)
    animateCabinetFlames(collectCabinetFlameObjects(first), 0.5, true)
    expect(Array.from(flame.geometry.getAttribute('position').array)).not.toEqual(before)
    expect(Array.from(other.geometry.getAttribute('position').array)).toEqual(before)
  } finally {
    disposeObject3DResources(first)
    disposeObject3DResources(second)
  }
})
