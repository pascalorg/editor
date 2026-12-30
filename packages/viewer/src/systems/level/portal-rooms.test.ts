import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  CeilingNode,
  DoorNode,
  ItemNode,
  LevelNode,
  RoofNode,
  SlabNode,
  sceneRegistry,
  toggleDoorOpenState,
  useInteractive,
  useScene,
  WallNode,
  WindowNode,
  ZoneNode,
} from '@pascal-app/core'
import { create } from '@react-three/test-renderer'
import { createElement } from 'react'
import * as THREE from 'three'
import { daylightUniforms, setActiveDaylightAtmosphere } from '../../lib/daylight/runtime'
import { SCENE_LAYER } from '../../lib/layers'
import useViewer from '../../store/use-viewer'
import { compiledParts } from './__tests__/compiled-parts.fixture'
import { furnishTests } from './interior-cull/__tests__/furnishing.fixture'
import { createInteriorCullController } from './interior-cull/frame-controller'
import { isDistanceCulledNode, withDistanceCullSuspended } from './interior-cull/suspension'
import { InteriorCullSystem } from './interior-cull-system'

type Point = [number, number]
let previousViewer = useViewer.getState()
let outside = daylightUniforms.cameraOutside.value

const reset = () => {
  sceneRegistry.clear()
  useInteractive.setState({ doors: {}, doorAnimations: {}, windows: {}, windowAnimations: {} })
}
furnishTests()

beforeEach(() => {
  previousViewer = useViewer.getState()
  outside = daylightUniforms.cameraOutside.value
  reset()
})
afterEach(() => {
  reset()
  setActiveDaylightAtmosphere(null)
  daylightUniforms.cameraOutside.value = outside
  useScene.setState({ nodes: {} as Record<AnyNodeId, AnyNode> })
  useViewer.setState(previousViewer, true)
})

/** A room of solid walls whose only opening faces +z, a lounger outside, and an open hall by it. */
function suite(opening: DoorNode | WindowNode, leaf: THREE.Mesh, hall = 9) {
  const parentId = 'level_a'
  const square = (r: number): Point[] => [
    [-r, -r],
    [r, -r],
    [r, r],
    [-r, r],
  ]
  const wall = (id: string, start: Point, end: Point, children: string[] = []) =>
    WallNode.parse({ id, parentId, start, end, height: 4, thickness: 0.2, children })
  const item = (id: string, z: number) =>
    ItemNode.parse({
      id,
      parentId,
      position: [0, 1, z],
      asset: {
        id,
        name: id,
        category: 'furniture',
        thumbnail: '',
        src: '/a.glb',
        dimensions: [1, 1, 1],
      },
    })
  const corners = square(4)
  const walls = corners.map((start, i) =>
    wall(`wall_${i}`, start, corners[(i + 1) % 4]!, i === 2 ? [opening.id] : []),
  )
  const children = [
    ZoneNode.parse({
      id: 'zone_suite',
      name: 'Suite',
      parentId,
      polygon: square(3.96),
      enclosureStatus: 'enclosed',
    }),
    SlabNode.parse({ id: 'slab_a', parentId, polygon: square(5), thickness: 0.2, elevation: 0 }),
    CeilingNode.parse({ id: 'ceiling_a', parentId, polygon: square(5), height: 3 }),
    item('item_bed', 0),
    item('item_lounger', hall - 1),
    ...walls,
    ZoneNode.parse({
      id: 'zone_hall',
      name: 'Hall',
      parentId,
      polygon: [
        [-10, hall - 4],
        [-6, hall - 4],
        [-6, hall],
        [-10, hall],
      ],
      enclosureStatus: 'enclosed',
    }),
  ]
  const nodes = Object.fromEntries(
    [
      BuildingNode.parse({ id: 'building_a', children: [parentId] }),
      LevelNode.parse({
        id: parentId,
        level: 0,
        parentId: 'building_a',
        height: 4,
        children: children.map(({ id }) => id),
      }),
      ...children,
      opening,
    ].map((node) => [node.id, node as AnyNode]),
  )
  useScene.setState({ nodes: nodes as Record<AnyNodeId, AnyNode> })
  useScene.setState({ dirtyNodes: new Set() })
  useViewer.setState({
    levelMode: 'stacked',
    wallMode: 'up',
    hideLevelsAboveSelection: false,
    walkthroughMode: false,
    isolatedZoneId: null,
  })
  const root = new THREE.Group()
  const mount = (
    id: string,
    size: Point | number[],
    at: number[],
    parent: THREE.Object3D = root,
  ) => {
    const mesh = new THREE.Mesh(
      new THREE.BoxGeometry(...(size as [number, number, number])),
      new THREE.MeshBasicMaterial(),
    )
    mesh.position.set(...(at as [number, number, number]))
    parent.add(mesh)
    sceneRegistry.nodes.set(id, mesh)
    return mesh
  }
  sceneRegistry.nodes.set('building_a', new THREE.Group().add(root))
  sceneRegistry.nodes.set(parentId, root)
  const bed = mount('item_bed', [1, 1, 1], [0, 1, 0])
  const lounger = mount('item_lounger', [1, 1, 1], [0, 1, hall - 1])
  for (const id of ['item_bed', 'item_lounger']) sceneRegistry.byType.item!.add(id)
  mount('slab_a', [10, 0.2, 10], [0, 0, 0])
  const top = new THREE.Group()
  top.position.y = 3
  root.add(top)
  mount('ceiling_a', [10, 0.1, 10], [0, 0, 0], top).name = 'ceiling-cap'
  sceneRegistry.nodes.set('ceiling_a', top)
  const drawn = compiledParts(parentId)
  for (const [i, { id }] of walls.entries()) {
    const pose = new THREE.Object3D()
    pose.position.set([0, 4, 0, -4][i]!, 2, [-4, 0, 4, 0][i]!)
    const [x, z] = i % 2 ? [0.2, 8] : [8, 0.2]
    drawn.wall(id, new THREE.BoxGeometry(x, 4, z), new THREE.MeshBasicMaterial(), pose)
  }
  const hitBox = new THREE.Mesh(leaf.geometry, new THREE.MeshBasicMaterial({ visible: false }))
  hitBox.position.set(0, 2, 4)
  root.add(hitBox.add(leaf))
  sceneRegistry.nodes.set(opening.id, hitBox)

  const controller = createInteriorCullController()
  const shown = (mesh: THREE.Object3D) => mesh.layers.isEnabled(SCENE_LAYER)
  const step = (camera: THREE.Camera) => {
    camera.updateMatrixWorld()
    controller.update(camera, useScene.getState().nodes)
    // The lounger stands in the open, so no door or pane may ever hide it.
    expect(shown(lounger)).toBe(true)
    return shown(bed)
  }
  return { controller, step, bed, shown }
}

