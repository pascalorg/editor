import { afterEach, beforeEach, expect, test } from 'bun:test'
import { type AnyNode, nodeRegistry, sceneRegistry } from '@pascal-app/core'
import { Box3, BoxGeometry, Mesh, type Object3D, Vector3 } from 'three'
import { expandByNode, landscapeBounds } from './landscape-bounds'

let restore = () => {}
const register = (kind: string, viewer: object) =>
  nodeRegistry._register({
    kind,
    schemaVersion: 1,
    capabilities: {},
    extensions: { 'pascal:viewer': viewer },
  } as never)

beforeEach(() => {
  restore = nodeRegistry._snapshot()
  // A ground that a camera frames its own way, and that stands for itself only where sculpted.
  register('plugin:ground', {
    family: 'site',
    framing: {
      stands: (node: { sculpted?: boolean }) => node.sculpted === true,
      expand: (bounds: Box3, object: Object3D) =>
        bounds.union(new Box3(new Vector3(-10, 0, -10), new Vector3(10, object.scale.y, 10))),
    },
  })
  register('plugin:cactus', { family: 'site' })
  register('plugin:chair', { family: 'items' })
})
afterEach(() => {
  sceneRegistry.clear()
  restore()
})

function node(id: string, kind: string, x: number, more: object = {}) {
  const mesh = new Mesh(new BoxGeometry(2, 2, 2))
  mesh.position.x = x
  mesh.updateMatrixWorld(true)
  sceneRegistry.nodes.set(id, mesh)
  return { id, type: `plugin:${kind}`, parentId: null, ...more } as unknown as AnyNode
}

test('a flat, bare lot has nothing to show, and what stands in a house is no landscape', () => {
  expect(landscapeBounds([node('g', 'ground', 0), node('c', 'chair', 40)]).isEmpty()).toBe(true)
})

test('sculpted ground is framed its own way, without what it draws past the lot', () => {
  const ground = node('g', 'ground', 500, { sculpted: true })
  const bounds = landscapeBounds([ground, node('c', 'chair', 40)])
  expect([bounds.min.x, bounds.max.x]).toEqual([-10, 10])
})

test('what grows on a flat lot is shown with it, whatever its kind', () => {
  const bounds = landscapeBounds([node('g', 'ground', 0), node('p', 'cactus', 20)])
  expect([bounds.min.x, bounds.max.x]).toEqual([-10, 21])
})

test('a node of a kind without a framing of its own is framed by its box', () => {
  const chair = node('c', 'chair', 40)
  const bounds = new Box3()
  expandByNode(bounds, chair, sceneRegistry.nodes.get('c')!)
  expect([bounds.min.x, bounds.max.x]).toEqual([39, 41])
})
