import { describe, expect, test } from 'bun:test'
import {
  BufferGeometry,
  DirectionalLight,
  DoubleSide,
  Float32BufferAttribute,
  Mesh,
  PCFShadowMap,
  PerspectiveCamera,
  Scene,
} from 'three'
import { float } from 'three/tsl'
import { LightsNode, MeshStandardNodeMaterial, WebGPURenderer } from 'three/webgpu'
import { hedgeMaterial } from '../hedge/material'
import { lightThroughLeaves } from './leaf-material'

function leaf(): BufferGeometry {
  const geometry = new BufferGeometry()
  const set = (name: string, values: number[], size: number) =>
    geometry.setAttribute(name, new Float32BufferAttribute(values, size))
  set('position', [0, 0, 0, 1, 0, 0, 0, 1, 0], 3)
  set('normal', [0, 0, 1, 0, 0, 1, 0, 0, 1], 3)
  set('uv', [0, 0, 1, 0, 0, 1], 2)
  set('color', [1, 1, 1, 1, 1, 1, 1, 1, 1], 3)
  return geometry
}

/** Compiles the material as the viewport would, under one shadow-casting sun, without a device. */
function compile(material: MeshStandardNodeMaterial) {
  const renderer = new WebGPURenderer({
    canvas: { width: 16, height: 16, style: {}, addEventListener() {} } as never,
  })
  renderer.hasFeature = () => false
  renderer.hasCompatibility = () => false
  renderer.backend.capabilities.getUniformBufferLimit = () => 65536
  Object.assign(renderer, { _bindings: undefined })
  renderer.shadowMap.enabled = true
  renderer.shadowMap.type = PCFShadowMap
  const mesh = new Mesh(leaf(), material)
  mesh.receiveShadow = true
  const sun = new DirectionalLight()
  sun.castShadow = true
  const scene = new Scene().add(mesh, sun)
  const builder = renderer.backend.createNodeBuilder(mesh, renderer)
  builder.camera = new PerspectiveCamera()
  builder.scene = scene
  builder.clippingContext = null
  builder.lightsNode = new LightsNode().setLights([sun])
  builder.build()
  const fragment: string = builder.fragmentShader
  return {
    fragment,
    textures: fragment.match(/var\s+\w+\s*:\s*texture_\w+/g)?.length ?? 0,
    samplers: fragment.match(/var\s+\w+\s*:\s*sampler/g)?.length ?? 0,
  }
}

/** The lime a leaf turns sunlight into on its way through, as WGSL. */
const LIT_THROUGH = /vec3<f32>\( 1\.02, 1\.16, 0\.4 \)/

/** The same material before `lightThroughLeaves`: what the look cost a fragment without it. */
function opaqueTwin({ vertexColors, roughness, side }: MeshStandardNodeMaterial) {
  return new MeshStandardNodeMaterial({ vertexColors, roughness, side })
}

describe('light through leaves', () => {
  test('an ordinary standard material sends no light through', () => {
    const { fragment } = compile(new MeshStandardNodeMaterial({ side: DoubleSide }))
    expect(fragment).not.toMatch(LIT_THROUGH)
  })

  test('a hedge glows against the sun for no extra texture or sampler', () => {
    const material = hedgeMaterial()
    const lit = compile(material)
    const plain = compile(opaqueTwin(material))
    // Three's reflectance table and the sun's shadow map.
    expect(lit.textures).toBe(2)
    expect(lit.fragment).toMatch(LIT_THROUGH)
    expect([lit.textures, lit.samplers]).toEqual([plain.textures, plain.samplers])
  })

  test('leaves stay opaque standard materials, so they batch and write depth like any other', () => {
    const material = hedgeMaterial()
    expect(material.constructor).toBe(MeshStandardNodeMaterial)
    expect(material.transparent).toBe(false)
    expect(material.depthWrite).toBe(true)
  })

  test('a hedge could join a render bundle: it keeps the stock shadow position', () => {
    const material = hedgeMaterial()
    expect(material.alphaTest).toBe(0)
    expect(material.receivedShadowPositionNode).toBeNull()
  })

  test('the lighting model a renderer patches in later is the one that lights the leaf', () => {
    const material = new MeshStandardNodeMaterial({ side: DoubleSide })
    lightThroughLeaves(material, { thinness: float(1) })
    const prototype = MeshStandardNodeMaterial.prototype as unknown as {
      setupLightingModel: (builder: unknown) => unknown
    }
    const original = prototype.setupLightingModel
    let patched = 0
    prototype.setupLightingModel = function (builder) {
      patched++
      return original.call(this, builder)
    }
    try {
      expect(compile(material).fragment).toMatch(LIT_THROUGH)
    } finally {
      prototype.setupLightingModel = original
    }
    expect(patched).toBeGreaterThan(0)
  })
})
