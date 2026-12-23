import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { PlantingNode } from '@pascal-app/core'
import type { Mesh } from 'three'
import { buildPlantingGeometry } from './geometry'
import * as material from './material'

type Settled = (state: 'ready' | 'failed') => void
const waiting = { plants: [] as Settled[], seasons: [] as Settled[] }
const settle = (atlas: keyof typeof waiting, state: 'ready' | 'failed') => {
  for (const settled of waiting[atlas].splice(0)) settled(state)
}
let settled: ReturnType<typeof spyOn>
beforeEach(() => {
  settled = spyOn(material, 'onPlantAtlasSettled').mockImplementation((atlas, done) => {
    waiting[atlas].push(done)
  })
})
afterEach(() => {
  settled.mockRestore()
  waiting.plants.length = waiting.seasons.length = 0
})

const bed = (season: PlantingNode['season']) =>
  buildPlantingGeometry(
    PlantingNode.parse({ id: 'planting_fallback', area: 12, seed: 3, season, weather: 'snow' }),
  )
const shown = (group: ReturnType<typeof bed>, name: string) =>
  group.children.filter((mesh) => mesh.visible && mesh.name.startsWith(name)) as Mesh[]
const triangles = (group: ReturnType<typeof bed>) =>
  [...shown(group, 'planting-plants'), ...shown(group, 'planting-season')].reduce(
    (sum, mesh) => sum + mesh.geometry.getIndex()!.count / 3,
    0,
  )

for (const first of ['seasons', 'plants'] as const)
  test(`a bed whose season cannot be loaded stands in summer, ${first} settling first`, () => {
    const beds = [bed('autumn'), bed('winter')]
    const summer = bed('summer')
    for (const group of beds) expect(triangles(group)).toBe(0)

    if (first === 'seasons') {
      settle('seasons', 'failed')
      // Nothing shows before the main sprigs are there.
      for (const group of beds) expect(triangles(group)).toBe(0)
      settle('plants', 'ready')
    } else {
      settle('plants', 'ready')
      settle('seasons', 'failed')
    }
    expect(triangles(summer)).toBeGreaterThan(0)
    for (const group of beds) {
      expect(triangles(group)).toBe(triangles(summer))
      expect(shown(group, 'planting-snow').length).toBeGreaterThan(0)
    }
  })
