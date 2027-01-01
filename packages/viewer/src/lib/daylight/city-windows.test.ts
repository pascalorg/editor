import { afterEach, describe, expect, test } from 'bun:test'
import {
  BoxGeometry,
  BufferAttribute,
  type BufferGeometry,
  Color,
  Mesh,
  Scene,
  Vector3,
} from 'three'
import { velocity as motion, mrt, output, vec4 } from 'three/tsl'
import {
  LightsNode,
  MeshLambertNodeMaterial,
  type Node,
  NodeFrame,
  PerspectiveCamera,
  WebGPURenderer,
} from 'three/webgpu'
import { buildFragment, cpuNode } from './__tests__/node-cpu'
import { cityLight } from './city-facade'
import { schematicWindowLight } from './city-windows'
import { installDaylightMaterialHooks } from './material-hooks'
import { daylightUniforms, setActiveDaylightAtmosphere, setDaylightRenderer } from './runtime'
import { ultraDistantCityWindows } from './ultra-micro-tile'

const { ultraNightGlow, emitterExpInv, cameraOutside, ultraCloseLight } = daylightUniforms
const saved = [ultraNightGlow, emitterExpInv, cameraOutside].map((node) => node.value)
afterEach(() => {
  ;[ultraNightGlow.value, emitterExpInv.value, cameraOutside.value] = saved as [
    number,
    number,
    number,
  ]
})

const light = cpuNode({ bay: 'vec3', corner: 'vec3', footprint: 'float' }, (args) =>
  schematicWindowLight(args.bay, args.corner, args.footprint),
)
const sum = (rgb: number[]) => rgb[0]! + rgb[1]! + rgb[2]!
/** Light at the centre of every window of a tower wall, `footprint` bays to the pixel. */
function wall(footprint = 0.1, corner = [812.4, -3, -431.7]) {
  const windows: number[][] = []
  for (let storey = 1; storey < 11; storey++)
    for (let bay = 0; bay < 12; bay++)
      windows.push(light({ bay: [bay + 0.5, storey + 0.5, 1], corner, footprint }))
  return windows
}
const mean = (windows: number[][]) => windows.reduce((a, w) => a + sum(w) / 3, 0) / windows.length

/** What the canvas shows once the exposure `emitterExpInv` stands for has been applied. */
function displayed(outside: number, exposure: number) {
  ultraNightGlow.value = 1
  cameraOutside.value = outside
  emitterExpInv.value = 1 / exposure
  return wall().map((rgb) => rgb.map((c) => c * exposure))
}

describe('night windows of the schematic city', () => {
  test('are lit from the street and from inside a suite alike', () => {
    const street = displayed(1, 3.1)
    const suite = displayed(0, 1.4)
    for (const view of [street, suite]) {
      const lit = view.filter((rgb) => sum(rgb) > 0)
      expect(lit.length / view.length).toBeGreaterThan(0.15)
      expect(lit.length / view.length).toBeLessThan(0.55)
      // Mostly warm: more red than blue over the wall.
      expect(lit.reduce((a, [r]) => a + r!, 0)).toBeGreaterThan(
        1.4 * lit.reduce((a, rgb) => a + rgb[2]!, 0),
      )
      expect(Math.max(...lit.map((rgb) => Math.max(...rgb)))).toBeGreaterThan(0.5)
    }
    const gap = suite.flat().map((c, i) => Math.abs(c - street.flat()[i]!))
    expect(Math.max(...gap)).toBeLessThan(1e-10)
  })

  test('are exactly dark by day and below Ultra', () => {
    ultraNightGlow.value = 0
    emitterExpInv.value = 1
    expect(
      wall()
        .flat()
        .every((c) => c === 0),
    ).toBe(true)
  })

  test('leave the roof and the masonry between the panes dark', () => {
    ultraNightGlow.value = 1
    const corner = [812.4, 40, -431.7]
    for (const footprint of [0.05, 0.3, 2])
      expect(light({ bay: [3.5, 0, 1], corner, footprint })).toEqual([0, 0, 0])
    for (let bay = 0; bay < 20; bay++) {
      expect(sum(light({ bay: [bay, 4.5, 1], corner, footprint: 0.05 }))).toBe(0)
      expect(sum(light({ bay: [bay + 0.5, 4, 1], corner, footprint: 0.05 }))).toBe(0)
    }
  })

  test('keep glowing where a window is smaller than a pixel, without the day detail', () => {
    ultraNightGlow.value = 1
    emitterExpInv.value = 1
    // `bay.z` fades the day panes out between 400 and 1150 m. The city is lit beyond.
    const far = light({ bay: [0.5, 1.5, 0], corner: [2300, -3, 100], footprint: 0.3 })
    expect(far).toEqual(light({ bay: [0.5, 1.5, 1], corner: [2300, -3, 100], footprint: 0.3 }))
    let total = 0
    for (let i = 0; i < 24; i++) total += mean(wall(0.9, [1800 + i * 37.3, -3, -640 + i * 11.9]))
    expect(total / 24).toBeGreaterThan(0.03)
    expect(total / 24).toBeLessThan(0.15)
  })

  test('two walls do not repeat each other', () => {
    ultraNightGlow.value = 1
    const [a, b] = [wall(0.1, [812.4, -3, -431.7]), wall(0.1, [812.4, -3, -409.1])]
    expect(a.filter((rgb, i) => sum(rgb) > 0 !== sum(b[i]!) > 0).length).toBeGreaterThan(24)
  })

  test('the authored walls read the night, never where the camera stands', () => {
    const { uniforms } = buildFragment(vec4(ultraDistantCityWindows(), 1))
    const read = uniforms.fragment.map(({ node }) => node as unknown)
    expect(read).toContain(ultraNightGlow)
    expect(read).toContain(emitterExpInv)
    expect(read).not.toContain(cameraOutside)
  })
})

