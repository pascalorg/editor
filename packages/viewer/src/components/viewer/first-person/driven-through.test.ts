import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  nodeRegistry,
  registerNode,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import { BoxGeometry, Mesh, MeshBasicMaterial, type Raycaster, Scene, Vector3 } from 'three'
import type { ViewerEngine } from '../../../engine/viewer-engine'
import { createProbe } from './drive-probe'

const restoreRegistry = nodeRegistry._snapshot()

beforeEach(() => {
  for (const [kind, viewer] of [
    ['test:hay', { drivenThrough: true }],
    ['test:block', { family: 'site' }],
    ['test:pond', undefined],
  ])
    registerNode({
      kind,
      schemaVersion: 1,
      category: 'site',
      capabilities: {},
      extensions: { 'pascal:viewer': viewer },
    } as never)
})

afterEach(() => {
  sceneRegistry.clear()
  restoreRegistry()
  useScene.setState({ nodes: {}, rootNodeIds: [] } as never)
})

/** Metres to a box of this kind whose face is 5 m ahead, with its own mesh or compiled. */
function distanceTo(type: string, compiled: boolean) {
  const node = { id: 'thing_a', type } as unknown as AnyNode
  useScene.setState({ nodes: { [node.id]: node } } as never)
  const mesh = new Mesh(new BoxGeometry(6, 2, 1), new MeshBasicMaterial())
  mesh.position.set(0, 1, -5.5)
  mesh.userData.nodeId = node.id
  const scene = new Scene().add(mesh)
  scene.updateMatrixWorld(true)
  if (!compiled) {
    sceneRegistry.nodes.set(node.id as AnyNodeId, mesh)
    sceneRegistry.byType[type]!.add(node.id)
  }
  const engine = { compiler: { pick: (ray: Raycaster) => ray.intersectObject(mesh) } }
  const probe = compiled
    ? createProbe(new Scene(), engine as unknown as ViewerEngine, [], () => undefined)
    : createProbe(scene, null, [], () => undefined)
  return probe.cast(new Vector3(0, 1, 0), new Vector3(0, 0, -1), 20, false)
}

describe.each([
  ['live', false],
  ['compiled', true],
])('a car and a thing in its way, %s', (_, compiled) => {
  test('goes through a kind that says so', () => {
    expect(distanceTo('test:hay', compiled)).toBe(Number.POSITIVE_INFINITY)
  })

  test('stops at every other, whatever its name makes one think', () => {
    for (const kind of ['test:block', 'test:pond'])
      expect(distanceTo(kind, compiled), kind).toBeCloseTo(5, 6)
  })
})
