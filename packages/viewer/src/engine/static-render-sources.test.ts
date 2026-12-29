import { describe, expect, spyOn, test } from 'bun:test'
import {
  BoxGeometry,
  DirectionalLight,
  Group,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  Raycaster,
  Scene,
  Vector3,
} from 'three'
import { hideFromScene, showInScene } from '../lib/scene-visibility'
import { bakeSlice } from './static-render-classify'
import { MODEL_SWAP_HOLD_MS } from './static-render-rebake-queue'
import { StaticRenderScene } from './static-render-scene'
import { isSliceStale } from './static-render-slices'
import type { StaticSceneGuard } from './types'

const material = new MeshStandardMaterial()

/** A floor with one bedside table carrying a lamp, as `ItemRenderer` mounts them. */
function furnishedLevel() {
  const scene = new Scene()
  const level = new Group()
  level.userData = { kind: 'level', pascalId: 'L25' }
  scene.add(level)
  const slab = new Mesh(new BoxGeometry(8, 0.2, 8), material)
  slab.position.y = -0.1
  level.add(slab)

  const table = new Group()
  table.userData.itemModelSettled = true
  const model = new Group()
  const lamp = new Group()
  lamp.userData.itemModelSettled = true
  lamp.position.set(3, 0.6, 0)
  const lampModel = new Group()
  lampModel.add(new Mesh(new BoxGeometry(0.2, 0.4, 0.2), material))
  lamp.add(lampModel)
  table.add(model, lamp)
  level.add(table)

  const batch = new InstancedMesh(new BoxGeometry(0.6, 0.6, 0.6), material, 1)
  batch.name = 'item-batch'
  batch.userData.nodeBatch = true
  batch.setMatrixAt(0, new Matrix4())
  batch.count = 0
  level.add(batch)

  let current: Mesh | null = null
  /** What React does on a detail switch: the whole model below `model` is replaced. */
  const show = (detail: number | null) => {
    model.clear()
    current = null
    if (detail === null) return
    const clone = new Group()
    current = new Mesh(new BoxGeometry(0.6, 0.6, 0.6, detail, detail, detail), material)
    current.name = `tier-${detail}`
    clone.add(current)
    model.add(clone)
  }
  const join = () => {
    hideFromScene(current!, 'batched')
    batch.count = 1
  }
  const release = () => {
    batch.count = 0
    if (current) showInScene(current, 'batched')
  }
  return { scene, level, table, show, join, release, mesh: () => current! }
}

function viewer(scene: Scene, camera = { moving: true }) {
  const still = StaticRenderScene.create(true)!
  const nodesRef = {}
  const ray = new Raycaster(new Vector3(0.1, 2, 0.1), new Vector3(0, -1, 0))
  /** Prepares and draws one frame. Returns the name of every mesh drawing the table top in it. */
  const frame = (overrides: Partial<StaticSceneGuard> = {}) => {
    scene.updateMatrixWorld(true)
    const guard = {
      nodesRef,
      geometryRevision: 1,
      hasDirtyNodes: false,
      interactiveBypass: false,
      sectionActive: false,
      walkthroughMode: false,
      ...overrides,
    }
    const ready = still.prepare(scene, {
      presented: true,
      hasDirtyHydration: false,
      bypass: false,
      moving: camera.moving,
      walkActive: false,
      shadowsEnabled: false,
      guard,
    })
    expect(ready).toBe(true)
    return still.render(
      scene,
      () => {
        ray.layers.set(0)
        return ray
          .intersectObjects(scene.children, true)
          .filter(({ point, object }) => object.visible && Math.abs(point.y - 0.3) < 1e-6)
          .map(({ object }) => object.name)
      },
      false,
    )
  }
  return { frame, stats: () => still.getStats(), dispose: () => still.dispose() }
}

