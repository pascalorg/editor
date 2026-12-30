import { afterEach, expect, test } from 'bun:test'
import { sceneRegistry, type TreeForm, TreeNode } from '@pascal-app/core'
import { SCENE_LAYER, useViewer } from '@pascal-app/viewer'
import { type Mesh, type MeshStandardMaterial, PerspectiveCamera, Scene } from 'three'
import { TreeBatches } from './batch'
import { treeDetailFor } from './detail'
import { buildTreeGeometry, disposeTreeResources } from './geometry'

const scene = new Scene()
const batches = new TreeBatches(scene)

function plant(id: string, x: number, form: TreeForm = 'round') {
  const node = TreeNode.parse({ id, form, seed: 11, position: [x, 0, 0] })
  const root = buildTreeGeometry(node)
  root.position.set(x, 0, 0)
  scene.add(root)
  sceneRegistry.nodes.set(id, root)
  sceneRegistry.byType.tree!.add(id)
  return root.getObjectByName('tree-near') as Mesh
}

const drawsItself = (mesh: Mesh) => mesh.layers.isEnabled(SCENE_LAYER)
const batchesIn = () => scene.children.filter((child) => child.name === 'tree-batch')

afterEach(() => {
  batches.dispose()
  useViewer.setState({ hoveredId: null })
  for (const child of [...scene.children]) {
    disposeTreeResources(child)
    child.removeFromParent()
  }
  sceneRegistry.clear()
})

test('settled trees draw in one batch, a hovered tree draws itself and a capture gets them all', () => {
  const camera = new PerspectiveCamera(50, 16 / 9, 0.1, 1000)
  camera.position.set(0, 2, -20)
  camera.updateMatrixWorld()
  const a = plant('tree_a', 0)
  const b = plant('tree_b', 6)

  batches.update(camera, 0)
  // Still inside the quiet window: each tree draws itself.
  expect(batchesIn()).toHaveLength(0)
  expect(drawsItself(a) && drawsItself(b)).toBe(true)

  batches.update(camera, 1000)
  batches.update(camera, 1001)
  expect(batchesIn()).toHaveLength(1)
  expect(drawsItself(a) || drawsItself(b)).toBe(false)

  useViewer.setState({ hoveredId: 'tree_a' as never })
  batches.update(camera, 1002)
  expect(drawsItself(a)).toBe(true)
  expect(drawsItself(b)).toBe(false)

  batches.releaseAll(1003, 350)
  expect(batchesIn()).toHaveLength(0)
  expect(drawsItself(a) && drawsItself(b)).toBe(true)
})

test('palms batch apart from the trees they stand among, since their fronds have an atlas', () => {
  const camera = new PerspectiveCamera(50, 16 / 9, 0.1, 1000)
  plant('tree_a', 0)
  plant('tree_b', 6, 'palm')
  plant('tree_c', 12, 'palm')
  batches.update(camera, 0)
  batches.update(camera, 1000)
  const maps = batchesIn().map((batch) => (batch as Mesh<never, MeshStandardMaterial>).material.map)
  expect(maps.map((map) => map?.name).sort()).toEqual([
    'Palm fronds and bark',
    'Tree sprigs and bark',
  ])
})

test('deleting batched trees lets go of their meshes without a capture or an unmount', () => {
  const camera = new PerspectiveCamera(50, 16 / 9, 0.1, 1000)
  const unplant = (id: string) => {
    const root = sceneRegistry.nodes.get(id)!
    disposeTreeResources(root)
    root.removeFromParent()
    sceneRegistry.nodes.delete(id)
    sceneRegistry.byType.tree!.delete(id)
  }
  const cached = () => [...batches['meshes'].keys()]
  plant('tree_a', 0)
  plant('tree_b', 6)

  batches.update(camera, 0)
  batches.update(camera, 1000)
  expect(batchesIn()).toHaveLength(1)
  expect(cached()).toEqual(['tree_a', 'tree_b'])

  unplant('tree_a')
  batches.update(camera, 1001)
  expect(cached()).toEqual(['tree_b'])

  unplant('tree_b')
  batches.update(camera, 1002)
  expect(cached()).toEqual([])
  batches.update(camera, 2000)
  expect(batchesIn()).toHaveLength(0)
})

test('a tree switches to its far level when small on screen, with a margin before it comes back', () => {
  expect(treeDetailFor(0.2, 'near')).toBe('near')
  expect(treeDetailFor(0.05, 'near')).toBe('far')
  expect(treeDetailFor(0.065, 'far')).toBe('far')
  expect(treeDetailFor(0.2, 'far')).toBe('near')
})
