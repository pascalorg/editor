import { afterEach, expect, test } from 'bun:test'
import { type AnyNodeId, initializeWallLayout, WallNode } from '@pascal-app/core'
import { useDrawingView } from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { act } from '@react-three/test-renderer'
import * as ReactDOM from 'react-dom'
import { type DrawnView, openView, storey } from './drawn-views'
import { installEditorScene, level } from './editor-scene'

// A size in the plan is typed after a click on it, and moved aside by a drag.

let view: DrawnView | null = null
afterEach(async () => {
  await view?.close()
  view = null
  for (const id of Object.keys(useDrawingView.getState().annotationLayoutOverrides))
    useDrawingView.getState().setAnnotationLayoutOverride(id, null)
})
installEditorScene()

async function label() {
  ;(ReactDOM.createPortal as unknown as { mockRestore?: () => void }).mockRestore?.()
  const wall = WallNode.parse({ id: 'wall_a', parentId: level.id, start: [0, 0], end: [4, 0] })
  initializeWallLayout([wall])
  storey([wall], '2d')
  useViewer.getState().setSelection({ levelId: level.id, selectedIds: [wall.id as AnyNodeId] })
  view = await openView('2d')
  const { dom } = view.plan!
  // What the whole editor draws over the words for a click.
  const hit = dom.document.querySelector('[data-floorplan-dimension-text] text')!
  hit.setAttribute('data-floorplan-dimension-hit', '')
  const send = (type: string, at: [number, number], buttons: number) =>
    view!.plan!.event(type, at, { buttons }, hit as never)
  const field = () => dom.document.querySelector('[data-floorplan-dimension-edit-overlay] input')
  const moved = () => Object.keys(useDrawingView.getState().annotationLayoutOverrides).length
  return { send, field, moved }
}

test('a click on a size opens its field', async () => {
  const { send, field, moved } = await label()
  await send('pointerdown', [2, 0], 1)
  await send('pointerup', [2, 0], 0)
  await send('click', [2, 0], 0)
  await act(async () => {})
  expect(field()).not.toBeNull()
  expect(moved()).toBe(0)
})

test('a drag moves it aside and opens nothing', async () => {
  const { send, field, moved } = await label()
  await send('pointerdown', [2, 0], 1)
  await send('pointermove', [2, 1], 1)
  await send('pointerup', [2, 1], 0)
  await send('click', [2, 1], 0)
  expect(field()).toBeNull()
  expect(moved()).toBe(1)
})
