import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  CeilingNode,
  DoorNode,
  emitter,
  ItemNode,
  LevelNode,
  nodeRegistry,
  SlabNode,
  sceneRegistry,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
  WallNode,
  ZoneNode,
} from '@pascal-app/core'
import { create } from '@react-three/test-renderer'
import { createElement } from 'react'
import * as THREE from 'three'
import { RenderCompiler } from '../../engine/compiler/render-compiler'
import { resetViewMotion, updateViewMotion, willDrawMoving } from '../../engine/view-motion'
import { registerCompiledFrameSync } from '../../lib/compiled-frame-sync'
import { daylightUniforms } from '../../lib/daylight/runtime'
import { getLayoutRevision, LayerPassIndex } from '../../lib/layer-pass'
import { SCENE_LAYER, SHADOW_ONLY_LAYER } from '../../lib/layers'
import { linkedVisualSources } from '../../lib/linked-visual'
import { LinkedVisual } from '../../lib/linked-visual-group'
import { temporarilyShowShadowOnly } from '../../lib/scene-visibility'
import { readShadowCacheStats } from '../../lib/shadow-cache'
import { applyShadowOnly, clearShadowOnly } from '../../lib/shadow-only'
import useViewer from '../../store/use-viewer'
import { buildDoorPreviewMesh } from '../door/door-system'
import { furnishTests } from './interior-cull/__tests__/furnishing.fixture'
import { linkedCullGates, withDistanceCullSuspended } from './interior-cull/suspension'
import { LevelSystem } from './level-system'
import { findProxyTree, structureDetails } from './linked-level/proxy-tree'
import {
  createLinkedLevelSyncState,
  getLinkedProxyRevision,
  LinkedLevelSystem,
  syncLinkedLevels,
} from './linked-level-system'
import { shadowOnlyLevels } from './shadow-only-levels'

let previousViewerState = useViewer.getState()

furnishTests()

beforeEach(() => {
  previousViewerState = useViewer.getState()
  sceneRegistry.clear()
})

afterEach(() => {
  sceneRegistry.clear()
  useScene.setState({ nodes: {} as Record<AnyNodeId, AnyNode> })
  useViewer.setState(previousViewerState, true)
})

function setupLinkedTower() {
  const building = BuildingNode.parse({
    id: 'building_linked',
    children: ['level_proto', 'level_link1', 'level_link2'],
  })
  const proto = LevelNode.parse({
    id: 'level_proto',
    parentId: building.id,
    level: 0,
    height: 4,
    children: ['wall_proto', 'item_chair'],
  })
  const link1 = LevelNode.parse({
    id: 'level_link1',
    parentId: building.id,
    level: 1,
    height: 4,
    children: [],
    instanceOf: { prototypeLevelId: proto.id, rotationDeg: 90, mirrorAxis: 'x' },
  })
  const link2 = LevelNode.parse({
    id: 'level_link2',
    parentId: building.id,
    level: 2,
    height: 4,
    children: [],
    instanceOf: { prototypeLevelId: proto.id, rotationDeg: 180, mirrorAxis: 'x' },
  })
  const wall = WallNode.parse({
    id: 'wall_proto',
    parentId: proto.id,
    start: [0, 0],
    end: [10, 0],
  })
  const chair = ItemNode.parse({
    id: 'item_chair',
    parentId: proto.id,
    position: [2, 0, 2],
    asset: {
      id: 'chair',
      name: 'Chair',
      category: 'seating',
      thumbnail: '/thumb.webp',
      src: '/chair.glb',
      dimensions: [0.5, 0.9, 0.5],
    },
  })

  const nodes = Object.fromEntries(
    [building, proto, link1, link2, wall, chair].map((n) => [n.id, n]),
  ) as Record<AnyNodeId, AnyNode>
  useScene.setState({ nodes })

  const buildingObj = new THREE.Group()
  const protoObj = new THREE.Group()
  protoObj.position.y = 0
  const link1Obj = new THREE.Group()
  link1Obj.position.y = 4
  const link2Obj = new THREE.Group()
  link2Obj.position.y = 8
  buildingObj.add(protoObj, link1Obj, link2Obj)

  // Structural plain mesh, InstancedMesh, BatchedMesh, and a furniture item group
  const wallGeo = new THREE.BoxGeometry(10, 4, 0.2)
  const wallMat = new THREE.MeshStandardMaterial({ color: '#cccccc', side: THREE.FrontSide })
  const wallMesh = new THREE.Mesh(wallGeo, wallMat)
  wallMesh.name = 'wall_proto'
  wallMesh.userData.nodeId = 'wall_proto'
  wallMesh.position.set(5, 2, 0)
  protoObj.add(wallMesh)

  const mullionGeo = new THREE.BoxGeometry(0.1, 4, 0.1)
  const mullionMat = new THREE.MeshStandardMaterial({ color: '#333333' })
  const instMesh = new THREE.InstancedMesh(mullionGeo, mullionMat, 2)
  instMesh.setMatrixAt(0, new THREE.Matrix4().makeTranslation(2, 2, 0))
  instMesh.setMatrixAt(1, new THREE.Matrix4().makeTranslation(8, 2, 0))
  protoObj.add(instMesh)

  const batchGeo = new THREE.BoxGeometry(0.4, 4, 0.4)
  const batchMat = new THREE.MeshStandardMaterial({ color: '#555555' })
  const batchedMesh = new THREE.BatchedMesh(2, 64, 64, batchMat)
  const gId = batchedMesh.addGeometry(batchGeo)
  batchedMesh.addInstance(gId)
  protoObj.add(batchedMesh)

  const chairGroup = new THREE.Group()
  chairGroup.name = 'item_chair'
  chairGroup.userData.nodeId = 'item_chair'
  const chairGeo = new THREE.BoxGeometry(0.5, 0.9, 0.5)
  const chairMat = new THREE.MeshStandardMaterial({ color: '#996633' })
  const chairMesh = new THREE.Mesh(chairGeo, chairMat)
  chairGroup.add(chairMesh)
  protoObj.add(chairGroup)

  sceneRegistry.nodes.set(proto.id, protoObj)
  sceneRegistry.nodes.set(link1.id, link1Obj)
  sceneRegistry.nodes.set(link2.id, link2Obj)
  sceneRegistry.byType.level!.add(proto.id)
  sceneRegistry.byType.level!.add(link1.id)
  sceneRegistry.byType.level!.add(link2.id)

  return {
    buildingObj,
    proto,
    link1,
    link2,
    protoObj,
    link1Obj,
    link2Obj,
    wallMesh,
    wallGeo,
    wallMat,
    instMesh,
    batchedMesh,
    chairMesh,
    chairGeo,
    chairMat,
  }
}

