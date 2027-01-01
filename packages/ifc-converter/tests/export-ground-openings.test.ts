import { describe, expect, test } from 'bun:test'
import * as P from '@pascal-app/core'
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

/** An 18 × 18 m lot on one flat tile. */
function lot(s: Scene) {
  const site = s.root(P.SiteNode, {
    terrainVersion: 2,
    polygon: { type: 'polygon', points: LOT },
  })
  const { heights } = P.encodeTerrainField(
    P.createTerrainField({ origin: [0, 0], cols: 65, rows: 65, spacing: 0.5 }),
  )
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
})
