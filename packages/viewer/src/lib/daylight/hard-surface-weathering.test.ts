import { afterEach, describe, expect, test } from 'bun:test'
import { BoxGeometry, BufferAttribute, Mesh, PerspectiveCamera, Scene, Texture } from 'three'
import { diffuseColor, Fn, float, metalness, renderGroup, roughness, vec4 } from 'three/tsl'
import {
  LightsNode,
  MeshPhysicalNodeMaterial,
  MeshStandardNodeMaterial,
  type NodeBuilder,
  WebGPURenderer,
} from 'three/webgpu'
import { markHighlight } from '../editor-highlight'
import { weatherHardSurface, weathersHardSurface } from './hard-surface-weathering'
import { installDaylightMaterialHooks } from './material-hooks'
import { daylightUniforms, setDaylightRenderer, setUltraWeathering } from './runtime'

type Loose = Record<string, any>
type Options = ConstructorParameters<typeof MeshStandardNodeMaterial>[0]

const standard = (options: Options = {}) => new MeshStandardNodeMaterial(options)

/** A box with the mask that `applyHardSurfaceWeathering` bakes, as a GLB brings it. */
function maskedBox(): BoxGeometry {
  const geometry = new BoxGeometry()
  const { count } = geometry.getAttribute('position')
  geometry.setAttribute('_weathering', new BufferAttribute(new Uint8Array(count * 4), 4, true))
  return geometry
}

/** Both stages that three.js emits for a material under the daylight look. */
function stagesOf(material: MeshStandardNodeMaterial, geometry = maskedBox()) {
  installDaylightMaterialHooks()
  const renderer = new WebGPURenderer({
    canvas: { width: 16, height: 16, style: {} } as HTMLCanvasElement,
  })
  renderer.hasFeature = () => false
  renderer.hasCompatibility = () => false
  Object.assign(renderer.backend, {
    renderer,
    device: { limits: { maxSampledTexturesPerShaderStage: 32 } },
  })
  Object.assign(renderer, { _bindings: { getSharedBindGroup: (group: unknown) => group } })
  setDaylightRenderer(renderer, true)
  try {
    const mesh = new Mesh(geometry, material)
    const builder = (renderer.backend as Loose).createNodeBuilder(mesh, renderer)
    Object.assign(builder, {
      scene: new Scene(),
      camera: new PerspectiveCamera(),
      lightsNode: new LightsNode().setLights([]),
    })
    builder.build()
    return { vertex: builder.vertexShader, fragment: builder.fragmentShader }
  } finally {
    setDaylightRenderer(renderer, false)
  }
}
const fragmentOf = (...args: Parameters<typeof stagesOf>) => stagesOf(...args).fragment

/** The weathering on its own, over a plain grey. */
function weatheringAlone(geometry = maskedBox(), weather = weatherHardSurface) {
  const material = standard()
  const surface = Object.assign(standard(), {
    roughnessNode: float(0.5),
    metalnessNode: float(0.3),
  })
  material.fragmentNode = Fn((_: unknown, builder: NodeBuilder) => {
    diffuseColor.assign(vec4(0.2, 0.2, 0.2, 1))
    roughness.assign(0.5)
    metalness.assign(0.3)
    weather(surface, builder)?.()
    return vec4(diffuseColor.rgb, roughness.add(metalness))
  })()
  return stagesOf(material, geometry)
}

const count = (code: string, pattern: RegExp) => code.match(pattern)?.length ?? 0

afterEach(() => {
  setUltraWeathering(true)
  daylightUniforms.ultraMicroTile.value = 0
  ;(daylightUniforms.ultraWeathering as Loose).update({})
})

