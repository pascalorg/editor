import { describe, expect, test } from 'bun:test'
import {
  AdditiveBlending,
  BoxGeometry,
  DataTexture,
  DirectionalLight,
  FloatType,
  Group,
  InstancedMesh,
  type Material,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  OrthographicCamera,
  PlaneGeometry,
  RGBAFormat,
  Scene,
  Texture,
  Vector3,
} from 'three'
import { texture, vec2, vec3, vec4 } from 'three/tsl'
import type { Renderer } from 'three/webgpu'
import { countSkippedDraw } from '../deferred-programs'
import { BATCHED_LAYER } from '../layers'
import { createSurfaceRoleMaterial, glassMaterial } from '../materials'
import { SCENE_THEMES } from '../scene-themes'
import { requestShadowUpdate } from '../shadow-cache'
import { cpuPass } from './__tests__/node-cpu'
import {
  findStainedGlass,
  fitStainedGlass,
  isStainedGlass,
  spreadStainedGlass,
  stainedGlass,
  transmittedTint,
} from './stained-glass-cookie'

const glass = (color: string, more: object = {}) =>
  new MeshStandardMaterial({ color, transparent: true, opacity: 0.4, ...more })
const pane = (material: Material, size = 2) => new Mesh(new PlaneGeometry(size, size), material)

describe('which surfaces are stained glass', () => {
  test('saturated or painted glass, by transparency, transmission or its slot', () => {
    for (const color of ['#c01530', '#1538c0', '#e0a010', '#2a7a3a'])
      expect(isStainedGlass(glass(color))).toBe(true)
    expect(isStainedGlass(glass('#ffffff', { map: new Texture() }))).toBe(true)
    expect(
      isStainedGlass(glass('#ffffff', { emissive: '#ffffff', emissiveMap: new Texture() })),
    ).toBe(true)
    expect(isStainedGlass(new MeshPhysicalMaterial({ color: '#c01530', transmission: 0.9 }))).toBe(
      true,
    )
    const volume = { transmission: 1, attenuationColor: '#1538c0', attenuationDistance: 0.1 }
    expect(isStainedGlass(new MeshPhysicalMaterial(volume as object))).toBe(true)
    expect(isStainedGlass(new MeshStandardMaterial({ color: '#c01530' }), 'glass')).toBe(true)
  })

  test('never the clear glass of the viewer, in any theme', () => {
    expect(isStainedGlass(glassMaterial)).toBe(false)
    for (const { id } of SCENE_THEMES)
      for (const preset of ['clay', 'white', 'mono', 'blueprint'] as const) {
        const own = createSurfaceRoleMaterial('glazing', preset, undefined, id)
        expect([id, preset, isStainedGlass(own, 'glass')]).toEqual([id, preset, false])
      }
    // The library's clear glass, then bronze, grey and green solar panes.
    for (const color of ['#ffffff', '#87ceeb', '#e0f2fe', '#b8a48c', '#6f7478', '#b4c8b8'])
      expect(isStainedGlass(glass(color), 'glass')).toBe(false)
  })

  test('never walls, furniture, water, halos nor guides, whatever their colour', () => {
    expect(isStainedGlass(new MeshStandardMaterial({ color: '#c01530' }))).toBe(false)
    expect(isStainedGlass(new MeshStandardMaterial({ map: new Texture() }), 'surface')).toBe(false)
    expect(isStainedGlass(glass('#1538c0', { userData: { isWaterReflector: true } }))).toBe(false)
    expect(isStainedGlass(glass('#c01530', { blending: AdditiveBlending }))).toBe(false)
    expect(
      isStainedGlass(new MeshBasicMaterial({ color: '#c01530', transparent: true, opacity: 0.3 })),
    ).toBe(false)
  })

  test('never opaque wood, in the glass slot of a louver nor where that slot has marked it', () => {
    const oak = new MeshStandardMaterial({ map: new Texture(), userData: { isGlass: true } })
    for (const slot of ['glass', 'frame', 'casing-a']) expect(isStainedGlass(oak, slot)).toBe(false)
    const louver = pane(oak)
    louver.userData.slotId = 'glass'
    expect(findStainedGlass(new Scene().add(louver, pane(oak)))).toEqual([])
    // The same slot takes painted glass, which lets the light through.
    const painted = { map: new Texture(), transmission: 0.65 }
    expect(isStainedGlass(new MeshPhysicalMaterial(painted), 'glass')).toBe(true)
  })

  test('is read from what is drawn: not hidden, batched away, blocking the sun nor tiny', () => {
    const red = glass('#c01530')
    const [seen, hidden, batched, solid, tiny] = [
      pane(red),
      pane(red),
      pane(red),
      pane(new MeshStandardMaterial({ color: '#c01530' })),
      pane(red, 0.1),
    ]
    const attic = new Group().add(hidden)
    attic.visible = false
    batched.layers.set(BATCHED_LAYER)
    solid.userData.slotId = 'glass'
    solid.castShadow = true
    const mixed = new Mesh(new BoxGeometry(), [new MeshStandardMaterial(), red])
    const found = findStainedGlass(new Scene().add(seen, attic, batched, solid, tiny, mixed))
    expect(found.map(({ mesh }) => mesh)).toEqual([seen, mixed])
    expect(found[1]!.materials).toEqual([null, red as never])
  })
})