function leafMesh(slotId: string, material: THREE.Material) {
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 2, 0.04), material)
  mesh.userData.slotId = slotId
  return mesh
}

const cut = { parentId: 'wall_2', position: [4, 1, 0], width: 1, height: 2 }

function eyeAt(z: number) {
  const camera = new THREE.PerspectiveCamera(50, 1, 0.05, 200)
  camera.position.set(0, 1, z)
  camera.lookAt(0, 1, 0)
  return camera
}

test('a still camera sees the room on the frame its door is asked to open', () => {
  const door = DoorNode.parse({ id: 'door_suite', ...cut })
  const { controller, step, bed, shown } = suite(
    door,
    leafMesh('panel', new THREE.MeshStandardMaterial()),
  )
  const camera = eyeAt(12)
  try {
    expect(step(camera)).toBe(true)
    expect(step(camera)).toBe(false)
    expect(withDistanceCullSuspended(() => shown(bed))).toBe(true)
    expect(step(camera)).toBe(false)

    toggleDoorOpenState(door.id, { persist: false })
    expect(useInteractive.getState().doors[door.id]).toBeUndefined()
    expect(step(camera)).toBe(true)
    useInteractive.getState().cancelDoorAnimation(door.id)
    useInteractive.getState().setDoorOpenState(door.id, { swingAngle: 1.2 })
    for (let i = 0; i < 3; i++) expect(step(camera)).toBe(true)

    useInteractive.setState({ doors: {} })
    step(camera)
    expect(step(camera)).toBe(false)
    camera.position.z = 7.4
    expect(step(camera)).toBe(true)
    for (let i = 0; i < 3; i++) expect(step(camera)).toBe(true)

    const flat = new THREE.OrthographicCamera(-3, 3, 3, -3, 0.05, 200)
    flat.position.set(0, 1, 12)
    flat.lookAt(0, 1, 0)
    for (let i = 0; i < 3; i++) expect(step(flat)).toBe(true)
  } finally {
    controller.restoreAll()
  }
})

test('the mounted system wakes for a door although nothing else has changed', async () => {
  const door = DoorNode.parse({ id: 'door_suite', ...cut })
  const { bed, shown } = suite(door, leafMesh('panel', new THREE.MeshStandardMaterial()))
  setActiveDaylightAtmosphere({ skyRadiance: () => null } as never)
  daylightUniforms.cameraOutside.value = 1
  const renderer = await create(createElement(InteriorCullSystem), { camera: eyeAt(12) })
  try {
    await renderer.advanceFrames(6, 1 / 60)
    expect(shown(bed)).toBe(false)
    toggleDoorOpenState(door.id, { persist: false })
    await renderer.advanceFrames(1, 1 / 60)
    expect(shown(bed)).toBe(true)
  } finally {
    await renderer.unmount()
  }
})

