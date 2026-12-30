import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  ItemNode,
  LevelNode,
  SlabNode,
  sceneRegistry,
  useScene,
  WallNode,
  ZoneNode,
} from '@pascal-app/core'
import * as THREE from 'three'
import { SCENE_LAYER } from '../../lib/layers'
import useViewer from '../../store/use-viewer'
import {
  CUTAWAY_LINKED_CULL_ENTER_M,
  CUTAWAY_LINKED_CULL_EXIT_M,
  isLevelBelowCutAndCovered,
  resolveCutawayCullPolicy,
} from './cutaway-cull-policy'
import { furnishTests } from './interior-cull/__tests__/furnishing.fixture'
import { createInteriorCullController } from './interior-cull/frame-controller'
import { withDistanceCullSuspended, withRoomCapture } from './interior-cull/suspension'
import { createLinkedLevelSyncState, syncLinkedLevels } from './linked-level-system'

let previousViewer = useViewer.getState()

furnishTests()

beforeEach(() => {
  previousViewer = useViewer.getState()
  sceneRegistry.clear()
})

afterEach(() => {
  sceneRegistry.clear()
  useScene.setState({ nodes: {} as Record<AnyNodeId, AnyNode> })
  useViewer.setState(previousViewer, true)
})

function setupCoveredTower() {
  const slab = (id: string, parentId: string) =>
    SlabNode.parse({
      id,
      parentId,
      polygon: [
        [-5, -5],
        [5, -5],
        [5, 5],
        [-5, 5],
      ],
    })

  const building = BuildingNode.parse({
    id: 'building_cut',
    children: ['level_0', 'level_1', 'level_2', 'level_open'],
  })
  const lvl0 = LevelNode.parse({
    id: 'level_0',
    level: 0,
    parentId: building.id,
    children: ['slab_0', 'zone_room', 'wall_n', 'wall_s', 'wall_e', 'wall_w', 'item_chair'],
  })
  const zoneRoom = ZoneNode.parse({
    id: 'zone_room',
    name: 'Suite',
    parentId: lvl0.id,
    enclosureStatus: 'enclosed',
    polygon: [
      [-5, -5],
      [5, -5],
      [5, 5],
      [-5, 5],
    ],
  })
  const wall = (id: string, start: [number, number], end: [number, number]) =>
    WallNode.parse({ id, parentId: lvl0.id, start, end })
  const wallN = wall('wall_n', [-5, -5], [5, -5])
  const wallE = wall('wall_e', [5, -5], [5, 5])
  const wallS = wall('wall_s', [5, 5], [-5, 5])
  const wallW = wall('wall_w', [-5, 5], [-5, -5])
  const chair = ItemNode.parse({
    id: 'item_chair',
    parentId: lvl0.id,
    position: [0, 0, 0],
    asset: {
      id: 'chair_asset',
      category: 'seating',
      name: 'Chair',
      thumbnail: '',
      src: '/chair.glb',
      dimensions: [0.6, 0.8, 0.6],
    },
  })
  const slab0 = slab('slab_0', lvl0.id)

  const lvl1 = LevelNode.parse({
    id: 'level_1',
    level: 1,
    parentId: building.id,
    instanceOf: { prototypeLevelId: lvl0.id },
    children: ['slab_1'],
  })
  const slab1 = slab('slab_1', lvl1.id)

  const lvl2 = LevelNode.parse({
    id: 'level_2',
    level: 2,
    parentId: building.id,
    instanceOf: { prototypeLevelId: lvl0.id },
    children: ['slab_2'],
  })
  const slab2 = slab('slab_2', lvl2.id)

  // Uncovered offset level below the cut plane with no upper slab over (40, 0).
  const lvlOpen = LevelNode.parse({
    id: 'level_open',
    level: 1,
    parentId: building.id,
    instanceOf: { prototypeLevelId: lvl0.id },
    children: [],
  })

  const nodes: Record<string, AnyNode> = {
    [building.id]: building,
    [lvl0.id]: lvl0,
    [chair.id]: chair,
    [slab0.id]: slab0,
    [zoneRoom.id]: zoneRoom,
    [wallN.id]: wallN,
    [wallE.id]: wallE,
    [wallS.id]: wallS,
    [wallW.id]: wallW,
    [lvl1.id]: lvl1,
    [slab1.id]: slab1,
    [lvl2.id]: lvl2,
    [slab2.id]: slab2,
    [lvlOpen.id]: lvlOpen,
  }
  return { building, lvl0, chair, lvl1, lvl2, lvlOpen, nodes }
}

