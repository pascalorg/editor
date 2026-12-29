import { expect, jest, spyOn, test } from 'bun:test'
import {
  BuildingNode,
  ClassElementNode,
  ElementNode,
  ElementTypeNode,
  emitter,
  ItemNode,
  isElementNode,
  LevelNode,
  overridePlacement,
  registerNode,
  sceneRegistry,
  useLiveNodeOverrides,
  useLiveTransforms,
  useRegistry,
  useScene,
} from '@pascal-app/core'
import { SelectionManager, useEditor } from '@pascal-app/editor'
import { act, create } from '@react-three/test-renderer'
import { useRef } from 'react'
import {
  BatchedMesh,
  Box3,
  Group,
  InstancedMesh,
  type Material,
  Matrix4,
  type MeshStandardMaterial,
  Raycaster,
  Vector3,
} from 'three'
import {
  CompiledNodeRenderer,
  createTestEngine,
  installMountedScene,
  LevelSystem,
  CompiledNodeChildren as NodeChildren,
  OutlinerSync,
  pendingCompiledFrameCount,
  settleCompiledFrames,
  snapLevelsToTruePositions,
  syncCompiledFrames,
  systemViewer as useViewer,
  ViewerIsland,
} from '../__tests__/harness'
import { elementRenderDefinition } from './definition.render'

installMountedScene()

test('compiled elements mount without source meshes, retain row picking and outlines, and undo exact geometry', async () => {
  registerNode(elementRenderDefinition)
  const level = LevelNode.parse({ id: 'level_compiled', children: ['element_compiled'] })
  const element = ElementNode.parse({
    id: 'element_compiled',
    bimClass: 'building-element-proxy',
    parentId: level.id,
    containedIn: level.id,
    shapeSource: { kind: 'recipe', recipeId: 'pascal:box', version: 1 },
    placements: {
      generator: { kind: 'explicit' },
      rows: [
        { placementId: 'first', pose: [0, 0, 0, 0, 0, 0] },
        // Another 128 m compiler cell, so the rows land on separate pages.
        { placementId: 'second', pose: [200, 0, 0, 0, 0, 0] },
      ],
    },
  })
  useScene.setState({
    nodes: { [level.id]: level, [element.id]: element },
    rootNodeIds: [level.id],
  })
  const { engine } = await createTestEngine({ paused: true, externalLoop: true })
  const renderer = await create(
    <ViewerIsland engine={engine} drivesFrames={false} paused>
      <NodeChildren ids={[element.id]} />
      <OutlinerSync />
    </ViewerIsland>,
  )
  try {
    await act(async () => await engine.documentCompiler!.settle(() => Promise.resolve()))
    expect(sceneRegistry.nodes.get(element.id)?.userData.compilerStandIn).toBe(true)
    expect(engine.compiler.identity.nodes.get(element.id)?.size).toBe(2)
    expect(engine.compiler.pages.size).toBe(2)
    const ancestry: string[] = []
    const clicked = (event: { node: { id: string } }) => ancestry.push(event.node.id)
    emitter.on('node:click', clicked)
    const event = {
      button: 0,
      stopped: false,
      object: engine.compiler.outline(`${element.id}#first`)[0]!,
      point: new Vector3(0, 0.25, 0.5),
      stopPropagation() {
        this.stopped = true
      },
    }
    const managed = engine.compiledRoot as typeof engine.compiledRoot & {
      __r3f: { handlers: { onPointerUp: (event: unknown) => void } }
    }
    managed.__r3f.handlers.onPointerUp(event)
    emitter.off('node:click', clicked)
    expect(ancestry).toEqual([element.id, level.id])
    const original = new Map(
      [...engine.compiler.identity.slots].map(([key, slot]) => [
        key,
        slot.primitive.matrix.toArray(),
      ]),
    )
    const siblingSlot = [...engine.compiler.identity.slots.values()].find((slot) =>
      slot.primitive.address.endsWith('#second'),
    )!
    const siblingPage = engine.compiler.pages.get(siblingSlot.pageId)!.mesh
    const ray = new Raycaster(new Vector3(0, 0.25, 5), new Vector3(0, 0, -1))
    expect(engine.compiler.pick(ray)[0]!.object.userData.subId).toBe(`${element.id}#first`)
    await act(async () => {
      useViewer.getState().setHoveredId(element.id, `${element.id}#first`)
    })
    expect(useViewer.getState().outliner.hoveredObjects).toHaveLength(1)
    expect(engine.compiler.identity.slots.size).toBe(2)
    const page = [...engine.compiler.pages.values()][0]!.mesh
    await act(async () =>
      useLiveTransforms.getState().set(element.id, { position: [2, 0, 0], rotation: 0 }),
    )
    expect([...engine.compiler.pages.values()][0]!.mesh).toBe(page)
    const moved = engine.compiler.outline(`${element.id}#first`)[0]!
    expect(moved.matrixWorld.elements[12]).toBe(2)
    const handlesFrame = sceneRegistry.nodes.get(element.id)!
    expect(handlesFrame.position.x).toBe(2)
    expect(handlesFrame.getWorldPosition(new Vector3()).x).toBe(2)
    expect(engine.compiler.pick(ray)).toHaveLength(0)
    ray.ray.origin.x = 2
    expect(engine.compiler.pick(ray)[0]!.object.userData.subId).toBe(`${element.id}#first`)
    await act(async () => useLiveTransforms.getState().clear(element.id))
    expect(handlesFrame.position.x).toBe(0)
    ray.ray.origin.x = 0
    await act(async () => {
      overridePlacement(
        useScene.document,
        { nodeId: element.id, placementId: 'first' },
        { paramOverrides: { width: 2 } },
      )
      await engine.documentCompiler!.settle(() => Promise.resolve())
    })
    expect(engine.compiler.stats.rebuiltPages).toBe(1)
    expect(engine.compiler.pages.get(siblingSlot.pageId)!.mesh).toBe(siblingPage)
    await act(async () => {
      useScene.document.history.undo()
      await engine.documentCompiler!.settle(() => Promise.resolve())
    })
    for (const [key, slot] of engine.compiler.identity.slots)
      expect(slot.primitive.matrix.toArray()).toEqual(original.get(key))
    const source = elementRenderDefinition.geometry!(element, {
      resolve: (id) => useScene.document.get(id) as never,
      children: [],
      siblings: [],
      parent: level,
    })
    source.updateMatrixWorld(true)
    const sourceBounds = new Box3().setFromObject(source)
    const compiledBounds = new Box3()
    for (const slot of engine.compiler.identity.slots.values())
      compiledBounds.union(new Box3().setFromObject(engine.compiler.proxy(slot)))
    expect(compiledBounds.min.toArray()).toEqual(sourceBounds.min.toArray())
    expect(compiledBounds.max.toArray()).toEqual(sourceBounds.max.toArray())
    expect(engine.compiler.outline(`${element.id}#first`)[0]!.matrixWorld).toBeInstanceOf(Matrix4)
  } finally {
    await renderer.unmount()
    await engine.dispose()
    jest.useFakeTimers()
  }
})