test('a tint is deepened, neutral glass is white and lead is dark', () => {
  const tint = (...c: [number, number, number]) =>
    cpuPass(vec4(transmittedTint(vec3(...c)), 1), [1, 1], new Map())(0, 0).slice(0, 3)
  const [r, g, b] = tint(0.4, 0.02, 0.04)
  expect(r).toBeCloseTo(1, 5)
  expect(g).toBeLessThan(0.02)
  expect(b).toBeLessThan(0.04)
  // As much light through dark cobalt as through pale: only the hue is told by the paint.
  expect(tint(0.005, 0.01, 0.1)[2]).toBeCloseTo(1, 5)
  // The mean of ruby and stone in one texel is still ruby, not white.
  const [, paleG, paleB] = tint(0.8, 0.45, 0.4)
  expect(paleG).toBeLessThan(0.4)
  expect(paleB).toBeLessThan(0.2)
  // Amber, not pink: with as much green as blue in the paint, less blue comes through.
  const [, amberG, amberB] = tint(0.8, 0.4, 0.4)
  expect(amberB).toBeLessThan(amberG! * 0.6)
  // Barely warm glass is not stained.
  for (const v of tint(1, 0.95, 0.89)) expect(v).toBeGreaterThan(0.999)
  for (const grey of [0.1, 0.5, 1]) expect(tint(grey, grey, grey)).toEqual([1, 1, 1])
  expect(tint(0.01, 0.01, 0.01)).toEqual([0, 0, 0])
})

test('the colour of a pane covers its frame, and no more', () => {
  const none = [1, 1, 1, 1]
  const red = [1, 0, 0, 0.4]
  const blue = [0, 0, 1, 0.6]
  // Red, a glazing bar, blue, then a wall.
  const row = [red, red, none, blue, none, none, none, none]
  const image = new DataTexture(new Float32Array(row.flat()), 8, 1, RGBAFormat, FloatType)
  const drawn = texture(image)
  const run = cpuPass(
    spreadStainedGlass(drawn, vec2(1, 1)),
    [8, 1],
    new Map([[image, { size: [8, 1], load: ([x]: number[]) => row[x!]! }]]),
  )
  const spread = row.map((_, x) => run(x, 0))
  expect([spread[0], spread[1], spread[3]]).toEqual([red, red, blue])
  expect(spread[2]![3]).toBeLessThan(1)
  expect(spread[4]).toEqual(blue)
  expect(spread.slice(5)).toEqual([none, none, none])
})

test('the map stands where the light falls: its rows from the top, its depth along the light', () => {
  const mesh = pane(glass('#c01530'), 4)
  mesh.position.set(10, 5, -3)
  mesh.updateMatrixWorld(true)
  const toSun = new Vector3(0.3, 0.6, 0.74).normalize()
  const camera = new OrthographicCamera()
  const matrix = new Matrix4()
  fitStainedGlass([{ mesh, materials: [] }], toSun, camera, matrix)
  const corners = [
    [8, 3],
    [12, 3],
    [8, 7],
    [12, 7],
  ].map(([x, y]) => new Vector3(x, y, -3))
  for (const corner of corners) {
    const at = corner.clone().applyMatrix4(matrix)
    // The same texel as the camera that draws it.
    const seen = corner.clone().project(camera)
    expect(at.x).toBeCloseTo(seen.x / 2 + 0.5, 6)
    expect(at.y).toBeCloseTo(0.5 - seen.y / 2, 6)
    for (const v of at.toArray()) {
      expect(v).toBeGreaterThan(0)
      expect(v).toBeLessThan(1)
    }
    // Down the light a place keeps its texel and goes deeper.
    const below = corner.clone().addScaledVector(toSun, -20).applyMatrix4(matrix)
    expect(below.x).toBeCloseTo(at.x, 6)
    expect(below.y).toBeCloseTo(at.y, 6)
    expect(below.z).toBeGreaterThan(at.z)
  }
  // An overhead sun has no up of its own.
  fitStainedGlass([{ mesh, materials: [] }], new Vector3(0, 1, 0), camera, matrix)
  expect(matrix.elements.every(Number.isFinite)).toBe(true)
})

