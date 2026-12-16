import { expect, spyOn, test } from 'bun:test'
import {
  ColumnNode,
  configureArtifactStore,
  DoorNode,
  GeometryArtifactManifest,
  getArtifactStore,
  ItemNode,
  sceneRegistry,
  useScene,
  WindowNode,
} from '@pascal-app/core'
import * as viewer from '@pascal-app/viewer'
import { resolveCdnUrl, useViewer } from '@pascal-app/viewer'
import { useLoader } from '@react-three/fiber'
import { BoxGeometry, DataTexture, Group, Mesh, MeshStandardMaterial } from 'three'
import { installMountedScene, mount, settle } from '../__tests__/harness'
import { ScriptedOpeningModel } from '../shared/scripted-opening'
import { itemDefinition } from './definition'
import { createUnavailableItemGltf, ItemGLTFLoader } from './model-loader'
import { ItemRenderer } from './renderer'

installMountedScene({ nodes: [itemDefinition] })

test.each([false, true])(
  'authored Glass appearance survives item rendering (material array: %s)',
  async (array) => {
    useViewer.setState({ textures: true, shading: 'rendered' })
    const texture = new DataTexture(new Uint8Array([33, 80, 120, 90]), 1, 1)
    const authored = new MeshStandardMaterial({
      color: '#227799',
      map: texture,
      transparent: true,
      opacity: 0.42,
      roughness: 0.17,
      metalness: 0.23,
    })
    authored.name = 'Glass'
    const node = ItemNode.parse({
      id: 'item_authored-glass',
      asset: {
        id: 'authored-glass',
        name: 'Authored glazing',
        category: 'object',
        src: `/authored-glass-${array}.glb`,
        thumbnail: '',
        dimensions: [1, 2, 0.02],
      },
    })
    useScene.setState({ nodes: { [node.id]: node } })
    const loader = spyOn(ItemGLTFLoader.prototype, 'load').mockImplementation((_url, onLoad) => {
      const scene = new Group()
      const pane = new Mesh(
        new BoxGeometry(1, 2, 0.02),
        array ? [authored, new MeshStandardMaterial()] : authored,
      )
      pane.name = 'authored-pane'
      scene.add(pane)
      onLoad({
        scene,
        scenes: [scene],
        animations: [],
        cameras: [],
        asset: { version: '2.0' },
        parser: {},
      } as never)
    })
    const url = resolveCdnUrl(node.asset.src)!
    try {
      useLoader.preload(ItemGLTFLoader, url)
      await Promise.resolve()
      const renderer = await mount(<ItemRenderer node={node} />)
      const pane = renderer.scene.instance.getObjectByName('authored-pane') as Mesh
      const material = (
        Array.isArray(pane.material) ? pane.material[0] : pane.material
      ) as MeshStandardMaterial
      expect(material.color.getHexString()).toBe('227799')
      expect(material).toMatchObject({
        transparent: true,
        opacity: 0.42,
        roughness: 0.17,
        metalness: 0.23,
      })
      expect(material.map?.image.data).toEqual(texture.image.data)
      await renderer.unmount()
    } finally {
      useLoader.clear(ItemGLTFLoader, url)
      loader.mockRestore()
      texture.dispose()
      authored.dispose()
    }
  },
)

const source = {
  kind: 'script' as const,
  script: 'b'.repeat(64),
  artifact: 'a'.repeat(64),
  manifest: GeometryArtifactManifest.parse({
    bounds: { min: [-0.5, 0, -0.1], max: [0.5, 2, 0.1] },
    triangles: 12,
  }),
}

function stubGlassPanel() {
  return spyOn(ItemGLTFLoader.prototype, 'load').mockImplementation((_url, onLoad) => {
    const scene = new Group()
    const material = new MeshStandardMaterial()
    material.name = 'slot_panel'
    material.userData.pascal_material = 'preset-glass'
    const pane = new Mesh(new BoxGeometry(1, 2, 0.02), material)
    pane.name = 'panel'
    scene.add(pane)
    onLoad({
      scene,
      scenes: [scene],
      animations: [],
      cameras: [],
      asset: { version: '2.0' },
      parser: {},
    } as never)
  })
}

