import { expect, test } from 'bun:test'
import { CabinetModuleNode, CabinetNode } from '@pascal-app/core'
import { validateGeometryResult } from '@pascal-app/core/geometry'
import {
  createSurfaceRoleMaterial,
  disposeObject3DResources,
  plainGeometryToObject3D,
} from '@pascal-app/viewer'
import type { Material, Mesh } from 'three'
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

test('flame material pulse does not share cached materials or mutate clay joinery', () => {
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
  const first = plainGeometryToObject3D(result, 'first')
  const second = plainGeometryToObject3D(result, 'second')
  try {
    const firstRing = collectCabinetFlameObjects(first).find(
      (o) => o.userData.cabinetFlameMaterialPulse,
    ) as Mesh
    const secondRing = second.getObjectByName(firstRing.name) as Mesh
    const firstMat = firstRing.material as Material
    const secondMat = secondRing.material as Material
    expect(firstMat).not.toBe(secondMat)
    expect(firstMat.userData.__pascalCachedMaterial).toBeFalsy()
    const beforeOpacity = secondMat.opacity
    animateCabinetFlames(collectCabinetFlameObjects(first), 0.7, false)
    expect(secondMat.opacity).toBe(beforeOpacity)

    // In clay mode, if a flame mesh holds a cached joinery material, animating must not mutate it.
    const clayJoinery = createSurfaceRoleMaterial('joinery', 'clay')
    const joineryOpacityBefore = clayJoinery.opacity
    firstRing.material = clayJoinery
    animateCabinetFlames([firstRing], 1.2, false)
    expect(clayJoinery.opacity).toBe(joineryOpacityBefore)
  } finally {
    disposeObject3DResources(first)
    disposeObject3DResources(second)
  }
})

test('cabinet glass carries glazing surfaceRole, is non-occluder, and stays transparent in clay mode', () => {
  const node = CabinetModuleNode.parse({
    stack: [{ id: 'glass-doors', type: 'door', doorType: 'glass' }],
  })
  const result = buildPlainCabinetGeometry({ node, deps: {}, detail: 'high', depsVersion: 'test' })
  const glassParts = result.parts.filter((part) => part.metadata?.slotId === 'glass')
  expect(glassParts.length).toBeGreaterThan(0)
  for (const part of glassParts) {
    expect(part.surfaceRole).toBe('glazing')
    expect(part.occluder).toBe(false)
  }
  const clay = plainGeometryToObject3D(result, node.id, { textures: false, colorPreset: 'clay' })
  try {
    let checked = 0
    clay.traverse((obj) => {
      const mesh = obj as Mesh
      if (mesh.isMesh && mesh.userData.slotId === 'glass') {
        checked++
        expect(mesh.userData.surfaceRole).toBe('glazing')
        expect((mesh.material as Material).transparent).toBe(true)
      }
    })
    expect(checked).toBeGreaterThan(0)
  } finally {
    disposeObject3DResources(clay)
  }
})

test('closed handleless single-left and single-right doors have distinct geometryHash', () => {
  const left = CabinetModuleNode.parse({
    handleStyle: 'none',
    operationState: 0,
    stack: [{ id: 'door', type: 'door', doorType: 'single-left' }],
  })
  const right = CabinetModuleNode.parse({
    handleStyle: 'none',
    operationState: 0,
    stack: [{ id: 'door', type: 'door', doorType: 'single-right' }],
  })
  const leftResult = buildPlainCabinetGeometry({
    node: left,
    deps: {},
    detail: 'high',
    depsVersion: 'test',
  })
  const rightResult = buildPlainCabinetGeometry({
    node: right,
    deps: {},
    detail: 'high',
    depsVersion: 'test',
  })
  expect(leftResult.geometryHash).not.toBe(rightResult.geometryHash)
})
