import {
  type AnyNode,
  BuildingNode,
  clearSceneHistory,
  createTerrainField,
  encodeTerrainField,
  LevelNode,
  nodeRegistry,
  SiteNode,
  SlabNode,
  sceneRegistry,
  TerrainTileNode,
  useScene,
} from '@pascal-app/core'
import { exportSceneToGlb } from '@pascal-app/editor'
import {
  buildFirstPersonColliderWorldFromRegistry,
  buildGlbColliderWorld,
  generateSlabGeometry,
  SITE_GROUND,
  useViewer,
} from '@pascal-app/viewer'
import { act, create } from '@react-three/test-renderer'
import { Group, Mesh, MeshStandardMaterial, type Object3D, Raycaster, Vector3 } from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { rampDefinition } from '../../ramp/definition'
import { buildRampGeometry } from '../../ramp/geometry'
import { slabDefinition } from '../../slab/definition'
import { SiteRenderer } from '../renderer'

export type Point = [number, number]
export type GroundKind = 'flat' | 'sculpted' | 'tiled'

export const rect = (x0: number, z0: number, x1: number, z1: number): Point[] => [
  [x0, z0],
  [x1, z0],
  [x1, z1],
  [x0, z1],
]

/** A 32 m lot round the origin, as a plane, one heightfield or four tiles; level but for a `height` by place. */
export function lot(
  name: string,
  kind: GroundKind,
  height: number | ((x: number, z: number) => number) = 0,
): AnyNode[] {
  const id = `site_${name}`
  const polygon = { type: 'polygon', points: rect(-16, -16, 16, 16) }
  const level = (origin: Point, cols: number, spacing: number) => {
    const field = createTerrainField({ origin, cols, rows: cols, spacing })
    const heightAt = typeof height === 'number' ? () => height : height
    for (let i = 0; i < field.heights.length; i++)
      field.heights[i] = Math.round(
        heightAt(origin[0] + (i % cols) * spacing, origin[1] + Math.floor(i / cols) * spacing) /
          field.step,
      )
    return encodeTerrainField(field)
  }
  if (kind === 'sculpted')
    return [SiteNode.parse({ id, polygon, terrain: level([-16, -16], 33, 1) })]
  if (kind === 'flat') return [SiteNode.parse({ id, polygon })]
  const tiles = [-1, 0].flatMap((ix) =>
    [-1, 0].map((iz) =>
      TerrainTileNode.parse({
        id: `terrain-tile_${name}_${ix + 1}_${iz + 1}`,
        parentId: id,
        ix,
        iz,
        heights: level([ix * 32, iz * 32], 65, 0.5).heights,
      }),
    ),
  )
  const children = tiles.map((tile) => tile.id)
  return [SiteNode.parse({ id, polygon, terrainVersion: 2, children }), ...tiles]
}

type Storey = { level?: number; slabs: object[]; y?: number }

/** A building on a Site, with the slabs of each of its storeys. */
export function house(site: string, pose: object, ...storeys: Storey[]): AnyNode[] {
  const building = BuildingNode.parse({
    id: `building_${site}`,
    parentId: `site_${site}`,
    ...pose,
  })
  return [
    building,
    ...storeys.flatMap(({ level = 0, slabs, y }, i) => {
      const storey = LevelNode.parse({
        id: `level_${site}${i}`,
        parentId: building.id,
        level,
        ...(y === undefined ? {} : { baseElevation: y, height: 3 }),
      })
      return [
        storey,
        ...slabs.map((slab, j) =>
          SlabNode.parse({ id: `slab_${site}${i}${j}`, parentId: storey.id, ...slab }),
        ),
      ]
    }),
  ] as AnyNode[]
}

const before = { scene: useScene.getState(), viewer: useViewer.getState() }
const restoreRegistry = nodeRegistry._snapshot()

const { requestAnimationFrame, cancelAnimationFrame, FileReader } = globalThis

/** Bun has no FileReader; the exporter reads its own blobs with one. */
class BlobReader {
  result?: ArrayBuffer
  onloadend?: () => void
  async readAsArrayBuffer(blob: Blob) {
    this.result = await blob.arrayBuffer()
    this.onloadend?.()
  }
}

export function openGround() {
  Object.assign(globalThis, {
    requestAnimationFrame: (run: FrameRequestCallback) => {
      run(0)
      return 0
    },
    cancelAnimationFrame: () => {},
    FileReader: BlobReader,
  })
}

export function resetGround() {
  Object.assign(globalThis, { requestAnimationFrame, cancelAnimationFrame, FileReader })
  sceneRegistry.clear()
  restoreRegistry()
  useScene.setState(before.scene, true)
  useViewer.setState(before.viewer, true)
  clearSceneHistory()
}

/** Sets a scene whose parents all know their children, as a loaded one does. */
export function setScene(...list: AnyNode[]) {
  const nodes = Object.fromEntries(
    list.map((node) => {
      const children = list.filter((child) => child.parentId === node.id).map(({ id }) => id)
      return [node.id, children.length ? { ...node, children } : node]
    }),
  ) as Record<string, AnyNode>
  useScene.setState({ nodes } as never)
  return nodes
}

