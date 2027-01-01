import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  type AnyNodeId,
  createTerrainField,
  emitter,
  encodeTerrainField,
  type GeometryContext,
  RockNode,
  SiteNode,
  sceneRegistry,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
} from '@pascal-app/core'
import {
  acquireLod0Lock,
  BATCHED_LAYER,
  disposeObject3DResources,
  SCENE_LAYER,
  SHADOW_ONLY_LAYER,
  useViewer,
} from '@pascal-app/viewer'
import { createViewerEngine } from '@pascal-app/viewer/engine'
import { act, create } from '@react-three/test-renderer'
import { createElement } from 'react'
import {
  type BufferAttribute,
  BufferGeometry,
  type Camera,
  Euler,
  Float32BufferAttribute,
  Group,
  Matrix3,
  Mesh,
  OrthographicCamera,
  PerspectiveCamera,
  Scene,
  Vector3,
  Vector4,
} from 'three'
import { WebGPURenderer } from 'three/webgpu'
import { nextRockFarState, RockBatchController } from './batch-system'
import { createBatchedRockMaterial, type RockGeologyData, rockMaterial } from './geology'
import { buildRockGeometry } from './geometry'
import RockSystem from './system'

const site = SiteNode.parse({
  id: 'site_rock_batch',
  terrain: encodeTerrainField(createTerrainField()),
  polygon: {
    type: 'polygon',
    points: [
      [-100, -100],
      [100, -100],
      [100, 100],
      [-100, 100],
    ],
  },
})

function burjGraniteRocks(count = 85): RockNode[] {
  const rocks: RockNode[] = []
  for (let i = 0; i < count; i++) {
    const row = Math.floor(i / 10)
    const col = i % 10
    const cx = (col - 4.5) * 10
    const cz = (row - 4) * 10
    const r = 1.6 + (i % 4) * 0.35
    rocks.push(
      RockNode.parse({
        id: `rock_granite_${i}`,
        parentId: site.id,
        rockType: 'granite',
        seed: 500 + i * 19,
        height: 2.2 + (i % 5) * 0.4,
        weathering: 0.25 + (i % 5) * 0.1,
        moss: 0,
        lichen: 0,
        strata: false,
        polygon: [
          [cx - r, cz - r * 0.8],
          [cx + r, cz - r * 0.9],
          [cx + r * 0.9, cz + r],
          [cx - r * 0.85, cz + r * 0.95],
        ],
      }),
    )
  }
  return rocks
}

/** Undone after each test, last first. */
const cleanups: Array<() => unknown> = []

/** Puts the site and `rocks` in the scene; `dirty` ones still wait for their geometry. */
function setRockScene(rocks: RockNode[], dirty: Iterable<AnyNodeId> = []) {
  useScene.setState({
    nodes: Object.fromEntries([site, ...rocks].map((node) => [node.id, node])),
    rootNodeIds: [site.id],
    dirtyNodes: new Set(dirty),
  } as never)
}

function registerRock(node: RockNode, object: Group) {
  sceneRegistry.nodes.set(node.id, object)
  sceneRegistry.byType.rock!.add(node.id)
  cleanups.push(() => {
    sceneRegistry.nodes.delete(node.id)
    sceneRegistry.byType.rock!.delete(node.id)
  })
}

/** What the renderer of `node` mounts, once the scene holds it. */
function buildRock(node: RockNode) {
  const context = { parent: site, sceneNodes: useScene.getState().nodes }
  const wrapper = new Group()
  wrapper.add(...buildRockGeometry(node, context as unknown as GeometryContext).children)
  wrapper.updateMatrixWorld(true)
  cleanups.push(() => disposeObject3DResources(wrapper))
  return wrapper
}

function mountRockNodes(rocks: RockNode[]) {
  setRockScene(rocks)
  for (const node of rocks) registerRock(node, buildRock(node))
  return rocks
}

const partOf = (rock: RockNode, name: string) =>
  sceneRegistry.nodes.get(rock.id)!.getObjectByName(name) as Mesh

