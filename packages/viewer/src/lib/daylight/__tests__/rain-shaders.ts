import { Data3DTexture, Vector3 } from 'three'
import {
  DirectionalLight,
  LightsNode,
  type Mesh,
  PerspectiveCamera,
  Scene,
  WebGPURenderer,
  WGSLNodeBuilder,
} from 'three/webgpu'
import { setDaylightRenderer } from '../runtime'
import type { RainCover } from '../weather-rain'

type Shaders = {
  build(): void
  vertexShader: string
  fragmentShader: string
  context: object
  uniforms: { fragment: { type: string; node: { value: unknown } }[] }
}
/** The WGSL of a mesh, on a device with this many sampled textures. */
export function shaders(mesh: Mesh, textures = 48, daylight = false): Shaders {
  const canvas = { width: 16, height: 16, style: {} } as HTMLCanvasElement
  const renderer = new WebGPURenderer({ canvas })
  renderer.hasFeature = () => false
  renderer.hasCompatibility = () => false
  Object.assign(renderer.backend, {
    renderer,
    device: { limits: { maxSampledTexturesPerShaderStage: textures } },
  })
  Object.assign(renderer, { _bindings: { getSharedBindGroup: (group: unknown) => group } })
  setDaylightRenderer(renderer, daylight)
  const light = new DirectionalLight()
  const builder = new WGSLNodeBuilder(mesh, renderer) as unknown as Shaders
  Object.assign(builder, {
    camera: new PerspectiveCamera(),
    scene: new Scene().add(mesh, light),
    lightsNode: new LightsNode().setLights([light]),
  })
  builder.build()
  return builder
}

/** A distance field that says nothing: for what a program binds, not what it reads. */
export function coverField(): RainCover {
  const texture = new Data3DTexture(new Uint8Array(4), 1, 1, 1)
  return {
    ready: { value: 1 },
    cache0: { value: texture },
    cache1: { value: texture },
    centre0: { value: new Vector3() },
    centre1: { value: new Vector3() },
  } as unknown as RainCover
}
