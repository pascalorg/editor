import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  createTerrainField,
  encodeTerrainField,
  quantize,
  SiteNode,
  useScene,
} from '@pascal-app/core'
import { SITE_GROUND, SITE_HORIZON, useViewer } from '@pascal-app/viewer'
import { useFrame } from '@react-three/fiber'
import { act, create } from '@react-three/test-renderer'
import type { Mesh, Object3D, PlaneGeometry } from 'three'
import type { MeshStandardNodeMaterial } from 'three/webgpu'
import { SiteRenderer } from './renderer'
import { HORIZON_PLANE_Y } from './terrain-geometry'

const lotPoints: [number, number][] = [
  [-10, -10],
  [10, -10],
  [10, 10],
  [-10, 10],
]

/** Ground that falls from 3 m in the north to 1 m under the datum in the south. */
function slope() {
  const field = createTerrainField({ origin: [-12, -12], cols: 25, rows: 25, spacing: 1 })
  for (let j = 0; j < field.rows; j++)
    for (let i = 0; i < field.cols; i++)
      field.heights[j * field.cols + i] = quantize(field, 3 - j / 6)
  return encodeTerrainField(field)
}

function site(fields: Partial<SiteNode> = {}) {
  const node = SiteNode.parse({
    id: 'site_lot',
    polygon: { type: 'polygon', points: lotPoints },
    ...fields,
  })
  useScene.setState({ nodes: { [node.id]: node } as Record<AnyNodeId, AnyNode> })
  return node
}

let previous: {
  viewer: ReturnType<typeof useViewer.getState>
  scene: ReturnType<typeof useScene.getState>
}
beforeEach(() => {
  previous = { viewer: useViewer.getState(), scene: useScene.getState() }
})
afterEach(() => {
  useViewer.setState(previous.viewer, true)
  useScene.setState(previous.scene, true)
})

async function mount(node: SiteNode) {
  const renderer = await create(<SiteRenderer node={node} />)
  await renderer.advanceFrames(1, 0.05)
  const group = () => renderer.scene.instance.children[0] as Object3D
  return {
    renderer,
    children: () => group().children as Mesh[],
    named: (name: string) => group().getObjectByName(name) as Mesh | undefined,
    horizon: () =>
      (group().children as Mesh[]).filter(
        (mesh) => mesh.userData[SITE_HORIZON] && mesh.userData[SITE_GROUND] === 'solid',
      ),
  }
}

const coast = { levelM: 0.25, extent: 'coast', shoreDirection: 'south' } as const
const house = {
  id: 'ctx_1',
  baseElevationM: 0,
  heightM: 9,
  footprint: [
    [30, -60],
    [42, -60],
    [42, -48],
    [30, -48],
  ] as [number, number][],
}

test.each([false, true])(
  'a site that says nothing of its surroundings keeps the plain ground and the flat horizon (terrain: %p)',
  async (withTerrain) => {
    const node = site(withTerrain ? { terrain: slope() } : {})
    const saved = structuredClone(node)
    const { renderer, children, named, horizon } = await mount(node)
    const [disc] = horizon()
    expect(horizon()).toHaveLength(1)
    expect(disc!.name).toBe('')
    if (!withTerrain) expect(disc!.position.y).toBe(HORIZON_PLANE_Y)
    for (const name of ['horizon', 'site-water', 'surrounding-massing-group'])
      expect(named(name)).toBeUndefined()
    const lot = children().find((mesh) => mesh.userData[SITE_GROUND] === 'solid')!
    const material = lot.material as MeshStandardNodeMaterial
    expect(material.colorNode).toBeNull()
    expect(material.normalNode).toBeNull()
    expect(node).toEqual(saved)
    expect(useScene.getState().nodes[node.id]).toEqual(saved)
    await renderer.unmount()
  },
)

