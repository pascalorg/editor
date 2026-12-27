import { expect, spyOn, test } from 'bun:test'
import {
  type AnyNodeDefinition,
  ClassElementNode,
  ElementNode,
  emitter,
  FREE_ELEMENT_CLASSES,
  loadPlugin,
  nodeRegistry,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import { act, create } from '@react-three/test-renderer'
import { BoxGeometry, Group, MeshStandardMaterial, Vector3 } from 'three'
import type { ViewerEngine } from '../../engine'
import { DocumentCompiler } from '../../engine/compiler/document-compiler'
import { RenderCompiler } from '../../engine/compiler/render-compiler'
import { sanitizeOutlineObjects } from '../../lib/merged-outline-node'
import { requestShadowUpdate } from '../../lib/shadow-cache'
import useViewer from '../../store/use-viewer'
import { NodeChildren } from '../renderers/node-children'
import { CompilerBridge } from './compiler-bridge'
import { SceneReadyTracker } from './index'
import { OutlinerSync } from './selection-manager'
import { ViewerEngineContext } from './viewer-island'

// The scheduling/device boundary is inert; document compilation, React ownership and hooks are real.
function engineFixture() {
  const compiledRoot = new Group()
  const compiler = new RenderCompiler(compiledRoot)
  let invalidations = 0
  const engine = {
    compiler,
    compiledRoot,
    documentCompiler: undefined as DocumentCompiler | undefined,
    requestFrame() {},
    onFrame: () => () => {},
    invalidateShadows() {
      invalidations++
      requestShadowUpdate()
    },
    compileDocument(
      document: Parameters<ViewerEngine['compileDocument']>[0],
      adapter: Parameters<ViewerEngine['compileDocument']>[1],
    ) {
      const documentCompiler = new DocumentCompiler(compiler, document, {
        ...adapter,
        continueOnTasks: () => false,
      })
      engine.documentCompiler = documentCompiler
      return () => documentCompiler.dispose()
    },
  }
  return { engine: engine as unknown as ViewerEngine, invalidations: () => invalidations }
}

test('zero-part roots keep registration, events, outlines, child parent lookup and readiness', async () => {
  const restoreRegistry = nodeRegistry._snapshot()
  const previousScene = useScene.getState()
  const previousViewer = useViewer.getState()
  const { engine, invalidations } = engineFixture()
  const subscriptions = spyOn(engine.compiler, 'subscribeOwnership')
  const geometry = new BoxGeometry()
  const root = ClassElementNode.parse({
    type: 'assembly',
    containedIn: null,
    id: 'element_empty',
    shapeSource: { kind: 'none' },
    position: [3, 0, 0],
  })
  const child = ElementNode.parse({
    bimClass: 'building-element-proxy',
    containedIn: null,
    id: 'element_child',
    parentId: root.id,
    partOf: { assemblyId: root.id, partId: 'child' },
    position: [2, 0, 0],
    shapeSource: { kind: 'recipe', recipeId: 'pascal:box', version: 1 },
  })
  root.children = [child.id]
  let renderer: Awaited<ReturnType<typeof create>> | undefined
  let clicked: unknown
  const click = (event: unknown) => {
    clicked = event
  }
  emitter.on('node:click', click)
  try {
    await loadPlugin({
      id: 'fixture:bridge',
      apiVersion: 1,
      nodes: [
        {
          kind: 'element',
          schemaVersion: 1,
          schema: ElementNode,
          classKinds: { kinds: FREE_ELEMENT_CLASSES, schema: ClassElementNode },
          defaults: () => ({}),
          geometry: () => ({ parts: [] }),
          compiledGeometry: {
            dependencies: () => ({}),
            build: ({ node }: { node: typeof root }) => ({
              parts:
                node.shapeSource.kind === 'none'
                  ? []
                  : [
                      {
                        partId: 'body',
                        materialSlot: 'body',
                        castShadow: true,
                        positions: geometry.attributes.position!.array,
                        normals: geometry.attributes.normal!.array,
                        indices: geometry.index!.array,
                        bounds: [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5],
                      },
                    ],
              materialSlots: [{ slotId: 'body', materialRef: '#ffffff' }],
              bounds:
                node.shapeSource.kind === 'none'
                  ? [0, 0, 0, 0, 0, 0]
                  : [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5],
              geometryHash: node.shapeSource.kind,
              detail: 'high',
              depsVersion: '1',
            }),
          },
        },
      ] as unknown as AnyNodeDefinition[],
    })
    useScene.getState().setScene({ [root.id]: root, [child.id]: child }, [root.id], {
      installedPlugins: ['fixture:bridge'],
    })
    useViewer.setState({
      selection: { buildingId: null, levelId: null, zoneId: null, selectedIds: [root.id] },
    })
    const ready: boolean[] = []
    renderer = await create(
      <ViewerEngineContext.Provider value={engine}>
        <CompilerBridge engine={engine} />
        <NodeChildren ids={[root.id]} />
        <OutlinerSync />
        <SceneReadyTracker onSceneReadyChange={(value) => ready.push(value)} />
      </ViewerEngineContext.Provider>,
    )
    // Before publication NodeChildren omits the pending leaf, retaining just its mixed frame.
    expect(sceneRegistry.nodes.has(child.id)).toBe(false)
    expect(subscriptions).toHaveBeenCalledTimes(1)
    await act(async () => {
      await engine.documentCompiler!.settle()
    })
    expect(engine.compiler.emptyNodes.has(root.id)).toBe(true)
    expect(engine.compiler.standIns.has(root.id)).toBe(false)
    const group = sceneRegistry.nodes.get(root.id)!
    expect(group).toBeInstanceOf(Group)
    expect(sceneRegistry.byType.assembly!.has(root.id)).toBe(true)
    // Root registry ownership is the readiness gate, even without root geometry.
    await act(async () => {
      await renderer!.advanceFrames(5, 1 / 60)
    })
    expect(ready).toContain(true)
    expect(useScene.getState().dirtyNodes.size).toBe(0)
    expect(useViewer.getState().outliner?.selectedObjects).toContain(group)
    engine.compiler.syncStandIn(child.id)
    const frame = engine.compiler.standIns.get(child.id)!
    expect(frame.position.x).toBe(2)
    await act(async () => {
      useViewer.setState({
        selection: { ...useViewer.getState().selection, selectedIds: [child.id] },
        hoveredId: child.id,
      })
    })
    const { selectedObjects, hoveredObjects } = useViewer.getState().outliner
    sanitizeOutlineObjects(selectedObjects)
    sanitizeOutlineObjects(hoveredObjects)
    expect(selectedObjects).toHaveLength(1)
    expect(selectedObjects[0]?.userData.nodeId).toBe(child.id)
    expect(hoveredObjects[0]).toBe(selectedObjects[0])
    await act(async () => useViewer.setState({ hoveredId: null, pointedIds: [child.id] }))
    sanitizeOutlineObjects(hoveredObjects)
    expect(hoveredObjects[0]).toBe(frame)
    expect(frame.parent).toBeNull()
    expect(frame.children).toHaveLength(0)
    const treeGroup = renderer.scene.find((node) => node.instance === group)
    await renderer.fireEvent(treeGroup, 'pointerUp', {
      button: 0,
      object: group,
      point: new Vector3(),
      stopPropagation() {},
    })
    expect(clicked).toMatchObject({ node: { id: root.id } })
    expect(invalidations()).toBeGreaterThan(0)
    const before = invalidations()
    const tint = new MeshStandardMaterial({ color: 'red' })
    engine.compiler.setOverride(child.id, tint)
    expect(invalidations()).toBe(before)
    const glass = new MeshStandardMaterial({ transparent: true, opacity: 0.2 })
    engine.compiler.setOverride(child.id, glass)
    expect(invalidations()).toBeGreaterThan(before)
    const afterOverride = invalidations()
    await act(async () => {
      useScene.getState().updateNode(child.id, { position: [4, 0, 0] })
      await engine.documentCompiler!.settle()
    })
    expect(invalidations()).toBeGreaterThan(afterOverride)
    tint.dispose()
    glass.dispose()
  } finally {
    await renderer?.unmount()
    engine.compiler.clear()
    subscriptions.mockRestore()
    emitter.off('node:click', click)
    restoreRegistry()
    useScene.setState(previousScene)
    useViewer.setState(previousViewer)
    geometry.dispose()
  }
})

import { useLiveNodeOverrides, useLiveTransforms } from '@pascal-app/core'
import { multiLevelWallFixture } from '../../../../../fixtures/multi-level-wall'
import { CompiledChildFrame } from '../renderers/node-children'

test('a detached opening frame keeps subscriptions across renders and ignores unrelated gestures', async () => {
  const previous = useScene.getState()
  const { doc, building, walls, openings } = multiLevelWallFixture()
  const { engine } = engineFixture()
  const nodeId = walls[0]!.id,
    childId = openings[0]!.id
  useScene.setState({ nodes: doc.snapshot().nodes, rootNodeIds: [building.id] })
  const child = new Group()
  sceneRegistry.nodes.set(childId, child)
  const bounds = spyOn(child, 'updateWorldMatrix')
  const subscriptions = spyOn(engine.compiler, 'onFrameChange')
  const draw = () => (
    <ViewerEngineContext.Provider value={engine}>
      <CompiledChildFrame nodeId={nodeId} childId={childId}>
        <group />
      </CompiledChildFrame>
    </ViewerEngineContext.Provider>
  )
  const renderer = await create(draw())
  try {
    const count = subscriptions.mock.calls.length
    expect(count).toBeGreaterThan(0)
    expect(bounds).toHaveBeenCalled()
    bounds.mockClear()
    await renderer.update(draw())
    expect(subscriptions).toHaveBeenCalledTimes(count)
    useLiveTransforms.getState().set('item_elsewhere', { position: [1, 0, 1], rotation: 0 })
    useLiveNodeOverrides.getState().set('item_elsewhere', { name: 'unrelated' })
    expect(bounds).not.toHaveBeenCalled()
    useLiveTransforms.getState().set(building.id, { position: [1, 0, 0], rotation: 0 })
    expect(bounds).toHaveBeenCalledTimes(1)
  } finally {
    await renderer.unmount()
    bounds.mockRestore()
    subscriptions.mockRestore()
    sceneRegistry.nodes.delete(childId)
    useLiveTransforms.getState().clearAll()
    useLiveNodeOverrides.getState().clearAll()
    useScene.setState(previous, true)
  }
})
