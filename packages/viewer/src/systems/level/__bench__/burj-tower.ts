import {
  type AnyNode,
  BuildingNode,
  ItemNode,
  LevelNode,
  RoofNode,
  SiteNode,
  sceneRegistry,
  useScene,
  ZoneNode,
} from '@pascal-app/core'
import * as THREE from 'three'
import type { RoomGIGrid } from '../../../lib/daylight/room-gi-grid'
import { LayerPassIndex } from '../../../lib/layer-pass'
import { SCENE_LAYER } from '../../../lib/layers'
import { createInteriorCullController } from '../interior-cull/frame-controller'

const STOREY = 3.5
const CELL = 6

type Room = Parameters<RoomGIGrid['tick']>[2][number]

/**
 * A Burj-sized tower seen from outside: 28 storeys, 500 rooms, 5,000 culled furnishings of two
 * meshes each, 400 exterior props and 600 hidden linked branches. The scene is observed and the
 * cull state comes from the real controller, as in the live viewer.
 */
export function burjFixture({ storeys = 28, rooms = 500, items = 5000 } = {}) {
  const scene = new THREE.Scene()
  const geometry = new THREE.BoxGeometry(0.6, 0.6, 0.6)
  const material = new THREE.MeshStandardMaterial()
  const mesh = () => new THREE.Mesh(geometry, material)
  const nodes: Record<string, AnyNode> = {}
  const register = (node: AnyNode, object: THREE.Object3D, parent: THREE.Object3D) => {
    nodes[node.id] = node
    sceneRegistry.nodes.set(node.id, object)
    sceneRegistry.byType[node.type]?.add(node.id)
    parent.add(object)
    return object
  }
  const perFloor = Math.ceil(rooms / storeys)
  const side = Math.ceil(Math.sqrt(perFloor))
  const levelIds = Array.from({ length: storeys }, (_, i) => `level_burj${i}`)
  const site = register(
    SiteNode.parse({ id: 'site_burj', children: ['building_burj'] }),
    new THREE.Group(),
    scene,
  )
  const building = register(
    BuildingNode.parse({ id: 'building_burj', parentId: 'site_burj', children: levelIds }),
    new THREE.Group(),
    site,
  )
  const volumes: Room[] = []
  const objects: THREE.Object3D[] = []
  let made = 0
  for (const [i, id] of levelIds.entries()) {
    const children: string[] = []
    const level = new THREE.Group()
    level.position.y = i * STOREY
    const levelRooms = Math.min(perFloor, rooms - volumes.length)
    const parts: [AnyNode, THREE.Object3D][] = []
    for (let r = 0; r < levelRooms; r++) {
      const x = (r % side) * CELL
      const z = Math.floor(r / side) * CELL
      const polygon: [number, number][] = [
        [x, z],
        [x + CELL, z],
        [x + CELL, z + CELL],
        [x, z + CELL],
      ]
      const zone = ZoneNode.parse({
        id: `zone_${i}_${r}`,
        parentId: id,
        name: 'Suite',
        enclosureStatus: 'enclosed',
        polygon,
      })
      parts.push([zone, new THREE.Group()])
      volumes.push({
        zone,
        levelIndex: i,
        portals: [],
        enclosed: true,
        skyVisibility: 1,
        centroid: new THREE.Vector3(x + CELL / 2, i * STOREY, z + CELL / 2),
        bounds: new THREE.Box3(
          new THREE.Vector3(x, i * STOREY, z),
          new THREE.Vector3(x + CELL, i * STOREY + 3, z + CELL),
        ),
      } as unknown as Room)
      const share = Math.floor((items * volumes.length) / rooms) - made
      for (let n = 0; n < share; n++, made++) {
        const position: [number, number, number] = [
          x + 1 + (n % 4) * 1.2,
          0,
          z + 1 + (Math.floor(n / 4) % 4) * 1.2,
        ]
        const item = ItemNode.parse({
          id: `item_${made}`,
          parentId: id,
          position,
          asset: {
            id: `asset_${made}`,
            name: 'Chair',
            category: 'furniture',
            thumbnail: '',
            src: '/m.glb',
            dimensions: [0.6, 0.6, 0.6],
          },
        })
        const group = new THREE.Group()
        group.position.fromArray(position)
        group.add(mesh(), mesh())
        objects.push(group)
        parts.push([item, group])
      }
    }
    if (i === storeys - 1)
      parts.push([RoofNode.parse({ id: 'roof_burj', parentId: id }), new THREE.Group()])
    for (const [node] of parts) children.push(node.id)
    register(
      LevelNode.parse({ id, parentId: 'building_burj', level: i, children }),
      level,
      building,
    )
    for (const [node, object] of parts) register(node, object, level)
  }
  for (let i = 0; i < 400; i++) {
    const tree = new THREE.Group()
    tree.position.set(-20 - (i % 20) * 3, 0, Math.floor(i / 20) * 3)
    tree.add(mesh(), mesh())
    sceneRegistry.nodes.set(`tree_burj${i}`, tree)
    sceneRegistry.byType.tree?.add(`tree_burj${i}`)
    site.add(tree)
  }
  const proxy = new THREE.Group()
  proxy.userData.linkedLevelProxy = true
  for (let i = 0; i < 600; i++) {
    const visual = new THREE.Group()
    visual.userData.linkedVisual = true
    visual.visible = false
    visual.position.set((i % 24) + 0.5, Math.floor(i / 24) * STOREY, 40)
    visual.add(mesh())
    proxy.add(visual)
  }
  building.add(proxy)
  scene.updateMatrixWorld(true)
  useScene.setState({ nodes: nodes as ReturnType<typeof useScene.getState>['nodes'] })
  const index = new LayerPassIndex(scene, [SCENE_LAYER])
  const controller = createInteriorCullController()
  const cull = () => controller.update(new THREE.Vector3(0, 0, 160), nodes)
  cull()
  return {
    scene,
    nodes,
    rooms: volumes,
    items: objects,
    cull,
    dispose() {
      controller.restoreAll()
      index.dispose()
      geometry.dispose()
      material.dispose()
      sceneRegistry.clear()
      useScene.setState({ nodes: {} })
    },
  }
}
