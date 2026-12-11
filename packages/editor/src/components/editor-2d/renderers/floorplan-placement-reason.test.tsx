import { afterEach, expect, test } from 'bun:test'
import type { AnyNode } from '@pascal-app/core'
import usePlacementPreview from '../../../store/use-placement-preview'
import { renderCurrentMarkup } from '../../../test-utils/render-current-markup'
import { FloorplanPlacementPreviewLayer } from './floorplan-placement-preview-layer'

afterEach(() => {
  usePlacementPreview.getState().clear()
})

const ghost = { id: 'item_ghost', type: 'unregistered-ghost', parentId: null } as unknown as AnyNode

test('a refused plan ghost says why beside its cursor, outside the red tint', () => {
  usePlacementPreview.getState().set(ghost)
  usePlacementPreview.getState().setValidity(false, 'Point at a wall to place this.', [1.5, 0, -2])
  const markup = renderCurrentMarkup(
    <svg>
      <FloorplanPlacementPreviewLayer />
    </svg>,
  )
  expect(markup).toContain('data-floorplan-placement-reason')
  expect(markup).toContain('Point at a wall to place this.')
  expect(markup).toContain('translate(1.5 -2)')
  // The label is not inside the tinted ghost group, so it keeps its own colours.
  expect(markup.indexOf('data-floorplan-placement-reason')).toBeGreaterThan(
    markup.indexOf('data-floorplan-placement-dimensions'),
  )
})

test('a valid plan ghost shows no reason', () => {
  usePlacementPreview.getState().set(ghost)
  usePlacementPreview.getState().setValidity(true, null, null)
  const markup = renderCurrentMarkup(
    <svg>
      <FloorplanPlacementPreviewLayer />
    </svg>,
  )
  expect(markup).not.toContain('data-floorplan-placement-reason')
})
