import { expect, test } from 'bun:test'
import {
  type AnyNode,
  clearSceneHistory,
  DormerNode,
  emitter,
  getRoofSegmentSurfaceY,
  LevelNode,
  RoofNode,
  RoofSegmentNode,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import {
  getActiveSnapContext,
  PlacementFamilyTool,
  useEditor,
  useInteractionScope,
} from '@pascal-app/editor'
import { generateRoofSegmentGeometry, useViewer } from '@pascal-app/viewer'
import { act } from '@react-three/test-renderer'
import { DoubleSide, Group, Mesh, MeshBasicMaterial, Raycaster, Vector3 } from 'three'
import { installMountedScene, mount } from '../__tests__/harness'
import { builtinPlugin } from '../index'

function coveringPoint(segment: RoofSegmentNode, x: number): [number, number, number] {
  // Pointer events hit the finished native covering, not the bare structural
  // datum. Moving accessories are transient, so their cutters are not rendered.
  const geometry = generateRoofSegmentGeometry(segment)
  const material = new MeshBasicMaterial({ side: DoubleSide })
  const mesh = new Mesh(
    geometry,
    Array.from({ length: 8 }, () => material),
  )
  mesh.updateMatrixWorld(true)
  try {
    const hit = new Raycaster(new Vector3(x, 100, 1), new Vector3(0, -1, 0))
      .intersectObject(mesh)
      .find((entry) => entry.face?.materialIndex === 3 && entry.face.normal.y > 0)
    if (!hit) throw new Error('Expected a native gable covering at the drag cursor')
    expect(hit.point.y).toBeGreaterThan(getRoofSegmentSurfaceY(segment, x, 1))
    return hit.point.toArray()
  } finally {
    geometry.dispose()
    material.dispose()
  }
}

installMountedScene()
for (const kind of [
  'box-vent',
  'cupola',
  'dormer',
  'eyebrow-vent',
  'gutter',
  'ridge-vent',
  'skylight',
  'solar-panel',
  'turbine-vent',
]) {
  for (const mode of ['off', 'grid', 'force'] as const) {
    test(`${kind} ${mode} move preserves metadata and follows snapping mode`, async () => {
      const level = LevelNode.parse({})
      const roof = RoofNode.parse({ parentId: level.id })
      const segment = RoofSegmentNode.parse({
        parentId: roof.id,
        roofType: 'gable',
        width: 12,
        depth: 10,
      })
      const family = builtinPlugin.nodes!.find(
        (entry) => entry.kind === (kind.endsWith('-vent') ? 'roof-vent' : kind),
      )!
      const def = family.nativeRecipes?.[kind] ?? family
      const metadata = { assetId: 'asset-42', provenance: { source: 'survey' }, isTransient: true }
      const node = def.schema.parse({
        ...def.defaults(),
        parentId: segment.id,
        roofSegmentId: segment.id,
        position: [0, getRoofSegmentSurfaceY(segment, 0, 1), 1],
        metadata,
      }) as AnyNode
      const entries: AnyNode[] = [
        { ...level, children: [roof.id] },
        { ...roof, children: [segment.id] },
        { ...segment, children: [node.id] },
        node,
      ]
      useScene.setState({
        nodes: Object.fromEntries(entries.map((entry) => [entry.id, entry])),
        rootNodeIds: [level.id],
        readOnly: false,
        dirtyNodes: new Set(),
      })
      for (const entry of entries) sceneRegistry.nodes.set(entry.id, new Group())
      useViewer.getState().setSelection({ levelId: level.id, selectedIds: [node.id] })
      useEditor.getState().setMovingNode(node)
      useEditor.getState().setSnappingMode('item', mode === 'off' ? 'off' : 'grid')
      useEditor.setState({ gridSnapStep: 0.5 })
      clearSceneHistory()
      const renderer = await mount(<PlacementFamilyTool node={node} />)
      expect(getActiveSnapContext()).toBe('item')
      const roofEvent = (x: number) => ({
        node: useScene.getState().nodes[roof.id],
        position: coveringPoint(segment, x),
        nativeEvent: { timeStamp: x, shiftKey: true, altKey: mode === 'force' },
        stopPropagation() {},
      })
      await act(async () => {
        emitter.emit('node:enter', roofEvent(0) as never)
        emitter.emit('node:move', roofEvent(0.73) as never)
        emitter.emit('node:click', roofEvent(0.73) as never)
      })
      const placed = useScene.getState().nodes[node.id] as AnyNode & {
        position: number[]
        surfaceBinding: { feature: string; u: number }
      }
      if (mode === 'grid' && /^(ridge|eave):/.test(placed.surfaceBinding.feature)) {
        // X2: line bindings quantize metres from the line origin, not the plan's X origin.
        expect(placed.surfaceBinding.u / 0.5).toBeCloseTo(Math.round(placed.surfaceBinding.u / 0.5))
        expect(Math.abs(placed.position[0]! - 0.73)).toBeLessThanOrEqual(0.25)
      } else expect(placed.position[0]).toBeCloseTo(mode === 'grid' ? 0.5 : 0.73)
      expect(useScene.getState().nodes[node.id]?.metadata).toEqual({
        assetId: 'asset-42',
        provenance: { source: 'survey' },
      })
      expect(useScene.temporal.getState().pastStates).toHaveLength(1)
      await renderer.unmount()
      await act(async () => useScene.temporal.getState().undo())
      expect(useScene.getState().nodes[node.id]?.metadata).toEqual(metadata)
    })
  }
}

test('Escape puts a carried dormer back as it was, with nothing written', async () => {
  const level = LevelNode.parse({})
  const roof = RoofNode.parse({ parentId: level.id })
  const segment = RoofSegmentNode.parse({ parentId: roof.id, width: 12, depth: 10 })
  const dormer = DormerNode.parse({
    parentId: segment.id,
    roofSegmentId: segment.id,
    position: [0, getRoofSegmentSurfaceY(segment, 0, 1), 1],
  })
  const entries: AnyNode[] = [
    { ...level, children: [roof.id] },
    { ...roof, children: [segment.id] },
    { ...segment, children: [dormer.id] },
    dormer,
  ]
  useScene.setState({
    nodes: Object.fromEntries(entries.map((entry) => [entry.id, entry])),
    rootNodeIds: [level.id],
    readOnly: false,
    dirtyNodes: new Set(),
  })
  for (const entry of entries) sceneRegistry.nodes.set(entry.id, new Group())
  useViewer.getState().setSelection({ levelId: level.id, selectedIds: [dormer.id] })
  useEditor.getState().setMovingNode(dormer)
  clearSceneHistory()
  const before = useScene.getState().nodes
  const renderer = await mount(<PlacementFamilyTool node={dormer} />)
  await act(async () => {
    emitter.emit('node:move', {
      node: useScene.getState().nodes[roof.id],
      position: [2, getRoofSegmentSurfaceY(segment, 2, 1), 1],
      nativeEvent: { timeStamp: 1, altKey: false },
      stopPropagation() {},
    } as never)
  })
  expect(useScene.getState().nodes).toBe(before)
  useViewer.getState().setSelection({ selectedIds: [] })
  await act(async () => emitter.emit('tool:cancel'))
  await renderer.unmount()
  expect(useInteractionScope.getState().scope.kind).toBe('idle')
  expect(useViewer.getState().selection.selectedIds).toEqual([dormer.id])
  expect(useScene.getState().nodes).toBe(before)
  expect(useScene.temporal.getState().pastStates).toHaveLength(0)
})
