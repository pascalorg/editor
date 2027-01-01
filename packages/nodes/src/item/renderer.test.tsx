import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import {
  type AnyNode,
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
import { getRootState, useLoader } from '@react-three/fiber'
import {
  BoxGeometry,
  type BufferGeometry,
  DataTexture,
  Group,
  type Material,
  Mesh,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  type Object3D,
  type Plane,
} from 'three'
import { type ClippingGroup, MeshPhysicalNodeMaterial } from 'three/webgpu'
// Pure oracle for the daylight glass branch (not re-exported by the viewer entry).
import { classifyDaylightGlass } from '../../../viewer/src/lib/daylight/material-hooks'
import { installMountedScene, mount, settle } from '../__tests__/harness'
import { itemBatchable } from '../shared/node-batch/batchable'
import { subscribeBatchReleases } from '../shared/node-batch/release'
import { ScriptedOpeningModel } from '../shared/scripted-opening'
import { itemDefinition } from './definition'
import { itemRenderDefinition } from './definition.render'
import { isItemExteriorGlazing } from './exterior-glazing'
import { createUnavailableItemGltf, ItemGLTFLoader } from './model-loader'
import { ItemRenderer, withItemGlassRole } from './renderer'

const artifactStore = getArtifactStore()
const cleanups: Array<() => void> = []
// Before the hooks of the mounted scene, so locks and stubs are gone when it unmounts.
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  configureArtifactStore(artifactStore)
  mock.restore()
})
installMountedScene({ nodes: [itemDefinition] })

const source = {
  kind: 'script' as const,
  script: 'b'.repeat(64),
  artifact: 'a'.repeat(64),
  manifest: GeometryArtifactManifest.parse({
    bounds: { min: [-0.5, 0, -0.1], max: [0.5, 2, 0.1] },
    triangles: 12,
  }),
}

type ItemFields = Partial<Omit<ItemNode, 'asset' | 'source'>> & {
  asset?: Partial<ItemNode['asset']>
  source?: object
}

/** An item `id`, its model at `/<id>.glb`. Loaded models are cached by address: one id per test. */
function makeItem(id: string, { asset, ...rest }: ItemFields = {}) {
  return ItemNode.parse({
    id: `item_${id}`,
    asset: {
      id,
      name: 'Panel',
      category: 'object',
      src: `/${id}.glb`,
      thumbnail: '',
      dimensions: [1, 2, 0.02],
      ...asset,
    },
    ...rest,
  })
}

const cost = {
  storedTriangles: 12,
  drawnTriangles: 12,
  drawGroups: 1,
  geometryBytes: 300,
  storedBytes: 500,
}

/** A scripted chair whose model has tiers; a tier without an artifact reuses the full model. */
function makeTieredChair(
  id: string,
  tiers: { base?: string; mid?: string; far?: string; storedBytes?: number },
  { asset, ...rest }: ItemFields = {},
) {
  const { base = source.artifact, mid, far, storedBytes = cost.storedBytes } = tiers
  const tier = (artifact?: string) =>
    artifact
      ? { kind: 'mesh' as const, artifact, slotIds: ['panel'], cost }
      : { kind: 'reuse' as const, level: 0 as const }
  return makeItem(id, {
    asset: { category: 'chair', dimensions: [1, 2, 1], src: `artifact://${base}`, ...asset },
    source: {
      ...source,
      artifact: base,
      manifest: {
        ...source.manifest,
        lods: {
          version: 1,
          generatorVersion: 1,
          lod0: { ...cost, storedBytes },
          lod1: tier(mid),
          lod2: tier(far),
        },
      },
    },
    ...rest,
  })
}

/** Serves artifacts from `host`, one per test; returns the address of one. */
function serveArtifacts(host: string) {
  const url = (hash: string) => `https://${host}/${hash}.glb`
  configureArtifactStore({ ...artifactStore, url })
  return url
}

function gltfOf(
  name: string,
  material: Material | Material[],
  geometry: BufferGeometry = new BoxGeometry(1, 2, 0.02),
) {
  const scene = new Group()
  const mesh = new Mesh(geometry, material)
  mesh.name = name
  scene.add(mesh)
  return {
    scene,
    scenes: [scene],
    animations: [],
    cameras: [],
    asset: { version: '2.0' },
    parser: {},
  } as never
}

/** Every item model loads as one mesh named `panel`. */
function stubModel(material: () => Material | Material[], geometry?: BufferGeometry) {
  return spyOn(ItemGLTFLoader.prototype, 'load').mockImplementation((_url, onLoad) =>
    onLoad(gltfOf('panel', material(), geometry)),
  )
}

