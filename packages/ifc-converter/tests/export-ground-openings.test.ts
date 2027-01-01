import { describe, expect, test } from 'bun:test'
import * as P from '@pascal-app/core'
import { PoolNode } from '../../../node_modules/@pascal-app/plugin-pool/src/core/schema'
import { syncPoolGroundOpenings } from '../../../node_modules/@pascal-app/plugin-pool/src/design/opening-sync'
import { PoolSpilloverNode } from '../../../node_modules/@pascal-app/plugin-pool/src/spillover/core/schema'
import {
  exportNodes,
  planArea,
  planCovers,
  record,
  rect,
  type Scene,
  scene,
} from './export-kinds-helpers'

const LOT = rect(4, 4, 22, 22)

/** An 18 × 18 m lot on one level tile. */
function lot(s: Scene, height = 0) {
  const site = s.root(P.SiteNode, {
    terrainVersion: 2,
    polygon: { type: 'polygon', points: LOT },
  })
  const field = P.createTerrainField({ origin: [0, 0], cols: 65, rows: 65, spacing: 0.5 })
  field.heights.fill(height / field.step)
  const { heights } = P.encodeTerrainField(field)
  return { site, tile: s.at(site, P.TerrainTileNode, { ix: 0, iz: 0, heights }) }
}

/** A building with a 3 × 3 m recessed slab on its one level, x and z 6 to 9 in its own frame. */
function pit(s: Scene, site: P.AnyNode, building: object = {}) {
  const house = s.at(site, P.BuildingNode, building)
  const level = s.at(house, P.LevelNode, { level: 0 })
  const slab = s.at(level, P.SlabNode, {
    polygon: rect(6, 6, 9, 9),
    recessed: true,
    elevation: -1,
  })
  return { house, slab }
}

const exported = async (s: Scene) => (await exportNodes(record(s.nodes))).byTag

