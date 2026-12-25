import { expect, spyOn, test } from 'bun:test'
import {
  ElementNode,
  ItemNode,
  LevelNode,
  nodeRegistry,
  sceneRegistry,
  useLiveTransforms,
  useScene,
} from '@pascal-app/core'
import { create } from '@react-three/test-renderer'
import { BoxGeometry, Group, Matrix4, MeshStandardMaterial } from 'three'
import { RenderCompiler } from '../../engine/compiler/render-compiler'
import { followBelowGrade, followGroundWindowBox } from '../../ui/lib/below-grade'
import { GeometrySystem } from '../geometry/geometry-system'
import { FloorElevationSystem } from './floor-elevation-system'

test('mounted floor previews and viewer subscriptions avoid document and shared dirty walks', async () => {
  const restore = nodeRegistry._snapshot()
  const previous = useScene.document.snapshot()
  const level = LevelNode.parse({ id: 'level_drag' })
  const item = ItemNode.parse({
    id: 'item_drag',
    parentId: level.id,
    asset: {
      id: 'chair',
      name: 'Chair',
      category: 'chair',
      src: '/chair.glb',
      dimensions: [1, 1, 1],
    },
  })
  const element = ElementNode.parse({
    id: 'element_drag',
    bimClass: 'column',
    parentId: level.id,
    containedIn: level.id,
  })
  const mesh = new Group()
  nodeRegistry._reset()
  nodeRegistry._register({
    kind: 'item',
    schemaVersion: 1,
    schema: ItemNode,
    capabilities: {
      floorPlaced: { footprint: () => ({ dimensions: [1, 1, 1], rotation: [0, 0, 0] }) },
    },
  } as never)
  useScene.getState().unloadScene()
  useScene.document.transact({ origin: 'host', history: 'ignore' }, (tx) =>
    tx.createNodes([level, item, element].map((node) => ({ node }))),
  )
  sceneRegistry.nodes.set(item.id, mesh)
  sceneRegistry.byType.item!.add(item.id)
  const cancelAnimationFrame = globalThis.cancelAnimationFrame
  globalThis.cancelAnimationFrame ??= () => {}
  const renderer = await create(
    <>
      <FloorElevationSystem />
      <GeometrySystem />
    </>,
  )
  const grade = followBelowGrade(),
    ground = followGroundWindowBox()
  const dirty = useScene.getState().dirtyNodes
  const iterate = spyOn(dirty, Symbol.iterator)
  const visit = spyOn(dirty, 'forEach')
  try {
    const scans = useScene.document.diagnostics.nodeEnumerations
    useScene.getState().updateNode(element.id, { name: 'Renamed' })
    const committed = useScene.document.diagnostics.nodeEnumerations
    dirty.add(item.id)
    useLiveTransforms.getState().set(item.id, { position: [0, 2, 1], rotation: 0 })
    await renderer.advanceFrames(3, 1 / 60)
    expect(mesh.position.y).toBe(2)
    expect(useScene.document.get(item.id)).toMatchObject({ position: item.position })
    expect([committed, useScene.document.diagnostics.nodeEnumerations]).toEqual([scans, scans])
    expect(iterate).not.toHaveBeenCalled()
    expect(visit).not.toHaveBeenCalled()
  } finally {
    iterate.mockRestore()
    visit.mockRestore()
    grade()
    ground()
    await renderer.unmount()
    globalThis.cancelAnimationFrame = cancelAnimationFrame
    useLiveTransforms.getState().clear(item.id)
    sceneRegistry.nodes.delete(item.id)
    sceneRegistry.byType.item!.delete(item.id)
    restore()
    useScene.document.load(previous)
  }
})

test('31,800 compiler frames cost zero fallback lookups on mount, registry churn, preview and idle', async () => {
  const previous = useScene.document.snapshot()
  const level = LevelNode.parse({ id: 'level_placements' })
  const item = ItemNode.parse({
    parentId: level.id,
    asset: {
      id: 'chair',
      name: 'Chair',
      category: 'chair',
      src: '/chair.glb',
      dimensions: [1, 1, 1],
    },
  })
  const ids = Array.from({ length: 31_800 }, (_, i) => `item_compiled_${i}` as const)
  useScene.setState({
    nodes: {
      [level.id]: { ...level, children: ids },
      ...Object.fromEntries(ids.map((id) => [id, { ...item, id }])),
    },
    rootNodeIds: [level.id],
  })
  const compiler = new RenderCompiler(new Group())
  compiler.connectRegistry(sceneRegistry)
  const revision = useScene.document.revision()
  compiler.expectRevision(revision)
  const box = new BoxGeometry()
  const material = new MeshStandardMaterial()
  const part = {
    partId: 'seat',
    materialSlot: 'fabric',
    positions: box.attributes.position!.array as Float32Array,
    normals: box.attributes.normal!.array as Float32Array,
    indices: box.index!.array as Uint16Array,
    bounds: [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5] as const,
  }
  compiler.apply({
    revision,
    upsert: ids.map((nodeId, i) => ({
      key: nodeId,
      address: nodeId,
      nodeId,
      storeyId: level.id,
      geometryHash: 'chair',
      material,
      part,
      matrix: new Matrix4().makeTranslation(i % 200, 0, Math.floor(i / 200)),
    })),
  })
  const frame = compiler.standIns.get(ids[0]!)!
  expect(compiler.standIns.size).toBe(ids.length)
  expect(useScene.document.byKind('item')).toHaveLength(ids.length)
  const lookup = spyOn(sceneRegistry.nodes, 'get')
  const iterate = spyOn(sceneRegistry.nodes, 'keys')
  const read = spyOn(useScene.document, 'get')
  const renderer = await create(<FloorElevationSystem />)
  try {
    await renderer.advanceFrames(2, 1 / 60)
    sceneRegistry.nodes.set('item_churn', frame)
    useLiveTransforms.getState().set(ids[0] as never, { position: [0, 8, 0], rotation: 0 })
    await renderer.advanceFrames(3, 1 / 60)
    useLiveTransforms.getState().clear(ids[0] as never)
    await renderer.advanceFrames(3, 1 / 60)
    expect(read.mock.calls.filter(([id]) => id.startsWith('item_compiled_'))).toHaveLength(0)
    expect(lookup).not.toHaveBeenCalled()
    expect(iterate).not.toHaveBeenCalled()
    expect(sceneRegistry.mounted.has(ids[0]!)).toBe(false)
    expect(frame.position.y).toBe(0)
  } finally {
    read.mockRestore()
    lookup.mockRestore()
    iterate.mockRestore()
    await renderer.unmount()
    sceneRegistry.nodes.delete('item_churn')
    compiler.clear()
    box.dispose()
    material.dispose()
    useScene.document.load(previous)
  }
}, 120_000)
