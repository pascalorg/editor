import { afterEach, describe, expect, test } from 'bun:test'
import {
  BoxGeometry,
  type Camera,
  DirectionalLight,
  Group,
  Mesh,
  MeshStandardMaterial,
  type Object3D,
  OrthographicCamera,
  Scene,
} from 'three'
import { SHADOW_ONLY_LAYER } from '../lib/layers'
import { setInteriorHold } from '../lib/shadow-only'
import { StaticRenderScene } from './static-render-scene'
import type { StaticSceneGuard } from './types'

const BOX_INDICES = 36

const open: StaticRenderScene[] = []
afterEach(() => {
  for (const baked of open.splice(0)) baked.dispose()
})

function house(...levels: Mesh[][]) {
  const scene = new Scene()
  const sun = new DirectionalLight(0xffffff, 2)
  sun.castShadow = true
  sun.shadow.autoUpdate = false
  scene.add(sun)
  const groups = levels.map((meshes, i) => {
    const level = new Group()
    level.userData.kind = 'level'
    level.userData.pascalId = `L${i}`
    level.position.y = i * 4
    scene.add(level.add(...meshes))
    return level
  })
  const guard: StaticSceneGuard = {
    nodesRef: {},
    geometryRevision: 1,
    hasDirtyNodes: false,
    interactiveBypass: false,
    sectionActive: false,
    walkthroughMode: false,
    shadowOnlyLevels: new Set<Object3D>(),
  }
  const baked = StaticRenderScene.create(true)!
  open.push(baked)
  const prepare = (moving: boolean, over: { bypass?: boolean; hasDirtyHydration?: boolean } = {}) =>
    baked.prepare(scene, {
      presented: true,
      hasDirtyHydration: false,
      bypass: false,
      moving,
      walkActive: false,
      shadowsEnabled: true,
      guard,
      ...over,
    })
  return { scene, sun, levels: groups, guard, baked, prepare }
}

function box(material: MeshStandardMaterial, x = 0): Mesh {
  const mesh = new Mesh(new BoxGeometry(1, 1, 1), material)
  mesh.position.x = x
  mesh.castShadow = true
  return mesh
}

describe('bake at rest', () => {
  const plain = () => house([box(new MeshStandardMaterial()), box(new MeshStandardMaterial(), 2)])

  test('the second settled idle frame bakes, and the first moving frame only uses it', () => {
    const t = plain()
    expect(t.prepare(false)).toBe(false)
    expect(t.baked.getStats().bakes).toBe(0)
    for (let i = 0; i < 4; i++) {
      expect(t.prepare(false)).toBe(false)
      expect(t.baked.getStats().bakes).toBe(1)
      expect(t.scene.userData.__staticRenderReady).toBe(false)
    }
    expect(t.prepare(true)).toBe(true)
    expect(t.baked.getStats()).toMatchObject({ bakes: 1, levelRebakes: 0, editInvalidations: 0 })
  })

  test('hydration, a bypass or an edit restarts the count', () => {
    const t = plain()
    const interruptions: (() => void)[] = [
      () => t.prepare(false, { hasDirtyHydration: true }),
      () => t.prepare(false, { bypass: true }),
      () => {
        t.guard.interactiveBypass = true
        t.prepare(false)
        t.guard.interactiveBypass = false
      },
      () => {
        t.guard.hasDirtyNodes = true
        t.prepare(false)
        t.guard.hasDirtyNodes = false
      },
      () => {
        t.guard.liveLevelIds = new Set(['L0'])
        t.prepare(false)
        t.guard.liveLevelIds = undefined
      },
    ]
    t.prepare(false)
    for (const interrupt of interruptions) {
      interrupt()
      t.prepare(false)
      expect(t.baked.getStats().bakes).toBe(0)
    }
    t.prepare(false)
    expect(t.baked.getStats().bakes).toBe(1)
  })

  test('structure that changed since the bake is caught on the first moving frame', () => {
    const wings = Array.from({ length: 10 }, () => {
      const wing = box(new MeshStandardMaterial())
      wing.userData.kind = 'building'
      return wing
    })
    const t = house(...wings.map((wing) => [wing]))
    t.prepare(false)
    t.prepare(false)
    for (const wing of wings) wing.visible = false
    expect(t.prepare(true)).toBe(true)
    expect(t.baked.getStats()).toMatchObject({ bakes: 1, levelRebakes: 10 })
  })

  test('a series of edits at rest is baked once, after the last one', () => {
    const t = plain()
    t.prepare(false)
    t.prepare(false)
    for (let edit = 0; edit < 5; edit++) {
      t.guard.geometryRevision++
      for (let i = 0; i < 3; i++) t.prepare(false)
    }
    expect(t.baked.getStats().bakes).toBe(1)
    for (let i = 0; i < 30; i++) t.prepare(false)
    expect(t.baked.getStats().bakes).toBe(2)
    expect(t.prepare(true)).toBe(true)
    expect(t.baked.getStats().bakes).toBe(2)
  })
})

