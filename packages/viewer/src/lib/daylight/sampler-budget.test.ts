import { expect, test } from 'bun:test'
import {
  BoxGeometry,
  CubeTexture,
  DirectionalLight,
  Mesh,
  PCFShadowMap,
  PerspectiveCamera,
  Scene,
  SpotLight,
  Texture,
} from 'three'
import { mrt, output, pmremTexture, texture, vec4 } from 'three/tsl'
import { LightsNode, MeshStandardNodeMaterial, WebGPURenderer } from 'three/webgpu'
import { applyPomFinish } from '../pbr-pom'
import { setExpAbFlagsForTests } from './exp-ab-flags'
import { IndirectAOScenePass } from './indirect-ao'
import { installDaylightMaterialHooks } from './material-hooks'
import { daylightRoomContext } from './room-context'
import { roomProbeBindings } from './room-pmrem'
import { daylightRooms } from './rooms'
import { setDaylightRenderer } from './runtime'
import {
  computeMaterialSamplerBudget,
  getMaxFragmentTextures,
  isConstrainedSamplerBackend,
  maxRoomShadowSpotsForRenderer,
  supportsUltra,
} from './sampler-budget'
import { contactShadowFilter } from './shadow-pcss'

test('Ultra asks for more textures than WebGPU promises, of the device and not of its adapter', () => {
  const device = (maxSampledTexturesPerShaderStage: number) => ({
    backend: { isWebGPUBackend: true, device: { limits: { maxSampledTexturesPerShaderStage } } },
  })
  expect([16, 19, 24, 32].map((limit) => supportsUltra(device(limit)))).toEqual([
    false,
    false,
    true,
    true,
  ])
  // Unknown is the promise.
  expect(supportsUltra({ backend: {} })).toBe(false)
})

test('uses the active backend limit even after WebGPU initialization falls back to WebGL', () => {
  const renderer = { backend: { isWebGLBackend: true, capabilities: { maxTextures: 16 } } }
  expect(isConstrainedSamplerBackend(renderer)).toBe(true)
  expect(maxRoomShadowSpotsForRenderer(renderer)).toBe(1)
  expect(computeMaterialSamplerBudget(renderer, 8)).toBe(8)
  expect(computeMaterialSamplerBudget(renderer, 17)).toBe(0)
  expect(computeMaterialSamplerBudget(renderer, -1)).toBe(16)
  const gl = {
    MAX_TEXTURE_IMAGE_UNITS: 0x8872,
    getParameter: (key: number) => (key === 0x8872 ? 24 : 0),
  }
  expect(getMaxFragmentTextures({ backend: { isWebGLBackend: true, gl } })).toBe(24)
  expect(
    getMaxFragmentTextures({ backend: { isWebGLBackend: true, state: { maxTextures: 20 } } }),
  ).toBe(20)
  expect(getMaxFragmentTextures({ backend: { isWebGLBackend: true } })).toBe(16)
  const gpu = {
    backend: {
      isWebGPUBackend: true,
      device: { limits: { maxSampledTexturesPerShaderStage: 32 } },
    },
  }
  expect(maxRoomShadowSpotsForRenderer(gpu)).toBe(3)
  expect(computeMaterialSamplerBudget(gpu, 11)).toBe(21)
  gpu.backend.device.limits.maxSampledTexturesPerShaderStage = 16
  expect(maxRoomShadowSpotsForRenderer(gpu)).toBe(1)
})