/** The material of a paintable slot, which `ref` fills until the item overrides it. */
function slotMaterial(ref = 'preset-glass', slot = 'panel') {
  const material = new MeshStandardMaterial()
  material.name = `slot_${slot}`
  material.userData.pascal_material = ref
  return material
}

/** Item models that load only when told to, each drawn as one mesh named after its file. */
function heldModels() {
  const waiting = new Map<string, () => void>()
  const loader = spyOn(ItemGLTFLoader.prototype, 'load').mockImplementation((url, onLoad) => {
    waiting.set(url, () => onLoad(gltfOf(url, new MeshStandardMaterial())))
  })
  return { asked: () => asked(loader), land: (url: string) => waiting.get(url)!() }
}

const asked = (loader: ReturnType<typeof stubModel>) => loader.mock.calls.map(([url]) => url)

function putInScene(...nodes: AnyNode[]) {
  useScene.setState({ nodes: Object.fromEntries(nodes.map((node) => [node.id, node])) })
}

const rendered = (...nodes: ItemNode[]) =>
  nodes.map((node) => <ItemRenderer key={node.id} node={node} />)

function mountItems(...nodes: ItemNode[]) {
  putInScene(...nodes)
  return mount(rendered(...nodes))
}

/** Loads models beforehand, so a mount never suspends. */
async function loadModels(...urls: string[]) {
  for (const url of urls) {
    useLoader.preload(ItemGLTFLoader, url)
    cleanups.push(() => useLoader.clear(ItemGLTFLoader, url))
  }
  await Promise.resolve()
}

async function mountLoaded(...nodes: ItemNode[]) {
  await loadModels(...nodes.map(({ asset }) => resolveCdnUrl(asset.src)!))
  return mountItems(...nodes)
}

type Renderer = Awaited<ReturnType<typeof mount>>
type Panel = Mesh<BoxGeometry, MeshStandardMaterial>

const panelOf = (id: string) =>
  sceneRegistry.nodes.get(id as never)!.getObjectByName('panel') as Panel

const settled = (id: string) => sceneRegistry.nodes.get(id as never)!.userData.itemModelSettled

function meshNames(renderer: Renderer) {
  const names: string[] = []
  renderer.scene.instance.traverse((o) => (o as Mesh).isMesh && names.push(o.name))
  return names
}

/** What a repaint sets off: rooms told that a material changed, items taken out of their batch. */
function watchRepaints() {
  const materialsChanged = spyOn(viewer, 'notifyRoomMaterialsChanged')
  const released: string[] = []
  cleanups.push(subscribeBatchReleases((id) => released.push(id)))
  const reset = () => {
    materialsChanged.mockClear()
    released.length = 0
  }
  return { materialsChanged, released, reset }
}

const paint = (id: string, color: string) =>
  ({ id, name: id, material: { properties: { color } } }) as never

function repaint(id: string, color: string) {
  useScene.setState((state) => ({ materials: { ...state.materials, [id]: paint(id, color) } }))
}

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
    const node = makeItem(`authored-glass-${array}`)
    stubModel(() => (array ? [authored, new MeshStandardMaterial()] : authored))
    await mountLoaded(node)
    const drawn = panelOf(node.id).material as Material | Material[]
    const material = (Array.isArray(drawn) ? drawn[0] : drawn) as MeshStandardMaterial
    expect(material.color.getHexString()).toBe('227799')
    expect(material).toMatchObject({
      transparent: true,
      opacity: 0.42,
      roughness: 0.17,
      metalness: 0.23,
    })
    expect(material.map?.image.data).toEqual(texture.image.data)
  },
)

test('a matched item panel stops casting, repainting opaque restores casting, and receiving stays enabled', async () => {
  useViewer.setState({ textures: true, shading: 'rendered' })
  const node = makeItem('glass-panel', { source })
  const { materialsChanged, reset } = watchRepaints()
  stubModel(() => slotMaterial())
  const renderer = await mountLoaded(node)
  const panel = panelOf(node.id)
  expect(panel.castShadow).toBe(false)
  expect(panel.receiveShadow).toBe(true)

  reset()
  await renderer.update(rendered({ ...node, slots: { panel: '#cccccc' } }))
  expect(materialsChanged).toHaveBeenCalledTimes(1)
  expect(materialsChanged.mock.calls[0]![0].getObjectByName('panel')).toBe(panel)
  expect(panel.castShadow).toBe(true)
  expect(panel.receiveShadow).toBe(true)
  await renderer.update(rendered({ ...node, slots: { panel: 'library:preset-glass' } }))
  expect(panel.castShadow).toBe(false)
  expect(panel.receiveShadow).toBe(true)
})

