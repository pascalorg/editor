import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeDefinition,
  BuildingNode,
  DoorNode,
  emitter,
  FenceGateNode,
  FenceNode,
  FenceOpeningNode,
  ItemNode,
  LevelNode,
  nodeRegistry,
  RidgeVentNode,
  RoofNode,
  RoofSegmentNode,
  registerNode,
  ShelfNode,
  SkylightNode,
  SlabNode,
  useScene,
  WallNode,
  WindowNode,
} from '@pascal-app/core'
import {
  DrawingFamilyMoveTool,
  PlacementFamilyTool,
  sfxEmitter,
  useEditor,
  useInteractionScope,
  useKeyboard,
  usePlacementPreview,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { act, create } from '@react-three/test-renderer'
import { buildingDefinition } from '../building/definition'
import { doorDefinition } from '../door/definition'
import { fenceGateDefinition, fenceOpeningDefinition } from '../fence-feature/definition'
import { itemDefinition } from '../item/definition'
import { ridgeVentDefinition } from '../ridge-vent/definition'
import { roofVentDefinition } from '../roof-vent'
import { shelfDefinition } from '../shelf/definition'
import { skylightDefinition } from '../skylight/definition'
import { windowDefinition } from '../window/definition'
import { stubModels } from './harness'

const wallItemAsset = {
  id: 'asset_wall_lamp',
  category: 'lighting',
  name: 'Wall lamp',
  thumbnail: '/lamp.png',
  src: '/lamp.glb',
  attachTo: 'wall-side' as const,
}

const floorItemAsset = {
  id: 'asset_chair',
  category: 'seating',
  name: 'Chair',
  thumbnail: '/chair.png',
  src: '/chair.glb',
}

const building = BuildingNode.parse({ id: 'building_sfx' })
const level = LevelNode.parse({ id: 'level_sfx', parentId: building.id })
const wall = WallNode.parse({ id: 'wall_sfx', parentId: level.id, start: [0, 0], end: [8, 0] })
const fence = FenceNode.parse({ id: 'fence_sfx', parentId: level.id, start: [0, 4], end: [8, 4] })
const slab = SlabNode.parse({
  id: 'slab_sfx',
  parentId: level.id,
  elevation: 0,
  polygon: [
    [0, 0],
    [8, 0],
    [8, 8],
    [0, 8],
  ],
})
const roof = RoofNode.parse({ id: 'roof_sfx', parentId: level.id })
const roofSegment = RoofSegmentNode.parse({
  id: 'rseg_sfx',
  parentId: roof.id,
  containedIn: level.id,
  partOf: { assemblyId: roof.id, partId: 'rseg_sfx' },
  roofType: 'gable',
  width: 8,
  depth: 6,
  pitch: 30,
  wallHeight: 3,
})

let restore: () => void
let restoreModels: ReturnType<typeof stubModels> | null = null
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
  restoreModels = stubModels(() => () => [0.5, 0.5, 0.5])
  nodeRegistry._reset()
  for (const definition of [
    buildingDefinition,
    doorDefinition,
    windowDefinition,
    fenceGateDefinition,
    fenceOpeningDefinition,
    itemDefinition,
    shelfDefinition,
    skylightDefinition,
    roofVentDefinition,
  ])
    registerNode(definition as AnyNodeDefinition)
  useScene
    .getState()
    .setScene(
      Object.fromEntries(
        [building, level, wall, fence, slab, roof, roofSegment].map((n) => [n.id, n]),
      ),
      [building.id],
    )
  useScene.getState().invalidateHydration()
  useScene.temporal.getState().clear()
  useInteractionScope.getState().end()
  useViewer.getState().setSelection({ buildingId: building.id, levelId: level.id, selectedIds: [] })
  useEditor.setState({
    mode: 'select',
    tool: null,
    selectedItem: null,
    movingNode: null,
    viewLayouts: {},
    isFloorplanHovered: false,
  })
})

afterEach(() => {
  globalThis.requestAnimationFrame = savedRaf
  globalThis.cancelAnimationFrame = savedCancelRaf
  restore()
  restoreModels?.mockRestore()
  restoreModels = null
  useInteractionScope.getState().end()
  useEditor.setState(previousEditor)
  useViewer.setState(previousViewer)
  useScene.setState(previousScene)
  for (const [k, value] of [
    ['window', savedWindow],
    ['document', savedDocument],
  ] as const) {
    if (value) Object.defineProperty(globalThis, k, value)
    else Reflect.deleteProperty(globalThis, k)
  }
})

