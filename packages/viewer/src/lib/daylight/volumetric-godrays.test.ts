import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import {
  Color,
  DepthTexture,
  DirectionalLight,
  Matrix4,
  OrthographicCamera,
  PerspectiveCamera,
  Scene,
  type Texture,
  Vector3,
  Vector4,
} from 'three'
import { float, uniform, vec3, vec4 } from 'three/tsl'
import { type Node, type NodeFrame, PassNode, RTTNode, type TextureNode } from 'three/webgpu'
import { buildFragment, cpuPass } from './__tests__/node-cpu'
import type { CpuTexture } from './__tests__/wgsl-cpu'
import { WEATHER_COVER } from './sky'
import { stainedGlass } from './stained-glass-cookie'
import { sunMaps } from './sun-shafts'
import {
  blurGodrays,
  GODRAY_REACH,
  type GodraySun,
  godrayPhase,
  godrayStrength,
  marchGodrays,
  setVolumetricGodraysEnabled,
  upsampleGodrays,
  volumetricGodrays,
  volumetricGodraysUniforms,
} from './volumetric-godrays'

const FULL: [number, number] = [64, 36]
const HALF: [number, number] = [32, 18]
const daySun = (over: Partial<GodraySun> = {}): GodraySun => ({
  sunDirection: new Vector3(1, 1, 0).normalize(),
  sunColor: new Color(1, 0.9, 0.7),
  sunIntensity: 4,
  elevation: 45,
  ...over,
})
afterEach(() => setVolumetricGodraysEnabled(true))

describe('strength', () => {
  test('is exactly 0 at night, without a sun and under a closed sky', () => {
    for (const elevation of [-40, 0, 2]) expect(godrayStrength(daySun({ elevation }), 0)).toBe(0)
    for (const sunIntensity of [-1, 0]) expect(godrayStrength(daySun({ sunIntensity }), 0)).toBe(0)
    for (const weather of ['overcast', 'rain', 'storm'] as const)
      expect(godrayStrength(daySun(), WEATHER_COVER[weather])).toBe(0)
  })

  test('is whole on a clear day, less under clouds, and grows from two degrees to eight', () => {
    expect(godrayStrength(daySun(), WEATHER_COVER.clear)).toBe(1)
    const cloudy = godrayStrength(daySun(), WEATHER_COVER.cloudy)
    expect(cloudy).toBeGreaterThan(0)
    expect(cloudy).toBeLessThan(0.5)
    const rise = [2, 3, 5, 7, 8].map((elevation) => godrayStrength(daySun({ elevation }), 0))
    expect(rise).toEqual([...rise].sort((a, b) => a - b))
    expect(rise.at(-1)).toBe(1)
  })
})

test('the air sends light to the side, and more of it towards the sun', () => {
  const at = (cosine: number) =>
    cpuPass(vec4(godrayPhase(float(cosine)), 0, 0, 1), [1, 1], new Map())(0, 0)[0]!
  expect(at(0)).toBeGreaterThan(0.6)
  expect(at(1)).toBeGreaterThan(at(0) * 2)
  // Bounded: a low sun in the frame makes no star of a beam that comes at the eye.
  expect(at(1)).toBeLessThan(at(0) * 3)
  expect(at(-1)).toBeGreaterThan(0.3)
  // Turned, not made: over all directions the mean is that of an even scatter.
  const mean = Array.from({ length: 400 }, (_, i) => at((i + 0.5) / 200 - 1)).reduce(
    (a, b) => a + b / 400,
    0,
  )
  expect(mean).toBeCloseTo(1, 2)
})

/** A depth texture outside a target has the samples of the renderer's backend, absent here. */
const inTarget = (texture: Texture) => Object.assign(texture, { renderTarget: { samples: 1 } })

type Box = [min: [number, number, number], max: [number, number, number]]
/** A flat roof four metres up, with one hole of 1.5 by 3 metres in it. */
const ROOF: Box[] = [
  [
    [-18, 4, -18],
    [-0.75, 4.2, 18],
  ],
  [
    [0.75, 4, -18],
    [18, 4.2, 18],
  ],
  [
    [-0.75, 4, -18],
    [0.75, 4.2, -9.5],
  ],
  [
    [-0.75, 4, -6.5],
    [0.75, 4.2, 18],
  ],
]

