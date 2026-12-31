import { expect, test } from 'bun:test'
import { ImportedMeshNode, LevelNode, registerNode, useScene } from '@pascal-app/core'
import { act, create } from '@react-three/test-renderer'
import { Raycaster, Vector3 } from 'three'
import {
  CompiledNodeChildren,
  createTestEngine,
  GeometrySystem,
  installMountedScene,
  syncCompiledFrames,
  ViewerIsland,
} from '../../__tests__/harness'
import { importedMeshRenderDefinition } from '../definition.render'

installMountedScene()
test('opaque imports share a page while placement, glass and picking stay independent', async () => {
  registerNode(importedMeshRenderDefinition)
  const level = LevelNode.parse({ id: 'level_base', children: ['imesh_a', 'imesh_b', 'imesh_c'] })
  const meshes = level.children.map((id, i) =>
    ImportedMeshNode.parse({
      id,
      parentId: level.id,
      position: [i * 2, 0, 0],
      primitives: [
        {
          positions: [0, 0, 0, 1, 0, 0, 0, i + 1, 0],
          indices: [0, 1, 2],
          color: '#ebe9de',
          opacity: i === 2 ? 0.4 : 1,
        },
      ],
    }),
  )
  useScene.setState({
    nodes: Object.fromEntries([level, ...meshes].map((node) => [node.id, node])),
    rootNodeIds: [level.id],
  })
  const { engine } = await createTestEngine({ paused: true, externalLoop: true })
  const view = await create(
    <ViewerIsland engine={engine} drivesFrames={false} paused>
      <CompiledNodeChildren ids={level.children} />
      <GeometrySystem />
    </ViewerIsland>,
  )
  const settle = async (action?: () => void) =>
    act(async () => {
      action?.()
      await engine.documentCompiler!.settle(() => Promise.resolve())
      await view.advanceFrames(1, 1 / 60)
      syncCompiledFrames()
    })
  const compiler = engine.compiler
  const slot = (id: string) =>
    compiler.identity.slots.get([...compiler.identity.nodes.get(id)!][0]!)!
  const pick = (x: number) =>
    compiler.pick(new Raycaster(new Vector3(x, 0.1, 2), new Vector3(0, 0, -1)))[0]?.object.userData
      .nodeId
  try {
    await settle()
    expect(slot('imesh_a').pageId).toBe(slot('imesh_b').pageId)
    expect(slot('imesh_c').pageId).not.toBe(slot('imesh_b').pageId)
    expect(slot('imesh_c').primitive.material.transparent).toBe(true)
    expect(pick(0.1)).toBe('imesh_a')
    expect(pick(2.1)).toBe('imesh_b')
    await settle(() => useScene.getState().updateNode(meshes[0]!.id, { position: [6, 0, 0] }))
    expect(pick(0.1)).toBeUndefined()
    expect(pick(2.1)).toBe('imesh_b')
    expect(pick(6.1)).toBe('imesh_a')
  } finally {
    await view.unmount()
    await engine.dispose()
  }
})