describe('LinkedLevelSystem', () => {
  test('clones zero-duplication Mesh/InstancedMesh/BatchedMesh wrappers, applies rotation/mirror + cached DoubleSide materials, and includes compiled storey groups', () => {
    const setup = setupLinkedTower()
    const compiledStorey = new THREE.Group()
    compiledStorey.name = 'compiled-storey:level_proto'
    const compiledGeo = new THREE.BoxGeometry(2, 3, 0.2)
    const compiledMat = new THREE.MeshStandardMaterial({ color: '#aaaaaa' })
    const compiledMesh = new THREE.Mesh(compiledGeo, compiledMat)
    compiledMesh.position.set(1, 1.5, 0)
    compiledStorey.add(compiledMesh)

    const unregister = registerCompiledFrameSync({
      sync: () => {},
      settle: async () => {},
      pending: () => 0,
      storeyGroup: (id) => (id === 'level_proto' ? compiledStorey : undefined),
    })

    try {
      const revBefore = getLinkedProxyRevision()
      const syncState = createLinkedLevelSyncState()
      const camera = new THREE.PerspectiveCamera()
      camera.position.set(0, 10, 30)
      camera.updateMatrixWorld(true)

      const changed = syncLinkedLevels(syncState, camera)
      expect(changed).toBe(true)
      expect(getLinkedProxyRevision()).toBe(revBefore + 1)

      const proxy1 = setup.link1Obj.getObjectByName('linked-level-proxy') as THREE.Group
      const proxy2 = setup.link2Obj.getObjectByName('linked-level-proxy') as THREE.Group
      expect(proxy1).toBeDefined()
      expect(proxy1.userData.linkedLevelProxy).toBe(true)
      expect(proxy1.rotation.y).toBeCloseTo(Math.PI / 2, 6)
      expect(proxy1.scale.toArray()).toEqual([-1, 1, 1])

      const struct1 = proxy1.getObjectByName('linked-level-structure') as THREE.Group
      const furn1 = proxy1.getObjectByName('linked-level-furniture') as THREE.Group
      expect(furn1.userData.linkedFurnitureProxy).toBe(true)

      // Structure has wall + instanced + batched + compiled mesh = 4
      expect(struct1.children).toHaveLength(4)
      expect(furn1.children).toHaveLength(1)

      // Zero buffer/material duplication + isolated per-proxy BatchedMesh camera draw state
      const clonedWall = struct1.children[0] as THREE.Mesh
      const clonedInst = struct1.children[1] as THREE.InstancedMesh
      const clonedBatch = struct1.children[2] as THREE.BatchedMesh
      const clonedCompiled = struct1.children[3] as THREE.Mesh
      expect(clonedWall.geometry).toBe(setup.wallGeo)
      expect(clonedInst.isInstancedMesh).toBe(true)
      expect(clonedInst.geometry).toBe(setup.instMesh.geometry)
      expect(clonedInst.instanceMatrix).toBe(setup.instMesh.instanceMatrix)
      expect(clonedBatch instanceof THREE.BatchedMesh).toBe(true)
      expect(clonedBatch.geometry).toBe(setup.batchedMesh.geometry)
      const protoBatch = setup.batchedMesh as unknown as {
        _matricesTexture: unknown
        _indirectTexture: { source: unknown; image: { data: unknown } }
        _mergedDrawCounts: Int32Array
      }
      const proxy1Batch = clonedBatch as unknown as {
        _matricesTexture: unknown
        _indirectTexture: { source: unknown; image: { data: unknown } }
        _mergedDrawCounts: Int32Array
      }
      expect(proxy1Batch._matricesTexture).toBe(protoBatch._matricesTexture)
      expect(proxy1Batch._indirectTexture).not.toBe(protoBatch._indirectTexture)
      expect(proxy1Batch._indirectTexture.source).not.toBe(protoBatch._indirectTexture.source)
      expect(proxy1Batch._indirectTexture.image.data).not.toBe(
        protoBatch._indirectTexture.image.data,
      )
      expect(proxy1Batch._mergedDrawCounts).not.toBe(protoBatch._mergedDrawCounts)
      expect(clonedCompiled.geometry).toBe(compiledGeo)

      // Mirrored wrappers reuse source material directly (WebGPU flips front face via negative determinant)
      const struct2 = proxy2.getObjectByName('linked-level-structure') as THREE.Group
      const clonedWall2 = struct2.children[0] as THREE.Mesh
      const proxy2Batch = struct2.children[2] as unknown as {
        _indirectTexture: { source: unknown; image: { data: unknown } }
      }
      expect(clonedWall.material).toBe(setup.wallMat)
      expect(clonedWall2.material).toBe(setup.wallMat)
      expect(proxy1Batch._indirectTexture).not.toBe(proxy2Batch._indirectTexture)
      expect(proxy1Batch._indirectTexture.source).not.toBe(proxy2Batch._indirectTexture.source)
      expect(proxy1Batch._indirectTexture.image.data).not.toBe(
        proxy2Batch._indirectTexture.image.data,
      )
    } finally {
      unregister()
    }
  })

  test('does not rebuild linked proxies on idle frames inside an observed LayerPassIndex scene and disposes proxy-owned BatchedMesh state safely', () => {
    const setup = setupLinkedTower()
    const scene = new THREE.Scene()
    scene.add(setup.buildingObj)
    const index = new LayerPassIndex(scene, [SCENE_LAYER, SHADOW_ONLY_LAYER])
    const syncState = createLinkedLevelSyncState()
    const camera = new THREE.PerspectiveCamera()
    camera.position.set(0, 10, 30)
    camera.updateMatrixWorld(true)

    try {
      const results = [
        syncLinkedLevels(syncState, camera),
        syncLinkedLevels(syncState, camera),
        syncLinkedLevels(syncState, camera),
        syncLinkedLevels(syncState, camera),
      ]
      expect(results).toEqual([true, false, false, false])

      const proxy1Before = setup.link1Obj.getObjectByName('linked-level-proxy') as THREE.Group
      const structBefore = proxy1Before.getObjectByName('linked-level-structure') as THREE.Group
      const firstWallBefore = structBefore.children[0]
      const batchedProxy = structBefore.children[2] as THREE.BatchedMesh & {
        _indirectTexture: THREE.Texture | null
      }
      const indirect = batchedProxy._indirectTexture!
      let proxyDisposals = 0
      const origDispose = indirect.dispose.bind(indirect)
      indirect.dispose = () => {
        proxyDisposals += 1
        origDispose()
      }

      expect(syncLinkedLevels(syncState, camera)).toBe(false)
      expect(structBefore.children[0]).toBe(firstWallBefore)

      // Removing a linked level from scene detaches proxies and disposes proxy-only indirect texture
      let protoMatTexDisposals = 0
      const protoTex = (setup.batchedMesh as unknown as { _matricesTexture: THREE.Texture })
        ._matricesTexture
      const origProtoTexDispose = protoTex.dispose.bind(protoTex)
      protoTex.dispose = () => {
        protoMatTexDisposals += 1
        origProtoTexDispose()
      }

      useScene.setState({
        nodes: Object.fromEntries(
          Object.entries(useScene.getState().nodes).filter(([k]) => k !== setup.link1.id),
        ) as Record<AnyNodeId, AnyNode>,
      })
      // Simulate real React component unmount removing registry entry before next sync tick
      sceneRegistry.nodes.delete(setup.link1.id)
      sceneRegistry.byType.level!.delete(setup.link1.id)
      expect(syncLinkedLevels(syncState, camera)).toBe(true)
      expect(proxyDisposals).toBe(1)
      expect(protoMatTexDisposals).toBe(0)

      // Unmount + remount under same level ID (`link2`) between ticks still disposes old proxy root cleanly
      const proxy2Before = setup.link2Obj.getObjectByName('linked-level-proxy') as THREE.Group
      const batched2 = (proxy2Before.getObjectByName('linked-level-structure') as THREE.Group)
        .children[2] as THREE.BatchedMesh & { _indirectTexture: THREE.Texture | null }
      let remountDisposals = 0
      const remountTex = batched2._indirectTexture!
      const origRemountDispose = remountTex.dispose.bind(remountTex)
      remountTex.dispose = () => {
        remountDisposals += 1
        origRemountDispose()
      }
      const remountedLink2Obj = new THREE.Group()
      remountedLink2Obj.position.y = 8
      sceneRegistry.nodes.set(setup.link2.id, remountedLink2Obj)
      expect(syncLinkedLevels(syncState, camera)).toBe(true)
      expect(remountDisposals).toBe(1)
      expect(protoMatTexDisposals).toBe(0)
      expect(remountedLink2Obj.getObjectByName('linked-level-proxy')).toBeDefined()
    } finally {
      index.dispose()
    }
  })

  test('soloing a linked floor while prototype is shadow-only keeps linked floor wrappers visible on SCENE_LAYER', () => {
    const setup = setupLinkedTower()
    const syncState = createLinkedLevelSyncState()

    // Prototype enters shadow-only mode (e.g. Solo on link1); link1 is NOT in shadowOnlyLevels.
    applyShadowOnly(setup.protoObj)
    shadowOnlyLevels.add(setup.protoObj)
    try {
      syncLinkedLevels(syncState, null)
      const proxy1 = setup.link1Obj.getObjectByName('linked-level-proxy') as THREE.Group
      const struct1 = proxy1.getObjectByName('linked-level-structure') as THREE.Group
      const wallWrapper = struct1.children[0] as THREE.Mesh
      expect(wallWrapper.layers.isEnabled(SCENE_LAYER)).toBe(true)

      // Making destination link1Obj shadow-only hides its proxy wrappers cleanly; clearing restores them.
      shadowOnlyLevels.add(setup.link1Obj)
      applyShadowOnly(setup.link1Obj)
      expect(wallWrapper.layers.isEnabled(SCENE_LAYER)).toBe(false)
      clearShadowOnly(setup.link1Obj)
      shadowOnlyLevels.delete(setup.link1Obj)
      expect(wallWrapper.layers.isEnabled(SCENE_LAYER)).toBe(true)
    } finally {
      clearShadowOnly(setup.protoObj)
      shadowOnlyLevels.delete(setup.protoObj)
    }
  })

  test('culls distant furniture beyond 100 m while keeping structural shell visible, and disables culling during captures or room isolation', () => {
    const setup = setupLinkedTower()
    const syncState = createLinkedLevelSyncState()
    const camera = new THREE.PerspectiveCamera()

    // Near camera (30 m): furniture visible
    camera.position.set(0, 4, 30)
    camera.updateMatrixWorld(true)
    syncLinkedLevels(syncState, camera)
    const proxy1 = setup.link1Obj.getObjectByName('linked-level-proxy') as THREE.Group
    const struct1 = proxy1.getObjectByName('linked-level-structure') as THREE.Group
    const furn1 = proxy1.getObjectByName('linked-level-furniture') as THREE.Group
    expect(struct1.visible).toBe(true)
    expect(furn1.visible).toBe(true)

    // Distant camera (180 m > 100 m): furniture culled, structure still visible
    camera.position.set(0, 4, 180)
    camera.updateMatrixWorld(true)
    syncLinkedLevels(syncState, camera)
    expect(struct1.visible).toBe(true)
    expect(furn1.visible).toBe(false)

    // Zone isolation overrides distance culling
    useViewer.setState({ isolatedZoneId: 'zone_test' })
    syncLinkedLevels(syncState, camera)
    expect(furn1.visible).toBe(true)
    useViewer.setState({ isolatedZoneId: null })
    syncLinkedLevels(syncState, camera)
    expect(furn1.visible).toBe(false)

    // Capture session overrides distance culling
    emitter.emit('camera-controls:capture-session', { owner: 'test', active: true })
    try {
      syncLinkedLevels(syncState, camera)
      expect(furn1.visible).toBe(true)
    } finally {
      emitter.emit('camera-controls:capture-session', { owner: 'test', active: false })
    }
  })

  test('runs smoothly inside R3F useFrame after LevelSystem', async () => {
    const setup = setupLinkedTower()
    const renderer = await create(
      createElement('group', null, createElement(LevelSystem), createElement(LinkedLevelSystem)),
    )
    try {
      await renderer.advanceFrames(2, 1 / 60)
      expect(setup.link1Obj.position.y).toBe(4)
      expect(setup.link2Obj.position.y).toBe(8)
      expect(setup.link1Obj.getObjectByName('linked-level-proxy')).toBeDefined()
    } finally {
      await renderer.unmount()
    }
  })
})

test('linked physical storeys keep their visual owners and share master geometry across tier changes', async () => {
  const setup = setupLinkedTower()
  // Without a viewer the clock tells the frames apart, and a copy that is moved away from waits for
  // the camera to rest: a tick between the two syncs would leave it its tier.
  const now = spyOn(performance, 'now').mockReturnValue(1000)
  const state = createLinkedLevelSyncState()
  const holder = setup.chairMesh.parent!
  const geometry = [
    new THREE.BoxGeometry(),
    new THREE.BoxGeometry(),
    new THREE.BoxGeometry(),
  ] as const
  const material = new THREE.MeshBasicMaterial()
  linkedVisualSources.set(holder, {
    templateNodeId: 'item_chair',
    bounds: new THREE.Box3(new THREE.Vector3(-0.5, 0, -0.5), new THREE.Vector3(0.5, 1, 0.5)),
    hash: (level) => String(level),
    load: async (hash) => ({
      root: new THREE.Mesh(geometry[Number(hash)], material),
      release: () => {},
    }),
  })
  const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 1000)
  camera.position.set(0, 4, 5)
  camera.lookAt(0, 4, 0)
  camera.updateMatrixWorld()
  setup.link2Obj.position.z = -400
  const get = (g: THREE.Group) =>
    g.getObjectByName('linked-level-structure')!.children.find((o) => o instanceof LinkedVisual)!
  try {
    syncLinkedLevels(state, camera, 720)
    await Promise.resolve()
    const near = get(setup.link1Obj),
      far = get(setup.link2Obj)
    expect(near.userData).toMatchObject({
      physicalLevelId: setup.link1.id,
      templateNodeId: 'item_chair',
    })
    expect((near.children[0] as THREE.Mesh).geometry).toBe(geometry[0])
    expect((far.children[0] as THREE.Mesh).geometry).toBe(geometry[2])
    const requests = readShadowCacheStats().requests
    camera.position.z = 400
    camera.updateMatrixWorld()
    expect(syncLinkedLevels(state, camera, 720)).toBe(false)
    await Promise.resolve()
    expect((near.children[0] as THREE.Mesh).geometry).toBe(geometry[2])
    expect(readShadowCacheStats().requests).toBe(requests)
    useViewer.getState().bumpGeometryRevision()
    syncLinkedLevels(state, camera, 720)
    expect(get(setup.link1Obj)).toBe(near)
    expect(get(setup.link2Obj)).toBe(far)
  } finally {
    now.mockRestore()
    sceneRegistry.clear()
    syncLinkedLevels(state, camera, 720)
    linkedVisualSources.delete(holder)
    for (const g of geometry) g.dispose()
    material.dispose()
  }
})