type View = {
  boxes?: Box[]
  sun?: Vector3
  yaw?: number
  wall?: number
  reversed?: boolean
  /** Tint and depth along the light of glass over the whole map. */
  glass?: number[]
}
/** The march on the CPU: a camera at head height that looks along -z at a wall, and the sun's map. */
function march({
  boxes = ROOF,
  sun = new Vector3(1, 1.5, 0).normalize(),
  yaw = 0,
  wall = 14,
  reversed = false,
  glass,
}: View = {}) {
  const camera = new PerspectiveCamera(50, FULL[0] / FULL[1], 0.1, 1000)
  if (reversed) Object.assign(camera, { _reversedDepth: true })
  camera.updateProjectionMatrix()
  // Under the hole, along the way of the light.
  camera.position.set(-1.6, 1.6, 0)
  camera.rotation.y = yaw
  camera.updateMatrixWorld(true)

  const light = new DirectionalLight()
  light.castShadow = true
  const lens = light.shadow.camera
  Object.assign(lens, { left: -20, right: 20, top: 20, bottom: -20, near: 1, far: 80 })
  if (reversed) Object.assign(lens, { _reversedDepth: true })
  lens.position.copy(sun).multiplyScalar(40)
  lens.lookAt(0, 0, 0)
  lens.updateProjectionMatrix()
  lens.updateMatrixWorld(true)
  const clip = new Matrix4().multiplyMatrices(lens.projectionMatrix, lens.matrixWorldInverse)
  const z = reversed ? 1 : 0.5
  light.shadow.matrix
    .set(0.5, 0, 0, 0.5, 0, 0.5, 0, 0.5, 0, 0, z, reversed ? 0 : 0.5, 0, 0, 0, 1)
    .multiply(clip)
  const drawn = new DepthTexture(400, 400)
  Object.assign(light.shadow, { map: { depthTexture: drawn, dispose() {} } })
  const scene = new Scene().add(light)
  const maps = sunMaps(scene)
  for (const map of [maps.near.map.value, drawn]) inTarget(map)
  expect(maps.follow()).toBe(true)

  const back = light.shadow.matrix.clone().invert()
  const caster = ([x, y]: number[]) => {
    const start = new Vector4((x! + 0.5) / 400, 1 - (y! + 0.5) / 400, reversed ? 1 : 0, 1)
    start.applyMatrix4(back)
    const from = start.toArray()
    const step = sun.toArray().map((v) => -v)
    let hit = Number.POSITIVE_INFINITY
    for (const [min, max] of boxes) {
      let t0 = 0
      let t1 = Number.POSITIVE_INFINITY
      for (let i = 0; i < 3; i++) {
        const d = step[i]! || 1e-9
        const [a, b] = [(min[i]! - from[i]!) / d, (max[i]! - from[i]!) / d]
        t0 = Math.max(t0, Math.min(a, b))
        t1 = Math.min(t1, Math.max(a, b))
      }
      if (t0 < t1) hit = Math.min(hit, t0)
    }
    if (hit === Number.POSITIVE_INFINITY) return [reversed ? 0 : 1]
    const p = new Vector3(...from.slice(0, 3).map((v, i) => v + step[i]! * hit))
    return [p.applyMatrix4(light.shadow.matrix).z]
  }
  const stained = stainedGlass(new Scene())
  const at = stained.nodes.matrix as unknown as { value: Matrix4 }
  at.value.copy(light.shadow.matrix)
  Object.assign(stained.nodes.ready, { value: glass ? 1 : 0 })
  const pass = new PassNode('color', new Scene(), camera)
  const depth = Number.isFinite(wall)
    ? new Vector3(0, 0, -wall).applyMatrix4(camera.projectionMatrix).z
    : reversed
      ? 0
      : 1
  const textures = new Map<Texture, CpuTexture>([
    [pass.getTexture('depth'), { size: FULL, load: (() => depth) as never }],
    [drawn, { size: [400, 400], load: ((at: number[]) => caster(at)[0]) as never }],
    [inTarget(stained.nodes.map.value), { size: [8, 8], load: () => glass ?? [0, 0, 0, 0] }],
  ])
  const node = marchGodrays({
    depth: pass.getTextureNode('depth'),
    inverse: uniform(camera.projectionMatrixInverse) as unknown as Node<'mat4'>,
    world: uniform(camera.matrixWorld) as unknown as Node<'mat4'>,
    toSun: uniform(sun) as unknown as Node<'vec3'>,
    near: maps.near,
    far: maps.far,
    stained: stained.nodes,
  })
  const run = cpuPass(node, HALF, textures, reversed)
  const sums = [0, 0, 0]
  // One tile holds every offset of the dither.
  for (let y = 8; y < 12; y++)
    for (let x = 14; x < 18; x++) {
      const pixel = run(x, y)
      for (const i of [0, 1, 2]) sums[i]! += pixel[i]! / 16
    }
  return { light: sums[0]!, rgb: sums, reach: run(16, 9)[3]! }
}