test('editing one scene material leaves items on other materials resolved and batched', async () => {
  useViewer.setState({ textures: true, shading: 'rendered' })
  const asset = { src: '/scene-material-scope.glb' }
  const onB = makeItem('on-b', { asset, source, slots: { panel: 'scene:mat_b' } })
  const onLibrary = makeItem('on-library', {
    asset,
    source,
    slots: { panel: 'library:preset-glass' },
  })
  const untouched = makeItem('untouched', { asset, source })
  const nodes = [onB, onLibrary, untouched]
  repaint('mat_a', '#aa0000')
  repaint('mat_b', '#0000aa')
  stubModel(() => slotMaterial())
  const { materialsChanged, released, reset } = watchRepaints()
  const renderer = await mountLoaded(...nodes)
  const materials = () => nodes.map((node) => panelOf(node.id).material)
  expect(panelOf(onB.id).material.color.getHexString()).toBe('0000aa')
  const resolved = materials()

  reset()
  repaint('mat_a', '#00aa00')
  await settle(renderer)
  expect(materialsChanged).toHaveBeenCalledTimes(0)
  expect(released).toEqual([])
  for (const [i, material] of materials().entries()) expect(material).toBe(resolved[i]!)

  repaint('mat_b', '#00aaaa')
  await settle(renderer)
  expect(materialsChanged).toHaveBeenCalledTimes(1)
  expect(panelOf(onB.id).material.color.getHexString()).toBe('00aaaa')
  expect(released).not.toContain(onLibrary.id)
  expect(released).not.toContain(untouched.id)
  expect(panelOf(onLibrary.id).material).toBe(resolved[1]!)
  expect(panelOf(untouched.id).material).toBe(resolved[2]!)
})

test('an item whose model names a scene material follows that material when it is edited', async () => {
  useViewer.setState({ textures: true, shading: 'rendered' })
  const node = makeItem('curated-scene-ref', { source })
  repaint('mat_c', '#aa5500')
  stubModel(() => slotMaterial('scene:mat_c'))
  const renderer = await mountLoaded(node)
  expect(panelOf(node.id).material.color.getHexString()).toBe('aa5500')
  // What the node batch reads: the ref is on the model, not on the node.
  expect(sceneRegistry.nodes.get(node.id)!.userData.sceneMaterialIds).toEqual(['mat_c'])
  repaint('mat_c', '#0055aa')
  await settle(renderer)
  expect(panelOf(node.id).material.color.getHexString()).toBe('0055aa')
})

test('an override masks the scene material its model names: editing that material re-resolves nothing', async () => {
  useViewer.setState({ textures: true, shading: 'rendered' })
  const node = makeItem('masked-scene-ref', { source, slots: { panel: '#336699' } })
  repaint('mat_c', '#aa5500')
  stubModel(() => slotMaterial('scene:mat_c'))
  const { materialsChanged, released, reset } = watchRepaints()
  const renderer = await mountLoaded(node)
  const resolved = panelOf(node.id).material
  expect(resolved.color.getHexString()).toBe('336699')
  expect(sceneRegistry.nodes.get(node.id)!.userData.sceneMaterialIds).toEqual([])

  reset()
  // The model's own default, which the override stands in front of.
  repaint('mat_c', '#0055aa')
  await settle(renderer)
  expect(materialsChanged).toHaveBeenCalledTimes(0)
  expect(released).toEqual([])
  expect(panelOf(node.id).material).toBe(resolved)
  expect(resolved.color.getHexString()).toBe('336699')
})

test('a curtain wall glass slot uses opening lighting unless explicitly marked interior', async () => {
  useViewer.setState({ textures: true, shading: 'solid' })
  const node = makeItem('curtain-wall', {
    asset: { category: 'curtain wall', dimensions: [26, 2.7, 13] },
    source,
    slots: { glass: 'library:preset-glass' },
  })
  stubModel(() => slotMaterial('preset-glass', 'glass'))
  const renderer = await mountLoaded(node)
  const pane = panelOf(node.id)
  expect(pane.material).toMatchObject({ userData: { isOpeningGlass: true }, depthWrite: false })
  await renderer.update(rendered({ ...node, metadata: { exteriorGlazing: false } }))
  expect(pane.material.userData.isOpeningGlass).toBeUndefined()
})

test('scripted door, window and column artifacts share the glass slot shadow policy', async () => {
  useViewer.setState({ textures: true, shading: 'solid' })
  const url = serveArtifacts('scripted-glass.test')
  stubModel(() => slotMaterial())
  await loadModels(url(source.artifact))
  for (const schema of [DoorNode, WindowNode, ColumnNode]) {
    const node = schema.parse({ source, slots: { panel: 'library:preset-glass' } })
    const renderer = await mount(<ScriptedOpeningModel node={node} />)
    const panel = renderer.scene.instance.getObjectByName('panel') as Mesh
    expect(panel.castShadow).toBe(false)
    expect(panel.receiveShadow).toBe(true)
    await renderer.unmount()
  }
})

