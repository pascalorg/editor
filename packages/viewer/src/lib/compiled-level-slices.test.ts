import { expect, test } from 'bun:test'
import { type AnyNode, BuildingNode, ClassElementNode, LevelNode, WallNode } from '@pascal-app/core'
import { compiledLevelSlices } from './compiled-level-slices'

const slopedWall = WallNode.parse({
  id: 'wall_a',
  parentId: 'level_0',
  start: [0, 0],
  end: [8, 0],
  height: 2.6,
  endHeightOffset: 4,
})

/** A wall higher than its storey, drawn while that storey is worked on and what is over it hidden. */
function drawn(above: object[], node: AnyNode = slopedWall) {
  const levels = [{}, ...above].map((data, level) =>
    LevelNode.parse({ id: `level_${level}`, parentId: 'building_a', level, height: 3, ...data }),
  )
  levels[0]!.children = [node.id]
  const building = BuildingNode.parse({ id: 'building_a', children: levels.map(({ id }) => id) })
  const nodes = Object.fromEntries([building, ...levels, node].map((entry) => [entry.id, entry]))
  return compiledLevelSlices(node, nodes as Record<string, AnyNode>, {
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

test('an element that stands through a storey into the roof keeps its part of the roof level', () => {
  const pump = ClassElementNode.parse({
    id: 'pump_a',
    type: 'pump',
    parentId: 'level_0',
    containedIn: 'level_0',
    shapeSource: { kind: 'recipe', recipeId: 'pascal:box', version: 1 },
    top: { target: 'level_1', feature: 'top', offset: 0, value: 6 },
  })
  expect(drawn([roof], pump)).toEqual(['level_0', 'level_1'])
})