test('a matched item panel stops casting, repainting opaque restores casting, and receiving stays enabled', async () => {
  useViewer.setState({ textures: true, shading: 'rendered' })
  const node = ItemNode.parse({
    id: 'item_glass-panel',
    asset: {
      id: 'glass-panel',
      name: 'Panel',
      category: 'object',
      src: '/glass-panel-test.glb',
      thumbnail: '',
      dimensions: [1, 2, 0.02],
    },
    source,
  })
  useScene.setState({ nodes: { [node.id]: node } })
  const materialsChanged = spyOn(viewer, 'notifyRoomMaterialsChanged')
  const loader = stubGlassPanel()
  const url = resolveCdnUrl(node.asset.src)!
  try {
    useLoader.preload(ItemGLTFLoader, url)
    await Promise.resolve()
    const renderer = await mount(<ItemRenderer node={node} />)
    const panel = renderer.scene.instance.getObjectByName('panel') as Mesh
    expect(panel).toBeDefined()
    expect(panel.castShadow).toBe(false)
    expect(panel.receiveShadow).toBe(true)

    materialsChanged.mockClear()
    await renderer.update(<ItemRenderer node={{ ...node, slots: { panel: '#cccccc' } }} />)
    expect(materialsChanged).toHaveBeenCalledTimes(1)
    expect(materialsChanged.mock.calls[0]![0].getObjectByName('panel')).toBe(panel)
    expect(panel.castShadow).toBe(true)
    expect(panel.receiveShadow).toBe(true)
    await renderer.update(
      <ItemRenderer node={{ ...node, slots: { panel: 'library:preset-glass' } }} />,
    )
    expect(panel.castShadow).toBe(false)
    expect(panel.receiveShadow).toBe(true)
    await renderer.unmount()
  } finally {
    useLoader.clear(ItemGLTFLoader, url)
    loader.mockRestore()
    materialsChanged.mockRestore()
  }
})

test('scripted door, window and column artifacts share the glass slot shadow policy', async () => {
  useViewer.setState({ textures: true, shading: 'solid' })
  const oldStore = getArtifactStore()
  configureArtifactStore({ ...oldStore, url: () => 'https://example.com/scripted-glass-test.glb' })
  const loader = stubGlassPanel()
  const url = 'https://example.com/scripted-glass-test.glb'
  try {
    useLoader.preload(ItemGLTFLoader, url)
    await Promise.resolve()
    for (const schema of [DoorNode, WindowNode, ColumnNode]) {
      const node = schema.parse({ source, slots: { panel: 'library:preset-glass' } })
      const renderer = await mount(<ScriptedOpeningModel node={node} />)
      const panel = renderer.scene.instance.getObjectByName('panel') as Mesh
      expect(panel).toBeDefined()
      expect(panel.castShadow).toBe(false)
      expect(panel.receiveShadow).toBe(true)
      await renderer.unmount()
    }
  } finally {
    useLoader.clear(ItemGLTFLoader, url)
    loader.mockRestore()
    configureArtifactStore(oldStore)
  }
})

test('a React-owned item requests its sidecar first and holds its registered group through capture', async () => {
  const oldStore = getArtifactStore()
  configureArtifactStore({ ...oldStore, url: (hash) => 'https://lod.test/' + hash + '.glb' })
  const far = 'd'.repeat(64),
    base = source.artifact
  const cost = {
    storedTriangles: 12,
    drawnTriangles: 12,
    drawGroups: 1,
    geometryBytes: 300,
    storedBytes: 500,
  }
  const node = ItemNode.parse({
    id: 'item_cold-react',
    position: [0, 0, -500],
    asset: {
      id: 'chair',
      name: 'Chair',
      category: 'chair',
      thumbnail: '',
      dimensions: [1, 2, 1],
      src: 'artifact://' + base,
    },
    source: {
      ...source,
      manifest: {
        ...source.manifest,
        lods: {
          version: 1,
          generatorVersion: 1,
          lod0: cost,
          lod1: { kind: 'reuse', level: 0 },
          lod2: { kind: 'mesh', artifact: far, slotIds: ['panel'], cost },
        },
      },
    },
  })
  useScene.setState({ nodes: { [node.id]: node } })
  const loader = stubGlassPanel()
  const renderer = await mount(<ItemRenderer node={node} />)
  try {
    await settle(renderer)
    expect(loader.mock.calls.map((c) => c[0])).toEqual(['https://lod.test/' + far + '.glb'])
    const group = sceneRegistry.nodes.get(node.id)
    expect(group).toBeDefined()
    const near = viewer.acquireLod0Lock()
    await settle(renderer)
    const release = await near
    try {
      expect(loader.mock.calls.map((c) => c[0])).toEqual(
        [far, base].map((h) => 'https://lod.test/' + h + '.glb'),
      )
      expect(sceneRegistry.nodes.get(node.id)).toBe(group)
      expect(renderer.scene.instance.getObjectByName('panel')).toBeDefined()
    } finally {
      release()
    }
  } finally {
    await renderer.unmount()
    loader.mockRestore()
    configureArtifactStore(oldStore)
  }
})