function buildBeauty(webgl: boolean, experimental: boolean, ultra = false) {
  installDaylightMaterialHooks()
  const renderer = new WebGPURenderer({
    canvas: { width: 16, height: 16, style: {} } as HTMLCanvasElement,
    forceWebGL: webgl,
  })
  // Build real r187 GLSL/WGSL in Bun, substituting only the absent device and extension queries.
  renderer.hasFeature = () => false
  renderer.hasCompatibility = () => false
  Object.assign(renderer.backend, {
    renderer,
    extensions: { has: () => false, get: () => null },
    ...(webgl
      ? { state: { maxTextures: 16 } }
      : { device: { limits: { maxSampledTexturesPerShaderStage: 32 } } }),
  })
  Object.assign(renderer, { _bindings: { getSharedBindGroup: (group: unknown) => group } })
  renderer.shadowMap.enabled = true
  renderer.shadowMap.type = PCFShadowMap
  const scene = new Scene()
  const camera = new PerspectiveCamera()
  const pass = new IndirectAOScenePass('color', scene, camera)
  const material = new MeshStandardNodeMaterial({
    map: new Texture(),
    normalMap: new Texture(),
    roughnessMap: new Texture(),
    metalnessMap: new Texture(),
    aoMap: new Texture(),
  })
  const height = new Texture()
  expect(applyPomFinish(material, height, 0.045)).toBe(true)
  const mesh = new Mesh(new BoxGeometry(), material)
  mesh.receiveShadow = true
  const lights = [new DirectionalLight(), new SpotLight(), new SpotLight(), new SpotLight()]
  const spots = maxRoomShadowSpotsForRenderer(renderer)
  for (const [index, light] of lights.entries()) {
    light.castShadow = index <= spots
    light.shadow.filterNode = contactShadowFilter
  }
  scene.add(mesh, ...lights)
  const cube = Object.assign(new CubeTexture(), { isPMREMTexture: true })
  cube.mipmaps = [
    { width: 256, height: 256 },
    { width: 128, height: 128 },
  ] as CubeTexture[]
  scene.environmentNode = pmremTexture(cube)
  setDaylightRenderer(renderer, true)
  setExpAbFlagsForTests({ bentNormal: experimental, contactShadows: experimental })
  // r187 caches a flip-Y uniform on the base TextureNode when compiling GLSL.
  // Give WebGL its own node over the same atlas so later WGSL builds stay independent.
  const { u } = daylightRooms.map
  const atlas = u.atlas
  try {
    if (webgl) u.atlas = texture(atlas.value).setUpdateMatrix(false)
    pass.contextNode = daylightRoomContext()
    pass.enableIndirectAO(undefined, { frameHistory: true })
    renderer.contextNode = pass.contextNode!
    if (ultra) renderer.setMRT(mrt({ output, reflection: vec4(0) }))
    const builder = (renderer.backend as any).createNodeBuilder(mesh, renderer)
    builder.scene = scene
    builder.camera = camera
    builder.environmentNode = scene.environmentNode
    builder.lightsNode = new LightsNode().setLights(lights)
    builder.build()
    const textures = builder.uniforms.fragment
      .filter((u: { type: string }) => /texture/i.test(u.type))
      .map((u: { node: { value: Texture } }) => u.node.value) as Texture[]
    expect(textures).toContain(daylightRooms.map.lut.forRenderer(renderer).node.value)
    expect(textures).toContain(daylightRooms.map.u.atlas.value)
    expect(textures).toContain(roomProbeBindings(renderer).samples.value)
    expect(textures).not.toContain(daylightRooms['u'].glow.value)
    return builder.fragmentShader as string
  } finally {
    u.atlas = atlas
    setExpAbFlagsForTests(null)
    setDaylightRenderer(renderer, false)
    pass.dispose()
    mesh.geometry.dispose()
    material.dispose()
  }
}

test('WebGL2 six-map daylight POM beauty leaves two fragment units free with either AO path', () => {
  for (const experimental of [false, true]) {
    const glsl = buildBeauty(true, experimental)
    const samplers = glsl.match(/uniform\s+(?:highp\s+)?[iu]?sampler\w+\s+\w+\s*;/g) ?? []
    expect(samplers).toHaveLength(14)
    expect(samplers.filter((line) => line.includes('sampler2DShadow'))).toHaveLength(2)
    expect(samplers.filter((line) => line.includes('sampler2DArray'))).toHaveLength(1)
    expect(samplers.filter((line) => line.includes('samplerCube'))).toHaveLength(1)
  }
})

test('WebGPU retains the 3D irradiance atlas and all four shadows with the unified table', () => {
  const wgsl = buildBeauty(false, false)
  expect(wgsl.match(/:\s*texture_\w+/g)).toHaveLength(17)
  expect(wgsl.match(/:\s*texture_depth_2d/g)).toHaveLength(4)
  expect(wgsl).toContain('texture_3d')
})

test('the highlights of exterior lamps on Ultra read the lamp table again and bind nothing', () => {
  const [high, ultra] = [false, true].map((tier) => buildBeauty(false, false, tier))
  for (const kind of [/:\s*texture_\w+/g, /:\s*sampler\w*/g])
    expect(ultra!.match(kind)!.length).toBe(high!.match(kind)!.length)
  const reads = (wgsl: string) => wgsl.match(/textureLoad\(/g)!.length
  // The cell, the index and four texels of a lamp.
  expect(reads(ultra!) - reads(high!)).toBe(6)
})
