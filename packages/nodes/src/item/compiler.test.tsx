import { expect, jest, test } from 'bun:test'
import {
  type AnyNode,
  ItemNode,
  registerNode,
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
  createTestEngine,
  installMountedScene,
  CompiledNodeChildren as NodeChildren,
  ViewerIsland,
} from '../__tests__/harness'
import { itemRenderDefinition } from './definition.render'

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

test('loading keeps the island drawn; unrelated commits do not discard an asset; live overrides return it to the island', async () => {
  const f = await fixture()
  const loaded = asset()
  try {
    expect(sceneRegistry.nodes.get(f.node.id)?.userData.island).toBe(true)
    expect(f.engine.compiler.identity.nodes.has(f.node.id)).toBe(false)
    await act(async () =>
      useScene
        .getState()
        .createNode({ ...item(), id: 'item_other', metadata: { isTransient: true } }),
    )
    await complete(f, 0, loaded)
    expect(f.loads).toHaveLength(1)
    expect(sceneRegistry.nodes.get(f.node.id)?.userData.compilerStandIn).toBe(true)
    await act(async () => {
      useLiveNodeOverrides.getState().set(f.node.id, { scale: [2, 2, 2] })
      await f.engine.documentCompiler!.flush()
    })
    expect(f.engine.compiler.identity.nodes.has(f.node.id)).toBe(false)
    expect(sceneRegistry.nodes.get(f.node.id)?.userData.island).toBe(true)
    expect(loaded.release).toHaveBeenCalledTimes(1)
    await act(async () => {
      useLiveNodeOverrides.getState().clear(f.node.id)
      await f.engine.documentCompiler!.flush()
    })
    expect(f.loads).toHaveLength(2)
    await complete(f, 1, asset())
    expect(sceneRegistry.nodes.get(f.node.id)?.userData.compilerStandIn).toBe(true)
    await act(async () => {
      useLiveTransforms.getState().set(f.node.id, { position: [4, 0, 0], rotation: 0 })
      await f.engine.documentCompiler!.flush()
    })
    expect(sceneRegistry.nodes.get(f.node.id)?.userData.island).toBe(true)
    expect(f.engine.compiler.identity.nodes.has(f.node.id)).toBe(false)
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
        useScene.getState().updateNode(f.node.id, { position: [7, 0, 0] })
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
    await complete(f, 1, asset())
    expect(f.engine.compiler.identity.nodes.has(f.node.id)).toBe(true)
  } finally {
    await f.dispose()
  }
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
