import { afterEach, beforeEach, expect, test } from 'bun:test'
import { Mesh, MeshBasicMaterial, PlaneGeometry, Scene } from 'three'
import { LayerPassIndex } from '../../lib/layer-pass'
import { hideFromScene, showInScene } from '../../lib/scene-visibility'
import { PrototypeWatch } from './linked-snapshot-watch'

const COUNT = 1000
/** A slice already spent: the watch reads its least and stops. */
const SPENT = Number.NEGATIVE_INFINITY
const geometry = new PlaneGeometry()
const material = new MeshBasicMaterial()

let index: LayerPassIndex
let meshes: Mesh[]
let watch: PrototypeWatch
beforeEach(() => {
  const scene = new Scene()
  meshes = Array.from({ length: COUNT }, () => new Mesh(geometry, material))
  scene.add(...meshes)
  index = new LayerPassIndex(scene, [0])
  watch = new PrototypeWatch()
  for (const mesh of meshes) {
    watch.mask(mesh)
    watch.draw(mesh)
  }
  watch.seal([scene])
})
afterEach(() => index.dispose())

/** Slices until the watch reports a change, or has read what was announced. */
function readAll() {
  let slices = 0
  do {
    slices++
    if (!watch.idle(SPENT)) return { slices, changed: true }
  } while (watch.unread && slices < COUNT)
  return { slices, changed: false }
}

test('an announced change on the last row is found over several slices', () => {
  hideFromScene(meshes[COUNT - 1]!, 'batched')
  const { slices, changed } = readAll()
  expect(changed).toBe(true)
  expect(slices).toBeGreaterThan(1)
})

test('a hold of one storey changes nothing, and is read once', () => {
  hideFromScene(meshes[COUNT - 1]!, 'distance-cull')
  expect(readAll().changed).toBe(false)
  expect(watch.unread).toBe(false)
  watch.idle(SPENT)
  expect(watch.unread).toBe(false)
})

test('a change behind the cursor is read again after the pass that missed it', () => {
  hideFromScene(meshes[COUNT - 1]!, 'distance-cull')
  expect(watch.idle(SPENT)).toBe(true)
  expect(watch.unread).toBe(true)
  hideFromScene(meshes[0]!, 'batched')
  expect(readAll().changed).toBe(false)
  expect(readAll().changed).toBe(true)
})

test('an unbounded read sees an announced change at once', () => {
  hideFromScene(meshes[COUNT - 1]!, 'batched')
  expect(watch.changed()).toBe(true)
  showInScene(meshes[COUNT - 1]!, 'batched')
  expect(watch.changed()).toBe(false)
})
