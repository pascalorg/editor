import { expect, test } from 'bun:test'
import { type AnyNode, type LevelNode, ShelfNode } from '../schema'
import { shelfSurfaceRows } from '../services/__fixtures__/shelf-surface-rows'
import { findItemItemCollisions, layoutIssuesFromScene } from '../services/layout-clearance'
import { hosted } from './__fixtures__/place-items-cases'
import { shelfScene } from './__fixtures__/place-items-host-cases'
import { applySceneChanges } from './index'
import { placeItems, shelfBoardTops } from './place-items'
import { roomCheckIssues } from './room-checks'

// The nodes suite checks the same rows against the shelf's real geometry.
test.each(Object.entries(shelfSurfaceRows))('board tops of %s', (key, rows) => {
  const [style, withBottom, height, count, thickness] = key.split(',')
  const shelf = ShelfNode.parse({
    style,
    withBottom: withBottom === 'true',
    height: Number(height),
    rows: Number(count),
    thickness: Number(thickness),
  })
  const tops = shelfBoardTops(shelf)
  expect(tops).toHaveLength(rows.length)
  for (const [index, top] of tops.entries()) expect(top).toBeCloseTo(rows[index]!, 9)
})

/** The shelf scene without the porch, whose box stands over the shelf in plan. */
const bareShelfScene = (): Record<string, AnyNode> => {
  const { item_porch: _porch, ...nodes } = shelfScene().nodes as Record<string, AnyNode>
  const level = nodes.level_h as LevelNode
  return {
    ...nodes,
    level_h: { ...level, children: level.children.filter((id) => id !== 'item_porch') },
  }
}

test('what a shelf holds brings no layout finding of its own', () => {
  const before = bareShelfScene()
  const items = [2.3, 1.7].flatMap((z) =>
    [0.6, 1.2, 1.9].map((y) => ({ assetId: 'book', targetNodeId: 'shelf_books', x: 3, z, y })),
  )
  const outcome = placeItems(
    before,
    { items },
    { activeLevelId: null, catalog: [hosted('book', [0.2, 0.25, 0.15])] },
  )
  const after = applySceneChanges(before, outcome.changes!) as Record<string, AnyNode>
  expect((after.shelf_books as ShelfNode).children).toHaveLength(6)
  expect(layoutIssuesFromScene(Object.values(after))).toEqual(
    layoutIssuesFromScene(Object.values(before)),
  )
  expect(roomCheckIssues(after)).toEqual(roomCheckIssues(before))
})

test('two things at one point of one board still overlap', () => {
  const before = bareShelfScene()
  const item = { assetId: 'book', targetNodeId: 'shelf_books', x: 3, z: 2, y: 1.2 }
  const outcome = placeItems(
    before,
    { items: [item, item] },
    { activeLevelId: null, catalog: [hosted('book', [0.2, 0.25, 0.15])] },
  )
  const after = applySceneChanges(before, outcome.changes!) as Record<string, AnyNode>
  expect(findItemItemCollisions({ nodes: Object.values(after) })).toHaveLength(1)
})
