import { afterEach, beforeEach, expect, test } from 'bun:test'
import { nodeRegistry, sceneRegistry, useScene } from '@pascal-app/core'
import {
  Bone,
  BoxGeometry,
  Float32BufferAttribute,
  Group,
  InstancedMesh,
  Mesh,
  MeshBasicMaterial,
  Skeleton,
  SkinnedMesh,
} from 'three'
import { robotBatchable } from './batchable'
import { collectBatchCandidate } from './candidates'

/**
 * A batch draws each mesh it holds with one rigid matrix: a loaded robot's instanced, skinned and
 * morph-target meshes would lose their copies, bones or morphs in it, so they keep their own draw
 * while its plain meshes batch.
 */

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

test("only a robot's plain meshes are batch candidates", () => {
  const material = new MeshBasicMaterial()
  const level = new Group()
  const robot = new Group()
  robot.userData.robotSettled = true
  level.add(robot)
  const plain = new Mesh(new BoxGeometry(), material)
  const instanced = new InstancedMesh(new BoxGeometry(), material, 4)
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
  expect(collectBatchCandidate('robot_b')?.entries.map((entry) => entry.mesh)).toEqual([plain])
})