test('a 10k-row pose edit updates one row in place and retains all page buffers', async () => {
  jest.useRealTimers()
  registerNode(elementRenderDefinition)
  const element = ElementNode.parse({
    id: 'element_large',
    containedIn: null,
    bimClass: 'building-element-proxy',
    parentId: null,
    shapeSource: { kind: 'recipe', recipeId: 'pascal:box', version: 1 },
    placements: {
      generator: { kind: 'explicit' },
      rows: Array.from({ length: 10_000 }, (_, i) => ({
        placementId: `row_${i}`,
        pose: [(i % 100) / 4, 0, Math.floor(i / 100) / 4, 0, 0, 0],
      })),
    },
  })
  useScene.setState({ nodes: { [element.id]: element }, rootNodeIds: [element.id] })
  const { engine } = await createTestEngine({ paused: true, externalLoop: true })
  const renderer = await create(
    <ViewerIsland engine={engine} drivesFrames={false} paused>
      <NodeChildren ids={[element.id]} />
    </ViewerIsland>,
  )
  try {
    const buildStart = process.threadCpuUsage()
    await engine.documentCompiler!.settle(() => Promise.resolve())
    const buildCpu = process.threadCpuUsage(buildStart)
    const fullBuildMs = (buildCpu.user + buildCpu.system) / 1000
    // A page holds 4096 rows of a kind that no drag reshapes.
    expect(engine.compiler.pages.size).toBe(3)
    const untouched = [...engine.compiler.pages.values()].map((page) => page.mesh)
    const first = [...engine.compiler.identity.slots.values()].find(
      (slot) => slot.primitive.address === `${element.id}#row_0`,
    )!
    const batch = engine.compiler.pages.get(first.pageId)!.mesh
    expect(batch instanceof BatchedMesh || batch instanceof InstancedMesh).toBe(true)
    const position = new Matrix4()
    // Work done is the regression signal: an edit that rebuilt every row would publish 10k rows
    // and every page. CPU time is only compared against the full build measured in this run.
    const compiler = engine.compiler
    type Patch = Parameters<typeof compiler.apply>[0]
    const patches = new Map<Patch, { upserted: string[]; removed: string[] }>()
    const record = (patch: Patch) => {
      if (patches.has(patch)) return
      patches.set(patch, {
        upserted: patch.upsert.map((entry) => entry.address),
        removed: (patch.remove ?? []).map(
          (key) => compiler.identity.slots.get(key)!.primitive.address,
        ),
      })
    }
    const apply = compiler.apply.bind(compiler)
    const applyAsync = compiler.applyAsync.bind(compiler)
    const applySpy = spyOn(compiler, 'apply').mockImplementation((patch) => {
      record(patch)
      return apply(patch)
    })
    const applyAsyncSpy = spyOn(compiler, 'applyAsync').mockImplementation((patch, ...rest) => {
      record(patch)
      return applyAsync(patch, ...rest)
    })
    const times: number[] = []
    for (let i = 0; i < 15; i++) {
      overridePlacement(
        useScene.document,
        { nodeId: element.id, placementId: 'row_0' },
        { pose: [0.01 * i, 0, 0, 0, 0, 0] },
      )
      patches.clear()
      const start = process.threadCpuUsage()
      await engine.documentCompiler!.settle(() => Promise.resolve())
      const cpu = process.threadCpuUsage(start)
      times.push((cpu.user + cpu.system) / 1000)
      const published = [...patches.values()]
      expect(published).toHaveLength(1)
      expect(new Set(published[0]!.upserted)).toEqual(new Set([`${element.id}#row_0`]))
      expect(new Set(published[0]!.removed)).toEqual(new Set([`${element.id}#row_0`]))
      expect(engine.compiler.stats.rebuiltPages).toBe(0)
      ;(batch as BatchedMesh).getMatrixAt(first.instanceId, position)
      expect(position.elements[12]).toBeCloseTo(0.01 * i)
    }
    applySpy.mockRestore()
    applyAsyncSpy.mockRestore()
    times.sort((a, b) => a - b)
    console.log(
      JSON.stringify({
        rows: 10_000,
        documentCompilerFullBuildCpuMs: fullBuildMs,
        documentCompilerEditMedianCpuMs: times[7],
        pages: engine.compiler.pages.size,
      }),
    )
    expect(times[7]!).toBeLessThan(fullBuildMs / 10)
    expect(
      [...engine.compiler.pages.values()].filter((page) => untouched.includes(page.mesh)),
    ).toHaveLength(3)
    const { elementPaint } = await import('./paint')
    const beforeProxies = [...engine.compiler.identity.slots.values()].filter((s) => s.proxy).length
    const role = JSON.stringify([`${element.id}#row_0`, 'body'])
    const restore = elementPaint.applyPreview({
      node: element,
      role,
      root: sceneRegistry.nodes.get(element.id)!,
      material: { properties: { color: '#ff0000' } },
      materialPreset: undefined,
    })!
    expect(
      [...engine.compiler.identity.slots.values()].filter((s) => s.proxy).length - beforeProxies,
    ).toBeLessThanOrEqual(1)
    expect(engine.compiler.overrides.size).toBe(1)
    ;(restore as typeof restore & { commit(): void }).commit()
    expect(engine.compiler.overrides.size).toBe(0)

    expect(sceneRegistry.nodes.get(element.id)?.userData.compilerStandIn).toBe(true)
  } finally {
    await renderer.unmount()
    await engine.dispose()
    jest.useFakeTimers()
  }
}, 120_000)

