import { afterEach, describe, expect, test } from 'bun:test'
import { float, normalMap, positionWorld, texture, time, uv, vec2, vec3, vec4 } from 'three/tsl'
import {
  DataTexture,
  DirectionalLight,
  LightsNode,
  LinearFilter,
  LinearMipmapLinearFilter,
  Mesh,
  MeshStandardNodeMaterial,
  PerspectiveCamera,
  PlaneGeometry,
  RepeatWrapping,
  Scene,
  WebGPURenderer,
  WGSLNodeBuilder,
} from 'three/webgpu'
import { setRainProgram } from '../daylight/weather-rain'
import {
  applyEdgeWear,
  applyMacroVariation,
  applyWetnessBand,
  createStochasticUvWeights,
  microDetailNormal,
  sampleStochasticHex,
} from './anti-tiling'
import { applyStochasticFinish, stochasticFinish } from './surface-finish'

function map() {
  const image = new DataTexture(new Uint8Array([128, 128, 255, 255]), 1, 1)
  image.minFilter = LinearMipmapLinearFilter
  image.magFilter = LinearFilter
  image.wrapS = image.wrapT = RepeatWrapping
  const node = texture(image)
  // The viewer also binds maps per object. Cloned samples must retain this identity.
  node.mergeable = false
  return node
}

function fragment(material: MeshStandardNodeMaterial) {
  const renderer = new WebGPURenderer({
    canvas: { width: 16, height: 16, style: {} } as HTMLCanvasElement,
  })
  renderer.hasFeature = () => false
  renderer.hasCompatibility = () => false
  Object.assign(renderer, { _bindings: { getSharedBindGroup: (group: unknown) => group } })
  const mesh = new Mesh(new PlaneGeometry(), material)
  const light = new DirectionalLight()
  const builder = new WGSLNodeBuilder(mesh, renderer) as WGSLNodeBuilder & {
    build(): void
    fragmentShader: string
  }
  Object.assign(builder, {
    camera: new PerspectiveCamera(),
    scene: new Scene().add(mesh, light),
    lightsNode: new LightsNode().setLights([light]),
  })
  builder.build()
  return builder.fragmentShader
}