test('ignores global geometryRevision bumps and unrelated registry mutations while still rebuilding on in-place prototype geometry edits', () => {
  const setup = setupLinkedTower()
  const syncState = createLinkedLevelSyncState()
  const camera = new THREE.PerspectiveCamera()
  camera.position.set(0, 10, 30)
  camera.updateMatrixWorld(true)

  expect(syncLinkedLevels(syncState, camera)).toBe(true)
  const revAfterInitial = getLinkedProxyRevision()
  const proxy1 = setup.link1Obj.getObjectByName('linked-level-proxy') as THREE.Group
  const struct1 = proxy1.getObjectByName('linked-level-structure') as THREE.Group
  const wallProxyBefore = struct1.children[0]
  const batchedBefore = struct1.children[2] as THREE.BatchedMesh & {
    _indirectTexture: THREE.Texture | null
  }
  const indirectBefore = batchedBefore._indirectTexture

  // Unrelated global revisions and registry additions must not rebuild linked proxies.
  useViewer.getState().bumpGeometryRevision()
  const unrelatedObj = new THREE.Mesh()
  sceneRegistry.nodes.set('item_unrelated', unrelatedObj)
  sceneRegistry.byType.item!.add('item_unrelated')
  expect(syncLinkedLevels(syncState, camera)).toBe(false)
  expect(getLinkedProxyRevision()).toBe(revAfterInitial)
  expect(struct1.children[0]).toBe(wallProxyBefore)
  expect(
    (struct1.children[2] as THREE.BatchedMesh & { _indirectTexture: THREE.Texture | null })
      ._indirectTexture,
  ).toBe(indirectBefore)

  sceneRegistry.nodes.delete('item_unrelated')
  sceneRegistry.byType.item!.delete('item_unrelated')
  expect(syncLinkedLevels(syncState, camera)).toBe(false)
  expect(getLinkedProxyRevision()).toBe(revAfterInitial)

  // In-place buffer mutations on the prototype still trigger a linked proxy rebuild.
  setup.wallGeo.attributes.position!.needsUpdate = true
  expect(syncLinkedLevels(syncState, camera)).toBe(true)
  expect(getLinkedProxyRevision()).toBe(revAfterInitial + 1)
})

test('an idle linked prototype skips the matrix walk and notices UV and instance matrix writes', () => {
  const { protoObj, wallGeo, instMesh, link1Obj } = setupLinkedTower()
  const state = createLinkedLevelSyncState()
  let walks = 0
  const update = protoObj.updateWorldMatrix.bind(protoObj)
  protoObj.updateWorldMatrix = (parents, children, force) => {
    if (children) walks++
    update(parents, children, force)
  }
  expect(syncLinkedLevels(state)).toBe(true)
  expect(syncLinkedLevels(state)).toBe(false)
  useScene.setState({ nodes: { ...useScene.getState().nodes } })
  expect(syncLinkedLevels(state)).toBe(false)
  expect(walks).toBe(1)
  wallGeo.attributes.uv!.needsUpdate = true
  expect(syncLinkedLevels(state)).toBe(true)
  instMesh.setMatrixAt(0, new THREE.Matrix4().makeTranslation(3, 5, 7))
  instMesh.instanceMatrix.needsUpdate = true
  expect(syncLinkedLevels(state)).toBe(true)
  const copy = link1Obj
    .getObjectByName('linked-level-structure')!
    .children.find((o) => (o as THREE.InstancedMesh).isInstancedMesh) as THREE.InstancedMesh
  const transform = new THREE.Matrix4()
  copy.getMatrixAt(0, transform)
  expect(transform.elements.slice(12, 15)).toEqual([3, 5, 7])
})

test('visibility-only edits refresh each linked indirect list even when the source draws first', () => {
  const { batchedMesh: source, link1Obj, link2Obj } = setupLinkedTower()
  source.sortObjects = source.perObjectFrustumCulled = false
  source.addInstance(source.getGeometryIdAt(0))
  const state = createLinkedLevelSyncState()
  syncLinkedLevels(state)
  const copies = [link1Obj, link2Obj].map(
    (root) => root.getObjectByName('linked-level-structure')!.children[2] as THREE.BatchedMesh,
  )
  const cameras = [
    new THREE.OrthographicCamera(-20, 20, 20, -20, 0.1, 100),
    new THREE.PerspectiveCamera(70, 1, 0.1, 100),
  ]
  for (const [i, camera] of cameras.entries()) {
    camera.position.set(i * 5, 4, 25)
    camera.lookAt(0, 4, 0)
    camera.updateMatrixWorld()
  }
  // Exercise the same r187 list builder as Batch.js on the WebGPU backend. The source
  // consumes its dirty flag before either linked floor is asked to draw.
  function draw(batch: THREE.BatchedMesh, camera: THREE.Camera) {
    const gpu = batch as THREE.BatchedMesh & {
      _updateDrawParameters(
        camera: THREE.Camera,
        geometry: THREE.BufferGeometry,
        material: THREE.Material,
        format: string,
      ): void
      _indirectTexture: { image: { data: Uint32Array } }
      _multiDrawCount: number
      _mergedDrawInstanceCounts: Int32Array
    }
    gpu._updateDrawParameters(camera, batch.geometry, batch.material, 'merged')
    expect(gpu._mergedDrawInstanceCounts[0]).toBe(gpu._multiDrawCount)
    return [...gpu._indirectTexture.image.data.slice(0, gpu._multiDrawCount)]
  }
  for (const visible of [true, false, true]) {
    source.setVisibleAt(0, visible)
    expect(syncLinkedLevels(state)).toBe(false)
    for (const camera of cameras)
      for (const mesh of [source, ...copies])
        expect(draw(mesh, camera)).toEqual(visible ? [0, 1] : [1])
  }
})

test('resident linked templates replace only admitted copies, maintain level visibility and detach atomically', () => {
  const { buildingObj, link1, link2, link1Obj, link2Obj, wallGeo, wallMat, protoObj, batchedMesh } =
    setupLinkedTower()
  const state = createLinkedLevelSyncState(true)
  const glass = new THREE.Mesh(
    new THREE.BoxGeometry(),
    new THREE.MeshStandardMaterial({ transparent: true }),
  )
  protoObj.add(glass)
  const resident = () =>
    buildingObj.children.filter((child) => child.userData.linkedTemplate) as THREE.BatchedMesh[]
  const wall = () => resident().find((batch) => batch.material === wallMat)!
  const local = (level: THREE.Object3D) =>
    level.getObjectByName('linked-level-structure')!.children as THREE.Mesh[]
  try {
    expect(syncLinkedLevels(state)).toBe(true)
    expect(resident()).toHaveLength(3)
    const first = wall()
    expect(first.instanceCount).toBe(2)
    expect(first.geometry.attributes.position!.count).toBe(wallGeo.attributes.position!.count)
    for (const level of [link1Obj, link2Obj]) {
      expect(local(level).map((mesh) => mesh.material)).toEqual([
        batchedMesh.material,
        glass.material,
      ])
    }
    expect(syncLinkedLevels(state)).toBe(false)
    link1Obj.visible = false
    expect(syncLinkedLevels(state)).toBe(true)
    expect(wall()).toBe(first)
    expect([first.getVisibleAt(0), first.getVisibleAt(1)]).toEqual([false, true])
    link1Obj.visible = true
    syncLinkedLevels(state)
    expect(first.getVisibleAt(0)).toBe(true)
    const before = new THREE.Matrix4().multiplyMatrices(
      link2Obj.getObjectByName('linked-level-proxy')!.matrixWorld,
      protoObj.children[0]!.matrix,
    )
    buildingObj.updateMatrixWorld(true)
    const placed = first.getMatrixAt(1, new THREE.Matrix4()).premultiply(first.matrixWorld)
    for (let i = 0; i < 16; i++) expect(placed.elements[i]).toBeCloseTo(before.elements[i]!, 5)
    let disposals = 0
    first.geometry.addEventListener('dispose', () => disposals++)
    useScene.setState({
      nodes: {
        ...useScene.getState().nodes,
        [link1.id]: { ...link1, instanceOf: undefined },
      } as never,
    })
    expect(syncLinkedLevels(state)).toBe(true)
    expect(disposals).toBe(1)
    expect(link1Obj.getObjectByName('linked-level-proxy')).toBeUndefined()
    expect(wall().instanceCount).toBe(1)
    expect(
      [...state.published.values()][0]!.patch.records.every(
        (record) => record.levelId === link2.id,
      ),
    ).toBe(true)
    wallMat.transparent = true
    expect(syncLinkedLevels(state)).toBe(true)
    expect(wall()).toBeUndefined()
    expect(local(link2Obj).filter((mesh) => mesh.material === wallMat)).toHaveLength(1)
    wallMat.transparent = false
    syncLinkedLevels(state)
    expect(wall().instanceCount).toBe(1)
    state.templates = false
    syncLinkedLevels(state)
    expect(resident()).toHaveLength(0)
    expect(local(link2Obj).filter((mesh) => mesh.material === wallMat)).toHaveLength(1)
  } finally {
    sceneRegistry.clear()
    syncLinkedLevels(state)
    glass.geometry.dispose()
    glass.material.dispose()
  }
})

test('compiled page visibility flows to both linked floors without repacking, and paint switches owners once', () => {
  const { buildingObj, proto, link1Obj, link2Obj, link1, link2 } = setupLinkedTower()
  const compiler = new RenderCompiler(new THREE.Group())
  const revision = { epoch: 'linked', sequence: 1 }
  // The compiler now emits InstancedMesh for one repeated shape. Include a
  // second repeated shape on the same page to exercise independent batch slots.
  const box = new THREE.BoxGeometry()
  const panel = new THREE.BoxGeometry(1, 1, 1, 2, 1, 1)
  const material = new THREE.MeshStandardMaterial()
  const paint = new THREE.MeshStandardMaterial({ color: 0xabcdef })
  const state = createLinkedLevelSyncState(true)
  const unregister = registerCompiledFrameSync({
    sync: () => {},
    settle: async () => {},
    pending: () => 0,
    storeyGroup: (id) => compiler.storeys.get(id),
  })
  try {
    compiler.expectRevision(revision)
    compiler.apply({
      revision,
      upsert: [box, box, panel, panel].map((geometry, id) => ({
        key: `p${id}`,
        address: `element_table#${id}`,
        nodeId: 'element_table',
        storeyId: proto.id,
        geometryHash: geometry === box ? 'box' : 'panel',
        material,
        matrix: new THREE.Matrix4().makeTranslation(id * 2, 0, 0),
        part: {
          partId: 'panel',
          materialSlot: 'paint',
          positions: geometry.attributes.position!.array as Float32Array,
          normals: geometry.attributes.normal!.array as Float32Array,
          indices: geometry.index!.array as Uint16Array,
          bounds: [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5] as const,
        },
      })),
    })
    const source = [...compiler.pages.values()][0]!.mesh as THREE.BatchedMesh
    expect(source).toBeInstanceOf(THREE.BatchedMesh)
    expect(source.instanceCount).toBe(4)
    const resident = () =>
      buildingObj.children.find(
        (o) =>
          o.userData.linkedTemplate &&
          (o as THREE.Mesh).material === material &&
          (o as THREE.Mesh).geometry.index?.count === box.index!.count,
      ) as THREE.BatchedMesh
    const visible = () => [0, 1, 2, 3].map((i) => resident().getVisibleAt(i))
    syncLinkedLevels(state)
    const first = resident()
    expect(first.instanceCount).toBe(4)
    expect(visible()).toEqual([true, true, true, true])
    source.setVisibleAt(1, false)
    expect(syncLinkedLevels(state)).toBe(true)
    expect(resident()).toBe(first)
    expect(visible()).toEqual([true, false, true, false])
    expect(syncLinkedLevels(state)).toBe(false)
    link1Obj.visible = false
    source.setVisibleAt(1, true)
    syncLinkedLevels(state)
    expect(visible()).toEqual([false, false, true, true])
    link1Obj.visible = true
    compiler.setOverride('element_table#0', paint)
    syncLinkedLevels(state)
    expect(visible()).toEqual([false, true, false, true])
    const painted = (level: THREE.Object3D) =>
      level
        .getObjectByName('linked-level-structure')!
        .children.filter((o) => (o as THREE.Mesh).material === paint)
    for (const level of [link1Obj, link2Obj]) expect(painted(level)).toHaveLength(1)
    compiler.setOverride('element_table#0', null)
    syncLinkedLevels(state)
    expect(visible()).toEqual([true, true, true, true])
    for (const level of [link1Obj, link2Obj]) expect(painted(level)).toHaveLength(0)

    state.privateParts = new Map([[link1.id, new Set(['p0'])]])
    syncLinkedLevels(state)
    expect(resident().instanceCount).toBe(3)
    const patch = [...state.published.values()][0]!.patch
    expect(
      patch.records.filter((record) => record.part.key === 'p0').map((r) => r.levelId),
    ).toEqual([link2.id])
    expect(
      patch.records.filter((record) => record.part.key === 'p1').map((r) => r.levelId),
    ).toEqual([link1.id, link2.id])
    expect(source.getVisibleAt(0)).toBe(true)
    state.privateParts = undefined
    syncLinkedLevels(state)
    expect(resident().instanceCount).toBe(4)
  } finally {
    unregister()
    sceneRegistry.clear()
    syncLinkedLevels(state)
    compiler.clear()
    box.dispose()
    panel.dispose()
    material.dispose()
    paint.dispose()
  }
})

