import { expect, test } from 'bun:test'
import { ClampToEdgeWrapping, RepeatWrapping, Texture } from 'three'
import { MeshStandardNodeMaterial, type NodeBuilder } from 'three/webgpu'
import { shareMaterialSamplers } from './pbr-pom'

const SLOTS = ['map', 'normalMap', 'roughnessMap', 'metalnessMap'] as const

test('shares the samplers of a material whose reference nodes hold the textures of another draw', () => {
  const material = new MeshStandardNodeMaterial()
  for (const slot of SLOTS) material[slot] = new Texture()
  // Three keeps one reference node per property for every material. What it holds here is what the
  // last draw left in it while the build waited.
  const nodes = SLOTS.map((property) => ({
    isMaterialReferenceNode: true,
    property,
    node: { isTextureNode: true, value: new Texture() },
  }))
  const object = nodes.map(({ node }, i) => ({
    isSampler: true,
    name: `t${i}_sampler`,
    textureNode: node,
  }))
  const builder = {
    material,
    renderer: { backend: { device: { limits: { maxSamplersPerShaderStage: 2 } } } },
    bindings: { fragment: { object } },
    nodes: new Set(nodes),
    shaderStage: 'fragment',
    isUnfilterable: () => false,
    fragmentShader: object.map(({ name }) => name).join(' '),
    buildCode() {},
  }
  shareMaterialSamplers(builder as unknown as NodeBuilder)
  builder.buildCode()
  expect(builder.bindings.fragment.object.map(({ name }) => name)).toEqual(['t0_sampler'])
  expect(new Set(builder.fragmentShader.split(' '))).toEqual(new Set(['t0_sampler']))
})

test('shares matching samplers for custom TSL texture nodes while skipping gather/compare textures', () => {
  const material = new MeshStandardNodeMaterial()
  const repeating = Array.from({ length: 12 }, () => {
    const tex = new Texture()
    tex.wrapS = RepeatWrapping
    tex.wrapT = RepeatWrapping
    return tex
  })
  const clamped = new Texture()
  clamped.wrapS = ClampToEdgeWrapping
  clamped.wrapT = ClampToEdgeWrapping
  const gathered = new Texture()
  gathered.wrapS = RepeatWrapping
  gathered.wrapT = RepeatWrapping
  const compared = new Texture()
  compared.wrapS = RepeatWrapping
  compared.wrapT = RepeatWrapping
  Object.assign(compared, { compareFunction: 515 }) // LessEqualCompare

  const object = [
    ...repeating.map((value, i) => ({
      isSampler: true,
      name: `ground${i}_sampler`,
      textureNode: { isTextureNode: true, value },
    })),
    {
      isSampler: true,
      name: 'blend_sampler',
      textureNode: { isTextureNode: true, value: clamped },
    },
    {
      isSampler: true,
      name: 'gather_sampler',
      textureNode: { isTextureNode: true, value: gathered, gatherNode: {} },
    },
    {
      isSampler: true,
      name: 'compare_sampler',
      textureNode: { isTextureNode: true, value: compared },
    },
  ]
  const builder = {
    material,
    renderer: { backend: { device: { limits: { maxSamplersPerShaderStage: 8 } } } },
    bindings: { fragment: { object } },
    nodes: new Set(),
    shaderStage: 'fragment',
    isUnfilterable: () => false,
    fragmentShader: object.map(({ name }) => name).join(' '),
    buildCode() {},
  }
  shareMaterialSamplers(builder as unknown as NodeBuilder)
  builder.buildCode()
  expect(builder.bindings.fragment.object.map(({ name }) => name)).toEqual([
    'ground0_sampler',
    'blend_sampler',
    'gather_sampler',
    'compare_sampler',
  ])
  const shaderTokens = builder.fragmentShader.split(' ')
  expect(shaderTokens.slice(0, 12).every((t) => t === 'ground0_sampler')).toBe(true)
  expect(shaderTokens.slice(12)).toEqual(['blend_sampler', 'gather_sampler', 'compare_sampler'])
})
