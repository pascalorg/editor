import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeDefinition,
  type AnyNodeId,
  BuildingNode,
  type Capabilities,
  CeilingNode,
  type ItemNode,
  LevelNode,
  nodeRegistry,
  RoofNode,
  SiteNode,
  SlabNode,
} from '@pascal-app/core'
import * as THREE from 'three'
import useViewer from '../../../store/use-viewer'
import {
  culled,
  cutAbove,
  graph,
  isolateCullTests,
  makeItem,
  makeRoom,
  mountItem,
  type Nodes,
  type Ring,
  rect,
  square,
  withNodes,
} from './__tests__/cull-scene.fixture'
import { isEligibleInteriorCullNode } from './eligibility'
import { createInteriorCullController } from './frame-controller'
import { getLevelCullMetadata } from './level-metadata'

isolateCullTests()

let restoreRegistry: () => void
beforeEach(() => {
  restoreRegistry = nodeRegistry._snapshot()
})
afterEach(() => restoreRegistry())

const declare = (kind: string, capabilities: Capabilities) =>
  nodeRegistry._register({ kind, schemaVersion: 1, capabilities } as unknown as AnyNodeDefinition)

const building = (id: string, extra: object = {}) => BuildingNode.parse({ id, ...extra })
const storey = (id: string, parentId: string, level: number, extra: object = {}) =>
  LevelNode.parse({ id, parentId, level, ...extra })
const at = (id: string, parentId: string, x: number) =>
  makeItem(`item_${id}`, parentId, [1, 1, 1], { position: [x, 0, 0] })

test('a cut floor hides nothing but what a drawn ceiling covers, and a roofless top hides nothing', () => {
  const tower = building('building_open')
  const [ground, top] = [storey('level_0', tower.id, 0), storey('level_1', tower.id, 1)]
  const ceiling = CeilingNode.parse({
    id: 'ceiling_half',
    parentId: ground.id,
    polygon: rect(0, -10, 10, 10),
    holes: [rect(2, -2, 4, 2)],
  })
  const props = [
    at('covered', ground.id, 7),
    at('uncovered', ground.id, -5),
    at('under_hole', ground.id, 3),
    at('off_its_ceiling', ceiling.id, -2),
    at('upstairs', top.id, 5),
  ]
  for (const item of props) mountItem(item)
  const roofless = graph(
    tower,
    ground,
    top,
    makeRoom('zone_0', ground.id, square(10)),
    makeRoom('zone_1', top.id, square(10)),
    ceiling,
    ...props,
  )
  const roofed = graph(
    ...Object.values(roofless),
    RoofNode.parse({ id: 'roof_open', parentId: top.id }),
  )
  const controller = createInteriorCullController()
  const hidden = (nodes: Nodes, viewer: Partial<ReturnType<typeof useViewer.getState>>) => {
    useViewer.setState(viewer)
    controller.update(new THREE.Vector3(0, 0, 120), nodes)
    return culled(...props)
  }
  const all = [true, true, true, true, true]
  const none = [false, false, false, false, false]
  try {
    expect(hidden(roofless, cutAbove(null))).toEqual([true, true, true, true, false])
    expect(hidden(roofed, cutAbove(null))).toEqual(all)
    // Picking a floor cuts nothing while the storeys above it stay drawn.
    expect(hidden(roofed, { ...cutAbove(ground.id), hideLevelsAboveSelection: false })).toEqual(all)
    expect(hidden(roofed, cutAbove(ground.id))).toEqual(none)
    expect(hidden(roofed, cutAbove(ground.id, true))).toEqual([true, false, false, false, false])
    useViewer.setState(cutAbove(null))
    for (const wallMode of ['cutaway', 'down', 'translucent'] as const) {
      expect(hidden(roofed, { wallMode: 'up' })).toEqual(all)
      expect(hidden(roofed, { wallMode })).toEqual(none)
    }
  } finally {
    controller.restoreAll()
  }
})