/** The rock is drawn by its own mesh, not by the batch. */
const drawsItself = (rock: RockNode) => partOf(rock, 'rock-body-near').layers.isEnabled(SCENE_LAYER)

/** Compiles `mesh` to WGSL without a device. */
function expectBatchShader(mesh: Mesh) {
  const canvas = { width: 64, height: 64, style: {}, addEventListener() {} }
  const renderer = new WebGPURenderer({ canvas: canvas as unknown as HTMLCanvasElement })
  renderer.hasFeature = () => false
  renderer.backend.capabilities.getUniformBufferLimit = () => 65536
  ;(renderer as unknown as { _bindings?: unknown })._bindings = undefined
  const builder = renderer.backend.createNodeBuilder(mesh, renderer)
  builder.camera = new PerspectiveCamera()
  builder.scene = new Scene()
  builder.clippingContext = null
  builder.build()
  expect(builder.fragmentShader.length).toBeGreaterThan(0)
  expect(builder.vertexShader).toContain('aRockLocal')
  expect(builder.vertexShader).not.toContain('aRockOriginSpan')
}

/** An engine without a GPU, its clock standing still; `begin` opens a frame of a moving camera. */
async function makeEngine() {
  const owner = await createViewerEngine({
    canvas: new EventTarget() as HTMLCanvasElement,
    probeCanvas: { getContext: () => ({}) },
    gpu: null,
    createRenderer: () => ({ async init() {}, dispose() {} }) as never,
    externalLoop: true,
    bridgeGlobalDemand: false,
    now: () => 0,
  })
  cleanups.push(() => owner.dispose())
  const { workBudget, residency } = owner
  const begin = (camera: Camera) =>
    workBudget.beginFrame({
      ...owner.viewPose(camera),
      epoch: residency.epoch,
      moving: true,
      capture: false,
      deadline: 10,
      viewport: { width: 800, height: 600, dpr: 1 },
      pass: 'beauty',
    })
  return { engine: { frameBudget: workBudget, residency }, workBudget, begin }
}

function makeController() {
  const controller = new RockBatchController()
  const root = new Group()
  cleanups.push(() => controller.dispose(root))
  return { controller, root }
}

/** The mounted rock system, drawing six granite rocks as one batch. */
async function mountRockSystem() {
  const rocks = mountRockNodes(burjGraniteRocks(6))
  const renderer = await create(createElement(RockSystem))
  let mounted = true
  const unmount = async () => {
    if (mounted) await act(() => renderer.unmount())
    mounted = false
  }
  cleanups.push(unmount)
  const frame = () => act(() => renderer.advanceFrames(1, 16))
  await frame()
  await frame()
  const batchRoot = renderer.scene.findByProps({ name: 'rock-batch-root' }).instance as Group
  const geometries = () => batchRoot.children.map((child) => (child as Mesh).geometry)
  const sewn = geometries()
  /** The batch draws every rock, in the buffers it started with. */
  const expectBatched = () => {
    expect(batchRoot.visible).toBe(true)
    expect(geometries()).toHaveLength(3)
    expect(geometries().every((geometry, i) => geometry === sewn[i])).toBe(true)
    expect(rocks.filter(drawsItself)).toEqual([])
  }
  /** The batch stands down and every rock draws itself. */
  const expectReleased = () => {
    expect(batchRoot.visible).toBe(false)
    expect(rocks.filter(drawsItself)).toEqual(rocks)
  }
  expectBatched()
  return { rocks, batchRoot, frame, unmount, expectBatched, expectReleased }
}

