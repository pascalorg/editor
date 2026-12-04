import { afterEach, beforeEach, expect, test } from 'bun:test'
import { nodeRegistry, sceneRegistry, useScene } from '@pascal-app/core'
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
import { robotBatchable } from './batchable'
import { collectBatchCandidate } from './candidates'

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