test('clampGeometryGroups disposes cloned BufferGeometry and restores cached loader geometry on unmount', async () => {
  useViewer.setState({ textures: true, shading: 'rendered' })
  const sharedGeo = new BoxGeometry(1, 1, 1)
  sharedGeo.clearGroups()
  sharedGeo.addGroup(0, 36, 3) // Out-of-range materialIndex for single-material mesh -> forces clone
  const node = makeItem('clamp-dispose')
  stubModel(() => [new MeshStandardMaterial({ color: '#cccccc' })], sharedGeo)
  const renderer = await mountLoaded(node)
  const mesh = panelOf(node.id)
  const clonedGeo = mesh.geometry
  expect(clonedGeo).not.toBe(sharedGeo)
  expect(clonedGeo.groups[0]?.materialIndex).toBe(0)

  const disposed: BufferGeometry[] = []
  for (const geometry of [clonedGeo, sharedGeo])
    geometry.addEventListener('dispose', () => disposed.push(geometry))
  await renderer.unmount()
  expect(disposed).toEqual([clonedGeo])
  expect(mesh.geometry).toBe(sharedGeo)
})

test('a React-owned item requests its sidecar first and holds its registered group through capture', async () => {
  const url = serveArtifacts('lod.test')
  const far = 'd'.repeat(64)
  const node = makeTieredChair('cold-react', { far }, { position: [0, 0, -500] })
  const loader = stubModel(() => slotMaterial())
  const renderer = await mountItems(node)
  await settle(renderer)
  expect(asked(loader)).toEqual([url(far)])
  const group = sceneRegistry.nodes.get(node.id)
  expect(group).toBeDefined()
  const near = viewer.acquireLod0Lock()
  await settle(renderer)
  cleanups.push(await near)
  expect(asked(loader)).toEqual([url(far), url(source.artifact)])
  expect(sceneRegistry.nodes.get(node.id)).toBe(group)
  expect(meshNames(renderer)).toContain('panel')
})

test('a linked copy of a scaled item loads its model at the size of the item', async () => {
  serveArtifacts('linked.test')
  const node = makeTieredChair(
    'linked-scale',
    { far: 'e'.repeat(64) },
    { position: [0, 0, -500], scale: [2, 1.5, 0.5] },
  )
  stubModel(() => slotMaterial())
  const renderer = await mountItems(node)
  await settle(renderer)
  const linked: NonNullable<ReturnType<typeof viewer.linkedVisualSources.get>>[] = []
  renderer.scene.instance.traverse((object) => {
    const found = viewer.linkedVisualSources.get(object)
    if (found) linked.push(found)
  })
  expect(linked).toHaveLength(1)
  const loaded = (await linked[0]!.load(linked[0]!.hash(2)!))!
  cleanups.push(() => loaded.release())
  // The linked draw takes the matrices of this root: it stands under no node of its own.
  expect(loaded.root.scale.toArray()).toEqual([2, 1.5, 0.5])
  expect(loaded.root.matrixWorld.elements[0]).toBe(2)
})

const interactive: ItemNode['asset']['interactive'] = {
  controls: [{ kind: 'toggle' }],
  effects: [
    {
      kind: 'light',
      color: '#ffffff',
      intensityRange: [0, 1],
      distance: 4,
      offset: [0, 1, 0],
    },
  ],
}

/** A tiered chair 5 m ahead of a camera, on hosts `held.test`; a lamp when `lit`. */
function heldChair(prefix: string, lit: boolean) {
  const url = serveArtifacts('held.test')
  const base = prefix.repeat(64).slice(0, 64),
    mid = `${base.slice(0, 60)}abcd`,
    far = `${base.slice(0, 60)}dcba`
  const node = makeTieredChair(
    `held-${prefix}`,
    { base, mid, far, storedBytes: 900_000 },
    lit ? { asset: { interactive } } : {},
  )
  return { node, full: url(base), mid: url(mid), far: url(far) }
}

test.each([
  ['a lamp, which tiers leave alone', '1', true],
  ['a tiered item near the camera', '2', false],
] as const)('%s shows its middle mesh until its full model lands', async (_name, prefix, lit) => {
  const { node, full, mid } = heldChair(prefix, lit)
  const models = heldModels()
  const renderer = await mountItems(node)
  await settle(renderer)
  expect(models.asked()).toEqual([mid])
  expect(meshNames(renderer)).toEqual([])
  models.land(mid)
  await settle(renderer)
  expect(meshNames(renderer)).toEqual([mid])
  expect(settled(node.id)).toBe(true)
  expect(models.asked()).toEqual([mid, full])
  models.land(full)
  await settle(renderer)
  expect(meshNames(renderer)).toEqual([full])
  expect(settled(node.id)).toBe(true)
})

