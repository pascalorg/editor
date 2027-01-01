import { afterAll, beforeAll, describe, expect, mock, spyOn, test } from 'bun:test'
import {
  AmbientLight,
  BoxGeometry,
  Color,
  Mesh,
  PerspectiveCamera,
  Scene,
  Vector3,
  WebGPUCoordinateSystem,
} from 'three'
import { context, float, mrt, normalWorld, output, uniform, vec4 } from 'three/tsl'
import {
  MeshStandardNodeMaterial,
  type Node,
  NodeFrame,
  PassNode,
  WebGPURenderer,
  WGSLNodeBuilder,
} from 'three/webgpu'
import { eye, lightBathroom } from './__tests__/bathroom'
import {
  colouredRoom,
  FINISHES,
  finishRoom,
  hue,
  LAMPS,
  lum,
  pathTraced,
  type Room,
  sources,
  ultraChain,
} from './__tests__/coloured-room'
import { cpuNode } from './__tests__/node-cpu'
import { IndirectAOScenePass } from './indirect-ao'
import { luminance } from './lamp-flux'
import {
  bouncedDaylight,
  creaseHue,
  createBounceTint,
  roomBounceHues,
  tintBounced,
} from './room-bounce'
import { daylightRooms } from './rooms'
import { createSdfTrace } from './ultra-sdf-trace'

type Rgb = [number, number, number]
const UP = [0, 1, 0]
const LEFT = [1, 0, 0]

const emerald = colouredRoom(FINISHES.emerald, FINISHES.darkCement)
const terracotta = colouredRoom(FINISHES.terracotta, FINISHES.cement)
const marble = colouredRoom(FINISHES.marble, FINISHES.marble)
const white = colouredRoom(FINISHES.white, FINISHES.white, FINISHES.white)

const table = () => [...daylightRooms['data']]
const apart = (a: readonly number[], b: readonly number[]) =>
  Math.max(...hue(a).map((v, i) => Math.abs(v - hue(b)[i]!)))

/** The light of a few pixels, with the finishes of the room and without them. */
function lit(room: Room, night: boolean, points: Record<string, [number[], number[]]>) {
  const light = lightBathroom(night ? LAMPS : [])
  try {
    const camera = eye(night ? 'night' : 'day')
    const shot = () => {
      const { pixel, view } = ultraChain({ room, light, camera })
      return Object.fromEntries(
        Object.entries(points).map(([name, [p]]) => [name, pixel(...view.pixel(p)).light]),
      ) as Record<string, Rgb>
    }
    const plain = shot()
    const bounce = finishRoom(room)
    const from = sources(light)
    const traced = (p: number[], n: number[]) => pathTraced(room, from, p, n, 500)
    return { plain, tinted: shot(), bounce, traced }
  } finally {
    daylightRooms.setBounceHues(new Map())
    light.restore()
  }
}

