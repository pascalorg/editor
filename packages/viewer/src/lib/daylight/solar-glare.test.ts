import { describe, expect, test } from 'bun:test'
import { type Camera, Color, OrthographicCamera, PerspectiveCamera, Vector3, Vector4 } from 'three'
import { float, uniform, vec3, vec4 } from 'three/tsl'
import {
  DirectionalLight,
  LightsNode,
  NodeMaterial,
  PassNode,
  QuadMesh,
  Scene,
  WebGPURenderer,
  WGSLNodeBuilder,
} from 'three/webgpu'
import { cpuPass } from './__tests__/node-cpu'
import type { CpuTexture } from './__tests__/wgsl-cpu'
import { addGlare, type GlareSun, projectGlare, solarGlareNode, sunVisibility } from './solar-glare'

const WIDTH = 640
const HEIGHT = 360
const SCENE = 0.2
/** A low sun is orange and has lost some of its strength. */
const sunAt = (elevation: number): GlareSun => {
  const height = (elevation * Math.PI) / 180
  return {
    sunDirection: new Vector3(Math.cos(height), Math.sin(height), 0),
    sunColor: elevation < 20 ? new Color(1, 0.62, 0.32) : new Color(1, 0.96, 0.9),
    sunIntensity: elevation < 20 ? 2.4 : 3.4,
    elevation,
  }
}
function facing(sun: GlareSun, yaw = 0) {
  const camera = new PerspectiveCamera(50, WIDTH / HEIGHT, 0.1, 1000)
  camera.lookAt(sun.sunDirection)
  camera.rotateY((yaw * Math.PI) / 180)
  camera.updateMatrixWorld(true)
  return camera
}

type View = {
  sun?: GlareSun
  camera?: Camera
  cover?: number
  /** Where a surface stands in front of the sky, from its texel. */
  wall?: (x: number, y: number) => boolean
  reversed?: boolean
}
/** What the lens adds to a grey picture at an offset from the centre, in heights of the screen. */
function lens({ sun = sunAt(6), camera, cover = 0, wall = () => false, reversed }: View = {}) {
  const pass = new PassNode('color', new Scene(), new PerspectiveCamera())
  const place = uniform(projectGlare(camera ?? facing(sun), sun, cover, new Vector4()))
  const picture = addGlare({
    color: vec3(SCENE),
    sun: place,
    tint: uniform(new Vector3(...sun.sunColor.toArray())),
    visibility: sunVisibility(pass.getTextureNode('depth'), place),
    exposureInverse: float(1),
  })
  const [surface, sky] = reversed ? [0.01, 0] : [0.99, 1]
  const depth: CpuTexture = {
    size: [WIDTH, HEIGHT],
    load: (([x, y]: number[]) => (wall(x!, y!) ? surface : sky)) as never,
  }
  const run = cpuPass(
    vec4(picture, 1),
    [WIDTH, HEIGHT],
    new Map([[pass.getTexture('depth'), depth]]),
    reversed,
  )
  return (x: number, y: number) =>
    run(WIDTH / 2 + Math.round(x * HEIGHT), HEIGHT / 2 - Math.round(y * HEIGHT))
      .slice(0, 3)
      .map((v) => v - SCENE)
}
const sum = (rgb: number[]) => rgb.reduce((a, b) => a + b, 0) / 3
const polar = (radius: number, degrees: number) => {
  const angle = (degrees * Math.PI) / 180
  return [Math.cos(angle) * radius, Math.sin(angle) * radius] as const
}
/** Every tenth pixel or so of the frame, its corners included. */
const frame = Array.from({ length: 13 * 9 }, (_, i) => [
  ((i % 13) / 12 - 0.5) * (WIDTH / HEIGHT) * 0.99,
  (Math.floor(i / 13) / 8 - 0.5) * 0.99,
])