describe('the shader', () => {
  test('binds no texture and no sampler', () => {
    const code = weatheringAlone().fragment
    expect(code).toContain('weatheringNoise')
    expect(code).not.toMatch(/texture/i)
    expect(code).not.toMatch(/sampler/i)
  })

  test('samples a mapped surface no more often than the plain look does', () => {
    const mapped = () =>
      standard({ map: new Texture(), roughnessMap: new Texture(), metalnessMap: new Texture() })
    const plain = fragmentOf(mapped(), new BoxGeometry())
    const aged = fragmentOf(mapped())
    expect(plain).not.toContain('weatheringNoise')
    expect(aged).toContain('weatheringNoise')
    for (const pattern of [/: sampler/g, /: texture_/g, /textureSample\w*\(/g])
      expect(count(aged, pattern)).toBe(count(plain, pattern))
  })

  test('leaves the shader of an unmasked surface as it is without the weathering', () => {
    const without = weatheringAlone(new BoxGeometry(), () => null)
    expect(weatheringAlone(new BoxGeometry())).toEqual(without)
    expect(weatheringAlone()).not.toEqual(without)
    for (const options of [{}, { map: new Texture() }, { metalness: 1, roughness: 0.2 }]) {
      const { vertex, fragment } = stagesOf(standard(options), new BoxGeometry())
      expect(vertex + fragment).not.toMatch(/weathering/i)
    }
  })

  // three.js turns WGSL's own uniformity check off, so no GPU error would tell of a derivative.
  test('takes no derivative', () => {
    expect(weatheringAlone().fragment).not.toMatch(/dpd[xy]|fwidth/)
  })

  test('at 0 leaves colour, roughness and metalness as they were', () => {
    const main = weatheringAlone().fragment.split('@fragment')[1]!
    const branch = main.search(/if \( \( \w+ > 0\.001 \) \)/)
    expect(branch).toBeGreaterThan(0)
    let end = main.indexOf('{', branch)
    for (let depth = 0; ; end++) {
      if (main[end] === '{') depth++
      if (main[end] === '}' && --depth === 0) break
    }
    const [before, inside, after] = [
      main.slice(0, branch),
      main.slice(branch, end),
      main.slice(end),
    ]
    // The colour is written once by the fixture and once inside the branch.
    expect(count(before, /DiffuseColor\s*=/g)).toBe(1)
    expect(count(inside, /DiffuseColor\s*=/g)).toBe(1)
    expect(count(after, /DiffuseColor\s*=/g)).toBe(0)
    // The two steps added after it start at 0 and are only written inside.
    const step = /Roughness = clamp\( \( Roughness \+ (\w+) \), min\( Roughness, 0\.09 \), 1\.0 \)/
    const share = /(\w+) = clamp\( \( \w+ \+ (\w+) \), 0\.0, 1\.0 \);[\s\S]*Metalness = \1;/
    for (const name of [after.match(step)?.[1], after.match(share)?.[2]]) {
      expect(name).toBeDefined()
      expect(before).toMatch(new RegExp(`${name} = 0\\.0;`))
      expect(count(inside, new RegExp(`${name} = `, 'g'))).toBe(1)
    }
  })
})

describe('the tier', () => {
  const read = () => {
    const uniform = daylightUniforms.ultraWeathering as Loose
    uniform.update({})
    return uniform.value
  }

  test('is 1 on Ultra, 0 below it, and turns off on its own between two frames', () => {
    expect(read()).toBe(0)
    daylightUniforms.ultraMicroTile.value = 1
    expect(read()).toBe(1)
    setUltraWeathering(false)
    expect(read()).toBe(0)
    expect(daylightUniforms.ultraMicroTile.value).toBe(1)
    setUltraWeathering(true)
    expect(read()).toBe(1)
  })

  test('is uploaded once per render, never per draw', () => {
    const uniform = daylightUniforms.ultraWeathering as Loose
    expect(uniform.groupNode).toBe(renderGroup)
    expect(uniform.updateType).toBe('render')
  })
})

test('glass, water, cut-outs, lamps and lacquered finishes never weather', () => {
  const flagged = (flag: string) => Object.assign(standard(), { userData: { [flag]: true } })
  const spared = {
    glass: flagged('isGlass'),
    water: flagged('isWaterReflector'),
    transparent: standard({ transparent: true, opacity: 0.5 }),
    foliage: standard({ alphaTest: 0.5 }),
    lamp: standard({ emissive: 0xffcc88 }),
    lacquer: new MeshPhysicalNodeMaterial({ clearcoat: 1 }),
  }
  for (const [name, material] of Object.entries(spared)) {
    expect([name, weathersHardSurface(material)]).toEqual([name, false])
    expect([name, fragmentOf(material).includes('weatheringNoise')]).toEqual([name, false])
  }
  // A console with a lit screen, and a surface under the pointer, are still hard surfaces.
  const screen = standard({ emissive: 0xffffff, emissiveMap: new Texture() })
  const hovered = markHighlight(standard({ emissive: 0x3366ff }))
  for (const material of [standard(), screen, hovered])
    expect(weathersHardSurface(material)).toBe(true)
})