test('a cut through one building opens the floors of its neighbour too', () => {
  const villa = (key: string, x: number) => {
    const house = building(`building_${key}`, { parentId: 'site_two', position: [x, 0, 0] })
    const [ground, top] = [
      storey(`level_${key}0`, house.id, 0),
      storey(`level_${key}1`, house.id, 1),
    ]
    const nodes: AnyNode[] = [
      house,
      ground,
      top,
      makeRoom(`zone_${key}0`, ground.id, square(10)),
      makeRoom(`zone_${key}1`, top.id, square(10)),
      RoofNode.parse({ id: `roof_${key}`, parentId: top.id }),
    ]
    return { ground, nodes }
  }
  const a = villa('a', 0)
  const b = villa('b', 40)
  const props = [
    at('a', a.ground.id, 0),
    at('b_covered', b.ground.id, 5),
    at('b_uncovered', b.ground.id, -5),
  ]
  const nodes = graph(
    SiteNode.parse({ id: 'site_two' }),
    ...a.nodes,
    ...b.nodes,
    CeilingNode.parse({
      id: 'ceiling_b',
      parentId: b.ground.id,
      polygon: rect(0, -10, 10, 10),
    }),
    ...props,
  )
  const eligible = (viewer: ReturnType<typeof cutAbove>) =>
    props.map((item) => isEligibleInteriorCullNode(item, nodes, { viewer }))
  expect(eligible(cutAbove(null))).toEqual([true, true, true])
  expect(eligible(cutAbove(a.ground.id))).toEqual([false, false, false])
  expect(eligible(cutAbove(a.ground.id, true))).toEqual([false, true, false])
})

test('an upper slab with its hole and a turned roof plane cover only what lies below them', () => {
  declare('lot:roof-plane', {
    roofs: {
      outline: (node) => (node as unknown as { polygon: Ring }).polygon,
      heightAt: () => 0,
    },
  })
  const tower = building('building_podium')
  const [podium, middle, crown] = [0, 1, 2].map((i) => storey(`level_p${i}`, tower.id, i)) as [
    LevelNode,
    LevelNode,
    LevelNode,
  ]
  const props = [
    at('under_tower', podium.id, 6),
    at('under_atrium', podium.id, 0),
    at('on_setback', podium.id, 20),
  ]
  const roof = (key: string, polygon: Ring, extra: object = {}): AnyNode[] => {
    const host = RoofNode.parse({ id: `roof_${key}`, parentId: crown.id, ...extra })
    const plane = { id: `plane_${key}`, type: 'lot:roof-plane', parentId: host.id, polygon }
    return [host, { ...plane, visible: true } as unknown as AnyNode]
  }
  const nodes = graph(
    tower,
    podium,
    middle,
    crown,
    makeRoom('zone_p0', podium.id, rect(-30, -20, 30, 20)),
    // The room upstairs spans the atrium. The hole of the slab has the last word.
    makeRoom('zone_p1', middle.id, square(10)),
    SlabNode.parse({
      id: 'slab_p1',
      parentId: middle.id,
      polygon: square(10),
      holes: [square(3)],
    }),
    // Covers the east side of the tower only, so the atrium is open to the sky.
    ...roof('tower', rect(4, -10, 10, 10)),
    ...props,
  )
  const eligible = (input: Nodes) =>
    props.map((item) => isEligibleInteriorCullNode(item, input, { viewer: cutAbove(null) }))
  expect(eligible(nodes)).toEqual([true, false, false])

  // Drawn narrow at the origin. Only once moved and turned does it reach the setback.
  const wing = roof('wing', rect(-2, -4, 2, 4), { position: [17, 0, 0], rotation: Math.PI / 2 })
  expect(eligible(withNodes(nodes, ...wing))).toEqual([true, false, true])
})

