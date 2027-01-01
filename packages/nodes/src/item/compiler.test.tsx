import { expect, jest, spyOn, test } from 'bun:test'
import {
  type AnyNode,
  ItemNode,
  LevelNode,
  registerNode,
  SlabNode,
  sceneRegistry,
  useLiveNodeOverrides,
  useLiveTransforms,
  useRegistry,
  useScene,
} from '@pascal-app/core'
import { act, create } from '@react-three/test-renderer'
import { useRef } from 'react'
import { BoxGeometry, Group, Mesh, MeshStandardMaterial } from 'three'
import {
  acquireLod0Lock,
  combinePaintPreviews,
  createPaintPreviewOwner,
  createTestEngine,
  FloorElevationSystem,
  installMountedScene,
  CompiledNodeChildren as NodeChildren,
  systemViewer,
  ViewerIsland,
} from '../__tests__/harness'
import { itemRenderDefinition } from './definition.render'
import { itemPaint } from './paint'

installMountedScene()
type Loaded = { root: Group; release: () => void } | null
function island({ node }: { node: AnyNode }) {
  const ref = useRef<Group>(null!)
  useRegistry(node.id, node.type, ref)
  return (
    <group ref={ref} userData={{ island: true }}>
      <mesh geometry={new BoxGeometry()} material={new MeshStandardMaterial()} />
    </group>
  )
}
function asset() {
  const root = new Group()
  const geometry = new BoxGeometry()
  geometry.clearGroups()
  root.add(new Mesh(geometry, new MeshStandardMaterial()))
  return { root, release: jest.fn() }
}
function item() {
  return ItemNode.parse({
    id: 'item_compiler',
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
}
async function fixture(node = item()) {
  const urls: string[] = []
  const loads: ReturnType<typeof Promise.withResolvers<Loaded>>[] = []
  registerNode({
    ...itemRenderDefinition,
    renderer: { kind: 'parametric', module: async () => ({ default: island }) },
    compiledAsset: {
      ...itemRenderDefinition.compiledAsset!,
      load: (view) => {
        urls.push(view.asset.src)
        const request = Promise.withResolvers<Loaded>()
        loads.push(request)
        return request.promise
      },
    },
  })
  useScene.setState({ nodes: { [node.id]: node }, rootNodeIds: [node.id] })
  const { engine } = await createTestEngine({ paused: true, externalLoop: true })
  const renderer = await create(
    <ViewerIsland engine={engine} drivesFrames={false} paused>
      <NodeChildren ids={[node.id]} />
    </ViewerIsland>,
  )
  await act(async () => {
    await engine.documentCompiler!.flush()
  })
  return {
    node,
    engine,
    renderer,
    loads,
    urls,
    async dispose() {
      await renderer.unmount()
      await engine.dispose()
    },
  }
}
async function complete(f: Awaited<ReturnType<typeof fixture>>, index: number, loaded: Loaded) {
  await act(async () => {
    f.loads[index]!.resolve(loaded)
    await Promise.resolve()
  })
  await act(async () => {
    await f.engine.documentCompiler!.flush()
  })
}

test('loading preclaims assets, and what a preview says of a thing is drawn where it is, in its batch', async () => {
  const f = await fixture()
  const loaded = asset()
  try {
    expect(sceneRegistry.nodes.has(f.node.id)).toBe(false)
    expect(f.engine.compiler.identity.nodes.has(f.node.id)).toBe(false)
    await act(async () =>
      useScene
        .getState()
        .createNode({ ...item(), id: 'item_other', metadata: { isTransient: true } }),
    )
    await complete(f, 0, loaded)
    expect(f.loads).toHaveLength(1)
    expect(sceneRegistry.nodes.get(f.node.id)?.userData.compilerStandIn).toBe(true)
    const width = () => {
      const [drawn] = f.engine.compiler.outline(f.node.id) as Mesh[]
      drawn!.geometry.computeBoundingBox()
      const { min, max } = drawn!.geometry.boundingBox!.clone().applyMatrix4(drawn!.matrixWorld)
      return max.x - min.x
    }
    const stored = width()
    for (const scale of [2, 1]) {
      await act(async () => {
        if (scale === 1) useLiveNodeOverrides.getState().clear(f.node.id)
        else useLiveNodeOverrides.getState().set(f.node.id, { scale: [scale, scale, scale] })
        await f.engine.documentCompiler!.flush()
      })
      expect(sceneRegistry.nodes.get(f.node.id)?.userData.compilerStandIn).toBe(true)
      expect(width()).toBeCloseTo(stored * scale)
    }
    await act(async () => {
      useLiveTransforms.getState().set(f.node.id, { position: [4, 0, 0], rotation: 0 })
      await f.engine.documentCompiler!.flush()
    })
    expect(sceneRegistry.nodes.get(f.node.id)?.userData.compilerStandIn).toBe(true)
    expect(f.engine.compiler.outline(f.node.id)[0]!.matrixWorld.elements[12]).toBe(4)
    await act(async () => useLiveTransforms.getState().clear(f.node.id))
    expect(f.engine.compiler.outline(f.node.id)[0]!.matrixWorld.elements[12]).toBe(0)
  } finally {
    await f.dispose()
  }
})

test.each(['success', 'failure'] as const)(
  'a stale asset %s cannot replace a newer node or force it onto the island',
  async (result) => {
    const f = await fixture()
    const stale = asset()
    try {
      await act(async () => {
        useScene.getState().updateNode(f.node.id, {
          position: [7, 0, 0],
          asset: { ...f.node.asset, src: '/changed.glb' },
        })
        await f.engine.documentCompiler!.flush()
        if (result === 'success') f.loads[0]!.resolve(stale)
        else f.loads[0]!.reject(new Error('old failure'))
        await Promise.resolve()
        await Promise.resolve()
      })
      await act(async () => f.engine.documentCompiler!.flush())
      expect(f.engine.compiler.islandNodes.has(f.node.id)).toBe(false)
      expect(f.loads).toHaveLength(2)
      await complete(f, 1, asset())
      expect(f.engine.compiler.outline(f.node.id)[0]!.matrixWorld.elements[12]).toBe(7)
      if (result === 'success') expect(stale.release).toHaveBeenCalledTimes(1)
    } finally {
      await f.dispose()
    }
  },
)

test.each(['success', 'failure'] as const)(
  'loading another document rejects old asset %s and resets the bridge cache',
  async (result) => {
    const f = await fixture()
    const stale = asset()
    try {
      await act(async () => {
        useScene.document.load(useScene.document.snapshot())
        await f.engine.documentCompiler!.flush()
        if (result === 'success') f.loads[0]!.resolve(stale)
        else f.loads[0]!.reject(new Error('old document'))
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(f.loads).toHaveLength(2)
      expect(f.engine.compiler.islandNodes.size).toBe(0)
      await complete(f, 1, asset())
      expect(f.engine.compiler.identity.nodes.has(f.node.id)).toBe(true)
      if (result === 'success') expect(stale.release).toHaveBeenCalledTimes(1)
    } finally {
      await f.dispose()
    }
  },
)

test('transient and hosted catalog items remain on the island', () => {
  const node = item()
  const eligible = itemRenderDefinition.compiledAsset!.eligible
  expect(eligible({ ...node, metadata: { isTransient: true } })).toBe(false)
  expect(eligible({ ...node, asset: { ...node.asset, attachTo: 'ceiling' } })).toBe(false)
  expect(eligible({ ...node, wallId: 'wall_host' })).toBe(false)
  expect(eligible(node)).toBe(true)
})

test('the real static asset adapter shares the island loader and releases its GLB after the last compiled owner', async () => {
  const { loadCompiledItem } = await import('./renderer')
  const { ItemGLTFLoader } = await import('./model-loader')
  const { useLoader } = await import('@react-three/fiber')
  const node = {
    ...item(),
    asset: { ...item().asset, src: 'https://example.test/shared-compiler-source.glb' },
  }
  const ctx = {
    resolve: () => undefined,
    children: [],
    siblings: [],
    parent: null,
    materials: {},
    sceneNodes: {},
    extensions: {
      'pascal:viewer': { renderer: {}, shading: 'rendered', textures: false, colorPreset: 'clay' },
    },
  }
  useLoader.preload(ItemGLTFLoader, node.asset.src)
  await Promise.resolve()
  await Promise.resolve()
  const read = useLoader
  const gltf = read(ItemGLTFLoader, node.asset.src)
  const geometry = (gltf.scene.children[0] as Mesh).geometry
  let disposed = 0
  geometry.addEventListener('dispose', () => disposed++)
  const first = await loadCompiledItem(node, ctx)
  const second = await loadCompiledItem(node, ctx)
  expect(first).not.toBeNull()
  expect((first!.root.children[0]!.children[0]!.children[0] as Mesh).geometry).toBe(geometry)
  first!.release()
  jest.runOnlyPendingTimers()
  expect(disposed).toBe(0)
  second!.release()
  jest.runOnlyPendingTimers()
  expect(disposed).toBe(1)
})

test('the static asset adapter reports the scene materials its model names, slot by slot', async () => {
  const { loadCompiledItem } = await import('./renderer')
  const { ItemGLTFLoader } = await import('./model-loader')
  const { useLoader } = await import('@react-three/fiber')
  const node = {
    ...item(),
    asset: { ...item().asset, src: 'https://example.test/model-authored-material.glb' },
  }
  // The item names no material itself: `scene:mat_a` is written in the model.
  expect(node.slots ?? {}).toEqual({})
  useLoader.preload(ItemGLTFLoader, node.asset.src)
  await Promise.resolve()
  await Promise.resolve()
  const read = useLoader
  const gltf = read(ItemGLTFLoader, node.asset.src)
  const authored = new MeshStandardMaterial()
  authored.name = 'slot_seat'
  authored.userData.pascal_material = 'scene:mat_a'
  const loose = new MeshStandardMaterial()
  loose.userData.pascal_material = 'scene:mat_b'
  ;(gltf.scene.children[0] as Mesh).material = authored
  gltf.scene.add(new Mesh((gltf.scene.children[0] as Mesh).geometry, loose))
  const paint = (id: string) => ({ id, name: id, material: { properties: { color: '#808080' } } })
  const ctx = {
    resolve: () => undefined,
    children: [],
    siblings: [],
    parent: null,
    materials: { mat_a: paint('mat_a'), mat_b: paint('mat_b'), mat_c: paint('mat_c') },
    sceneNodes: {},
    extensions: {
      'pascal:viewer': { renderer: {}, shading: 'rendered', textures: true, colorPreset: 'clay' },
    },
  } as never
  const ids = async (slots?: Record<string, string>) => {
    const loaded = await loadCompiledItem({ ...node, slots }, ctx)
    loaded!.release()
    return loaded!.root.userData.pascalSceneMaterialIds
  }
  // A material outside any slot keeps its authored look: `mat_b` is not read.
  expect(await ids()).toEqual(['mat_a'])
  // An override that resolves takes the slot; one that dangles leaves the model's ref in force.
  expect(await ids({ seat: '#336699' })).toEqual([])
  expect(await ids({ seat: 'scene:mat_c' })).toEqual(['mat_c'])
  expect(await ids({ seat: 'scene:mat_missing' })).toEqual(['mat_a', 'mat_missing'])
  jest.runOnlyPendingTimers()
})

test.each(['cutout', 'groups'] as const)(
  'the static asset adapter rejects unsupported %s without mutating the shared source',
  async (kind) => {
    const { loadCompiledItem } = await import('./renderer')
    const { ItemGLTFLoader } = await import('./model-loader')
    const { useLoader } = await import('@react-three/fiber')
    const node = {
      ...item(),
      asset: { ...item().asset, src: `https://example.test/unsupported-${kind}.glb` },
    }
    useLoader.preload(ItemGLTFLoader, node.asset.src)
    await Promise.resolve()
    await Promise.resolve()
    const read = useLoader
    const gltf = read(ItemGLTFLoader, node.asset.src)
    if (kind === 'cutout') {
      const group = new Group()
      group.name = 'cutout'
      gltf.scene.add(group)
    } else {
      const mesh = gltf.scene.children[0] as Mesh
      mesh.material = [new MeshStandardMaterial()]
      mesh.geometry.groups[0]!.materialIndex = 9
    }
    const loaded = await loadCompiledItem(node, {
      resolve: () => undefined,
      children: [],
      siblings: [],
      parent: null,
      materials: {},
      sceneNodes: {},
      extensions: {
        'pascal:viewer': {
          renderer: {},
          shading: 'rendered',
          textures: false,
          colorPreset: 'clay',
        },
      },
    })
    expect(loaded).toBeNull()
    // The renderer that takes over mounts later than the next timer: it must find the same model.
    jest.advanceTimersByTime(1_000)
    expect(read(ItemGLTFLoader, node.asset.src)).toBe(gltf)
    if (kind === 'groups')
      expect((gltf.scene.children[0] as Mesh).geometry.groups[0]!.materialIndex).toBe(9)
  },
)

test('a material revision invalidates a pending load even when the item row is unchanged', async () => {
  const f = await fixture()
  const stale = asset()
  try {
    await act(async () => {
      useScene.document.transact({ origin: 'local', history: 'record' }, (tx) =>
        tx.addSceneMaterial({ id: 'mat_pending', name: 'New finish', material: {} }),
      )
      f.loads[0]!.resolve(stale)
      await Promise.resolve()
    })
    await act(async () => f.engine.documentCompiler!.flush())
    expect(stale.release).toHaveBeenCalledTimes(1)
    expect(f.loads).toHaveLength(2)
    expect(sceneRegistry.mounted.has(f.node.id)).toBe(false)
    await complete(f, 1, asset())
    expect(f.engine.compiler.identity.nodes.has(f.node.id)).toBe(true)
  } finally {
    await f.dispose()
  }
})

test('320 placements on a raised slab preclaim once, share one conversion, and invalidate only overlapping footprints', async () => {
  const { ItemGLTFLoader } = await import('./model-loader')
  const { useLoader } = await import('@react-three/fiber')
  const src = 'https://example.test/repeated-chair.glb'
  useLoader.preload(ItemGLTFLoader, src)
  await Promise.resolve()
  await Promise.resolve()
  const read = useLoader
  const gltf = read(ItemGLTFLoader, src)
  const mesh = gltf.scene.children[0] as Mesh
  const dispose = spyOn(mesh.geometry, 'dispose')
  const clone = spyOn(gltf.scene, 'clone')
  const gate = Promise.withResolvers<void>()
  const adapter = itemRenderDefinition.compiledAsset!
  const load = jest.fn(async (...args: Parameters<typeof adapter.load>) => {
    await gate.promise
    return adapter.load(...args)
  })
  registerNode({ ...itemRenderDefinition, compiledAsset: { ...adapter, load } })
  const level = LevelNode.parse({ id: 'level_assets' })
  const slab = SlabNode.parse({
    id: 'slab_platform',
    parentId: level.id,
    elevation: 0.6,
    polygon: [
      [0, 0],
      [5, 0],
      [5, 5],
      [0, 5],
    ],
  })
  const items = Array.from({ length: 320 }, (_, i) =>
    ItemNode.parse({
      ...item(),
      id: `item_repeat_${i}`,
      asset: { ...item().asset, src },
      parentId: level.id,
      position: [i === 0 ? 2 : 12, 0.1, 2],
      scale: [1 + i / 320, 1, 1],
    }),
  )
  const first = items[0]!,
    far = items[1]!
  const nodes = [level, slab, ...items]
  useScene.setState({
    nodes: Object.fromEntries(nodes.map((node) => [node.id, node])),
    rootNodeIds: [level.id],
  })
  const { engine } = await createTestEngine({ paused: true, externalLoop: true })
  const renderer = await create(
    <ViewerIsland engine={engine} drivesFrames={false} paused>
      <NodeChildren ids={items.map((node) => node.id)} />
      <FloorElevationSystem />
    </ViewerIsland>,
  )
  const compiler = engine.compiler
  const settle = () => engine.documentCompiler!.settle(() => Promise.resolve())
  try {
    await act(async () => engine.documentCompiler!.flush(Infinity))
    expect(clone).not.toHaveBeenCalled()
    expect(load).toHaveBeenCalledTimes(1)
    expect(engine.documentCompiler!.census().inFlight).toBe(256)
    expect(sceneRegistry.mounted.size).toBe(0)
    await act(async () => {
      gate.resolve()
      await settle()
      await renderer.advanceFrames(2, 0.016)
    })
    expect(clone).toHaveBeenCalledTimes(1)
    expect(compiler.stats.ownershipChanges).toBe(0)
    expect(compiler.islandNodes.size).toBe(0)
    expect(compiler.standIns.size).toBe(321)
    expect(sceneRegistry.mounted.size).toBe(0)
    const primitive = (id: string) =>
      compiler.identity.slots.get([...compiler.identity.nodes.get(id)!][0]!)!.primitive
    expect(primitive(first.id).matrix.elements[13]).toBeCloseTo(0.7)
    expect(primitive(far.id).matrix.elements[0]).toBeCloseTo(1 + 1 / 320)
    expect(primitive(first.id).part.positions).toBe(primitive(far.id).part.positions)
    const stable = primitive(far.id)
    const scans = useScene.document.diagnostics.nodeEnumerations
    await act(async () => {
      useScene.getState().updateNode(slab.id, { elevation: 0.9 })
      await settle()
    })
    expect(primitive(first.id).matrix.elements[13]).toBeCloseTo(1)
    expect(primitive(far.id)).toBe(stable)
    expect(load).toHaveBeenCalledTimes(1)
    expect(useScene.getState().dirtyNodes.has(first.id)).toBe(false)
    await act(async () => {
      useLiveTransforms.getState().set(first.id, { position: [15, 0.1, 1], rotation: 0.5 })
      await renderer.advanceFrames(2, 0.016)
    })
    const frame = compiler.standIns.get(first.id)!
    expect(frame.position.y).toBeCloseTo(0.1)
    expect(frame.children.length).toBe(0)
    await act(async () => useLiveTransforms.getState().clear(first.id))
    expect(frame.position.y).toBeCloseTo(1)
    await act(async () =>
      useLiveTransforms.getState().set(slab.id, { position: [10, 0, 0], rotation: 0 }),
    )
    expect(frame.position.y).toBeCloseTo(0.1)
    expect(compiler.standIns.get(far.id)!.position.y).toBeCloseTo(1)
    await act(async () => useLiveTransforms.getState().clear(slab.id))
    expect(frame.position.y).toBeCloseTo(1)
    expect(compiler.standIns.get(far.id)!.position.y).toBeCloseTo(0.1)
    expect(useScene.document.diagnostics.nodeEnumerations).toBe(scans)
    await act(async () => {
      useScene.getState().deleteNode(slab.id)
      await settle()
    })
    expect(primitive(first.id).matrix.elements[13]).toBeCloseTo(0.1)
  } finally {
    await renderer.unmount()
    await engine.dispose()
    clone.mockRestore()
  }
  jest.runOnlyPendingTimers()
  expect(dispose).toHaveBeenCalledTimes(1)
  dispose.mockRestore()
})

test('a failed asset retries on edit and keeps its mounted fallback until the replacement is ready', async () => {
  const f = await fixture()
  try {
    await complete(f, 0, null)
    expect(f.engine.compiler.islandNodes.has(f.node.id)).toBe(true)
    const fallback = sceneRegistry.mounted.get(f.node.id)
    expect(fallback?.userData.island).toBe(true)
    await act(async () => {
      useScene.getState().updateNode(f.node.id, { position: [1, 0, 0] })
      await f.engine.documentCompiler!.flush()
    })
    expect(sceneRegistry.mounted.get(f.node.id)).toBe(fallback)
    await complete(f, 1, asset())
    expect(sceneRegistry.mounted.has(f.node.id)).toBe(false)
    expect(f.engine.compiler.standIns.get(f.node.id)?.position.x).toBe(1)
  } finally {
    await f.dispose()
  }
})

test('a changed asset can publish before its superseded decode returns', async () => {
  const f = await fixture()
  const stale = asset()
  try {
    await act(async () => {
      useScene.getState().updateNode(f.node.id, { asset: { ...f.node.asset, src: '/next.glb' } })
      await Promise.resolve()
      await f.engine.documentCompiler!.flush()
    })
    expect(f.loads).toHaveLength(2)
    await complete(f, 1, asset())
    expect(f.engine.compiler.identity.nodes.has(f.node.id)).toBe(true)
    await complete(f, 0, stale)
    expect(stale.release).toHaveBeenCalledTimes(1)
  } finally {
    await f.dispose()
  }
})

test('one model glazes a cabinet and a facade from two templates', () => {
  const { key } = itemRenderDefinition.compiledAsset!
  const context = { materials: {} } as never
  const cabinet = item()
  const facade = ItemNode.parse({ ...cabinet, metadata: { exteriorGlazing: true } })
  expect(key(ItemNode.parse({ ...cabinet, id: 'item_peer' }), context)).toBe(key(cabinet, context))
  expect(key(facade, context)).not.toBe(key(cabinet, context))
})

test('asset revision, corrective transform and material split templates within the decode and fallback budgets', async () => {
  const gate = Promise.withResolvers<void>()
  let loading = 0,
    peak = 0
  const load = jest.fn(async () => {
    peak = Math.max(peak, ++loading)
    await gate.promise
    loading--
    return null
  })
  registerNode({
    ...itemRenderDefinition,
    renderer: { kind: 'parametric', module: async () => ({ default: island }) },
    compiledAsset: { ...itemRenderDefinition.compiledAsset!, load },
  })
  const source = item()
  const items = Array.from({ length: 44 }, (_, i) =>
    ItemNode.parse({
      ...source,
      id: `item_variant_${i}`,
      asset: {
        ...source.asset,
        src: `/chair.glb?v=${Math.floor(i / 4)}`,
        offset: [i % 4 === 1 ? 1 : 0, 0, 0],
      },
      slots: i % 4 === 2 ? { base: 'library:green' } : undefined,
      scale: [1 + i, 1, 1],
    }),
  )
  const ids = items.map((node) => node.id)
  useScene.setState({
    nodes: Object.fromEntries(items.map((node) => [node.id, node])),
    rootNodeIds: ids,
  })
  const { engine } = await createTestEngine({ paused: true, externalLoop: true })
  const view = await create(
    <ViewerIsland engine={engine} drivesFrames={false} paused>
      <NodeChildren ids={ids} />
    </ViewerIsland>,
  )
  try {
    await act(async () => engine.documentCompiler!.flush(Infinity))
    expect(peak).toBe(8)
    expect(engine.documentCompiler!.census().inFlight).toBe(44)
    await act(async () => {
      gate.resolve()
      for (let i = 0; i < 40; i++) await Promise.resolve()
    })
    expect(load).toHaveBeenCalledTimes(33)
    await act(async () => engine.documentCompiler!.flush(Infinity))
    expect(engine.compiler.islandNodes.size).toBe(32)
    await act(async () => engine.documentCompiler!.settle(() => Promise.resolve()))
    expect(engine.compiler.islandNodes.size).toBe(44)
    expect(sceneRegistry.mounted.size).toBe(44)
    expect(peak).toBe(8)
  } finally {
    await view.unmount()
    await engine.dispose()
  }
})

test('compiled item paint commit releases the preview across republication, clay mode and undo', async () => {
  const { ItemGLTFLoader } = await import('./model-loader')
  const { useLoader } = await import('@react-three/fiber')
  const src = 'https://example.test/painted-chair.glb'
  useLoader.preload(ItemGLTFLoader, src)
  await Promise.resolve()
  await Promise.resolve()
  const read = useLoader
  const gltf = read(ItemGLTFLoader, src)
  const authored = (gltf.scene.children[0] as Mesh).material as MeshStandardMaterial
  authored.name = 'slot_fabric'
  const node = ItemNode.parse({ ...item(), asset: { ...item().asset, src } })
  registerNode(itemRenderDefinition)
  const { textures, shading } = systemViewer.getState()
  systemViewer.setState({ textures: true, shading: 'rendered' })
  useScene.setState({ nodes: { [node.id]: node }, rootNodeIds: [node.id] })
  const { engine } = await createTestEngine({ paused: true, externalLoop: true })
  const renderer = await create(
    <ViewerIsland engine={engine} drivesFrames={false} paused>
      <NodeChildren ids={[node.id]} />
    </ViewerIsland>,
  )
  const settle = () => act(async () => engine.documentCompiler!.settle(() => Promise.resolve()))
  try {
    await settle()
    const root = engine.compiler.standIns.get(node.id)!
    const shown = () => {
      let value: MeshStandardMaterial | undefined
      engine.compiler.forEachSource(node.id, ({ material, slotId }) => {
        if (slotId === 'fabric') value = material as MeshStandardMaterial
      })
      return value!
    }
    expect(shown()).toBe(authored)
    const args = {
      node,
      role: 'fabric',
      root,
      nodes: useScene.getState().nodes,
      materials: {},
      material: { preset: 'custom' as const, properties: { color: '#ac1234' } },
      materialPreset: undefined,
    }
    const interaction = createPaintPreviewOwner().wrap({
      key: node.id,
      preview: () => combinePaintPreviews([itemPaint.applyPreview(args)!]),
      apply: () => itemPaint.commit!(args),
    })!
    const revision = useScene.document.revision()
    interaction.preview()
    expect(shown().color.getHexString()).toBe('ac1234')
    expect(useScene.document.revision()).toBe(revision)
    interaction.apply()
    expect(shown()).toBe(authored)
    expect(root.children).toHaveLength(0)
    await settle()
    expect(shown().color.getHexString()).toBe('ac1234')
    systemViewer.setState({ textures: false })
    await settle()
    expect(shown().color.getHexString()).not.toBe('ac1234')
    systemViewer.setState({ textures: true })
    useScene.temporal.getState().undo()
    await settle()
    expect(shown()).toBe(authored)
    expect(root.children).toHaveLength(0)
  } finally {
    await renderer.unmount()
    await engine.dispose()
    systemViewer.setState({ textures, shading })
  }
})

test('a pose edit reuses the pending decode and publishes the latest placement', async () => {
  const f = await fixture()
  try {
    await act(async () => {
      useScene.getState().updateNode(f.node.id, { position: [7, 0, 0] })
    })
    await complete(f, 0, asset())
    expect(f.loads).toHaveLength(1)
    await act(async () => f.engine.documentCompiler!.settle(() => Promise.resolve()))
    expect(f.engine.compiler.standIns.get(f.node.id)?.position.x).toBe(7)
  } finally {
    await f.dispose()
  }
})

test('a queued placement retries a rejected template while failed users still await publication', async () => {
  const model = asset()
  let attempts = 0
  const load = async () => (++attempts === 1 ? null : model)
  registerNode({
    ...itemRenderDefinition,
    compiledAsset: { ...itemRenderDefinition.compiledAsset!, load },
  })
  const source = item()
  const nodes = Array.from({ length: 257 }, (_, i) => ({
    ...source,
    id: `item_pending_${i}` as const,
  }))
  useScene.setState({
    nodes: Object.fromEntries(nodes.map((node) => [node.id, node])),
    rootNodeIds: nodes.map((node) => node.id),
  })
  const { engine } = await createTestEngine({ paused: true, externalLoop: true })
  const view = await create(
    <ViewerIsland engine={engine} drivesFrames={false} paused>
      <group />
    </ViewerIsland>,
  )
  try {
    await act(async () => engine.documentCompiler!.settle(() => Promise.resolve()))
    expect(attempts).toBe(2)
    expect(engine.compiler.standIns.has(nodes[256]!.id)).toBe(true)
    await act(async () => {
      useScene.getState().updateNode(nodes[0]!.id, { position: [4, 0, 0] })
      await engine.documentCompiler!.settle(() => Promise.resolve())
    })
    expect(attempts).toBe(2)
    expect(engine.compiler.standIns.get(nodes[0]!.id)?.position.x).toBe(4)
  } finally {
    await view.unmount()
    await engine.dispose()
  }
  expect(model.release).toHaveBeenCalledTimes(1)
})

test('compiled cold load selects a sidecar and the capture lock awaits the LOD0 page', async () => {
  jest.useRealTimers()
  const base = 'a'.repeat(64),
    far = 'b'.repeat(64)
  const cost = {
    storedBytes: 1024,
    geometryBytes: 128,
    drawGroups: 1,
    drawnTriangles: 12,
    storedTriangles: 12,
  }
  const node = ItemNode.parse({
    ...item(),
    position: [0, 0, -500],
    source: {
      kind: 'script',
      artifact: base,
      script: 'c'.repeat(64),
      manifest: {
        triangles: 1200,
        bounds: { min: [-0.1, 0, -0.1], max: [0.1, 0.2, 0.1] },
        lods: {
          version: 1,
          generatorVersion: 1,
          lod0: cost,
          lod1: { kind: 'reuse', level: 0 },
          lod2: { kind: 'mesh', artifact: far, slotIds: [], cost },
        },
      },
    },
  })
  const f = await fixture(node)
  try {
    expect(f.urls).toEqual(['artifact://' + far])
    await complete(f, 0, asset())
    await act(async () => {
      await f.engine.documentCompiler!.settle()
    })
    expect(f.engine.compiler.identity.nodes.has(node.id)).toBe(true)
    const lock = acquireLod0Lock()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(f.urls).toEqual(['artifact://' + far, 'artifact://' + base])
    expect(f.engine.compiler.identity.nodes.has(node.id)).toBe(true)
    f.loads[1]!.resolve(asset())
    const release = await lock
    expect(
      [...f.engine.compiler.identity.slots.values()].every((s) => s.primitive.visualLevel === 0),
    ).toBe(true)
    release()
  } finally {
    await f.dispose()
    jest.useFakeTimers()
  }
})

test('catalog asset.visualLods compiles without island fallback and stays off-compiler on prototype levels', async () => {
  jest.useRealTimers()
  const { loadCompiledItem } = await import('./renderer')
  const { ItemGLTFLoader } = await import('./model-loader')
  const { useLoader } = await import('@react-three/fiber')
  const baseHash = '1'.repeat(64)
  const midHash = '2'.repeat(64)
  const farHash = '3'.repeat(64)
  const visualLods = {
    version: 1 as const,
    bounds: {
      min: [-0.5, 0, -0.5] as [number, number, number],
      max: [0.5, 1, 0.5] as [number, number, number],
    },
    base: { url: 'https://example.test/catalog-base.glb', hash: baseHash, triangles: 1200 },
    mid: { url: 'https://example.test/catalog-mid.glb', hash: midHash, triangles: 400 },
    far: { url: 'https://example.test/catalog-far.glb', hash: farHash, triangles: 40, proxy: true },
  }
  const catalogNode = ItemNode.parse({
    ...item(),
    id: 'item_catalog_lod',
    position: [0, 0, -500],
    asset: {
      ...item().asset,
      src: visualLods.base.url,
      visualLods,
    },
  })
  useLoader.preload(ItemGLTFLoader, visualLods.base.url)
  await Promise.resolve()
  await Promise.resolve()
  const direct = await loadCompiledItem(catalogNode, {
    resolve: () => undefined,
    children: [],
    siblings: [],
    parent: null,
    materials: {},
    sceneNodes: {},
    extensions: {
      'pascal:viewer': { renderer: {}, shading: 'rendered', textures: false, colorPreset: 'clay' },
    },
  })
  expect(direct).not.toBeNull()
  direct!.release()

  const f = await fixture(catalogNode)
  try {
    expect(f.urls).toEqual([visualLods.far.url])
    await complete(f, 0, asset())
    await act(async () => {
      await f.engine.documentCompiler!.settle()
    })
    expect(f.engine.compiler.identity.nodes.has(catalogNode.id)).toBe(true)
    const lock = acquireLod0Lock()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(f.urls).toEqual([visualLods.far.url, visualLods.base.url])
    f.loads[1]!.resolve(asset())
    const release = await lock
    expect(
      [...f.engine.compiler.identity.slots.values()].every((s) => s.primitive.visualLevel === 0),
    ).toBe(true)
    release()

    // Prototype-level catalog items with visualLods stay on the island for LinkedLevelSystem.
    await act(async () => {
      useScene.setState({
        nodes: {
          level_proto: {
            id: 'level_proto',
            type: 'level',
            object: 'node',
            visible: true,
            metadata: {},
            children: ['item_proto_lod'],
            level: 0,
            height: 3,
          },
          level_inst: {
            id: 'level_inst',
            type: 'level',
            object: 'node',
            visible: true,
            metadata: {},
            children: [],
            level: 1,
            height: 3,
            instanceOf: { prototypeLevelId: 'level_proto' },
          },
          item_proto_lod: {
            ...catalogNode,
            id: 'item_proto_lod',
            parentId: 'level_proto',
          },
        } as never,
        rootNodeIds: ['level_proto', 'level_inst'],
      })
      await f.engine.documentCompiler!.flush()
    })
    expect(f.engine.compiler.identity.nodes.has('item_proto_lod' as never)).toBe(false)
  } finally {
    await f.dispose()
    jest.useFakeTimers()
  }
})
