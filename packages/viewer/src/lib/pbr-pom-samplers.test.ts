import { expect, test } from 'bun:test'
import { Texture } from 'three'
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