function Keyboard() {
  useKeyboard()
  return null
}

async function captureSfx(fn: () => Promise<void>): Promise<string[]> {
  const fired: string[] = []
  const listener = (eventName: string) => {
    fired.push(eventName)
  }
  sfxEmitter.on('*', listener)
  try {
    await fn()
  } finally {
    sfxEmitter.off('*', listener)
  }
  return fired
}

const pressKey = async (value: string, modifiers: { metaKey?: boolean; ctrlKey?: boolean } = {}) =>
  act(async () => {
    const event = new Event('keydown', { cancelable: true })
    Object.defineProperties(event, {
      key: { value },
      metaKey: { value: modifiers.metaKey ?? false },
      ctrlKey: { value: modifiers.ctrlKey ?? false },
    })
    window.dispatchEvent(event)
  })

const hoverWall = () =>
  act(async () =>
    emitter.emit('node:move', {
      node: wall,
      position: [3, 1.2, 0.05],
      normal: [0, 0, 1],
      stopPropagation() {},
    } as never),
  )

const hoverFence = () =>
  act(async () =>
    emitter.emit('node:move', {
      node: fence,
      position: [3, 0.5, 4.05],
      normal: [0, 0, 1],
      stopPropagation() {},
    } as never),
  )

const hoverFloor = () =>
  act(async () =>
    emitter.emit('grid:move', {
      position: [3, 0, 3],
      normal: [0, 1, 0],
      nativeEvent: { altKey: false },
    } as never),
  )

const hoverRoof = () =>
  act(async () =>
    emitter.emit('node:move', {
      node: roofSegment,
      position: [1, 4, 1],
      normal: [0, 0.866, 0.5],
      stopPropagation() {},
    } as never),
  )

const flipCases: Array<{
  name: string
  tool: string
  selectedItem?: typeof wallItemAsset
  createNode: () => { node: AnyNode; parentId: string }
  hover: () => Promise<void>
  expectFlipped: (node: AnyNode) => void
}> = [
  {
    name: 'door',
    tool: 'door',
    createNode: () => ({
      node: DoorNode.parse({ parentId: wall.id, side: 'front', position: [3, 1, 0] }),
      parentId: wall.id,
    }),
    hover: hoverWall,
    expectFlipped: (n) => expect((n as DoorNode).side).toBe('back'),
  },
  {
    name: 'window',
    tool: 'window',
    createNode: () => ({
      node: WindowNode.parse({
        parentId: wall.id,
        wallId: wall.id,
        side: 'front',
        position: [3, 1.5, 0],
      }),
      parentId: wall.id,
    }),
    hover: hoverWall,
    expectFlipped: (n) => expect((n as WindowNode).side).toBe('back'),
  },
  {
    name: 'fence-gate',
    tool: 'fence-gate',
    createNode: () => ({
      node: FenceGateNode.parse({ parentId: fence.id, center: 3, swing: 'inward' }),
      parentId: fence.id,
    }),
    hover: hoverFence,
    expectFlipped: (n) => expect((n as FenceGateNode).swing).toBe('outward'),
  },
  {
    name: 'wall-mounted item',
    tool: 'item',
    selectedItem: wallItemAsset,
    createNode: () => ({
      node: ItemNode.parse({
        asset: wallItemAsset,
        parentId: wall.id,
        wallId: wall.id,
        side: 'front',
        position: [3, 1.2, 0.05],
        surfaceBinding: { target: wall.id, feature: 'a', u: 3, v: 1.2, pose: 'normal' },
      }),
      parentId: wall.id,
    }),
    hover: hoverWall,
    expectFlipped: (n) => expect((n as ItemNode).side).toBe('back'),
  },
]