test('pooled furniture uses physical bounds when the room is far from the level origin', () => {
  const { buildingObj, chairMesh, chairMat, link1Obj } = setupLinkedTower()
  const state = createLinkedLevelSyncState(true)
  chairMesh.position.x = 250
  const camera = new THREE.PerspectiveCamera()
  try {
    syncLinkedLevels(state)
    camera.position
      .copy(chairMesh.position)
      .applyMatrix4(link1Obj.getObjectByName('linked-level-proxy')!.matrixWorld)
    syncLinkedLevels(state, camera)
    const batch = buildingObj.children.find(
      (o) => o.userData.linkedTemplate && (o as THREE.Mesh).material === chairMat,
    ) as THREE.BatchedMesh
    expect(batch.getVisibleAt(0)).toBe(true)
    expect(batch.getVisibleAt(1)).toBe(false)
  } finally {
    sceneRegistry.clear()
    syncLinkedLevels(state)
  }
})

test('linked Orbit hides only enclosed small furnishings, including compiler pages, and probes temporarily reopen pooled instances', () => {
  const { proto, buildingObj, chairMat, protoObj, link1Obj } = setupLinkedTower()
  const zone = ZoneNode.parse({
    id: 'zone_suite',
    name: 'Suite',
    parentId: proto.id,
    enclosureStatus: 'enclosed',
    polygon: [
      [-5, -5],
      [5, -5],
      [5, 5],
      [-5, 5],
    ],
  })
  const chair = useScene.getState().nodes['item_chair'] as ItemNode
  const shell = ItemNode.parse({
    ...chair,
    id: 'item_shell',
    asset: { ...chair.asset, category: 'structure' },
  })
  const facade = new THREE.Mesh(new THREE.BoxGeometry(1, 3, 1), new THREE.MeshBasicMaterial())
  facade.userData.nodeId = shell.id
  protoObj.add(facade)
  const page = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.8, 0.5), new THREE.MeshBasicMaterial())
  page.userData = { compilerPage: true, nodeIds: [chair.id] }
  protoObj.add(page)
  useScene.setState({
    nodes: {
      ...useScene.getState().nodes,
      [zone.id]: zone,
      [shell.id]: shell,
      [proto.id]: { ...proto, children: [...proto.children, zone.id, shell.id] },
    },
  })
  useViewer.setState({
    levelMode: 'stacked',
    wallMode: 'up',
    hideLevelsAboveSelection: false,
    walkthroughMode: false,
    isolatedZoneId: null,
  })
  const state = createLinkedLevelSyncState(true)
  const camera = new THREE.PerspectiveCamera(46, 1.8, 0.1, 750)
  camera.position.set(0, 4, 215)
  const tick = () => syncLinkedLevels(state, camera)
  const scene = new THREE.Scene()
  scene.add(buildingObj)
  const index = new LayerPassIndex(scene, [SCENE_LAYER])
  try {
    tick()
    const group = link1Obj.getObjectByName('linked-level-furniture')!
    expect(group.visible).toBe(false)
    expect(group.children.some((mesh) => (mesh as THREE.Mesh).material === page.material)).toBe(
      true,
    )
    const batch = (material: THREE.Material) =>
      buildingObj.children.find(
        (o) => o.userData.linkedTemplate && (o as THREE.Mesh).material === material,
      ) as THREE.BatchedMesh
    const seats = batch(chairMat)
    expect(seats.getVisibleAt(0)).toBe(false)
    expect(batch(facade.material).getVisibleAt(0)).toBe(true)
    const revision = getLinkedProxyRevision()
    const shadows = readShadowCacheStats().requests
    const layout = getLayoutRevision()
    for (let i = 0; i < 10; i++) expect(tick()).toBe(false)
    expect(() =>
      withDistanceCullSuspended(() => {
        expect(group.visible).toBe(true)
        expect(seats.getVisibleAt(0)).toBe(true)
        throw new Error('probe')
      }),
    ).toThrow('probe')
    expect(group.visible).toBe(false)
    expect(seats.getVisibleAt(0)).toBe(false)
    expect(getLayoutRevision()).toBe(layout)
    expect(getLinkedProxyRevision()).toBe(revision)
    expect(readShadowCacheStats().requests).toBe(shadows)
    camera.zoom = 6
    camera.updateProjectionMatrix()
    tick()
    expect(seats.getVisibleAt(0)).toBe(true)
    camera.zoom = 1
    camera.updateProjectionMatrix()
    tick()
    expect(seats.getVisibleAt(0)).toBe(false)
    const outside = daylightUniforms.cameraOutside.value
    try {
      daylightUniforms.cameraOutside.value = 0
      tick()
      expect(seats.getVisibleAt(0)).toBe(true)
    } finally {
      daylightUniforms.cameraOutside.value = outside
    }
    tick()
    expect(seats.getVisibleAt(0)).toBe(false)
    useViewer.setState({ walkthroughMode: true, walkthroughMovement: 'drone' })
    tick()
    expect(seats.getVisibleAt(0)).toBe(true)
    useViewer.setState({ walkthroughMode: false })
    tick()
    expect(seats.getVisibleAt(0)).toBe(false)
    camera.position.z = 15
    tick()
    expect(seats.getVisibleAt(0)).toBe(true)
    expect(getLinkedProxyRevision()).toBe(revision)
    expect(readShadowCacheStats().requests).toBe(shadows)
  } finally {
    index.dispose()
    sceneRegistry.clear()
    tick()
    page.geometry.dispose()
    page.material.dispose()
    facade.geometry.dispose()
    facade.material.dispose()
  }
})

test('a linked placement edit only updates transforms, a geometry edit keeps sibling buffers and hidden gates', () => {
  const { buildingObj, wallMesh, wallGeo, wallMat, chairMat, link1Obj } = setupLinkedTower()
  const state = createLinkedLevelSyncState(true)
  const find = (mat: THREE.Material) =>
    buildingObj.children.find(
      (o) => o.userData.linkedTemplate && (o as THREE.BatchedMesh).material === mat,
    ) as THREE.BatchedMesh
  try {
    syncLinkedLevels(state)
    const chair = find(chairMat)
    const wall = find(wallMat)
    const pose = wall.getMatrixAt(1, new THREE.Matrix4())
    link1Obj.visible = false
    wallMesh.position.x += 2
    expect(syncLinkedLevels(state)).toBe(true)
    expect(find(wallMat)).toBe(wall)
    expect(find(chairMat)).toBe(chair)
    expect(wall.getMatrixAt(1, new THREE.Matrix4()).equals(pose)).toBe(false)
    expect(wall.getVisibleAt(0)).toBe(false)
    wallGeo.scale(0.75, 1, 1)
    expect(syncLinkedLevels(state)).toBe(true)
    expect(find(wallMat)).not.toBe(wall)
    expect(find(chairMat)).toBe(chair)
    expect(chair.getVisibleAt(0)).toBe(false)
    expect(chair.getVisibleAt(1)).toBe(true)
  } finally {
    sceneRegistry.clear()
    syncLinkedLevels(state)
  }
})

test('linked lamps draw only live indices and switch through the same buffer without a new generation', () => {
  const { protoObj, buildingObj } = setupLinkedTower()
  const geometry = new THREE.BoxGeometry()
  const live = geometry.index!.count
  const indices = new Uint32Array(2 * live)
  indices.set(geometry.index!.array)
  geometry.setIndex(new THREE.BufferAttribute(indices, 1))
  geometry.setDrawRange(0, live)
  const switches = new THREE.BufferAttribute(
    new Float32Array(geometry.getAttribute('position').count * 4),
    4,
  )
  geometry.setAttribute(RenderCompiler.emitterAttribute, switches)
  const material = new THREE.MeshStandardMaterial({ emissive: 0xffddaa })
  const page = new THREE.Mesh(geometry, material)
  page.userData.nodeBatch = true
  protoObj.add(page)
  const state = createLinkedLevelSyncState(true)
  let disposed = 0
  geometry.addEventListener('dispose', () => disposed++)
  try {
    expect(syncLinkedLevels(state)).toBe(true)
    const linked = buildingObj.children.find(
      (o) => o.userData.linkedTemplate && (o as THREE.BatchedMesh).material === material,
    ) as THREE.BatchedMesh
    expect(linked.geometry).toBe(geometry)
    expect(linked.getGeometryRangeAt(0).count).toBe(live)
    switches.setW(1, 1)
    switches.needsUpdate = true
    expect(syncLinkedLevels(state)).toBe(false)
    expect(linked.geometry.getAttribute(RenderCompiler.emitterAttribute).getW(1)).toBe(1)
    state.templates = false
    syncLinkedLevels(state)
    expect(disposed).toBe(0)
  } finally {
    sceneRegistry.clear()
    syncLinkedLevels(state)
    geometry.dispose()
    material.dispose()
  }
})

test('different static prototype shapes bake once across rooms and mirrored floors, retaining face owners and private edits', () => {
  const { buildingObj, protoObj, link1Obj, link1, link2 } = setupLinkedTower()
  const state = createLinkedLevelSyncState(true)
  const material = new THREE.MeshStandardMaterial()
  const panels = [1, 2, 3].map((width) => {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(width, 1, 1), material)
    mesh.position.x = width * 5
    if (width === 2) mesh.scale.x = -1
    mesh.userData.nodeId = `panel-${width}`
    mesh.userData.roomId = `room-${width}`
    protoObj.add(mesh)
    return mesh
  })
  const resident = () =>
    buildingObj.children.filter(
      (child) => child.userData.linkedTemplate && (child as THREE.Mesh).material === material,
    ) as THREE.BatchedMesh[]
  const tick = () => syncLinkedLevels(state)
  try {
    tick()
    buildingObj.updateMatrixWorld(true)
    expect(resident()).toHaveLength(1)
    const [page] = resident()
    expect(page!.instanceCount).toBe(2)
    expect(page!.geometry.index!.count).toBe(108)
    const proxy = link1Obj.getObjectByName('linked-level-proxy')!
    for (const panel of panels) {
      const origin = new THREE.Vector3(panel.position.x, 0, 3).applyMatrix4(proxy.matrixWorld)
      const direction = new THREE.Vector3(0, 0, -1).transformDirection(proxy.matrixWorld)
      const [hit] = new THREE.Raycaster(origin, direction).intersectObject(page!)
      expect(hit).toMatchObject({ semantic: { nodeId: panel.userData.nodeId, levelId: link1.id } })
      expect(hit!.distance).toBeCloseTo(2.5)
    }
    const shadows = readShadowCacheStats().requests
    link1Obj.visible = false
    tick()
    expect(page!.getVisibleAt(0)).toBe(false)
    link1Obj.visible = true
    tick()
    expect(readShadowCacheStats().requests).toBe(shadows)
    panels[1]!.position.y++
    tick()
    expect(readShadowCacheStats().requests).toBeGreaterThan(shadows)
    state.privateParts = new Map([[link1.id, new Set([`${panels[1]!.uuid}/material/0`])]])
    tick()
    const { records } = [...state.published.values()][0]!.patch
    expect(
      records
        .filter((r) => r.part.ranges.some((v) => v.nodeId === 'panel-2'))
        .map((r) => r.levelId),
    ).toEqual([link2.id])
    state.privateParts = undefined
    tick()
    expect(resident()).toHaveLength(1)
  } finally {
    sceneRegistry.clear()
    tick()
    for (const mesh of panels) mesh.geometry.dispose()
    material.dispose()
  }
})

