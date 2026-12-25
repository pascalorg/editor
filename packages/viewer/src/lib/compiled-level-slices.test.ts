import { expect, test } from 'bun:test'
import { type AnyNode, BuildingNode, LevelNode, WallNode } from '@pascal-app/core'
import { compiledLevelSlices } from './compiled-level-slices'

/** A wall higher than its storey, drawn while that storey is worked on and what is over it hidden. */
function drawn(above: object[]) {
  const levels = [{}, ...above].map((data, level) =>
    LevelNode.parse({ id: `level_${level}`, parentId: 'building_a', level, height: 3, ...data }),
  )
  const wall = WallNode.parse({
    id: 'wall_a',
    parentId: 'level_0',
    start: [0, 0],
    end: [8, 0],
    height: 2.6,
    endHeightOffset: 4,
  })
  levels[0]!.children = [wall.id]
  const building = BuildingNode.parse({ id: 'building_a', children: levels.map(({ id }) => id) })
  const nodes = Object.fromEntries([building, ...levels, wall].map((node) => [node.id, node]))
  return compiledLevelSlices(wall, nodes as Record<string, AnyNode>, {
    levelMode: 'stacked',
    hideLevelsAboveSelection: true,
    selection: { buildingId: 'building_a', levelId: 'level_0', selectedIds: [], zoneId: null },
    levelsRevealing: [],
  }).map(({ levelId }) => levelId)
}
const roof = { metadata: { role: 'roof' } }

test('a wall is cut where the storey over it begins', () => {
  expect(drawn([{}])).toEqual(['level_0', 'level_1'])
})

test('a wall under a roof stays whole with its storey when the roof is put away', () => {
  expect(drawn([roof])).toEqual([])
  expect(drawn([{}, roof])).toEqual(['level_0', 'level_1'])
})