test('a glazed or missing leaf never hides the room', () => {
  const solid = DoorNode.parse({ id: 'door_suite', ...cut })
  for (const door of [
    { ...solid, segments: [{ ...solid.segments[0]!, type: 'glass' as const }] },
    { ...solid, openingKind: 'opening' as const },
    { ...solid, swingAngle: 0.4 },
  ]) {
    reset()
    const { controller, step } = suite(door, leafMesh('panel', new THREE.MeshStandardMaterial()))
    for (let i = 0; i < 4; i++) expect(step(eyeAt(12))).toBe(true)
    controller.restoreAll()
  }
})

test('a room behind distant glass closes while its storey is still in range, outdoors only', () => {
  const material = new THREE.MeshStandardMaterial({ transparent: true, roughness: 0.1 })
  material.userData.isOpeningGlass = true
  const window = WindowNode.parse({ id: 'window_suite', ...cut })
  setActiveDaylightAtmosphere({ skyRadiance: () => null } as never)
  daylightUniforms.cameraOutside.value = 1
  // The hall keeps the storey within 22 m of an eye that is 46 m from the window.
  const { controller, step } = suite(window, leafMesh('glass', material), 30)
  const camera = eyeAt(50)
  try {
    expect(step(camera)).toBe(true)
    expect(step(camera)).toBe(false)
    daylightUniforms.cameraOutside.value = 0.9
    expect(step(camera)).toBe(true)
    daylightUniforms.cameraOutside.value = 1
    step(camera)
    expect(step(camera)).toBe(false)
    camera.position.z = 45.5
    expect(step(camera)).toBe(true)
    for (let i = 0; i < 3; i++) expect(step(camera)).toBe(true)
  } finally {
    controller.restoreAll()
  }
})

test('without storey tiers, a door in a shared wall hides the next room until it is asked to open', () => {
  const parentId = 'level_flat'
  const door = DoorNode.parse({ id: 'door_shared', parentId: 'wall_shared', position: [4, 1, 0] })
  const wall = (id: string, start: Point, end: Point, children: string[] = []) =>
    WallNode.parse({ id, parentId, start, end, height: 3, children })
  const shared = wall('wall_shared', [0, -4], [0, 4], [door.id])
  const room = (key: string, x: number) => {
    const walls = [
      wall(`wall_${key}1`, [0, -4], [x, -4]),
      wall(`wall_${key}2`, [x, -4], [x, 4]),
      wall(`wall_${key}3`, [x, 4], [0, 4]),
    ]
    const zone = ZoneNode.parse({
      id: `zone_${key}`,
      name: key,
      parentId,
      autoFromWalls: true,
      boundaryWallIds: [shared.id, ...walls.map(({ id }) => id)],
      polygon: [
        [0, -4],
        [x, -4],
        [x, 4],
        [0, 4],
      ],
    })
    return [zone, ...walls]
  }
  const bed = ItemNode.parse({
    id: 'item_bed',
    parentId,
    position: [2, 1, 0],
    asset: {
      id: 'bed',
      name: 'Bed',
      category: 'furniture',
      thumbnail: '',
      src: '/a.glb',
      dimensions: [1, 1, 1],
    },
  })
  const children = [
    ...room('left', -8),
    ...room('right', 8),
    shared,
    bed,
    RoofNode.parse({ id: 'roof_flat', parentId }),
  ]
  const nodes = Object.fromEntries(
    [
      LevelNode.parse({
        id: parentId,
        height: 3,
        level: 0,
        children: children.map(({ id }) => id),
      }),
      ...children,
      door,
    ].map((node) => [node.id, node as AnyNode]),
  )
  useScene.setState({ nodes: nodes as Record<AnyNodeId, AnyNode> })
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial())
  mesh.position.set(2, 1, 0)
  sceneRegistry.nodes.set(bed.id, mesh)
  sceneRegistry.byType.item!.add(bed.id)
  const hitBox = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial())
  sceneRegistry.nodes.set(door.id, hitBox.add(leafMesh('panel', new THREE.MeshStandardMaterial())))
  daylightUniforms.cameraOutside.value = 0
  const camera = new THREE.PerspectiveCamera()
  camera.position.set(-6, 1, 0)
  camera.lookAt(mesh.position)
  const controller = createInteriorCullController()
  const step = () => {
    controller.update(camera, nodes)
    return !isDistanceCulledNode(bed.id)
  }
  try {
    expect(step()).toBe(true)
    expect(step()).toBe(false)
    toggleDoorOpenState(door.id, { persist: false })
    expect(step()).toBe(true)
    useInteractive.getState().cancelDoorAnimation(door.id)
    step()
    expect(step()).toBe(false)
    camera.position.x = -3
    expect(step()).toBe(true)
  } finally {
    controller.restoreAll()
  }
})