describe('the march through the sun’s own map', () => {
  for (const reversed of [false, true])
    test(`finds a shaft with the sun a right angle off the view, reversed depth ${reversed}`, () => {
      const { light, reach } = march({ reversed })
      expect(light).toBeGreaterThan(0.03)
      expect(reach).toBeCloseTo(14, 0)
      const closed: Box[] = [
        ...ROOF,
        [
          [-0.75, 4, -9.5],
          [0.75, 4.2, -6.5],
        ],
      ]
      expect(march({ reversed, boxes: closed }).light).toBe(0)
    })

  test('finds none beside it, nor before it', () => {
    expect(march({ yaw: 1.2 }).light).toBeLessThan(march().light * 0.02)
    expect(march({ wall: 4 }).light).toBe(0)
  })

  test('takes the colours of stained glass behind it only, and none from clear glass', () => {
    const plain = march().rgb
    expect(plain).toEqual([plain[0]!, plain[0]!, plain[0]!])
    expect(march({ glass: [1, 1, 1, 0] }).rgb).toEqual(plain)
    expect(march({ glass: [1, 0.2, 0, 1] }).rgb).toEqual(plain)
    const [r, g, b] = march({ glass: [1, 0.2, 0, 0] }).rgb
    expect(r).toBe(plain[0]!)
    expect(g! / r!).toBeGreaterThan(0.15)
    expect(g! / r!).toBeLessThan(0.3)
    expect(b).toBe(0)
  })

  test('fills the light of a wide rose with its colour, where clear glass leaves the air clear', () => {
    // A wall ahead of the sun with an opening thirteen metres across, seen from the side.
    const rose: Box[] = [
      [
        [-3, 0, -40],
        [18, 60, -13],
      ],
      [
        [-3, 0, 0],
        [18, 60, 20],
      ],
    ]
    const at = (glass?: number[]) =>
      march({ boxes: rose, sun: new Vector3(1, 0.2, 0).normalize(), glass })
    const clear = at()
    const ruby = at([1, 0.2, 0, 0])
    expect(at([1, 1, 1, 0]).rgb).toEqual(clear.rgb)
    expect(ruby.light).toBeGreaterThan(clear.light * 5)
    // As deep in colour as the glass, however far the way through it.
    expect(ruby.rgb[1]! / ruby.light).toBeCloseTo(0.2, 3)
    expect(ruby.rgb[2]).toBe(0)
    // Neither before the glass nor out of its map.
    expect(at([1, 0.2, 0, 1]).rgb).toEqual(clear.rgb)
  })

  test('leaves the open air clear, up to the sky', () => {
    expect(march({ boxes: [] }).light).toBe(0)
    const sky = march({ boxes: [], wall: Number.POSITIVE_INFINITY })
    expect(sky.light).toBe(0)
    expect(sky.reach).toBeCloseTo(GODRAY_REACH, 1)
    // The shadow of one house makes no dust: it lies on one side of the light only.
    const house: Box[] = [
      [
        [0.5, 0, -12],
        [12, 6, 4],
      ],
    ]
    expect(march({ boxes: house }).light).toBeLessThan(march().light * 0.2)
  })
})