test('resolveCutawayCullPolicy distinguishes full, none (missing level / solo), and cutaway-below', () => {
  const { lvl0, lvl1, lvl2, lvlOpen, nodes } = setupCoveredTower()

  useViewer.setState({
    renderContext: 'editor',
    levelMode: 'stacked',
    wallMode: 'up',
    hideLevelsAboveSelection: false,
    selection: { buildingId: 'building_cut', levelId: lvl2.id, zoneId: null, selectedIds: [] },
  })
  expect(resolveCutawayCullPolicy(useViewer.getState(), nodes)).toEqual({
    mode: 'full',
    selectedLevelNumber: null,
    selectedBuildingId: null,
  })

  useViewer.setState({
    hideLevelsAboveSelection: true,
    selection: { buildingId: 'building_cut', levelId: null, zoneId: null, selectedIds: [] },
  })
  expect(resolveCutawayCullPolicy(useViewer.getState(), nodes)).toEqual({
    mode: 'none',
    selectedLevelNumber: null,
    selectedBuildingId: null,
  })

  useViewer.setState({
    levelMode: 'solo',
    selection: { buildingId: 'building_cut', levelId: lvl2.id, zoneId: null, selectedIds: [] },
  })
  expect(resolveCutawayCullPolicy(useViewer.getState(), nodes)).toEqual({
    mode: 'none',
    selectedLevelNumber: null,
    selectedBuildingId: null,
  })

  useViewer.setState({
    levelMode: 'stacked',
    hideLevelsAboveSelection: true,
    selection: { buildingId: 'building_cut', levelId: lvl2.id, zoneId: null, selectedIds: [] },
  })
  expect(resolveCutawayCullPolicy(useViewer.getState(), nodes)).toEqual({
    mode: 'cutaway-below',
    selectedLevelNumber: 2,
    selectedBuildingId: 'building_cut',
  })

  const box = new THREE.Box3(new THREE.Vector3(-0.3, 0, -0.3), new THREE.Vector3(0.3, 0.8, 0.3))
  const identity = new THREE.Matrix4()
  expect(
    isLevelBelowCutAndCovered(lvl1.id, lvl1, box, identity, nodes, useViewer.getState(), 2),
  ).toBe(true)
  expect(
    isLevelBelowCutAndCovered(lvl2.id, lvl2, box, identity, nodes, useViewer.getState(), 2),
  ).toBe(false)
  expect(
    isLevelBelowCutAndCovered(lvl0.id, lvl0, box, identity, nodes, useViewer.getState(), 0),
  ).toBe(false)
  const farSideBox = new THREE.Box3(
    new THREE.Vector3(39.5, 0, -0.3),
    new THREE.Vector3(40.5, 0.8, 0.3),
  )
  expect(
    isLevelBelowCutAndCovered(
      lvlOpen.id,
      lvlOpen,
      farSideBox,
      identity,
      nodes,
      useViewer.getState(),
      2,
    ),
  ).toBe(false)
  expect(CUTAWAY_LINKED_CULL_EXIT_M).toBeLessThan(CUTAWAY_LINKED_CULL_ENTER_M)
})