test.each([
  ['a scene that opens leaves the place empty', true, 0],
  ['an item added to an open scene holds it with a box', false, 1],
] as const)('until a model without a lighter mesh lands, %s', async (_name, opening, boxes) => {
  const src = `https://held.test/roof-${boxes}.glb`
  const node = makeItem('no-lods', { asset: { src, dimensions: [40, 1, 20] } })
  useScene.getState().setScene({ [node.id]: node }, [node.id])
  if (!opening) useScene.getState().invalidateHydration()
  const models = heldModels()
  const renderer = await mount(rendered(node))
  await settle(renderer)
  expect(models.asked()).toEqual([src])
  expect(meshNames(renderer)).toHaveLength(boxes)
  models.land(src)
  await settle(renderer)
  expect(meshNames(renderer)).toEqual([src])
})

test('a crowd of empty places loads the largest on screen first, so many at a time', async () => {
  const chairs = Array.from({ length: 130 }, (_, i) => {
    const { node, mid } = heldChair(`c${(i + 16).toString(16)}`, true)
    node.position = [(i % 8) - 4, 0, -12]
    return { node, mid }
  })
  const roof = heldChair('ff', true)
  roof.node.position = [0, 0, -60]
  roof.node.source!.manifest.bounds = { min: [-30, 0, -30], max: [30, 1, 30] }
  const models = heldModels()
  const renderer = await mountItems(...[...chairs, roof].map(({ node }) => node))
  await settle(renderer)
  expect(models.asked()).toHaveLength(96)
  expect(models.asked()[0]).toBe(roof.mid)
  for (let wave = 0; wave < 3; wave++) {
    for (const url of models.asked()) models.land(url)
    await settle(renderer)
  }
  for (const { mid } of chairs) expect(models.asked()).toContain(mid)
})

test('an item seen from afar trades its far mesh for its middle one on the way in', async () => {
  const { node, full, mid, far } = heldChair('9', false)
  node.position = [0, 0, -500]
  const models = heldModels()
  const renderer = await mountItems(node)
  const land = async (url: string) => {
    models.land(url)
    await settle(renderer)
    expect(meshNames(renderer)).toContain(url)
  }
  await settle(renderer)
  expect(models.asked()).toEqual([far])
  await land(far)
  const { camera } = getRootState(renderer.scene.instance)!
  camera.position.z -= 500
  camera.updateMatrixWorld()
  await settle(renderer)
  expect(models.asked()).toEqual([far, mid])
  await land(mid)
  expect(models.asked()).toEqual([far, mid, full])
  await land(full)
})

test.each([
  ['a lamp', '3', true, false],
  ['a tiered item', '4', false, false],
  ['a lamp showing its middle mesh', '5', true, true],
  ['a tiered item showing its middle mesh', '6', false, true],
  ['a lamp showing its middle mesh, seen by the capture', '7', true, true, true],
  ['a tiered item showing its middle mesh, seen by the capture', '8', false, true, true],
] as const)(
  'a capture waits for the full model of %s',
  async (_name, prefix, lit, standing, seen: boolean = false) => {
    const { node, full, mid } = heldChair(prefix, lit)
    const models = heldModels()
    const renderer = await mountItems(node)
    // Other items hold every turn, so only the capture can hurry this one.
    const queue = viewer.getViewerVisualBudget(getRootState(renderer.scene.instance)!.gl).models
    for (let i = 0; i < 16; i++) cleanups.push(queue.request({ first: true }, () => {}))
    await settle(renderer)
    expect(models.asked()).toEqual([mid])
    if (standing) {
      models.land(mid)
      await settle(renderer)
      expect(meshNames(renderer)).toEqual([mid])
      expect(models.asked()).toEqual([mid])
    }
    let held = false
    const { camera, size } = getRootState(renderer.scene.instance)!
    const view = seen ? { camera, height: size.height } : undefined
    viewer.acquireLod0Lock(undefined, view).then((release) => {
      held = true
      cleanups.push(release)
    })
    await settle(renderer)
    expect(models.asked()).toEqual([mid, full])
    if (!standing) models.land(mid)
    await settle(renderer)
    expect(held).toBe(false)
    models.land(full)
    await settle(renderer)
    expect(held).toBe(true)
    expect(meshNames(renderer)).toEqual([full])
  },
)

