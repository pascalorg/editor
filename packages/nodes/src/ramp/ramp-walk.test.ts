import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  clearSceneHistory,
  LevelNode,
  nodeRegistry,
  planRampCreation,
  RampNode,
  SiteNode,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import { exportSceneToGlb } from '@pascal-app/editor'
import {
  buildFirstPersonColliderWorldFromRegistry,
  buildGlbColliderWorld,
} from '@pascal-app/viewer'
import {
  BufferAttribute,
  BufferGeometry,
  Group,
  Mesh,
  MeshStandardMaterial,
  Raycaster,
  Vector3,
} from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { createBuiltinGeometryBuilder } from '../geometry'
import { rampDefinition } from './definition'
import { buildRampGeometry } from './geometry'

const SITE = 'site_r'
const RAMP = 'ramp_r'
const LENGTH = 10
const restoreRegistry = nodeRegistry._snapshot()
const before = useScene.getState()
const { requestAnimationFrame: raf, FileReader: reader } = globalThis

/** Bun has no FileReader; the exporter reads its own blobs with one. */
class BlobReader {
  result?: ArrayBuffer
  onloadend?: () => void
  async readAsArrayBuffer(blob: Blob) {
    this.result = await blob.arrayBuffer()
    this.onloadend?.()
  }
}

beforeEach(() => {
  globalThis.requestAnimationFrame = ((run: FrameRequestCallback) => {
    run(0)
    return 0
  }) as typeof requestAnimationFrame
  globalThis.FileReader = BlobReader as unknown as typeof FileReader
})
const releases: Array<() => void> = []
afterEach(() => {
  for (const release of releases.splice(0)) release()
  sceneRegistry.clear()
  restoreRegistry()
  useScene.setState(before)
  clearSceneHistory()
  globalThis.requestAnimationFrame = raf
  globalThis.FileReader = reader
})

type Layout = { yawDeg: number; width: number; endHeight: number; level: boolean }

/** A ramp falling from grade over 10 m from the origin of a flat lot, and a place along and across it. */
function layRamp({ yawDeg, width, endHeight, level }: Layout) {
  const yaw = (yawDeg * Math.PI) / 180
  const [dx, dz] = [Math.cos(yaw), Math.sin(yaw)]
  const at = (along: number, across = 0): [number, number] => [
    dx * along - dz * across,
    dz * along + dx * across,
  ]
  nodeRegistry._register(rampDefinition as never)
  const storey = LevelNode.parse({ id: 'level_g', parentId: SITE, level: 0 })
  const site = SiteNode.parse({
    id: SITE,
    terrainVersion: 2,
    children: level ? [storey.id] : [],
    polygon: {
      type: 'polygon',
      points: [
        [-25, -25],
        [25, -25],
        [25, 25],
        [-25, 25],
      ],
    },
  })
  useScene.getState().setScene({ [SITE]: site, ...(level ? { [storey.id]: storey } : {}) }, [SITE])
  const ramp = RampNode.parse({
    id: RAMP,
    parentId: SITE,
    start: at(0),
    segments: [{ type: 'line', end: at(LENGTH) }],
    width,
    endHeight,
    startTransition: 0,
    endTransition: 0,
  })
  const { create = [], update = [] } = planRampCreation(ramp, useScene.getState().nodes)
  useScene.getState().applyNodeChanges({ create, update } as never)
  const { nodes } = useScene.getState()
  const build = createBuiltinGeometryBuilder(nodes)
  const scene = new Group()
  for (const node of Object.values(nodes) as AnyNode[]) {
    const root = new Group()
    if (node.id === RAMP) root.add(buildRampGeometry(node as RampNode))
    else if (node.type === 'terrain-tile')
      for (const { positions, normals, indices } of build(node)?.parts ?? []) {
        const geometry = new BufferGeometry()
        geometry.setAttribute('position', new BufferAttribute(positions, 3))
        geometry.setAttribute('normal', new BufferAttribute(normals, 3))
        geometry.setIndex(new BufferAttribute(indices!, 1))
        root.add(new Mesh(geometry, new MeshStandardMaterial()))
      }
    sceneRegistry.nodes.set(node.id, root)
    sceneRegistry.byType[node.type]?.add(node.id)
  }
  for (const node of Object.values(nodes) as AnyNode[])
    (sceneRegistry.nodes.get(node.parentId ?? '') ?? scene).add(sceneRegistry.nodes.get(node.id)!)
  scene.updateMatrixWorld(true)
  return { scene, at, deckAt: (along: number) => (endHeight * along) / LENGTH }
}

type World = { mesh: Mesh; dispose: () => void }
const live = async (): Promise<World> => buildFirstPersonColliderWorldFromRegistry()!
/** The world of the walk in a published scene: written to a file, and read back from it. */
async function published(scene: Group): Promise<World> {
  const { nodes } = useScene.getState()
  const file = await exportSceneToGlb(scene, nodes, { purpose: 'viewer' })
  const loaded = await new GLTFLoader().parseAsync(file, '')
  return buildGlbColliderWorld(loaded.scene)!
}

function floorUnder({ mesh }: World, x: number, z: number) {
  const ray = new Raycaster(new Vector3(x, 50, z), new Vector3(0, -1, 0))
  return ray.intersectObject(mesh, false)[0]?.point.y
}

const layouts: [string, Layout][] = [
  ['straight', { yawDeg: 0, width: 3, endHeight: -1, level: false }],
  ['narrow', { yawDeg: 0, width: 1.2, endHeight: -1, level: false }],
  ['rotated', { yawDeg: 33, width: 3, endHeight: -1, level: false }],
  ['narrow and rotated', { yawDeg: 33, width: 1.2, endHeight: -1, level: false }],
]
const cases = (
  [
    ['live', live],
    ['published', published],
  ] as const
).flatMap(([name, world]) =>
  layouts.flatMap(([shape, layout]) =>
    [false, true].map(
      (level) =>
        [
          `${shape}${level ? ', by an empty ground floor' : ''} (${name})`,
          { ...layout, level },
          world,
        ] as const,
    ),
  ),
)

describe('a ramp dug into the ground', () => {
  test.each(cases)('is walked on its deck: %s', async (_, layout, build) => {
    const { scene, at, deckAt } = layRamp(layout)
    const edge = layout.width / 2 - 0.15
    const world = await build(scene)
    releases.push(world.dispose)
    for (const [along, across] of [
      [5, 0],
      [5, edge],
      [5, -edge],
      [2.3, edge],
      [LENGTH - 0.2, 0],
      [LENGTH - 0.2, edge],
      [LENGTH - 0.2, -edge],
    ] as const)
      expect(floorUnder(world, ...at(along, across)), `${along} m, ${across} m`).toBeCloseTo(
        deckAt(along),
        4,
      )
    // Ground that is a cell and more away is as it was.
    for (const [along, across] of [
      [5, layout.width / 2 + 1],
      [5, -layout.width / 2 - 1],
      [-1, 0],
      [LENGTH + 1, 0],
    ] as const)
      expect(floorUnder(world, ...at(along, across))).toBeCloseTo(0, 4)
  })
})
