import { expect, test } from 'bun:test'
import { AmbientLight, BoxGeometry, Mesh, PerspectiveCamera, RenderTarget, Scene } from 'three'
import { float, mrt, output } from 'three/tsl'
import { MeshPhysicalNodeMaterial, WebGPURenderer, WGSLNodeBuilder } from 'three/webgpu'
import { compileWgsl } from './__tests__/wgsl-cpu'
import { daylightDetailAttachments, IndirectAOScenePass } from './indirect-ao'

function fragment(material: MeshPhysicalNodeMaterial) {
  const renderer = new WebGPURenderer({
    canvas: { width: 16, height: 16, style: {} } as HTMLCanvasElement,
  })
  renderer.hasFeature = () => false
  Object.assign(renderer, { _bindings: { getSharedBindGroup: (group: unknown) => group } })
  const scene = new Scene()
  const camera = new PerspectiveCamera()
  const pass = new IndirectAOScenePass('color', scene, camera)
  const target = new RenderTarget(16, 16, { count: 3 })
  ;['output', 'surface', 'reflection'].forEach((name, i) => {
    target.textures[i]!.name = name
  })
  renderer.setRenderTarget(target)
  renderer.setMRT(mrt({ output, ...daylightDetailAttachments(pass, undefined, float(1), true) }))
  const builder = new WGSLNodeBuilder(
    new Mesh(new BoxGeometry(), material),
    renderer,
  ) as WGSLNodeBuilder & { build(): void; fragmentShader: string }
  Object.assign(builder, {
    scene,
    camera,
    lightsNode: pass.lighting!.createNode([new AmbientLight()]),
  })
  builder.build()
  pass.dispose()
  return builder.fragmentShader
}

/** What the shader writes for the trace, computed from the material's shading properties. */
function attachments(shader: string, surface: Record<string, number>, specular: number) {
  const code = shader
    .split('output.m0 = Output;')[1]!
    .split('// result')[0]!
    .replaceAll(/vec(\d)<f32>/g, 'vec$1f')
    .replaceAll(/object\.nodeUniform\d+/g, '1.0')
    .replaceAll('output.', '')
  const names = [...new Set(code.match(/\b(nodeVar\d+|m\d)(?= = )/g))]
  const { write } = compileWgsl(`
    fn write(${Object.keys(surface).join(':f32, ')}:f32, SpecularColorBlended:vec3f,
             reflectionIndirectSpecular:vec3f) -> vec2f {
      ${names.map((name) => `var ${name} = 0.0;`).join('')}
      ${code}
      return vec2f(m1.y, m2.w);
    }`)
  const [f0, roughness] = write!(...Object.values(surface), Array(3).fill(specular), [0, 0, 0])
  return { f0, roughness }
}

const coated = fragment(new MeshPhysicalNodeMaterial({ clearcoat: 1 }))
const plain = fragment(new MeshPhysicalNodeMaterial())

test('glazed Zellige is traced as its glaze: smoother and brighter than its body', () => {
  const glaze = { Roughness: 0.14, Clearcoat: 1, ClearcoatRoughness: 0.06 }
  const { f0, roughness } = attachments(coated, glaze, 0.04)
  expect(roughness).toBeCloseTo(0.06)
  // The coat, plus the body mirrored through it.
  expect(f0).toBeCloseTo(0.04 + 0.96 * 0.04)

  const half = attachments(coated, { ...glaze, Clearcoat: 0.5 }, 0.04)
  expect(half.roughness).toBeCloseTo(0.1)
  expect(half.f0).toBeCloseTo(0.02 + 0.98 * 0.04)
})

test('a coat never lends its smoothness to the rough metal under it', () => {
  const lacquer = { Roughness: 0.6, Clearcoat: 1, ClearcoatRoughness: 0.05 }
  const { f0, roughness } = attachments(coated, lacquer, 0.9)
  expect(roughness).toBeCloseTo(0.05)
  expect(f0).toBeCloseTo(0.04)
  // Nor does a rough coat dull a polished body.
  const dull = attachments(coated, { Roughness: 0.1, Clearcoat: 1, ClearcoatRoughness: 0.5 }, 0.9)
  expect(dull.roughness).toBeCloseTo(0.1)
})

test('an uncoated material keeps its own roughness and F0, and compiles no coat', () => {
  expect(plain).not.toContain('Clearcoat')
  const { f0, roughness } = attachments(plain, { Roughness: 0.3 }, 0.04)
  expect(roughness).toBeCloseTo(0.3)
  expect(f0).toBeCloseTo(0.04)
})

test('a planar mirror, which draws its own reflection, is never traced', () => {
  const mirror = new MeshPhysicalNodeMaterial({ roughness: 0.02 })
  mirror.userData.isPlanarMirror = true
  expect(attachments(fragment(mirror), { Roughness: 0.05 }, 0.9).roughness).toBe(256)
})
