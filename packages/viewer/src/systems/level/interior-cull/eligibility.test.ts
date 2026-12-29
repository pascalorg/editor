import { expect, test } from 'bun:test'
import {
  type AnyNode,
  BuildingNode,
  CeilingNode,
  DoorNode,
  LevelNode,
  RoofNode,
  sceneRegistry,
  WallNode,
  WindowNode,
} from '@pascal-app/core'
import * as THREE from 'three'
import { MeshPhysicalNodeMaterial, MeshStandardNodeMaterial } from 'three/webgpu'
import {
  culled,
  graph,
  isolateCullTests,
  makeItem,
  makeRoom,
  mountItem,
  ROOM_LEVEL,
  rect,
  roofedRoom,
  square,
} from './__tests__/cull-scene.fixture'
import { isEligibleInteriorCullNode } from './eligibility'
import { createInteriorCullController } from './frame-controller'

isolateCullTests()

test('architecture, site props, transversal pieces and anything over 8 m are never candidates', () => {
  const cases = [
    [makeItem('item_sofa', ROOM_LEVEL, [8, 1, 1]), true],
    [makeItem('item_frame', ROOM_LEVEL, [8.01, 1, 1]), false],
    [makeItem('item_fin', ROOM_LEVEL, [1, 3, 1], { metadata: { role: 'facade' } }), false],
    [makeItem('item_brace', ROOM_LEVEL, [1, 1, 1], { transversal: 'structure' }), false],
    [makeItem('item_arch', 'building_room'), false],
    [makeItem('item_bench', 'site_room'), false],
  ] as const
  const nodes = roofedRoom(10, ...cases.map(([item]) => item))
  for (const [item, eligible] of cases)
    expect([item.id, isEligibleInteriorCullNode(item, nodes)]).toEqual([item.id, eligible])
})

test('room plans, ceilings with their holes and open terraces decide what stands indoors', () => {
  const ceiling = CeilingNode.parse({
    id: 'ceiling_wing',
    parentId: ROOM_LEVEL,
    polygon: rect(-20, -20, 0, 20),
    holes: [rect(-15, -15, -5, 15)],
  })
  const bed = makeItem('item_bed', ROOM_LEVEL, [2, 1, 2], { position: [10, 0, 10] })
  const at = (id: string, position: number[], parentId: string = ROOM_LEVEL) =>
    makeItem(`item_${id}`, parentId, [1, 1, 1], { position })
  const cases = [
    [bed, true],
    [at('nested_lamp', [0.5, 0.8, 0.5], bed.id), true],
    [at('ceiling_lantern', [-2, 0, 0], ceiling.id), true],
    [at('sofa_of_a_room_under_the_hole', [-8, 0, 0]), true],
    [at('fountain_under_the_hole', [-8, 0, -10]), false],
    [at('cabana_on_the_terrace', [40, 0, 10]), false],
    [at('parasol_in_no_room', [80, 0, 80]), false],
    // A bare roof deck has no room to be inside of.
    [at('chair_on_a_bare_deck', [10, 0, 10], 'level_deck'), false],
  ] as const
  const nodes = graph(
    BuildingNode.parse({ id: 'building_wing' }),
    LevelNode.parse({ id: ROOM_LEVEL, parentId: 'building_wing', level: 0 }),
    LevelNode.parse({ id: 'level_deck', parentId: 'building_wing', level: 1 }),
    RoofNode.parse({ id: 'roof_wing', parentId: ROOM_LEVEL }),
    makeRoom('zone_suite', ROOM_LEVEL, rect(0, 0, 20, 20)),
    makeRoom('zone_terrace', ROOM_LEVEL, rect(30, 0, 50, 20), { enclosureStatus: 'open' }),
    makeRoom('zone_lounge', ROOM_LEVEL, rect(-10, -5, -5, 5)),
    ceiling,
    ...cases.map(([item]) => item),
  )
  for (const [item, eligible] of cases)
    expect([item.id, isEligibleInteriorCullNode(item, nodes)]).toEqual([item.id, eligible])
})

test('an outdoor room stays outdoors under a ceiling, by its flag or by its name in either language', () => {
  const rooms: [name: string, indoor: boolean, flags?: object][] = [
    ['Foyer', true],
    // An English court is a hall. The French "cour" is a yard.
    ['Arrival Atrium & Fountain Court', true],
    ['Zone X', false, { open: true }],
    ['Carport', false],
    ['Terrasse Sud', false],
    ['Balcon', false],
    ['Cour intérieure', false],
    ['Cour', false],
    ['Auvent', false],
    ['Véranda', false],
    ['Jardin', false],
    ['Pergola', false],
    ['Extérieur', false],
    ['Porche', false],
  ]
  const ceiling = CeilingNode.parse({
    id: 'ceiling_shared',
    parentId: ROOM_LEVEL,
    polygon: rect(-20, -20, 160, 20),
  })
  const props = rooms.map((_, i) =>
    [ROOM_LEVEL, ceiling.id].map((parentId) =>
      makeItem(`item_${i}_${parentId}`, parentId, [1, 1, 1], { position: [i * 10 + 4, 0, 4] }),
    ),
  )
  const nodes = graph(
    BuildingNode.parse({ id: 'building_names' }),
    LevelNode.parse({ id: ROOM_LEVEL, parentId: 'building_names', level: 0 }),
    RoofNode.parse({ id: 'roof_names', parentId: ROOM_LEVEL }),
    ceiling,
    ...rooms.map(([name, , flags], i): AnyNode => {
      const zone = makeRoom(`zone_${i}`, ROOM_LEVEL, rect(i * 10, 0, i * 10 + 8, 8), { name })
      return { ...zone, ...flags }
    }),
    ...props.flat(),
  )
  for (const [i, [name, indoor]] of rooms.entries())
    expect([name, ...props[i]!.map((item) => isEligibleInteriorCullNode(item, nodes))]).toEqual([
      name,
      indoor,
      indoor,
    ])
})