describe('interior chunks of a single storey', () => {
  type Draw = { object: Mesh; start: number; count: number }

  function camera(shadow: boolean): OrthographicCamera {
    const view = new OrthographicCamera(-50, 50, 50, -50, 0.1, 500)
    view.position.z = 100
    if (shadow) view.layers.enable(SHADOW_ONLY_LAYER)
    view.updateMatrixWorld(true)
    return view
  }

  /** What one camera projects: an item per group of an array material. */
  function project(scene: Scene, view: Camera): Draw[] {
    const args = [null, scene, view, null, null, null] as unknown as Parameters<
      Scene['onBeforeRender']
    >
    scene.onBeforeRender(...args)
    const draws: Draw[] = []
    scene.traverseVisible((object) => {
      if (!('isMesh' in object) || !object.layers.test(view.layers)) return
      const mesh = object as Mesh
      if (Array.isArray(mesh.material)) {
        for (const { start, count } of mesh.geometry.groups) {
          draws.push({ object: mesh, start, count })
        }
      } else draws.push({ object: mesh, start: 0, count: mesh.geometry.index!.count })
    })
    scene.onAfterRender(...args)
    return draws
  }

  function setup() {
    const material = new MeshStandardMaterial()
    const furniture = Array.from({ length: 6 }, (_, i) => box(material, i * 2))
    for (const mesh of furniture) setInteriorHold(mesh, true)
    const t = house(furniture)
    /** Draws of the color camera, then of the shadow camera, in one frame. */
    const frame = (shadows = true) => {
      t.sun.shadow.needsUpdate = shadows
      expect(t.prepare(true)).toBe(true)
      return t.baked.render(
        t.scene,
        () => [camera(false), camera(true)].map((view) => project(t.scene, view)),
        true,
      )
    }
    const reveal = (...shown: number[]) => {
      for (const [i, mesh] of furniture.entries()) setInteriorHold(mesh, !shown.includes(i))
    }
    return { ...t, furniture, frame, reveal }
  }
  const ranges = (draws: Draw[]) =>
    draws.map(({ start, count }) => [start / BOX_INDICES, count / BOX_INDICES])

  test('a partial reveal draws its ranges from the chunk, without writing a buffer', () => {
    const t = setup()
    const [held, shadow] = t.frame()
    expect(held).toEqual([])
    expect(ranges(shadow!)).toEqual([[0, 6]])
    const chunk = shadow![0]!.object
    const { material, geometry } = chunk
    const { index, attributes } = geometry
    const uploaded = [index!.version, attributes.position!.version]

    t.reveal(1, 2, 4)
    const [color, casters] = t.frame()
    expect(ranges(color!)).toEqual([
      [1, 2],
      [4, 1],
    ])
    expect(ranges(casters!)).toEqual([[0, 6]])
    expect(ranges(t.frame(false)[0]!)).toEqual(ranges(color!))
    t.furniture[1]!.visible = false
    expect(ranges(t.frame()[0]!)).toEqual([
      [2, 1],
      [4, 1],
    ])
    t.furniture[1]!.visible = true
    t.reveal(0, 1, 2, 3, 4, 5)
    const [all] = t.frame()
    expect(ranges(all!)).toEqual([[0, 6]])
    expect(all![0]!.object).toBe(chunk)
    expect(chunk.material).toBe(material)
    expect([index!.version, attributes.position!.version]).toEqual(uploaded)
    expect(t.baked.getStats()).toMatchObject({ bakes: 1, levelRebakes: 0 })
  })

  test('a source with a new geometry draws itself once, and the rest of its chunk stays', () => {
    const t = setup()
    const chunk = t.frame()[1]![0]!.object
    t.reveal(0, 1, 2, 3, 4, 5)
    const drifted = t.furniture[2]!
    drifted.geometry = new BoxGeometry(2, 2, 2)
    const [color, casters] = t.frame()
    for (const draws of [color!, casters!]) {
      expect(ranges(draws.filter(({ object }) => object === chunk))).toEqual([
        [0, 2],
        [3, 3],
      ])
      expect(draws.filter(({ object }) => object !== chunk).map(({ object }) => object)).toEqual([
        drifted,
      ])
    }
  })
})
