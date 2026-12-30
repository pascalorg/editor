import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  BoxGeometry,
  LessDepth,
  LessEqualDepth,
  type Material,
  Mesh,
  PerspectiveCamera,
  Scene,
} from 'three'
import { float, positionLocal } from 'three/tsl'
import {
  LightsNode,
  MeshStandardNodeMaterial,
  type Node,
  RenderTarget,
  WebGPURenderer,
} from 'three/webgpu'
import { installDepthCutTest } from './cut-by-depth'
import { installDaylightMaterialHooks } from './daylight/material-hooks'

type Loose = Record<string, any>

const { navigator: before } = globalThis
const browser = (features: string[]) =>
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { ...before, gpu: { wgslLanguageFeatures: new Set(features) } },
  })
beforeEach(() => void browser(['fragment_depth']))
afterEach(() => {
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: before })
})

/** The real r187 fragment program of a lit `material`; only the device is replaced. */
function program(
  material: MeshStandardNodeMaterial,
  {
    samples = 0,
    vendor = 'apple',
    engine = true,
    ...settings
  }: {
    samples?: number
    vendor?: string
    /** Whether the engine made the renderer: a thumbnail's or a preview's is its owner's. */
    engine?: boolean
    reversedDepthBuffer?: boolean
  } = {},
): string {
  installDaylightMaterialHooks()
  const renderer: Loose = new WebGPURenderer({
    canvas: { width: 16, height: 16, style: {} } as HTMLCanvasElement,
  })
  renderer.hasFeature = () => false
  renderer.hasCompatibility = () => false
  Object.assign(renderer.backend, {
    renderer,
    extensions: { has: () => false, get: () => null },
    device: { adapterInfo: { vendor }, limits: { maxSampledTexturesPerShaderStage: 32 } },
  })
  Object.assign(renderer, settings, {
    _bindings: { getSharedBindGroup: (group: unknown) => group },
  })
  if (engine) installDepthCutTest(renderer)
  renderer.setRenderTarget(new RenderTarget(16, 16, { samples }))
  const mesh = new Mesh(new BoxGeometry(), material)
  const builder = renderer.backend.createNodeBuilder(mesh, renderer)
  const lightsNode = new LightsNode().setLights([])
  Object.assign(builder, { scene: new Scene(), camera: new PerspectiveCamera(), lightsNode })
  builder.build()
  return builder.fragmentShader
}

const leaf = () => new MeshStandardNodeMaterial({ alphaTest: 0.4 })
/** What `wgsl` writes as depth, in order: [where it is cut, the depth there, the depth elsewhere]. */
const depthWrites = (wgsl: string) =>
  [
    ...wgsl.matchAll(
      /if \( (.+) \) \{\s+(\w+) = (.+);\s+\} else \{\s+\2 = (.+);\s+\}\s+output\.depth = \2;/g,
    ),
  ].map(([, cut, , far, kept]) => [cut, far, kept])

test('a lit cut-out is hidden by its depth, never discarded', () => {
  for (const [reversedDepthBuffer, far, away] of [
    [true, '0.0', 'less'],
    [false, '1.0', 'greater'],
  ] as const) {
    const wgsl = program(leaf(), { reversedDepthBuffer })
    expect(wgsl).not.toContain('discard')
    expect(depthWrites(wgsl)).toEqual([
      [expect.stringContaining('DiffuseColor.w <= object.'), far, 'fragCoord.z'],
    ])
    // Undeclared, it keeps the GPU from skipping what is hidden, and a lawn takes five times as long.
    expect(wgsl).toContain(`@builtin( frag_depth, ${away} ) depth : f32`)
  }
})

test('a mask and an alpha test both cut', () => {
  const material = leaf()
  material.maskNode = positionLocal.x.greaterThan(0) as unknown as Node<'bool'>
  const wgsl = program(material)
  expect(wgsl).not.toContain('discard')
  expect(depthWrites(wgsl)).toEqual([
    [expect.stringContaining('positionLocal.x > 0.0'), '1.0', 'fragCoord.z'],
    // What the mask took stays cut.
    [expect.stringContaining('DiffuseColor.w <= object.'), '1.0', 'output.depth'],
  ])
})

test('a surface that cuts nothing writes no depth', () => {
  expect(program(new MeshStandardNodeMaterial())).not.toContain('frag_depth')
})

test('a renderer without the strict test keeps the discard, beside one that has it', () => {
  // Both build the same material through the same global hooks.
  const material = leaf()
  material.maskNode = positionLocal.x.greaterThan(0) as unknown as Node<'bool'>
  const [viewport, thumbnail] = [program(material), program(material, { engine: false })]
  expect(viewport).toContain('frag_depth')
  expect(viewport).not.toContain('discard')
  expect(thumbnail).not.toContain('frag_depth')
  expect(thumbnail.match(/discard/g)).toHaveLength(2)
})

test('other GPUs, and a browser that cannot declare the depth, keep the discard', () => {
  const others = [program(leaf(), { vendor: 'nvidia' })]
  browser([])
  others.push(program(leaf()))
  for (const wgsl of others) {
    expect(wgsl).toContain('discard')
    expect(wgsl).not.toContain('frag_depth')
  }
})

test('a cut one depth cannot make is still discarded', () => {
  const offset = leaf()
  offset.polygonOffset = true
  const onTop = leaf()
  onTop.depthTest = false
  for (const wgsl of [program(offset), program(onTop), program(leaf(), { samples: 4 })]) {
    expect(wgsl).toContain('discard')
    expect(wgsl).not.toContain('frag_depth')
  }
})

test('only a program that cuts by depth gets the strict test, and its material keeps its own', () => {
  const tested: number[] = []
  const backend = {
    isWebGPUBackend: true,
    createRenderPipeline({ material }: { material: Material }) {
      tested.push(material.depthFunc)
    },
  }
  installDepthCutTest({ backend })
  const material = leaf()
  const build = (code: string) =>
    backend.createRenderPipeline({ material, pipeline: { fragmentProgram: { code } } } as never)
  build(program(material))
  build(program(new MeshStandardNodeMaterial()))
  const ownDepth = leaf()
  ownDepth.depthNode = float(0.5)
  expect(program(ownDepth)).toContain('frag_depth')
  build(program(ownDepth))
  expect(tested).toEqual([LessDepth, LessEqualDepth, LessEqualDepth])
  expect(material.depthFunc).toBe(LessEqualDepth)
})