test('the ceilings of upper and linked storeys cover below only while ceiling tops are drawn', () => {
  const tower = building('building_void')
  const ground = storey('level_g', tower.id, 0)
  const upper = storey('level_u', tower.id, 1)
  const prototype = storey('level_p', tower.id, 3)
  const linked = storey('level_l', tower.id, 2, {
    instanceOf: { prototypeLevelId: prototype.id, rotationDeg: 0, mirrorAxis: 'none' },
  })
  const cap = (key: string, parentId: string, polygon: Ring) =>
    CeilingNode.parse({ id: `ceiling_${key}`, parentId, polygon })
  const props: ItemNode[] = [at('under_void', ground.id, 0), at('under_linked', ground.id, 10)]
  for (const item of props) mountItem(item)
  const nodes = graph(
    tower,
    ground,
    upper,
    prototype,
    linked,
    makeRoom('zone_living', ground.id, square(6), { enclosureStatus: 'auto' }),
    makeRoom('zone_study', ground.id, rect(7, -3, 13, 3), { enclosureStatus: 'auto' }),
    SlabNode.parse({ id: 'slab_u', parentId: upper.id, polygon: square(6), holes: [square(2)] }),
    cap('void', upper.id, square(2.5)),
    cap('linked', prototype.id, rect(8, -2, 12, 2)),
    ...props,
  )
  const cases: [cut: AnyNodeId | null, tops: boolean, hidden: boolean[]][] = [
    [upper.id, false, [false, false]],
    [null, false, [false, false]],
    [upper.id, true, [true, false]],
    [linked.id, true, [true, true]],
  ]
  const controller = createInteriorCullController()
  try {
    for (const [cut, tops, hidden] of cases) {
      const viewer = cutAbove(cut as LevelNode['id'] | null, tops)
      useViewer.setState(viewer)
      controller.update(new THREE.Vector3(0, 0, 150), nodes)
      expect([cut, tops, culled(...props)]).toEqual([cut, tops, hidden])
      expect(props.map((item) => isEligibleInteriorCullNode(item, nodes, { viewer }))).toEqual(
        hidden,
      )
    }
  } finally {
    controller.restoreAll()
  }
})

test('a plugin kind closes a storey, stands in it or does neither, as its definition says', () => {
  const tower = building('building_plugin')
  const [ground, top] = [storey('level_0', tower.id, 0), storey('level_1', tower.id, 1)]
  const node = (id: string, type: string, parentId: string, fields: object) =>
    ({ id, type, parentId, visible: true, children: [], ...fields }) as unknown as AnyNode
  const position = [5, 0, 5]
  const size = { width: 1, height: 1, depth: 1 }
  const lantern = node('lantern', 'lot:lantern', ground.id, { position, ...size })
  const mast = node('mast', 'lot:mast', ground.id, { position, ...size })
  const scene = graph(
    tower,
    ground,
    top,
    makeRoom('zone_0', ground.id, square(10)),
    node('vault', 'lot:vault', ground.id, { outline: rect(0, 0, 10, 10) }),
    lantern,
    mast,
  )
  const eligible = () => {
    const nodes = { ...scene }
    const viewer = cutAbove(ground.id, true)
    return [lantern, mast].map((prop) => isEligibleInteriorCullNode(prop, nodes, { viewer }))
  }
  // No kind that says nothing hides anything, nor is hidden.
  expect(eligible()).toEqual([false, false])
  declare('lot:lantern', { furnishes: true })
  declare('lot:mast', {})
  expect(eligible()).toEqual([false, false])
  declare('lot:vault', {
    encloses: (vault) => ({
      part: 'ceiling',
      polygon: (vault as unknown as { outline: Ring }).outline,
      holes: [],
      plate: null,
    }),
  })
  expect(eligible()).toEqual([true, false])
})

test('the plate of a floor is open wherever a kind says it cuts it', () => {
  const tower = building('building_cut')
  const level = storey('level_cut', tower.id, 0)
  const slab = SlabNode.parse({ id: 'slab_cut', parentId: level.id, polygon: square(5) })
  const hatch = { id: 'hatch', type: 'lot:hatch', parentId: slab.id, visible: true }
  const nodes = graph(tower, level, slab, hatch as unknown as AnyNode)
  const holes = () => getLevelCullMetadata({ ...nodes }).floorPlates.get(level.id)![0]!.holes
  expect(holes()).toEqual([])
  declare('lot:hatch', {
    cuts: (_, { host }) => [
      {
        host: { nodeId: host.id, surfaceId: 'top' },
        shape: { kind: 'polygon', ring: square(1) },
        depth: 'through',
      },
    ],
  })
  expect(holes()).toEqual([square(1)])
})
