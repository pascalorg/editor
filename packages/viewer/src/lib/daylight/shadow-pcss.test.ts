import { expect, test } from 'bun:test'
import {
  BoxGeometry,
  DepthTexture,
  DirectionalLight,
  GreaterEqualCompare,
  Mesh,
  OrthographicCamera,
  PerspectiveCamera,
  Scene,
} from 'three'
import { context, vec3, vec4 } from 'three/tsl'
import { MeshPhysicalNodeMaterial, WebGPURenderer } from 'three/webgpu'
import { cpuPass } from './__tests__/node-cpu'
import { contactShadowFilter, setShadowMotionFactor, shadowNormalBias } from './shadow-pcss'

test('ortho bias follows the coarser world texel, zoom, and map resolution', () => {
  const camera = new OrthographicCamera(-12, 12, 8, -8)
  expect(shadowNormalBias(camera, 1024, 256)).toBeCloseTo(16 / 256)
  camera.zoom = 2
  camera.updateProjectionMatrix()
  expect(shadowNormalBias(camera, 2048, 512)).toBeCloseTo(8 / 512)
  expect(shadowNormalBias(camera, 8, 8)).toBe(0.08)
})

test('spot bias uses the projected footprint on the receiving floor', () => {
  const camera = new PerspectiveCamera(90, 2, 0.25, 16)
  expect(shadowNormalBias(camera, 1024, 1024, 3)).toBeCloseTo(12 / 1024)
  expect(shadowNormalBias(camera, 2048, 1024, 2)).toBeCloseTo(4 / 1024)
  camera.far = 2.5
  camera.updateProjectionMatrix()
  expect(shadowNormalBias(camera, 1024, 1024, 9)).toBeCloseTo(10 / 1024, 6)
})

test('backface PCSS guard respects independent coat normals and derivative-sensitive browsers', () => {
  const renderer = new WebGPURenderer({
    canvas: { width: 8, height: 8, style: {} } as HTMLCanvasElement,
  })
  renderer.hasFeature = () => false
  renderer.hasCompatibility = () => false
  Object.assign(renderer.backend, { renderer })
  Object.assign(renderer, { _bindings: { getSharedBindGroup: (group: unknown) => group } })
  const material = new MeshPhysicalNodeMaterial()
  const mesh = new Mesh(new BoxGeometry(), material)
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const build = (agent: string) => {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { userAgent: agent },
    })
    material.fragmentNode = vec4(
      vec3(
        contactShadowFilter({
          depthTexture: new DepthTexture(8, 8),
          shadow: new DirectionalLight().shadow,
          shadowCoord: vec3(0.5),
        }),
      ),
      1,
    )
    const builder = (renderer.backend as any).createNodeBuilder(mesh, renderer)
    builder.camera = new PerspectiveCamera()
    builder.scene = new Scene()
    builder.build()
    return builder.fragmentShader as string
  }
  try {
    expect(build('Chrome')).toContain('> -0.001')
    expect(build('Firefox')).not.toContain('> -0.001')
    expect(build('Deno')).not.toContain('> -0.001')
    material.clearcoat = 1
    material.normalNode = vec3(0, 0, 1)
    expect(build('Chrome')).not.toContain('> -0.001')

    // Directional sun-contact hook applies uniformly even on Firefox / clearcoat early paths
    const taggedBuild = (agent: string) => {
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: { userAgent: agent },
      })
      material.contextNode = context({
        getSunContact: (toLight: ReturnType<typeof vec3>) => toLight.y.clamp(0.15, 0.95),
      })
      material.fragmentNode = vec4(
        vec3(
          contactShadowFilter({
            depthTexture: new DepthTexture(8, 8),
            shadow: new DirectionalLight().shadow,
            shadowCoord: vec3(0.5),
          }),
        ),
        1,
      )
      const builder = (renderer.backend as any).createNodeBuilder(mesh, renderer)
      builder.camera = new PerspectiveCamera()
      builder.scene = new Scene()
      builder.build()
      return builder.fragmentShader as string
    }
    const firefoxContactShader = taggedBuild('Firefox')
    expect(firefoxContactShader).toContain('0.15')
    expect(firefoxContactShader).toContain('0.95')
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'navigator', descriptor)
    else Reflect.deleteProperty(globalThis, 'navigator')
  }
})

test('ground behind the far plane of the sun is lit, unless a caster stands before it', () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  // The guard for faces turned away reads a normal, which a full-screen pass has not.
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { userAgent: 'Firefox' },
  })
  const { shadow } = new DirectionalLight()
  Object.assign(shadow.camera, { near: 1, far: 61 })
  shadow.camera.updateProjectionMatrix()
  const depthTexture = new DepthTexture(8, 8)
  depthTexture.compareFunction = GreaterEqualCompare
  /** Light on a receiver `distance` metres from the sun's camera. Reversed: 1 is near, 0 is far. */
  const lit = (distance: number, stored: number) =>
    cpuPass(
      vec4(
        vec3(
          contactShadowFilter({
            depthTexture,
            shadow,
            shadowCoord: vec3(0.5, 0.5, (61 - distance) / 60),
          }),
        ),
        1,
      ),
      [8, 8],
      new Map([[depthTexture, { compare: (_, reference) => Number(reference >= stored) }]]),
      true,
    )(3, 4)[0]
  const empty = 0
  const casterAt31 = 0.5
  try {
    for (const moving of [0, 1]) {
      setShadowMotionFactor(moving)
      expect([20, 60, 62, 90].map((distance) => lit(distance, empty))).toEqual([1, 1, 1, 1])
      expect([20, 60, 62, 90].map((distance) => lit(distance, casterAt31))).toEqual([1, 0, 0, 0])
    }
  } finally {
    setShadowMotionFactor(0)
    if (descriptor) Object.defineProperty(globalThis, 'navigator', descriptor)
    else Reflect.deleteProperty(globalThis, 'navigator')
  }
})