test.each(['rack-hall', 'colosseum-arc'] as const)(
  '%s compiled addresses retain source geometry bounds and material slots',
  async (name) => {
    const { ELEMENT_FRAGMENTS } = await import('./fragments')
    const { createElementTransformResolver } = await import('@pascal-app/core')
    registerNode(elementRenderDefinition)
    useViewer.setState({ textures: true, shading: 'rendered', colorPreset: 'clay' })
    const sample = ELEMENT_FRAGMENTS[name].build()
    useScene.setState(sample.doc.snapshot())
    const { engine } = await createTestEngine({ paused: true, externalLoop: true })
    const renderer = await create(<ViewerIsland engine={engine} drivesFrames={false} paused />)
    try {
      await engine.documentCompiler!.settle(() => Promise.resolve())
      const transforms = createElementTransformResolver(useScene.document)
      const elements = Object.values(useScene.document.view().nodes).filter(isElementNode)
      expect(elements.some((node) => node.type !== elementRenderDefinition.kind)).toBe(true)
      for (const node of elements) {
        const source = elementRenderDefinition.geometry!(node as never, {
          resolve: (id) => useScene.document.get(id) as never,
          children: [...useScene.document.byParent(node.id)],
          hosted: (id) => useScene.document.byHost(id),
          siblings: [],
          parent: null,
          materials: useScene.document.view().materials,
        })
        source.matrixAutoUpdate = false
        source.matrix.fromArray(transforms.resolve({ nodeId: node.id as `element_${string}` }))
        source.updateMatrixWorld(true)
        const sourceBox = new Box3()
        source.traverse((object) => {
          const mesh = object as InstancedMesh
          if (!mesh.isMesh) return
          mesh.geometry.computeBoundingBox()
          for (let i = 0; i < (mesh.isInstancedMesh ? mesh.count : 1); i++) {
            const matrix = new Matrix4()
            if (mesh.isInstancedMesh) mesh.getMatrixAt(i, matrix)
            matrix.premultiply(mesh.matrixWorld)
            sourceBox.union(mesh.geometry.boundingBox!.clone().applyMatrix4(matrix))
          }
        })
        const compiledBox = new Box3()
        const sourceMaterials = new Set<unknown>()
        source.traverse((object) => {
          if ('material' in object) sourceMaterials.add(object.material)
        })
        for (const key of engine.compiler.identity.nodes.get(node.id) ?? []) {
          const slot = engine.compiler.identity.slots.get(key)!
          compiledBox.union(new Box3().setFromObject(engine.compiler.proxy(slot)))
          const appearance = (value: unknown) => {
            const material = value as Material & MeshStandardMaterial
            return {
              type: material.type,
              color: material.color?.getHex(),
              opacity: material.opacity,
              transparent: material.transparent,
              side: material.side,
              roughness: material.roughness,
              metalness: material.metalness,
              map: !!material.map,
              normalMap: !!material.normalMap,
            }
          }
          expect([...sourceMaterials].map(appearance)).toContainEqual(
            appearance(slot.primitive.material),
          )
          expect(engine.compiler.identity.fromGpu(slot.pageId, slot.instanceId)).toBe(slot)
        }
        expect(compiledBox.isEmpty()).toBe(sourceBox.isEmpty())
        if (!sourceBox.isEmpty()) {
          for (let i = 0; i < 3; i++) {
            expect(compiledBox.min.getComponent(i)).toBeCloseTo(sourceBox.min.getComponent(i), 4)
            expect(compiledBox.max.getComponent(i)).toBeCloseTo(sourceBox.max.getComponent(i), 4)
          }
        }
      }
    } finally {
      await renderer.unmount()
      await engine.dispose()
      sample.doc.dispose()
    }
  },
)