test('a linked prototype and a prop pitched out of its room are never candidates', () => {
  const building = BuildingNode.parse({ id: 'building_adv' })
  const prototype = LevelNode.parse({ id: 'level_proto', parentId: building.id, level: 0 })
  const copy = LevelNode.parse({
    id: 'level_copy',
    parentId: building.id,
    level: 1,
    instanceOf: { prototypeLevelId: prototype.id, rotationDeg: 0, mirrorAxis: 'none' },
  })
  const top = LevelNode.parse({ id: ROOM_LEVEL, parentId: building.id, level: 2 })
  const bed = makeItem('item_bed', prototype.id, [2, 1, 2])
  const flat = makeItem('item_flat', top.id)
  const host = makeItem('item_host', top.id, [1, 1, 1], { rotation: [Math.PI / 2, 0, 0] })
  // Four metres up a host that lies on its back is four metres along the floor, past the wall.
  const pitched = makeItem('item_pitched', host.id, [0.5, 0.5, 0.5], { position: [0, 4, 0] })
  const nodes = graph(
    building,
    prototype,
    copy,
    top,
    makeRoom('zone_proto', prototype.id, square(20)),
    makeRoom('zone_top', top.id, square(2)),
    RoofNode.parse({ id: 'roof_adv', parentId: top.id }),
    bed,
    flat,
    host,
    pitched,
  )
  expect([bed, pitched, flat].map((item) => isEligibleInteriorCullNode(item, nodes))).toEqual([
    false,
    false,
    true,
  ])
})

/** A roofed room with one exterior wall and one partition. */
function openingScene(...openings: AnyNode[]) {
  const chair = makeItem('item_chair', ROOM_LEVEL)
  const outer = WallNode.parse({
    id: 'wall_outer',
    parentId: ROOM_LEVEL,
    start: [-10, 10],
    end: [10, 10],
    frontSide: 'interior',
    backSide: 'exterior',
  })
  const partition = WallNode.parse({
    id: 'wall_partition',
    parentId: ROOM_LEVEL,
    start: [0, -10],
    end: [0, 10],
    wallType: 'curtain',
    frontSide: 'interior',
    backSide: 'interior',
  })
  return { chair, nodes: roofedRoom(10, chair, outer, partition, ...openings) }
}

test('an opening in an exterior wall keeps its storey drawn, one in a partition does not', () => {
  const door = (fields: object, wall = 'wall_outer') =>
    DoorNode.parse({ id: 'door_case', parentId: wall, ...fields })
  const pane = (fields: object, wall = 'wall_outer') =>
    WindowNode.parse({ id: 'window_case', parentId: wall, ...fields })
  const cases: [name: string, opening: AnyNode, eligible: boolean][] = [
    ['closed door', door({}), true],
    [
      'closed door with a stale slide',
      door({ doorType: 'hinged', swingAngle: 0, operationState: 0.6 }),
      true,
    ],
    ['hinged door ajar', door({ doorType: 'hinged', swingAngle: 1.2 }), false],
    ['sliding door ajar', door({ doorType: 'sliding', operationState: 0.6 }), false],
    ['empty leaf', door({ segments: [{ type: 'empty', heightRatio: 1 }] }), false],
    ['doorless opening', door({ openingKind: 'opening' }), false],
    // Even a closed pane transmits a few percent at a distance.
    ['closed window', pane({}), false],
    ['open partition door', door({ doorType: 'hinged', swingAngle: 1.2 }, 'wall_partition'), true],
    ['partition opening', pane({ openingKind: 'opening' }, 'wall_partition'), true],
  ]
  for (const [name, opening, eligible] of cases) {
    const { chair, nodes } = openingScene(opening)
    expect([name, isEligibleInteriorCullNode(chair, nodes)]).toEqual([name, eligible])
  }
})

test('glass in an exterior door keeps its storey drawn however mirrored, glass in a partition does not', () => {
  const door = DoorNode.parse({ id: 'door_glazed', parentId: 'wall_outer' })
  const { chair, nodes } = openingScene(door)
  mountItem(chair)
  const mount = (id: string, material: THREE.Material) => {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(1.5, 1.5, 0.02), material)
    sceneRegistry.nodes.set(id, new THREE.Group().add(mesh))
    return mesh
  }
  const glass = (opacity: number) => {
    const material = new MeshStandardNodeMaterial({ name: 'glass', transparent: true, opacity })
    material.userData = { isGlass: true, isOpeningGlass: true }
    return material
  }
  mount('wall_partition', glass(0.25))
  const leaf = mount(door.id, new MeshStandardNodeMaterial())
  const controller = createInteriorCullController()
  const hidden = (input = nodes) => {
    controller.update(new THREE.Vector3(0, 0, 120), input)
    return culled(chair)[0]
  }
  try {
    expect(hidden()).toBe(true)
    expect(hidden({ ...nodes, [door.id]: { ...door, swingAngle: 1.2 } })).toBe(false)
    // A mirrored pane still lets a little light through at its far end.
    for (const material of [
      glass(0.25),
      glass(0.97),
      new MeshPhysicalNodeMaterial({ transparent: true, transmission: 0.9 }),
    ]) {
      leaf.material = material
      expect(isEligibleInteriorCullNode(chair, nodes)).toBe(false)
      controller.restoreAll()
      expect(hidden()).toBe(false)
    }
  } finally {
    controller.restoreAll()
  }
})