test('TierModel caps missing representations across an entire viewer frame while unlocked and bypasses when lod0Locked', async () => {
  const url = serveArtifacts('lod-budget.test')
  const chairs = (prefix: string, length: number) =>
    Array.from({ length }, (_, index) => {
      const base = prefix.repeat(63) + index
      const far = 'e'.repeat(62) + prefix + index
      const id = `budget-${prefix}-${index}`
      return { base, far, node: makeTieredChair(id, { base, far }, { position: [0, 0, -500] }) }
    })
  const items = (list: ReturnType<typeof chairs>) => (
    <group>{rendered(...list.map(({ node }) => node))}</group>
  )
  const first = chairs('a', 5)
  const both = [...first, ...chairs('c', 4)]
  putInScene(...both.map(({ node }) => node))
  const loader = stubModel(() => slotMaterial())
  const renderer = await mount(items(first))
  const rootState = getRootState(renderer.scene.instance)!
  expect(rootState.internal.subscribers.length).toBe(1)
  expect(loader).toHaveBeenCalledTimes(0)

  await settle(renderer, 1)
  expect(loader).toHaveBeenCalledTimes(3)

  rootState.clock.elapsedTime++
  await settle(renderer, 1)
  expect(loader).toHaveBeenCalledTimes(5)

  await settle(renderer, 1)
  expect(loader).toHaveBeenCalledTimes(5)
  expect(new Set(asked(loader))).toEqual(new Set(first.map(({ far }) => url(far))))

  // With lod0Locked() held, all remaining + newly mounted items promote without the 2/frame cap.
  loader.mockClear()
  await renderer.update(items(both))
  expect(rootState.internal.subscribers.length).toBe(1)
  const lock = viewer.acquireLod0Lock()
  await settle(renderer, 1)
  const release = await lock
  try {
    expect(new Set(asked(loader))).toEqual(new Set(both.map(({ base }) => url(base))))
  } finally {
    release()
  }

  const cold = chairs('b', 5)
  const frameBudget = { coldFrame: true, pendingTiers: 0, tryAdmitInitialTier: () => true }
  spyOn(viewer, 'useViewerEngine').mockReturnValue({ frameBudget } as never)
  // One write: a later one would end the hydration.
  useScene.setState({
    hydrationToken: {},
    nodes: Object.fromEntries(cold.map(({ node }) => [node.id, node])),
  })
  loader.mockClear()
  await renderer.update(items(cold))
  await settle(renderer, 1)
  expect(loader).toHaveBeenCalledTimes(5)
  expect(frameBudget.pendingTiers).toBe(5)
})

test('TierModel settles terminal base-artifact failures into unavailable fallback and clears rejected requests for retries', async () => {
  const url = serveArtifacts('lod-fail.test')(source.artifact)
  const node = makeTieredChair('base-fail', {}, { position: [0, 0, -2] })
  let shouldFail = true
  spyOn(ItemGLTFLoader.prototype, 'load').mockImplementation((src, onLoad) =>
    onLoad(
      shouldFail
        ? (createUnavailableItemGltf(src, new Error('HTTP 404')) as never)
        : gltfOf('panel', slotMaterial()),
    ),
  )
  const renderer = await mountItems(node)
  await settle(renderer)
  expect(settled(node.id)).toBe(true)
  expect(useViewer.getState().itemLoadFailures[node.id]).toBe(url)

  // Clearing the outage allows acquireLod0Lock() to retry cleanly instead of reusing a rejected request.
  shouldFail = false
  useLoader.clear(ItemGLTFLoader, url)
  cleanups.push(await viewer.acquireLod0Lock())
  await settle(renderer)
  expect(meshNames(renderer)).toContain('panel')
  expect(useViewer.getState().itemLoadFailures[node.id]).toBeUndefined()
  expect(settled(node.id)).toBe(true)
})

test('TierModel keeps the existing model when other owners exhaust its viewer budget', async () => {
  const url = serveArtifacts('lod-drone.test')
  const base = 'f'.repeat(64)
  const far = 'e'.repeat(64)
  const node = makeTieredChair('drone-defer', { base, far }, { position: [0, 0, -500] })
  const loader = stubModel(() => slotMaterial())
  const renderer = await mountItems(node)
  await settle(renderer)
  expect(asked(loader)).toEqual([url(far)])

  const state = getRootState(renderer.scene.instance)!
  // A view at rest admits every change, so the frame the item asks in is one of a moving camera.
  state.camera.position.x += 0.01
  state.camera.updateMatrixWorld()
  const elapsedTime = ++state.clock.elapsedTime
  const budget = viewer.visualBudgetForCamera(state.gl, elapsedTime, state.camera)
  expect(budget.tryAdmit(budget.remaining(), 'missing')).toBe(true)
  const moved = ItemNode.parse({ ...node, position: [0, 0, 2] })
  putInScene(moved)
  await renderer.update(rendered(moved))
  await renderer.advanceFrames(3, 0)
  expect(state.clock.elapsedTime).toBe(elapsedTime)
  expect(asked(loader)).toEqual([url(far)])

  // `settle` moves the clock on.
  await settle(renderer)
  expect(asked(loader)).toEqual([url(far), url(base)])
})