/** The composite as the pipeline builds it, its two passes counted instead of drawn. */
function pipeline(
  sun: GodraySun,
  { cover = 0, exposure = 1, base = 0.2, shaft = [0.5, 0.25, 0.125] } = {},
) {
  const pass = new PassNode('color', new Scene(), new PerspectiveCamera())
  const light = new DirectionalLight()
  light.castShadow = true
  Object.assign(light.shadow, { map: { depthTexture: new DepthTexture(8, 8), dispose() {} } })
  const effects: { dispose(): void }[] = []
  const node = volumetricGodrays({
    color: vec3(base),
    beauty: pass,
    scene: new Scene().add(light),
    sun,
    weatherCover: () => cover,
    effects,
    enabled: true,
  })
  const [marched, low] = effects as unknown as [TextureNode, TextureNode]
  const frame = { updateBeforeNode() {}, renderer: { toneMappingExposure: exposure } }
  const draw = spyOn(RTTNode.prototype, 'updateBefore').mockImplementation(() => undefined)
  try {
    for (const effect of [low, marched]) effect.updateBefore(frame as unknown as NodeFrame)
    const picture = cpuPass(
      vec4(node, 1),
      FULL,
      new Map<Texture, CpuTexture>([
        [pass.getTexture('depth'), { size: FULL, load: (() => 1) as never }],
        [low.value, { size: HALF, load: () => [...shaft, GODRAY_REACH] }],
      ]),
    )(20, 20)
    return { drawn: draw.mock.calls.length, added: picture.slice(0, 3).map((v) => v - base) }
  } finally {
    draw.mockRestore()
    for (const effect of effects) effect.dispose()
  }
}

describe('the composite', () => {
  test('adds the sun’s own colour by day, and less to an eye used to the dark', () => {
    const { drawn, added } = pipeline(daySun(), { base: 0 })
    expect(drawn).toBe(2)
    expect(added[0]).toBeGreaterThan(0.1)
    // Each channel of the march, in the sun's own colour.
    expect(added[1]! / added[0]!).toBeCloseTo(0.9 / 2, 5)
    expect(added[2]! / added[0]!).toBeCloseTo(0.7 / 4, 5)
    const dim = pipeline(daySun(), { base: 0, exposure: 4 }).added[0]!
    expect(dim).toBeLessThan(added[0]!)
    expect(dim * 4).toBeGreaterThan(added[0]!)
  })

  test('a coloured shaft hides some of the stone behind it, and one without a colour none', () => {
    const over = (shaft: number[], base: number) => pipeline(daySun(), { shaft, base }).added
    const plain = [0.5, 0.5, 0.5]
    for (const [i, v] of over(plain, 0.4).entries()) expect(v).toBeCloseTo(over(plain, 0)[i]!, 6)
    const [red, green] = over([0.5, 0.1, 0], 0.4)
    expect(red).toBeCloseTo(over([0.5, 0.1, 0], 0)[0]! - 0.4 * 0.5 * 0.35, 6)
    expect(green).toBeLessThan(over([0.5, 0.1, 0], 0)[1]!)
    // Never all of it, however bright the shaft.
    const bright = [3, 0, 0]
    expect(over(bright, 0.4)[2]! + 0.4).toBeCloseTo(0.4 * 0.65, 6)
  })

  test('draws nothing and changes no pixel at night, without a sun, in a storm or turned off', () => {
    const none = { drawn: 0, added: [0, 0, 0] }
    expect(pipeline(daySun({ elevation: 2 }))).toEqual(none)
    expect(pipeline(daySun({ sunIntensity: 0 }))).toEqual(none)
    expect(pipeline(daySun(), { cover: WEATHER_COVER.storm })).toEqual(none)
    volumetricGodraysUniforms.strength.value = 0
    expect(pipeline(daySun())).toEqual(none)
  })

  test('is the picture itself where it is not enabled or the lens has no vanishing point', () => {
    const color = vec3(0.2)
    const effects: { dispose(): void }[] = []
    const rest = { color, scene: new Scene(), sun: daySun(), weatherCover: () => 0, effects }
    const lens = (camera: PerspectiveCamera | OrthographicCamera) =>
      new PassNode('color', new Scene(), camera)
    expect(
      volumetricGodrays({ ...rest, beauty: lens(new PerspectiveCamera()), enabled: false }),
    ).toBe(color)
    expect(
      volumetricGodrays({ ...rest, beauty: lens(new OrthographicCamera()), enabled: true }),
    ).toBe(color)
    expect(effects).toEqual([])
  })
})

