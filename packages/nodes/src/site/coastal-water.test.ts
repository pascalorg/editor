import { expect, test } from 'bun:test'
import { createTerrainField } from '@pascal-app/core'
import { create } from '@react-three/test-renderer'
import { createElement } from 'react'
import { DirectionalLight, DoubleSide, type Mesh, PerspectiveCamera, Scene } from 'three'
import {
  LightsNode,
  MeshLambertNodeMaterial,
  type MeshPhysicalNodeMaterial,
  WebGPURenderer,
} from 'three/webgpu'
import { CoastalWater } from './coastal-water'
import { SiteWater } from './site-water'

const polygon: [number, number][] = [
  [-20, -20],
  [20, -20],
  [20, 20],
  [-20, 20],
]
const field = {
  ...createTerrainField({ origin: [-20, -20], spacing: 1, cols: 41, rows: 41 }),
  heights: new Int16Array(41 * 41),
  readHeightAt: (x: number, z: number) => Math.max(-8, 3 - Math.hypot(x, z) * 0.3),
}

test('both seas have an underside, which only an eye in the water is shown', async () => {
  const [request, cancel] = [globalThis.requestAnimationFrame, globalThis.cancelAnimationFrame]
  globalThis.requestAnimationFrame = () => 0
  globalThis.cancelAnimationFrame = () => {}
  const coast = { levelM: 0, extent: 'coast', shoreDirection: 'north' } as const
  const site = { water: { levelM: 0, extent: 'island' } as const, field, polygon, daylight: true }
  const root = await create(
    createElement(
      'group',
      null,
      createElement(SiteWater, { ...site, solid: false }),
      createElement(SiteWater, { ...site, solid: true }),
      createElement(CoastalWater, { water: coast, field, polygon, solid: false }),
      createElement(CoastalWater, { water: coast, field, polygon, solid: true }),
    ),
  )
  try {
    const sheets: Mesh[] = []
    root.scene.instance.traverse((object) => {
      if ((object as Mesh).isMesh) sheets.push(object as Mesh)
    })
    expect(sheets).toHaveLength(4)
    // In Solid neither is lit by more than Lambert.
    expect(sheets.map(({ material }) => material instanceof MeshLambertNodeMaterial)).toEqual([
      false,
      true,
      false,
      true,
    ])
    for (const mesh of sheets) {
      const material = mesh.material as MeshPhysicalNodeMaterial
      expect(material.side).toBe(DoubleSide)
      const shader = fragmentShader(mesh)
      // Wet or facing up, or else thrown away.
      const [, dive] = shader.match(/!\s*isFront(?:Facing)?.*?(\w+\.\w+) > 0\.0/) ?? []
      expect(dive).toBeDefined()
      expect(shader).toMatch(/discard;/)
    }
  } finally {
    await root.unmount()
    globalThis.requestAnimationFrame = request
    globalThis.cancelAnimationFrame = cancel
  }
})

function fragmentShader(mesh: Mesh) {
  const canvas = { width: 8, height: 8, style: {} } as HTMLCanvasElement
  const renderer = new WebGPURenderer({ canvas })
  Object.assign(renderer, {
    hasFeature: () => false,
    _bindings: { getSharedBindGroup: (group: unknown) => group },
  })
  // Three's backend exposes the shader builder at runtime only.
  const { createNodeBuilder } = renderer.backend as unknown as {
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
  const builder = createNodeBuilder.call(renderer.backend, mesh, renderer)
  const light = new DirectionalLight(0xffffff, 1)
  builder.camera = new PerspectiveCamera()
  builder.scene = new Scene().add(light)
  builder.lightsNode = new LightsNode().setLights([light])
  builder.build()
  return builder.fragmentShader
}
