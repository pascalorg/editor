import { afterEach, beforeEach, expect, test } from 'bun:test'
import { type AnyNode, type AnyNodeId, sceneRegistry, useScene } from '@pascal-app/core'
import {
  BoxGeometry,
  DirectionalLight,
  Group,
  Mesh,
  MeshBasicMaterial,
  Object3D,
  PointLight,
  SpotLight,
  Vector3,
} from 'three'
import { getLayoutRevision, LayerPassIndex } from '../../lib/layer-pass'
import { BATCHED_LAYER, POOLED_LIGHT_LAYER, SCENE_LAYER } from '../../lib/layers'
import { useItemLightPool } from '../../store/use-item-light-pool'
import { attachSceneLightHarvester, enforceHarvestedLightLayers } from './scene-light-harvester'

beforeEach(() => {
  sceneRegistry.clear()
  useItemLightPool.setState({ registrations: new Map(), bakedCanvases: new Set() })
  useScene.setState({ nodes: {} as Record<AnyNodeId, AnyNode> })
})

afterEach(() => {
  sceneRegistry.clear()
  useItemLightPool.setState({ registrations: new Map(), bakedCanvases: new Set() })
  useScene.setState({ nodes: {} as Record<AnyNodeId, AnyNode> })
})

test('harvests PointLight and SpotLight synchronously onto POOLED_LIGHT_LAYER and coalesces pool registrations', async () => {
  const root = new Group()
  const ownerId = 'street-light_1' as AnyNodeId
  const ownerGroup = new Group()
  ownerGroup.position.set(10, 0, -5)
  root.add(ownerGroup)
  sceneRegistry.nodes.set(ownerId, ownerGroup)

  const spot = new SpotLight('#ffe5b8', 1.044, 13.75, Math.PI * 0.25, 0.64, 2)
  spot.position.set(1.85, 5.15, -0.09)
  spot.target.position.set(1.85, 0, -2.09)
  ownerGroup.add(spot.target)
  ownerGroup.add(spot)

  // Unharvestable lights: DirectionalLight and viewer-native lights stay on SCENE_LAYER.
  const sun = new DirectionalLight('#ffffff', 2)
  const nativeSpot = new SpotLight('#ffaa66', 3, 10, Math.PI * 0.2, 0.5, 2)
  nativeSpot.userData.__pascalNativeLight = true
  root.add(sun, nativeSpot)

  let notifications = 0
  const unsub = useItemLightPool.subscribe(() => {
    notifications++
  })

  const detach = attachSceneLightHarvester(root)
  try {
    // Synchronously moved off SCENE_LAYER before first draw.
    expect(spot.layers.mask).toBe(1 << POOLED_LIGHT_LAYER)
    expect(sun.layers.mask).toBe(1 << SCENE_LAYER)
    expect(nativeSpot.layers.mask).toBe(1 << SCENE_LAYER)

    // Dynamically added PointLight + SpotLight with unparented target coalesce into one flush.
    const point = new PointLight('#ffd090', 4.5, 8, 2)
    point.position.set(2, 3, 4)
    const lateSpot = new SpotLight('#aabbcc', 2, 12, Math.PI * 0.2, 0.25, 2)
    lateSpot.position.set(0, 4, 0)
    lateSpot.target.position.set(1, 0, 0) // unparented target
    ownerGroup.add(point, lateSpot)

    expect(point.layers.mask).toBe(1 << POOLED_LIGHT_LAYER)
    expect(lateSpot.layers.mask).toBe(1 << POOLED_LIGHT_LAYER)

    await Promise.resolve()

    expect(notifications).toBe(1)
    const regs = useItemLightPool.getState().registrations
    expect(regs.size).toBe(3)

    const spotReg = regs.get(`scene-light:${spot.uuid}`)!
    expect(spotReg).toBeDefined()
    expect(spotReg.nodeId).toBe(ownerId)
    expect(spotReg.color).toBe('#ffe5b8')
    expect(spotReg.distance).toBe(13.75)
    expect(spotReg.peak).toBe(1.044)
    expect(spotReg.shadows).toBe(false)
    expect(spotReg.getIntensity()).toBe(1.044)
    expect(spotReg.isEligible()).toBe(true)

    const pos = new Vector3()
    expect(spotReg.getWorldPosition(pos)).toBe(true)
    expect(pos.toArray()).toEqual([11.85, 5.15, -5.09])

    const dir = new Vector3()
    spotReg.getWorldDirection!(dir)
    const expectedDir = new Vector3(0, -5.15, -2).normalize()
    expect(dir.x).toBeCloseTo(expectedDir.x, 5)
    expect(dir.y).toBeCloseTo(expectedDir.y, 5)
    expect(dir.z).toBeCloseTo(expectedDir.z, 5)

    // Three SpotLight.angle is half-cone radians; PooledLight expects full-cone degrees.
    expect(spotReg.spot?.angle).toBeCloseTo(90, 4)
    expect(spotReg.spot?.softness).toBeCloseTo(0.64, 5)

    const lateSpotReg = regs.get(`scene-light:${lateSpot.uuid}`)!
    const lateDir = new Vector3()
    lateSpotReg.getWorldDirection!(lateDir)
    const expectedLateDir = new Vector3(-9, -4, 5).normalize()
    expect(lateDir.x).toBeCloseTo(expectedLateDir.x, 5)
    expect(lateDir.y).toBeCloseTo(expectedLateDir.y, 5)
    expect(lateDir.z).toBeCloseTo(expectedLateDir.z, 5)
  } finally {
    unsub()
    detach()
  }
})