test('level switches preserve compiled shadows, suppress picks, and snap/restore outline frames for capture', async () => {
  registerNode(elementRenderDefinition)
  const building = BuildingNode.parse({
    id: 'building_compiled',
    children: ['level_lower', 'level_upper'],
  })
  const lower = LevelNode.parse({ id: 'level_lower', parentId: building.id, level: 0, height: 3 })
  const upper = LevelNode.parse({
    id: 'level_upper',
    parentId: building.id,
    level: 1,
    children: ['element_upper'],
  })
  const node = ElementNode.parse({
    id: 'element_upper',
    parentId: upper.id,
    containedIn: upper.id,
    bimClass: 'building-element-proxy',
    shapeSource: { kind: 'recipe', recipeId: 'pascal:box', version: 1 },
  })
  useScene.setState({
    nodes: { [building.id]: building, [lower.id]: lower, [upper.id]: upper, [node.id]: node },
    rootNodeIds: [building.id],
  })
  const source = new Group()
  const lowerFrame = new Group(),
    upperFrame = new Group()
  source.add(lowerFrame, upperFrame)
  sceneRegistry.nodes.set(lower.id, lowerFrame)
  sceneRegistry.nodes.set(upper.id, upperFrame)
  sceneRegistry.byType.level!.add(lower.id)
  sceneRegistry.byType.level!.add(upper.id)
  useViewer.setState({
    selection: { buildingId: building.id, levelId: lower.id, zoneId: null, selectedIds: [] },
    hideLevelsAboveSelection: true,
    levelMode: 'stacked',
  })
  const { engine } = await createTestEngine({ paused: true, externalLoop: true })
  const renderer = await create(
    <ViewerIsland engine={engine} drivesFrames={false} paused>
      <LevelSystem />
    </ViewerIsland>,
  )
  try {
    await act(async () => {
      await engine.documentCompiler!.settle(() => Promise.resolve())
      await renderer.advanceFrames(1, 0.016)
      syncCompiledFrames()
    })
    const page = [...engine.compiler.pages.values()][0]!
    const proxy = engine.compiler.outline(node.id)[0]!
    const hiddenMask = page.mesh.layers.mask
    expect(hiddenMask & 1).toBe(0)
    expect(page.mesh.castShadow).toBe(true)
    const ray = new Raycaster(
      new Vector3(0, upperFrame.position.y + 0.25, 5),
      new Vector3(0, 0, -1),
    )
    expect(engine.compiler.pick(ray)).toHaveLength(0)
    const restore = snapLevelsToTruePositions({ readOnly: true })
    expect(page.mesh.layers.mask & 1).toBe(1)
    expect(engine.compiler.pick(ray).length).toBeGreaterThan(0)
    restore()
    expect(page.mesh.layers.mask).toBe(hiddenMask)
    upperFrame.position.y += 9
    upperFrame.updateMatrixWorld(true)
    syncCompiledFrames()
    expect(proxy.matrixWorld.elements[13]).toBeCloseTo(upperFrame.position.y)
    expect(sceneRegistry.nodes.get(node.id)!.position.y).toBeCloseTo(0)
    const restoreExploded = snapLevelsToTruePositions({ readOnly: true })
    expect(proxy.matrixWorld.elements[13]).toBeCloseTo(upperFrame.position.y)
    restoreExploded()
    expect(proxy.matrixWorld.elements[13]).toBeCloseTo(upperFrame.position.y)
    useViewer.setState({
      selection: { buildingId: building.id, levelId: upper.id, zoneId: null, selectedIds: [] },
    })
    await renderer.advanceFrames(1, 0.016)
    syncCompiledFrames()
    expect(page.mesh.layers.mask & 1).toBe(1)
  } finally {
    await renderer.unmount()
    await engine.dispose()
  }
})