describe('a sun in the open', () => {
  const glare = lens()

  test('veils the picture in warm light that falls off smoothly and never grows', () => {
    const [r, g, b] = glare(0, 0)
    expect(r).toBeGreaterThan(g!)
    expect(g).toBeGreaterThan(b!)
    expect(sum([r!, g!, b!])).toBeGreaterThan(0.3)
    // Between two spikes, on the way out of the picture.
    const fall = [0.03, 0.06, 0.1, 0.16, 0.24].map((radius) => sum(glare(...polar(radius, 73))))
    for (let i = 1; i < fall.length; i++) expect(fall[i]).toBeLessThan(fall[i - 1]!)
    // Subtle: a corner of the picture keeps its contrast.
    expect(sum(glare(...polar(0.45, 73)))).toBeLessThan(0.02)
  })

  test('stars in the six directions of its blades, and only there', () => {
    // A spike is about a pixel wide here: its height is that of the brightest pixel across it.
    const at = (degrees: number) => {
      const [x, y] = polar(0.08, degrees)
      const near = [-1, 0, 1].flatMap((i) => [-1, 0, 1].map((j) => [i / HEIGHT, j / HEIGHT]))
      return Math.max(...near.map(([dx, dy]) => sum(glare(x + dx!, y + dy!))))
    }
    const between = at(73)
    for (let k = 0; k < 6; k++) {
      expect(at(43 + k * 60)).toBeGreaterThan(between * 1.35)
      expect(at(73 + k * 60)).toBeLessThan(between * 1.1)
    }
  })

  test('streaks along the horizon and rings when it is low, not when it is high', () => {
    const across = (view: (x: number, y: number) => number[]) =>
      view(0.3, 0).map((v, i) => v - view(0, 0.3)[i]!)
    const streak = across(glare)
    expect(Math.min(...streak)).toBeGreaterThan(0.005)
    // It turns from the warmth of the sun to the cyan of the coating.
    const far = glare(0.62, 0).map((v, i) => v - glare(0.62, 0.04)[i]!)
    expect(far[2]).toBeGreaterThan(far[0]!)
    // The ring rises over the veil on both its sides, and its inside is the blue one.
    const ring = [0.29, 0.328, 0.34, 0.352, 0.39].map((radius) => glare(...polar(radius, 73)))
    expect(sum(ring[2]!) - (sum(ring[0]!) + sum(ring[4]!)) / 2).toBeGreaterThan(0.003)
    expect(ring[1]![2]! / ring[1]![0]!).toBeGreaterThan(ring[3]![2]! / ring[3]![0]!)

    const noon = across(lens({ sun: sunAt(50) }))
    for (const channel of noon) expect(Math.abs(channel)).toBeLessThan(1e-3)
  })
})

describe('no sun to see', () => {
  const nothing = (view: View) => {
    const glare = lens(view)
    for (const [x, y] of frame) expect(glare(x!, y!)).toEqual([0, 0, 0])
    expect(glare(0, 0)).toEqual([0, 0, 0])
  }

  test('a wall or a ceiling in front of it leaves every pixel as it was', () => {
    nothing({ wall: () => true })
    nothing({ wall: () => true, reversed: true })
    // Sky all round, and a post that is just wide enough to hide the disc.
    nothing({ wall: (x) => Math.abs(x - WIDTH / 2) < 5 })
  })

  test('nor is there one at night, under a closed sky, behind the camera or out of the frame', () => {
    nothing({ sun: { ...sunAt(0.9), sunIntensity: 0.18 } })
    nothing({ sun: sunAt(-10) })
    nothing({ cover: 0.9 })
    nothing({ camera: facing(sunAt(6), 180) })
    nothing({ camera: facing(sunAt(6), 45) })
    const plan = new OrthographicCamera(-10, 10, 6, -6, 0.1, 100)
    plan.lookAt(sunAt(6).sunDirection)
    plan.updateMatrixWorld(true)
    const sun = new Vector4()
    expect(projectGlare(plan, sunAt(6), 0, sun).z).toBe(0)
  })

  test('a roof edge across the disc takes its share of the light', () => {
    const open = sum(lens()(0.1, 0.03))
    const half = sum(lens({ wall: (_, y) => y > HEIGHT / 2 })(0.1, 0.03))
    expect(half / open).toBeGreaterThan(0.4)
    expect(half / open).toBeLessThan(0.8)
    expect(sum(lens({ cover: 0.7 })(0.1, 0.03)) / open).toBeLessThan(0.5)
  })

  test('the reversed depth of the viewer sees the same open sky', () => {
    expect(lens({ reversed: true })(0.1, 0.03)).toEqual(lens()(0.1, 0.03))
  })
})

describe('in the post chain', () => {
  const options = (enabled: boolean) => ({
    color: vec3(SCENE),
    depth: new PassNode('color', new Scene(), new PerspectiveCamera()).getTextureNode('depth'),
    camera: facing(sunAt(6)),
    sun: sunAt(6),
    weatherCover: () => 0,
    exposureInverse: float(1),
    enabled,
  })

  test('below Ultra it is the very node it was given', () => {
    const given = options(false)
    expect(solarGlareNode(given)).toBe(given.color)
  })

  test('samples nothing, and asks the depth once per corner and never per pixel', () => {
    const renderer = new WebGPURenderer({
      canvas: { width: 8, height: 8, style: {} } as HTMLCanvasElement,
    })
    renderer.hasFeature = () => false
    Object.assign(renderer, { _bindings: { getSharedBindGroup: (group: unknown) => group } })
    const material = new NodeMaterial()
    material.fragmentNode = vec4(solarGlareNode(options(true)), 1)
    const builder = new WGSLNodeBuilder(new QuadMesh(material), renderer) as unknown as {
      build(): void
      vertexShader: string
      fragmentShader: string
    }
    Object.assign(builder, {
      scene: new Scene(),
      camera: new OrthographicCamera(),
      lightsNode: new LightsNode().setLights([new DirectionalLight()]),
    })
    builder.build()
    expect(builder.vertexShader.match(/textureLoad\(/g)).toHaveLength(9)
    expect(builder.vertexShader).toContain('texture_depth_2d')
    expect(builder.fragmentShader).not.toMatch(/textureLoad|textureSample|: texture_|: sampler/)
  })
})
