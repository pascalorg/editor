import { expect, test } from 'bun:test'
import { createTerrainField, quantize, type SiteWater as Water } from '@pascal-app/core'
import { create } from '@react-three/test-renderer'
import { createElement } from 'react'
import { Color, DirectionalLight, Mesh, PerspectiveCamera, Scene, Vector3 } from 'three'
import { attribute, float } from 'three/tsl'
import { LightsNode, MeshPhysicalNodeMaterial, WebGPURenderer } from 'three/webgpu'
import { applyWaterOptics, CoastalWater } from './coastal-water'
import { buildSiteWaterGeometry, SiteWater } from './site-water'
import { buildTerrainSurroundGeometry, resolveWaterShore } from './terrain-surround'

const polygon: [number, number][] = [
  [-60, -60],
  [60, -60],
  [60, 60],
  [-60, 60],
]
/** The lot's ground sampled every metre from a height rule, on a ladder of `step` metres. */
function sculpt(step: number, height: (x: number, z: number) => number) {
  const field = createTerrainField({ origin: [-60, -60], spacing: 1, cols: 121, rows: 121, step })
  for (let j = 0; j < field.rows; j++)
    for (let i = 0; i < field.cols; i++)
      field.heights[j * field.cols + i] = quantize(field, height(i - 60, j - 60))
  return field
}
// The finest ladder a 3 m cone fits on: a sample is within 0.05 mm of the rule.
const field = sculpt(3 / 32600, (x, z) => Math.max(-3, 3 - Math.hypot(x, z) * 0.15))
const island = { levelM: 0, extent: 'island' } as const

test('sparse island bathymetry follows the actual shore, preserves the exact disc and faces up', () => {
  const shore = resolveWaterShore(field, polygon, island)
  const geometry = buildSiteWaterGeometry(shore, island, field, polygon, true, false)
  const depths = geometry.getAttribute('waterDepth')
  const pos = geometry.getAttribute('position')
  let dry = 0,
    shallows = 0,
    offshore = 0
  for (let i = 0; i < pos.count; i++) {
    const radius = Math.hypot(pos.getX(i), pos.getY(i))
    if (radius < 18) {
      expect(depths.getX(i)).toBe(0)
      dry++
    }
    if (radius > 21 && radius < 30) {
      expect(depths.getX(i)).toBeCloseTo(radius * 0.15 - 3, 4)
      shallows++
    }
    if (radius > 300) {
      expect(depths.getX(i)).toBeGreaterThan(10)
      offshore++
    }
  }
  expect(Math.min(dry, shallows, offshore)).toBeGreaterThan(0)
  const idx = geometry.index!.array
  let area = 0
  for (let i = 0; i < idx.length; i += 3) {
    const a = idx[i]!,
      b = idx[i + 1]!,
      c = idx[i + 2]!
    const twice =
      (pos.getX(b) - pos.getX(a)) * (pos.getY(c) - pos.getY(a)) -
      (pos.getX(c) - pos.getX(a)) * (pos.getY(b) - pos.getY(a))
    expect(twice).toBeGreaterThan(0)
    area += twice / 2
  }
  const exact = 32 * 6000 ** 2 * Math.sin(Math.PI / 32)
  expect(Math.abs(area / exact - 1)).toBeLessThan(1e-6)
  geometry.dispose()
})

test('at a vertical quay foam reaches the adjacent water while absorption keeps the full depth', () => {
  const quay = sculpt(0.01, (x) => (x <= 0 ? 1 : -6))
  const water = { levelM: 0, extent: 'coast', shoreDirection: 'east', shoreOffsetM: 0 } as const
  const shore = resolveWaterShore(quay, polygon, water)
  const geometry = buildSiteWaterGeometry(shore, water, quay, polygon, true, false)
  const p = geometry.getAttribute('position')
  const depth = geometry.getAttribute('waterDepth')
  const foam = geometry.getAttribute('breakerDepth')
  const samples = new Map<number, number>()
  for (let i = 0; i < p.count; i++) {
    if (Math.abs(p.getY(i)) < 1e-5 && p.getX(i) > 0 && p.getX(i) < 55) {
      expect(depth.getX(i)).toBe(6)
      samples.set(p.getX(i), foam.getX(i))
    }
  }
  expect(samples.get(2)).toBeLessThan(0.9)
  expect(samples.get(28)).toBe(6)
  geometry.dispose()
})

test('swash crosses zero at a sloping waterline between vertices without negative water depth', () => {
  const slope = (x: number) => (0.75 - x) * 0.12
  const beach = sculpt(0.0025, slope)
  const water = { levelM: 0, extent: 'coast', shoreDirection: 'east', shoreOffsetM: 0 } as const
  const shore = resolveWaterShore(beach, polygon, water)
  const geometry = buildSiteWaterGeometry(shore, water, beach, polygon, true, false)
  const pos = geometry.getAttribute('position')
  const depth = geometry.getAttribute('waterDepth')
  const foam = geometry.getAttribute('breakerDepth')
  const samples = new Map<number, number>()
  for (let i = 0; i < pos.count; i++) {
    if (Math.abs(pos.getY(i)) > 1e-5 || (pos.getX(i) !== 0 && pos.getX(i) !== 2)) continue
    samples.set(pos.getX(i), foam.getX(i))
    expect(depth.getX(i)).toBeCloseTo(Math.max(0, -slope(pos.getX(i))), 5)
  }
  expect(samples.size).toBe(2)
  const dry = samples.get(0)!
  const wet = samples.get(2)!
  expect((2 * -dry) / (wet - dry)).toBeCloseTo(0.75, 5)
  geometry.dispose()
})