describe('the hue a room gives its bounces', () => {
  const box = (min: number[], max: number[], color: number[]) => ({
    center: new Vector3(...(min.map((v, i) => (v + max[i]!) / 2) as Rgb)),
    extent: new Vector3(...(min.map((v, i) => (max[i]! - v) / 2) as Rgb)),
    cos: 1,
    sin: 0,
    color: new Color(...(color as Rgb)),
  })
  const inside = ({ x, y, z }: Vector3) => x > 0 && x < 4 && y > 0 && y < 2.7 && z > 0 && z < 4
  const rooms = (enclosed = true, group?: string) => ({
    rooms: [{ enclosed, ceilingY: 2.7, zone: { id: 'a', group } }],
    roomAt: (point: Vector3) => (inside(point) ? 0 : -1),
  })
  const green = [0.1, 0.3, 0.15]
  const wall = box([-0.2, 0, 0], [0, 2.7, 4], green)

  test('is that of its surfaces, the more so the lighter they are', () => {
    const hueOf = (color: number[]) =>
      roomBounceHues(rooms(), [box([-0.2, 0, 0], [0, 2.7, 4], color)])
        .get('a')!
        .toArray()
    const expected = hue(green.map((v) => v / (1 - v)))
    for (const [i, v] of hueOf(green).entries()) expect(v).toBeCloseTo(expected[i]!, 6)
    const pale = hueOf(green.map((v) => v * 3))
    expect(pale[1]! / pale[0]!).toBeGreaterThan(expected[1] / expected[0])
    for (const v of hueOf([0.7, 0.7, 0.7])) expect(v).toBeCloseTo(1, 12)
  })

  test('is worked out again for other boxes, not for the same ones built anew', () => {
    const roomAt = mock(rooms().roomAt)
    const lighting = {
      ...rooms(),
      roomAt,
      bounceHues: new Map() as ReadonlyMap<string, Color>,
      setBounceHues(hues: ReadonlyMap<string, Color>) {
        this.bounceHues = hues
      },
    }
    let boxes = [wall]
    const tint = createBounceTint(lighting, () => boxes)
    expect(tint.update()).toBe(true)
    const looks = roomAt.mock.calls.length
    boxes = [box([-0.2, 0, 0], [0, 2.7, 4], green)]
    expect(tint.update()).toBe(false)
    expect(roomAt.mock.calls.length).toBe(looks)
    boxes = [box([-0.2, 0, 0], [0, 2.7, 4], [0.5, 0.1, 0.1])]
    expect(tint.update()).toBe(true)
  })

  test('leaves out what is hidden behind a finish, outside, or above the ceiling', () => {
    const only = roomBounceHues(rooms(), [wall]).get('a')!
    const core = box([-0.19, 0, 0], [-0.01, 2.7, 4], [0.9, 0.1, 0.1])
    const street = box([-3, 0, 0], [-1, 2, 4], [0.9, 0.1, 0.1])
    const ceiling = box([0, 2.7, 0], [4, 2.8, 4], green)
    const roof = box([-0.2, 2.701, -0.2], [4.2, 3, 4.2], [0.9, 0.1, 0.1])
    const all = roomBounceHues(rooms(), [wall, core, street, ceiling, roof]).get('a')!
    for (const [i, v] of all.toArray().entries()) expect(v).toBeCloseTo(only.toArray()[i]!, 12)
    expect(roomBounceHues(rooms(false), [wall]).size).toBe(0)
    expect(roomBounceHues(rooms(), []).size).toBe(0)
  })

  test('is shared by the rooms of an open plan', () => {
    expect([...roomBounceHues(rooms(true, 'plan'), [wall]).keys()]).toEqual(['plan'])
  })

  test('changes the hue of a light and not how bright it is', () => {
    const light = new Color(0.8, 0.9, 1.1)
    const green = new Color(0.4, 1.2, 0.8)
    const tinted = tintBounced(light.clone(), green)
    expect(luminance(tinted)).toBeCloseTo(luminance(light), 12)
    expect(tinted.g / tinted.r).toBeCloseTo((light.g / light.r) * 3, 12)
    expect(tintBounced(light.clone(), undefined)).toEqual(light)
    expect(tintBounced(new Color(0, 0, 0), green).toArray()).toEqual([0, 0, 0])
    const plain = bouncedDaylight(light.clone(), undefined)
    expect(plain).toEqual(light.clone().multiply(new Color(1, 0.93, 0.84)))
    expect(luminance(bouncedDaylight(light.clone(), green))).toBeCloseTo(luminance(plain), 12)
  })
})

describe('the indirect light in a crease', () => {
  const change = cpuNode(
    { lit: 'vec3', albedo: 'vec3', visibility: 'float', bounce: 'vec3' },
    ({ lit, albedo, visibility, bounce }) => creaseHue(lit, albedo, visibility, bounce),
  )
  const sky = [0.8, 1, 1.3]
  const albedo = [0.2, 0.3, 0.1]
  const lit = albedo.map((v, i) => v * sky[i]!)
  const bounce = [0.05, 0.09, 0.03]
  const after = (visibility: number, light = bounce) =>
    change({ lit, albedo, visibility, bounce: light }).map((v, i) => (v + lit[i]!) / albedo[i]!)

  test('turns to that of the room as the crease closes, as bright as before', () => {
    for (const visibility of [1, 0.7, 0.4, 0]) {
      const light = after(visibility)
      expect(lum(light)).toBeCloseTo(lum(sky), 6)
      const expected = hue(sky).map((v, i) => v * visibility + hue(bounce)[i]! * (1 - visibility))
      for (const [i, v] of hue(light).entries()) expect(v).toBeCloseTo(expected[i]!, 6)
    }
  })

  test('stays that of the sky where no room bounces any', () => {
    for (const v of change({ lit, albedo, visibility: 0.3, bounce: [0, 0, 0] }))
      expect(v).toBeCloseTo(0, 12)
  })
})

