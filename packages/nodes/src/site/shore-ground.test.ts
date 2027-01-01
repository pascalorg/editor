import { expect, test } from 'bun:test'
import { ENVIRONMENT_BIOMES } from '@pascal-app/core'
import { BoxGeometry, Mesh } from 'three'
import { MeshLambertNodeMaterial, MeshStandardNodeMaterial } from 'three/webgpu'
import { assertNoDerivsInIf, compileFragmentWgsl } from './__tests__/fragment-shader'
import { applyShoreGround, hasLandscape } from './shore-ground'

function shaderOf(
  material: MeshLambertNodeMaterial | MeshStandardNodeMaterial,
  options?: Parameters<typeof applyShoreGround>[1],
) {
  if (options) applyShoreGround(material, options)
  const geometry = new BoxGeometry(1, 1, 1)
  const shader = compileFragmentWgsl(new Mesh(geometry, material))
  geometry.dispose()
  material.dispose()
  return shader
}
const samplers = (shader: string) => (shader.match(/:\s*sampler\s*;/g) ?? []).length

test('only a site that says what lies round its lot has a landscape', () => {
  expect(hasLandscape({})).toBe(false)
  expect(hasLandscape({ environment: {} })).toBe(false)
  expect(hasLandscape({ environment: { surround: 'auto', biome: 'default', reliefM: 30 } })).toBe(
    false,
  )
  expect(hasLandscape({ water: { levelM: 0 } })).toBe(true)
  expect(hasLandscape({ environment: { surround: 'hills' } })).toBe(true)
  expect(hasLandscape({ environment: { biome: 'alpine' } })).toBe(true)
})

test('every climate and shore compiles, adds no sampler, and differentiates outside its branches', () => {
  const plain = samplers(shaderOf(new MeshStandardNodeMaterial()))
  const seen = new Set<string>()
  for (const biome of ENVIRONMENT_BIOMES) {
    for (const shoreStyle of ['cliff', 'beach'] as const) {
      const options = { biome, water: { levelM: 1.25, shoreStyle } }
      const material = new MeshStandardNodeMaterial()
      const shader = shaderOf(material, options)
      expect(material.userData.skipPrepassDetail).toBe(true)
      expect(samplers(shader)).toBe(plain)
      assertNoDerivsInIf(shader)
      seen.add(shader)
    }
  }
  // A tropical or a desert shore is a beach whatever its style; every other pair differs.
  expect(seen.size).toBe(ENVIRONMENT_BIOMES.length * 2 - 2)
})

test('solid shading takes the colours and leaves the normal alone', () => {
  const material = new MeshLambertNodeMaterial()
  applyShoreGround(material, { biome: 'temperate' })
  expect(material.colorNode).not.toBeNull()
  expect(material.normalNode).toBeNull()
  expect(shaderOf(material).length).toBeGreaterThan(100)
})
