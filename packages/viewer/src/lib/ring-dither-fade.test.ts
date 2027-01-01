import { expect, test } from 'bun:test'
import {
  BoxGeometry,
  Mesh,
  PerspectiveCamera,
  Scene,
  SRGBColorSpace,
  Texture,
  Vector3,
  Vector4,
  WebGLCoordinateSystem,
  WebGPUCoordinateSystem,
} from 'three'
import { context, float, renderGroup } from 'three/tsl'
import {
  GLSLNodeBuilder,
  MeshPhysicalNodeMaterial,
  MeshStandardNodeMaterial,
  type Renderer,
  WGSLNodeBuilder,
} from 'three/webgpu'
import {
  applyRingDitherToMaterial,
  createRingDitherAlphaTestNode,
  setRingFadeFrameState,
} from './ring-dither-fade'

// r187 ships both builders, but its declarations omit build() and the outputs.
type Shader = {
  scene: Scene
  build(): void
  vertexShader: string
  fragmentShader: string
  uniforms: { fragment: { name: string; value: unknown; groupNode: unknown }[] }
}

function build(material: MeshStandardNodeMaterial, Builder = WGSLNodeBuilder) {
  const gpu = Builder === WGSLNodeBuilder
  const renderer = {
    backend: {
      isWebGPUBackend: gpu,
      extensions: new Set<string>(),
      has: () => false,
      hasFeature: () => true,
      utils: { getTextureSampleData: () => ({ primarySamples: 1 }) },
    },
    contextNode: context(),
    coordinateSystem: gpu ? WebGPUCoordinateSystem : WebGLCoordinateSystem,
    debug: { diagnostics: { keywords: false } },
    depth: true,
    getMRT: () => null,
    getRenderTarget: () => null,
    getOutputColorSpace: () => SRGBColorSpace,
    hasFeature: () => true,
    hasCompatibility: () => true,
    library: { fromMaterial: (m: unknown) => m },
    lighting: { getNode: () => null },
    outputColorSpace: SRGBColorSpace,
    samples: 1,
    shadowMap: { enabled: false },
    toneMapping: 0,
    _getEnvironmentNode: () => null,
  }
  const mesh = new Mesh(new BoxGeometry(), material)
  const builder = new Builder(mesh, renderer as unknown as Renderer) as WGSLNodeBuilder & Shader
  builder.scene = new Scene()
  builder.camera = new PerspectiveCamera()
  builder.build()
  return builder
}

test('the two tier bindings produce identical shader stages and add zero GLSL samplers', () => {
  for (const Builder of [WGSLNodeBuilder, GLSLNodeBuilder]) {
    const make = () => new MeshStandardNodeMaterial({ map: new Texture() })
    const plain = build(make(), Builder)
    const micro = make()
    const chair = make()
    expect(applyRingDitherToMaterial(micro, 'micro')).toBe(true)
    expect(applyRingDitherToMaterial(chair, 'furniture')).toBe(true)
    const a = build(micro, Builder)
    const b = build(chair, Builder)
    expect(a.vertexShader).toBe(b.vertexShader)
    expect(a.fragmentShader).toBe(b.fragmentShader)
    const fragment = a.fragmentShader
    expect(fragment).toContain('uRingCameraPos')
    expect(fragment).toContain('uRingFadeParams')
    expect(fragment).toContain('discard')
    expect(fragment).toContain('smoothstep')
    expect(fragment).toContain('^')
    const textures =
      Builder === GLSLNodeBuilder ? /uniform\s+(?:\w+\s+)?sampler\w+/g : /texture_2d</g
    expect(plain.fragmentShader.match(textures)).toHaveLength(1)
    expect(fragment.match(textures)).toHaveLength(1)
    const bare = new MeshPhysicalNodeMaterial()
    expect(applyRingDitherToMaterial(bare, 'furniture')).toBe(true)
    expect(build(bare, Builder).fragmentShader).not.toMatch(textures)
  }
})