describe('the shade of a coloured room', () => {
  const day: Record<string, [number[], number[]]> = {
    marble: [[0.47, 0.8702, 2.15], UP],
    floor: [[0.4, 0, 2.0], UP],
    wall: [[0, 1.6, 2.7], LEFT],
  }

  test('is green by day between emerald tiles, on marble as in a path-traced room', () => {
    const { plain, tinted, bounce, traced } = lit(emerald, false, day)
    const { total, direct } = traced([1.6, 0, 1.5], UP)
    expect(apart(bounce, total.map((v, i) => v - direct[i]!) as Rgb)).toBeLessThan(0.12)
    const [r, g, b] = tinted.marble!
    expect(g).toBeGreaterThan(r * 1.02)
    expect(r).toBeGreaterThan(b * 1.08)
    const reference = traced(...day.marble!).total.map((v, i) => v * FINISHES.marble.albedo[i]!)
    expect(apart(tinted.marble!, reference)).toBeLessThan(0.6 * apart(plain.marble!, reference))
    for (const name of Object.keys(day))
      expect(lum(tinted[name]!) / lum(plain[name]!)).toBeCloseTo(1, 1)
  })

  test('is a warm brown at night between terracotta tiles, and no less deep', () => {
    const night: Record<string, [number[], number[]]> = {
      open: [[1, 0, 2.3], UP],
      edge: [[0.6, 0, 2], UP],
      under: [[0.3, 0, 2], UP],
    }
    const { plain, tinted, bounce, traced } = lit(terracotta, true, night)
    const { total, direct } = traced([1, 0, 2.3], UP)
    const lamps = LAMPS[0]!.color.toArray()
    const bounced = total.map((v, i) => (v - direct[i]!) / lamps[i]!)
    expect(apart(bounce, bounced)).toBeLessThan(0.12)
    const { albedo } = FINISHES.cement
    for (const [name, [p, n]] of Object.entries(night)) {
      const reference = traced(p, n).total.map((v, i) => v * albedo[i]!)
      expect(apart(tinted[name]!, reference)).toBeLessThan(0.85 * apart(plain[name]!, reference))
      expect(Math.abs(lum(tinted[name]!) / lum(plain[name]!) - 1)).toBeLessThan(0.03)
    }
    const [r, , b] = tinted.under!
    expect(r / b).toBeGreaterThan(4)
    expect(lum(tinted.under!)).toBeLessThan(0.45 * lum(tinted.open!))
  })

  test('is a warm white between marble walls', () => {
    const { plain, tinted } = lit(marble, false, day)
    for (const name of Object.keys(day)) {
      const [r, g, b] = tinted[name]!
      expect(r).toBeGreaterThan(b)
      expect(r / b).toBeGreaterThan(plain[name]![0] / plain[name]![2])
      expect(Math.abs(g / r - 1)).toBeLessThan(0.05)
    }
  })

  test('has only the hue of the light in a white room, day and night', () => {
    const at = { marble: day.marble!, floor: day.floor! }
    const noon = lit(white, false, at)
    for (const v of noon.bounce) expect(v).toBeCloseTo(1, 12)
    const { total } = noon.traced(...at.marble)
    for (const light of Object.values(noon.tinted)) expect(apart(light, total)).toBeLessThan(0.05)
    const night = lit(white, true, { under: [[0.3, 0, 2], UP], open: [[1, 0, 2.3], UP] })
    for (const [name, light] of Object.entries(night.tinted))
      for (const [i, v] of light.entries()) expect(v / night.plain[name]![i]!).toBeCloseTo(1, 2)
  })
})

