import { describe, expect, test } from 'bun:test'
import type { AnyNode } from '../schema'
import {
  block,
  causeway,
  coastalLot,
  coastalOpen,
  facts,
  HALF_M,
  item,
  pier,
  rect,
  SOUTH_SEA,
  seabedAt,
  slab,
  statusOf,
  wall,
} from './__fixtures__/coastal-lots'
import { runTool } from './__fixtures__/sloped-lots'

describe('read_terrain_facts at the water', () => {
  /** Bed at -8 m past z = 0, dry land behind it. */
  const bed = (_x: number, z: number) => (z < -20 ? 1 : Math.max(-8, 1 - (z + 20) * 0.25))
  const deck = slab('deck', 'Causeway deck', rect(-3, -30, 3, 60), 4.5, 0.5)

  test('water on ground nobody shaped has no seabed: a flat sheet, not a sea', () => {
    expect(coastalOpen(coastalLot())).toEqual(['seabed_missing:site_coast'])
    const [finding] = facts(coastalLot()).open
    expect(finding?.message).toContain('shape_site_terrain shoreline')
  })

  /** The water as `set_site_water` writes it, on a lot that is a house's before it is a shore. */
  const HOUSE_LOTS: [
    string,
    Record<string, unknown>,
    ((x: number, z: number) => number) | undefined,
    boolean,
  ][] = [
    ['a flat lot under open sea at its own level', { levelM: 0 }, undefined, true],
    ['the same as an island', { levelM: 0, extent: 'island' }, undefined, true],
    ['a flat lot over the sea', { levelM: -0.4, shoreDirection: 'south' }, undefined, false],
    ['a flat lot over a river', { levelM: -2, extent: 'river' }, undefined, false],
    ['a lot whose low edge just meets the sea', { levelM: 0 }, (_x, z) => (80 - z) / 20, false],
    ['a lot that slopes into the sea', { levelM: 0 }, (_x, z) => -z / 20, false],
    [
      'a pond in a hollow of the lot',
      { levelM: -1, extent: 'lot' },
      (x, z) => Math.max(-3, Math.min(0, (Math.hypot(x, z) - 30) / 5)),
      false,
    ],
    ['a pond nobody dug', { levelM: 0, polygon: rect(-20, -20, 20, 20) }, undefined, true],
    [
      'a sea declared over dry land',
      { levelM: -1, shoreDirection: 'south', shoreOffsetM: 10 },
      undefined,
      true,
    ],
  ]
  test.each(HOUSE_LOTS)('%s', (_name, water, ground, missing) => {
    const nodes = runTool(coastalLot({ water: null, ground }), 'set_site_water', water).nodes
    expect(coastalOpen(nodes)).toEqual(missing ? ['seabed_missing:site_coast'] : [])
  })

  test('one dredged hole does not make a sea of ground that lies at the water level', () => {
    const hole = (x: number, z: number) =>
      Math.max(-6, Math.min(0, (Math.hypot(x, z - 40) - 30) / 4))
    const nodes = coastalLot({ ground: hole })
    expect(facts(nodes).coastal?.seabed.lowestM).toBe(-6)
    expect(coastalOpen(nodes)).toEqual(['seabed_missing:site_coast'])
  })

  test('a cliff into the water is abrupt; a wall that holds it, or a declared cliff, is not', () => {
    const drop = (_x: number, z: number) => (z < 0 ? 4 : -6)
    expect(coastalOpen(coastalLot({ ground: drop }))).toEqual(['shore_abrupt:site_coast'])
    expect(
      coastalOpen(coastalLot({ ground: drop, water: { ...SOUTH_SEA, shoreStyle: 'cliff' } })),
    ).toEqual([])
    const quay = runTool(coastalLot({ ground: () => 4 }), 'add_terrain_break', {
      line: [
        [-HALF_M, 0],
        [HALF_M, 0],
      ],
      kind: 'retaining',
      left: -6,
      right: 'ground',
    }).nodes
    expect(seabedAt(quay)(0, 20) - seabedAt(quay)(0, -20)).toBeCloseTo(-10, 1)
    expect(coastalOpen(quay)).toEqual([])
    expect(facts(quay).coastal?.shore).toMatchObject({ lengthM: 2 * HALF_M, abruptLengthM: 0 })
  })

  // The ground of each sits at -8 m where it stands; what is set on it rests on it at y = 0.
  test.each([
    ['a pier hung 6 m over the bed', pier('a', [0, 40], 6), 'structure_off_seabed', 6],
    ['a pier that stops over the water', pier('a', [0, 40], 9), 'structure_over_water', 9],
    ['a caisson block', block('a', 'Caisson', [0, 40], 3, [6, 8, 6]), 'structure_off_seabed', 3],
    [
      'a dock crane item',
      item('a', 'Dock crane', [0, 40], 8.5, [4, 9, 4]),
      'structure_over_water',
      8.5,
    ],
    [
      'an island seawall slab with air under it',
      slab('a', 'Island seawall', rect(-20, 40, 20, 43), 2.5, 1.5),
      'structure_over_water',
      9,
    ],
    [
      'the same wall into the water but short of the bed',
      slab('a', 'Island seawall', rect(-20, 40, 20, 43), 2.5, 4),
      'structure_off_seabed',
      6.5,
    ],
    [
      'a deck nothing carries',
      slab('a', 'Dock deck', rect(-3, 30, 3, 50), 1.2, 0.3),
      'structure_over_water',
      8.9,
    ],
  ])('%s is found, with the footing it wants', (_name, node, code, gapM) => {
    const nodes = coastalLot({ ground: bed, stands: [node as AnyNode] })
    expect(coastalOpen(nodes)).toEqual([`${code}:${node.id}`])
    const found = statusOf(nodes, node.id)!
    expect(found).toMatchObject({ status: 'hanging', seabedYM: -8, footingMinYM: -8.5 })
    expect(found.gapM).toBeCloseTo(gapM, 2)
    expect(found.baseYM - found.seabedYM).toBeCloseTo(gapM, 2)
    if (found.overWaterM !== undefined) expect(found.overWaterM).toBeCloseTo(found.baseYM, 2)
  })

  test.each([
    ['a pier on the bed', [pier('a', [0, 40])], 'column_a', 'grounded'],
    ['a pier into the bed', [pier('a', [0, 40], -0.5)], 'column_a', 'grounded'],
    [
      'a seawall down to the bed',
      [slab('a', 'Seawall', rect(-20, 40, 20, 43), 2.5, 11)],
      'slab_a',
      'grounded',
    ],
    ['a quay wall on the bed', [wall('a', 'Quay wall', [-20, 40], [20, 40])], 'wall_a', 'grounded'],
    [
      'a deck from the land with piers under it',
      [deck, { ...pier('a', [0, 40], 0, 12), supportSlabId: 'ground' } as AnyNode],
      'slab_deck',
      'carried',
    ],
    ['a yacht at the surface', [item('a', 'Yacht', [40, 40], 7.5, [6, 4, 20])], 'item_a', 'afloat'],
  ])('%s is no finding', (_name, stands, id, status) => {
    const nodes = coastalLot({ ground: bed, stands })
    expect(coastalOpen(nodes)).toEqual([])
    expect(statusOf(nodes, id)?.status).toBe(status as never)
  })

  test('what is inland, in the air or in a scene with no water is not a marine structure', () => {
    const stands = [
      slab('patio', 'Terrace', rect(-10, -60, 10, -45), 3, 0.2),
      item('gull', 'Seagull', [0, 40], 20, [1, 0.3, 0.5]),
    ]
    const nodes = coastalLot({ ground: bed, stands })
    expect(facts(nodes).coastal?.structures).toEqual([])
    expect(coastalOpen(nodes)).toEqual([])
    const dry = coastalLot({ ground: bed, water: null, stands: [pier('a', [0, 40], 9)] })
    expect(facts(dry)).not.toHaveProperty('coastal')
    expect(coastalOpen(dry, { waterLevelM: 0 })).toEqual(['structure_over_water:column_a'])
    expect(facts(dry, { waterLevelM: 0 }).coastal?.waterFrom).toBe('input')
  })

  test('a sheet built as the sea is named for what it is, and carries nothing', () => {
    const nodes = coastalLot({
      ground: bed,
      stands: [
        slab('ocean', 'Ocean surface', rect(-80, -16, 80, 80), 0.02, 0.05),
        { ...pier('a', [0, 40], 8.02), supportSlabId: 'ground' } as AnyNode,
      ],
    })
    expect(coastalOpen(nodes)).toEqual([
      'structure_off_seabed:column_a',
      'water_as_solid:slab_ocean',
    ])
  })

  test('the building may stand off the datum: heights are the scene’s', () => {
    const stands = [slab('a', 'Seawall', rect(-20, 40, 20, 43), 2.5, 4)]
    const nodes = coastalLot({ ground: bed, stands, buildingY: 1 })
    expect(statusOf(nodes, 'slab_a')).toMatchObject({ baseYM: -0.5, seabedYM: -8, gapM: 7.5 })
  })
})