test('100 frame changes only update shared vectors, leaving material versions and program keys intact', () => {
  const a = new MeshStandardNodeMaterial()
  const b = new MeshStandardNodeMaterial()
  const c = new MeshStandardNodeMaterial()
  applyRingDitherToMaterial(a, 'micro')
  applyRingDitherToMaterial(b, 'micro')
  applyRingDitherToMaterial(c, 'furniture')
  expect(a.alphaTestNode).toBe(createRingDitherAlphaTestNode('micro'))
  expect(a.alphaTestNode).toBe(b.alphaTestNode)
  expect(a.customProgramCacheKey()).toBe(b.customProgramCacheKey())
  const versions = [a.version, c.version]
  const keys = [a.customProgramCacheKey(), c.customProgramCacheKey()]
  const bindings = (material: MeshStandardNodeMaterial) => {
    const uniforms = build(material).uniforms.fragment
    const get = (name: string) => {
      const u = uniforms.find((entry) => entry.name === name)
      expect(u?.groupNode).toBe(renderGroup)
      return u?.value
    }
    return { camera: get('uRingCameraPos'), band: get('uRingFadeParams') }
  }
  const props = bindings(a)
  const chairs = bindings(c)
  expect(props.camera).toBe(chairs.camera)
  expect(props.band).toBe(bindings(b).band)
  expect(props.band).not.toBe(chairs.band)
  for (let i = 0; i < 100; i++) {
    const enabled = i % 9 !== 0
    const k = enabled ? 1 - (0.35 * i) / 99 : Infinity
    setRingFadeFrameState({
      cameraPos: [i, -i, i * 0.25],
      microStart: 13 * k,
      microEnd: 18 * k,
      furnitureStart: 38 * k,
      furnitureEnd: 45 * k,
      enabled,
    })
    expect(props.camera).toEqual(new Vector3(i, -i, i * 0.25))
    const expected = (start: number, end: number) =>
      enabled
        ? new Vector4(start * k, end * k, 1 / (end * k - start * k), 1)
        : new Vector4(0, 0, 0, 0)
    expect(props.band).toEqual(expected(13, 18))
    expect(chairs.band).toEqual(expected(38, 45))
    expect([a.version, c.version]).toEqual(versions)
    expect([a.customProgramCacheKey(), c.customProgramCacheKey()]).toEqual(keys)
  }
})

test('a shadow override skips world distance, viewport dither and both uniforms', () => {
  const shadow = Object.assign(new MeshStandardNodeMaterial(), { isShadowPassMaterial: true })
  shadow.alphaTestNode = createRingDitherAlphaTestNode('micro')
  for (const Builder of [WGSLNodeBuilder, GLSLNodeBuilder]) {
    const { fragmentShader } = build(shadow, Builder)
    expect(fragmentShader).not.toMatch(/uRing|smoothstep|\^/)
  }
})

test('opt-in is idempotent and preserves glazing, authored cutouts and existing graph owners', () => {
  for (const material of [
    new MeshStandardNodeMaterial({ transparent: true }),
    new MeshPhysicalNodeMaterial({ transmission: 1 }),
    new MeshStandardNodeMaterial({ userData: { isOpeningGlass: true } }),
    new MeshStandardNodeMaterial({ alphaTest: 0.5 }),
    new MeshStandardNodeMaterial({ alphaHash: true }),
    new MeshStandardNodeMaterial({ alphaToCoverage: true }),
  ]) {
    expect(applyRingDitherToMaterial(material, 'furniture')).toBe(false)
    expect(material.alphaTestNode).toBeNull()
  }
  const custom = new MeshPhysicalNodeMaterial()
  const authored = float(0.25)
  custom.alphaTestNode = authored
  expect(applyRingDitherToMaterial(custom, 'micro')).toBe(false)
  expect(custom.alphaTestNode).toBe(authored)
  const eligible = new MeshStandardNodeMaterial()
  expect(applyRingDitherToMaterial(eligible, 'micro')).toBe(true)
  expect(applyRingDitherToMaterial(eligible, 'micro')).toBe(true)
  expect(applyRingDitherToMaterial(eligible, 'furniture')).toBe(false)
  expect(eligible.alphaTestNode).toBe(createRingDitherAlphaTestNode('micro'))
})
