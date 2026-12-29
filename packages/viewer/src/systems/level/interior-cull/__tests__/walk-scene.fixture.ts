import {
  LevelNode,
  RoofNode,
  SlabNode,
  sceneRegistry,
  useScene,
  WallNode,
  WindowNode,
} from '@pascal-app/core'
import * as THREE from 'three'
import { daylightUniforms } from '../../../../lib/daylight/runtime'
import useViewer from '../../../../store/use-viewer'
import { createInteriorCullController } from '../frame-controller'
import { graph, makeItem, makeRoom, rect, square, withNodes } from './cull-scene.fixture'

/** A walker in a 14 m open lobby looks up at a chair in the sealed suite over it. */
export function walkFixture() {
  const lower = LevelNode.parse({ id: 'level_lower', level: 0, height: 14 })
  const upperId = 'level_upper'
  const room = (id: string, name: string, x: number, parentId: string = upperId, extra = {}) =>
    makeRoom(`zone_${id}`, parentId, rect(x - 4, -4, x + 4, 4), {
      name,
      ...extra,
    })
  const make = (name: string, x: number, parentId: string = upperId, extra = {}) =>
    makeItem(`item_${name}`, parentId, [0.5, 0.5, 0.5], {
      position: [x, 0.5, 0],
      ...extra,
    })
  const roof = RoofNode.parse({ id: 'roof_walk', parentId: upperId })
  const chair = make('chair', 0)
  /** What the proofs of the suite must leave drawn: architecture first, then the open rooms. */
  const keep = [
    make('facade', 1, upperId, { metadata: { role: 'facade' } }),
    make('terrace', -10),
    make('gallery', 10),
    make('lower', 0, lower.id),
  ]
  const nodes = graph(
    lower,
    LevelNode.parse({ id: upperId, level: 1, height: 4 }),
    room('arrival', 'Arrival lobby', 0, lower.id, { enclosureStatus: 'open' }),
    room('suite', 'Suite', 0),
    room('gallery', 'Atrium gallery', 10),
    room('terrace', 'Terrace', -10),
    roof,
    chair,
    ...keep,
  )
  const upper = nodes[upperId] as LevelNode
  useScene.setState({ nodes })
  useViewer.setState({ walkthroughMode: true, walkthroughMovement: 'walk' })
  daylightUniforms.cameraOutside.value = 0
  const scene = new THREE.Scene()
  const geometry = new THREE.BoxGeometry(0.5, 0.5, 0.5)
  const material = new THREE.MeshBasicMaterial()
  const mount = (level: LevelNode, y: number) => {
    const group = new THREE.Group()
    group.position.y = y
    scene.add(group)
    sceneRegistry.nodes.set(level.id, group)
    sceneRegistry.byType.level!.add(level.id)
    return group
  }
  mount(lower, 0)
  mount(upper, 14)
  for (const item of [chair, ...keep]) {
    const mesh = new THREE.Mesh(geometry, material)
    mesh.position.set(...item.position)
    mesh.userData.nodeId = item.id
    mesh.castShadow = true
    sceneRegistry.nodes.get(item.parentId!)!.add(mesh)
    sceneRegistry.nodes.set(item.id, mesh)
    sceneRegistry.byType.item!.add(item.id)
  }
  scene.updateMatrixWorld(true)
  const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 500)
  camera.position.set(0, 2, 2)
  camera.lookAt(0, 14.5, 0)
  const controller = createInteriorCullController()
  return {
    nodes,
    upper,
    chair,
    keep,
    scene,
    camera,
    controller,
    roof,
    mount,
    dispose() {
      controller.restoreAll()
      geometry.dispose()
      material.dispose()
    },
  }
}

/** The same suite with a window and a drawn slab, the walker now more than 8 m below it. */
export function coveredSuite() {
  const f = walkFixture()
  const slab = SlabNode.parse({
    id: 'slab_suite',
    parentId: f.upper.id,
    polygon: square(4),
    elevation: 0.05,
    thickness: 0.25,
  })
  const wall = WallNode.parse({
    id: 'wall_suite',
    parentId: f.upper.id,
    start: [-4, 4],
    end: [4, 4],
  })
  const window = WindowNode.parse({
    id: 'window_suite',
    parentId: wall.id,
    position: [4, 1.5, 0],
  })
  const nodes = withNodes(f.nodes, wall, slab, window)
  useScene.setState({ nodes })
  const floor = new THREE.Mesh(new THREE.BoxGeometry(8, 0.25, 8), new THREE.MeshStandardMaterial())
  floor.position.y = -0.075
  floor.userData.nodeId = slab.id
  sceneRegistry.nodes.set(slab.id, floor)
  sceneRegistry.nodes.get(f.upper.id)!.add(floor)
  floor.updateWorldMatrix(true, true)
  f.camera.position.y = 5
  f.camera.lookAt(0, 14.5, 0)
  return {
    ...f,
    nodes,
    upper: nodes[f.upper.id] as LevelNode,
    floor,
    slab,
    dispose() {
      floor.geometry.dispose()
      floor.material.dispose()
      f.dispose()
    },
  }
}

/** How many linked copies of `source` are drawn beside the mounted copy `storey`. */
export function drawnCopies(storey: THREE.Object3D, source: THREE.Mesh) {
  const isCopy = (object: THREE.Object3D) => (object as THREE.Mesh).material === source.material
  const pool = storey.parent!.children.find((o) => o.userData.linkedTemplate && isCopy(o)) as
    | THREE.BatchedMesh
    | undefined
  if (pool)
    return Array.from({ length: pool.instanceCount }, (_, i) => pool.getVisibleAt(i)).filter(
      Boolean,
    ).length
  return Number(storey.getObjectByName('linked-level-structure')!.children.find(isCopy)!.visible)
}

/** Marks a mesh as a settled page of the node batcher that draws for `owners`. */
export function packedPage<T extends THREE.Mesh>(mesh: T, owners: string[], extra: object = {}) {
  mesh.userData = { nodeBatch: true, batchVersion: 1, templateNodeIds: owners, ...extra }
  return mesh
}
