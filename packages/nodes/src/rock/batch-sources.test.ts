import { afterEach, expect, test } from 'bun:test'
import { RockNode, sceneRegistry } from '@pascal-app/core'
import { BoxGeometry, Group, LOD, Mesh, Vector3 } from 'three'
import { RockSources, rockLodDistance } from './batch-sources'

afterEach(() => sceneRegistry.clear())

const node = RockNode.parse({
  id: 'rock_a',
  height: 2,
  polygon: [
    [-1, -1],
    [1, -1],
    [1, 1],
    [-1, 1],
  ],
})

function settledRock() {
  const root = new Group()
  const host = new Group()
  const lod = new LOD()
  const nearMesh = new Mesh(new BoxGeometry())
  const farMesh = new Mesh(new BoxGeometry())
  const hiddenHost = new Group()
  hiddenHost.visible = false
  lod.addLevel(nearMesh, 0).addLevel(farMesh, 12)
  host.add(lod)
  host.updateMatrixWorld(true)
  const sources = new RockSources({ getState: () => null })
  sources.remember(
    root,
    [{ id: node.id, node, host, lod, nearMesh, farMesh, shadowMesh: null }],
    [hiddenHost],
  )
  const farState = new Map([[node.id as string, false]])
  const stands = (x: number, isOrtho = false) =>
    sources.stands(root, new Vector3(x, 0, 0), isOrtho, farState)
  return { host, lod, nearMesh, hiddenHost, farState, stands }
}

test('a settled rock is left alone until the eye crosses its LOD band', () => {
  const { stands, farState } = settledRock()
  const lodDistance = rockLodDistance(node)
  expect(stands(0)).toBe(true)
  expect(stands(lodDistance * 1.09)).toBe(true)
  expect(stands(lodDistance * 1.11)).toBe(false)
  expect(stands(lodDistance * 1.11, true)).toBe(true)
  farState.set(node.id, true)
  expect(stands(lodDistance * 0.91)).toBe(true)
  expect(stands(lodDistance * 0.89)).toBe(false)
})

test.each<[string, (rock: ReturnType<typeof settledRock>) => void]>([
  ['a rock moved in place', ({ host }) => host.position.setX(1)],
  [
    'a rebuilt mesh',
    ({ nearMesh }) => {
      nearMesh.geometry = new BoxGeometry(2, 1, 1)
    },
  ],
  ['a replaced LOD', ({ host, lod }) => host.remove(lod)],
  [
    'a hidden rock shown again',
    ({ hiddenHost }) => {
      hiddenHost.visible = true
    },
  ],
])('%s is batched again', (_, change) => {
  const rock = settledRock()
  expect(rock.stands(0)).toBe(true)
  change(rock)
  expect(rock.stands(0)).toBe(false)
})