test('TierModel falls back from failed sidecar to failed base artifact and settles cleanly', async () => {
  const url = serveArtifacts('lod-both-fail.test')
  const far = 'e'.repeat(64)
  const node = makeTieredChair('sidecar-and-base-fail', { far }, { position: [0, 0, -500] })
  const loader = spyOn(ItemGLTFLoader.prototype, 'load').mockImplementation((src, onLoad) =>
    onLoad(createUnavailableItemGltf(src, new Error('HTTP 404')) as never),
  )
  const renderer = await mountItems(node)
  await settle(renderer)
  expect(asked(loader)).toEqual([url(far), url(source.artifact)])
  expect(settled(node.id)).toBe(true)
  expect(useViewer.getState().itemLoadFailures[node.id]).toBe(url(source.artifact))
})

test('a transversal envelope is sliced to the selected floor by a ClippingGroup', async () => {
  useViewer.setState({
    textures: true,
    shading: 'solid',
    levelMode: 'stacked',
    hideLevelsAboveSelection: false,
    selection: { ...useViewer.getState().selection, levelId: null },
  })
  const buildingId = 'building_clip-test'
  const level = (id: string, index: number, height: number, metadata = {}) => ({
    object: 'node',
    id,
    type: 'level',
    parentId: buildingId,
    visible: true,
    metadata,
    children: [],
    level: index,
    baseElevation: 0,
    height,
  })
  // Building at world Y 36; storeys L0 [0, 3.6], L1 [3.6, 6.8], Roof [6.8, ...).
  const levels = [
    level('level_clip-0', 0, 3.6),
    level('level_clip-1', 1, 3.2),
    level('level_clip-roof', 2, 0.5, { role: 'roof' }),
  ]
  const node = makeItem('clip-shell', {
    parentId: buildingId,
    transversal: 'envelope',
    asset: { dimensions: [20, 8, 20] },
    source,
  })
  const building = {
    object: 'node',
    id: buildingId,
    type: 'building',
    parentId: null,
    visible: true,
    metadata: {},
    position: [0, 36, 0],
    children: [...levels.map((l) => l.id), node.id],
  }
  stubModel(() => new MeshStandardMaterial())
  putInScene(...([building, ...levels, node] as AnyNode[]))
  await loadModels(resolveCdnUrl(node.asset.src)!)
  const renderer = await mount(rendered(node))
  const group = sceneRegistry.nodes.get(node.id)!
  const clip = group.userData.transversalClipGroup as ClippingGroup
  expect(clip?.isClippingGroup).toBe(true)
  // The model draws inside the clip scope.
  let inside = false
  for (let o: Object3D | null = group.getObjectByName('panel')!; o; o = o.parent) {
    if (o === clip) inside = true
  }
  expect(inside).toBe(true)
  const [top, bottom] = clip.clippingPlanes as [Plane, Plane]
  const present = async (
    levelMode: 'stacked' | 'solo' | 'exploded',
    hideAbove: boolean,
    levelId: string | null,
  ) => {
    useViewer.setState({
      levelMode,
      hideLevelsAboveSelection: hideAbove,
      selection: { ...useViewer.getState().selection, levelId: levelId as never },
    })
    await settle(renderer)
  }

  // Preview: whole, unclipped, clip scope invisible to non-scene cameras.
  expect(group.visible).toBe(true)
  expect(clip.enabled).toBe(false)
  expect(clip.layers.mask).toBe(1 << viewer.SCENE_LAYER)

  await present('solo', false, levels[1]!.id)
  expect(group.visible).toBe(true)
  expect(clip.enabled).toBe(true)
  expect(clip.clipShadows).toBe(false)
  expect(clip.layers.mask).toBe(-1)
  expect(top.constant).toBeCloseTo(42.8, 9)
  expect(bottom.constant).toBeCloseTo(-39.6, 9)

  await present('solo', false, levels[0]!.id)
  expect(top.constant).toBeCloseTo(39.6, 9)
  expect(bottom.constant).toBeCloseTo(-36, 9)

  // Edit cutaway: the shell crossing L0's cut plane is sliced there, open below.
  await present('stacked', true, levels[0]!.id)
  expect(group.visible).toBe(true)
  expect(clip.enabled).toBe(true)
  expect(top.constant).toBeCloseTo(39.6, 9)
  expect(bottom.constant).toBe(1e6)

  // A storey-height edit moves the cut without any viewer change.
  useScene.setState((state) => ({
    nodes: {
      ...state.nodes,
      [levels[0]!.id]: { ...state.nodes[levels[0]!.id as never]!, height: 4 },
    } as never,
  }))
  await settle(renderer)
  expect(top.constant).toBeCloseTo(40, 9)

  await present('exploded', false, levels[0]!.id)
  expect(group.visible).toBe(false)
  expect(clip.enabled).toBe(false)

  await present('stacked', false, null)
  expect(group.visible).toBe(true)
  expect(clip.enabled).toBe(false)
})