test('cutaway keeps the linked generation resident and lifts only local copies for a synchronous capture', () => {
  const { protoObj, link1Obj, link2Obj, buildingObj } = setupLinkedTower()
  const state = createLinkedLevelSyncState(true)
  const shape = new THREE.BoxGeometry(1, 2, 3, 24, 24, 24)
  const paint = new THREE.MeshStandardMaterial()
  const original = new THREE.Mesh(shape, paint)
  original.castShadow = true
  protoObj.add(original)
  let disposals = 0
  shape.addEventListener('dispose', () => disposals++)
  const levels = [link1Obj, link2Obj]
  const batch = () =>
    buildingObj.children.find(
      (o) => o.userData.linkedTemplate && (o as THREE.Mesh).material === paint,
    ) as THREE.BatchedMesh
  const cut = (on: boolean) => {
    for (const level of levels) {
      if (on) {
        applyShadowOnly(level)
        shadowOnlyLevels.add(level)
      } else {
        clearShadowOnly(level)
        shadowOnlyLevels.delete(level)
      }
    }
    useViewer.setState({ walkthroughMode: !on, hideLevelsAboveSelection: on })
    syncLinkedLevels(state)
  }
  try {
    cut(true)
    const first = batch()
    const epoch = state.epoch
    expect(first.geometry).toBe(shape)
    expect([first.getVisibleAt(0), first.getVisibleAt(1)]).toEqual([false, false])
    const local = link1Obj.getObjectByProperty('geometry', shape)!
    expect(local.layers.isEnabled(SHADOW_ONLY_LAYER)).toBe(true)
    const restore = temporarilyShowShadowOnly(link1Obj)
    try {
      expect(local.layers.isEnabled(SCENE_LAYER)).toBe(true)
      expect(first.getVisibleAt(0)).toBe(false)
    } finally {
      restore()
    }
    for (const on of [false, true, false]) {
      cut(on)
      expect(batch()).toBe(first)
      expect(state.epoch).toBe(epoch)
      expect([first.getVisibleAt(0), first.getVisibleAt(1)]).toEqual([!on, !on])
      expect(!!link1Obj.getObjectByProperty('geometry', shape)).toBe(on)
    }
    sceneRegistry.clear()
    syncLinkedLevels(state)
    expect(disposals).toBe(0)
  } finally {
    for (const level of levels) shadowOnlyLevels.delete(level)
    sceneRegistry.clear()
    syncLinkedLevels(state)
    shape.dispose()
    paint.dispose()
  }
})

test('small repeated mullions join compatible trim while dense instancing stays independent', () => {
  const { instMesh, protoObj, buildingObj } = setupLinkedTower()
  const state = createLinkedLevelSyncState(true)
  const material = instMesh.material
  const trim = new THREE.Mesh(new THREE.BoxGeometry(2, 0.1, 0.2), material)
  const dense = new THREE.InstancedMesh(new THREE.BoxGeometry(0.2, 0.2, 0.3), material, 6)
  protoObj.add(trim, dense)
  const pools = () =>
    buildingObj.children.filter(
      (o) => o.userData.linkedTemplate && (o as THREE.Mesh).material === material,
    ) as THREE.BatchedMesh[]
  try {
    syncLinkedLevels(state)
    expect(pools()).toHaveLength(2)
    const merged = pools().find((mesh) => mesh.instanceCount === 2)!
    expect(merged.geometry.index!.count).toBe(3 * 36)
    expect(pools().find((mesh) => mesh.instanceCount === 12)!.geometry).toBe(dense.geometry)
    expect(
      [...state.published.values()][0]!.patch.parts
        .find((p) => p.ranges.length === 3)!
        .ranges.map((r) => r.start),
    ).toEqual([0, 36, 72])
    // An extra sorted draw leaves the opaque page untouched.
    const other = new THREE.Mesh(trim.geometry, new THREE.MeshBasicMaterial({ transparent: true }))
    protoObj.add(other)
    syncLinkedLevels(state)
    expect(pools().find((mesh) => mesh.instanceCount === 2)).toBe(merged)
    other.removeFromParent()
    other.material.dispose()
    const replacement = trim.geometry.getAttribute('position').clone()
    trim.geometry.setAttribute('position', replacement)
    syncLinkedLevels(state)
    const refreshed = pools().find((mesh) => mesh.instanceCount === 2)
    expect(refreshed).not.toBe(merged)
    instMesh.setMatrixAt(1, new THREE.Matrix4().makeTranslation(17, 2, 0))
    instMesh.instanceMatrix.needsUpdate = true
    syncLinkedLevels(state)
    expect(pools().find((mesh) => mesh.instanceCount === 2)).not.toBe(refreshed)
  } finally {
    sceneRegistry.clear()
    syncLinkedLevels(state)
    trim.geometry.dispose()
    dense.geometry.dispose()
    dense.dispose()
  }
})

test('linked hinged doors pool rigid panels and hardware, keep picks through motion and omit invisible hitboxes', () => {
  const { proto, protoObj, buildingObj, link1, link1Obj, link2Obj } = setupLinkedTower()
  const door = DoorNode.parse({ id: 'door_hinged', parentId: 'wall_proto', position: [5, 1.1, 0] })
  useScene.setState({
    nodes: {
      ...useScene.getState().nodes,
      [door.id]: door,
      wall_proto: WallNode.parse({
        ...useScene.getState().nodes.wall_proto,
        parentId: proto.id,
        children: [door.id],
      }),
    },
  })
  useScene.setState({ dirtyNodes: new Set() })
  const root = buildDoorPreviewMesh(door)
  root.userData.nodeId = door.id
  root.castShadow = true
  protoObj.add(root)
  const hinge = root.children.find((c) => c.userData.pascalSwingLeaf)!
  const panel = hinge.children.find((c) => c.userData.slotId === 'panel') as THREE.Mesh
  const state = createLinkedLevelSyncState(true)
  const tick = () => syncLinkedLevels(state)
  const pool = () =>
    buildingObj.children.find(
      (o) => o.userData.linkedTemplate && (o as THREE.Mesh).material === panel.material,
    ) as THREE.BatchedMesh
  const checkHit = () => {
    buildingObj.updateMatrixWorld(true)
    const matrix = new THREE.Matrix4().multiplyMatrices(
      link1Obj.getObjectByName('linked-level-proxy')!.matrixWorld,
      panel.matrixWorld,
    )
    const eye = new THREE.Vector3(0.35, 0, 1).applyMatrix4(matrix)
    const ray = new THREE.Raycaster(eye, new THREE.Vector3(0, 0, -1).transformDirection(matrix))
    expect(ray.intersectObject(pool())[0]).toMatchObject({
      semantic: { levelId: link1.id, nodeId: door.id, partId: panel.userData.partId },
    })
  }
  try {
    tick()
    const first = pool()
    expect(first.instanceCount).toBe(2)
    for (const link of [link1Obj, link2Obj]) {
      const locals = link.getObjectByName('linked-level-structure')!.children as THREE.Mesh[]
      expect(
        locals.some(
          (m) =>
            m.material === root.material ||
            hinge.children.some((c) => (c as THREE.Mesh).material === m.material),
        ),
      ).toBe(false)
    }
    expect(root.castShadow).toBe(true)
    checkHit()
    hinge.rotation.y = -Math.PI / 2
    expect(tick()).toBe(true)
    expect(pool()).toBe(first)
    checkHit()
    expect(tick()).toBe(false)
    const helper = new THREE.Mesh(
      new THREE.BoxGeometry(),
      new THREE.MeshBasicMaterial({ visible: false }),
    )
    helper.castShadow = true
    protoObj.add(helper)
    tick()
    const hasHelper = () =>
      buildingObj.children.some((m) => (m as THREE.Mesh).material === helper.material)
    expect(hasHelper()).toBe(false)
    helper.material.visible = true
    tick()
    expect(hasHelper()).toBe(true)
    helper.material.visible = false
    tick()
    expect(hasHelper()).toBe(false)
    helper.geometry.dispose()
    helper.material.dispose()
  } finally {
    sceneRegistry.clear()
    tick()
    root.geometry.dispose()
  }
})

test('owned native batches and grouped instances retain independent physical slots and face addresses', () => {
  const { buildingObj, protoObj, batchedMesh: unused } = setupLinkedTower()
  protoObj.remove(unused)
  const state = createLinkedLevelSyncState(true)
  const shape = new THREE.BoxGeometry()
  const materials = [new THREE.MeshStandardMaterial(), new THREE.MeshStandardMaterial()]
  const native = new THREE.BatchedMesh(2, 48, 72, new THREE.MeshStandardMaterial())
  native.userData.nodeId = 'wall_proto'
  const first = native.addGeometry(shape)
  const secondShape = new THREE.BoxGeometry(1, 2, 1)
  const second = native.addGeometry(secondShape)
  native.addInstance(first)
  const grouped = new THREE.InstancedMesh(shape, materials, 2)
  shape.clearGroups()
  shape.addGroup(0, 18, 0)
  shape.addGroup(18, 18, 1)
  grouped.userData.nodeBatch = true
  grouped.userData.instanceOwners = [0, 1].map((i) => ({
    nodeId: 'wall_proto',
    address: `strip${i}`,
    partId: 'trim',
  }))
  protoObj.add(native, grouped)
  const pool = (material: THREE.Material) =>
    buildingObj.children.find(
      (m) => m.userData.linkedTemplate && (m as THREE.Mesh).material === material,
    ) as THREE.BatchedMesh
  const tick = () => syncLinkedLevels(state)
  try {
    tick()
    const original = pool(native.material as THREE.Material)
    expect(original.instanceCount).toBe(2)
    for (const material of materials) {
      const page = pool(material)
      expect(page.instanceCount).toBe(4)
      expect(page.geometry.index?.count).toBe(18)
    }
    const records = [...state.published.values()][0]!.patch.records
    expect(
      records.some((r) =>
        r.part.ranges.some((x) => x.address === 'strip1' && x.sourceStart === 18),
      ),
    ).toBe(true)
    native.setVisibleAt(0, false)
    tick()
    expect([original.getVisibleAt(0), original.getVisibleAt(1)]).toEqual([false, false])
    native.setGeometryIdAt(0, second)
    tick()
    const replacement = pool(native.material as THREE.Material)
    expect(replacement).not.toBe(original)
    expect(replacement.getVisibleAt(0)).toBe(false)
    native.setVisibleAt(0, true)
    tick()
    expect(replacement.getVisibleAt(1)).toBe(true)
  } finally {
    sceneRegistry.clear()
    tick()
    native.dispose()
    secondShape.dispose()
    grouped.dispose()
    shape.dispose()
    for (const material of materials) material.dispose()
  }
})

