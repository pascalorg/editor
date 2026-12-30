import { afterEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeDefinition,
  ColumnNode,
  createTerrainField,
  emitter,
  encodeTerrainField,
  ItemNode,
  LeanToExtensionNode,
  LevelNode,
  registerNode,
  SlabNode,
  StairNode,
  StairSegmentNode,
  useLiveNodeOverrides,
  useScene,
  WallNode,
  WindowNode,
} from '@pascal-app/core'
import {
  getMovingNode,
  selectWallDrawVariant,
  useDrawingFamilyPreview,
  useEditor,
  usePlacementPreview,
  usePlacementTyping,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { act } from '@react-three/test-renderer'
import { z } from 'zod'
import { type DrawnView, openView, storey } from './drawn-views'
import { building, installEditorScene, level, site } from './editor-scene'
import { boxAsset, paintFrame } from './harness'

let view: DrawnView
afterEach(async () => {
  await view?.close()
})
installEditorScene()

// Raw events leave animation frames queued unless a test explicitly checks the next paint.
type Point = [number, number]
const move = (at: Point) => view.input('pointermove', at)
async function click(at: Point) {
  for (const type of ['pointerdown', 'pointerup', 'click'])
    await view.input(type, at, { detail: 1 })
}
const draft = () => useDrawingFamilyPreview.getState().preview
const steps = () => useScene.temporal.getState().pastStates.length
const canopy = 'lean-to-extension'
async function arm(tool: string, layout: '2d' | '3d' = '2d', nodes: AnyNode[] = []) {
  storey(nodes, layout)
  selectWallDrawVariant('walls')
  useEditor.getState().setContinuation('canopy', 'continuous')
  useEditor.getState().armToolMode({ mode: 'build', tool })
  view = await openView(layout)
}

test('a peer crossing the last wall leg gets a new preview before any split', async () => {
  await arm('wall')
  await click([0, 0])
  await move([6, 0])
  const crossing = WallNode.parse({ parentId: level.id, start: [3, -2], end: [3, 2] })
  await act(async () => {
    useScene.getState().createNode(crossing, level.id)
  })
  await click([6, 0])
  expect(useScene.document.byKind('wall')).toHaveLength(1)
  await click([6, 0])
  expect(useScene.document.byKind('wall')).toHaveLength(4)
})

const far = WallNode.parse({ parentId: level.id, start: [20, 20], end: [30, 20] })
const rename = () => act(async () => useScene.getState().updateNode(far.id, { name: 'Far' }))
function previewPose() {
  const node = usePlacementPreview.getState().node
  if (!node || !('position' in node) || !('rotation' in node)) throw new Error('No pose shown')
  return { id: node.id, position: node.position, rotation: node.rotation }
}

for (const [tool, action] of [
  ['column', 'r'],
  ['door', 'r'],
  ['column', 'Alt'],
  ['item', 'r'],
  ['item', 'Alt'],
  ['stair', 'snap'],
  [canopy, 'f'],
  [canopy, 'r'],
  [canopy, 't'],
  [canopy, 'snap'],
] as const)
  test(`${tool} places on the first click after a distant edit and ${action}`, async () => {
    const wall = WallNode.parse({ parentId: level.id, start: [0, 0], end: [10, 0] })
    const at: Point = [4.13, tool === 'door' ? 0.05 : 5.13]
    useEditor.getState().setSelectedItem(boxAsset)
    await arm(tool, '2d', [far, wall])
    await act(async () => useEditor.getState().setSnappingMode('item', 'grid'))
    if (tool === canopy) {
      if (action === 'f')
        await act(async () => useEditor.getState().setContinuation('canopy', 'single'))
      else await click([1, 5])
    }
    await view.move(at)
    await rename()
    if (action === 'snap') await act(async () => useEditor.getState().cycleSnappingMode())
    else await view.key(action)
    await act(async () => paintFrame())
    const shown = previewPose()
    for (const type of ['pointerdown', 'pointerup', 'click'])
      await view.input(type, at, { detail: 1, altKey: action === 'Alt' })
    expect(useScene.document.byKind(tool)).toMatchObject([shown])
  })

for (const tool of ['column', canopy])
  for (const zoom of [true, false])
    test(`${tool} follows ${zoom ? 'zoom at a fixed screen point' : 'moves without screen coordinates'} after a distant edit`, async () => {
      await arm(tool, '3d', [far])
      if (tool === canopy) await click([0, 0])
      const grid = (x: number) =>
        ({
          position: [x, 0, x],
          localPosition: [x, 0, x],
          nativeEvent: zoom ? { clientX: 500, clientY: 500 } : {},
        }) as never
      await act(async () => emitter.emit('grid:move', grid(2)))
      await act(async () => useScene.getState().updateNode(far.id, { end: [31, 20] }))
      await act(async () => emitter.emit('grid:move', grid(5)))
      await act(async () => paintFrame())
      const shown = previewPose()
      await view.input('pointerdown', [2, 2])
      await act(async () => emitter.emit('grid:click', grid(5)))
      expect(useScene.document.byKind(tool)).toMatchObject([shown])
    })

for (const node of [
  ColumnNode.parse({ parentId: level.id, position: [1, 0, 1] }),
  ItemNode.parse({ parentId: level.id, position: [1, 0, 1], asset: boxAsset }),
])
  test(`a grabbed ${node.type} drops on release after a distant edit and R`, async () => {
    storey([far, node], '2d')
    useEditor.getState().setPlacementDragMode(true)
    useEditor.getState().setMovingNode(node)
    view = await openView('2d')
    await view.input('pointermove', [1, 1], { buttons: 1 })
    await view.input('pointermove', [4, 5], { buttons: 1 })
    await rename()
    await view.key('r')
    await view.input('pointerup', [4, 5])
    expect(getMovingNode()).toBeNull()
    expect(useScene.document.get(node.id)).toMatchObject({ position: [4, 0, 5] })
  })

test('a column follows the pointer when its distant alignment anchor moves away', async () => {
  const other = ColumnNode.parse({ parentId: level.id, position: [3, 0, 15] })
  await arm('column', '2d', [other])
  await act(async () => useEditor.getState().setSnappingMode('item', 'lines'))
  const at: Point = [3.04, 3]
  await view.move(at)
  expect(previewPose().position).toEqual([3, 0, 3])
  await act(async () => useScene.getState().updateNode(other.id, { position: [8, 0, 15] }))
  await click(at)
  expect(useScene.document.byKind('column').find((n) => n.id !== other.id)).toMatchObject({
    position: [expect.closeTo(at[0]), 0, at[1]],
  })
})

test('turning a door confirms the nearer wall now shown under it', async () => {
  const wall = (z: number) => WallNode.parse({ parentId: level.id, start: [0, z], end: [10, z] })
  const first = wall(0)
  const closer = wall(0.14)
  const at: Point = [4, 0.15]
  await arm('door', '2d', [first])
  await view.move(at)
  expect(usePlacementPreview.getState().node?.parentId).toBe(first.id)
  await act(async () => useScene.getState().createNode(closer, level.id))
  await view.key('r')
  expect(usePlacementPreview.getState().node?.parentId).toBe(closer.id)
  await click(at)
  expect(useScene.document.byKind('door')).toMatchObject([{ parentId: closer.id }])
})

test('a stair takes its new number after another stair is built upstairs', async () => {
  const upper = LevelNode.parse({ parentId: building.id, level: 1 })
  await arm('stair', '2d', [upper])
  await move([3, 3])
  const other = StairNode.parse({ parentId: upper.id, fromLevelId: upper.id })
  await act(async () => useScene.getState().createNode(other, upper.id))
  await click([3, 3])
  expect(useScene.document.byKind('stair').find((n) => n.parentId === level.id)?.name).toBe(
    'Staircase 2',
  )
})

test('a stair sizes its flight to a late level height on the first click', async () => {
  await arm('stair')
  await move([3, 3])
  await act(async () => useScene.getState().updateNode(level.id, { height: 3.6 }))
  await click([3, 3])
  expect(useScene.document.byKind('stair-segment')).toMatchObject([{ height: expect.closeTo(3.6) }])
})

for (const tool of ['column', 'item'] as const)
  test(`${tool} follows late terrain on the first click`, async () => {
    useEditor.getState().setSelectedItem(boxAsset)
    await arm(tool)
    await move([3, 3])
    const field = createTerrainField({ origin: [0, 0], cols: 9, rows: 9, spacing: 1, step: 0.01 })
    field.heights.fill(120)
    await act(async () =>
      useScene.getState().updateNode(site.id, { terrain: encodeTerrainField(field) }),
    )
    await click([3, 3])
    expect(useScene.document.byKind(tool)).toMatchObject([
      { position: [3, expect.closeTo(1.2), 3] },
    ])
  })

test('a peer removing the slab cannot drop the held item through to the floor', async () => {
  const slab = SlabNode.parse({
    parentId: level.id,
    elevation: 0.6,
    polygon: [
      [0, 0],
      [6, 0],
      [6, 6],
      [0, 6],
    ],
  })
  storey([slab], '2d')
  useEditor.getState().setSelectedItem(boxAsset)
  useEditor.getState().armToolMode({ mode: 'build', tool: 'item' })
  view = await openView('2d')
  await move([3, 3])
  await act(async () => {
    useScene.getState().deleteNode(slab.id)
  })
  await click([3, 3])
  expect(useScene.document.byKind('item')).toHaveLength(0)
  expect(useEditor.getState().tool).toBe('item')
  await move([4, 4])
  await click([4, 4])
  expect(useScene.document.byKind('item')).toHaveLength(1)
})

test('a closer wall added under the pointer needs a second click', async () => {
  const wall = (z: number) =>
    WallNode.parse({ parentId: level.id, start: [0, z], end: [10, z], height: 3 })
  const first = wall(0)
  const closer = wall(0.14)
  const at: Point = [4, 0.15]
  await arm('window', '2d', [first])
  await move(at)
  expect(usePlacementPreview.getState().node?.parentId).toBe(first.id)
  await act(async () => useScene.getState().createNode(closer, level.id))
  await click(at)
  expect(useScene.document.byKind('window')).toHaveLength(0)
  expect(usePlacementPreview.getState().node?.parentId).toBe(closer.id)
  await click(at)
  expect(useScene.document.byKind('window')[0]?.parentId).toBe(closer.id)
})

for (const moved of [false, true])
  test(`a slab added under an item needs confirmation only at the same point (moved ${moved})`, async () => {
    const slab = SlabNode.parse({
      parentId: level.id,
      elevation: 0.6,
      polygon: [
        [0, 0],
        [6, 0],
        [6, 6],
        [0, 6],
      ],
    })
    useEditor.getState().setSelectedItem(boxAsset)
    await arm('item')
    await move([3, 3])
    await act(async () => useScene.getState().createNode(slab, level.id))
    if (!moved) {
      await click([3, 3])
      expect(useScene.document.byKind('item')).toHaveLength(0)
      expect(usePlacementPreview.getState().node?.position?.[1]).toBeCloseTo(0.6)
    }
    await click(moved ? [4, 4] : [3, 3])
    expect(useScene.document.byKind('item')[0]?.position[1]).toBeCloseTo(0.6)
  })

test('a peer widening the moving opening needs a second click at the same point', async () => {
  const wall = WallNode.parse({ parentId: level.id, start: [0, 0], end: [10, 0], height: 3 })
  const pane = WindowNode.parse({
    parentId: wall.id,
    wallId: wall.id,
    position: [2, 1.5, 0],
    width: 1.2,
  })
  storey([wall, pane], '2d')
  useEditor.getState().setMovingNode(pane)
  view = await openView('2d')
  await move([5, 0.05])
  await act(async () => {
    useScene.getState().updateNode(pane.id, { width: 3 })
  })
  await click([5, 0.05])
  expect(getMovingNode()?.id).toBe(pane.id)
  expect(steps()).toBe(1)
  await click([5, 0.05])
  expect(getMovingNode()).toBeNull()
  expect(useScene.document.get(pane.id)).toMatchObject({ width: 3, position: [5, 1.5, 0] })
})

test('a fraction of a pixel after a canvas pickup leaves an item in place', async () => {
  const item = ItemNode.parse({ parentId: level.id, position: [2, 0, 2], asset: boxAsset })
  storey([item], '3d')
  view = await openView('3d')
  await act(async () => {
    useEditor
      .getState()
      .setPlacementDragMode(false, { clientX: 500, clientY: 500, target: new HTMLCanvasElement() })
    useEditor.getState().setMovingNode(item)
  })
  for (const type of ['pointermove', 'pointerdown', 'pointerup', 'click'])
    await view.input(type, [2, 2], { clientX: 500.2, clientY: 500 })
  expect(getMovingNode()).toBeNull()
  expect(steps()).toBe(0)
  expect(useScene.document.get(item.id)?.position).toEqual(item.position)
})

test('the visible stair on a deck uses the resized flight', async () => {
  registerNode({
    kind: 'testdeck',
    schemaVersion: 1,
    schema: z.object({ type: z.literal('testdeck') }).passthrough(),
    category: 'site',
    defaults: () => ({}),
    capabilities: {
      surfaces: {
        top: {
          height: () => 0.6,
          boundary: () => [
            [-2, -1.5],
            [2, -1.5],
            [2, 1.5],
            [-2, 1.5],
          ],
        },
      },
    },
  } as unknown as AnyNodeDefinition)
  const deck = {
    id: 'deck_1',
    type: 'testdeck',
    object: 'node',
    parentId: level.id,
    position: [0, 0, 0],
    rotation: [0, 0, 0],
    visible: true,
    metadata: {},
  } as unknown as AnyNode
  const stair = StairNode.parse({
    parentId: level.id,
    fromLevelId: level.id,
    position: [8, 0, 8],
    children: ['sseg_old'],
  })
  const flight = StairSegmentNode.parse({
    id: 'sseg_old',
    parentId: stair.id,
    segmentType: 'stair',
    width: 1,
    length: 4.5,
    height: 3,
    stepCount: 16,
  })
  storey([deck, stair, flight], '3d')
  useEditor.getState().setSnappingMode('polygon', 'lines')
  useEditor.getState().setMovingNode(stair)
  view = await openView('3d')
  await move([8, 8])
  await move([0.3, -2.1])
  await act(async () => paintFrame())
  expect(useLiveNodeOverrides.getState().get(flight.id)).toMatchObject({
    height: 0.6,
    stepCount: 4,
  })
  expect(useLiveNodeOverrides.getState().get(stair.id)?.visible).not.toBe(false)
  expect(steps()).toBe(0)
})

test('Tab turns the latest beam direction by fifteen degrees', async () => {
  await arm('beam')
  await click([0, 0])
  await move([0, 4])
  await view.key('Tab')
  await click([0, 4])
  const [beam] = useScene.document.byKind('beam')
  expect(beam).toBeDefined()
  const [x, z] = beam!.end
  expect((Math.atan2(z, x) * 180) / Math.PI).toBeCloseTo(105, 0)
})

test('typing a wall leg leaves the pointer free for the next one', async () => {
  await arm('wall')
  await act(async () => {
    selectWallDrawVariant('polygon')
  })
  await click([0, 0])
  await move([5, 0])
  await view.key('3')
  await view.key('Enter')
  expect(draft()?.points.at(-1)).toEqual([3, 0, 0])
  const next = draft()?.cursor
  await act(async () => paintFrame())
  expect(draft()?.cursor).toEqual(next)
  await move([5, 0])
  expect(draft()?.cursor).toEqual([5, 0, 0])
})

for (const key of ['1', '2', '3', 'Backspace', 'Enter'])
  test(`canopy run ignores ${key} and keeps its anchor`, async () => {
    await arm(canopy)
    await click([0, 0])
    await move([4, 0])
    await view.key(key)
    expect(usePlacementTyping.getState().isActive).toBe(false)
    expect(steps()).toBe(0)
    await view.key('Escape')
    expect(useEditor.getState().tool).toBe(canopy)
    await click([4, 0])
    expect(steps()).toBe(0)
  })

test('first Escape drops an item preview while keeping the tool', async () => {
  storey([], '3d')
  useEditor.getState().setSelectedItem(boxAsset)
  useEditor.getState().armToolMode({ mode: 'build', tool: 'item' })
  view = await openView('3d')
  await move([3, 4])
  await view.key('Escape')
  expect(useEditor.getState().tool).toBe('item')
  expect(usePlacementPreview.getState().node).toBeNull()
})

test('Escape over the canvas keeps the selection when leaving wall drawing', async () => {
  const wall = WallNode.parse({ parentId: level.id, start: [0, 0], end: [3, 0] })
  await arm('wall', '3d', [wall])
  await act(async () => {
    useViewer.getState().setSelection({ selectedIds: [wall.id] })
  })
  await move([3, 4])
  await view.key('Escape')
  expect(useViewer.getState().selection.selectedIds).toEqual([wall.id])
})

test('Escape cancels a 3D canopy menu move without reselecting it', async () => {
  const node = LeanToExtensionNode.parse({ parentId: level.id, hostKind: 'freestanding' })
  storey([node], '3d')
  useEditor.getState().setMovingNode(node)
  view = await openView('3d')
  await move([5, 4])
  await view.key('Escape')
  expect(getMovingNode()).toBeNull()
  expect(useViewer.getState().selection.selectedIds).toEqual([])
  expect(steps()).toBe(0)
})