describe('static scene: a model that changes after the bake', () => {
  test('a batched item stays drawn, once, while its detail switches and it rejoins its batch', () => {
    const room = furnishedLevel()
    room.show(4)
    room.join()
    const view = viewer(room.scene)
    expect(view.frame()).toEqual(['item-batch'])

    room.release()
    expect(view.frame()).toEqual(['tier-4'])
    room.show(1)
    expect(view.frame()).toEqual(['tier-1'])
    expect(view.frame()).toEqual(['tier-1'])
    room.join()
    expect(view.frame()).toEqual(['item-batch'])

    room.release()
    room.show(2)
    expect(view.frame()).toEqual(['tier-2'])
    expect(view.stats()).toMatchObject({ bakes: 1, levelRebakes: 0 })
    view.dispose()
  })

  test('hovering an item that left its batch does not draw it a second time', () => {
    const room = furnishedLevel()
    room.show(4)
    room.join()
    const view = viewer(room.scene)
    view.frame()
    room.release()
    room.show(1)
    expect(view.frame({ interactiveObjects: [room.table] })).toEqual(['tier-1'])
    view.dispose()
  })

  test('an item too small to draw at the bake appears when its model mounts', () => {
    const room = furnishedLevel()
    room.show(null)
    const view = viewer(room.scene)
    expect(view.frame()).toEqual([])
    room.show(4)
    expect(view.frame()).toEqual(['tier-4'])
    room.show(null)
    expect(view.frame()).toEqual([])
    expect(view.stats().levelRebakes).toBe(0)
    view.dispose()
  })

  test('an item baked on its own gives way to its next model, then to its batch', () => {
    const room = furnishedLevel()
    room.show(4)
    const view = viewer(room.scene)
    const [baked] = view.frame()
    expect(baked).toMatch(/^phase6-baked/)

    room.show(1)
    expect(view.frame()).toHaveLength(1)
    expect(view.stats().levelRebakes).toBe(1)
    room.join()
    expect(view.frame()).toEqual(['item-batch'])
    expect(view.stats().levelRebakes).toBe(2)

    // The same mesh was baked once: leaving the batch now must still draw it.
    room.release()
    expect(view.frame()).toEqual(['tier-1'])
    for (let i = 0; i < 5; i++) view.frame()
    expect(view.stats().levelRebakes).toBe(2)
    view.dispose()
  })

  test('a storey whose items keep switching detail is baked again once per hold, and at rest', () => {
    let now = 0
    const clock = spyOn(performance, 'now').mockImplementation(() => now)
    try {
      const room = furnishedLevel()
      room.show(4)
      const camera = { moving: true }
      const view = viewer(room.scene, camera)
      const rebakes = () => {
        view.frame()
        return view.stats().levelRebakes
      }
      expect(rebakes()).toBe(0)
      room.show(1)
      expect(rebakes()).toBe(1)

      // Within the hold window, a model swap waits and draws the new tier live.
      now += MODEL_SWAP_HOLD_MS - 1
      room.show(2)
      expect(view.frame()).toContain('tier-2')
      expect(rebakes()).toBe(1)

      // Any non-swap change (storey move) rebakes immediately without waiting for the hold.
      room.level.position.y += 0.001
      expect(rebakes()).toBe(2)

      // Coming to rest flushes a held swap right away (on a fresh storey not yet in followItems).
      const resting = furnishedLevel()
      resting.show(4)
      const restCam = { moving: true }
      const restView = viewer(resting.scene, restCam)
      const restRebakes = () => {
        restView.frame()
        return restView.stats().levelRebakes
      }
      expect(restRebakes()).toBe(0)
      resting.show(1)
      expect(restRebakes()).toBe(1)
      now += MODEL_SWAP_HOLD_MS - 1
      resting.show(2)
      expect(restRebakes()).toBe(1)
      restCam.moving = false
      expect(restRebakes()).toBe(2)

      // Once a storey has churned twice, SliceSources.followItems keeps items apart without rebakes.
      restCam.moving = true
      now += MODEL_SWAP_HOLD_MS
      resting.show(3)
      expect(restRebakes()).toBe(2)

      view.dispose()
      restView.dispose()
    } finally {
      clock.mockRestore()
    }
  })

  test('an item outside the levels switches its detail without a full rebake', () => {
    const garden = furnishedLevel()
    garden.level.userData = { kind: 'site' }
    garden.show(4)
    const view = viewer(garden.scene)
    expect(view.frame()).toEqual(['tier-4'])
    garden.show(1)
    expect(view.frame()).toEqual(['tier-1'])
    garden.join()
    expect(view.frame()).toEqual(['item-batch'])
    expect(view.stats().bakes).toBe(1)
    view.dispose()
  })

  test('isSliceStale reports a baked model that was replaced or that a batch took over', () => {
    const swapped = furnishedLevel()
    swapped.show(4)
    const slice = bakeSlice(swapped.level, { key: 'L25', levelObj: swapped.level })
    expect(isSliceStale(slice, swapped.scene)).toBe(false)
    swapped.show(1)
    expect(isSliceStale(slice, swapped.scene)).toBe(true)

    const joined = furnishedLevel()
    joined.show(4)
    const loose = bakeSlice(joined.level, { key: 'L25', levelObj: joined.level })
    joined.join()
    expect(isSliceStale(loose, joined.scene)).toBe(true)

    // Distance culling and solo mode only hide a baked model for a while.
    const culled = furnishedLevel()
    culled.show(4)
    const kept = bakeSlice(culled.level, { key: 'L25', levelObj: culled.level })
    hideFromScene(culled.mesh(), 'distance-cull')
    expect(isSliceStale(kept, culled.scene)).toBe(false)
  })

  test('isSliceStale reports a shadow light that was taken down, not one switched off', () => {
    const scene = new Scene()
    const sky = new Group()
    const sun = new DirectionalLight()
    sun.castShadow = true
    sky.add(sun)
    scene.add(new Group().add(sky))
    const slice = bakeSlice(scene, { key: 'root' })
    expect(slice.lights).toEqual([sun])
    sun.visible = false
    expect(isSliceStale(slice, scene)).toBe(false)
    sun.visible = true
    // The Ultra cascades put another sun in place when a walk starts.
    sky.remove(sun)
    sky.add(new DirectionalLight())
    expect(isSliceStale(slice, scene)).toBe(true)
  })
})
