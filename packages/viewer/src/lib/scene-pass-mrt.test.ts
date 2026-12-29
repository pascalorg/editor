import { expect, test } from 'bun:test'
import {
  AdditiveBlending,
  MaterialBlending,
  NoBlending,
  Object3D,
  PerspectiveCamera,
  Scene,
} from 'three'
import { diffuseColor, normalView, output, velocity } from 'three/tsl'
import {
  LightsNode,
  type MRTNode,
  type Node,
  PassNode,
  RenderTarget,
  WebGPURenderer,
} from 'three/webgpu'
import { createGlows } from '../systems/item-light/pooled-lights'
import { daylightDetailAttachments } from './daylight/indirect-ao'
import { LayerPassIndex } from './layer-pass'
import { LAMP_GLOW_LAYER, scenePassLayers } from './layers'
import {
  LampGlowPass,
  overwritesAttachments,
  sceneLightingMask,
  scenePassMrt,
} from './scene-pass-mrt'
import { packNormalToRGB } from './tsl-compat'

type Loose = Record<string, any>

test('the scene pass blends its material attachments as it does its colour', () => {
  const target = scenePassMrt({
    output,
    diffuseColor,
    normal: packNormalToRGB(normalView),
    lighting: sceneLightingMask(),
    bloomMask: sceneLightingMask(),
  })
  // A bare mrt() overwrites every attachment but `output` whatever a draw's alpha: a transparent
  // sprite then stamps its whole quad into the normals the ink reads.
  for (const name of ['output', 'diffuseColor', 'normal', 'lighting', 'bloomMask']) {
    expect(target.getBlendMode(name).blending).toBe(MaterialBlending)
  }
  expect(target.getBlendMode('depth').blending).toBe(NoBlending)
})

/** Builds the halo's real r187 program as each pass would draw it. */
function haloPrograms(settings: { reversedDepthBuffer?: boolean } = {}) {
  const renderer: Loose = new WebGPURenderer({
    canvas: { width: 16, height: 16, style: {} } as HTMLCanvasElement,
  })
  // Real r187 WGSL in Bun: only the absent device and extension queries are replaced.
  renderer.hasFeature = () => false
  renderer.hasCompatibility = () => false
  Object.assign(renderer.backend, {
    renderer,
    extensions: { has: () => false, get: () => null },
    device: { limits: { maxSampledTexturesPerShaderStage: 32 } },
  })
  Object.assign(renderer, settings, {
    _bindings: { getSharedBindGroup: (group: unknown) => group },
  })
  const scene = new Scene()
  const camera = new PerspectiveCamera()
  const { sprite } = createGlows()
  scene.add(sprite)
  const beauty = new PassNode('color', scene, camera, { samples: 0 })
  const ultra = scenePassMrt({
    output,
    normal: packNormalToRGB(normalView),
    ...daylightDetailAttachments(beauty, normalView, sceneLightingMask().g, true),
    velocity: velocity as unknown as Node,
  })
  beauty.setMRT(ultra)
  for (const name of Object.keys(ultra.outputNodes)) beauty.getTexture(name)
  const glow = new LampGlowPass(new LayerPassIndex(scene, [LAMP_GLOW_LAYER]), beauty)
  const build = (
    target: RenderTarget,
    mrt: MRTNode | null = null,
    contextNode = renderer.contextNode,
  ) => {
    const previous = renderer.contextNode
    renderer.setRenderTarget(target)
    renderer.setMRT(mrt)
    renderer.contextNode = contextNode
    const builder = renderer.backend.createNodeBuilder(sprite, renderer)
    Object.assign(builder, { scene, camera, lightsNode: new LightsNode().setLights([]) })
    builder.build()
    renderer.contextNode = previous
    return { vertex: builder.vertexShader as string, fragment: builder.fragmentShader as string }
  }
  // As PassNode hands it to the renderer: merged into the renderer's own.
  const contextOf = (pass: PassNode) => (pass as unknown as Loose)._getContextNode(renderer)
  return { sprite, beauty, ultra, glow, build, contextOf }
}

/** Whether a built vertex shader leaves the quad where it is, or puts all of it on one clipped point. */
function isDrawn(vertex: string, inReflection = false): boolean {
  const written = vertex.match(/varyings\.builtinClipSpace = (.+);/)![1]!
  const clip = vertex.split(`let ${written} = `)[1]?.split(';')[0] ?? written
  // The weight of the place where it is comes last: 0, but in the capture of a reflection.
  if (/^mix\( vec4<f32>\( 0\.0, 0\.0, 2\.0, 1\.0 \), .+, render\.\w+ \)$/.test(clip))
    return inReflection
  expect(vertex).toMatch(/cameraProjectionMatrix \* (varyings\.)?v_positionView/)
  return true
}

