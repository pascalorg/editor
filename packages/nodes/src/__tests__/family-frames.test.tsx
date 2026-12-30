import { afterEach, expect, test } from 'bun:test'
import { ItemNode, useLiveNodeOverrides, useScene, WallNode, WindowNode } from '@pascal-app/core'
import {
  getMovingNode,
  useDrawingFamilyPreview,
  useEditor,
  usePlacementPreview,
} from '@pascal-app/editor'
import { act } from '@react-three/test-renderer'
import { type DrawnView, openView, storey } from './drawn-views'
import { installEditorScene, level } from './editor-scene'
import { boxAsset, paintFrame } from './harness'

let view: DrawnView
afterEach(async () => {
  await view?.close()
})
installEditorScene()
const wall = (z: number) =>
  WallNode.parse({ parentId: level.id, start: [0, z], end: [10, z], height: 3 })
const frame = () => act(async () => paintFrame())

test('refusing a moved window shows it off the wall and a valid slide has one pose', async () => {
  const host = wall(0)
  const one = WindowNode.parse({ parentId: host.id, wallId: host.id, position: [2, 1.5, 0] })
  const two = WindowNode.parse({ ...one, id: undefined, position: [7, 1.5, 0] })
  storey([host, one, two], 'split')
  view = await openView('split')
  await act(async () => useEditor.getState().setMovingNode(one))
  const override = () => useLiveNodeOverrides.getState().get(one.id)
  await view.plan!.event('pointermove', [7, 0.05])
  await frame()
  expect(usePlacementPreview.getState().valid).toBe(false)
  expect(override()?.parentId).toBe(level.id)
  expect(override()?.wallId).toBeUndefined()
  expect(override()?.hostedBy).toBeUndefined()
  await view.plan!.event('pointermove', [4, 0.05])
  await frame()
  expect(usePlacementPreview.getState().valid).toBe(true)
  expect(override()?.position).toBeUndefined()
})

test('an unbound wall item can move to a second wall in plan', async () => {
  const a = wall(0),
    b = wall(5)
  const item = ItemNode.parse({
    parentId: a.id,
    wallId: a.id,
    asset: { ...boxAsset, attachTo: 'wall-side' },
    position: [2, 1.5, 0.05],
  })
  storey([a, b, item], 'split')
  view = await openView('split')
  await act(async () => useEditor.getState().setMovingNode(item))
  for (const event of ['pointermove', 'pointerdown', 'pointerup', 'click'])
    await view.plan!.event(event, [5, 5.05])
  expect(getMovingNode()).toBeNull()
  expect(useScene.document.get(item.id)?.parentId).toBe(b.id)
})

async function arm(kind: string) {
  const layout = kind === 'column' ? 'split' : '2d'
  storey([], layout)
  useEditor.getState().armToolMode({ mode: 'build', tool: kind })
  view = await openView(layout)
  return view
}
for (const kind of ['slab', 'wall', 'roof', 'fence', 'column']) {
  test(`${kind} checks four moves before paint`, async () => {
    const v = await arm(kind)
    let count = 0
    const stop =
      kind === 'column'
        ? usePlacementPreview.subscribe((s, p) => {
            if (s.node && s.node !== p.node) count++
          })
        : useDrawingFamilyPreview.subscribe(({ preview }) => {
            if (preview) count++
          })
    try {
      for (const x of [1, 2, 3, 4]) await v.input('pointermove', [x, 2])
      expect(count).toBe(4)
      await frame()
      expect(count).toBe(4)
    } finally {
      stop()
    }
  })
  test(`${kind} discards a lost press then accepts before paint`, async () => {
    const v = await arm(kind)
    const send = (type: string) => v.input(type, [3, 2], { detail: 1 })
    await send('pointermove')
    await send('pointerdown')
    await act(async () => {
      v.plan!.dom.dispatchEvent(new v.plan!.dom.Event('blur'))
    })
    await send('pointerup')
    await send('click')
    await frame()
    const count = () =>
      kind === 'column'
        ? useScene.document.byKind('column').length
        : (useDrawingFamilyPreview.getState().preview?.points.length ?? 0)
    expect(count()).toBe(0)
    for (const type of ['pointermove', 'pointerdown', 'pointerup', 'click']) await send(type)
    await frame()
    expect(count()).toBe(1)
  })
}
test('Enter on a focused tile during placement consumes the key', async () => {
  const { plan } = await arm('column')
  const { dom } = plan!
  const tile = dom.document.body.appendChild(dom.document.createElement('button'))
  tile.focus()
  const event = plan!.keyEvent('keydown', 'Enter', {})
  await act(async () => {
    tile.dispatchEvent(event as never)
  })
  expect(event.defaultPrevented).toBe(true)
})