test('TierModel settles terminal base-artifact failures into unavailable fallback and clears rejected requests for retries', async () => {
  const oldStore = getArtifactStore()
  configureArtifactStore({ ...oldStore, url: (hash) => `https://lod-fail.test/${hash}.glb` })
  const base = source.artifact
  const cost = {
    storedTriangles: 12,
    drawnTriangles: 12,
    drawGroups: 1,
    geometryBytes: 300,
    storedBytes: 500,
  }
  const node = ItemNode.parse({
    id: 'item_base-fail',
    position: [0, 0, -2],
    asset: {
      id: 'chair',
      name: 'Chair',
      category: 'chair',
      thumbnail: '',
      dimensions: [1, 2, 1],
      src: `artifact://${base}`,
    },
    source: {
      ...source,
      manifest: {
        ...source.manifest,
        lods: {
          version: 1,
          generatorVersion: 1,
          lod0: cost,
          lod1: { kind: 'reuse', level: 0 },
          lod2: { kind: 'reuse', level: 0 },
        },
      },
    },
  })
  useScene.setState({ nodes: { [node.id]: node } })
  let shouldFail = true
  const loader = spyOn(ItemGLTFLoader.prototype, 'load').mockImplementation((url, onLoad) => {
    if (shouldFail) {
      onLoad(createUnavailableItemGltf(url, new Error('HTTP 404')) as never)
      return
    }
    const scene = new Group()
    const material = new MeshStandardMaterial()
    material.name = 'slot_panel'
    const pane = new Mesh(new BoxGeometry(1, 2, 0.02), material)
    pane.name = 'panel'
    scene.add(pane)
    onLoad({
      scene,
      scenes: [scene],
      animations: [],
      cameras: [],
      asset: { version: '2.0' },
      parser: {},
    } as never)
  })
  const renderer = await mount(<ItemRenderer node={node} />)
  try {
    await settle(renderer)
    const group = sceneRegistry.nodes.get(node.id)
    expect(group?.userData.itemModelSettled).toBe(true)
    expect(useViewer.getState().itemLoadFailures[node.id]).toBe(`https://lod-fail.test/${base}.glb`)

    // Clearing the outage allows acquireLod0Lock() to retry cleanly instead of reusing a rejected request.
    shouldFail = false
    useLoader.clear(ItemGLTFLoader, `https://lod-fail.test/${base}.glb`)
    const release = await viewer.acquireLod0Lock()
    try {
      await settle(renderer)
      expect(renderer.scene.instance.getObjectByName('panel')).toBeDefined()
      expect(useViewer.getState().itemLoadFailures[node.id]).toBeUndefined()
      expect(sceneRegistry.nodes.get(node.id)?.userData.itemModelSettled).toBe(true)
    } finally {
      release()
    }
  } finally {
    await renderer.unmount()
    loader.mockRestore()
    configureArtifactStore(oldStore)
  }
})

test('TierModel falls back from failed sidecar to failed base artifact and settles cleanly', async () => {
  const oldStore = getArtifactStore()
  configureArtifactStore({ ...oldStore, url: (hash) => `https://lod-both-fail.test/${hash}.glb` })
  const far = 'e'.repeat(64)
  const base = source.artifact
  const cost = {
    storedTriangles: 12,
    drawnTriangles: 12,
    drawGroups: 1,
    geometryBytes: 300,
    storedBytes: 500,
  }
  const node = ItemNode.parse({
    id: 'item_sidecar-and-base-fail',
    position: [0, 0, -500],
    asset: {
      id: 'chair',
      name: 'Chair',
      category: 'chair',
      thumbnail: '',
      dimensions: [1, 2, 1],
      src: `artifact://${base}`,
    },
    source: {
      ...source,
      manifest: {
        ...source.manifest,
        lods: {
          version: 1,
          generatorVersion: 1,
          lod0: cost,
          lod1: { kind: 'reuse', level: 0 },
          lod2: { kind: 'mesh', artifact: far, slotIds: ['panel'], cost },
        },
      },
    },
  })
  useScene.setState({ nodes: { [node.id]: node } })
  const loader = spyOn(ItemGLTFLoader.prototype, 'load').mockImplementation((url, onLoad) => {
    onLoad(createUnavailableItemGltf(url, new Error('HTTP 404')) as never)
  })
  const renderer = await mount(<ItemRenderer node={node} />)
  try {
    await settle(renderer)
    expect(loader.mock.calls.map((c) => c[0])).toEqual([
      `https://lod-both-fail.test/${far}.glb`,
      `https://lod-both-fail.test/${base}.glb`,
    ])
    expect(sceneRegistry.nodes.get(node.id)?.userData.itemModelSettled).toBe(true)
    expect(useViewer.getState().itemLoadFailures[node.id]).toBe(
      `https://lod-both-fail.test/${base}.glb`,
    )
  } finally {
    await renderer.unmount()
    loader.mockRestore()
    configureArtifactStore(oldStore)
  }
})