function expectMapBudget(shader: string, count: number) {
  // Standard lighting contributes its own DFG lookup even on an untextured mesh.
  const baseline = fragment(new MeshStandardNodeMaterial())
  for (const pattern of [/: texture_2d</g, /: sampler\b/g]) {
    expect(shader.match(pattern)?.length).toBe((baseline.match(pattern)?.length ?? 0) + count)
  }
  expect(shader.match(/textureSample\(/g)).toEqual(baseline.match(/textureSample\(/g))
}

describe('stochastic sampling', () => {
  test('off leaves the original material sample and its UV transform intact', () => {
    const source = map()
    const plan = createStochasticUvWeights(uv(), { mode: 'off' })
    expect(plan).toBeNull()
    expect(sampleStochasticHex(source, plan)).toBe(source)
    expect(source.updateMatrix).toBe(true)
  })

  test('small surfaces skip the graph and full repeats opt in at the threshold', () => {
    expect(createStochasticUvWeights(uv(), { repeatSpan: 1.99 })).toBeNull()
    expect(createStochasticUvWeights(uv(), { repeatSpan: 2 })?.taps).toHaveLength(3)
  })

  test('invalid grid and fade denominators cannot enter the shader', () => {
    expect(() => createStochasticUvWeights(uv(), { farMeters: 0 })).toThrow(RangeError)
    expect(() =>
      createStochasticUvWeights(uv(), { tileInterior: { count: 0, firstCenter: 0 } }),
    ).toThrow(RangeError)
  })

  for (const mode of ['hex', 'fast'] as const) {
    test(`${mode} uses explicit gradients before divergence and one shared binding`, () => {
      const material = new MeshStandardNodeMaterial()
      const plan = createStochasticUvWeights(uv(), { mode })
      const source = map()
      material.colorNode = sampleStochasticHex(source, plan)
      const shader = fragment(material)
      const near = mode === 'hex' ? 3 : 2
      expect(plan?.taps).toHaveLength(near)
      expectMapBudget(shader, 1)
      // A single extra fallback tap executes only inside the far transition / far branch.
      expect(shader.match(/textureSampleGrad\(/g)).toHaveLength(near + 1)
      const firstTap = shader.indexOf('textureSampleGrad(')
      const branch = shader.lastIndexOf('if (', firstTap)
      expect(branch).toBeGreaterThan(0)
      expect(shader.slice(0, branch)).toContain('dpdx(')
      expect(shader.slice(0, branch)).toContain('dpdy(')
      const end = shader.indexOf('DiffuseColor =', firstTap)
      expect(end).toBeGreaterThan(firstTap)
      expect(shader.slice(branch, end)).not.toMatch(/dpd[xy]\(/)
      expect(shader.slice(branch, end).match(/if \(/g)).toHaveLength(2)
      expect(source.uvNode).toBeNull()
      expect(source.gradNode).toBeNull()
    })
  }

  test('pre-displacement gradients survive a discontinuous sample coordinate', () => {
    const dx = vec2(0.03125, 0)
    const dy = vec2(0, 0.015625)
    const plan = createStochasticUvWeights(uv().fract(), { gradients: [dx, dy] })
    const material = new MeshStandardNodeMaterial()
    material.colorNode = sampleStochasticHex(map(), plan)
    const shader = fragment(material)
    expect(shader).toContain('0.03125')
    expect(shader).toContain('0.015625')
    const color = shader.slice(shader.indexOf('@fragment'), shader.indexOf('DiffuseColor ='))
    expect(color).toContain('textureSampleGrad(')
    expect(color).not.toMatch(/dpd[xy]\(/)
  })

  test('fixed wetness and grain distances reach smoothstep as concrete floats', () => {
    const wet = applyWetnessBand(vec3(0.5), float(0.6), float(-1))
    const grain = microDetailNormal(positionWorld.xz, float(5.5))
    const material = new MeshStandardNodeMaterial()
    material.colorNode = vec4(wet.albedo.add(vec3(grain, 0)), 1)
    material.roughnessNode = wet.roughness
    const shader = fragment(material)
    expectMapBudget(shader, 0)
    expect(shader).toContain('smoothstep( 0.0, 0.55,')
    expect(shader).toContain('smoothstep( 3.0, 8.0,')
    expect(shader).not.toContain('smoothstep( 0.0, 0.55, -1.0 )')
    expect(shader).not.toContain('smoothstep( 3.0, 8.0, 5.5 )')
  })

  test('rotated stone, packed ORM, normal, grain, polish and wetness use just three maps', () => {
    const plan = createStochasticUvWeights(uv(), {
      rotation: 0.14,
      tileInterior: { count: 4, firstCenter: 0 },
    })
    const base = sampleStochasticHex(map(), plan)
    const orm = sampleStochasticHex(map(), plan)
    const normal = sampleStochasticHex(map(), plan, 'normal')
    const macro = applyMacroVariation(base.rgb, orm.g)
    const edge = applyEdgeWear(macro.albedo, macro.roughness, positionWorld.x)
    const wet = applyWetnessBand(edge.albedo, edge.roughness, positionWorld.y.sub(0.3), {
      seconds: time,
    })
    const offset = microDetailNormal(positionWorld.xz).add(wet.ripple)
    const material = new MeshStandardNodeMaterial()
    material.colorNode = vec4(wet.albedo, base.a)
    material.roughnessNode = wet.roughness
    material.metalnessNode = orm.b
    material.aoNode = orm.r
    material.normalNode = normalMap(vec3(normal.xy.add(offset.mul(0.5)), normal.z))
    const shader = fragment(material)
    expectMapBudget(shader, 3)
    expect(shader.match(/textureSampleGrad\(/g)).toHaveLength(12)
    expect(shader).toContain('cos(')
    expect(shader).toContain('fwidth(')
  })
})

describe('rain', () => {
  afterEach(() => {
    setRainProgram(false)
  })
  /** The shader a material draws with, after the finish the hooks give it. */
  const drawn = (material: MeshStandardNodeMaterial) => {
    const finish = stochasticFinish(material)
    const local = Object.create(material) as MeshStandardNodeMaterial
    if (finish) applyStochasticFinish(local, finish)
    return { key: finish?.key, shader: fragment(finish ? local : material) }
  }
  const stone = () => {
    const image = map().value as DataTexture
    image.repeat.set(4, 4)
    const material = new MeshStandardNodeMaterial({ map: image, name: 'stone' })
    material.userData.antiTiling = 'hex'
    return material
  }

  test('changes no key and no byte of a shader before it has rained, nor after it left', () => {
    for (const make of [() => new MeshStandardNodeMaterial(), stone]) {
      const material = make()
      const before = drawn(material)
      expect(before.key ?? '').not.toContain('rain')
      setRainProgram(true)
      const rainy = drawn(material)
      expect(rainy.key).toContain('rain')
      expect(rainy.shader).not.toBe(before.shader)
      setRainProgram(false)
      expect(drawn(material)).toEqual(before)
    }
  })

  test('falls on a surface with no finish of its own, and on top of the one it has', () => {
    setRainProgram(true)
    expect(stochasticFinish(new MeshStandardNodeMaterial())).toEqual({
      mode: 'off',
      wet: false,
      rain: 'rain:1',
      key: 'rain:1',
    })
    expect(stochasticFinish(new MeshStandardNodeMaterial({ transparent: true }))).toBeUndefined()
  })
})