test('enforceHarvestedLightLayers re-asserts POOLED_LIGHT_LAYER without bumping layoutRevision', () => {
  const root = new Group() as Group & { isScene?: boolean }
  const point = new PointLight('#ffffff', 2, 6, 2)
  root.add(point)
  // Observe the root to ensure layoutRevision is tracked accurately.
  const index = new LayerPassIndex(root as unknown as import('three').Scene, [SCENE_LAYER])
  const detach = attachSceneLightHarvester(root)
  try {
    expect(point.layers.mask).toBe(1 << POOLED_LIGHT_LAYER)
    const revBeforeDrift = getLayoutRevision()
    // Simulate R3F re-applying numeric `layers={0}` on re-render.
    point.layers.set(SCENE_LAYER)
    expect(point.layers.mask).toBe(1 << SCENE_LAYER)
    const revAfterDrift = getLayoutRevision()
    expect(revAfterDrift).toBeGreaterThan(revBeforeDrift)

    enforceHarvestedLightLayers()
    expect(point.layers.mask).toBe(1 << POOLED_LIGHT_LAYER)
    // Enforcing POOLED_LIGHT_LAYER must NOT bump layoutRevision again.
    expect(getLayoutRevision()).toBe(revAfterDrift)
  } finally {
    detach()
    index.dispose()
  }
})

test('removing a light or detaching harvester unregisters it and restores its saved mask', async () => {
  const root = new Group()
  const a = new SpotLight('#ffffff', 2, 10, Math.PI * 0.25, 0.5, 2)
  a.layers.set(SCENE_LAYER)
  const b = new PointLight('#ff0000', 1, 5, 2)
  b.layers.enable(2)
  const savedBMask = b.layers.mask
  root.add(a, b)

  const detach = attachSceneLightHarvester(root)
  await Promise.resolve()
  expect(useItemLightPool.getState().registrations.size).toBe(2)

  // Removing `a` from the graph restores `a`'s mask and stops enforcing it.
  root.remove(a)
  expect(a.layers.mask).toBe(1 << SCENE_LAYER)
  enforceHarvestedLightLayers()
  expect(a.layers.mask).toBe(1 << SCENE_LAYER)
  await Promise.resolve()
  expect(useItemLightPool.getState().registrations.has(`scene-light:${a.uuid}`)).toBe(false)
  expect(useItemLightPool.getState().registrations.has(`scene-light:${b.uuid}`)).toBe(true)

  // Detaching harvester synchronously clears remaining registrations and restores `b`.
  detach()
  expect(b.layers.mask).toBe(savedBMask)
  expect(useItemLightPool.getState().registrations.size).toBe(0)
})

test('never traverses or attaches into compiler stand-ins, pages, or proxies', async () => {
  const root = new Group()
  const standIn = new Group()
  standIn.userData.compilerStandIn = true
  standIn.traverse = () => {
    throw new Error('standIn.traverse must not be called by SceneLightHarvester')
  }
  const hiddenInsideStandIn = new PointLight('#ffffff', 1, 5, 2)
  standIn.add(hiddenInsideStandIn)
  root.add(standIn)

  const dynamicStandIn = new Group()
  dynamicStandIn.userData.compilerStandIn = true
  dynamicStandIn.traverse = () => {
    throw new Error('dynamic standIn.traverse must not be called on childadded')
  }
  const dynamicLight = new SpotLight('#ffffff', 1, 5, Math.PI * 0.25, 0.5, 2)
  dynamicStandIn.add(dynamicLight)

  const detach = attachSceneLightHarvester(root)
  try {
    root.add(dynamicStandIn)
    await Promise.resolve()
    expect(hiddenInsideStandIn.layers.mask).toBe(1 << SCENE_LAYER)
    expect(dynamicLight.layers.mask).toBe(1 << SCENE_LAYER)
    expect(useItemLightPool.getState().registrations.size).toBe(0)
  } finally {
    detach()
  }
})

