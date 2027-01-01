import { expect, spyOn, test } from 'bun:test'
import {
  FenceGateNode,
  FenceNode,
  LevelNode,
  SlabNode,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { Group } from 'three'
import { installMountedScene, mount, settle } from '../__tests__/harness'
import FenceSystems from './system'

installMountedScene({ nodes: [] })

test('surface followers skip idle scans and notice replaced geometry and remounted supports', async () => {
  const support = () => {
    const output = new Group()
    output.userData.__fromGeometry = true
    return new Group().add(output)
  }
  const slab = support()
  sceneRegistry.nodes.set('slab_a', slab)
  const nodes = [
    LevelNode.parse({ id: 'level_a', children: ['slab_a', 'fence_a'] }),
    SlabNode.parse({
      id: 'slab_a',
      parentId: 'level_a',
      polygon: [
        [0, 0],
        [4, 0],
        [4, 4],
      ],
    }),
    FenceNode.parse({
      id: 'fence_a',
      parentId: 'level_a',
      start: [0, 0],
      end: [4, 0],
      curveOffset: 1,
      children: ['fence-gate_a'],
    }),
    FenceGateNode.parse({ id: 'fence-gate_a', parentId: 'fence_a' }),
  ]
  useScene.setState({ nodes: Object.fromEntries(nodes.map((node) => [node.id, node])) as never })
  const { clearDirty } = useScene.getState()
  const marked = () => [...useScene.getState().dirtyNodes].sort()
  const clear = () => {
    for (const id of marked()) clearDirty(id)
  }
  clear()
  const renderer = await mount(<FenceSystems />)
  const reads = spyOn(sceneRegistry.nodes, 'get')
  try {
    await settle(renderer, 1)
    expect(marked()).toEqual(['fence-gate_a', 'fence_a'])
    reads.mockClear()
    clear()
    await settle(renderer, 30)
    expect(reads.mock.calls.some(([id]) => id === 'slab_a')).toBe(false)
    expect(marked()).toEqual([])
    slab.clear().add(support().children[0]!)
    useViewer.getState().bumpGeometryRevision()
    await settle(renderer, 1)
    expect(marked()).toEqual(['fence-gate_a', 'fence_a'])
    clear()
    useViewer.getState().bumpGeometryRevision()
    await settle(renderer, 1)
    expect(marked()).toEqual([])
    sceneRegistry.nodes.set('slab_a', support())
    await settle(renderer, 1)
    expect(marked()).toEqual(['fence-gate_a', 'fence_a'])
  } finally {
    reads.mockRestore()
    await renderer.unmount()
  }
})
