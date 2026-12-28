import { afterEach, describe, expect, test } from 'bun:test'
import { type AnyNode, type FenceNode, LevelNode, SlabNode, useScene } from '@pascal-app/core'
import { useDrawingFamilyPreview, useEditor } from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { act } from '@react-three/test-renderer'
import type { Object3D } from 'three'
import { type DrawnView, openView, storey } from './drawn-views'
import { building, installEditorScene, level } from './editor-scene'

const terrace = SlabNode.parse({
  id: 'slab_terrace',
  parentId: level.id,
  polygon: [
    [4, -4],
    [8, -4],
    [8, 4],
    [4, 4],
  ],
  elevation: 1,
})
const fences = () => useScene.document.byKind('fence') as FenceNode[]
const points = () => useDrawingFamilyPreview.getState().preview?.points ?? []
const near = (at: readonly number[]) => at.map((value) => expect.closeTo(value, 3))

let view: DrawnView | null = null
afterEach(async () => {
  await view?.close()
  view = null
})
installEditorScene()

const arm = async (
  mode: '2d' | '3d' | 'split',
  drawn: 'continuous' | 'curved' | 'freehand',
  { snapping = 'off' as 'off' | 'angles', nodes = [] as AnyNode[] } = {},
) => {
  storey(nodes, mode)
  useEditor.getState().setContinuation('fence', drawn)
  useEditor.getState().setSnappingMode('wall', snapping)
  useEditor.getState().armToolMode({ mode: 'build', tool: 'fence' })
  view = await openView(mode)
  return view
}

test('drawn in the plan beside the 3D view, it stands on the terrace under it', async () => {
  const v = await arm('split', 'continuous', { nodes: [terrace] })
  for (const at of [
    [5, 1],
    [7, 1],
  ] as [number, number][])
    for (const type of ['pointermove', 'pointerdown', 'pointerup', 'click'])
      await v.plan!.event(type, at, { detail: 1 })
  expect(fences()).toHaveLength(1)
  expect(fences()[0]).toMatchObject({ start: [5, 1], end: [7, 1], supportSlabId: terrace.id })
})

for (const drawn of ['continuous', 'curved'] as const)
  test(`${drawn}: each point lies under the pointer, whatever the one before stands on`, async () => {
    const v = await arm('3d', drawn, { nodes: [terrace] })
    await v.click([0, 1])
    // The terrace is 1 m up: the pointer meets it a twentieth of the way before the ground.
    await v.move([6, 1])
    const { cursor, pointed } = useDrawingFamilyPreview.getState().preview!
    expect([cursor![0], pointed, cursor![2]]).toEqual(near([5.8, 1, 1.05]))
    await v.click([6, 1])
    await v.click([1, 3])
    await v.key('Enter')
    const [first] = fences()
    if (drawn === 'curved')
      expect(first!.path).toEqual([near([0, 1]), near([5.8, 1.05]), near([1, 3])] as never)
    else {
      expect(first!.end).toEqual(near([5.8, 1.05]) as never)
      expect(fences()[1]!.end).toEqual(near([1, 3]) as never)
    }
  })

test('leaving the storey drops the platform drawn on, with the plan alone on screen', async () => {
  const upper = LevelNode.parse({ id: 'level_upper', parentId: building.id, level: 1 })
  await arm('2d', 'continuous', { nodes: [terrace] })
  await act(async () => {
    useScene.getState().createNode(upper, building.id)
    useEditor.getState().setToolDefaults('fence', { height: 1.1, supportSurfaceNodeId: terrace.id })
  })
  expect(useEditor.getState().toolDefaults.fence?.supportSurfaceNodeId).toBe(terrace.id)
  await act(async () => useViewer.getState().setSelection({ levelId: upper.id }))
  expect(useEditor.getState().toolDefaults.fence).toEqual({ height: 1.1 })
})