describe('rock shared WebGPU pipeline and batched material', () => {
  test('85 Burj granite rocks produce only 2 unique customProgramCacheKey values across 170 materials', () => {
    const rocks = burjGraniteRocks(85)
    const cacheKeys = new Set<string>()
    const materials = new Set<ReturnType<typeof rockMaterial>>()

    try {
      for (const node of rocks) {
        const nearMat = rockMaterial(node, { footY: -0.3, topY: node.height }, 'near')
        const farMat = rockMaterial(node, { footY: -0.3, topY: node.height }, 'far')
        materials.add(nearMat)
        materials.add(farMat)
        cacheKeys.add(nearMat.customProgramCacheKey())
        cacheKeys.add(farMat.customProgramCacheKey())
      }
      expect(materials.size).toBe(170)
      expect(cacheKeys.size).toBe(2)
    } finally {
      for (const m of materials) m.dispose()
    }
  })

  test('createBatchedRockMaterial compiles WGSL cleanly across rock types, strata, moss, lichen, and LOD levels', () => {
    const geo = new BufferGeometry()
    const attributes: Array<[string, number, number[]]> = [
      ['position', 3, [0, 0, 0, 1, 0, 0, 0, 1, 0]],
      ['normal', 3, [0, 1, 0, 0, 1, 0, 0, 1, 0]],
      ['aRockLocal', 4, [0, 0.3, 0, 3, 1, 0.3, 0, 3, 0, 1.3, 0, 3]],
      ['aRockSeed', 3, [1, 2, 3, 1, 2, 3, 1, 2, 3]],
      ['aRockParams', 4, [0.3, 0.2, 0.4, 0.5, 0.3, 0.2, 0.4, 0.5, 0.3, 0.2, 0.4, 0.5]],
      ['aRockTraceB', 1, [0.1, 0.1, 0.1]],
    ]
    for (const [name, size, values] of attributes)
      geo.setAttribute(name, new Float32BufferAttribute(values, size))

    const presets = [
      { rockType: 'granite', strata: false, moss: 0, lichen: 0, level: 'near' },
      { rockType: 'granite', strata: false, moss: 0, lichen: 0, level: 'far' },
      { rockType: 'volcanic', strata: false, moss: 0.4, lichen: 0.3, level: 'near' },
      { rockType: 'river', strata: false, moss: 0.5, lichen: 0, level: 'near' },
      { rockType: 'fjord', strata: true, moss: 0.6, lichen: 0.8, level: 'near' },
      { rockType: 'stepping', strata: true, moss: 0.2, lichen: 0.4, level: 'far' },
    ] as const
    for (const preset of presets)
      expectBatchShader(new Mesh(geo, createBatchedRockMaterial(preset)))
  })
})