test('syncLinkedLevels culls strictly lower covered furniture under editor cutaway, protects cut floor and shadow gates, and caches stationary frames', () => {
  const { building, lvl0, chair, lvl1, lvl2, nodes } = setupCoveredTower()
  useScene.setState({ nodes: nodes as Record<AnyNodeId, AnyNode> })
  useViewer.setState({
    renderContext: 'editor',
    levelMode: 'stacked',
    wallMode: 'up',
    hideLevelsAboveSelection: true,
    showCeilingTops: true,
    selection: { buildingId: building.id, levelId: lvl2.id, zoneId: null, selectedIds: [] },
  })

  const root = new THREE.Group()
  const bGroup = new THREE.Group()
  root.add(bGroup)

  const g0 = new THREE.Group()
  const g1 = new THREE.Group()
  g1.position.set(0, 3, 0)
  const g2 = new THREE.Group()
  g2.position.set(0, 6, 0)
  bGroup.add(g0, g1, g2)

  const chairMesh = new THREE.Mesh(
    new THREE.BoxGeometry(0.6, 0.8, 0.6),
    new THREE.MeshStandardMaterial(),
  )
  chairMesh.userData.nodeId = chair.id
  g0.add(chairMesh)

  sceneRegistry.nodes.set(building.id, bGroup)
  sceneRegistry.nodes.set(lvl0.id, g0)
  sceneRegistry.nodes.set(lvl1.id, g1)
  sceneRegistry.nodes.set(lvl2.id, g2)
  sceneRegistry.nodes.set(chair.id, chairMesh)
  sceneRegistry.byType.level.add(lvl0.id)
  sceneRegistry.byType.level.add(lvl1.id)
  sceneRegistry.byType.level.add(lvl2.id)
  root.updateMatrixWorld(true)

  const camera = new THREE.PerspectiveCamera(50, 16 / 9, 0.1, 1000)
  camera.position.set(0, 10, 150)
  camera.lookAt(0, 3, 0)
  camera.updateMatrixWorld(true)

  const syncState = createLinkedLevelSyncState()
  syncLinkedLevels(syncState, camera, 720)

  const furn1 = g1.children[0]?.children.find((c) => c.name === 'linked-level-furniture')
  const furn2 = g2.children[0]?.children.find((c) => c.name === 'linked-level-furniture')
  expect(furn1).toBeTruthy()
  expect(furn2).toBeTruthy()
  expect(furn1!.visible).toBe(false)
  expect(furn2!.visible).toBe(true)

  // Shadow pass / cull suspension temporarily reopens cutaway-culled levels and restores afterward.
  withDistanceCullSuspended(() => {
    expect(furn1!.visible).toBe(true)
    expect(furn2!.visible).toBe(true)
  })
  syncLinkedLevels(syncState, camera, 720)
  expect(furn1!.visible).toBe(false)
  expect(furn2!.visible).toBe(true)

  // Stationary frames produce zero visibility mutations.
  expect(syncLinkedLevels(syncState, camera, 720)).toBe(false)
  expect(furn1!.visible).toBe(false)
  expect(furn2!.visible).toBe(true)

  // Moving inside 62 m keeps lower covered furnishings visible (no premature pop at 55 m).
  camera.position.set(0, 10, 55)
  camera.lookAt(0, 3, 0)
  camera.updateMatrixWorld(true)
  syncLinkedLevels(syncState, camera, 720)
  expect(furn1!.visible).toBe(true)
  expect(furn2!.visible).toBe(true)

  chairMesh.geometry.dispose()
  ;(chairMesh.material as THREE.Material).dispose()
})

test('glass upper slabs do not qualify as opaque cutaway cover, and withRoomCapture reopens non-pooled culled linked branches', () => {
  const { building, lvl0, chair, lvl1, lvl2, nodes } = setupCoveredTower()
  const glassSlab = SlabNode.parse({
    id: 'slab_glass_2',
    parentId: lvl2.id,
    materialPreset: 'glass',
    polygon: [
      [-5, -5],
      [5, -5],
      [5, 5],
      [-5, 5],
    ],
  })
  const glassNodes = {
    ...nodes,
    [lvl1.id]: LevelNode.parse({ ...lvl1, children: [] }),
    [lvl2.id]: LevelNode.parse({
      id: lvl2.id,
      level: lvl2.level,
      parentId: building.id,
      children: [glassSlab.id],
    }),
    slab_2: glassSlab,
  }
  delete (glassNodes as Record<string, unknown>).slab_1
  delete (glassNodes as Record<string, unknown>).slab_2
  glassNodes[glassSlab.id] = glassSlab

  useViewer.setState({
    renderContext: 'editor',
    levelMode: 'stacked',
    wallMode: 'up',
    hideLevelsAboveSelection: true,
    showCeilingTops: false,
    selection: { buildingId: building.id, levelId: lvl2.id, zoneId: null, selectedIds: [] },
  })
  const box = new THREE.Box3(new THREE.Vector3(-0.3, 0, -0.3), new THREE.Vector3(0.3, 0.8, 0.3))
  expect(
    isLevelBelowCutAndCovered(
      lvl1.id,
      glassNodes[lvl1.id] as LevelNode,
      box,
      new THREE.Matrix4(),
      glassNodes as Record<string, AnyNode>,
      useViewer.getState(),
      2,
    ),
  ).toBe(false)

  // Non-pooled culled linked furniture branch must reopen inside matching withRoomCapture bounds and restore afterward.
  const scene = new THREE.Scene()
  const proxyRoot = new THREE.Group()
  proxyRoot.userData.linkedLevelProxy = true
  const furnGroup = new THREE.Group()
  furnGroup.userData.linkedFurnitureProxy = true
  furnGroup.visible = false
  const chairClone = new THREE.Mesh(
    new THREE.BoxGeometry(0.6, 0.8, 0.6),
    new THREE.MeshStandardMaterial(),
  )
  chairClone.position.set(0, 3, 0)
  furnGroup.add(chairClone)
  proxyRoot.add(furnGroup)
  scene.add(proxyRoot)
  scene.updateMatrixWorld(true)

  const roomBounds = new THREE.Box3(new THREE.Vector3(-2, 2, -2), new THREE.Vector3(2, 5, 2))
  let visibleDuringCapture = false
  withRoomCapture(scene, roomBounds, () => {
    visibleDuringCapture = furnGroup.visible
  })
  expect(visibleDuringCapture).toBe(true)
  expect(furnGroup.visible).toBe(false)

  chairClone.geometry.dispose()
  ;(chairClone.material as THREE.Material).dispose()
  void chair
})