test('stopped ancestor hover still emits leave for every semantic ancestor', async () => {
  registerNode(elementRenderDefinition)
  const level = LevelNode.parse({ id: 'level_hover', children: ['element_hover'] })
  const node = ElementNode.parse({
    id: 'element_hover',
    parentId: level.id,
    containedIn: level.id,
    bimClass: 'building-element-proxy',
    shapeSource: { kind: 'recipe', recipeId: 'pascal:box', version: 1 },
  })
  useScene.setState({ nodes: { [level.id]: level, [node.id]: node }, rootNodeIds: [level.id] })
  const { engine } = await createTestEngine({ paused: true, externalLoop: true })
  const renderer = await create(<ViewerIsland engine={engine} drivesFrames={false} paused />)
  const left: string[] = []
  const leave = (event: { node: { id: string } }) => left.push(event.node.id)
  emitter.on('node:leave', leave)
  try {
    await act(async () => await engine.documentCompiler!.settle(() => Promise.resolve()))
    const root = engine.compiledRoot as typeof engine.compiledRoot & {
      __r3f: { handlers: { onPointerLeave: (event: unknown) => void } }
    }
    root.__r3f.handlers.onPointerLeave({
      stopped: true,
      object: engine.compiler.outline(node.id)[0],
      point: new Vector3(),
      stopPropagation() {},
    })
    expect(left).toEqual([node.id, level.id])
  } finally {
    emitter.off('node:leave', leave)
    await renderer.unmount()
    await engine.dispose()
  }
})

test('shape overrides retain the live pose and legacy children under a compiled parent retain visibility and frame', async () => {
  registerNode(elementRenderDefinition)
  const node = ElementNode.parse({
    id: 'element_parent',
    children: ['item_child'],
    containedIn: null,
    bimClass: 'building-element-proxy',
    shapeSource: { kind: 'recipe', recipeId: 'pascal:box', version: 1 },
  })
  const child = ItemNode.parse({
    id: 'item_child',
    parentId: node.id,
    asset: {
      id: 'test',
      name: 'Test',
      category: 'misc',
      thumbnail: '',
      src: '/test.glb',
      dimensions: [1, 1, 1],
      source: 'library',
    },
  })
  const { itemRenderDefinition } = await import('../item/definition.render')
  function Child({ node }: { node: typeof child }) {
    const ref = useRef<Group>(null!)
    useRegistry(node.id, node.type, ref)
    return <group ref={ref} />
  }
  registerNode({
    ...itemRenderDefinition,
    compiledAsset: undefined,
    renderer: { kind: 'parametric', module: async () => ({ default: Child }) },
  })
  useScene.setState({ nodes: { [node.id]: node, [child.id]: child }, rootNodeIds: [node.id] })
  const { engine } = await createTestEngine({ paused: true, externalLoop: true })
  const renderer = await create(
    <ViewerIsland engine={engine} drivesFrames={false} paused>
      <CompiledNodeRenderer nodeId={node.id} />
    </ViewerIsland>,
  )
  try {
    await act(async () => {
      await engine.documentCompiler!.settle(() => Promise.resolve())
    })
    await act(async () => {
      useLiveTransforms.getState().set(node.id, { position: [5, 0, 0], rotation: 0.2 })
      useLiveNodeOverrides.getState().set(node.id, { params: { width: 2 } })
      await engine.documentCompiler!.settle(() => Promise.resolve())
      await renderer.advanceFrames(1, 0.016)
    })
    expect(engine.compiler.outline(node.id)[0]!.matrixWorld.elements[12]).toBe(5)
    const childFrame = sceneRegistry.nodes.get(child.id)!
    expect(childFrame).toBeDefined()
    expect(childFrame.getWorldPosition(new Vector3()).x).toBe(5)
    await act(async () => {
      useLiveNodeOverrides.getState().clear(node.id)
      await engine.documentCompiler!.settle(() => Promise.resolve())
    })
    expect(engine.compiler.outline(node.id)[0]!.matrixWorld.elements[12]).toBe(5)
    await act(async () => {
      useScene.getState().updateNode(node.id, { visible: false })
      await engine.documentCompiler!.settle(() => Promise.resolve())
      await renderer.advanceFrames(1, 0.016)
    })
    expect(childFrame.parent!.visible).toBe(false)
  } finally {
    await renderer.unmount()
    await engine.dispose()
  }
})

