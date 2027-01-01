import { expect, test } from 'bun:test'
import * as P from '@pascal-app/core'
import { close, exportNodes, record, rect, scene, span } from './export-kinds-helpers'

test('the ground, a wall in it and a ramp down into it', async () => {
  const s = scene()
  const points = rect(0, 0, 32, 32)
  const site = s.root(P.SiteNode, { terrainVersion: 2, polygon: { type: 'polygon', points } })
  const { heights } = P.encodeTerrainField(
    P.createTerrainField({ origin: [0, 0], cols: 65, rows: 65, spacing: 0.5 }),
  )
  const tile = s.at(site, P.TerrainTileNode, { ix: 0, iz: 0, heights })
  const line = [...rect(20, 20, 28, 28), [20, 20]]
  const wall = s.at(site, P.TerrainBreakNode, {
    kind: 'retaining',
    line,
    left: 0.5,
    right: 'ground',
  })
  const ramp = s.at(site, P.RampNode, {
    start: [6, 8],
    segments: [{ type: 'line', end: [16, 8] }],
    endHeight: -1,
  })
  const { result, byTag } = await exportNodes(record(s.nodes))
  expect(result.summary.skipped).toEqual([])
  const [ground, retaining, deck] = [tile, wall, ramp].map(({ id }) => byTag.get(id)!)
  close([span(ground!, 0), span(ground!, 2)], [32, 32], 3)
  close([retaining!.min[1]!, retaining!.max[1]!], [0, 0.5], 3)
  close([deck!.min[1]!, deck!.max[1]!], [-1.15, 0], 3)
})

test('the ground goes out as it was shaped, as far as the property line', async () => {
  const s = scene()
  const points = rect(4, 4, 22, 22)
  const site = s.root(P.SiteNode, { terrainVersion: 2, polygon: { type: 'polygon', points } })
  const field = P.createTerrainField({ origin: [0, 0], cols: 65, rows: 65, spacing: 0.5 })
  // One sample a metre up, between those the ground keeps when it is seen from afar.
  const heights = new Int16Array(field.heights)
  heights[21 * 65 + 21] = Math.round(1 / field.step)
  const tile = s.at(site, P.TerrainTileNode, {
    ix: 0,
    iz: 0,
    heights: P.encodeTerrainField({ ...field, heights }).heights,
  })
  const { byTag } = await exportNodes(record(s.nodes))
  const ground = byTag.get(tile.id)!
  close([ground.min[1]!, ground.max[1]!], [0, 1], 3)
  close([span(ground, 0), span(ground, 2)], [18, 18], 3)
})
