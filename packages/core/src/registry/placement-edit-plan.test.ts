import { expect, test } from 'bun:test'
import { RoofNode, RoofSegmentNode } from '../schema'
import type { AnyNode } from '../schema/types'
import {
  placementEditChanges,
  placementEditPreview,
  placementEditSelection,
} from './placement-edit-plan'

const level = { id: 'level_plan', parentId: null } as unknown as AnyNode
const roof = RoofNode.parse({ id: 'roof_plan', parentId: 'level_roof' })
const segment = RoofSegmentNode.parse({ id: 'rseg_plan', parentId: roof.id })
const roofLevel = { ...level, id: 'level_roof' } as AnyNode

test('creates land parents first, whichever order the plan lists them in', () => {
  const changes = placementEditChanges({
    node: roof,
    creates: [
      { node: segment, parentId: roof.id },
      { node: roofLevel, parentId: 'building_plan' },
    ],
  })
  expect(changes.create.map(({ node }) => node.id)).toEqual([
    'level_roof',
    'roof_plan',
    'rseg_plan',
  ])
  expect(changes.create[2]).toMatchObject({ parentId: roof.id, node: { parentId: roof.id } })
})

test('changes and transfers merge per node; removals become deletes', () => {
  const changes = placementEditChanges({
    node: roof,
    changes: [
      { id: 'gutter_a', data: { length: 2 } as Partial<AnyNode> },
      { id: 'gutter_a', data: { size: 0.1 } as Partial<AnyNode> },
    ],
    transfers: [{ id: 'gutter_a', parentId: 'rseg_other' }],
    removals: ['spawn_old'],
  })
  expect(changes.update).toEqual([
    { id: 'gutter_a', data: { length: 2, size: 0.1, parentId: 'rseg_other' } as never },
  ])
  expect(changes.delete).toEqual(['spawn_old'])
})

test('a plan that both creates and changes, or creates twice, is refused', () => {
  expect(() => placementEditChanges({ node: roof, changes: [{ id: roof.id, data: {} }] })).toThrow()
  expect(() =>
    placementEditChanges({ node: roof, creates: [{ node: roof, parentId: null }] }),
  ).toThrow()
  expect(() =>
    placementEditChanges({
      node: roof,
      removals: ['gutter_a'],
      transfers: [{ id: 'gutter_a', parentId: 'x' }],
    }),
  ).toThrow()
})

test('the preview draws creates as drafts, changes as overrides and hides removals', () => {
  const preview = placementEditPreview({
    node: roof,
    creates: [{ node: segment, parentId: roof.id }],
    changes: [{ id: 'gutter_a', data: { length: 2 } as Partial<AnyNode> }],
    removals: ['spawn_old'],
  })
  expect(preview.draftNodes.map((node) => node.id)).toEqual([roof.id, segment.id])
  expect(preview.overrides).toEqual({ gutter_a: { length: 2 }, spawn_old: { visible: false } })
})

test('selection defaults to the placed node', () => {
  expect(placementEditSelection({ node: roof })).toEqual([roof.id])
  expect(placementEditSelection({ node: roof, selection: [segment.id] })).toEqual([segment.id])
})