test.each([true, false])(
  'linked duplex gates are per occurrence and shadow neutral (templates %s)',
  (templates) => {
    const { proto, protoObj, link1Obj, link2Obj, chairMesh, buildingObj, chairMat } =
      setupLinkedTower()
    const slab = SlabNode.parse({
      id: 'slab_sky',
      parentId: proto.id,
      polygon: [
        [-5, -5],
        [5, -5],
        [5, 5],
        [-5, 5],
      ],
      elevation: 0.05,
      thickness: 0.25,
    })
    const floor = new THREE.Mesh(
      new THREE.BoxGeometry(10, 0.25, 10),
      new THREE.MeshStandardMaterial(),
    )
    floor.position.y = -0.075
    floor.userData.nodeId = slab.id
    protoObj.add(floor)
    sceneRegistry.nodes.set(slab.id, floor)
    link1Obj.position.y = 14
    link2Obj.position.y = 193
    chairMesh.position.set(0, 7.75, 0)
    const nodes = {
      ...useScene.getState().nodes,
      [slab.id]: slab,
      [proto.id]: { ...proto, height: 7, name: 'Skyview', children: [...proto.children, slab.id] },
    }
    useScene.setState({ nodes })
    useViewer.setState({
      walkthroughMode: true,
      walkthroughMovement: 'walk',
      levelMode: 'stacked',
      wallMode: 'up',
      hideLevelsAboveSelection: false,
      isolatedZoneId: null,
      hoveredId: null,
    })
    const state = createLinkedLevelSyncState(templates)
    const camera = new THREE.PerspectiveCamera()
    const tick = () => syncLinkedLevels(state, camera, 720)
    const visible = () => {
      if (!templates)
        return [link1Obj, link2Obj].filter(
          (l) => l.getObjectByName('linked-level-furniture')!.visible,
        ).length
      const pooled = buildingObj.children.filter(
        (o) => o.userData.linkedTemplate && (o as THREE.Mesh).material === chairMat,
      ) as THREE.BatchedMesh[]
      expect(pooled.length).toBeGreaterThan(0)
      return pooled
        .flatMap((m) => Array.from({ length: m.instanceCount }, (_, i) => m.getVisibleAt(i)))
        .filter(Boolean).length
    }
    try {
      camera.position.set(0, 1.6, 0)
      camera.lookAt(0, 100, 0)
      tick()
      expect(visible()).toBe(0)
      const requests = readShadowCacheStats().requests
      withDistanceCullSuspended(() => expect(visible()).toBe(2))
      camera.position.y = 14
      tick()
      expect(visible()).toBe(1)
      camera.position.y = 1.6
      tick()
      expect(visible()).toBe(0)
      useViewer.setState({ walkthroughMode: false })
      daylightUniforms.cameraOutside.value = 1
      tick()
      expect(visible()).toBe(2)
      expect(readShadowCacheStats().requests).toBe(requests)
      useViewer.setState({ walkthroughMode: true })
      useScene.setState({
        nodes: {
          ...nodes,
          [slab.id]: {
            ...slab,
            holes: [
              [
                [-1, -1],
                [1, -1],
                [1, 1],
                [-1, 1],
              ],
            ],
          },
        },
      })
      tick()
      expect(visible()).toBe(2)
    } finally {
      sceneRegistry.clear()
      tick()
      floor.geometry.dispose()
      floor.material.dispose()
    }
  },
)

test('stationary sync skips prototype and placement walks until a live input changes', () => {
  const { buildingObj, link1Obj, link1, wallMesh, wallMat, wallGeo } = setupLinkedTower()
  const scene = new THREE.Scene().add(buildingObj)
  const index = new LayerPassIndex(scene, [SCENE_LAYER])
  const camera = new THREE.PerspectiveCamera()
  camera.position.set(0, 4, 180)
  useViewer.setState({
    wallMode: 'up',
    levelMode: 'stacked',
    walkthroughMode: false,
    hideLevelsAboveSelection: false,
    isolatedZoneId: null,
  })
  const state = createLinkedLevelSyncState(true)
  const tick = () => syncLinkedLevels(state, camera, 720)
  const outside = daylightUniforms.cameraOutside.value
  daylightUniforms.cameraOutside.value = 1
  try {
    expect(tick()).toBe(true)
    const root = state.proxyRoots.get(link1.id)!
    const furniture = root.getObjectByName('linked-level-furniture')!
    const snapshot = [...state.prototypes.values()][0]!.snapshot
    let scans = 0
    const changed = snapshot.changed
    snapshot.changed = () => {
      scans++
      return changed()
    }
    let placements = 0
    const update = root.updateWorldMatrix.bind(root)
    root.updateWorldMatrix = (...args) => {
      placements++
      update(...args)
    }
    const requests = readShadowCacheStats().requests
    expect(furniture.visible).toBe(false)
    const gate = linkedCullGates.get(link1Obj)
    expect(gate).toBeDefined()
    for (let i = 0; i < 80; i++) expect(tick()).toBe(false)
    expect(scans).toBe(0)
    expect(placements).toBe(0)
    expect(linkedCullGates.get(link1Obj)).toBe(gate)
    useLiveNodeOverrides.getState().set(link1.id, { height: 6 })
    tick()
    expect(furniture.visible).toBe(true)
    useLiveNodeOverrides.getState().clear(link1.id)
    tick()
    expect(furniture.visible).toBe(false)
    const beforeDrag = placements
    useLiveTransforms.getState().set(link1.id, { position: [1, 0, 0], rotation: 0 })
    tick()
    expect(placements).toBeGreaterThan(beforeDrag)
    useLiveTransforms.getState().clear(link1.id)
    tick()
    const selection = useViewer.getState().selection
    useViewer.setState({ selection: { ...selection, selectedIds: ['item_chair'] } })
    tick()
    expect(furniture.visible).toBe(true)
    useViewer.setState({ selection })
    tick()
    expect(furniture.visible).toBe(false)
    useViewer.setState({ walkthroughMode: true })
    tick()
    expect(furniture.visible).toBe(true)
    useViewer.setState({ walkthroughMode: false })
    tick()
    expect(furniture.visible).toBe(false)
    useViewer.setState({ hideLevelsAboveSelection: true, renderContext: 'editor' })
    tick()
    expect(furniture.visible).toBe(true)
    useViewer.setState({ hideLevelsAboveSelection: false })
    tick()
    expect(furniture.visible).toBe(false)
    for (let i = 0; i < 100; i++) {
      camera.position.z -= 1.7
      tick()
    }
    expect(furniture.visible).toBe(true)
    expect(readShadowCacheStats().requests).toBe(requests)
    wallMat.needsUpdate = true
    expect(tick()).toBe(false)
    expect(readShadowCacheStats().requests).toBe(requests)
    link1Obj.position.y += 1
    expect(tick()).toBe(true)
    expect(root.matrixWorld.elements[13]).toBe(5)
    const nodes = useScene.getState().nodes
    useScene.setState({
      nodes: {
        ...nodes,
        [link1.id]: { ...link1, instanceOf: { ...link1.instanceOf!, rotationDeg: 180 } },
      } as typeof nodes,
    })
    expect(tick()).toBe(true)
    expect(root.rotation.y).toBeCloseTo(Math.PI)
    wallMesh.position.x++
    expect(tick()).toBe(true)
    wallMesh.rotation.y += 0.3
    expect(tick()).toBe(true)
    wallMesh.scale.z = 2
    expect(tick()).toBe(true)
    wallMesh.matrixAutoUpdate = false
    wallMesh.matrix.elements[12]++
    expect(tick()).toBe(true)
    wallGeo.index!.needsUpdate = true
    expect(tick()).toBe(true)
    expect(tick()).toBe(false)
  } finally {
    useLiveNodeOverrides.getState().clear(link1.id)
    useLiveTransforms.getState().clear(link1.id)
    daylightUniforms.cameraOutside.value = outside
    sceneRegistry.clear()
    tick()
    index.dispose()
  }
  expect(Object.getOwnPropertyDescriptor(wallMesh.position, 'x')?.value).toBe(6)
  expect(Object.getOwnPropertyDescriptor(wallGeo.index!, 'version')?.value).toBe(1)
})

test('moving Walk checks shared prototype resources once and sees unannounced edits immediately', () => {
  const { protoObj, wallGeo, wallMat, wallMesh, link1Obj } = setupLinkedTower()
  const repeated = Array.from({ length: 48 }, () => new THREE.Mesh(wallGeo, wallMat))
  protoObj.add(...repeated)
  const state = createLinkedLevelSyncState(true)
  const camera = new THREE.PerspectiveCamera()
  useViewer.setState({ walkthroughMode: true, walkthroughMovement: 'walk' })
  let materialReads = 0
  const version = wallMat.version
  const descriptor = Object.getOwnPropertyDescriptor(wallMat, 'version')!
  Object.defineProperty(wallMat, 'version', {
    configurable: true,
    get() {
      materialReads++
      return version
    },
  })
  const tick = () => syncLinkedLevels(state, camera)
  try {
    expect(tick()).toBe(true)
    const epoch = state.epoch
    materialReads = 0
    for (let i = 0; i < 30; i++) {
      camera.position.set(i / 20, 1.6, 4)
      expect(tick()).toBe(false)
    }
    expect(state.epoch).toBe(epoch)
    expect(materialReads).toBeLessThanOrEqual(30)
    wallGeo.getAttribute('uv').needsUpdate = true
    expect(tick()).toBe(true)
    expect(tick()).toBe(false)
    wallMesh.position.x++
    expect(tick()).toBe(true)
    wallMat.visible = false
    expect(tick()).toBe(true)
    wallMat.visible = true
    expect(tick()).toBe(true)
    protoObj.remove(repeated[0]!)
    protoObj.add(new THREE.Mesh(wallGeo, wallMat))
    expect(tick()).toBe(true)
    link1Obj.position.z++
    expect(tick()).toBe(true)
    expect(tick()).toBe(false)
  } finally {
    Object.defineProperty(wallMat, 'version', descriptor)
    sceneRegistry.clear()
    tick()
  }
})

