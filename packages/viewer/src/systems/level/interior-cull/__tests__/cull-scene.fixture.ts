import { afterEach, beforeEach } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  emitter,
  ItemNode,
  LevelNode,
  RoofNode,
  SiteNode,
  sceneRegistry,
  useScene,
  ZoneNode,
} from '@pascal-app/core'
import * as THREE from 'three'
import { daylightUniforms, setActiveDaylightAtmosphere } from '../../../../lib/daylight/runtime'
import { clearIsolation } from '../../../../lib/isolation'
import { useItemLightPool } from '../../../../store/use-item-light-pool'
import useViewer from '../../../../store/use-viewer'
import { isDistanceCulledNode } from '../suspension'
import { furnishTests } from './furnishing.fixture'

export type Ring = [number, number][]
export type Nodes = Record<AnyNodeId, AnyNode>

/** Starts every test of the file outdoors, on an empty registry and a plain view, and cleans up. */
export function isolateCullTests() {
  furnishTests()
  let previousViewer = useViewer.getState()
  beforeEach(() => {
    previousViewer = useViewer.getState()
    clearIsolation()
    setActiveDaylightAtmosphere(null)
    daylightUniforms.cameraOutside.value = 1
    sceneRegistry.clear()
    useViewer.setState({
      wallMode: 'up',
      levelMode: 'stacked',
      walkthroughMode: false,
      sectionEnabled: false,
      isolatedZoneId: null,
      hoveredId: null,
      ...cutAbove(null),
      selection: {
        ...previousViewer.selection,
        selectedIds: [],
        levelId: null,
      },
    })
  })
  afterEach(() => {
    clearIsolation()
    setActiveDaylightAtmosphere(null)
    daylightUniforms.cameraOutside.value = 1
    emitter.emit('thumbnail:after-capture', undefined)
    useItemLightPool.setState({
      registrations: new Map(),
      bakedCanvases: new Set(),
    })
    sceneRegistry.clear()
    useScene.setState({ nodes: {} as Nodes })
    useViewer.setState(previousViewer, true)
  })
}

export const rect = (x0: number, z0: number, x1: number, z1: number): Ring => [
  [x0, z0],
  [x1, z0],
  [x1, z1],
  [x0, z1],
]
export const square = (r: number) => rect(-r, -r, r, r)

/** Indexes nodes by id, the last of an id winning. Every parent lists the nodes that name it. */
export function graph(...list: AnyNode[]): Nodes {
  const nodes = Object.fromEntries(list.map((n) => [n.id, n])) as Nodes
  const children = new Map<string, string[]>()
  for (const { id, parentId } of Object.values(nodes)) {
    if (!parentId) continue
    children.set(parentId, [...(children.get(parentId) ?? []), id])
  }
  for (const [id, ids] of children) {
    const parent = nodes[id as AnyNodeId]
    if (parent) nodes[parent.id] = { ...parent, children: ids } as AnyNode
  }
  return nodes
}

export const withNodes = (nodes: Nodes, ...added: AnyNode[]) =>
  graph(...Object.values(nodes), ...added)

/** The scene as it stands once every system has built what it owes. */
export function loadBuilt(nodes: Record<string, AnyNode>) {
  useScene.setState({ nodes })
  useScene.setState({ dirtyNodes: new Set() })
}

export function makeItem(
  id: string,
  parentId: string,
  dims: [number, number, number] = [1, 1, 1],
  extra: Record<string, unknown> = {},
) {
  return ItemNode.parse({
    id,
    parentId,
    position: [0, 0, 0],
    scale: [1, 1, 1],
    asset: {
      id: `${id}_asset`,
      name: id,
      category: 'furniture',
      thumbnail: '/t.png',
      src: '/m.glb',
      dimensions: dims,
    },
    ...extra,
  })
}

export const makeRoom = (
  id: string,
  parentId: string,
  polygon: Ring,
  extra: Record<string, unknown> = {},
) =>
  ZoneNode.parse({
    id,
    parentId,
    name: 'Suite',
    enclosureStatus: 'enclosed',
    polygon,
    ...extra,
  })

export const ROOM_LEVEL = 'level_room'

/** One roofed storey, `ROOM_LEVEL`, that is a single room of `half` metres to each side. */
export function roofedRoom(half: number, ...contents: AnyNode[]) {
  const site = SiteNode.parse({ id: 'site_room' })
  const building = BuildingNode.parse({
    id: 'building_room',
    parentId: site.id,
  })
  const level = LevelNode.parse({
    id: ROOM_LEVEL,
    parentId: building.id,
    level: 0,
  })
  const roof = RoofNode.parse({ id: 'roof_room', parentId: level.id })
  return graph(
    site,
    building,
    level,
    makeRoom('zone_room', level.id, square(half)),
    roof,
    ...contents,
  )
}

/** Registers the item's own position and box, as its renderer mounts a model. */
export function mountItem(item: ItemNode, parent?: THREE.Object3D) {
  const group = new THREE.Group()
  const mesh = new THREE.Mesh(
    new THREE.BoxGeometry(...item.asset.dimensions),
    new THREE.MeshStandardMaterial(),
  )
  group.add(mesh)
  group.position.set(...item.position)
  parent?.add(group)
  group.updateWorldMatrix(true, true)
  sceneRegistry.nodes.set(item.id, group)
  sceneRegistry.byType.item!.add(item.id)
  return { group, mesh }
}

/** The viewer that hides the storeys above `levelId`, or none of them. */
export const cutAbove = (levelId: LevelNode['id'] | null, showCeilingTops = false) => ({
  hideLevelsAboveSelection: levelId !== null,
  showCeilingTops,
  selection: { ...useViewer.getState().selection, levelId },
})

export const culled = (...items: ItemNode[]) => items.map((item) => isDistanceCulledNode(item.id))

/** Which of the items are hidden: none, when a proof stops where it should. */
export const hiddenOf = (items: ItemNode[]) =>
  items.filter((item) => isDistanceCulledNode(item.id)).map((item) => item.id)

/** Counts how often the mesh of a node is measured. */
export function countGeometryReads(nodeId: string) {
  const mesh = sceneRegistry.nodes.get(nodeId)! as THREE.Mesh
  const geometry = mesh.geometry
  let reads = 0
  Object.defineProperty(mesh, 'geometry', {
    configurable: true,
    get() {
      reads++
      return geometry
    },
  })
  return () => reads
}
