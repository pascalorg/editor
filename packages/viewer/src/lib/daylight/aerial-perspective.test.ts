import { expect, test } from 'bun:test'
import { OrthographicCamera, Scene } from 'three'
import { uniform, vec3, vec4 } from 'three/tsl'
import { NodeMaterial, QuadMesh, WebGPURenderer, WGSLNodeBuilder } from 'three/webgpu'
import {
  aerialPerspective,
  DEFAULT_HEIGHT_FOG,
  daylightAerialPerspective,
} from './aerial-perspective'

test('the clipped exponential integral has the horizontal limit and matches midpoint quadrature', () => {
  const { density, scaleHeight, startDistance } = DEFAULT_HEIGHT_FOG
  function opticalDepth(y0: number, y1: number, distance: number) {
    if (distance <= startDistance) return 0
    const active = distance - startDistance
    const a = ((y1 - y0) * active) / (distance * scaleHeight)
    const start = y1 - a * scaleHeight
    return density * active * Math.exp(-start / scaleHeight) * (a === 0 ? 1 : -Math.expm1(-a) / a)
  }
  expect(opticalDepth(0, 0, 0)).toBe(0)
  expect(opticalDepth(5, 30, 45)).toBe(0)
  expect(opticalDepth(0, 0, 400)).toBeCloseTo(355 * density, 12)
  expect(opticalDepth(scaleHeight, scaleHeight, 400)).toBeCloseTo((355 * density) / Math.E, 12)
  for (const [from, to] of [
    [0, 100],
    [180, -3],
    [7, 7.000001],
    [25, 25],
  ] as const) {
    const n = 4096
    const step = (400 - startDistance) / n
    let integral = 0
    for (let i = 0; i < n; i++) {
      const t = (startDistance + (i + 0.5) * step) / 400
      integral += density * Math.exp(-(from + (to - from) * t) / scaleHeight) * step
    }
    expect(opticalDepth(from, to, 400)).toBeCloseTo(integral, 8)
  }
})

test('the aerial shader clips the segment and scatters without textures', () => {
  const renderer = new WebGPURenderer({
    canvas: { width: 8, height: 8, style: {} } as HTMLCanvasElement,
  })
  renderer.hasFeature = () => false
  Object.assign(renderer, { _bindings: { getSharedBindGroup: (group: unknown) => group } })
  const material = new NodeMaterial()
  material.fragmentNode = vec4(
    aerialPerspective(vec3(0.3, 0.1, 0.2), { density: uniform(0.002) }),
    1,
  )
  const builder = new WGSLNodeBuilder(new QuadMesh(material), renderer) as WGSLNodeBuilder & {
    build(): void
    scene: Scene
    fragmentShader: string
  }
  builder.scene = new Scene()
  builder.camera = new OrthographicCamera()
  builder.build()
  expect(builder.fragmentShader).not.toMatch(/: (sampler|texture_)/)
  expect(builder.fragmentShader).toContain('45.0')
  expect(builder.fragmentShader).toContain('0.025')
  expect(builder.fragmentShader).toContain('pow(')
  expect(builder.fragmentShader.match(/exp\(/g)?.length).toBeGreaterThanOrEqual(3)
  material.dispose()
})

test('viewer aerial scattering branches around indoor, clear-depth and near pixels before evaluating the sky', () => {
  const renderer = new WebGPURenderer({
    canvas: { width: 8, height: 8, style: {} } as HTMLCanvasElement,
  })
  renderer.hasFeature = () => false
  Object.assign(renderer, { _bindings: { getSharedBindGroup: (group: unknown) => group } })
  const material = new NodeMaterial()
  const camera = new OrthographicCamera()
  material.fragmentNode = vec4(
    daylightAerialPerspective(
      vec3(0.25),
      uniform(0.8),
      camera,
      uniform(1),
      vec3(0, 1, 0),
      (dir) => dir.abs(),
      uniform(2500),
    ),
    1,
  )
  const builder = new WGSLNodeBuilder(new QuadMesh(material), renderer) as WGSLNodeBuilder & {
    build(): void
    scene: Scene
    fragmentShader: string
  }
  builder.scene = new Scene()
  builder.camera = camera
  builder.build()
  const shader = builder.fragmentShader.slice(builder.fragmentShader.indexOf('@fragment'))
  const far = shader.indexOf('> 120.0')
  expect(far).toBeGreaterThan(0)
  expect(shader.slice(0, far)).toContain('> 0.0')
  expect(shader.slice(0, far)).toContain('>= 1.0')
  expect(shader.indexOf('exp(')).toBeGreaterThan(far)
  expect(shader).toContain('900.0')
  material.dispose()
})