test('isObjectRendered tracks ancestor visibility, owner isolation, and stays active when owner uses BATCHED_LAYER', async () => {
  const root = new Group()
  const group = new Group()
  const ownerId = 'street-light_vis' as AnyNodeId
  const owner = new Object3D()
  owner.layers.set(SCENE_LAYER)
  group.add(owner)
  root.add(group)
  sceneRegistry.nodes.set(ownerId, owner)

  const light = new PointLight('#ffffff', 3, 10, 2)
  owner.add(light)

  const detach = attachSceneLightHarvester(root)
  try {
    await Promise.resolve()
    const source = useItemLightPool.getState().registrations.get(`scene-light:${light.uuid}`)!
    expect(source.isObjectRendered?.()).toBe(true)

    // Batched source owner keeps light active.
    owner.layers.set(BATCHED_LAYER)
    expect(source.isObjectRendered?.()).toBe(true)

    // Isolated owner (neither SCENE_LAYER nor BATCHED_LAYER) hides light.
    owner.layers.set(3)
    expect(source.isObjectRendered?.()).toBe(false)
    owner.layers.set(SCENE_LAYER)
    expect(source.isObjectRendered?.()).toBe(true)

    // Hidden ancestor hides light.
    group.visible = false
    expect(source.isObjectRendered?.()).toBe(false)
    group.visible = true
    expect(source.isObjectRendered?.()).toBe(true)
  } finally {
    detach()
  }
})

test('harvests and unregisters PointLight dynamically added under an already-mounted leaf Mesh', async () => {
  const root = new Group()
  const ownerId = 'lamp_leaf_mesh' as AnyNodeId
  const owner = new Group()
  const leafMesh = new Mesh(new BoxGeometry(), new MeshBasicMaterial())
  owner.add(leafMesh)
  root.add(owner)
  sceneRegistry.nodes.set(ownerId, owner)

  const detach = attachSceneLightHarvester(root)
  try {
    await Promise.resolve()
    expect(useItemLightPool.getState().registrations.size).toBe(0)

    // Dynamically add a PointLight directly under the previously childless leaf Mesh.
    const point = new PointLight('#ffe0a0', 3.5, 9, 2)
    point.position.set(1, 2, 3)
    leafMesh.add(point)

    expect(point.layers.mask).toBe(1 << POOLED_LIGHT_LAYER)
    await Promise.resolve()
    const key = `scene-light:${point.uuid}`
    const reg = useItemLightPool.getState().registrations.get(key)
    expect(reg).toBeDefined()
    expect(reg!.nodeId).toBe(ownerId)
    expect(reg!.peak).toBe(3.5)

    // Removing the PointLight from the leaf Mesh unregisters it and restores its original layer mask.
    leafMesh.remove(point)
    expect(point.layers.mask).toBe(1 << SCENE_LAYER)
    await Promise.resolve()
    expect(useItemLightPool.getState().registrations.has(key)).toBe(false)

    // Adding a nested group containing a SpotLight under the leaf Mesh, then removing the leaf Mesh.
    const nested = new Group()
    const spot = new SpotLight('#aaddff', 2, 8, Math.PI * 0.25, 0.5, 2)
    nested.add(spot)
    leafMesh.add(nested)
    expect(spot.layers.mask).toBe(1 << POOLED_LIGHT_LAYER)
    await Promise.resolve()
    expect(useItemLightPool.getState().registrations.has(`scene-light:${spot.uuid}`)).toBe(true)

    owner.remove(leafMesh)
    expect(spot.layers.mask).toBe(1 << SCENE_LAYER)
    await Promise.resolve()
    expect(useItemLightPool.getState().registrations.size).toBe(0)
  } finally {
    detach()
    leafMesh.geometry.dispose()
    ;(leafMesh.material as MeshBasicMaterial).dispose()
  }
})
