import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  BuildingNode,
  CabinetModuleNode,
  CabinetNode,
  emitter,
  hiddenWallPointerEventsHeld,
  ItemNode,
  LevelNode,
  nodeRegistry,
  RoofNode,
  RoofSegmentNode,
  registerNode,
  ShelfNode,
  SlabNode,
  useScene,
  WallNode,
  WindowNode,
} from '@pascal-app/core'
import {
  PlacementFamilyTool,
  useEditor,
  useKeyboard,
  usePlacementPreview,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { cameraPoseStore, publishCameraPose } from '@pascal-app/viewer/ui'
import { act, create } from '@react-three/test-renderer'
import { Vector3 } from 'three'
import { cabinetDefinition, cabinetModuleDefinition } from '../cabinet/definition'
import { composeNodeDefinition } from '../definition-contributions'
import { elementEditContribution } from '../element/definition.edit'
import { elementRenderDefinition } from '../element/definition.render'
import { itemDefinition } from '../item/definition'
import RoofRenderer from '../roof/renderer'
import { shelfDefinition } from '../shelf/definition'
import { wallDefinition } from '../wall/definition'
import { windowDefinition } from '../window/definition'
import { click } from './press-click'

const building = BuildingNode.parse({ id: 'building_inputs' })
const level = LevelNode.parse({ id: 'level_inputs', parentId: building.id })
const wall = WallNode.parse({ id: 'wall_inputs', parentId: level.id, start: [0, 0], end: [8, 0] })
const slab = SlabNode.parse({
  id: 'slab_inputs',
  parentId: level.id,
  elevation: 0.4,
  polygon: [
    [0, 0],
    [8, 0],
    [8, 8],
    [0, 8],
  ],
})
let restore: () => void
let savedWindow: PropertyDescriptor | undefined
let savedDocument: PropertyDescriptor | undefined
let savedRaf: typeof requestAnimationFrame
let savedCancelRaf: typeof cancelAnimationFrame
let previousEditor: ReturnType<typeof useEditor.getState>
let previousViewer: ReturnType<typeof useViewer.getState>
let previousScene: ReturnType<typeof useScene.getState>
beforeEach(() => {
  savedRaf = globalThis.requestAnimationFrame
  savedCancelRaf = globalThis.cancelAnimationFrame
  globalThis.requestAnimationFrame = () => 0
  globalThis.cancelAnimationFrame = () => {}
  previousEditor = useEditor.getState()
  previousViewer = useViewer.getState()
  previousScene = useScene.getState()
  savedWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  savedDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  globalThis.window = Object.assign(new EventTarget(), {
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
  }) as unknown as Window & typeof globalThis
  globalThis.document = { body: { style: {} } } as unknown as Document
  restore = nodeRegistry._snapshot()
  nodeRegistry._reset()
  registerNode(wallDefinition)
  registerNode(windowDefinition)
  registerNode(shelfDefinition)
  registerNode(composeNodeDefinition(elementRenderDefinition, elementEditContribution))
  useScene
    .getState()
    .setScene(Object.fromEntries([building, level, wall, slab].map((n) => [n.id, n])), [
      building.id,
    ])
  useScene.getState().invalidateHydration()
  useScene.temporal.getState().clear()
  useViewer.getState().setSelection({ buildingId: building.id, levelId: level.id, selectedIds: [] })
  useEditor.setState({
    mode: 'build',
    tool: 'shelf',
    movingNode: null,
    continuationByContext: { ...previousEditor.continuationByContext, point: 'repeat' },
  })
})
afterEach(() => {
  globalThis.requestAnimationFrame = savedRaf
  globalThis.cancelAnimationFrame = savedCancelRaf
  restore()
  useEditor.setState(previousEditor)
  useViewer.setState(previousViewer)
  useScene.setState(previousScene)
  for (const [key, value] of [
    ['window', savedWindow],
    ['document', savedDocument],
  ] as const) {
    if (value) Object.defineProperty(globalThis, key, value)
    else Reflect.deleteProperty(globalThis, key)
  }
})
const grid = (position: [number, number, number]) =>
  ({ position, normal: [0, 1, 0], nativeEvent: { altKey: false } }) as never
function Keyboard() {
  useKeyboard()
  return null
}
const key = async (value: string) =>
  act(async () => {
    const event = new Event('keydown')
    Object.defineProperty(event, 'key', { value })
    window.dispatchEvent(event)
  })

test('Alt and snapping-mode changes refresh the stationary placement immediately', async () => {
  useScene.getState().createNode(
    WindowNode.parse({
      parentId: wall.id,
      wallId: wall.id,
      position: [3, 1.5, 0],
    }),
    wall.id,
  )
  useEditor.setState({ tool: 'window' })
  const renderer = await create(<PlacementFamilyTool />)
  let writes = 0
  const stop = useScene.subscribe(() => writes++)
  try {
    await act(async () =>
      emitter.emit('node:move', {
        node: wall,
        position: [3.13, 1.5, 0.1],
        normal: [0, 0, 1],
        stopPropagation() {},
      } as never),
    )
    expect(usePlacementPreview.getState().valid).toBe(false)
    await key('Alt')
    expect(usePlacementPreview.getState().valid).toBe(true)
    expect((usePlacementPreview.getState().node as WindowNode).position[0]).toBeCloseTo(3.13)
    await act(async () => window.dispatchEvent(Object.assign(new Event('keyup'), { key: 'Alt' })))
    expect(usePlacementPreview.getState().valid).toBe(false)
    expect(writes).toBe(0)
  } finally {
    stop()
    await renderer.unmount()
  }
  useEditor.setState({ tool: 'shelf', gridSnapStep: 0.5 })
  const shelfRenderer = await create(<PlacementFamilyTool />)
  try {
    await act(async () => emitter.emit('grid:move', grid([2.13, 0.4, 2.13])))
    const positions = []
    for (let i = 0; i < 3; i++) {
      await act(async () => useEditor.getState().cycleSnappingMode())
      positions.push((usePlacementPreview.getState().node as ShelfNode).position[0])
    }
    expect(positions).toContain(2)
    expect(positions).toContain(2.13)
  } finally {
    await shelfRenderer.unmount()
  }
})

test('mounted surface family rotates a bound shelf, repeats and cancels without an extra node', async () => {
  const renderer = await create(<PlacementFamilyTool />)
  let writes = 0
  const stop = useScene.subscribe(() => writes++)
  await act(async () => emitter.emit('grid:move', grid([2, 0.4, 2])))
  await key('r')
  expect(writes).toBe(0)
  await act(async () => click('grid:click', grid([2, 0.4, 2])))
  const placed = useScene.document.byKind('shelf')[0] as ShelfNode
  expect(placed.surfaceBinding?.target).toBe(slab.id)
  expect(placed.rotation[1]).toBeCloseTo(Math.PI / 4)
  expect(useEditor.getState().tool).toBe('shelf')
  await act(async () => click('grid:click', grid([4, 0.4, 2])))
  expect(useScene.document.byKind('shelf')).toHaveLength(2)
  await key('Escape')
  expect(useScene.document.byKind('shelf')).toHaveLength(2)
  stop()
  await renderer.unmount()
})

test('mounted opening family rejects an off-host click after a valid preview', async () => {
  useEditor.setState({ tool: 'window' })
  const renderer = await create(<PlacementFamilyTool />)
  const hit = {
    node: wall,
    position: [3, 1.5, 0.1],
    normal: [0, 0, 1],
    stopPropagation: () => {},
  } as never
  await act(async () => emitter.emit('node:move', hit))
  await act(async () => click('grid:click', grid([3, 0, 5])))
  expect(useScene.document.byKind('window')).toHaveLength(0)
  await act(async () => click('node:click', hit))
  const placed = useScene.document.byKind('window')[0] as WindowNode
  expect(placed.parentId).toBe(wall.id)
  expect(placed.position[0]).toBe(3)
  await renderer.unmount()
})

test('the family gizmo keeps its grab offset and commits on pointer release in one undo step', async () => {
  const shelf = ShelfNode.parse({
    parentId: level.id,
    position: [2, 0.4, 2],
    surfaceBinding: { target: slab.id, feature: 'top', u: 2, v: 2, pose: 'vertical' },
  })
  useScene.getState().createNode(shelf, level.id)
  useScene.temporal.getState().clear()
  useEditor.getState().setTool(null)
  useEditor.getState().setPlacementDragMode(true)
  useEditor.getState().setMovingNode(shelf)
  const renderer = await create(<PlacementFamilyTool />)
  await act(async () => emitter.emit('grid:move', grid([2.2, 0.4, 2.2])))
  await act(async () => emitter.emit('grid:move', grid([4.2, 0.4, 3.2])))
  expect(useScene.document.get(shelf.id)).toMatchObject({ position: [2, 0.4, 2] })
  await act(async () => {
    const event = new Event('pointerup')
    Object.defineProperties(event, { button: { value: 0 }, altKey: { value: false } })
    window.dispatchEvent(event)
  })
  expect(useScene.document.get(shelf.id)).toMatchObject({ position: [4, 0.4, 3] })
  expect(useScene.temporal.getState().pastStates).toHaveLength(1)
  useScene.temporal.getState().undo()
  expect(useScene.document.get(shelf.id)).toMatchObject({ position: [2, 0.4, 2] })
  await renderer.unmount()
})

test('family navigation guards, two-stage Escape and short right-click cancellation', async () => {
  const renderer = await create(
    <>
      <Keyboard />
      <PlacementFamilyTool />
    </>,
  )
  try {
    await act(async () => {
      emitter.emit('grid:click', { position: [2, 0.4, 2], nativeEvent: { ctrlKey: true } } as never)
      emitter.emit('grid:click', { position: [2, 0.4, 2], nativeEvent: { buttons: 4 } } as never)
    })
    expect(useScene.document.byKind('shelf')).toHaveLength(0)
    await act(async () => emitter.emit('grid:move', grid([2, 0.4, 2])))
    await key('Escape')
    expect(useEditor.getState().tool).toBe('shelf')
    await key('Escape')
    expect(useEditor.getState().tool).toBeNull()
    await act(async () => useEditor.getState().setTool('shelf'))
    await act(async () => {
      for (const type of ['pointerdown', 'pointerup'])
        window.dispatchEvent(
          Object.assign(new Event(type), { button: 2, clientX: 10, clientY: 10 }),
        )
    })
    expect(useEditor.getState().tool).toBeNull()
    expect(useScene.document.byKind('shelf')).toHaveLength(0)
  } finally {
    await renderer.unmount()
  }
})

test('a new surface placement starts facing the camera', async () => {
  const previous = cameraPoseStore.getState().pose
  publishCameraPose({ position: [10, 8, 0], target: [0, 0, 0], projection: 'perspective' })
  const renderer = await create(<PlacementFamilyTool />)
  try {
    await act(async () => click('grid:click', grid([2, 0.4, 2])))
    expect((useScene.document.byKind('shelf')[0] as ShelfNode).rotation[1]).toBeCloseTo(Math.PI / 2)
  } finally {
    await renderer.unmount()
    cameraPoseStore.setState({ pose: previous })
  }
})

test('one press puts down one thing, wherever the pointer goes before the click of the browser', async () => {
  useEditor.setState({ tool: 'shelf' })
  const renderer = await create(<PlacementFamilyTool />)
  const shelves = () => useScene.document.byKind('shelf')
  const top = { node: slab, position: [2, 0.4, 2], normal: [0, 1, 0], stopPropagation() {} }
  try {
    await act(async () => click('node:click', top))
    expect(shelves()).toHaveLength(1)
    await act(async () => emitter.emit('grid:move', grid([4, 0.4, 2])))
    await act(async () => emitter.emit('grid:click', grid([4, 0.4, 2])))
    expect(shelves()).toHaveLength(1)
    await act(async () => click('grid:click', grid([4, 0.4, 2])))
    expect(shelves()).toHaveLength(2)
  } finally {
    await renderer.unmount()
  }
})

test('free-class placement mounts and repeats with distinct identities', async () => {
  useEditor.setState({ tool: 'pump' })
  const renderer = await create(<PlacementFamilyTool />)
  try {
    await act(async () => click('grid:click', grid([2, 0.4, 2])))
    await act(async () => click('grid:click', grid([4, 0.4, 2])))
    const placed = useScene.document.byKind('pump')
    expect(placed).toHaveLength(2)
    expect(placed[0]!.id).not.toBe(placed[1]!.id)
  } finally {
    await renderer.unmount()
  }
})
test('plan wall picking rejects collinear hits beyond the finite wall end', async () => {
  useEditor.setState({ tool: 'window' })
  const renderer = await create(<PlacementFamilyTool />)
  try {
    await act(async () => click('grid:click', grid([20, 0, 0])))
    expect(useScene.document.byKind('window')).toHaveLength(0)
  } finally {
    await renderer.unmount()
  }
})
test('window holds hidden walls, follows off-host cursor, and rejects top and end faces', async () => {
  useEditor.setState({ tool: 'window' })
  const renderer = await create(<PlacementFamilyTool />)
  try {
    expect(hiddenWallPointerEventsHeld()).toBe(true)
    await act(async () => emitter.emit('grid:move', grid([3, 0, 5])))
    expect(usePlacementPreview.getState().node).toMatchObject({ position: [3, 1.25, 5] })
    for (const normal of [
      [0, 1, 0],
      [1, 0, 0],
    ])
      await act(async () =>
        click('node:click', {
          node: wall,
          position: [3, 1, 0],
          normal,
          stopPropagation() {},
        } as never),
      )
    expect(useScene.document.byKind('window')).toHaveLength(0)
  } finally {
    await renderer.unmount()
  }
  expect(hiddenWallPointerEventsHeld()).toBe(false)
})
test('a justified wall back face uses the hit normal, and type cycling resets style fields', async () => {
  const justified = { ...wall, justification: 'a' as const }
  useScene.getState().updateNode(wall.id, { justification: 'a' })
  useEditor.setState({
    tool: 'window',
    toolDefaults: {
      ...useEditor.getState().toolDefaults,
      window: { windowType: 'fixed', columnRatios: [0.2, 0.8], openingDirection: 'inward' },
    },
  })
  const renderer = await create(<PlacementFamilyTool />)
  try {
    await key('o')
    await act(async () =>
      click('node:click', {
        node: justified,
        position: [3, 1.5, 0],
        normal: [0, 0, -1],
        stopPropagation() {},
      } as never),
    )
    const placed = useScene.document.byKind('window')[0] as WindowNode
    expect(placed.side).toBe('back')
    expect(placed.windowType).toBe('sliding')
    expect(placed.columnRatios).toBeUndefined()
    expect(placed.openingDirection).toBeUndefined()
    for (let i = 0; i < 9; i++) await key('o')
    await key('l')
    expect(usePlacementPreview.getState().node).toMatchObject({
      windowType: 'fixed',
      columnRatios: [1],
      rowRatios: [0.5, 0.5],
    })
  } finally {
    await renderer.unmount()
  }
})
test('Escape through the keyboard cancels a move while retaining selection', async () => {
  const shelf = ShelfNode.parse({ parentId: level.id, position: [1, 0, 1] })
  useScene.getState().createNode(shelf, level.id)
  useViewer.getState().setSelection({ selectedIds: [shelf.id] })
  useEditor.getState().setMovingNode(shelf)
  const renderer = await create(
    <>
      <Keyboard />
      <PlacementFamilyTool />
    </>,
  )
  try {
    await act(async () => emitter.emit('grid:move', grid([3, 0.4, 3])))
    await key('Escape')
    expect(useViewer.getState().selection.selectedIds).toEqual([shelf.id])
    expect(useScene.document.get(shelf.id)).toMatchObject({ position: [1, 0, 1] })
  } finally {
    await renderer.unmount()
  }
})
test('merged roof renderer hits target the segment for openings and normal placements', async () => {
  const roof = RoofNode.parse({ parentId: level.id })
  const segment = RoofSegmentNode.parse({
    parentId: roof.id,
    roofType: 'gable',
    width: 8,
    depth: 6,
    pitch: 30,
    wallHeight: 3,
  })
  useScene.getState().createNodes([
    { node: roof, parentId: level.id },
    { node: segment, parentId: roof.id },
  ])
  for (const tool of ['window', 'pump'] as const) {
    useEditor.setState({ tool })
    const renderer = await create(
      <>
        <PlacementFamilyTool />
        <RoofRenderer node={useScene.document.get(roof.id) as typeof roof} />
      </>,
    )
    try {
      const mesh = renderer.scene.findByProps({ name: 'merged-roof' })
      const group = mesh.parent!
      const position =
        tool === 'window'
          ? [4.05, 3.5, -0.3]
          : [0, segment.wallHeight + Math.tan(Math.PI / 6) * 2, 1]
      await act(async () =>
        renderer.fireEvent(group, 'pointerUp', {
          object: mesh.instance,
          point: new Vector3(...position),
          face: {
            normal: new Vector3(
              tool === 'window' ? 1 : 0,
              tool === 'window' ? 0 : 0.866,
              tool === 'window' ? 0 : 0.5,
            ),
          },
          button: 0,
          stopPropagation() {},
        }),
      )
      const placed = useScene.document.byKind(tool)[0]
      expect(placed).toBeDefined()
      if (tool === 'window')
        expect(placed).toMatchObject({
          parentId: segment.id,
          roofSegmentId: segment.id,
          side: 'front',
        })
      else
        expect(placed).toMatchObject({
          surfaceBinding: { target: segment.id, feature: 'slope:front' },
        })
    } finally {
      await renderer.unmount()
    }
  }
})
test('undeclared children retain hit height while only countertop modules promote to a cabinet', async () => {
  registerNode(cabinetDefinition)
  registerNode(cabinetModuleDefinition)
  registerNode(itemDefinition)
  const cabinet = CabinetNode.parse({ parentId: level.id, withCountertop: true })
  const base = CabinetModuleNode.parse({ parentId: cabinet.id })
  const second = CabinetModuleNode.parse({ parentId: cabinet.id, position: [base.width, 0, 0] })
  const tall = CabinetModuleNode.parse({
    parentId: cabinet.id,
    cabinetType: 'tall',
    position: [2, 0, 0],
  })
  const cushion = ItemNode.parse({
    parentId: base.id,
    asset: {
      id: 'cushion',
      name: 'Cushion',
      url: 'https://example.com/cushion.glb',
      category: 'furniture',
      thumbnail: 'https://example.com/cushion.png',
      src: 'https://example.com/cushion.glb',
      dimensions: [1, 1, 1],
    },
  })
  useScene
    .getState()
    .createNodes(
      [cabinet, base, second, tall, cushion].map((node) => ({ node, parentId: node.parentId! })),
    )
  useEditor.setState({ tool: 'pump' })
  const renderer = await create(<PlacementFamilyTool />)
  try {
    await act(async () =>
      emitter.emit('node:move', {
        node: useScene.document.get(cabinet.id)!,
        position: [base.width, 0.82, 0],
        normal: [0, 1, 0],
        stopPropagation() {},
      } as never),
    )
    expect((usePlacementPreview.getState().node as ShelfNode).surfaceBinding?.feature).toBe(
      `countertop:${second.id}`,
    )
    for (const [host, position] of [
      [tall, [2, 2, 0]],
      [cushion, [0, 1.4, 0]],
      [base, [0, 0.9, 0]],
    ] as const) {
      await act(async () =>
        emitter.emit('node:move', {
          node: host,
          position,
          normal: [0, 1, 0],
          stopPropagation() {},
        } as never),
      )
      const preview = usePlacementPreview.getState().node as ShelfNode
      if (host === base) expect(preview.surfaceBinding?.feature).toBe(`countertop:${base.id}`)
      else {
        expect(preview.surfaceBinding).toBeUndefined()
        expect(preview.position[1]).toBe(position[1])
      }
    }
  } finally {
    await renderer.unmount()
  }
})