for (const entry of flipCases) {
  test(`${entry.name}: R flip plays the same SFX in placement and move as in editing, T stays silent`, async () => {
    const { node, parentId } = entry.createNode()
    useScene.getState().createNode(node, parentId as never)

    // 1. Editing path: selected node + useKeyboard
    useEditor.setState({ mode: 'select', tool: null, movingNode: null })
    useViewer.getState().setSelection({ selectedIds: [node.id] })
    const editRenderer = await create(<Keyboard />)
    let editR: string[]
    let editT: string[]
    try {
      editR = await captureSfx(() => pressKey('r'))
      editT = await captureSfx(() => pressKey('t'))
    } finally {
      await editRenderer.unmount()
    }
    expect(editR).toEqual(['sfx:item-rotate'])
    expect(editT).toEqual([])

    // 2. Placement path: mounted PlacementFamilyTool + useKeyboard
    useViewer.getState().setSelection({ selectedIds: [] })
    useEditor.setState({
      mode: 'build',
      tool: entry.tool,
      selectedItem: entry.selectedItem ?? null,
      movingNode: null,
    })
    const placeRenderer = await create(
      <>
        <Keyboard />
        <PlacementFamilyTool />
      </>,
    )
    try {
      await entry.hover()
      const placeR = await captureSfx(() => pressKey('r'))
      entry.expectFlipped(usePlacementPreview.getState().node!)
      const placeT = await captureSfx(() => pressKey('t'))
      const placeCmdR = await captureSfx(() => pressKey('r', { metaKey: true }))
      expect(placeR).toEqual(editR)
      expect(placeT).toEqual(editT)
      expect(placeCmdR).toEqual([])
    } finally {
      await placeRenderer.unmount()
    }

    // 3. Move path: mounted PlacementFamilyTool + useKeyboard
    const fresh = entry.createNode()
    useScene.getState().createNode(fresh.node, fresh.parentId as never)
    useEditor.setState({ mode: 'select', tool: null, selectedItem: null })
    useEditor.getState().setMovingNode(fresh.node)
    const moveRenderer = await create(
      <>
        <Keyboard />
        <PlacementFamilyTool />
      </>,
    )
    try {
      await entry.hover()
      const moveR = await captureSfx(() => pressKey('r'))
      entry.expectFlipped(usePlacementPreview.getState().node!)
      const moveT = await captureSfx(() => pressKey('t'))
      expect(moveR).toEqual(editR)
      expect(moveT).toEqual(editT)
    } finally {
      await moveRenderer.unmount()
    }
  })
}

test('fence-opening stays silent on R in editing, placement, and move', async () => {
  const opening = FenceOpeningNode.parse({ parentId: fence.id, center: 3 })
  useScene.getState().createNode(opening, fence.id)
  useViewer.getState().setSelection({ selectedIds: [opening.id] })
  const editRenderer = await create(<Keyboard />)
  let editR: string[]
  try {
    editR = await captureSfx(() => pressKey('r'))
  } finally {
    await editRenderer.unmount()
  }
  expect(editR).toEqual([])

  useViewer.getState().setSelection({ selectedIds: [] })
  useEditor.setState({ mode: 'build', tool: 'fence-opening', movingNode: null })
  const placeRenderer = await create(
    <>
      <Keyboard />
      <PlacementFamilyTool />
    </>,
  )
  try {
    await hoverFence()
    expect(await captureSfx(() => pressKey('r'))).toEqual(editR)
  } finally {
    await placeRenderer.unmount()
  }
})

test('operable skylight R/T open actions during move play the same SFX as in editing', async () => {
  const operable = SkylightNode.parse({
    parentId: roofSegment.id,
    roofSegmentId: roofSegment.id,
    skylightType: 'opening',
  })
  const fixed = SkylightNode.parse({
    parentId: roofSegment.id,
    roofSegmentId: roofSegment.id,
    skylightType: 'flat',
  })
  useScene.getState().createNode(operable, roofSegment.id)
  useScene.getState().createNode(fixed, roofSegment.id)

  // Editing baseline
  useViewer.getState().setSelection({ selectedIds: [operable.id] })
  const editRenderer = await create(<Keyboard />)
  let editR: string[]
  let editT: string[]
  try {
    editR = await captureSfx(() => pressKey('r'))
    editT = await captureSfx(() => pressKey('t'))
  } finally {
    await editRenderer.unmount()
  }
  expect(editR).toEqual(['sfx:item-rotate'])
  expect(editT).toEqual(['sfx:item-rotate'])

  // Moving operable skylight
  useEditor.setState({ mode: 'select', tool: null })
  useEditor.getState().setMovingNode(operable)
  const moveRenderer = await create(
    <>
      <Keyboard />
      <PlacementFamilyTool />
    </>,
  )
  try {
    expect(await captureSfx(() => pressKey('r'))).toEqual(editR)
    expect(await captureSfx(() => pressKey('t'))).toEqual(editT)
  } finally {
    await moveRenderer.unmount()
  }

  // Moving fixed skylight: T does not apply so stays silent, matching editing
  useEditor.getState().setMovingNode(fixed)
  const fixedMoveRenderer = await create(
    <>
      <Keyboard />
      <PlacementFamilyTool />
    </>,
  )
  try {
    expect(await captureSfx(() => pressKey('t'))).toEqual([])
  } finally {
    await fixedMoveRenderer.unmount()
  }
})

