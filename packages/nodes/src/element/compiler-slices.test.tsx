import { expect, spyOn, test } from 'bun:test'
import {
  BuildingNode,
  ClassElementNode,
  ElementNode,
  emitter,
  LevelNode,
  registerNode,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import { clipPlainGeometryToBand } from '@pascal-app/core/geometry'
import { SelectionManager, useEditor } from '@pascal-app/editor'
import { useViewer as editorViewer } from '@pascal-app/viewer'
import { resolveViewerClick, viewerPickFromNodeEvent } from '@pascal-app/viewer/ui'
import { act, create } from '@react-three/test-renderer'
import { Box3, Group, Raycaster, Vector3 } from 'three'
import {
  createTestEngine,
  installMountedScene,
  LevelSystem,
  OutlinerSync,
  syncCompiledFrames,
  systemViewer as useViewer,
  ViewerIsland,
} from '../__tests__/harness'
import { elementRenderDefinition } from './definition.render'

installMountedScene()

test.each([false, true])(
  'two-storey free-class element slices, identity, highlights and selective switching (native bands: %s)',
  async (native) => {
    const bands: unknown[] = []
    const original = elementRenderDefinition.compiledGeometry!
    registerNode({
      ...elementRenderDefinition,
      compiledGeometry: {
        ...original,
        supportsBand: native,
        build: (input) => {
          bands.push(input.band)
          const result = original.build(input)
          return input.band ? clipPlainGeometryToBand(result, input.band) : result
        },
      },
    })
    const building = BuildingNode.parse({
      id: 'building_slices',
      position: [20, 7, -10],
      children: ['level_slice0', 'level_slice1'],
    })
    const levels = [0, 1].map((level) =>
      LevelNode.parse({
        id: `level_slice${level}`,
        parentId: building.id,
        level,
        height: 3,
        children: level ? [] : ['pump_slices', 'element_unrelated'],
      }),
    )
    const node = ClassElementNode.parse({
      id: 'pump_slices',
      type: 'pump',
      parentId: levels[0]!.id,
      containedIn: levels[0]!.id,
      shapeSource: { kind: 'recipe', recipeId: 'pascal:box', version: 1 },
      params: { height: 6 },
      top: { target: levels[1]!.id, feature: 'top', offset: 0, value: 6 },
      children: ['element_hosted'],
    })
    const child = ElementNode.parse({
      bimClass: 'building-element-proxy',
      id: 'element_hosted',
      parentId: node.id,
      containedIn: levels[0]!.id,
      partOf: { assemblyId: node.id, partId: 'body' },
      position: [1, 4, 0],
      params: { height: 0.5 },
      shapeSource: { kind: 'recipe', recipeId: 'pascal:box', version: 1 },
    })
    const other = ElementNode.parse({
      bimClass: 'building-element-proxy',
      id: 'element_unrelated',
      parentId: levels[0]!.id,
      containedIn: levels[0]!.id,
      position: [200, 0, 0],
      shapeSource: { kind: 'recipe', recipeId: 'pascal:box', version: 1 },
    })
    useScene.setState({
      nodes: Object.fromEntries([building, ...levels, node, child, other].map((n) => [n.id, n])),
      rootNodeIds: [building.id],
    })
    for (const level of levels) {
      const frame = new Group()
      const parent = new Group()
      parent.position.fromArray(building.position)
      parent.add(frame)
      sceneRegistry.nodes.set(level.id, frame)
      sceneRegistry.byType.level!.add(level.id)
    }
    useViewer.setState({
      levelMode: 'stacked',
      hideLevelsAboveSelection: false,
      levelsRevealing: [],
      selection: {
        buildingId: building.id,
        levelId: levels[1]!.id,
        selectedIds: [node.id],
        zoneId: null,
      },
    })
    useEditor.setState({ phase: 'building', mode: 'select', room: null })
    editorViewer.setState({ selection: useViewer.getState().selection })
    const { engine } = await createTestEngine({ paused: true, externalLoop: true })
    const renderer = await create(
      <ViewerIsland engine={engine} drivesFrames={false} paused>
        <LevelSystem />
        <OutlinerSync />
        <SelectionManager />
      </ViewerIsland>,
    )
    const settle = async () =>
      act(async () => {
        await engine.documentCompiler!.settle(() => Promise.resolve())
        await renderer.advanceFrames(1, 1)
        syncCompiledFrames()
      })
    try {
      await settle()
      const slots = () =>
        [...engine.compiler.identity.nodes.get(node.id)!].map(
          (key) => engine.compiler.identity.slots.get(key)!,
        )
      expect(slots()).toHaveLength(1)
      expect(new Box3().setFromObject(engine.compiler.outline(node.id)[0]!).max.y).toBeCloseTo(13)
      const unrelated = [...engine.compiler.identity.nodes.get(other.id)!].map(
        (key) => engine.compiler.identity.slots.get(key)!,
      )
      const unrelatedPage = engine.compiler.pages.get(unrelated[0]!.pageId)!.mesh
      const buildProbe = spyOn(original, 'build')
      for (const mode of ['solo', 'stacked', 'solo', 'exploded'] as const) {
        bands.length = 0
        useViewer.setState({ levelMode: mode })
        await settle()
        if (mode === 'stacked') {
          expect(slots()).toHaveLength(1)
          continue
        }
        expect(slots()).toHaveLength(2)
        expect(slots().map((s) => s.primitive.storeyId)).toEqual(levels.map((l) => l.id))
        expect(slots().map((s) => s.primitive.address)).toEqual([node.id, node.id])
        expect(slots().map((s) => s.primitive.key.split('\0')[0])).toEqual(
          levels.map((l) => `${node.id}#slice:${l.id}`),
        )
        expect(new Set(slots().map((s) => s.primitive.geometryHash)).size).toBe(2)
        expect(engine.compiler.standIns.get(node.id)!.userData.storeyId).toBe(levels[0]!.id)
        expect(
          [...engine.compiler.standIns.values()].filter((s) => s.nodeId === node.id),
        ).toHaveLength(1)
        expect(engine.compiler.outline(node.id)).toHaveLength(2)
        const outlined = engine.compiler.outline(node.id)
        expect(useViewer.getState().outliner.selectedObjects).toEqual(outlined)
        for (const [i, proxy] of outlined.entries()) {
          expect(proxy.userData.nodeId).toBe(node.id)
          const box = new Box3().setFromObject(proxy)
          expect(box.max.y - box.min.y).toBeCloseTo(3)
          if (mode === 'solo' && i === 0) {
            const ray = new Raycaster(
              new Vector3(20, (box.min.y + box.max.y) / 2, -5),
              new Vector3(0, 0, -1),
            )
            expect(engine.compiler.storeys.get(levels[0]!.id)?.visible).toBe(false)
            expect(engine.compiler.pick(ray)).toHaveLength(0)
            continue
          }
          const ray = new Raycaster(
            new Vector3(20, (box.min.y + box.max.y) / 2, -5),
            new Vector3(0, 0, -1),
          )
          const hit = engine.compiler.pick(ray)[0]!
          expect(hit.object.userData.nodeId).toBe(node.id)
          const readOnlyPick = viewerPickFromNodeEvent(
            {
              node,
              object: hit.object,
              position: hit.point.toArray(),
              localPosition: [0, 0, 0],
              stopPropagation() {},
              nativeEvent: {},
            } as never,
            useScene.document.view().nodes,
          )
          const readOnlySelection = resolveViewerClick(
            editorViewer.getState().selection as never,
            readOnlyPick,
            useScene.document.view().nodes,
          )
          expect(readOnlySelection.selectedIds).toEqual([node.id])
          expect(readOnlySelection.levelId).toBe(levels[i]!.id)
          editorViewer.setState({
            selection: {
              ...editorViewer.getState().selection,
              levelId: levels[1]!.id,
              selectedIds: [],
            },
          })
          const clicked: string[] = []
          const listener = (event: { node: { id: string } }) => clicked.push(event.node.id)
          emitter.on('node:click', listener)
          const root = engine.compiledRoot as typeof engine.compiledRoot & {
            __r3f: { handlers: { onPointerUp: (event: unknown) => void } }
          }
          root.__r3f.handlers.onPointerUp({
            button: 0,
            object: hit.object,
            point: hit.point,
            stopped: false,
            stopPropagation() {
              this.stopped = true
            },
          })
          emitter.off('node:click', listener)
          expect(clicked[0]).toBe(node.id)
          expect(editorViewer.getState().selection.selectedIds).toEqual([node.id])
          expect(editorViewer.getState().selection.levelId).toBe(levels[1]!.id)
        }
        expect(
          [...engine.compiler.identity.nodes.get(child.id)!].map(
            (key) => engine.compiler.identity.slots.get(key)!.primitive.storeyId,
          ),
        ).toEqual([levels[1]!.id])
        expect(engine.compiler.pages.get(unrelated[0]!.pageId)!.mesh).toBe(unrelatedPage)
        expect(buildProbe.mock.calls.some(([input]) => input.node.id === other.id)).toBe(false)
        // Cut at the storey's plane only: both ends stay open.
        if (native) expect(bands).toContainEqual([-Number.MAX_VALUE, 3])
        if (native) expect(bands).toContainEqual([3, Number.MAX_VALUE])
      }
      // One of its placements raised in the storey, taken apart: every metre of it is there.
      const placements = {
        generator: { kind: 'explicit' as const },
        rows: [{ placementId: 'up', pose: [0, 1, 0, 0, 0, 0] }],
      }
      await act(async () => useScene.getState().updateNode(node.id, { placements } as never))
      await settle()
      const parts = engine.compiler
        .outline(node.id)
        .map((part) => new Box3().setFromObject(part).getSize(new Vector3()).y)
      expect(parts).toHaveLength(2)
      expect(parts[0]! + parts[1]!).toBeCloseTo(6)
      await act(async () => useScene.getState().updateNode(node.id, { placements: undefined }))
      await act(async () => useScene.getState().updateNode(child.id, { position: [1, 7, 0] }))
      await settle()
      expect(
        [...engine.compiler.identity.nodes.get(child.id)!].map(
          (key) => engine.compiler.identity.slots.get(key)!.primitive.storeyId,
        ),
      ).toEqual([levels[1]!.id])
      useViewer.setState({ levelMode: 'stacked' })
      await settle()
      expect(slots()).toHaveLength(1)
      expect(slots()[0]!.primitive.storeyId).toBe(levels[0]!.id)
      expect(slots()[0]!.primitive.key).not.toContain('#slice:')
      useViewer.setState({
        selection: { ...useViewer.getState().selection, levelId: levels[0]!.id },
      })
      for (const mode of ['solo', 'stacked', 'solo'] as const) {
        useViewer.setState({ levelMode: mode })
        await settle()
        if (mode === 'stacked') continue
        expect(
          engine.compiler.pick(new Raycaster(new Vector3(20, 11, -5), new Vector3(0, 0, -1))),
        ).toHaveLength(0)
      }
      useViewer.setState({ levelMode: 'stacked', hideLevelsAboveSelection: true })
      await settle()
      expect(slots()).toHaveLength(2)
      const invalidateNode = spyOn(engine.documentCompiler!, 'invalidateNode')
      try {
        for (const levelsRevealing of [[levels[0]!.id], []]) {
          useViewer.setState({ levelsRevealing })
          await settle()
          expect(invalidateNode).not.toHaveBeenCalled()
          expect(slots()).toHaveLength(2)
        }
        useViewer.setState({ levelsRevealing: [levels[1]!.id] })
        await settle()
        expect(invalidateNode.mock.calls.map(([id]) => id)).toContain(node.id)
        expect(slots()).toHaveLength(1)
        invalidateNode.mockClear()

        useViewer.setState({ levelsRevealing: [] })
        await settle()
        expect(invalidateNode.mock.calls.map(([id]) => id)).toContain(node.id)
        expect(slots()).toHaveLength(2)
      } finally {
        invalidateNode.mockRestore()
      }
      buildProbe.mockRestore()
    } finally {
      await renderer.unmount()
      await engine.dispose()
    }
  },
)

test('legacy hosted children follow changing crossings after mounting and tolerate deletion', async () => {
  const { ItemNode, EXPLODED_GAP, useRegistry } = await import('@pascal-app/core')
  const { useRef } = await import('react')
  const { CompiledNodeChildren } = await import('../__tests__/harness')
  const { itemRenderDefinition } = await import('../item/definition.render')
  registerNode(elementRenderDefinition)
  const building = BuildingNode.parse({
    id: 'building_children',
    children: ['level_children0', 'level_children1'],
  })
  const levels = [0, 1].map((level) =>
    LevelNode.parse({ id: `level_children${level}`, parentId: building.id, level, height: 3 }),
  )
  const node = ElementNode.parse({
    id: 'element_children',
    bimClass: 'building-element-proxy',
    parentId: levels[0]!.id,
    containedIn: levels[0]!.id,
    children: ['item_lower', 'item_upper'],
    shapeSource: { kind: 'recipe', recipeId: 'pascal:box', version: 1 },
    params: { height: 6 },
  })
  const children = [1, 4].map((y, i) =>
    ItemNode.parse({
      id: i ? 'item_upper' : 'item_lower',
      parentId: node.id,
      position: [2, y, 0],
      asset: {
        id: 'test',
        name: 'Test',
        category: 'misc',
        thumbnail: '',
        src: '/test.glb',
        dimensions: [1, 1, 1],
        source: 'library',
      },
    }),
  )
  function Child({ node }: { node: (typeof children)[number] }) {
    const ref = useRef<Group>(null!)
    useRegistry(node.id, node.type, ref)
    return (
      <group ref={ref} position={node.position}>
        <mesh>
          <boxGeometry args={[1, 1, 1]} />
          <meshBasicMaterial />
        </mesh>
      </group>
    )
  }
  registerNode({
    ...itemRenderDefinition,
    compiledAsset: undefined,
    renderer: { kind: 'parametric', module: async () => ({ default: Child }) },
  })
  useScene.setState({
    nodes: Object.fromEntries([building, ...levels, node, ...children].map((n) => [n.id, n])),
    rootNodeIds: [building.id],
  })
  for (const level of levels) {
    sceneRegistry.nodes.set(level.id, new Group())
    sceneRegistry.byType.level!.add(level.id)
  }
  useViewer.setState({
    levelMode: 'stacked',
    hideLevelsAboveSelection: false,
    levelsRevealing: [],
    selection: { buildingId: building.id, levelId: levels[1]!.id, selectedIds: [], zoneId: null },
  })
  const { engine } = await createTestEngine({ paused: true, externalLoop: true })
  const renderer = await create(
    <ViewerIsland engine={engine} drivesFrames={false} paused>
      <CompiledNodeChildren ids={[node.id]} />
      <LevelSystem />
    </ViewerIsland>,
  )
  try {
    await act(async () => {
      await engine.documentCompiler!.settle(() => Promise.resolve())
      await renderer.advanceFrames(2, 1)
    })
    expect(sceneRegistry.nodes.get('item_upper')!.getWorldPosition(new Vector3()).y).toBeCloseTo(4)
    await act(async () =>
      useScene.getState().updateNode(node.id, {
        top: { target: levels[1]!.id, feature: 'top', offset: 0, value: 6 },
      }),
    )
    for (const mode of ['stacked', 'exploded', 'solo'] as const) {
      await act(async () => {
        useViewer.setState({ levelMode: mode })
        await engine.documentCompiler!.settle(() => Promise.resolve())
        // A large first delta after idle starts the transition without skipping it.
        await renderer.advanceFrames(2, 1)
        syncCompiledFrames()
        if (mode === 'exploded') {
          const y = sceneRegistry.nodes.get('item_upper')!.getWorldPosition(new Vector3()).y
          expect(y).toBeGreaterThan(4)
          expect(y).toBeLessThan(4 + EXPLODED_GAP)
          await renderer.advanceFrames(60, 1 / 60)
          syncCompiledFrames()
        }
      })
      const lower = sceneRegistry.nodes.get('item_lower')!,
        upper = sceneRegistry.nodes.get('item_upper')!
      expect(lower.getWorldPosition(new Vector3()).y).toBeCloseTo(1)
      expect(upper.getWorldPosition(new Vector3()).y).toBeCloseTo(
        4 + (mode === 'exploded' ? EXPLODED_GAP : 0),
      )
      expect(lower.parent!.visible).toBe(mode !== 'solo')
      expect(upper.parent!.visible).toBe(true)
    }
    await act(async () => {
      useScene.getState().updateNode(node.id, { top: undefined })
      useViewer.setState({ levelMode: 'exploded' })
      await engine.documentCompiler!.settle(() => Promise.resolve())
      await renderer.advanceFrames(2, 1)
    })
    expect(sceneRegistry.nodes.get('item_upper')!.getWorldPosition(new Vector3()).y).toBeCloseTo(4)
    await act(async () => {
      useScene.getState().updateNode(node.id, {
        top: { target: levels[1]!.id, feature: 'top', offset: 0, value: 6 },
      })
      await engine.documentCompiler!.settle(() => Promise.resolve())
      await renderer.advanceFrames(2, 1)
    })
    // Advance the existing frame callbacks before React has unmounted the deleted subtree.
    await act(async () => {
      useScene.document.transact({ origin: 'local', history: 'ignore' }, (tx) =>
        tx.deleteNode(node.id),
      )
      await renderer.advanceFrames(1, 1)
    })
  } finally {
    await renderer.unmount()
    await engine.dispose()
  }
})