test('createInteriorCullController under editor cutaway culls strictly lower opaque-covered non-linked interiors with 72/62 m hysteresis and protects cut floor, glass-covered floor, and sibling buildings', () => {
  const slab = (id: string, parentId: string, preset?: 'glass') =>
    SlabNode.parse({
      id,
      parentId,
      ...(preset ? { materialPreset: preset } : {}),
      polygon: [
        [-5, -5],
        [5, -5],
        [5, 5],
        [-5, 5],
      ],
    })
  const chair = (id: string, parentId: string) =>
    ItemNode.parse({
      id,
      parentId,
      position: [0, 0, 0],
      metadata: { role: 'furniture' },
      asset: {
        id: `${id}_asset`,
        category: 'seating',
        name: 'Chair',
        thumbnail: '',
        src: '/chair.glb',
        dimensions: [0.6, 0.8, 0.6],
      },
    })
  const roomZone = (id: string, parentId: string) =>
    ZoneNode.parse({
      id,
      name: 'Suite',
      parentId,
      enclosureStatus: 'enclosed',
      polygon: [
        [-5, -5],
        [5, -5],
        [5, 5],
        [-5, 5],
      ],
    })

  // Main building: level 0 opaque-covered by level 1 slab, level 1 covered ONLY by level 2 glass slab, level 2 is cut floor.
  const bMain = BuildingNode.parse({
    id: 'building_main',
    children: ['level_m0', 'level_m1', 'level_m2'],
  })
  const mL0 = LevelNode.parse({
    id: 'level_m0',
    level: 0,
    parentId: bMain.id,
    children: ['zone_m0', 'slab_m0', 'item_mc0'],
  })
  const mL1 = LevelNode.parse({
    id: 'level_m1',
    level: 1,
    parentId: bMain.id,
    children: ['zone_m1', 'slab_m1', 'item_mc1'],
  })
  const mL2 = LevelNode.parse({
    id: 'level_m2',
    level: 2,
    parentId: bMain.id,
    children: ['zone_m2', 'slab_m2', 'item_mc2'],
  })

  // Sibling building at x = 20: lower level must stay protected when building_main is cut.
  const bSibling = BuildingNode.parse({
    id: 'building_sib',
    children: ['level_s0', 'level_s2'],
  })
  const sL0 = LevelNode.parse({
    id: 'level_s0',
    level: 0,
    parentId: bSibling.id,
    children: ['zone_s0', 'slab_s0', 'item_sc0'],
  })
  const sL2 = LevelNode.parse({
    id: 'level_s2',
    level: 2,
    parentId: bSibling.id,
    children: ['slab_s2'],
  })

  const nodes: Record<string, AnyNode> = {
    [bMain.id]: bMain,
    [mL0.id]: mL0,
    zone_m0: roomZone('zone_m0', mL0.id),
    slab_m0: slab('slab_m0', mL0.id),
    item_mc0: chair('item_mc0', mL0.id),
    [mL1.id]: mL1,
    zone_m1: roomZone('zone_m1', mL1.id),
    slab_m1: slab('slab_m1', mL1.id),
    item_mc1: chair('item_mc1', mL1.id),
    [mL2.id]: mL2,
    zone_m2: roomZone('zone_m2', mL2.id),
    slab_m2: slab('slab_m2', mL2.id, 'glass'),
    item_mc2: chair('item_mc2', mL2.id),
    [bSibling.id]: bSibling,
    [sL0.id]: sL0,
    zone_s0: roomZone('zone_s0', sL0.id),
    slab_s0: slab('slab_s0', sL0.id),
    item_sc0: chair('item_sc0', sL0.id),
    [sL2.id]: sL2,
    slab_s2: slab('slab_s2', sL2.id),
  }
  useScene.setState({ nodes: nodes as Record<AnyNodeId, AnyNode> })
  useViewer.setState({
    renderContext: 'editor',
    levelMode: 'stacked',
    wallMode: 'up',
    hideLevelsAboveSelection: true,
    showCeilingTops: false,
    walkthroughMode: false,
    isolatedZoneId: null,
    sectionEnabled: false,
    xrayFamily: null,
    selection: { buildingId: bMain.id, levelId: mL2.id, zoneId: null, selectedIds: [] },
  })

  const root = new THREE.Group()
  const mainGroup = new THREE.Group()
  const sibGroup = new THREE.Group()
  sibGroup.position.set(20, 0, 0)
  root.add(mainGroup, sibGroup)

  const geo = new THREE.BoxGeometry(0.6, 0.8, 0.6)
  geo.computeBoundingBox()
  const mat = new THREE.MeshStandardMaterial()
  const mountChair = (id: string, parent: THREE.Group, y: number) => {
    const lvlGroup = new THREE.Group()
    lvlGroup.position.set(0, y, 0)
    const mesh = new THREE.Mesh(geo, mat)
    mesh.userData.nodeId = id
    mesh.layers.enable(SCENE_LAYER)
    lvlGroup.add(mesh)
    parent.add(lvlGroup)
    return { lvlGroup, mesh }
  }

  const gM0 = mountChair('item_mc0', mainGroup, 0)
  const gM1 = mountChair('item_mc1', mainGroup, 3)
  const gM2 = mountChair('item_mc2', mainGroup, 6)
  const gS0 = mountChair('item_sc0', sibGroup, 0)
  const gS2 = new THREE.Group()
  gS2.position.set(0, 6, 0)
  sibGroup.add(gS2)

  sceneRegistry.nodes.set(bMain.id, mainGroup)
  sceneRegistry.nodes.set(bSibling.id, sibGroup)
  sceneRegistry.nodes.set(mL0.id, gM0.lvlGroup)
  sceneRegistry.nodes.set(mL1.id, gM1.lvlGroup)
  sceneRegistry.nodes.set(mL2.id, gM2.lvlGroup)
  sceneRegistry.nodes.set(sL0.id, gS0.lvlGroup)
  sceneRegistry.nodes.set(sL2.id, gS2)
  for (const lvl of [mL0.id, mL1.id, mL2.id, sL0.id, sL2.id]) sceneRegistry.byType.level.add(lvl)
  for (const [cid, mesh] of [
    ['item_mc0', gM0.mesh],
    ['item_mc1', gM1.mesh],
    ['item_mc2', gM2.mesh],
    ['item_sc0', gS0.mesh],
  ] as const) {
    sceneRegistry.nodes.set(cid, mesh)
    sceneRegistry.byType.item.add(cid)
  }
  root.updateMatrixWorld(true)

  const camera = new THREE.PerspectiveCamera(50, 16 / 9, 0.1, 1000)
  camera.layers.enable(SCENE_LAYER)
  camera.position.set(0, 10, 150)
  camera.lookAt(0, 3, 0)
  camera.updateMatrixWorld(true)

  const controller = createInteriorCullController()
  try {
    controller.update(camera, nodes as Record<AnyNodeId, AnyNode>, useViewer.getState())
    controller.update(camera, nodes as Record<AnyNodeId, AnyNode>, useViewer.getState())

    // Lower opaque-covered level 0 culls beyond 72 m; glass-covered level 1, cut level 2, and sibling building stay visible.
    expect(gM0.mesh.layers.isEnabled(SCENE_LAYER)).toBe(false)
    expect(gM1.mesh.layers.isEnabled(SCENE_LAYER)).toBe(true)
    expect(gM2.mesh.layers.isEnabled(SCENE_LAYER)).toBe(true)
    expect(gS0.mesh.layers.isEnabled(SCENE_LAYER)).toBe(true)

    // Approach to 68 m (inside 72 m enter, outside 62 m exit): hysteresis keeps level 0 culled.
    camera.position.set(0, 10, 68)
    camera.lookAt(0, 3, 0)
    camera.updateMatrixWorld(true)
    controller.update(camera, nodes as Record<AnyNodeId, AnyNode>, useViewer.getState())
    expect(gM0.mesh.layers.isEnabled(SCENE_LAYER)).toBe(false)

    // Approach to 55 m (< 62 m exit): level 0 restores immediately.
    camera.position.set(0, 10, 55)
    camera.lookAt(0, 3, 0)
    camera.updateMatrixWorld(true)
    controller.update(camera, nodes as Record<AnyNodeId, AnyNode>, useViewer.getState())
    expect(gM0.mesh.layers.isEnabled(SCENE_LAYER)).toBe(true)
  } finally {
    controller.restoreAll()
    geo.dispose()
    mat.dispose()
  }
})