test('a shaft behind a pillar stops at the pillar, in the blur and at full size', () => {
  const pass = new PassNode('color', new Scene(), new PerspectiveCamera(50, 16 / 9, 0.1, 100))
  const camera = pass.camera as PerspectiveCamera
  camera.updateProjectionMatrix()
  const depthAt = (metres: number) =>
    new Vector3(0, 0, -metres).applyMatrix4(camera.projectionMatrix).z * 0.5 + 0.5
  const webgpu = new Matrix4().set(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0.5, 0.5, 0, 0, 0, 1)
  const inverse = webgpu.multiply(camera.projectionMatrix).invert()
  const source = new PassNode('color', new Scene(), camera).getTextureNode()
  const pillar = (x: number, edge: number) => x < edge
  const low: CpuTexture = {
    size: HALF,
    load: ([x]) => (pillar(x!, 16) ? [0, 0, 0, 3] : [1, 0.5, 0.25, 20]),
  }
  const blurred = cpuPass(blurGodrays(source), HALF, new Map([[source.value, low]]))
  const colour = [1, 0.5, 0.25]
  for (const [i, whole] of colour.entries()) {
    expect(blurred(15, 9)[i]).toBeLessThan(0.001)
    expect(blurred(16, 9)[i]).toBeCloseTo(whole, 3)
  }
  const sight = {
    depth: pass.getTextureNode('depth'),
    inverse: uniform(inverse) as unknown as Node<'mat4'>,
  }
  const full = cpuPass(
    vec4(upsampleGodrays(source, sight), 1),
    FULL,
    new Map<Texture, CpuTexture>([
      [source.value, low],
      [
        pass.getTexture('depth'),
        { size: FULL, load: (([x]: number[]) => depthAt(pillar(x!, 32) ? 3 : 20)) as never },
      ],
    ]),
  )
  for (const [i, whole] of colour.entries()) {
    expect(full(31, 18)[i]).toBeLessThan(0.001)
    expect(full(32, 18)[i]).toBeCloseTo(whole, 3)
  }
})

test('the march loads every texel and samples none, each map in a binding of its own', () => {
  const pass = new PassNode('color', new Scene(), new PerspectiveCamera())
  const maps = sunMaps(new Scene())
  const stained = stainedGlass(new Scene()).nodes
  for (const { map } of [maps.near, maps.far, stained]) inTarget(map.value)
  for (const reversed of [false, true]) {
    const { fragmentShader } = buildFragment(
      marchGodrays({
        depth: pass.getTextureNode('depth'),
        inverse: uniform(new Matrix4()) as unknown as Node<'mat4'>,
        world: uniform(new Matrix4()) as unknown as Node<'mat4'>,
        toSun: vec3(0, 1, 0),
        near: maps.near,
        far: maps.far,
        stained,
      }),
      reversed,
    )
    expect(fragmentShader).not.toContain('textureSample')
    expect(fragmentShader).not.toContain(': sampler')
    expect(fragmentShader).not.toContain('mat3x3')
    expect(fragmentShader.match(/: texture_depth_2d;/g)).toHaveLength(3)
    expect(fragmentShader.match(/: texture_2d<f32>;/g)).toHaveLength(1)
  }
})