test('a coast draws its land out to the horizon in place of the disc, and its sea on the group of the site', async () => {
  const flat = await mount(site())
  const plainCount = flat.children().length
  await flat.renderer.unmount()

  const { renderer, children, named, horizon } = await mount(site({ water: coast }))
  expect(horizon()).toHaveLength(1)
  expect(horizon()[0]).toBe(named('horizon')!)
  expect(horizon()[0]!.userData.pascalExport).toBe('strip')
  // What the viewer takes for the sea an eye dives into: a plane at the level of the water.
  const sea = children().filter(
    (mesh) => (mesh.geometry as PlaneGeometry | undefined)?.type === 'PlaneGeometry',
  )
  expect(sea).toHaveLength(1)
  expect(sea[0]!.position.y).toBe(coast.levelM)
  expect((sea[0]!.material as MeshStandardNodeMaterial).userData.noRooms).toBe(true)
  expect(sea[0]!.castShadow).toBe(false)
  expect(children()).toHaveLength(plainCount + 1)

  // A level below grade is looked at through the ground: no sea and no land over it.
  await act(async () => useViewer.setState({ belowGrade: true }))
  expect(named('horizon')).toBeUndefined()
  expect(horizon()).toHaveLength(1)
  expect(horizon()[0]!.position.y).toBe(Math.min(HORIZON_PLANE_Y, coast.levelM - 1))
  expect(children()).toHaveLength(plainCount)

  // One only partly below it, in the side of a hill: the ground stands round the house still.
  await act(async () => useViewer.setState({ gradeStanding: 'partly-below-grade' }))
  expect(horizon()[0]).toBe(named('horizon')!)
  expect(children()).toHaveLength(plainCount + 1)
  await renderer.unmount()
})

test('the land round a sculpted lot carries on from its edge, with no side to the block', async () => {
  const plain = await mount(site({ terrain: slope() }))
  const solids = (list: Mesh[]) => list.filter((mesh) => mesh.userData[SITE_GROUND] === 'solid')
  const before = solids(plain.children()).length
  await plain.renderer.unmount()
  const { renderer, children, named } = await mount(
    site({ terrain: slope(), environment: { surround: 'hills', biome: 'temperate' } }),
  )
  expect(solids(children())).toHaveLength(before - 1)
  const land = named('horizon')!
  const ground = solids(children()).find((mesh) => mesh !== land)!
  expect((ground.material as MeshStandardNodeMaterial).colorNode).not.toBeNull()
  // The same colours on both sides of the property line.
  expect((land.material as MeshStandardNodeMaterial).colorNode).toBe(
    (ground.material as MeshStandardNodeMaterial).colorNode,
  )
  const position = land.geometry.getAttribute('position')
  for (let i = 0; i < land.geometry.userData.perimeterCount; i++)
    expect(position.getY(i)).toBeCloseTo(3 - (position.getZ(i) + 12) / 6, 2)
  await renderer.unmount()
})

test('a lake, its ponds and the buildings around are each drawn once, and go with the ground', async () => {
  const pond = {
    id: 'pond',
    levelM: 0.1,
    extent: 'polygon',
    polygon: [
      [2, 2],
      [5, 2],
      [5, 5],
    ] as [number, number][],
  } as const
  const { renderer, children, named } = await mount(
    site({
      water: { ...coast, extent: 'lake', reachM: 200 },
      waters: [pond],
      surroundingBuildings: [house],
    }),
  )
  const sheets = children().filter((mesh) => mesh.name === 'site-water')
  expect(sheets.map((mesh) => mesh.position.y)).toEqual([coast.levelM, pond.levelM])
  expect(named('surrounding-massing-group')?.children).toHaveLength(2)
  expect(named('schematic-surroundings')).toBeDefined()

  const hidden = site({ water: coast, surroundingBuildings: [house], showGround: false })
  await act(async () => renderer.update(<SiteRenderer node={hidden} />))
  for (const name of ['horizon', 'site-water', 'surrounding-massing-group'])
    expect(named(name)).toBeUndefined()
  await renderer.unmount()
})

test('a sea asks for no frame of its own: it moves with the frames the view draws', async () => {
  const frameWork = async (node: SiteNode) => {
    let subscribers = 0
    const Count = () => {
      useFrame((state) => {
        subscribers = state.internal.subscribers.length
      })
      return null
    }
    const renderer = await create(
      <>
        <SiteRenderer node={node} />
        <Count />
      </>,
    )
    await renderer.advanceFrames(1, 0.05)
    await renderer.unmount()
    return subscribers
  }
  const plain = await frameWork(site())
  expect(await frameWork(site({ water: coast, surroundingBuildings: [house] }))).toBe(plain)
})