describe('the schematic city material', () => {
  function build(geometry: BufferGeometry, daylight = true, velocity = false) {
    installDaylightMaterialHooks()
    const canvas = { width: 16, height: 16, style: {} } as HTMLCanvasElement
    const renderer = new WebGPURenderer({ canvas })
    renderer.hasFeature = () => false
    Object.assign(renderer, { _bindings: { getSharedBindGroup: (group: unknown) => group } })
    setDaylightRenderer(renderer, daylight)
    const material = new MeshLambertNodeMaterial({ vertexColors: true, flatShading: true })
    const mesh = new Mesh(geometry, material)
    const builder = (
      renderer.backend as unknown as { createNodeBuilder(o: Mesh, r: WebGPURenderer): any }
    ).createNodeBuilder(mesh, renderer)
    Object.assign(builder, {
      camera: new PerspectiveCamera(),
      scene: new Scene(),
      lightsNode: new LightsNode().setLights([]),
    })
    if (velocity) renderer.setMRT(mrt({ output, velocity: motion }))
    builder.build()
    expect(material.emissiveNode).toBeNull()
    return builder as {
      updateNodes: Node[]
      vertexShader: string
      fragmentShader: string
      uniforms: Record<'vertex' | 'fragment', { name: string; node: Node }[]>
    }
  }
  const plain = () => {
    const geometry = new BoxGeometry()
    geometry.setAttribute('color', new BufferAttribute(new Float32Array(72), 3))
    return geometry
  }
  const city = () => {
    const geometry = plain()
    geometry.setAttribute('aFacade', new BufferAttribute(new Float32Array(72), 3))
    return geometry
  }

  test('gets its windows from the daylight look, one flat corner per wall, no sampler', () => {
    const { fragmentShader, uniforms } = build(city())
    expect(uniforms.fragment.map(({ node }) => node as unknown)).toContain(ultraNightGlow)
    expect(fragmentShader).toContain('@interpolate( flat )')
    expect(fragmentShader).not.toMatch(/: sampler|: texture_/)
  })

  test('takes the light of the day from the atmosphere as three.js draws it', () => {
    const source = {
      skyRadiance: (direction: Node) => direction,
      fogRadiance: (direction: Node) => direction,
      sunDirection: new Vector3(0, 1, 0),
      sunColor: new Color(1, 0.5, 0.25),
      sunIntensity: 2,
      skyColor: new Color(0.1, 0.2, 0.3),
      whiteBalance: new Vector3(0.5, 1, 2),
      fogStart: 300,
      fogEnd: 3000,
    }
    setActiveDaylightAtmosphere(source)
    try {
      const { updateNodes } = build(city())
      const frame = Object.assign(new NodeFrame(), { camera: new PerspectiveCamera(), renderId: 1 })
      for (const node of updateNodes)
        if (Object.values(cityLight).some((light) => light === node)) frame.updateNode(node)
      expect(cityLight.sun.value.toArray()).toEqual([2, 1, 0.5])
      expect(cityLight.sky.value.toArray()).toEqual([0.1, 0.2, 0.3])
      expect(cityLight.lamp.value.toArray()).toEqual([2, 1, 0.5])
      expect(cityLight.sunDirection.value.toArray()).toEqual([0, 1, 0])
    } finally {
      setActiveDaylightAtmosphere(null)
    }
  })

  test('raises the crowns of the towers in the Ultra look alone, in their velocity too', () => {
    const tower = city()
    for (const name of ['aPlan', 'aRise'])
      tower.setAttribute(name, new BufferAttribute(new Float32Array(96), 4))
    const { vertexShader, uniforms } = build(tower)
    const gate = uniforms.vertex.find(({ node }) => (node as unknown) === ultraCloseLight)!
    const rise = `( aRise.xyz * vec3<f32>( render.${gate.name} ) )`
    const moved = (shader: string, position: string) => {
      const [, by] = shader.match(new RegExp(`${position} = \\( ${position} \\+ (.+) \\);`))!
      return by!.startsWith('nodeConst') ? shader.match(new RegExp(`let ${by} = (.+);`))![1] : by
    }
    expect(moved(vertexShader, 'positionLocal')).toBe(rise)
    const moving = build(tower, true, true).vertexShader
    expect(moved(moving, 'positionPrevious')).toBe(moved(moving, 'positionLocal')!)
    expect(build(tower, false).vertexShader).not.toContain('aRise')
  })

  test('leaves every other Lambert material as it was', () => {
    const { vertexShader, fragmentShader } = build(plain())
    const untouched = build(plain(), false)
    expect(fragmentShader).toBe(untouched.fragmentShader)
    expect(vertexShader).toBe(untouched.vertexShader)
    // Without the daylight look the city keeps its own shader too.
    expect(build(city(), false).fragmentShader).not.toContain('@interpolate( flat )')
  })
})
