import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeDefinition,
  nodeRegistry,
  registerNode,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import { useFrame } from '@react-three/fiber'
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

/** A plugin's own renderer and system: unlike `geometry`, only the mark says there is work. */
const built: string[] = []
const pluginDefinition = (kind: string) =>
  ({
    ...definition(kind),
    geometry: undefined,
    renderer: { kind: 'parametric', module: async () => ({ default: () => null }) },
  }) as unknown as AnyNodeDefinition
function PluginSystem() {
  useFrame(() => {
    const { nodes, dirtyNodes, clearDirty } = useScene.getState()
    for (const id of [...dirtyNodes]) {
      if (!nodes[id] || !nodeRegistry.forNode(nodes[id])?.renderer) continue
      built.push(id)
      clearDirty(id)
    }
  })
  return null
}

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
      <PluginSystem />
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
  built.length = 0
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

test('a kind that registers after the renderer was mounted again is still built', async () => {
  await mount()
  // As when the viewer wraps its scene in another component: the systems stay.
  await renderer!.update(
    <>
      <group>
        <SceneRenderer />
      </group>
      <GeometrySystem />
      <PluginSystem />
    </>,
  )
  await settle()
  expect(waiting()).toEqual([])
  await act(async () => registerNode(pluginDefinition('marks-plant')))
  await settle()
  expect(built).toEqual([plant.id])
})

test('a kind that registers while no renderer is mounted is built by the next one', async () => {
  await mount()
  await renderer!.unmount()
  registerNode(pluginDefinition('marks-plant'))
  await mount()
  expect(built).toEqual([plant.id])
})

test('the marks of a scene go with it', async () => {
  await mount()
  const next = node('marks_next', 'marks-plant')
  await act(async () => {
    useScene.getState().unloadScene()
    load(next)
    useScene.getState().markDirty(next.id)
  })
  expect(waiting()).toEqual([])
  await renderer!.unmount()
  expect(waiting()).toEqual([next.id])
  await mount()
  expect(waiting()).toEqual([])
  await act(async () => registerNode(pluginDefinition('marks-plant')))
  await settle()
  expect(built).toEqual([next.id])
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