test('split parts with the same authored source and material keep distinct compiled identities', async () => {
  const original = elementRenderDefinition.compiledGeometry!
  registerNode({
    ...elementRenderDefinition,
    compiledGeometry: {
      ...original,
      createWorker: undefined,
      build: (input) => {
        const result = original.build(input)
        return {
          ...result,
          parts: result.parts.flatMap((part) =>
            [0, 1].map((index) => ({
              ...part,
              partId: `piece-${index}`,
              geometryMetadata: { sourcePartId: 'shared-source' },
            })),
          ),
        }
      },
    },
  })
  const node = ElementNode.parse({
    id: 'element_split',
    containedIn: null,
    bimClass: 'building-element-proxy',
    shapeSource: { kind: 'recipe', recipeId: 'pascal:box', version: 1 },
  })
  useScene.setState({ nodes: { [node.id]: node }, rootNodeIds: [node.id] })
  const { engine } = await createTestEngine({ paused: true, externalLoop: true })
  const renderer = await create(<ViewerIsland engine={engine} drivesFrames={false} paused />)
  try {
    await act(async () => await engine.documentCompiler!.settle(() => Promise.resolve()))
    expect(engine.compiler.identity.nodes.get(node.id)?.size).toBe(2)
    expect(engine.compiler.outline(node.id).map((mesh) => mesh.userData.partId)).toEqual([
      'piece-0',
      'piece-1',
    ])
  } finally {
    await renderer.unmount()
    await engine.dispose()
  }
})

