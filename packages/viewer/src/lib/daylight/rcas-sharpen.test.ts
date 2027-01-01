import { expect, test } from 'bun:test'
import { OrthographicCamera, Scene, Texture, Vector2 } from 'three'
import { passTexture, uniform, vec4 } from 'three/tsl'
import { NodeMaterial, PassNode, QuadMesh, WebGPURenderer, WGSLNodeBuilder } from 'three/webgpu'
import { rcasStrengthForScale } from '../../engine/dynamic-resolution'
import { rcasSharpen } from './rcas-sharpen'

test('native, nearly native and invalid ratios bypass RCAS and extreme scales stay bounded', () => {
  for (const scale of [Number.NaN, -1, 0, 0.999, 1, 2]) expect(rcasStrengthForScale(scale)).toBe(0)
  expect(rcasStrengthForScale(0.85)).toBeCloseTo(0.25)
  expect(rcasStrengthForScale(0.75)).toBeCloseTo(0.335)
  expect(rcasStrengthForScale(0.65)).toBeCloseTo(0.42)
  expect(rcasStrengthForScale(0.25)).toBe(0.42)
})

for (const guarded of [false, true]) {
  test(`the resolve keeps four distinct offset taps on its original texture and sampler (edge guard=${guarded})`, () => {
    const renderer = new WebGPURenderer({
      canvas: { width: 16, height: 16, style: {} } as HTMLCanvasElement,
    })
    renderer.hasFeature = () => false
    Object.assign(renderer, { _bindings: { getSharedBindGroup: (group: unknown) => group } })
    const scene = new Scene()
    const camera = new OrthographicCamera()
    const pass = new PassNode('color', scene, camera)
    // Use the same PassTextureNode subclass as TRAA. Its r187 clone drops both UV and LOD.
    const source = passTexture(pass, new Texture())
    const strength = uniform(0)
    const texel = uniform(new Vector2(1 / 12, 1 / 12))
    const material = new NodeMaterial()
    material.fragmentNode = vec4(
      rcasSharpen(
        source.rgb,
        source,
        texel,
        strength,
        undefined,
        guarded ? uniform(0.66) : undefined,
      ),
      1,
    )
    const quad = new QuadMesh(material)
    const builder = new WGSLNodeBuilder(quad, renderer) as WGSLNodeBuilder & {
      build(): void
      scene: Scene
      fragmentShader: string
    }
    builder.scene = scene
    builder.camera = camera
    builder.build()
    const shader = builder.fragmentShader
    expect(shader.match(/: sampler\b/g)).toHaveLength(1)
    expect(shader.match(/: texture_2d</g)).toHaveLength(1)
    expect(shader.match(/textureSample\(/g)).toHaveLength(1)
    const offsets = Array.from(shader.matchAll(/textureSampleLevel\((.+)\);/g), (match) => match[1])
    expect(offsets).toHaveLength(4)
    expect(new Set(offsets).size).toBe(4)
    expect(shader).toContain('if (')
    expect(shader.indexOf('if (')).toBeLessThan(shader.indexOf('textureSampleLevel('))
    expect(shader).toContain('smoothstep( 0.08, 0.2,')
    expect(shader.includes('smoothstep( 0.19, 0.48,')).toBe(guarded)
    if (guarded) expect(shader).toContain('mix(')
    const key = material.customProgramCacheKey()
    for (const scale of [0.85, 0.75, 0.65, 1]) {
      strength.value = rcasStrengthForScale(scale)
      texel.value.setScalar(1 / (16 * scale))
      expect(material.customProgramCacheKey()).toBe(key)
    }
    material.dispose()
    pass.dispose()
  })
}