test('custom bounded water keeps its own footprint, without an ocean depth grid', () => {
  const bounded: Water = {
    levelM: 1,
    extent: 'polygon',
    polygon: [
      [3, 5],
      [4, 5],
      [4, 9],
    ],
  }
  const geom = buildSiteWaterGeometry(
    resolveWaterShore(field, polygon, bounded),
    bounded,
    field,
    polygon,
    true,
    false,
  )
  expect(geom.index!.count).toBe(3)
  expect(geom.hasAttribute('waterDepth')).toBe(false)
  geom.dispose()
})

function fragmentShader(mesh: Mesh) {
  const renderer = new WebGPURenderer({
    canvas: { width: 8, height: 8, style: {} } as HTMLCanvasElement,
  })
  Object.assign(renderer, {
    hasFeature: () => false,
    _bindings: { getSharedBindGroup: (group: unknown) => group },
  })
  const scene = new Scene()
  const light = new DirectionalLight(0xffffff, 1)
  scene.add(light)
  // Three's backend exposes the shader builder at runtime only.
  const backend = renderer.backend as unknown as {
    createNodeBuilder(
      mesh: Mesh,
      renderer: WebGPURenderer,
    ): {
      camera: PerspectiveCamera
      scene: Scene
      lightsNode: LightsNode
      build(): void
      fragmentShader: string
    }
  }
  const builder = backend.createNodeBuilder(mesh, renderer)
  builder.camera = new PerspectiveCamera()
  builder.scene = scene
  builder.lightsNode = new LightsNode().setLights([light])
  builder.build()
  return builder.fragmentShader
}

test('sunlit water feathers contact, filters detail and scatters at crests without binding sky textures', () => {
  const shore = resolveWaterShore(field, polygon, island)
  const geometry = buildSiteWaterGeometry(shore, island, field, polygon, true, false)
  const atmosphere = {
    sunDirection: new Vector3(1, 0.5, 0).normalize(),
    sunColor: new Color('#fff0d9'),
    sunIntensity: 2.55,
    skyColor: new Color('#83bcf3'),
  }
  for (const detail of [false, true]) {
    const mat = new MeshPhysicalNodeMaterial({ transparent: true, opacity: 0.92 })
    const mask = float(1).greaterThan(0)
    mat.maskNode = mask
    applyWaterOptics(mat, {
      water: island,
      depth: attribute('waterDepth', 'float'),
      breakerDepth: attribute('breakerDepth', 'float'),
      atmosphere,
      detail,
      horizon: true,
    })
    expect(mat.positionNode).toBeNull()
    expect(mat.maskNode).toBe(mask)
    const shader = fragmentShader(new Mesh(geometry, mat))
    expect(shader.match(/:\s*sampler\s*;/g)).toHaveLength(1)
    expect(shader).toMatch(/DiffuseColor\.w = .*smoothstep\( 0\.0, 0\.65, .*0\.92/)
    expect(shader).toContain('crestScatter')
    expect(shader.includes('refract(')).toBe(detail)
    // The projected sun and swash may branch. Quad derivatives must be
    // computed in uniform control flow, including on the low detail path.
    let nesting = 0
    for (const line of shader.split('\n')) {
      if (/\b(fwidth|dpdx|dpdy)\(/.test(line)) expect(nesting).toBe(1)
      nesting += (line.match(/\{/g)?.length ?? 0) - (line.match(/\}/g)?.length ?? 0)
    }
    mat.dispose()
  }
  geometry.dispose()
})

test('mounted coastal and clipped oceans keep the standard BRDF sampler budget and use filtered moving waves', async () => {
  const water = { levelM: 0, extent: 'coast', shoreDirection: 'north' } as const
  const surround = buildTerrainSurroundGeometry(field, polygon, water)
  const previousRaf = globalThis.requestAnimationFrame
  const previousCancel = globalThis.cancelAnimationFrame
  globalThis.requestAnimationFrame = () => 0
  globalThis.cancelAnimationFrame = () => {}
  let root: Awaited<ReturnType<typeof create>> | undefined
  try {
    root = await create(
      createElement(
        'group',
        null,
        createElement(SiteWater, {
          water: { ...water, opacity: 0.92, shoreOffsetM: -12 },
          field,
          polygon,
          daylight: true,
          solid: false,
        }),
        createElement(SiteWater, { water, polygon, daylight: true, solid: false }),
        createElement(CoastalWater, { water, field, polygon, surround, solid: false }),
      ),
    )
    const meshes: Mesh[] = []
    root.scene.instance.traverse((object) => {
      if ((object as Mesh).isMesh) meshes.push(object as Mesh)
    })
    expect(meshes).toHaveLength(3)
    const samplers = meshes.map((mesh) => {
      const mat = mesh.material as MeshPhysicalNodeMaterial
      expect(mat).toBeInstanceOf(MeshPhysicalNodeMaterial)
      expect(mat.forceSinglePass).toBe(true)
      const shader = fragmentShader(mesh)
      expect(shader).toContain('fwidth(')
      expect(shader).toContain('cos(')
      expect(shader).toContain('exp(')
      expect(shader).not.toContain('textureSampleLevel(')
      return shader.match(/:\s*sampler\s*;/g)?.length
    })
    // One shared PBR BRDF LUT. The baked coastal path adds its depth map, a clipped sheet over
    // sculpted ground the map of where that ground hides it, and one over flat ground nothing.
    expect(samplers).toEqual([2, 1, 2])
  } finally {
    await root?.unmount()
    globalThis.requestAnimationFrame = previousRaf
    globalThis.cancelAnimationFrame = previousCancel
    surround?.dispose()
  }
})