describe('the rooms the trace has coloured', () => {
  let light: ReturnType<typeof lightBathroom>
  beforeAll(() => {
    light = lightBathroom(LAMPS)
  })
  afterAll(() => light.restore())

  test('get back the exact light of the other presets', () => {
    const before = table()
    finishRoom(terracotta)
    expect(table()).not.toEqual(before)
    daylightRooms.setBounceHues(new Map())
    expect(table()).toEqual(before)
  })

  test('keep the hues of now when a rebuild that began before them ends', () => {
    const before = table()
    const input = daylightRooms['builtInput']!
    const rebuild = () => {
      const build = daylightRooms.prepare(input)
      while (!build.advance(50));
      return build
    }
    finishRoom(terracotta)
    const tinted = table()
    const stale = rebuild()
    daylightRooms.setBounceHues(new Map())
    stale.commit()
    expect(table()).toEqual(before)
    const early = rebuild()
    finishRoom(terracotta)
    early.commit()
    expect(table()).toEqual(tinted)
    rebuild().commit()
    expect(table()).toEqual(tinted)
    daylightRooms.setBounceHues(new Map())
  })

  test('are coloured once for a scene, and left as they were when the trace ends', () => {
    const renderer = new WebGPURenderer({
      canvas: { width: 32, height: 24, style: {} } as HTMLCanvasElement,
    })
    Object.assign(renderer, { render() {}, compute() {} })
    const pass = new PassNode('color', new Scene(), new PerspectiveCamera())
    pass.setMRT(mrt({ output, normal: normalWorld, reflection: vec4(0) }))
    pass.getTexture('depth').image = { width: 64, height: 48 }
    let redraws = 0
    const trace = createSdfTrace(
      pass,
      { sunDirection: new Vector3(1, 1, 1), sunIntensity: 0, sunColor: new Color() },
      true,
      { createWorker: () => null, allowTestFallback: true, onSnapshotReady: () => redraws++ },
    )
    const boxes = (room: Room) =>
      room.solids.map(({ min, max, colour }) => ({
        center: new Vector3(...(min.map((v, i) => (v + max[i]!) / 2) as Rgb)),
        extent: new Vector3(...(min.map((v, i) => (max[i]! - v) / 2) as Rgb)),
        cos: 1,
        sin: 0,
        color: new Color(...(colour as Rgb)),
      }))
    let snapshot: unknown = null
    const scene = spyOn(trace.volume.producer, 'getSnapshot').mockImplementation(
      () => snapshot as never,
    )
    const frame = new NodeFrame()
    frame.renderer = renderer
    frame.updateBeforeNode = () => {}
    const draw = () => {
      frame.update()
      trace.output.updateBefore(frame)
    }
    const before = table()
    try {
      draw()
      expect(redraws).toBe(0)
      snapshot = { boxes: boxes(terracotta) }
      for (let i = 0; i < 3; i++) draw()
      expect(redraws).toBe(1)
      const tinted = table()
      expect(tinted).not.toEqual(before)
      // The same finishes in a new scene are the same light: its history can stay.
      const { lightingRevision } = daylightRooms
      snapshot = { boxes: boxes(terracotta) }
      draw()
      expect(redraws).toBe(1)
      expect(daylightRooms.lightingRevision).toBe(lightingRevision)
      snapshot = { boxes: boxes(emerald) }
      draw()
      expect(redraws).toBe(2)
      expect(table()).not.toEqual(tinted)
      trace.dispose()
      expect(table()).toEqual(before)
    } finally {
      scene.mockRestore()
      trace.dispose()
      pass.dispose()
    }
  })
})

test('only the Ultra beauty pass reads the bounce of the room', () => {
  const renderer = new WebGPURenderer({
    canvas: { width: 16, height: 16, style: {} } as HTMLCanvasElement,
  })
  renderer.hasFeature = () => false
  Object.assign(renderer, { _bindings: { getSharedBindGroup: (group: unknown) => group } })
  const [scene, camera] = [new Scene(), new PerspectiveCamera()]
  camera.coordinateSystem = WebGPUCoordinateSystem
  const [geometry, material] = [new BoxGeometry(), new MeshStandardNodeMaterial()]
  const marked = uniform(new Vector3(0.1, 0.2, 0.3)).setName('roomBounce') as Node<'vec3'>
  const enclosure = uniform(0.055).setName('skyEnclosure') as Node<'float'>
  const shader = (frameHistory: boolean, hooks: object) => {
    const pass = new IndirectAOScenePass('color', scene, camera)
    pass.contextNode = context({ getSkyEnclosure: () => enclosure, ...hooks })
    pass.enableIndirectAO(undefined, { frameHistory })
    // The preset off the history path has contact shading too, on Low and in snapshots.
    renderer.contextNode = pass.contextNode!
    const lightsNode = pass.lighting!.createNode([new AmbientLight()])
    const builder = new WGSLNodeBuilder(
      new Mesh(geometry, material),
      renderer,
    ) as WGSLNodeBuilder & { build(): void; fragmentShader: string }
    Object.assign(builder, { scene, camera, lightsNode })
    builder.build()
    pass.dispose()
    return builder.fragmentShader
  }
  const count = (code: string, name: string) => code.split(name).length - 1
  try {
    const bare = { getSkyEnclosure: () => float(1) }
    const room = { getRoomBounce: () => marked }
    const ultra = shader(true, room)
    expect(count(ultra, 'object.roomBounce')).toBeGreaterThan(0)
    expect(count(ultra, 'roomBounce')).toBeGreaterThan(count(shader(true, {}), 'roomBounce'))
    expect(shader(false, room)).toBe(shader(false, {}))
    expect(shader(false, room)).not.toContain('roomBounce')
    expect(ultra.match(/: (?:sampler|texture_\w+)/g)).toEqual(
      shader(true, bare).match(/: (?:sampler|texture_\w+)/g),
    )
  } finally {
    geometry.dispose()
    material.dispose()
  }
})