test('a halo covers no pixel of a pass whose attachments it would overwrite', () => {
  const { sprite, beauty, ultra, build } = haloPrograms()
  expect(overwritesAttachments(ultra)).toBe(true)
  const { vertex, fragment } = build(beauty.renderTarget, ultra)

  // The defect: r187 reads the pass's MRT, not the material's, so these are replaced whatever the
  // alpha, and a sprite writes "not a receiver" (256) into the reflections. Only keeping the quad out helps.
  for (const name of ['reflection', 'surface', 'keyRG', 'velocity'])
    expect(ultra.getBlendMode(name).blending).toBe(NoBlending)
  expect(fragment).toContain('= 256.0;')
  expect(isDrawn(vertex)).toBe(false)
  // A reflection is drawn with the outputs of the view, and only its colour is read.
  expect(isDrawn(vertex, true)).toBe(true)

  // Where every attachment is blended (a capture, a mirror, a direct draw) it is drawn in place,
  // and adds 0 to all but the colour.
  const capture = scenePassMrt({
    output,
    diffuseColor,
    normal: packNormalToRGB(normalView),
    lighting: sceneLightingMask(),
  })
  expect(overwritesAttachments(capture)).toBe(false)
  expect(overwritesAttachments(null)).toBe(false)
  const target = new RenderTarget(4, 4, { count: 4 })
  Object.keys(capture.outputNodes).forEach((name, i) => {
    target.textures[i]!.name = name
  })
  const drawn = build(target, capture)
  expect(isDrawn(drawn.vertex)).toBe(true)
  expect(sprite.material.blending).toBe(AdditiveBlending)
  for (const i of [1, 2, 3])
    expect(drawn.fragment).toContain(`output.m${i} = vec4<f32>( 0.0, 0.0, 0.0, 0.0 );`)
  expect(isDrawn(build(new RenderTarget(4, 4)).vertex)).toBe(true)
})

test('the glow pass draws the halo into one colour target, behind what the scene drew', () => {
  const { sprite, glow, build, contextOf } = haloPrograms()
  expect(sprite.layers.test(glow.getLayers()!)).toBe(true)
  expect(sprite.layers.test(scenePassLayers())).toBe(true)
  expect(new Object3D().layers.test(glow.getLayers()!)).toBe(false)
  expect(glow.renderTarget.textures).toHaveLength(1)
  expect(glow.getMRT()).toBeNull()

  const { vertex, fragment } = build(glow.renderTarget, null, contextOf(glow))
  expect(isDrawn(vertex)).toBe(true)
  expect(fragment).toContain('output.m0 = Output;')
  expect(fragment).not.toContain('output.m1')
  expect(fragment).toContain('texture_depth_2d')
  const occlusion = (code: string) =>
    code.match(/if \( \( \( \w+\.z \/ \w+\.w \) ([<>]) \w+ \) \) \{\s+\w+ = 0\.0;/)?.[1]
  expect(occlusion(fragment)).toBe('>')
  const reversed = haloPrograms({ reversedDepthBuffer: true })
  const { glow: pass } = reversed
  expect(
    occlusion(reversed.build(pass.renderTarget, null, reversed.contextOf(pass)).fragment),
  ).toBe('<')
})

test('a halo fades out before its quad ends, with no step at any exposure', () => {
  const { fragment } = haloPrograms().build(new RenderTarget(4, 4))
  expect(fragment).not.toContain('discard')
  const line = (pattern: RegExp) => fragment.match(pattern)![1]!
  const falloff = line(/let nodeConst0 = (.+);/).replace(
    /length\( \( nodeVarying\d+ - vec2<f32>\( 0\.5 \) \) \)/,
    'r',
  )
  const alpha = line(/DiffuseColor\.w = \( DiffuseColor\.w \* (.+) \);/)
  const smoothstep = (a: number, b: number, x: number) => {
    const t = Math.min(1, Math.max(0, (x - a) / (b - a)))
    return t * t * (3 - 2 * t)
  }
  // The built expression itself, at `r` from the quad's centre; its nearest edge is at 0.5.
  const run = new Function('r', 'smoothstep', `const nodeConst0 = ${falloff}; return ${alpha}`)
  const at = (r: number): number => run(r, smoothstep)

  expect(at(0)).toBe(1)
  for (const r of [0.5, 0.6, Math.SQRT1_2]) expect(at(r)).toBe(0)
  // A halo 100 times display white on a 1000 px disc: under one 8-bit level per pixel at the rim.
  const pixel = 0.5 / 500
  for (let r = 0; r < 0.5; r += pixel) {
    const step = at(r) - at(r + pixel)
    expect(step).toBeGreaterThanOrEqual(0)
    if (r > 0.48) expect(step * 100).toBeLessThan(1 / 255)
  }
})