describe('RockBatchController and RockSystem lifecycle', () => {
  const originalScene = useScene.getState()
  const originalViewer = useViewer.getState()
  const originalFrame = globalThis.requestAnimationFrame
  const originalCancel = globalThis.cancelAnimationFrame

  beforeEach(() => {
    globalThis.requestAnimationFrame = (cb) => {
      cb(0)
      return 0
    }
    globalThis.cancelAnimationFrame = () => {}
    useLiveTransforms.getState().clearAll()
    useLiveNodeOverrides.getState().clearAll()
    useViewer.setState({ textures: true })
  })

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
    useLiveTransforms.getState().clearAll()
    useLiveNodeOverrides.getState().clearAll()
    useScene.setState(originalScene, true)
    useViewer.setState(originalViewer, true)
    globalThis.requestAnimationFrame = originalFrame
    globalThis.cancelAnimationFrame = originalCancel
  })

  test('merges 85 granite rocks into 3 draw meshes, skips solo rock types, and switches LOD via index slices with zero rebuilds', () => {
    const granite = burjGraniteRocks(85)
    const loneVolcanic = RockNode.parse({
      id: 'rock_lone_volcanic',
      parentId: site.id,
      rockType: 'volcanic',
      polygon: [
        [80, 80],
        [84, 80],
        [84, 84],
        [80, 84],
      ],
      height: 2.5,
    })
    mountRockNodes([...granite, loneVolcanic])
    const { controller, root } = makeController()
    const camera = new PerspectiveCamera(50, 1, 0.1, 2000)
    camera.position.set(0, 10, 0)
    controller.update(root, camera)
    expect(controller.stats()).toMatchObject({
      pools: 1,
      batchedRocks: 85,
      shadowActive: 85,
      geometryRebuilds: 1,
    })

    const [nearMesh, farMesh, shadowMesh] = ['near', 'far', 'shadow'].map(
      (part) => root.getObjectByName(`rock-batch-${part}`) as Mesh,
    ) as [Mesh, Mesh, Mesh]
    for (const mesh of [nearMesh, farMesh]) {
      expect(mesh.castShadow).toBe(false)
      expect(mesh.receiveShadow).toBe(true)
    }
    expect(shadowMesh.castShadow).toBe(true)
    expect(shadowMesh.receiveShadow).toBe(false)
    expect(shadowMesh.layers.mask).toBe(1 << SHADOW_ONLY_LAYER)
    for (const mesh of [nearMesh, farMesh, shadowMesh])
      expect(mesh.userData.pascalExport).toBe('strip')

    // All 85 granite display meshes are held off SCENE_LAYER while keeping BATCHED_LAYER picking;
    // lone volcanic rock stays directly on SCENE_LAYER.
    for (const rock of granite) {
      const lod = partOf(rock, 'rock-lod')
      expect(lod.layers.isEnabled(SCENE_LAYER)).toBe(false)
      expect(lod.layers.isEnabled(BATCHED_LAYER)).toBe(true)
      expect(drawsItself(rock)).toBe(false)
      expect(partOf(rock, 'rock-shadow').visible).toBe(false)
    }
    expect(drawsItself(loneVolcanic)).toBe(true)
    expect(partOf(loneVolcanic, 'rock-shadow').visible).toBe(true)

    // Static frame produces ZERO index uploads and ZERO geometry rebuilds
    const { indexUploads } = controller.stats()
    controller.update(root, camera)
    expect(controller.stats()).toMatchObject({ indexUploads, geometryRebuilds: 1 })

    // Move camera far away -> index-slice switch to far with ZERO geometry rebuilds
    camera.position.set(0, 10, 500)
    controller.update(root, camera)
    expect(controller.stats()).toMatchObject({ farActive: 85, nearActive: 0, geometryRebuilds: 1 })
    expect(nearMesh.visible).toBe(false)
    expect(farMesh.visible).toBe(true)

    // Orthographic camera forces near with ZERO geometry rebuilds
    const ortho = new OrthographicCamera(-50, 50, 50, -50, 0.1, 2000)
    ortho.position.set(0, 10, 500)
    controller.update(root, ortho)
    expect(controller.stats()).toMatchObject({ nearActive: 85, farActive: 0, geometryRebuilds: 1 })
    expect(nearMesh.visible).toBe(true)
    expect(farMesh.visible).toBe(false)
  })

  test('paces 85 rocks in world distance order while preserving canonical buffers, holds and Walk LODs', async () => {
    const rocks = mountRockNodes(burjGraniteRocks())
    const { controller, root } = makeController()
    const { controller: oracle, root: reference } = makeController()
    const { engine, workBudget, begin } = await makeEngine()
    const camera = new PerspectiveCamera()
    const rig = new Group()
    rig.position.set(45, 5, -40)
    rig.add(camera)
    const live = (i: number) => partOf(rocks[i]!, 'rock-lod').layers.isEnabled(SCENE_LAYER)
    let wakes = 0
    const step = () => {
      begin(camera)
      controller.update(root, camera, engine, () => wakes++)
      expect(workBudget.spentBytes).toBeLessThanOrEqual(1024 ** 2)
      const stats = controller.stats()
      expect(stats.nearActive + stats.farActive).toBe(stats.shadowActive)
      expect(rocks.filter((_, i) => live(i)).length + stats.shadowActive).toBe(85)
    }
    begin(camera)
    workBudget.chargeBytes(1024 ** 2)
    controller.update(root, camera, engine)
    expect(root.children).toHaveLength(0)
    expect(rocks.every((_, i) => live(i))).toBe(true)
    step()
    expect(controller.stats().batchedRocks).toBe(2)
    expect(live(9)).toBe(false)
    expect(live(0)).toBe(true)
    expect(wakes).toBe(1)
    controller.captureActive = true
    begin(camera)
    controller.update(root, camera, engine)
    expect(root.visible).toBe(false)
    expect(rocks.every((_, i) => live(i))).toBe(true)
    controller.captureActive = false
    rig.position.set(-45, 5, 40)
    step()
    expect(live(80)).toBe(false)
    for (let i = 0; i < 44 && controller.stats().batchedRocks < 85; i++) step()
    expect(controller.stats().batchedRocks).toBe(85)
    expect(controller.stats().geometryRebuilds).toBe(1)
    rig.position.set(0, 5, 500)
    for (let i = 0; i < 45 && controller.stats().farActive < 85; i++) step()
    expect(controller.stats().farActive).toBe(85)
    rig.position.set(0, 5, 0)
    step()
    expect(controller.stats().nearActive).toBe(2)
    for (let i = 0; i < 45; i++) {
      const last = wakes
      step()
      if (wakes === last) break
    }
    step()
    expect(workBudget.spentBytes).toBe(0)
    expect(controller.stats().geometryRebuilds).toBe(1)
    controller.releaseAll(root)
    camera.removeFromParent()
    camera.position.copy(rig.position)
    camera.position.z = 500
    oracle.update(reference, camera)
    camera.position.z = 0
    oracle.update(reference, camera)
    expect(root.children).toHaveLength(3)
    for (const mesh of root.children as Mesh[]) {
      const original = (reference.getObjectByName(mesh.name) as Mesh).geometry
      expect(mesh.geometry.index!.array).toEqual(original.index!.array)
      expect(mesh.geometry.boundingSphere).toEqual(original.boundingSphere)
      for (const [name, attr] of Object.entries(original.attributes)) {
        const bytes = mesh.geometry.getAttribute(name).array
        expect(Buffer.from(bytes.buffer).equals(Buffer.from(attr.array.buffer))).toBe(true)
      }
    }
  })

  test('a later material can stream first without changing settled pool order', async () => {
    const rocks = burjGraniteRocks(10).filter((_, i) => i < 2 || i >= 7)
    for (const rock of rocks.slice(2)) rock.rockType = 'volcanic'
    mountRockNodes(rocks)
    const { controller, root } = makeController()
    const { controller: oracle, root: reference } = makeController()
    const { engine, begin } = await makeEngine()
    const camera = new PerspectiveCamera()
    camera.position.set(45, 5, -40)
    begin(camera)
    controller.update(root, camera, engine)
    expect(root.children).toHaveLength(3)
    expect(controller.stats().batchedRocks).toBe(2)
    const near = root.children[0] as Mesh
    const position = near.geometry.attributes.position!
    const version = position.version
    controller.update(root, camera)
    expect(position.version).toBeGreaterThan(version)
    expect(root.children[3]).toBe(near)
    expect(controller.stats().batchedRocks).toBe(5)
    controller.releaseAll(root)
    oracle.update(reference, camera)
    expect(root.children).toHaveLength(6)
    for (const [i, mesh] of (root.children as Mesh[]).entries()) {
      const expected = reference.children[i] as Mesh
      expect(mesh.name).toEqual(expected.name)
      expect(mesh.geometry.index!.array).toEqual(expected.geometry.index!.array)
      expect(mesh.geometry.attributes.position!.array).toEqual(
        expected.geometry.attributes.position!.array,
      )
    }
  })

  test('nextRockFarState enforces distance * 1.1 / * 0.9 hysteresis and Ortho forces near', () => {
    expect(nextRockFarState(21, 20, false, false)).toBe(false) // < 22
    expect(nextRockFarState(22, 20, false, false)).toBe(true) // >= distance * 1.1
    expect(nextRockFarState(19, 20, true, false)).toBe(true) // inside deadband [18, 22)
    expect(nextRockFarState(17, 20, true, false)).toBe(false) // < distance * 0.9
    expect(nextRockFarState(500, 20, true, true)).toBe(false) // ortho forces near
  })

  test('selecting and hovering take rocks out of the batch and back without rebuilding', () => {
    const rocks = mountRockNodes(burjGraniteRocks(6))
    const { controller, root } = makeController()
    const camera = new PerspectiveCamera(50, 1, 0.1, 1000)
    camera.position.set(0, 10, 0)
    const select = (...selectedIds: string[]) =>
      useViewer.setState((state) => ({
        selection: { ...state.selection, selectedIds: selectedIds as never },
      }))
    const expectOwnMeshes = (...own: RockNode[]) => {
      controller.update(root, camera)
      expect(rocks.filter(drawsItself)).toEqual(own)
      expect(rocks.filter((rock) => partOf(rock, 'rock-shadow').visible)).toEqual(own)
      expect(controller.stats()).toMatchObject({
        batchedRocks: rocks.length - own.length,
        geometryRebuilds: 1,
      })
    }
    expectOwnMeshes()
    select(rocks[0]!.id)
    expectOwnMeshes(rocks[0]!)
    useViewer.setState({ hoveredId: rocks[1]!.id })
    expectOwnMeshes(rocks[0]!, rocks[1]!)
    select()
    useViewer.setState({ hoveredId: null })
    expectOwnMeshes()
  })

  test('RockSystem leaves its batch out of exports and gives the rocks back on unmount', async () => {
    const { rocks, batchRoot, unmount } = await mountRockSystem()
    expect(batchRoot.userData.pascalExport).toBe('strip')
    await unmount()
    expect(rocks.filter(drawsItself)).toEqual(rocks)
  })

  test('a routine look (preserveLod) keeps the batch drawing; a full-detail capture, alone or overlapping it, still stands it down', async () => {
    const { frame, expectBatched, expectReleased } = await mountRockSystem()

    // The generator's routine look: its own view held, a frame, then the capture pair.
    const releaseView = await acquireLod0Lock(undefined, {
      camera: new PerspectiveCamera(50, 1, 0.1, 1000),
      height: 512,
    })
    await frame()
    emitter.emit('thumbnail:before-capture', { preserveLod: true })
    expectBatched()
    emitter.emit('thumbnail:after-capture', undefined)
    releaseView()
    await frame()
    expectBatched()

    // Every other capture hands each rock back in its own call, no frame run.
    for (const event of [undefined, { preserveLod: false }, { wholeWalls: true }]) {
      emitter.emit('thumbnail:before-capture', event)
      expectReleased()
      emitter.emit('thumbnail:after-capture', undefined)
      await frame()
      expectBatched()
    }

    // An `after-capture` with no capture in flight ends nothing; the next capture still pairs.
    emitter.emit('thumbnail:after-capture', undefined)
    emitter.emit('thumbnail:before-capture', undefined)
    expectReleased()
    emitter.emit('thumbnail:after-capture', undefined)
    await frame()
    expectBatched()

    // Overlapping captures, either one first: the release holds until the last one ends.
    for (const [first, second] of [
      [{ preserveLod: true }, undefined],
      [undefined, { preserveLod: true }],
    ] as const) {
      emitter.emit('thumbnail:before-capture', first)
      emitter.emit('thumbnail:before-capture', second)
      expectReleased()
      emitter.emit('thumbnail:after-capture', undefined)
      await frame()
      expectReleased()
      emitter.emit('thumbnail:after-capture', undefined)
      await frame()
      expectBatched()
    }

    // The lock an export or a hero picture takes stands the batch down whatever came before.
    const releaseLock = await acquireLod0Lock()
    expectReleased()
    emitter.emit('thumbnail:before-capture', { preserveLod: true })
    emitter.emit('thumbnail:after-capture', undefined)
    await frame()
    expectReleased()
    releaseLock()
    await frame()
    expectBatched()
  })

  test('a capture session that keeps the scene as drawn (preserveLod) keeps the batch drawing through its frames, pictures and viewer changes; a default session, alone or overlapping it, stands it down', async () => {
    const { frame, expectBatched, expectReleased } = await mountRockSystem()
    const session = (owner: string, active: boolean, preserveLod?: boolean) =>
      emitter.emit('camera-controls:capture-session', {
        owner,
        active,
        ...(preserveLod !== undefined && { preserveLod }),
      })
    cleanups.push(() => {
      for (const owner of ['rock-look', 'rock-sheets']) session(owner, false)
    })
    // A viewer change makes the batch check its rocks in the same call, no frame run.
    const viewerChange = () =>
      useViewer.setState({ geometryRevision: useViewer.getState().geometryRevision + 1 })

    // As the agent's view takes it: the session, its own view held, a frame, the capture pair.
    session('rock-look', true, true)
    viewerChange()
    expectBatched()
    const releaseView = await acquireLod0Lock(undefined, {
      camera: new PerspectiveCamera(50, 1, 0.1, 1000),
      height: 512,
    })
    await frame()
    emitter.emit('thumbnail:before-capture', { preserveLod: true })
    expectBatched()
    emitter.emit('thumbnail:after-capture', undefined)
    releaseView()
    await frame()
    expectBatched()

    // A session that says nothing wants every rock itself, also while the routine look is on.
    session('rock-sheets', true)
    viewerChange()
    expectReleased()
    await frame()
    expectReleased()
    session('rock-sheets', false)
    await frame()
    expectBatched()
    session('rock-look', false)

    session('rock-sheets', true, false)
    await frame()
    expectReleased()
    session('rock-sheets', false)
    await frame()
    expectBatched()
  })

  test('keeps aRockLocal invariant under +10 m translation and combined translation + rotation while position/normal follow matrixWorld and WGSL compiles cleanly', () => {
    const rocks = mountRockNodes(burjGraniteRocks(3))
    const { controller, root } = makeController()
    const camera = new PerspectiveCamera(50, 1, 0.1, 1000)
    camera.position.set(0, 10, 0)
    const byId = [...rocks].sort((a, b) => (a.id < b.id ? -1 : 1))

    const expectPackedAsMounted = (level: 'near' | 'far') => {
      const { geometry } = root.getObjectByName(`rock-batch-${level}`) as Mesh
      const packed = (name: string) => geometry.getAttribute(name) as BufferAttribute
      expect(packed('aRockLocal').itemSize).toBe(4)

      const worst = { local: 0, position: 0, normal: 0 }
      const got = new Vector3()
      const expected = new Vector3()
      const gotLocal = new Vector4()
      const expectedLocal = new Vector4()
      const normalMatrix = new Matrix3()
      let v = 0
      for (const rock of byId) {
        const source = partOf(rock, `rock-body-${level}`)
        source.updateWorldMatrix(true, false)
        normalMatrix.getNormalMatrix(source.matrixWorld)
        const { position, normal } = source.geometry.attributes as Record<string, BufferAttribute>
        const { cx, footY, cz, spanH } = source.userData.rockGeology as RockGeologyData
        for (let i = 0; i < position!.count; i++, v++) {
          // Measured from the foot of the rock in its own frame, wherever the rock stands.
          expected.fromBufferAttribute(position!, i)
          expectedLocal.set(expected.x - cx, expected.y - footY, expected.z - cz, spanH)
          gotLocal.fromBufferAttribute(packed('aRockLocal'), v)
          worst.local = Math.max(worst.local, gotLocal.sub(expectedLocal).length())

          expected.applyMatrix4(source.matrixWorld)
          got.fromBufferAttribute(packed('position'), v)
          worst.position = Math.max(worst.position, got.distanceTo(expected))

          expected.fromBufferAttribute(normal!, i).applyMatrix3(normalMatrix).normalize()
          got.fromBufferAttribute(packed('normal'), v)
          worst.normal = Math.max(worst.normal, got.distanceTo(expected))
        }
      }
      expect(v).toBe(packed('position').count)
      expect(worst.local).toBeLessThan(1e-6)
      expect(worst.position).toBeLessThan(1e-4)
      expect(worst.normal).toBeLessThan(1e-5)
    }

    for (const [position, rotation] of [
      [new Vector3(), new Euler()],
      [new Vector3(10, 0, 0), new Euler()],
      [new Vector3(10, 2, -5), new Euler(0.2, 0.9, -0.1)],
    ] as const) {
      for (const rock of rocks) {
        const wrapper = sceneRegistry.nodes.get(rock.id)!
        wrapper.position.copy(position)
        wrapper.rotation.copy(rotation)
        wrapper.updateMatrixWorld(true)
      }
      controller.update(root, camera)
      expectPackedAsMounted('near')
      expectPackedAsMounted('far')
    }
    for (const level of ['near', 'far'])
      expectBatchShader(root.getObjectByName(`rock-batch-${level}`) as Mesh)
  })

  test('RockSystem synchronously releases hovered, selected, live-transformed, and live-overridden rocks with 0 frame delay', async () => {
    const { rocks, batchRoot } = await mountRockSystem()
    /** Triangles of the index that are not zeroed. */
    const drawn = (part: string) => {
      const index = (batchRoot.getObjectByName(`rock-batch-${part}`) as Mesh).geometry.index!.array
      let count = 0
      for (let i = 0; i < index.length; i += 3)
        if (index[i] !== 0 || index[i + 1] !== 0 || index[i + 2] !== 0) count++
      return count
    }
    const triangles = (rock: RockNode, name: string) => partOf(rock, name).geometry.index!.count / 3

    let before = { near: drawn('near'), far: drawn('far'), shadow: drawn('shadow') }
    expect(before.near + before.far).toBeGreaterThan(0)
    expect(before.shadow).toBeGreaterThan(0)

    const expectReleasedAtOnce = (rock: RockNode) => {
      expect(drawsItself(rock)).toBe(true)
      expect(partOf(rock, 'rock-shadow').visible).toBe(true)
      const after = { near: drawn('near'), far: drawn('far'), shadow: drawn('shadow') }
      expect(before.shadow - after.shadow).toBe(triangles(rock, 'rock-body-far'))
      // Exactly one of near or far display slice was active for this rock and is now zeroed
      expect([
        [triangles(rock, 'rock-body-near'), 0],
        [0, triangles(rock, 'rock-body-far')],
      ]).toContainEqual([before.near - after.near, before.far - after.far])
      before = after
    }

    useViewer.setState({ hoveredId: rocks[0]!.id })
    expectReleasedAtOnce(rocks[0]!)
    useViewer.setState((state) => ({
      selection: { ...state.selection, selectedIds: [rocks[1]!.id] },
    }))
    expectReleasedAtOnce(rocks[1]!)
    useLiveTransforms.getState().set(rocks[2]!.id, { position: [2, 0, -1], rotation: 0.3 })
    expectReleasedAtOnce(rocks[2]!)
    useLiveNodeOverrides.getState().set(rocks[3]!.id, { height: 4 })
    expectReleasedAtOnce(rocks[3]!)
  })

  test('coalesces staggered rock arrivals while dirty unbuilt rocks remain in scene', () => {
    const rocks = burjGraniteRocks(10)
    setRockScene(
      rocks,
      rocks.map((rock) => rock.id),
    )
    const built = rocks.map(buildRock)
    // An empty placeholder stands for each rock while it is dirty and unbuilt.
    for (const rock of rocks) registerRock(rock, new Group())
    const { controller, root } = makeController()
    const camera = new PerspectiveCamera(50, 1, 0.1, 2000)
    camera.position.set(0, 10, 0)

    // Arrive 2 rocks per frame across 5 frames while remaining rocks are still dirty & unbuilt.
    for (let arrived = 2; arrived <= rocks.length; arrived += 2) {
      for (let i = arrived - 2; i < arrived; i++) sceneRegistry.nodes.set(rocks[i]!.id, built[i]!)
      useScene.setState({ dirtyNodes: new Set(rocks.slice(arrived).map((rock) => rock.id)) })
      for (let frame = 0; frame < 20; frame++) controller.update(root, camera)
      if (arrived < rocks.length) {
        expect(controller.stats().geometryRebuilds).toBe(0)
        expect(drawsItself(rocks[0]!)).toBe(true)
      }
    }

    // Now all 10 rocks are built and clean -> should coalesce into 1 total geometry rebuild.
    expect(controller.stats()).toMatchObject({ geometryRebuilds: 1, batchedRocks: 10 })
  })
})