for (const mode of ['2d', '3d'] as const)
  describe(`${mode} fence`, () => {
    test('a typed length is kept beside a corner drawn before', async () => {
      const v = await arm(mode, 'continuous')
      for (const at of [
        [0, 0],
        [4, 0],
        [4, 4],
        [0, 4],
      ] as [number, number][])
        await v.click(at)
      await v.move([0, 1])
      for (const key of ['3', '.', '9', '7', 'Enter']) await v.key(key)
      expect(fences()).toHaveLength(4)
      expect(fences()[3]).toMatchObject({ start: near([0, 4]), end: near([0, 0.03]) })
    })

    test('a leg of three centimetres is drawn', async () => {
      const v = await arm(mode, 'continuous')
      await v.click([0, 0])
      await v.click([0.03, 0])
      expect(fences()).toHaveLength(1)
      expect(fences()[0]!.end).toEqual(near([0.03, 0]) as never)
    })

    test('a curve keeps a gap of three centimetres', async () => {
      const v = await arm(mode, 'curved')
      await v.click([0, 0])
      await v.click([3, 0])
      await v.click([3, 3])
      await v.click([0.03, 0])
      await v.key('Enter')
      expect(fences()[0]!.path!.at(-1)).toEqual(near([0.03, 0]) as never)
    })

    test('a point of a curve is held to no direction', async () => {
      const v = await arm(mode, 'curved', { snapping: 'angles' })
      await v.click([0, 0])
      await v.click([4, 0.4])
      expect(points()[1]).toEqual(near([4, 0, 0.4]) as never)
    })

    test('a finished curve is selected and the tool put down, whatever other tools repeat', async () => {
      const v = await arm(mode, 'curved')
      useEditor.getState().setContinuation('point', 'repeat')
      await v.click([0, 0])
      await v.click([2, 2])
      await v.key('Enter')
      expect(useViewer.getState().selection.selectedIds).toEqual([fences()[0]!.id])
      expect(useEditor.getState()).toMatchObject({ tool: null, mode: 'select' })
    })

    test('Escape takes a curve back point by point, then puts the tool down', async () => {
      const v = await arm(mode, 'curved')
      await v.click([0, 0])
      await v.click([2, 2])
      await v.click([4, 0])
      await v.key('Escape')
      expect(points()).toHaveLength(2)
      // With the pointer out of the view too.
      const Blur = (window as unknown as { Event?: typeof Event }).Event ?? Event
      await act(async () => {
        window.dispatchEvent(new Blur('blur'))
      })
      expect(useDrawingFamilyPreview.getState().preview?.cursor).toBeNull()
      await v.key('Escape')
      expect(points()).toHaveLength(1)
      await v.key('Escape')
      expect(points()).toHaveLength(0)
      expect(useEditor.getState().tool).toBe('fence')
      await v.key('Escape')
      expect(useEditor.getState().tool).toBeNull()
      expect(fences()).toHaveLength(0)
    })
  })

test('a curve keeps its sixty-fifth point', async () => {
  const v = await arm('2d', 'curved')
  for (let i = 0; i < 65; i++) await v.click([(i % 13) * 0.4, Math.floor(i / 13) * 0.8])
  await v.key('Enter')
  expect(fences()[0]!.path).toHaveLength(65)
  expect(fences()[0]!.end).toEqual(near([4.8, 3.2]) as never)
})

test('Enter ends a stroke drawn by hand', async () => {
  const v = await arm('3d', 'freehand')
  await v.move([0, 0])
  await v.event('pointerdown', [0, 0])
  for (const x of [1, 2, 3]) await v.event('pointermove', [x, x % 2], { buttons: 1 })
  await v.key('Enter')
  expect(fences()).toHaveLength(1)
  expect(fences()[0]!.end).toEqual(near([3, 1]) as never)
  expect(useViewer.getState().selection.selectedIds).toEqual([fences()[0]!.id])
  await v.event('pointerup', [3, 1])
  expect(fences()).toHaveLength(1)
})

test('a straight leg is set out against the axes in 3D; a curve is not', async () => {
  const guides = () => {
    const found: Object3D[] = []
    view!.canvas!.scene().traverse((object) => {
      const { parameters } =
        (object as { geometry?: { parameters?: { width?: number } } }).geometry ?? {}
      if (parameters?.width === 2000) found.push(object)
    })
    return found.map(({ position, rotation }) => [position.x, position.z, rotation.y])
  }
  const v = await arm('3d', 'continuous')
  await v.move([1, 1])
  expect(guides()).toEqual([])
  await v.click([0, 0])
  await v.move([3, 1])
  expect(guides()).toEqual([
    near([0, 0, 0]),
    near([0, 0, Math.PI / 2]),
    near([3, 1, Math.PI / 2 - Math.atan2(1, 3)]),
  ] as never)
  await v.close()
  view = null
  const curve = await arm('3d', 'curved')
  await curve.click([0, 0])
  await curve.move([3, 1])
  expect(guides()).toEqual([])
})
