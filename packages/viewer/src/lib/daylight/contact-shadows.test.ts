import { expect, test } from 'bun:test'
import { OrthographicCamera, PerspectiveCamera, Scene, Vector3 } from 'three'
import { uniform } from 'three/tsl'
import {
  NodeMaterial,
  PassNode,
  QuadMesh,
  RedFormat,
  UnsignedByteType,
  WebGPURenderer,
  WGSLNodeBuilder,
} from 'three/webgpu'
import { buildFragment } from './__tests__/node-cpu'
import { createContactShadows } from './contact-shadows'

function fixture(forceWebGL = false, reversedDepthBuffer = false) {
  const renderer = new WebGPURenderer({
    canvas: { width: 32, height: 24, style: {} } as HTMLCanvasElement,
    forceWebGL,
    reversedDepthBuffer,
  })
  const camera = reversedDepthBuffer ? new OrthographicCamera() : new PerspectiveCamera()
  const scene = new Scene()
  const pass = new PassNode('color', scene, camera)
  const inputs = {
    ultra: true,
    renderer,
    camera,
    normal: pass.getTextureNode('normal'),
    depth: pass.getTextureNode('depth'),
    lightDirectionView: uniform(new Vector3(0, 1, 0)),
  }
  return { inputs, scene, pass }
}

test('no visibility target on WebGL fallback, lower tiers or a disabled key', () => {
  const gl = fixture(true)
  expect(createContactShadows(gl.inputs)).toBeNull()
  gl.pass.dispose()
  const { inputs, pass } = fixture()
  for (const disabled of [{ ultra: false }, { intensity: 0 }, { maxDistance: 0 }]) {
    expect(createContactShadows({ ...inputs, ...disabled })).toBeNull()
  }
  pass.dispose()
})

test('invalid metric or loop settings cannot produce unsafe shader constants', () => {
  const { inputs, pass } = fixture()
  for (const invalid of [
    { steps: 0 },
    { steps: 2.5 },
    { steps: 17 },
    { maxDistance: Infinity },
    { thickness: 0 },
    { thickness: Number.NaN },
    { intensity: 1.1 },
  ]) {
    expect(() => createContactShadows({ ...inputs, ...invalid })).toThrow(RangeError)
  }
  pass.dispose()
})

for (const reversed of [false, true]) {
  test(`one R8 pass guards sky and N·L before the loop (reversed=${reversed})`, () => {
    const { inputs, scene, pass } = fixture(false, reversed)
    const { renderer } = inputs
    renderer.hasFeature = () => false
    Object.assign(renderer, { _bindings: { getSharedBindGroup: (group: unknown) => group } })
    const contact = createContactShadows(
      reversed ? { ...inputs, steps: 3, thickness: 0.02 } : inputs,
    )!
    expect(contact.value.format).toBe(RedFormat)
    expect(contact.value.type).toBe(UnsignedByteType)
    expect(contact.renderTarget?.depthBuffer).toBe(false)
    const material = new NodeMaterial()
    material.fragmentNode = contact.node
    const builder = new WGSLNodeBuilder(new QuadMesh(material), renderer) as WGSLNodeBuilder & {
      build(): void
      scene: Scene
      fragmentShader: string
    }
    builder.scene = scene
    builder.camera = inputs.camera
    builder.build()
    const shader = builder.fragmentShader
    const loop = shader.indexOf('for (')
    const guard = shader.slice(shader.indexOf('@fragment'), loop)
    expect(guard).toContain(reversed ? '<= 0.0' : '>= 1.0')
    expect(guard).toContain('dot(')
    expect(shader.slice(loop)).toContain(reversed ? 'i < 3' : 'i < 6')
    expect(shader.slice(loop)).toContain(reversed ? '< 0.02' : '< 0.04')
    // Depth and normal of the receiver, nine depths for its plane, then one depth a step.
    expect(shader.match(/textureLoad\(/g)).toHaveLength(2 + 9 + 1)
    expect(shader).not.toContain('textureSample(')
    expect(shader).toContain('0.35')
    expect(shader).toContain('0.65')
    material.dispose()
    contact.dispose()
    pass.dispose()
  })
}

test('High shares the short R8 daylight trace and rejects a WebGL backend', () => {
  for (const gl of [false, true]) {
    const { inputs, pass } = fixture(gl)
    const trace = createContactShadows({ ...inputs, ultra: false, high: true, steps: 4 })
    expect(trace === null).toBe(gl)
    if (trace) {
      trace.setResolutionScale(0.5 * 0.75)
      expect(trace.getResolutionScale()).toBe(0.375)
      expect(trace.value.format).toBe(RedFormat)
      expect(buildFragment(trace.node).fragmentShader.match(/textureLoad\(/g)).toHaveLength(3)
      trace.dispose()
    }
    pass.dispose()
  }
})