test('linked interactive draws require a lower Walk eye, while a separate static page keeps its Orbit gate', () => {
  const { proto, protoObj, link1Obj, link2Obj, buildingObj } = setupLinkedTower()
  const polygon: [number, number][] = [
    [-6, -6],
    [6, -6],
    [6, 6],
    [-6, 6],
  ]
  const slab = SlabNode.parse({
    id: 'slab_under',
    parentId: proto.id,
    polygon,
    thickness: 0.25,
    elevation: 0,
  })
  const ceiling = CeilingNode.parse({
    id: 'ceiling_rest',
    parentId: proto.id,
    polygon,
    height: 3.5,
  })
  const zone = ZoneNode.parse({
    id: 'zone_rest',
    parentId: proto.id,
    polygon,
    name: 'Suite',
    enclosureStatus: 'enclosed',
  })
  const chair = useScene.getState().nodes.item_chair as ItemNode
  const lamp = ItemNode.parse({
    ...chair,
    id: 'item_switch',
    asset: {
      ...chair.asset,
      category: 'table-lamps',
      interactive: { controls: [{ kind: 'toggle' }] },
    },
  })
  useScene.setState({
    nodes: {
      ...useScene.getState().nodes,
      [slab.id]: slab,
      [ceiling.id]: ceiling,
      [zone.id]: zone,
      [lamp.id]: lamp,
      [proto.id]: {
        ...proto,
        children: [...proto.children, slab.id, ceiling.id, zone.id, lamp.id],
      },
    },
  })
  const floor = new THREE.Mesh(
    new THREE.BoxGeometry(12, 0.25, 12).translate(0, -0.125, 0),
    new THREE.MeshStandardMaterial(),
  )
  floor.userData.nodeId = slab.id
  sceneRegistry.nodes.set(slab.id, floor)
  const cap = new THREE.Mesh(
    new THREE.PlaneGeometry(12, 12).rotateX(-Math.PI / 2),
    new THREE.MeshBasicMaterial(),
  )
  cap.name = 'ceiling-cap'
  const root = new THREE.Group()
  root.position.y = ceiling.height!
  root.add(cap)
  sceneRegistry.nodes.set(ceiling.id, root)
  protoObj.add(floor, root)
  link1Obj.position.y = 14
  link2Obj.position.y = 28
  const page = (owners?: string[]) => {
    const mesh = new THREE.Mesh(
      new THREE.BoxGeometry(0.8, 1, 0.6).translate(1, 1, 1),
      new THREE.MeshStandardMaterial(),
    )
    mesh.geometry.computeBoundingBox()
    mesh.userData = owners
      ? { nodeBatch: true, batchVersion: 1, templateNodeIds: owners }
      : { nodeId: lamp.id }
    protoObj.add(mesh)
    return mesh
  }
  const ordinary = page([chair.id])
  const mixed = page([chair.id, lamp.id])
  const single = page([lamp.id])
  const loose = page()
  const pages = [ordinary, mixed, single, loose]
  const state = createLinkedLevelSyncState(true)
  const camera = new THREE.PerspectiveCamera()
  const outside = daylightUniforms.cameraOutside.value
  daylightUniforms.cameraOutside.value = 1
  useViewer.setState({
    wallMode: 'up',
    levelMode: 'stacked',
    walkthroughMode: true,
    walkthroughMovement: 'walk',
    hideLevelsAboveSelection: false,
    showCeilingTops: true,
    isolatedZoneId: null,
    hoveredId: null,
  })
  const tick = () => syncLinkedLevels(state, camera)
  const visible = (id = 0) =>
    pages.map((mesh) => {
      const batch = buildingObj.children.find(
        (o) => o.userData.linkedTemplate && (o as THREE.Mesh).material === mesh.material,
      ) as THREE.BatchedMesh
      return batch.getVisibleAt(id)
    })
  const all = [true, true, true, true]
  try {
    camera.position.set(0, 5, 0)
    tick()
    expect(visible()).toEqual([false, false, false, false])
    withDistanceCullSuspended(() => expect(visible()).toEqual(all))
    mixed.userData.templateNodeIds = [lamp.id, 'wall_proto']
    mixed.userData.batchVersion++
    tick()
    expect(visible()).toEqual([false, true, false, false])
    mixed.userData.templateNodeIds = [lamp.id, chair.id]
    mixed.userData.batchVersion++
    camera.position.y = 6
    tick()
    expect(visible()).toEqual(all)
    expect(visible(1)).toEqual([false, false, false, false])
    floor.material.transparent = true
    tick()
    expect(visible(1)).toEqual(all)
    floor.material.transparent = false
    camera.position.y = 40
    tick()
    expect(visible()).toEqual([false, true, true, true])
    camera.position.y = 5
    useViewer.setState({ walkthroughMovement: 'drone' })
    tick()
    expect(visible()).toEqual(all)
    useViewer.setState({ walkthroughMode: false, walkthroughMovement: 'walk' })
    tick()
    expect(visible()).toEqual([false, true, true, true])
    camera.position.set(0, 14, 240)
    tick()
    expect(visible()).toEqual([false, true, true, true])
    useViewer.setState({ walkthroughMode: true })
    tick()
    expect(visible(1)).toEqual(all)
  } finally {
    daylightUniforms.cameraOutside.value = outside
    sceneRegistry.clear()
    tick()
    for (const mesh of [floor, cap, ...pages]) {
      mesh.geometry.dispose()
      mesh.material.dispose()
    }
  }
})

test('physical mirrored suites gate resident slots independently of shell, source masks and probe captures', () => {
  const { proto, protoObj, buildingObj, link1Obj, link2Obj, chairMesh, chairMat, wallMat } =
    setupLinkedTower()
  sceneRegistry.nodes.set(proto.parentId!, buildingObj)
  const room = ZoneNode.parse({
    id: 'zone_room',
    name: 'Suite',
    parentId: proto.id,
    enclosureStatus: 'enclosed',
    polygon: [
      [1, 1],
      [5, 1],
      [5, 5],
      [1, 5],
    ],
  })
  chairMesh.position.set(2, 1, 2)
  const more = Array.from({ length: 19 }, (_, i) =>
    LevelNode.parse({
      id: `level_extra${i}`,
      parentId: proto.parentId,
      height: 4,
      level: i + 3,
      instanceOf: { prototypeLevelId: proto.id, rotationDeg: 90, mirrorAxis: 'x' },
    }),
  )
  for (const level of more) {
    const group = new THREE.Group()
    group.position.y = level.level * 4
    buildingObj.add(group)
    sceneRegistry.nodes.set(level.id, group)
    sceneRegistry.byType.level!.add(level.id)
  }
  const nodes = {
    ...useScene.getState().nodes,
    ...Object.fromEntries(more.map((n) => [n.id, n])),
    [room.id]: room,
    [proto.id]: { ...proto, children: [...proto.children, room.id] },
  }
  useScene.setState({ nodes, dirtyNodes: new Set() })
  useViewer.setState({
    levelMode: 'stacked',
    wallMode: 'up',
    hideLevelsAboveSelection: false,
    walkthroughMode: true,
    walkthroughMovement: 'drone',
    isolatedZoneId: null,
    hoveredId: null,
  })
  const state = createLinkedLevelSyncState(true)
  const camera = new THREE.PerspectiveCamera()
  const tick = () => syncLinkedLevels(state, camera)
  const batch = (material: THREE.Material) =>
    buildingObj.children.find(
      (o) => o.userData.linkedTemplate && (o as THREE.Mesh).material === material,
    ) as THREE.BatchedMesh
  camera.position.set(2, 5, 53)
  try {
    tick()
    const seats = batch(chairMat),
      shell = batch(wallMat)
    const epoch = state.epoch,
      geometry = seats.geometry,
      requests = readShadowCacheStats().requests
    const shown = () =>
      Array.from({ length: seats.instanceCount }, (_, i) => i).filter((i) => seats.getVisibleAt(i))
    expect(seats.instanceCount).toBe(21)
    expect(shown()).toEqual([])
    expect(shell.getVisibleAt(0)).toBe(true)
    const previous = useViewer.getState()
    useViewer.setState({
      renderContext: 'viewer',
      hideLevelsAboveSelection: true,
      walkthroughMode: false,
      selection: { ...previous.selection, levelId: null },
    })
    tick()
    expect(shown()).toEqual([])
    expect(shell.getVisibleAt(0)).toBe(true)
    useViewer.setState({ selection: { ...previous.selection, levelId: proto.id } })
    tick()
    expect(shown()).toHaveLength(21)
    useViewer.setState(previous, true)
    tick()
    expect(shown()).toEqual([])
    expect(link1Obj.visible && link2Obj.visible && protoObj.visible).toBe(true)
    expect(seats.visible).toBe(false)
    withDistanceCullSuspended(() => {
      expect(shown()).toHaveLength(21)
      expect(seats.visible).toBe(true)
    })
    expect(shown()).toEqual([])
    expect(seats.visible).toBe(false)
    // Only the first mirrored room reaches z=5 at the eye's height.
    camera.position.z = 45
    tick()
    expect(shown()).toEqual([])
    camera.position.z = 44.999
    tick()
    expect(shown()).toEqual([0])
    expect(seats.visible).toBe(true)
    // Then storey L while its floor, 4L - 5 above the eye, is within √(40² - 30²) = 26.5 m.
    camera.position.z = 35
    tick()
    expect(shown()).toEqual([0, 1, 2, 3, 4, 5, 6])
    // √(40² - 12²) = 38.2 m.
    camera.position.z = 17
    tick()
    expect(shown()).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
    camera.position.z = 45
    tick()
    expect(shown()).toEqual([])
    camera.position.set(2, 5, 2)
    tick()
    expect(shown()).toEqual([0, 1])
    expect(seats.visible).toBe(true)
    camera.position.set(2, 41, 2)
    tick()
    expect(shown()).toEqual([8, 9, 10])
    camera.position.z = 45
    useViewer.setState({ walkthroughMode: false })
    tick()
    expect(shown()).toEqual([])
    // Midway up, where neither end of the tower is 40 m away.
    camera.position.set(2, 45, 5.1)
    tick()
    expect(shown()).toHaveLength(21)
    camera.position.set(2, 41, 2)
    tick()
    expect(shown()).toEqual([8, 9, 10])
    useViewer.setState({ levelMode: 'solo' })
    tick()
    expect(shown()).toHaveLength(21)
    expect(state.epoch).toBe(epoch)
    expect(batch(chairMat)).toBe(seats)
    expect(seats.geometry).toBe(geometry)
    expect(readShadowCacheStats().requests).toBe(requests)
  } finally {
    sceneRegistry.clear()
    tick()
  }
})