/**
 * The objects the walk reads, each where it is drawn: a building in its own pose, its storeys at
 * their height, and the slabs as they are built. `siteY` lays the Sites over each other apart.
 */
export function mountScene(nodes: Record<string, AnyNode>, siteY: Record<string, number> = {}) {
  for (const definition of [slabDefinition, rampDefinition])
    if (!nodeRegistry.has(definition.kind)) nodeRegistry._register(definition as never)
  const scene = new Group()
  for (const node of Object.values(nodes)) {
    const root = new Group()
    if (node.type === 'site') root.position.y = siteY[node.id] ?? 0
    if (node.type === 'building') {
      root.position.fromArray(node.position)
      root.rotation.set(...(node.rotation as [number, number, number]))
    }
    if (node.type === 'level') root.position.y = node.baseElevation ?? 0
    if (node.type === 'ramp') root.add(buildRampGeometry(node))
    if (node.type === 'slab') {
      // A pit is built up from its floor, and hung at the height of it.
      if (node.recessed) root.position.y = node.elevation
      root.add(
        new Mesh(
          generateSlabGeometry(node, { walls: [], siblingSlabs: [] }),
          new MeshStandardMaterial(),
        ),
      )
    }
    sceneRegistry.nodes.set(node.id, root)
    sceneRegistry.byType[node.type]?.add(node.id)
  }
  for (const node of Object.values(nodes))
    (sceneRegistry.nodes.get(node.parentId ?? '') ?? scene).add(sceneRegistry.nodes.get(node.id)!)
  scene.updateMatrixWorld(true)
  return scene
}

/** Whether a triangle of the surface lies over or under a place. */
function covers(surface: Mesh, [x, z]: Point): boolean {
  const position = surface.geometry.getAttribute('position')
  const index = surface.geometry.getIndex()
  const corner = (i: number) =>
    new Vector3()
      .fromBufferAttribute(position, index ? index.getX(i) : i)
      .applyMatrix4(surface.matrixWorld)
  for (let i = 0; i < (index ? index.count : position.count); i += 3) {
    const [a, b, c] = [corner(i), corner(i + 1), corner(i + 2)]
    const side = (p: Vector3, q: Vector3) => (q.x - p.x) * (z - p.z) - (q.z - p.z) * (x - p.x)
    const sides = [side(a, b), side(b, c), side(c, a)]
    if (Math.abs(sides[0]! + sides[1]! + sides[2]!) < 1e-9) continue
    if (sides.every((s) => s >= 0) || sides.every((s) => s <= 0)) return true
  }
  return false
}

/** Draws the ground of one Site, and reads what is drawn of it while it stands. */
async function withDrawnGround<T>(site: AnyNode, read: (surfaces: Mesh[]) => T): Promise<T> {
  const renderer = await create(<SiteRenderer node={site as SiteNode} />)
  try {
    await act(async () =>
      useViewer.setState({ belowGrade: false, gradeStanding: 'at-grade', groundMode: 'auto' }),
    )
    await renderer.advanceFrames(6, 0.05)
    const scene = renderer.scene.instance as Object3D
    scene.updateMatrixWorld(true)
    const surfaces: Mesh[] = []
    scene.traverse((object) => {
      if (object.userData[SITE_GROUND] === 'solid' && object.visible) surfaces.push(object as Mesh)
    })
    return read(surfaces)
  } finally {
    await renderer.unmount()
  }
}

/** Says of each place whether the drawn ground of a Site lies there. */
export const drawnGround = (site: AnyNode, places: Point[]): Promise<boolean[]> =>
  withDrawnGround(site, (surfaces) =>
    places.map((place) => surfaces.some((surface) => covers(surface, place))),
  )

/** {@link mountScene} with the ground of its Site as the page draws it, to be written to a file. */
export async function mountDrawnScene(nodes: Record<string, AnyNode>, siteId = 'site_a') {
  const ground = await withDrawnGround(nodes[siteId]!, (surfaces) =>
    surfaces
      .filter(({ userData }) => userData.pascalExport !== 'strip')
      .map((surface) => {
        const geometry = surface.geometry.clone().applyMatrix4(surface.matrixWorld)
        return new Mesh(geometry, new MeshStandardMaterial())
      }),
  )
  if (ground.length === 0) throw new Error('no ground was drawn')
  sceneRegistry.clear()
  const scene = mountScene(nodes)
  sceneRegistry.nodes.get(siteId)!.add(...ground)
  scene.updateMatrixWorld(true)
  return scene
}

export type World = { mesh: Mesh; dispose: () => void }
export const live = async (): Promise<World> => buildFirstPersonColliderWorldFromRegistry()!

/** The world of the walk in a published scene: written to a file, and read back from it. */
export async function published(scene: Group): Promise<World> {
  const file = await exportSceneToGlb(scene, useScene.getState().nodes, { purpose: 'viewer' })
  return buildGlbColliderWorld((await new GLTFLoader().parseAsync(file, '')).scene)!
}

export const floorUnder = ({ mesh }: World, [x, z]: Point, from = 50) =>
  new Raycaster(new Vector3(x, from, z), new Vector3(0, -1, 0)).intersectObject(mesh, false)[0]
    ?.point.y