describe('what cuts the exported ground', () => {
  test('is a recessed slab of its own site', async () => {
    const s = scene()
    const { site, tile } = lot(s)
    pit(s, site)
    expect(planArea((await exported(s)).get(tile.id)!)).toBeCloseTo(315, 2)
  })

  for (const [what, add] of [
    ['recessed slab', (s, site) => void pit(s, site)],
    [
      'ramp',
      (s, site) =>
        void s.at(site, P.RampNode, {
          start: [6, 8],
          segments: [{ type: 'line', end: [16, 8] }],
          endHeight: -1,
        }),
    ],
    [
      'basement under a house',
      (s, site) => {
        const house = s.at(site, P.BuildingNode, { position: [0, -2.5, 0] })
        const levels = [-1, 0].map((level) => s.at(house, P.LevelNode, { level }))
        house.groundLevelId = levels[1]!.id as typeof house.groundLevelId
        for (const level of levels) s.at(level, P.SlabNode, { polygon: rect(6, 6, 9, 9) })
      },
    ],
  ] as [string, (s: Scene, site: P.AnyNode) => void][])
    for (const order of ['before', 'after'] as const)
      test(`is never the ${what} of a site listed ${order} it`, async () => {
        const s = scene()
        const other = () => add(s, lot(s).site)
        if (order === 'before') other()
        const { tile } = lot(s)
        if (order === 'after') other()
        const byTag = await exported(s)
        expect(planArea(byTag.get(tile.id)!)).toBeCloseTo(324, 2)
        // The opening is cut in the other site's own ground.
        const [otherTile] = s.nodes.filter((n) => n.type === 'terrain-tile' && n.id !== tile.id)
        expect(planArea(byTag.get(otherTile!.id)!)).toBeLessThan(323)
      })

  for (const [what, building] of [
    ['moved 10 m along X', { position: [10, 0, 0] }],
    ['moved and turned a quarter', { position: [4, 0, 20], rotation: [0, Math.PI / 2, 0] }],
    ['moved and turned 30°', { position: [5, 0, 7], rotation: [0, Math.PI / 6, 0] }],
  ] as const)
    test(`is where the slab stands, in a building ${what}`, async () => {
      const s = scene()
      const { site, tile } = lot(s)
      const { house, slab } = pit(s, site, building)
      const byTag = await exported(s)
      const ground = byTag.get(tile.id)!
      expect(planArea(ground)).toBeCloseTo(315, 1)
      // A centimetre inside each corner of the slab it is open, and a centimetre outside it closed.
      for (const [dx, dz] of [
        [-1, -1],
        [1, -1],
        [1, 1],
        [-1, 1],
      ] as const)
        for (const [reach, open] of [
          [1.49, true],
          [1.51, false],
        ] as const) {
          const place = P.levelLocalToWorldXZ(house, 7.5 + dx * reach, 7.5 + dz * reach)
          expect(planCovers(byTag.get(slab.id)!, place)).toBe(open)
          expect(planCovers(ground, place)).toBe(!open)
        }
    })
  for (const degrees of [0, 45, 90])
    test(`is where the pools of a plugin lie, in a building moved and turned ${degrees}°`, async () => {
      const s = scene()
      const { site, tile } = lot(s)
      const house = s.at(site, P.BuildingNode, {
        position: [13, 0, 13],
        rotation: [0, (degrees * Math.PI) / 180, 0],
      })
      const level = s.at(house, P.LevelNode, { level: 0 })
      // Two basins of 3 m, and the channel over the 2 m between them.
      const basins = [
        ['pool_a', -2.5],
        ['pool_b', 2.5],
      ] as const
      const pools = basins.map(([id, x]) =>
        PoolNode.parse({
          id,
          parentId: level.id,
          shape: 'custom',
          polygon: rect(-1.5, -1.5, 1.5, 1.5),
          position: [x, 0, 1],
        }),
      )
      const channel = PoolSpilloverNode.parse({
        id: 'pool-spillover_a',
        parentId: level.id,
        sourcePoolId: 'pool_a',
        targetPoolId: 'pool_b',
        position: [0, 0, 1],
        length: 2,
        width: 1,
      })
      const nodes = record([...s.nodes, ...([...pools, channel] as unknown as P.AnyNode[])])
      const helpers = syncPoolGroundOpenings(nodes as never).create
      expect(helpers).toHaveLength(3)
      // The plugin opens the ground over the walls of a basin too: half the side of its square.
      const [from, to] = helpers[0]!.polygon as [number, number][]
      const half = Math.hypot(to![0] - from![0], to![1] - from![1]) / 2
      expect(half).toBeGreaterThanOrEqual(1.5)
      for (const helper of helpers) s.at(level, P.SlabNode, helper)

      const ground = (await exported(s)).get(tile.id)!
      // Where the scene graph puts a place in the plan of the building: a turn about Y, then a move.
      const turn = (degrees * Math.PI) / 180
      const open = (x: number, z: number) =>
        !planCovers(ground, [
          13 + x * Math.cos(turn) + z * Math.sin(turn),
          13 - x * Math.sin(turn) + z * Math.cos(turn),
        ])
      for (const [, x] of basins)
        for (const [dx, dz] of rect(-1, -1, 1, 1)) {
          const [inside, outside] = [half - 0.01, half + 0.01]
          expect(open(x + dx * inside, 1 + dz * inside)).toBe(true)
          expect(open(x + dx * outside, 1 + dz * outside)).toBe(false)
        }
      expect(open(0, 1)).toBe(true)
      expect(open(0, 2)).toBe(false)
    })

  // The floor of the pit, and that of a pool of 1.35 m, over or under ground at 0 or at 3 m.
  for (const [y, height, opens] of [
    [0.45, 0, true],
    [2, 0, false],
    [2, 3, true],
    [5, 3, false],
  ] as const)
    for (const degrees of [0, 45, 90])
      test(`is ${opens ? '' : 'not '}a pit or a pool in a building at ${y} m turned ${degrees}°, over ground at ${height} m`, async () => {
        const s = scene()
        const { site, tile } = lot(s, height)
        const turn = (degrees * Math.PI) / 180
        const { house, slab } = pit(s, site, { position: [13, y, 13], rotation: [0, turn, 0] })
        s.nodes[s.nodes.indexOf(slab)] = { ...slab, polygon: rect(1, 1, 4, 4) } as P.AnyNode
        const pool = PoolNode.parse({
          id: 'pool_a',
          parentId: slab.parentId,
          shape: 'custom',
          polygon: rect(-1, -1, 1, 1),
          position: [-3, 0, -3],
          depth: 1.35,
        }) as unknown as P.AnyNode
        s.nodes.push(pool)
        const [helper] = syncPoolGroundOpenings(record(s.nodes) as never).create
        s.nodes.push(helper!)
        const ground = (await exported(s)).get(tile.id)!
        for (const [x, z] of [
          [2.5, 2.5],
          [-3, -3],
        ] as const)
          expect(planCovers(ground, P.levelLocalToWorldXZ(house, x, z))).toBe(!opens)
        expect(planCovers(ground, P.levelLocalToWorldXZ(house, -3, 3))).toBe(true)
      })
})