test.each(['placement', 'part'] as const)(
  'element paint previews, commits, erases and undoes one compiled %s without recoloring siblings',
  async (scope) => {
    const { composeNodeDefinition } = await import('../definition-contributions')
    const { elementEditContribution } = await import('./definition.edit')
    const definition = composeNodeDefinition(elementRenderDefinition, elementEditContribution)
    registerNode(definition)
    const type = ElementTypeNode.parse({
      id: 'element-type_paint',
      bimClass: 'assembly',
      shapeSource: { kind: 'none' },
      parts: ['left', 'right'].map((partId, index) => ({
        partId,
        namePattern: partId,
        bimClass: 'building-element-proxy',
        shape: { kind: 'recipe', recipeId: 'pascal:box', version: 1 },
        localPosition: [index * 2, 0, 0],
        localRotation: [0, 0, 0],
      })),
    })
    const node = (scope === 'part' ? ClassElementNode : ElementNode).parse({
      id: 'element_paint',
      containedIn: null,
      ...(scope === 'part' ? { type: 'assembly' } : { bimClass: 'building-element-proxy' }),
      shapeSource: { kind: 'recipe', recipeId: 'pascal:box', version: 1 },
      typeId: scope === 'part' ? type.id : undefined,
      placements: {
        generator: { kind: 'explicit' },
        rows: [
          { placementId: 'first', pose: [39, 0, 0, 0, 0, 0] },
          { placementId: 'second', pose: [79, 0, 0, 0, 0, 0] },
        ],
      },
    })
    useScene.setState({ nodes: { [node.id]: node, [type.id]: type }, rootNodeIds: [node.id] })
    useEditor
      .getState()
      .armMaterialPaint({ material: { properties: { color: '#ff0000' } } }, 'surface')
    const { engine } = await createTestEngine({ paused: true, externalLoop: true })
    const renderer = await create(
      <ViewerIsland engine={engine} drivesFrames={false} paused>
        <SelectionManager />
      </ViewerIsland>,
    )
    const paint = definition.capabilities!.paint!
    const settle = () => engine.documentCompiler!.settle(() => Promise.resolve())
    const current = () => useScene.document.get(node.id) as typeof node
    const address = (row: string) => `${node.id}#${row}${scope === 'part' ? '/left' : ''}`
    const look = (row: string) =>
      engine.compiler.outline(address(row))[0]!.material as MeshStandardMaterial
    try {
      await act(settle)
      const ray = new Raycaster(new Vector3(39, 0.25, 5), new Vector3(0, 0, -1))
      const picked = engine.compiler.pick(ray)[0]!
      const proxyCount = () =>
        [...engine.compiler.identity.slots.values()].filter((slot) => slot.proxy).length
      expect(proxyCount()).toBe(1)
      const originalMaterial = (picked.object as InstancedMesh).material
      const managed = engine.compiledRoot as typeof engine.compiledRoot & {
        __r3f: { handlers: Record<string, (event: unknown) => void> }
      }
      for (const handler of ['onPointerEnter', 'onPointerMove', 'onPointerLeave']) {
        await act(async () => {
          managed.__r3f.handlers[handler]!({
            ...picked,
            ray: ray.ray,
            intersections: [picked],
            nativeEvent: {},
            stopPropagation() {},
          })
        })
        expect(proxyCount()).toBe(1)
        if (handler === 'onPointerLeave') {
          expect(useEditor.getState().paintHover).toBeNull()
          expect((picked.object as InstancedMesh).material).toBe(originalMaterial)
          expect(engine.compiler.overrides.size).toBe(0)
        } else {
          expect(useEditor.getState().paintHover).not.toBeNull()
          expect(
            (
              (picked.object as InstancedMesh).material as MeshStandardMaterial
            ).color.getHexString(),
          ).toBe('ff0000')
          expect(engine.compiler.overrides.size).toBe(1)
        }
      }
      const hit = engine.compiler.outline(address('first'))[0]!
      const role = paint.resolveRole({ node, materialIndex: 0, hitObject: hit })!
      expect(role).toBeTruthy()
      const initial = look('first')
      const sibling = look('second')
      const otherPart = () =>
        scope === 'part'
          ? engine.compiler.outline(`${node.id}#first/right`)[0]!.material
          : undefined
      const otherMaterial = otherPart()
      const args = {
        node,
        role,
        root: sceneRegistry.nodes.get(node.id)!,
        material: { properties: { color: '#ff0000' } },
        materialPreset: undefined,
      }
      const restore = paint.applyPreview(args)!
      expect(restore).toBeTypeOf('function')
      expect(look('first').color.getHexString()).toBe('ff0000')
      expect(look('second')).toBe(sibling)
      expect(otherPart()).toBe(otherMaterial)
      expect(
        [...engine.compiler.cells.values()]
          .flatMap((cell) => cell.group.children)
          .some((mesh) => (mesh as InstancedMesh).material === look('first')),
      ).toBe(true)
      restore()
      expect(look('first')).toBe(initial)
      const pickedMaterial = paint.getEffectiveMaterial!({
        node,
        role,
        nodes: useScene.getState().nodes,
      })
      expect(pickedMaterial).not.toBeNull()
      for (const readOnly of [false, true]) {
        useScene.setState({ readOnly })
        const click = { ...args, material: readOnly ? args.material : undefined }
        const finish = paint.applyPreview(click)! as (() => void) & { commit(): void }
        paint.commit!(click)
        finish.commit()
        expect(engine.compiler.overrides.size).toBe(0)
        expect(look('first')).toBe(initial)
      }
      useScene.setState({ readOnly: false })
      await act(async () => {
        paint.commit!(args)
        await settle()
      })
      expect(look('first').color.getHexString()).toBe('ff0000')
      expect(look('second')).toBe(sibling)
      const first = current().placements!.rows[0]!
      expect(
        (scope === 'part' ? first.partOverrides?.left?.slotOverrides : first.slotOverrides)?.body,
      ).toMatch(/^scene:/)
      expect(otherPart()).toBe(otherMaterial)
      expect(current().placements!.rows[1]!.slotOverrides).toBeUndefined()
      const erase = { ...args, node: current(), material: undefined }
      const cancelErase = paint.applyPreview(erase)!
      expect(look('first').color.getHexString()).toBe(initial.color.getHexString())
      cancelErase()
      expect(look('first').color.getHexString()).toBe('ff0000')
      await act(async () => {
        paint.commit!(erase)
        await settle()
      })
      expect(look('first').color.getHexString()).toBe(initial.color.getHexString())
      await act(async () => {
        useScene.document.history.undo()
        await settle()
      })
      expect(look('first').color.getHexString()).toBe('ff0000')
      await act(async () => {
        useScene.document.history.undo()
        await settle()
      })
      expect(look('first').color.getHexString()).toBe(initial.color.getHexString())
      expect(current()).toEqual(node)
    } finally {
      await renderer.unmount()
      await engine.dispose()
    }
  },
)

