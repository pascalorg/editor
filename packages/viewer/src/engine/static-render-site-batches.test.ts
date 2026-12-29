import { afterEach, describe, expect, test } from 'bun:test'
import {
  BoxGeometry,
  Group,
  Mesh,
  MeshStandardMaterial,
  type Object3D,
  Raycaster,
  Scene,
  Vector3,
} from 'three'
import { LayerPassIndex } from '../lib/layer-pass'
import { BATCHED_LAYER } from '../lib/layers'
import { hideFromScene, showInScene } from '../lib/scene-visibility'
import { StaticRenderScene } from './static-render-scene'

const materials = {
  concrete: new MeshStandardMaterial(),
  asphalt: new MeshStandardMaterial(),
}
type Slot = keyof typeof materials
const SLOTS = Object.keys(materials) as Slot[]

let cleanup: (() => void)[] = []
afterEach(() => {
  for (const undo of cleanup) undo()
  cleanup = []
})

/** A bridge that stands on the site next to a storey, mounted as in a Pascal scene. */
function siteWithBridge() {
  const scene = new Scene()
  const island = new Group()
  island.name = 'island-root'
  const renderer = new Group()
  renderer.name = 'scene-renderer'
  const site = new Group()
  const building = new Group()
  const level = new Group()
  level.userData = { kind: 'level', pascalId: 'L0' }
  scene.add(island.add(renderer.add(site.add(building.add(level)))))
  level.add(new Mesh(new BoxGeometry(1, 0.1, 1), materials.concrete))
  level.position.x = 50

  const bridge = new Group()
  bridge.userData.itemModelSettled = true
  const model = new Group()
  renderer.add(bridge.add(model))

  const lane = { concrete: 0, asphalt: 2 }
  const meshes = new Map<Slot, Mesh>()
  const batches = new Map<Slot, Mesh>()
  const slab = (slot: Slot, name: string) => {
    const mesh = new Mesh(new BoxGeometry(1, 0.6, 1), materials[slot])
    mesh.position.x = lane[slot]
    mesh.name = `${name}:${slot}`
    return mesh
  }
  return {
    scene,
    site,
    level,
    /** What React does on a detail switch: every mesh of the model is replaced. */
    mount(name: string) {
      const clone = new Group()
      for (const slot of SLOTS) {
        batches.get(slot)?.removeFromParent()
        meshes.set(slot, slab(slot, name))
        clone.add(meshes.get(slot)!)
      }
      model.clear().add(clone)
    },
    /** What `NodeBatchStore` does when it has no batch of that material, or outgrows the one it has. */
    batch(slot: Slot, parent: Object3D = site) {
      batches.get(slot)?.removeFromParent()
      const batch = slab(slot, 'item-batch')
      batch.userData = { nodeBatch: true, visibleSlices: 1 }
      parent.add(batch)
      batches.set(slot, batch)
      hideFromScene(meshes.get(slot)!, 'batched')
      return batch
    },
    release(slot: Slot) {
      batches.get(slot)!.visible = false
      showInScene(meshes.get(slot)!, 'batched')
    },
  }
}

function viewer(scene: Scene) {
  const still = StaticRenderScene.create(true)!
  cleanup.push(() => still.dispose())
  const nodesRef = {}
  const rays = [0, 2].map((x) => new Raycaster(new Vector3(x, 2, 0.1), new Vector3(0, -1, 0)))
  /** Draws one moving frame. Returns the names of the meshes that draw the top of each slab. */
  const frame = () => {
    scene.updateMatrixWorld(true)
    const guard = {
      nodesRef,
      geometryRevision: 1,
      hasDirtyNodes: false,
      interactiveBypass: false,
      sectionActive: false,
      walkthroughMode: false,
    }
    const opts = { presented: true, hasDirtyHydration: false, bypass: false, moving: true }
    expect(still.prepare(scene, { ...opts, walkActive: false, shadowsEnabled: false, guard })).toBe(
      true,
    )
    return still.render(
      scene,
      () =>
        rays.flatMap((ray) =>
          ray
            .intersectObjects(scene.children, true)
            .filter(({ point, object }) => object.visible && Math.abs(point.y - 0.3) < 1e-6)
            .map(({ object }) => object.name),
        ),
      false,
    )
  }
  return { frame, bakes: () => still.getStats().bakes }
}

describe('batches of items outside the levels', () => {
  for (const observed of [false, true]) {
    test(`are drawn when they appear after the bake (layout observed: ${observed})`, () => {
      const { scene, site, mount, batch, release } = siteWithBridge()
      if (observed) {
        const index = new LayerPassIndex(scene, [0, BATCHED_LAYER])
        cleanup.push(() => index.dispose())
      }
      mount('far')
      const view = viewer(scene)
      expect(view.frame()).toEqual(['far:concrete', 'far:asphalt'])

      mount('near')
      expect(view.frame()).toEqual(['near:concrete', 'near:asphalt'])

      // The two materials join their batches on different frames.
      batch('concrete')
      expect(view.frame()).toEqual(['item-batch:concrete', 'near:asphalt'])
      const asphalt = batch('asphalt')
      expect(view.frame()).toEqual(['item-batch:concrete', 'item-batch:asphalt'])

      // A batch that outgrows its buffers is replaced by another mesh.
      batch('asphalt')
      expect(asphalt.parent).toBeNull()
      expect(view.frame()).toEqual(['item-batch:concrete', 'item-batch:asphalt'])

      release('asphalt')
      expect(view.frame()).toEqual(['item-batch:concrete', 'near:asphalt'])
      site.visible = false
      expect(view.frame()).toEqual(['near:asphalt'])
      expect(view.bakes()).toBe(1)
    })
  }

  test('are drawn once when the bake has seen them', () => {
    const { scene, mount, batch } = siteWithBridge()
    mount('far')
    batch('concrete')
    batch('asphalt')
    const view = viewer(scene)
    expect(view.frame()).toEqual(['item-batch:concrete', 'item-batch:asphalt'])
    batch('asphalt')
    expect(view.frame()).toEqual(['item-batch:concrete', 'item-batch:asphalt'])
  })

  test('are left to the storey when they hang on a level', () => {
    const { scene, level, mount, batch } = siteWithBridge()
    level.position.x = 0
    mount('far')
    const view = viewer(scene)
    view.frame()
    batch('concrete', level)
    batch('asphalt', level)
    expect(view.frame()).toEqual(['item-batch:concrete', 'item-batch:asphalt'])
  })
})
