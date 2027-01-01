import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import {
  ClassElementNode,
  ElementNode,
  nodeRegistry,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import { linkedVisualSources } from '@pascal-app/viewer'
import {
  Bone,
  BoxGeometry,
  Float32BufferAttribute,
  Group,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  Skeleton,
  SkinnedMesh,
} from 'three'
import { itemBatchable, robotBatchable } from './batchable'
import { collectBatchCandidate, compositeDescendantsBusy, getBatchableNodeIds } from './candidates'

/**
 * Time budgets are set on the reference machine, where this loop takes about 5 ms. A slower or
 * contended host (shared CI runners) scales a budget by how much slower it runs the same work,
 * measured right after the timed section.
 */
function budget(ms: number): number {
  const runs: number[] = []
  for (let r = 0; r < 5; r++) {
    const values = new Float64Array(4096)
    const started = performance.now()
    for (let i = 0; i < 8_000_000; i++) values[i & 4095] = Math.sqrt(values[i & 4095]! + i)
    runs.push(performance.now() - started)
  }
  return ms * Math.max(1, runs.sort((a, b) => a - b)[2]! / 5)
}

let restoreRegistry: () => void
beforeEach(() => {
  restoreRegistry = nodeRegistry._snapshot()
  nodeRegistry._register({
    kind: 'robot',
    schemaVersion: 1,
    capabilities: { batchable: robotBatchable },
  } as never)
  sceneRegistry.clear()
})
afterEach(() => {
  restoreRegistry()
  sceneRegistry.clear()
  useScene.setState({ nodes: {}, dirtyNodes: new Set(), rootNodeIds: [] } as never)
})

test('a robot batches rigid meshes and each instance while preserving skinning and morphs', () => {
  const material = new MeshBasicMaterial()
  const level = new Group()
  const robot = new Group()
  robot.userData.robotSettled = true
  level.add(robot)
  const plain = new Mesh(new BoxGeometry(), material)
  const instanced = new InstancedMesh(new BoxGeometry(), material, 4)
  for (let i = 0; i < instanced.count; i++)
    instanced.setMatrixAt(i, new Matrix4().makeTranslation(i, 0, 0))
  const skinned = new SkinnedMesh(new BoxGeometry(), material)
  skinned.bind(new Skeleton([new Bone()]))
  const morphing = new Mesh(new BoxGeometry(), material)
  morphing.geometry.morphAttributes.position = [
    new Float32BufferAttribute(morphing.geometry.getAttribute('position').array.slice(), 3),
  ]
  morphing.updateMorphTargets()
  robot.add(plain, instanced, skinned, morphing)
  sceneRegistry.nodes.set('level_b', level)
  sceneRegistry.nodes.set('robot_b', robot)
  useScene.setState({
    nodes: {
      level_b: { id: 'level_b', type: 'level', children: ['robot_b'] },
      robot_b: { id: 'robot_b', type: 'robot', parentId: 'level_b', visible: true },
    },
  } as never)
  const entries = collectBatchCandidate('robot_b')!.entries
  expect(entries.map((entry) => entry.mesh)).toEqual([plain, ...Array(4).fill(instanced)])
  expect(entries.slice(1).map((entry) => entry.matrixInLevel.elements[12])).toEqual([0, 1, 2, 3])
})

test('a busy hosted element defers its host, and checking every host stays linear in the scene', () => {
  const shapeSource = { kind: 'recipe' as const, recipeId: 'pascal:extruded-slab', version: 1 }
  const surface = {
    surfaceId: 'top',
    frame: { origin: [0, 0.2, 0], uAxis: [1, 0, 0], normal: [0, 1, 0] },
    polygon: [
      [-3, -3],
      [3, -3],
      [3, 3],
      [-3, 3],
    ],
    thickness: 0.2,
    cutMode: 'analytic-2d',
  }
  const nodes: Record<string, unknown> = {}
  const hosts = 20_000
  for (let i = 0; i < hosts; i++) {
    const host = ElementNode.parse({
      id: `element_h${i}`,
      bimClass: 'slab',
      containedIn: null,
      parentId: null,
      shapeSource,
      contracts: { hostsOpening: [surface] },
    })
    const opening = ClassElementNode.parse({
      id: `element_o${i}`,
      type: 'opening-element',
      containedIn: null,
      parentId: host.id,
      shapeSource: { kind: 'none' },
      hostedBy: { hostId: host.id, surfaceId: 'top', cutMode: 'through' },
    })
    nodes[host.id] = host
    nodes[opening.id] = opening
  }
  useScene.setState({ nodes } as never)
  const sceneNodes = useScene.getState().nodes as Record<string, never>
  const busy = (id: string) => id === 'element_o7'
  expect(compositeDescendantsBusy('element_h7', sceneNodes, busy)).toBe(true)
  expect(compositeDescendantsBusy('element_h8', sceneNodes, busy)).toBe(false)

  // A batch wave asks this of every element candidate; a scan of the scene per host was quadratic.
  const started = performance.now()
  let deferred = 0
  for (let i = 0; i < hosts; i++)
    if (compositeDescendantsBusy(`element_h${i}`, sceneNodes, busy)) deferred++
  expect(deferred).toBe(1)
  const elapsed = performance.now() - started
  expect(elapsed).toBeLessThan(budget(1000))
}, 240_000)

test('steady frames list mounted batch sources once and follow mount and document replacements', () => {
  const a = { id: 'robot_a', type: 'robot' }
  const b = { id: 'robot_b', type: 'robot' }
  useScene.setState({ nodes: { robot_a: a, robot_b: b } } as never)
  sceneRegistry.nodes.set(a.id, new Group())
  const keys = spyOn(sceneRegistry.mounted, 'keys')
  try {
    for (let i = 0; i < 60; i++) expect([...getBatchableNodeIds()]).toEqual([a.id])
    expect(keys).toHaveBeenCalledTimes(1)
    sceneRegistry.nodes.delete(a.id)
    sceneRegistry.nodes.set(b.id, new Group())
    expect([...getBatchableNodeIds()]).toEqual([b.id])
    useScene.setState({ nodes: { robot_a: a } } as never)
    expect(getBatchableNodeIds().size).toBe(0)
    useScene.setState({ nodes: { robot_b: b } } as never)
    expect([...getBatchableNodeIds()]).toEqual([b.id])
    nodeRegistry._register({ kind: 'robot', schemaVersion: 1, capabilities: {} } as never)
    expect(getBatchableNodeIds().size).toBe(0)
  } finally {
    keys.mockRestore()
  }
})

test('collectBatchCandidate marks linkedVisual for catalog items carrying asset.visualLods', () => {
  nodeRegistry._register({
    kind: 'item',
    schemaVersion: 1,
    capabilities: { batchable: itemBatchable },
  } as never)
  const level = new Group()
  const itemGroup = new Group()
  itemGroup.userData.itemModelSettled = true
  const holder = new Group()
  linkedVisualSources.set(holder, {} as never)
  const mesh = new Mesh(new BoxGeometry(), new MeshBasicMaterial())
  holder.add(mesh)
  itemGroup.add(holder)
  level.add(itemGroup)
  sceneRegistry.nodes.set('level_v', level)
  sceneRegistry.nodes.set('item_v', itemGroup)
  useScene.setState({
    nodes: {
      level_v: { id: 'level_v', type: 'level', children: ['item_v'] },
      item_v: {
        id: 'item_v',
        type: 'item',
        parentId: 'level_v',
        visible: true,
        scale: [1, 1, 1],
        position: [0, 0, 0],
        rotation: [0, 0, 0],
        asset: {
          id: 'cat',
          category: 'chair',
          name: 'Cat',
          thumbnail: '',
          src: '/base.glb',
          dimensions: [1, 1, 1],
          visualLods: {
            version: 1,
            bounds: { min: [-0.5, 0, -0.5], max: [0.5, 1, 0.5] },
            base: { url: '/base.glb', hash: 'a'.repeat(64), triangles: 1000 },
            far: { url: '/far.glb', hash: 'b'.repeat(64), triangles: 40 },
          },
        },
      },
    },
  } as never)
  try {
    const candidate = collectBatchCandidate('item_v')
    expect(candidate?.entries.map((entry) => entry.linkedVisual)).toEqual([true])
  } finally {
    linkedVisualSources.delete(holder)
  }
})