describe('the map is drawn', () => {
  function follow(scene: Scene) {
    const draws: Material[][] = []
    const renderer = {
      // Each is followed by the spread of its colours, a quad.
      render: (stage: Scene) =>
        stage.isScene &&
        draws.push(stage.children.map((child) => (child as Mesh).material as Material)),
    }
    for (const name of [
      'MRT',
      'RenderTarget',
      'ActiveCubeFace',
      'ActiveMipmapLevel',
      'RenderObjectFunction',
      'PixelRatio',
      'ClearColor',
      'ClearAlpha',
      'ScissorTest',
    ])
      Object.assign(renderer, { [`get${name}`]: () => null, [`set${name}`]: () => {} })
    const cookie = stainedGlass(scene)
    const sun = new Vector3(1, 1, 0).normalize()
    return {
      draws,
      sun,
      cookie,
      ready: () => (cookie.nodes.ready as unknown as { value: number }).value,
      frames(count: number) {
        for (let i = 0; i < count; i++) cookie.follow(renderer as unknown as Renderer, sun)
        return draws.length
      },
    }
  }

  test('once for a still scene, and again when the sun or the glass moves', () => {
    const mesh = pane(glass('#c01530'))
    const own = mesh.material
    const { frames, sun, draws, ready, cookie } = follow(new Scene().add(mesh))
    expect(frames(300)).toBe(1)
    expect(ready()).toBe(1)
    expect(draws[0]![0]!.name).toBe('Daylight_StainedGlass')
    // The scene has its own material and parent back.
    expect(mesh.material).toBe(own)
    expect(mesh.parent).toBeInstanceOf(Scene)

    sun.applyAxisAngle(new Vector3(0, 1, 0), 1e-5)
    expect(frames(5)).toBe(1)
    sun.applyAxisAngle(new Vector3(0, 1, 0), 0.01)
    expect(frames(5)).toBe(2)

    mesh.material.color.set('#1538c0')
    requestShadowUpdate()
    expect(frames(10)).toBe(3)
    // Another edit leaves the glass as it is.
    requestShadowUpdate()
    expect(frames(100)).toBe(3)

    mesh.removeFromParent()
    requestShadowUpdate()
    expect(frames(10)).toBe(3)
    expect(ready()).toBe(0)
    cookie.dispose()
  })

  test('again until every program of it is there', () => {
    const { frames, draws, cookie } = follow(new Scene().add(pane(glass('#c01530'))))
    const push = draws.push.bind(draws)
    draws.push = (...drawn) => {
      countSkippedDraw()
      return push(...drawn)
    }
    expect(frames(3)).toBe(3)
    draws.push = push
    expect(frames(5)).toBe(4)
    cookie.dispose()
  })

  test('never for clear glass, and with every instance of a repeated pane', () => {
    const clear = follow(new Scene().add(pane(glass('#e0f2fe')), new DirectionalLight()))
    expect(clear.frames(200)).toBe(0)
    expect(clear.ready()).toBe(0)

    const many = new InstancedMesh(new PlaneGeometry(1, 1), glass('#c01530'), 2)
    many.setMatrixAt(1, new Matrix4().makeTranslation(30, 0, 0))
    const { frames, cookie } = follow(new Scene().add(many))
    expect(frames(1)).toBe(1)
    const matrix = (cookie.nodes.matrix as unknown as { value: Matrix4 }).value
    expect(new Vector3(30, 0, 0).applyMatrix4(matrix).x).toBeLessThan(1)
    expect(new Vector3(30, 0, 0).applyMatrix4(matrix).y).toBeGreaterThan(0)
  })
})