test('free-rotatable R/T steps play the same SFX in placement and move as in editing', async () => {
  const shelf = ShelfNode.parse({ parentId: level.id, position: [2, 0, 2] })
  useScene.getState().createNode(shelf, level.id)

  useViewer.getState().setSelection({ selectedIds: [shelf.id] })
  const editRenderer = await create(<Keyboard />)
  let editR: string[]
  let editT: string[]
  try {
    editR = await captureSfx(() => pressKey('r'))
    editT = await captureSfx(() => pressKey('t'))
  } finally {
    await editRenderer.unmount()
  }
  expect(editR).toEqual(['sfx:item-rotate'])
  expect(editT).toEqual(['sfx:item-rotate'])

  // Placing shelf and floor item
  for (const [tool, selectedItem] of [
    ['shelf', null],
    ['item', floorItemAsset],
  ] as const) {
    useViewer.getState().setSelection({ selectedIds: [] })
    useEditor.setState({ mode: 'build', tool, selectedItem, movingNode: null })
    const placeRenderer = await create(
      <>
        <Keyboard />
        <PlacementFamilyTool />
      </>,
    )
    try {
      await hoverFloor()
      expect(await captureSfx(() => pressKey('r'))).toEqual(editR)
      expect(await captureSfx(() => pressKey('t'))).toEqual(editT)
    } finally {
      await placeRenderer.unmount()
    }
  }

  // Moving shelf
  useEditor.setState({ mode: 'select', tool: null, selectedItem: null })
  useEditor.getState().setMovingNode(shelf)
  const moveRenderer = await create(
    <>
      <Keyboard />
      <PlacementFamilyTool />
    </>,
  )
  try {
    await hoverFloor()
    expect(await captureSfx(() => pressKey('r'))).toEqual(editR)
    expect(await captureSfx(() => pressKey('t'))).toEqual(editT)
  } finally {
    await moveRenderer.unmount()
  }
})

test('constrained non-rotatable placement (ridge-vent) stays silent on R and T', async () => {
  const vent = RidgeVentNode.parse({ parentId: roofSegment.id, roofSegmentId: roofSegment.id })
  useScene.getState().createNode(vent, roofSegment.id)

  useViewer.getState().setSelection({ selectedIds: [vent.id] })
  const editRenderer = await create(<Keyboard />)
  let editR: string[]
  try {
    editR = await captureSfx(() => pressKey('r'))
  } finally {
    await editRenderer.unmount()
  }
  expect(editR).toEqual([])

  useViewer.getState().setSelection({ selectedIds: [] })
  useEditor.setState({
    mode: 'build',
    tool: 'roof-vent',
    toolDefaults: { 'roof-vent': ridgeVentDefinition.defaults() },
    movingNode: null,
  })
  const placeRenderer = await create(
    <>
      <Keyboard />
      <PlacementFamilyTool />
    </>,
  )
  try {
    await hoverRoof()
    expect(await captureSfx(() => pressKey('r'))).toEqual(editR)
    expect(await captureSfx(() => pressKey('t'))).toEqual(editR)
  } finally {
    await placeRenderer.unmount()
  }
})

test('DrawingFamilyMoveTool R/T rotate steps play the same SFX as editing', async () => {
  useViewer.getState().setSelection({ selectedIds: [building.id] })
  const editRenderer = await create(<Keyboard />)
  let editR: string[]
  let editT: string[]
  try {
    editR = await captureSfx(() => pressKey('r'))
    editT = await captureSfx(() => pressKey('t'))
  } finally {
    await editRenderer.unmount()
  }
  expect(editR).toEqual(['sfx:item-rotate'])
  expect(editT).toEqual(['sfx:item-rotate'])

  useEditor.setState({ mode: 'select', tool: null })
  useEditor.getState().setMovingNode(building)
  const moveRenderer = await create(
    <>
      <Keyboard />
      <DrawingFamilyMoveTool />
    </>,
  )
  try {
    expect(await captureSfx(() => pressKey('r'))).toEqual(editR)
    expect(await captureSfx(() => pressKey('t'))).toEqual(editT)
  } finally {
    await moveRenderer.unmount()
  }
})
