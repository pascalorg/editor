import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeDefinition,
  nodeRegistry,
  registerNode,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import { act, create } from '@react-three/test-renderer'
import { BoxGeometry, Group, Mesh, MeshBasicMaterial } from 'three'
import { InitialPresentation } from '../../lib/initial-presentation'
import { GeometrySystem } from '../../systems/geometry/geometry-system'
import { readSceneGuard } from '../viewer/viewer-render-resources'
import { SceneRenderer } from './scene-renderer'

const definition = (kind: string) =>
  ({
    kind,
    schemaVersion: 1,
    schema: {},
    category: 'furnishing',
    defaults: () => ({}),
    capabilities: {},
    geometry: () => new Group().add(new Mesh(new BoxGeometry(), new MeshBasicMaterial())),
  }) as unknown as AnyNodeDefinition

const node = (id: string, type: string) =>
  ({
    object: 'node',
    id,
    type,
    parentId: null,
    visible: true,
    metadata: {},
    position: [0, 0, 0],
    rotation: [0, 0, 0],
  }) as unknown as AnyNode
const wall = node('marks_known', 'marks-known')
const plant = node('marks_plant', 'marks-plant')

const waiting = () => [...useScene.getState().dirtyNodes]
let restoreRegistry: () => void
let renderer: Awaited<ReturnType<typeof create>> | undefined

async function mount() {
  renderer = await create(
    <>
      <SceneRenderer />
      <GeometrySystem />
    </>,
  )
  await settle()
}
async function settle() {
  await act(async () => {
    await new Promise<void>((resolve) => setImmediate(resolve))
  })
  await renderer!.advanceFrames(3, 1 / 60)
}
const load = (...nodes: AnyNode[]) =>
  useScene.setState({
    nodes: Object.fromEntries(nodes.map((each) => [each.id, each])),
    rootNodeIds: nodes.map(({ id }) => id),
  })

beforeEach(() => {
  restoreRegistry = nodeRegistry._snapshot()
  registerNode(definition('marks-known'))
  useScene.getState().dirtyNodes.clear()
  load(wall, plant)
  for (const { id } of [wall, plant]) useScene.getState().markDirty(id)
})

afterEach(async () => {
  await renderer?.unmount()
  renderer = undefined
  useScene.getState().unloadScene()
  sceneRegistry.clear()
  restoreRegistry()
})

test('a node no plugin registers leaves nothing waiting, before the viewer mounts and after', async () => {
  expect(waiting()).toEqual([wall.id, plant.id])
  await mount()
  expect(waiting()).toEqual([])
  expect(sceneRegistry.nodes.get(wall.id)?.children).toHaveLength(1)

  await act(async () => useScene.getState().markDirty(plant.id))
  expect(waiting()).toEqual([])
})

test('a kind that registers later is marked again and built', async () => {
  await mount()
  await act(async () => registerNode(definition('marks-plant')))
  expect(waiting()).toEqual([plant.id])
  await settle()
  expect(waiting()).toEqual([])
  expect(sceneRegistry.nodes.get(plant.id)?.children).toHaveLength(1)
})

test('a change of quality ends, although the scene holds a kind nobody draws', async () => {
  // While a picture counts as loading, a new tier's programs are built on the side and the last
  // picture stays up. One mark nobody clears froze the viewer on it.
  const presentation = new InitialPresentation()
  const draw = () => presentation.draw(() => {}, false, readSceneGuard())
  draw()
  expect(presentation.loading).toBe(true)
  await mount()
  draw()
  expect(presentation.loading).toBe(false)
  presentation.startOver()
  draw()
  expect(presentation.loading).toBe(false)
})
