/** Which pending work may hold a floor's surfaces out of their batch: the walls of that floor. */
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  LevelNode,
  nodeRegistry,
  SlabNode,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import * as viewerExports from '@pascal-app/viewer'
import { SCENE_LAYER, useViewer } from '@pascal-app/viewer'
import { BoxGeometry, Group, Mesh, MeshBasicMaterial } from 'three'
import { surfaceBatchable } from './batchable'
import { resetNodeBatchState, runBatchFrame } from './system'

let now = 0
let restore: (() => void)[] = []
const wakeRef: { current: ReturnType<typeof setTimeout> | null } = { current: null }
const originalViewer = useViewer.getState()

beforeEach(() => {
  now = 0
  const clock = spyOn(performance, 'now').mockImplementation(() => now)
  restore = [() => clock.mockRestore(), nodeRegistry._snapshot()]
  nodeRegistry._register({
    kind: 'slab',
    elementBase: true,
    schemaVersion: 2,
    capabilities: { batchable: surfaceBatchable },
  } as never)
  sceneRegistry.clear()
  resetNodeBatchState()
  useViewer.setState({
    selection: { ...originalViewer.selection, selectedIds: [], levelId: null },
    previewSelectedIds: [],
    externalSelectedIds: [],
    hoveredId: null,
    levelMode: 'stacked',
  } as never)
})

afterEach(() => {
  resetNodeBatchState()
  if (wakeRef.current) clearTimeout(wakeRef.current)
  wakeRef.current = null
  for (const undo of restore) undo()
  sceneRegistry.clear()
  useScene.setState({ nodes: {}, dirtyNodes: new Set(), rootNodeIds: [] } as never)
  useViewer.setState(originalViewer)
})

function storeys() {
  const material = new MeshBasicMaterial()
  const nodes: Record<string, AnyNode> = {}
  const [ground, upper] = ['level_ground', 'level_upper'].map((levelId, storey) => {
    const root = new Group()
    nodes[levelId] = LevelNode.parse({ id: levelId, level: storey })
    sceneRegistry.nodes.set(levelId, root)
    sceneRegistry.byType.level!.add(levelId)
    return [0, 1, 2].map((i) => {
      const id = `slab_${storey}${i}`
      nodes[id] = SlabNode.parse({ id, parentId: levelId, polygon: [] })
      const mesh = new Mesh(new BoxGeometry(), material)
      root.add(mesh)
      sceneRegistry.nodes.set(id, mesh)
      sceneRegistry.byType.slab!.add(id)
      return mesh
    })
  }) as [Mesh[], Mesh[]]
  useScene.setState({ nodes, dirtyNodes: new Set() } as never)
  for (const id of Object.keys(nodes)) useScene.getState().clearDirty(id as AnyNodeId)
  return { ground, upper }
}

function settle() {
  runBatchFrame(() => {}, wakeRef)
  now += 181
  runBatchFrame(() => {}, wakeRef)
}
const batched = (mesh: Mesh) => !mesh.layers.isEnabled(SCENE_LAYER)

test('a wall pending on one storey holds the surfaces of that storey only', () => {
  const { ground, upper } = storeys()
  let pending = 2
  const walls = spyOn(viewerExports, 'getPendingWallCount').mockImplementation(
    (levelId?: string) => (levelId === 'level_ground' ? 0 : pending),
  )
  try {
    settle()
    expect(ground.every(batched)).toBe(true)
    expect(upper.some(batched)).toBe(false)
    pending = 0
    settle()
    expect(upper.every(batched)).toBe(true)
  } finally {
    walls.mockRestore()
  }
})

test('compiled frames other than walls, such as an opening being edited, hold no surface', () => {
  const { ground, upper } = storeys()
  const walls = spyOn(viewerExports, 'getPendingWallCount').mockReturnValue(0)
  const frames = spyOn(viewerExports, 'getPendingWallRebuildCount').mockReturnValue(3)
  try {
    settle()
    expect([...ground, ...upper].every(batched)).toBe(true)
  } finally {
    frames.mockRestore()
    walls.mockRestore()
  }
})
