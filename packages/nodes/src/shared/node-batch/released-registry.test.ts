import { afterEach, beforeEach, expect, test } from 'bun:test'
import { sceneRegistry } from '@pascal-app/core'
import { BATCHED_LAYER, hideFromScene, SCENE_LAYER } from '@pascal-app/viewer'
import { BoxGeometry, Group, Matrix4, Mesh, MeshBasicMaterial, Scene } from 'three'
import { hideBatchedNode, revealAllBatchedHolds, revealBatchedNode } from './candidates'
import { packSource, unpackSource } from './released-registry'
import type { BatchEntry } from './types'

beforeEach(() => sceneRegistry.clear())
afterEach(() => sceneRegistry.clear())

const geometry = new BoxGeometry()
const material = new MeshBasicMaterial()

/** An item of two leaves on a storey, mounted the way its renderer mounts it. */
function item() {
  const [upholstery, trim] = [new Mesh(geometry, material), new Mesh(geometry, material)]
  for (const mesh of [upholstery, trim]) mesh.userData.pascalItemMaterialCapture = true
  const root = new Group().add(upholstery, trim)
  const level = new Group().add(root)
  const scene = new Scene().add(level)
  sceneRegistry.nodes.set('level_1', level)
  sceneRegistry.byType.level!.add('level_1')
  sceneRegistry.nodes.set('item_1', root)
  const entry = (mesh: Mesh) =>
    ({
      nodeId: 'item_1',
      levelId: 'level_1',
      mesh,
      geometry,
      material,
      matrixInLevel: new Matrix4(),
    }) as BatchEntry
  const pack = (...meshes: Mesh[]) =>
    hideBatchedNode({ nodeId: 'item_1', levelId: 'level_1', entries: meshes.map(entry) })
  // The key that `static-render-released-batches.ts` of the viewer reads.
  const released = () => [...((scene.userData.__releasedBatchSources as Set<Mesh>) ?? [])]
  return { scene, level, root, upholstery, trim, pack, released }
}

test('a source is listed on its scene from its release until it is packed again', () => {
  const { upholstery, trim, pack, released } = item()
  pack(upholstery, trim)
  expect([upholstery.visible, trim.visible]).toEqual([false, false])
  expect(upholstery.layers.mask).toBe(1 << BATCHED_LAYER)
  expect(released()).toEqual([])
  revealBatchedNode('item_1')
  expect(upholstery.visible).toBe(true)
  expect(upholstery.layers.isEnabled(SCENE_LAYER)).toBe(true)
  expect(released()).toEqual([upholstery, trim])
  pack(trim)
  expect(released()).toEqual([upholstery])
  pack(upholstery, trim)
  expect(released()).toEqual([])
})

test('the sweep over every storey lists only what this batch held', () => {
  const { level, upholstery, pack, released } = item()
  const hiddenByOwner = new Mesh(geometry, material)
  hiddenByOwner.visible = false
  const isolated = new Mesh(geometry, material)
  hideFromScene(isolated, 'isolated')
  const rock = new Mesh(geometry, material)
  hideFromScene(rock, 'batched')
  level.add(hiddenByOwner, isolated, rock)
  pack(upholstery)
  revealAllBatchedHolds()
  expect(released()).toEqual([upholstery])
  expect(hiddenByOwner.visible).toBe(false)
})

test('unmounted sources leave the list, so mounting and removing items does not grow it', () => {
  const { scene, level, root, upholstery, released } = item()
  packSource(upholstery)
  root.removeFromParent()
  unpackSource(upholstery)
  expect(released()).toEqual([])
  for (let i = 0; i < 2000; i++) {
    const parent = new Group().add(new Mesh(geometry, material))
    const mesh = parent.children[0] as Mesh
    level.add(parent)
    packSource(mesh)
    unpackSource(mesh)
    if (i >= 10) level.remove(parent)
  }
  expect(released().length).toBeLessThanOrEqual(256)
  expect(released().filter((mesh) => mesh.parent?.parent === level).length).toBe(10)
  expect(scene.children).toEqual([level])
})