test('a causeway over a flat opaque sea: found, sculpted, footed as told, and nothing left open', () => {
  const zs = [-10, 0, 10, 20]
  const before = coastalLot({
    stands: [
      ...zs.map((z) => pier(String(z + 100), [0, z], 1, 3)),
      slab('deck', 'Causeway deck', rect(-3, -30, 3, 36), 4.5, 0.5),
      slab('seawall', 'Island seawall', rect(-12, 21, 12, 24), 2.5, 1.5),
      slab('ocean', 'Ocean surface', rect(-80, -18, 80, 80), 0.02, 0.05),
      item('yacht', 'Yacht', [55, 30], 0, [6, 4, 20]),
    ],
  })
  const found = coastalOpen(before)
  expect(found).toContain('seabed_missing:site_coast')
  expect(found).toContain('water_as_solid:slab_ocean')
  expect(found).toContain('structure_over_water:slab_seawall')
  for (const z of zs) expect(found).toContain(`structure_over_water:column_${z + 100}`)

  let nodes = causeway(before)
  // The boat lay on the sheet: with it gone, it goes to the bottom.
  nodes = runTool(nodes, 'delete_node', { id: 'slab_ocean' }).nodes
  expect(coastalOpen(nodes)).toContain('boat_under_water:item_yacht')
  for (const { id, fix } of facts(nodes).coastal!.structures)
    if (fix) nodes = runTool(nodes, 'update_node', { id, data: fix }).nodes

  expect(coastalOpen(nodes)).toEqual([])
  const standing = Object.fromEntries(
    facts(nodes).coastal!.structures.map((each) => [each.id, each]),
  )
  expect(standing.slab_deck?.status).toBe('carried')
  expect(standing.item_yacht?.status).toBe('afloat')
  for (const id of [...zs.map((z) => `column_${z + 100}`), 'slab_seawall']) {
    expect(standing[id]?.status).toBe('grounded')
    expect(standing[id]!.baseYM).toBeLessThanOrEqual(standing[id]!.seabedYM + 0.01)
  }
  // The piers still carry the deck: their tops are where they were drawn.
  for (const z of zs) expect(standing[`column_${z + 100}`]!.topYM).toBeCloseTo(4, 1)
})
