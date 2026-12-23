import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { PlantingNode, PlantingSpecies } from '@pascal-app/core'
import type { Mesh } from 'three'
import * as meshes from './bed-meshes'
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

const bed = (season: PlantingNode['season'], extra: Partial<PlantingNode> = {}) =>
  buildPlantingGeometry(
    PlantingNode.parse({
      id: 'planting_fallback',
      area: 12,
      seed: 3,
      season,
      weather: 'snow',
      ...extra,
    }),
  )
const shown = (group: ReturnType<typeof bed>, name: string) =>
  group.children.filter((mesh) => mesh.visible && mesh.name.startsWith(name)) as Mesh[]
const triangles = (group: ReturnType<typeof bed>) =>
  [...shown(group, 'planting-plants'), ...shown(group, 'planting-season')].reduce(
    (sum, mesh) => sum + mesh.geometry.getIndex()!.count / 3,
    0,
  )

const looks = (group: ReturnType<typeof bed>, name: string) =>
  shown(group, name).map((mesh) => mesh.geometry.getIndex()!.count)

test('the summer it stands in is the whole of it, snow and thinned grass included', () => {
  const plant = { habit: 'tuft', height: 0.6, spread: 0.5, spacing: 0.3 } as const
  for (const extra of [
    {},
    { plants: [PlantingSpecies.parse({ habit: 'mound', flowerColor: '#ffffff' })] },
    { area: 400, plants: [PlantingSpecies.parse(plant)] },
  ])
    for (const season of ['spring', 'autumn', 'winter'] as const) {
      const [group, summer] = [bed(season, extra), bed('summer', extra)]
      settle('plants', 'ready')
      settle('seasons', 'failed')
      const drawn = (of: typeof group) =>
        ['planting-plants', 'planting-season', 'planting-snow']
          .flatMap((name) => looks(of, name))
          .sort((a, b) => a - b)
      expect(drawn(group)).toEqual(drawn(summer))
    }
})

test('summer gets a mesh of its own where the season had too few', () => {
  const chunksOf = meshes.bedPlants
  const spied = spyOn(meshes, 'bedPlants').mockImplementation((plan) => {
    const chunks = chunksOf(plan)
    if (plan.input.node.season === 'summer') return chunks
    // The season draws from its own atlas alone.
    return chunks.map((chunk) => ({ ...chunk, index: [], snow: undefined }))
  })
  try {
    const [group, summer] = [bed('autumn'), bed('summer')]
    // As the renderer marks what a builder returned.
    for (const mesh of group.children) mesh.userData.marked = true
    settle('plants', 'ready')
    settle('seasons', 'failed')
    const drawn = (of: typeof group) =>
      ['planting-plants', 'planting-season', 'planting-snow', 'planting-summer']
        .flatMap((name) => looks(of, name))
        .sort((a, b) => a - b)
    expect(drawn(summer).length).toBeGreaterThan(1)
    expect(drawn(group)).toEqual(drawn(summer))
    expect(group.children.every((mesh) => mesh.userData.marked)).toBe(true)
  } finally {
    spied.mockRestore()
  }
})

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