test('single-shape compiler pages keep source visibility, paint and linked identity across eye gates', () => {
  const { buildingObj, proto, link1, link2, link1Obj, link2Obj } = setupLinkedTower()
  sceneRegistry.nodes.set(proto.parentId!, buildingObj)
  const room = ZoneNode.parse({
    id: 'zone_suite',
    name: 'Suite',
    parentId: proto.id,
    enclosureStatus: 'enclosed',
    polygon: [
      [-5, -5],
      [5, -5],
      [5, 5],
      [-5, 5],
    ],
  })
  const nodes = useScene.getState().nodes
  const chair = nodes.item_chair as ItemNode
  const second = ItemNode.parse({ ...chair, id: 'item_second', position: [3, 0, 2] })
  useScene.setState({
    nodes: {
      ...nodes,
      [room.id]: room,
      [second.id]: second,
      [proto.id]: { ...proto, children: [...proto.children, room.id, second.id] },
    },
    dirtyNodes: new Set(),
  })
  useViewer.setState({
    levelMode: 'stacked',
    wallMode: 'up',
    walkthroughMode: true,
    walkthroughMovement: 'drone',
    hideLevelsAboveSelection: false,
    isolatedZoneId: null,
    hoveredId: null,
  })
  const compiler = new RenderCompiler(new THREE.Group())
  const revision = { epoch: 'single', sequence: 1 }
  const geometry = new THREE.BoxGeometry()
  const material = new THREE.MeshStandardMaterial()
  const paint = new THREE.MeshStandardMaterial({ color: 0xabcdef })
  const state = createLinkedLevelSyncState(true)
  const camera = new THREE.PerspectiveCamera()
  const unregister = registerCompiledFrameSync({
    sync: () => {},
    settle: async () => {},
    pending: () => 0,
    storeyGroup: (id) => compiler.storeys.get(id),
  })
  try {
    compiler.expectRevision(revision)
    compiler.apply({
      revision,
      upsert: [chair, second].map((owner) => ({
        key: owner.id,
        address: owner.id,
        nodeId: owner.id,
        storeyId: proto.id,
        geometryHash: 'box',
        material,
        matrix: new THREE.Matrix4().makeTranslation(...owner.position),
        part: {
          partId: 'seat',
          materialSlot: 'paint',
          positions: geometry.attributes.position!.array as Float32Array,
          normals: geometry.attributes.normal!.array as Float32Array,
          indices: geometry.index!.array as Uint16Array,
          bounds: [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5] as const,
        },
      })),
    })
    const source = [...compiler.pages.values()][0]!.mesh as THREE.InstancedMesh
    expect(source).toBeInstanceOf(THREE.InstancedMesh)
    const check = (expected: string[], painted = false) => {
      syncLinkedLevels(state, camera)
      expect(source.count).toBe(expected.length)
      const records = [...state.published.values()].flatMap((p) => p.patch.records)
      for (const level of [link1, link2]) {
        const owners = records.filter(
          (r) => r.levelId === level.id && r.part.materialKey === material.uuid,
        )
        expect(owners.map((r) => r.part.key).sort()).toEqual(expected)
        for (const r of owners) expect(r.part.ranges[0]?.address).toBe(r.part.key)
      }
      for (const root of [link1Obj, link2Obj]) {
        const draws: THREE.Object3D[] = []
        root.traverseVisible((o) => {
          if ((o as THREE.Mesh).material === paint) draws.push(o)
        })
        expect(draws).toHaveLength(painted ? 1 : 0)
      }
      expect(syncLinkedLevels(state, camera)).toBe(false)
      return buildingObj.children.find(
        (o) => o.userData.linkedTemplate && (o as THREE.Mesh).material === material,
      ) as THREE.BatchedMesh
    }
    const both = [chair.id, second.id]
    camera.position.set(1, 5, 45)
    const seats = check(both)
    expect(seats.visible).toBe(false)
    expect(seats.instanceCount).toBe(4)
    camera.position.z = 41
    expect(check(both)).toBe(seats)
    expect(seats.visible).toBe(true)
    camera.position.z = 2
    expect(check(both)).toBe(seats)
    expect(seats.visible).toBe(true)
    compiler.setVisibility('node', chair.id, { visible: false })
    check([second.id])
    compiler.setVisibility('node', chair.id, { visible: true })
    check(both)
    compiler.setOverride(second.id, paint)
    check([chair.id], true)
    compiler.setOverride(second.id, null)
    check(both)
    state.privateParts = new Map([[link1.id, new Set([chair.id])]])
    syncLinkedLevels(state, camera)
    const records = [...state.published.values()].flatMap((p) => p.patch.records)
    expect(records.filter((r) => r.part.key === chair.id).map((r) => r.levelId)).toEqual([link2.id])
    state.privateParts = undefined
    check(both)
  } finally {
    unregister()
    sceneRegistry.clear()
    syncLinkedLevels(state)
    compiler.clear()
    geometry.dispose()
    material.dispose()
    paint.dispose()
  }
})

test('registry capability removal invalidates cached linked prototype snapshots and detail gates on unchanged inputs', () => {
  const restoreRegistry = nodeRegistry._snapshot()
  const state = createLinkedLevelSyncState()
  const bldg = BuildingNode.parse({ id: 'building_reg', children: ['level_reg_p', 'level_reg_l'] })
  const proto = LevelNode.parse({
    id: 'level_reg_p',
    parentId: bldg.id,
    level: 0,
    children: ['custom_trim_1'],
  })
  const linked = LevelNode.parse({
    id: 'level_reg_l',
    parentId: bldg.id,
    level: 1,
    instanceOf: { prototypeLevelId: proto.id, rotationDeg: 0, mirrorAxis: 'none' },
  })
  const customTrim = {
    id: 'custom_trim_1',
    object: 'node',
    type: 'custom:trim',
    parentId: proto.id,
    visible: true,
  } as unknown as AnyNode

  const bldgGroup = new THREE.Group()
  const protoGroup = new THREE.Group()
  const linkedGroup = new THREE.Group()
  linkedGroup.position.y = 3
  const geometry = new THREE.BoxGeometry(0.1, 0.1, 0.1)
  const material = new THREE.MeshStandardMaterial()
  const trimMesh = new THREE.Mesh(geometry, material)
  trimMesh.castShadow = false
  trimMesh.userData.nodeId = customTrim.id
  protoGroup.add(trimMesh)
  bldgGroup.add(protoGroup, linkedGroup)
  bldgGroup.updateMatrixWorld(true)

  const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 500)
  camera.position.set(0, 2, 10)
  camera.lookAt(0, 2, 0)
  camera.updateMatrixWorld(true)

  const prevNodes = useScene.getState().nodes
  try {
    nodeRegistry._register({
      kind: 'custom:trim',
      schemaVersion: 1,
      capabilities: { cullableDetail: true },
    } as never)
    sceneRegistry.nodes.set(bldg.id, bldgGroup)
    sceneRegistry.nodes.set(proto.id, protoGroup)
    sceneRegistry.nodes.set(linked.id, linkedGroup)
    sceneRegistry.byType.level.add(proto.id)
    sceneRegistry.byType.level.add(linked.id)
    useScene.setState({
      nodes: {
        [bldg.id]: bldg,
        [proto.id]: proto,
        [linked.id]: linked,
        [customTrim.id]: customTrim,
      } as Record<AnyNodeId, AnyNode>,
    })

    syncLinkedLevels(state, camera, 800)
    const first = state.prototypes.get(proto.id)!.snapshot
    expect(first.version).toBe(1)
    expect(first.drawables.some((d) => d.detail !== undefined)).toBe(true)

    // Remove cullableDetail via plugin re-registration while scene inputs stay completely unchanged.
    nodeRegistry._register({
      kind: 'custom:trim',
      schemaVersion: 1,
      capabilities: {},
    } as never)

    syncLinkedLevels(state, camera, 800)
    const second = state.prototypes.get(proto.id)!.snapshot
    expect(second).not.toBe(first)
    expect(second.version).toBe(2)
    expect(second.drawables.some((d) => d.detail !== undefined)).toBe(false)
  } finally {
    restoreRegistry()
    sceneRegistry.clear()
    useScene.setState({ nodes: prevNodes })
    syncLinkedLevels(state)
    geometry.dispose()
    material.dispose()
  }
})

test('registry capability removal bypasses publication pacing for multiple sliced pools during camera motion', () => {
  const restoreRegistry = nodeRegistry._snapshot()
  const state = createLinkedLevelSyncState()
  state.templates = true
  state.sliced = true

  const bldg = BuildingNode.parse({
    id: 'building_slice',
    children: ['level_p1', 'level_l1', 'level_p2', 'level_l2'],
  })
  const p1 = LevelNode.parse({ id: 'level_p1', parentId: bldg.id, level: 0, children: ['trim_1'] })
  const l1 = LevelNode.parse({
    id: 'level_l1',
    parentId: bldg.id,
    level: 1,
    instanceOf: { prototypeLevelId: p1.id, rotationDeg: 0, mirrorAxis: 'none' },
  })
  const p2 = LevelNode.parse({ id: 'level_p2', parentId: bldg.id, level: 2, children: ['trim_2'] })
  const l2 = LevelNode.parse({
    id: 'level_l2',
    parentId: bldg.id,
    level: 3,
    instanceOf: { prototypeLevelId: p2.id, rotationDeg: 0, mirrorAxis: 'none' },
  })
  const trim1 = {
    id: 'trim_1',
    object: 'node',
    type: 'custom:slice-trim',
    parentId: p1.id,
    visible: true,
  } as unknown as AnyNode
  const trim2 = {
    id: 'trim_2',
    object: 'node',
    type: 'custom:slice-trim',
    parentId: p2.id,
    visible: true,
  } as unknown as AnyNode

  const bldgGroup = new THREE.Group()
  const gP1 = new THREE.Group()
  const gL1 = new THREE.Group()
  gL1.position.y = 3
  const gP2 = new THREE.Group()
  gP2.position.y = 6
  const gL2 = new THREE.Group()
  gL2.position.y = 9

  const geometry = new THREE.BoxGeometry(0.1, 0.1, 0.1)
  const material = new THREE.MeshStandardMaterial()
  const m1 = new THREE.Mesh(geometry, material)
  m1.castShadow = false
  m1.userData.nodeId = trim1.id
  gP1.add(m1)
  const m2 = new THREE.Mesh(geometry, material)
  m2.castShadow = false
  m2.userData.nodeId = trim2.id
  gP2.add(m2)
  bldgGroup.add(gP1, gL1, gP2, gL2)
  bldgGroup.updateMatrixWorld(true)

  const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 500)
  camera.position.set(0, 5, 15)
  camera.lookAt(0, 5, 0)
  camera.updateMatrixWorld(true)

  const prevNodes = useScene.getState().nodes
  try {
    nodeRegistry._register({
      kind: 'custom:slice-trim',
      schemaVersion: 1,
      capabilities: { cullableDetail: true },
    } as never)
    sceneRegistry.nodes.set(bldg.id, bldgGroup)
    sceneRegistry.nodes.set(p1.id, gP1)
    sceneRegistry.nodes.set(l1.id, gL1)
    sceneRegistry.nodes.set(p2.id, gP2)
    sceneRegistry.nodes.set(l2.id, gL2)
    for (const id of [p1.id, l1.id, p2.id, l2.id]) sceneRegistry.byType.level.add(id)
    useScene.setState({
      nodes: {
        [bldg.id]: bldg,
        [p1.id]: p1,
        [l1.id]: l1,
        [p2.id]: p2,
        [l2.id]: l2,
        [trim1.id]: trim1,
        [trim2.id]: trim2,
      } as Record<AnyNodeId, AnyNode>,
    })

    // Record the initial stationary camera so a subsequent move triggers real motion pacing.
    updateViewMotion(camera)
    expect(willDrawMoving(camera)).toBe(false)

    // Initial publication of both pools while camera is stationary.
    syncLinkedLevels(state, camera, 800)
    expect([...state.published.values()].map((p) => p.version)).toEqual([1, 1])
    const detailCounts = () =>
      [gL1, gL2].map((levelObj) => {
        const { structureGroup } = findProxyTree(levelObj)
        return structureGroup ? (structureDetails.get(structureGroup)?.length ?? 0) : -1
      })
    expect(detailCounts()).toEqual([1, 1])

    // Remove cullableDetail and move the camera so `willDrawMoving(camera)` is true.
    nodeRegistry._register({
      kind: 'custom:slice-trim',
      schemaVersion: 1,
      capabilities: {},
    } as never)
    camera.position.set(2, 5, 15)
    camera.updateMatrixWorld(true)
    expect(willDrawMoving(camera)).toBe(true)

    syncLinkedLevels(state, camera, 800)
    expect([...state.published.values()].map((p) => p.version)).toEqual([2, 2])
    expect(detailCounts()).toEqual([0, 0])
    expect(
      [...state.prototypes.values()].every((entry) =>
        entry.snapshot.drawables.every((d) => d.detail === undefined),
      ),
    ).toBe(true)
  } finally {
    resetViewMotion()
    restoreRegistry()
    sceneRegistry.clear()
    useScene.setState({ nodes: prevNodes })
    syncLinkedLevels(state)
    geometry.dispose()
    material.dispose()
  }
})
