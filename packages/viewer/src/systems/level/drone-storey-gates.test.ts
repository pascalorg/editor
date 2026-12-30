import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  ItemNode,
  LevelNode,
  sceneRegistry,
  useScene,
  WallNode,
  ZoneNode,
} from '@pascal-app/core'
import * as THREE from 'three'
import { daylightUniforms } from '../../lib/daylight/runtime'
import { SCENE_LAYER } from '../../lib/layers'
import useViewer from '../../store/use-viewer'
import { furnishTests } from './interior-cull/__tests__/furnishing.fixture'
import { createInteriorCullController } from './interior-cull/frame-controller'
import { createLinkedLevelSyncState, syncLinkedLevels } from './linked-level-system'

const STOREY_M = 4
const LINKS = 15

let previousViewer: ReturnType<typeof useViewer.getState>
furnishTests()

beforeEach(() => {
  previousViewer = useViewer.getState()
  sceneRegistry.clear()
})
afterEach(() => {
  daylightUniforms.cameraOutside.value = 1
  sceneRegistry.clear()
  useScene.setState({ nodes: {} as Record<AnyNodeId, AnyNode> })
  useViewer.setState(previousViewer, true)
})

/** Suites and balconies around an atrium, repeated by linked storeys. */
function atriumTower() {
  const building = BuildingNode.parse({ id: 'building_atrium' })
  const proto = LevelNode.parse({
    id: 'level_proto',
    parentId: building.id,
    level: 0,
    height: STOREY_M,
  })
  const zone = (id: string, name: string, left: number, right: number, open = false) =>
    ZoneNode.parse({
      id: `zone_${id}`,
      name,
      parentId: proto.id,
      enclosureStatus: open ? 'open' : 'enclosed',
      polygon: [
        [left, -4],
        [right, -4],
        [right, 4],
        [left, 4],
      ],
    })
  const seat = (id: string, x: number) =>
    ItemNode.parse({
      id: `item_${id}`,
      parentId: proto.id,
      position: [x, 0, 0],
      asset: {
        id,
        name: id,
        category: 'seating',
        thumbnail: '/t.webp',
        src: '/m.glb',
        dimensions: [0.5, 0.9, 0.5],
      },
    })
  const wall = WallNode.parse({
    id: 'wall_balcony',
    parentId: proto.id,
    start: [4, -4],
    end: [4, 4],
  })
  const parts = { suite: seat('suite', 8), balcony: seat('balcony', 3), wall }
  const children = [
    zone('atrium', 'Atrium', -4, 4, true),
    zone('suite', 'Suite', 4, 12),
    ...Object.values(parts),
  ]
  proto.children = children.map(({ id }) => id) as typeof proto.children
  const links = Array.from({ length: LINKS }, (_, i) =>
    LevelNode.parse({
      id: `level_link${i}`,
      parentId: building.id,
      level: i + 1,
      height: STOREY_M,
      instanceOf: { prototypeLevelId: proto.id, rotationDeg: 0 },
    }),
  )
  building.children = [proto.id, ...links.map(({ id }) => id)] as typeof building.children
  const all = [building, proto, ...links, ...children] as AnyNode[]
  const nodes = Object.fromEntries(all.map((node) => [node.id, node]))
  useScene.setState({ nodes, dirtyNodes: new Set() })

  const root = new THREE.Group()
  sceneRegistry.nodes.set(building.id, root)
  for (const level of [proto, ...links]) {
    const group = new THREE.Group()
    group.position.y = level.level * STOREY_M
    root.add(group)
    sceneRegistry.nodes.set(level.id, group)
    sceneRegistry.byType.level!.add(level.id)
  }
  const meshes = Object.entries(parts).map(([name, node]) => {
    const mesh = new THREE.Mesh(
      new THREE.BoxGeometry(0.5, 0.9, 0.5),
      new THREE.MeshStandardMaterial(),
    )
    mesh.position.set(node.type === 'item' ? node.position[0] : 4, 0.5, 0)
    mesh.userData.nodeId = node.id
    sceneRegistry.nodes.get(proto.id)!.add(mesh)
    sceneRegistry.nodes.set(node.id, mesh)
    sceneRegistry.byType[node.type]!.add(node.id)
    return [name, mesh] as const
  })
  root.updateWorldMatrix(true, true)

  const camera = new THREE.PerspectiveCamera(68, 1.6, 0.1, 750)
  /** The storeys that draw each part, seen by an eye that looks up from `position`. */
  const seen = (movement: 'walk' | 'drone', position: [number, number, number]) => {
    useViewer.setState({
      levelMode: 'stacked',
      wallMode: 'up',
      walkthroughMode: true,
      walkthroughMovement: movement,
      hideLevelsAboveSelection: false,
      isolatedZoneId: null,
      hoveredId: null,
    })
    camera.position.set(...position)
    camera.lookAt(0, position[1] + 60, -1)
    camera.updateMatrixWorld()
    const state = createLinkedLevelSyncState(true)
    const controller = createInteriorCullController()
    controller.update(camera, nodes)
    syncLinkedLevels(state, camera, 900)
    const shown = Object.fromEntries(
      meshes.map(([name, mesh]) => {
        const batch = root.children.find(
          (object) =>
            object.userData.linkedTemplate && (object as THREE.Mesh).material === mesh.material,
        ) as THREE.BatchedMesh
        const copies = Array.from({ length: LINKS }, (_, i) => i).filter((i) =>
          batch.getVisibleAt(i),
        )
        const own = mesh.layers.isEnabled(SCENE_LAYER) ? [0] : []
        return [name, [...own, ...copies.map((i) => i + 1)]]
      }),
    )
    controller.restoreAll()
    for (const child of [...root.children]) if (child.userData.linkedTemplate) root.remove(child)
    return shown as Record<keyof typeof parts, number[]>
  }
  return { seen }
}

const every = Array.from({ length: LINKS + 1 }, (_, i) => i)

test('a Drone inside the atrium keeps the gates of Walk, whichever way it looks', () => {
  const { seen } = atriumTower()
  daylightUniforms.cameraOutside.value = 0
  for (const storey of [0, 5, 9]) {
    const eye: [number, number, number] = [0, storey * STOREY_M + 1.6, 0]
    const drone = seen('drone', eye)
    expect(drone).toEqual(seen('walk', eye))
    expect(drone.suite).toEqual(every.filter((i) => Math.abs(i - storey) <= 1))
    // What faces the void is never taken for a room.
    expect(drone.balcony).toEqual(every)
    expect(drone.wall).toEqual(every)
  }
})

test('a Drone outside sees every storey within reach of the glass, and the whole shell', () => {
  const { seen } = atriumTower()
  const near = seen('drone', [0, 30, 20])
  expect(near).toEqual({ suite: every, balcony: every, wall: every })
  const far = seen('drone', [0, 30, 200])
  expect(far).toEqual({ suite: [], balcony: every, wall: every })
})