test('exterior glazing covers envelopes and façade categories unless explicitly opted out', () => {
  const item = (category: string, extra: Partial<ItemNode> = {}) =>
    ({ asset: { category }, metadata: {}, ...extra }) as Pick<
      ItemNode,
      'metadata' | 'transversal'
    > & {
      asset: { category: string }
    }
  for (const category of ['curtain wall', 'envelope', 'architecture', 'exoskeleton'])
    expect(isItemExteriorGlazing(item(category))).toBe(true)
  expect(isItemExteriorGlazing(item('object', { transversal: 'envelope' }))).toBe(true)
  expect(isItemExteriorGlazing(item('object', { transversal: 'structure' }))).toBe(false)
  expect(isItemExteriorGlazing(item('object'))).toBe(false)
  expect(isItemExteriorGlazing(item('object', { metadata: { exteriorGlazing: true } }))).toBe(true)
  expect(isItemExteriorGlazing(item('envelope', { metadata: { exteriorGlazing: false } }))).toBe(
    false,
  )

  for (const make of [
    () => new MeshPhysicalMaterial(),
    () => new MeshPhysicalNodeMaterial() as unknown as MeshPhysicalMaterial,
  ]) {
    const glass = make()
    glass.name = 'Facade Glazing'
    glass.color.set('#335566')
    Object.assign(glass, { transparent: true, opacity: 0.35, roughness: 0.05, metalness: 0.1 })
    expect(classifyDaylightGlass(glass as never)).toBeNull()
    const pane = withItemGlassRole(glass, null, true) as MeshStandardMaterial
    expect(pane).not.toBe(glass)
    expect(pane.type).toBe('MeshStandardMaterial')
    expect(pane).toMatchObject({
      name: 'Facade Glazing',
      transparent: true,
      depthWrite: false,
      opacity: 0.35,
      roughness: 0.05,
      metalness: 0.1,
      userData: { isGlass: true, isOpeningGlass: true },
    })
    expect(pane.color.getHexString()).toBe('335566')
    expect(classifyDaylightGlass(pane as never)).toBe('opening')
    expect(withItemGlassRole(glass, null, true)).toBe(pane)
    // Interior items keep their physical glass; unnamed panes are not glazing.
    expect(withItemGlassRole(glass, null, false)).toBe(glass)
    expect(withItemGlassRole(glass, 'frame', false)).toBe(glass)
  }

  const refractive = new MeshPhysicalMaterial({ transparent: true, transmission: 1 })
  refractive.name = 'glass'
  // Refractive (transmissive) glass keeps its physical shader.
  expect(
    (withItemGlassRole(refractive, 'glass', true) as MeshPhysicalMaterial).isMeshPhysicalMaterial,
  ).toBe(true)
  const opaque = new MeshPhysicalMaterial()
  opaque.name = 'Glazing bar'
  expect(withItemGlassRole(opaque, 'glazing', true)).toBe(opaque)
})

test('an envelope item renders its physical glazing as distance-faded opening glass', async () => {
  useViewer.setState({ textures: true, shading: 'solid' })
  const node = makeItem('envelope-glazing', {
    transversal: 'envelope',
    asset: { dimensions: [12, 6, 12] },
    source,
  })
  const authored = new MeshPhysicalMaterial({
    color: '#335566',
    transparent: true,
    opacity: 0.35,
    roughness: 0.05,
    clearcoat: 1,
  })
  authored.name = 'Glazing'
  stubModel(() => authored)
  const renderer = await mountLoaded(node)
  const pane = panelOf(node.id)
  expect(pane.material.type).toBe('MeshStandardMaterial')
  expect(pane.material.color.getHexString()).toBe('335566')
  expect(classifyDaylightGlass(pane.material as never)).toBe('opening')
  expect(pane.castShadow).toBe(false)
  await renderer.update(rendered({ ...node, metadata: { exteriorGlazing: false } }))
  expect(pane.material as Material).toBe(authored)
})

test('transversal items are excluded from static NodeBatch and compiledAsset so ClippingGroup stays intact', () => {
  const shell = makeItem('tx-plain', {
    transversal: 'envelope',
    asset: { category: 'envelope', dimensions: [20, 40, 20] },
  })
  expect(itemBatchable.excluded?.(shell)).toBe(true)
  expect(itemRenderDefinition.compiledAsset?.eligible(shell)).toBe(false)
})