test('cheap main-thread and worker routing publish identical geometry and material slots', async () => {
  jest.useRealTimers()
  const original = elementRenderDefinition.compiledGeometry!
  let now = 0,
    cost = 0.25,
    localBuilds = 0,
    workerJobs = 0
  const ready: Promise<void>[] = []
  const clock = spyOn(performance, 'now').mockImplementation(() => now)
  registerNode({
    ...elementRenderDefinition,
    compiledGeometry: {
      ...original,
      build: (input) => {
        localBuilds++
        const result = original.build(input)
        now += cost
        return result
      },
      createWorker: () => {
        const worker = new Worker(new URL('../shared/geometry.worker.ts', import.meta.url))
        ready.push(
          new Promise((resolve) =>
            worker.addEventListener('message', (event) => {
              if (event.data.hello) resolve()
            }),
          ),
        )
        const post = worker.postMessage.bind(worker)
        worker.postMessage = (message, options) => {
          if (message.kind === 'job') workerJobs++
          post(message, options)
        }
        return worker
      },
    },
  })
  const node = ElementNode.parse({
    id: 'element_route',
    containedIn: null,
    bimClass: 'building-element-proxy',
    shapeSource: { kind: 'recipe', recipeId: 'pascal:box', version: 1 },
  })
  useScene.setState({ nodes: { [node.id]: node }, rootNodeIds: [node.id] })
  const { engine } = await createTestEngine({ paused: true, externalLoop: true })
  const renderer = await create(<ViewerIsland engine={engine} drivesFrames={false} paused />)
  const settle = () => engine.documentCompiler!.settle(() => Promise.resolve())
  const geometry = () =>
    [...engine.compiler.identity.slots.values()].map(({ primitive: p }) => ({
      part: { ...p.part, bufferHash: undefined },
      matrix: p.matrix.toArray(),
      address: p.address,
      hash: p.geometryHash,
      color: (p.material as MeshStandardMaterial).color.getHexString(),
    }))
  try {
    await act(settle)
    await Promise.all(ready)
    const expected = geometry()
    expect(expected.length).toBeGreaterThan(0)
    const initialBuilds = localBuilds
    engine.documentCompiler!.invalidateNode(node.id)
    await act(settle)
    expect(localBuilds).toBe(initialBuilds + 1)
    expect(workerJobs).toBe(0)
    expect(geometry()).toEqual(expected)
    cost = 40
    engine.documentCompiler!.invalidateNode(node.id)
    await act(settle)
    const beforeWorker = localBuilds
    engine.documentCompiler!.invalidateNode(node.id)
    await act(settle)
    expect(workerJobs).toBeGreaterThan(0)
    expect(localBuilds).toBe(beforeWorker)
    expect(geometry()).toEqual(expected)
  } finally {
    await renderer.unmount()
    await engine.dispose()
    clock.mockRestore()
    jest.useFakeTimers()
  }
}, 120_000)

test('mounted compiler readiness follows load chunks and capture settlement drains them while paused', async () => {
  jest.useRealTimers()
  registerNode(elementRenderDefinition)
  const children = Array.from({ length: 260 }, (_, i) => `element_capture${i}` as const)
  const level = LevelNode.parse({ id: 'level_capture', children })
  const nodes = Object.fromEntries(
    children.map((id) => [
      id,
      ElementNode.parse({
        id,
        parentId: level.id,
        containedIn: level.id,
        bimClass: 'building-element-proxy',
        shapeSource: { kind: 'recipe', recipeId: 'pascal:box', version: 1 },
      }),
    ]),
  )
  useScene.setState({ nodes: { ...nodes, [level.id]: level }, rootNodeIds: [level.id] })
  const { engine } = await createTestEngine({ paused: true, externalLoop: true })
  const renderer = await create(<ViewerIsland engine={engine} drivesFrames={false} paused />)
  try {
    engine.compiler.workers = undefined
    expect(pendingCompiledFrameCount()).toBe(260)
    await act(async () => {
      await engine.documentCompiler!.flush(Infinity)
    })
    expect(pendingCompiledFrameCount()).toBe(132)
    await act(async () => {
      await settleCompiledFrames()
    })
    expect(pendingCompiledFrameCount()).toBe(0)
    expect(engine.compiler.identity.nodes.size).toBe(260)
  } finally {
    await renderer.unmount()
    await engine.dispose()
    jest.useFakeTimers()
  }
})

test('synchronous capture flush drains the complete synchronous load', async () => {
  registerNode(elementRenderDefinition)
  const children = Array.from({ length: 260 }, (_, i) => `element_sync${i}` as const)
  const level = LevelNode.parse({ id: 'level_sync', children })
  const nodes = Object.fromEntries(
    children.map((id) => [
      id,
      ElementNode.parse({
        id,
        parentId: level.id,
        containedIn: level.id,
        bimClass: 'building-element-proxy',
        shapeSource: { kind: 'recipe', recipeId: 'pascal:box', version: 1 },
      }),
    ]),
  )
  useScene.setState({ nodes: { ...nodes, [level.id]: level }, rootNodeIds: [level.id] })
  const { engine } = await createTestEngine({ paused: true, externalLoop: true })
  const renderer = await create(<ViewerIsland engine={engine} drivesFrames={false} paused />)
  try {
    engine.compiler.workers = undefined
    syncCompiledFrames()
    expect(engine.compiler.identity.nodes.size).toBe(260)
    expect(pendingCompiledFrameCount()).toBe(0)
  } finally {
    await renderer.unmount()
    await engine.dispose()
  }
})
