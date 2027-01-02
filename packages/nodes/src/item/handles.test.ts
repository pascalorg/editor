import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  createSceneApi,
  type ExtentHandle,
  getScaledDimensions,
  type HandleDragModifiers,
  type ItemNode as ItemNodeType,
  LevelNode,
  nodeRegistry,
  projectHandleToPlan,
  registerNode,
  type SceneApi,
  ShelfNode,
  SiteNode,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
} from '@pascal-app/core'
import { rotateVector } from '@pascal-app/core/procedural-items'
import {
  RESIZE_HANDLE_DRAG_LABEL,
  startPlanHandleDrag,
  useEditor,
  useInteractionScope,
  usePlacementPreview,
  withGizmoHandles,
} from '@pascal-app/editor'
import { Euler, Matrix4, Quaternion, Ray, Vector3 } from 'three'
import { createExtentDrag } from '../../../editor/src/components/editor/handles/descriptor-drag'
import { createExtentRayInput } from '../../../editor/src/components/editor/handles/ray-input'
import { itemDefinition } from './definition'
import { MAX_ITEM_SCALE, MIN_ITEM_SCALE } from './dimensions'
import { itemResizeHandles, resizeItemPatch } from './handles'
import { ItemNode } from './schema'

const noMods: HandleDragModifiers = { altKey: false, shiftKey: false }
const scene = () => createSceneApi(useScene)

function makeAsset(overrides: Record<string, unknown> = {}) {
  return {
    id: 'bench',
    category: 'furniture',
    name: 'Sauna Bench',
    thumbnail: '',
    src: 'asset://bench',
    dimensions: [1.8, 0.75, 0.9] as [number, number, number],
    ...overrides,
  }
}

function makeItem(overrides: Partial<ItemNodeType> = {}): ItemNodeType {
  return ItemNode.parse({
    id: 'item_resize_unit',
    name: 'Sauna Bench',
    position: [2, 0, 3],
    rotation: [0, 0, 0],
    scale: [1, 1, 1],
    asset: makeAsset(),
    ...overrides,
  })
}

function handleFor(
  node: ItemNodeType,
  axis: 'x' | 'y' | 'z',
  anchor: 'min' | 'max' = 'min',
): ExtentHandle<ItemNodeType> {
  const handle = itemResizeHandles(node).find(
    (descriptor) => descriptor.axis === axis && descriptor.anchor === anchor,
  )
  if (!handle) throw new Error(`Missing ${axis}/${anchor} handle`)
  return handle
}

function localPoint(node: ItemNodeType, local: [number, number, number]) {
  const [x, y, z] = rotateVector(local, node.rotation)
  return [node.position[0] + x, node.position[1] + y, node.position[2] + z] as const
}

const halfSize = (node: ItemNodeType, axis: 0 | 1 | 2) =>
  Math.abs(getScaledDimensions(node)[axis]) / 2

describe('item resize handle descriptors', () => {
  test('a free-standing item exposes width, depth and height handles on its scaled edges', () => {
    const node = makeItem()
    const handles = itemResizeHandles(node)
    expect(
      handles.map((descriptor) => [descriptor.axis, descriptor.anchor, descriptor.direction]),
    ).toEqual([
      ['x', 'min', 1],
      ['x', 'max', -1],
      ['z', 'min', 1],
      ['z', 'max', -1],
      ['y', 'min', 1],
    ])
    expect(handles[0]!.placement.position(node, scene())).toEqual([0.9 + 0.24, 0.375, 0])
    expect(handles[1]!.placement.position(node, scene())).toEqual([-(0.9 + 0.24), 0.375, 0])
    expect(handles[2]!.placement.position(node, scene())).toEqual([0, 0.375, 0.45 + 0.24])
    expect(handles[3]!.placement.position(node, scene())).toEqual([0, 0.375, -(0.45 + 0.24)])
    expect(handles[4]!.shape).toBe('tracker')
    expect(handles[4]!.placement.position(node, scene())).toEqual([0, 0.75, 0])
  })

  test('handle placements follow the scaled size of the item', () => {
    const node = makeItem({ scale: [2, 0.5, 3] })
    const handles = itemResizeHandles(node)
    expect(handles[0]!.placement.position(node, scene())[0]).toBeCloseTo((1.8 * 2) / 2 + 0.24, 6)
    expect(handles[2]!.placement.position(node, scene())[2]).toBeCloseTo((0.9 * 3) / 2 + 0.24, 6)
    expect(handles[4]!.placement.position(node, scene())[1]).toBeCloseTo(0.75 * 0.5, 6)
  })

  test('hosted items keep their host semantics and get no edge resize handles', () => {
    expect(
      itemResizeHandles(
        makeItem({ asset: makeAsset({ attachTo: 'wall' }) as never, wallId: 'wall_1' }),
      ),
    ).toEqual([])
    expect(
      itemResizeHandles(makeItem({ asset: makeAsset({ attachTo: 'ceiling' }) as never })),
    ).toEqual([])
    expect(
      itemResizeHandles(
        makeItem({
          surfaceBinding: { target: 'item_host', feature: 'top', u: 0, v: 0, pose: 'normal' },
        }),
      ),
    ).toEqual([])
    const wall = { id: 'wall_1', type: 'wall' } as AnyNode
    const wallScene = {
      get: (id: string) => (id === 'wall_1' ? wall : undefined),
    } as unknown as SceneApi
    expect(itemResizeHandles(makeItem({ parentId: 'wall_1' }), wallScene)).toEqual([])
  })

  test('only axes with a positive asset dimension get a handle', () => {
    const widthOnly = itemResizeHandles(
      makeItem({ asset: makeAsset({ dimensions: [1.8, 0, 0.9] }) as never }),
    )
    expect(widthOnly.map((descriptor) => descriptor.axis)).toEqual(['x', 'x', 'z', 'z'])
    expect(
      itemResizeHandles(makeItem({ asset: makeAsset({ dimensions: [0, 0, 0] }) as never })),
    ).toEqual([])
  })

  test('currentValue reports each physical size unsigned', () => {
    const node = makeItem({ scale: [-2, 1.5, 0.5] })
    const handles = itemResizeHandles(node)
    expect(handles[0]!.currentValue(node)).toBeCloseTo(3.6, 6)
    expect(handles[2]!.currentValue(node)).toBeCloseTo(0.45, 6)
    expect(handles[4]!.currentValue(node)).toBeCloseTo(1.125, 6)
  })

  test('width and depth handles project into the plan while height stays in 3D', () => {
    const node = makeItem({ rotation: [0, Math.PI / 2, 0] })
    const frame = {
      position: node.position,
      axes: [
        rotateVector([1, 0, 0], node.rotation),
        rotateVector([0, 1, 0], node.rotation),
        rotateVector([0, 0, 1], node.rotation),
      ],
    }
    const projected = itemResizeHandles(node).map((descriptor) =>
      projectHandleToPlan(descriptor, node, scene(), frame),
    )
    expect(projected.map((projection) => projection.enabled)).toEqual([
      true,
      true,
      true,
      true,
      false,
    ])
    // At a quarter turn the item's local +X points toward the plan's -Z.
    expect(projected[0]!.axis![0]).toBeCloseTo(0, 6)
    expect(projected[0]!.axis![1]).toBeCloseTo(-1, 6)
    expect(projected[2]!.axis![0]).toBeCloseTo(1, 6)
    expect(projected[2]!.axis![1]).toBeCloseTo(0, 6)
  })
})

describe('item resize math', () => {
  test('a width drag keeps the opposite edge fixed', () => {
    const start = makeItem()
    const right = handleFor(start, 'x', 'min')
    const grown = { ...start, ...right.apply(start, 2.4, scene()) } as ItemNodeType
    expect(grown.scale[0]).toBeCloseTo(2.4 / 1.8, 6)
    expect(grown.position[0]).toBeCloseTo(2 + 0.3, 6)
    expect(localPoint(grown, [-halfSize(grown, 0), 0, 0])[0]).toBeCloseTo(
      localPoint(start, [-halfSize(start, 0), 0, 0])[0],
      6,
    )

    const left = handleFor(start, 'x', 'max')
    const leftGrown = { ...start, ...left.apply(start, 2.4, scene()) } as ItemNodeType
    expect(leftGrown.position[0]).toBeCloseTo(2 - 0.3, 6)
    expect(localPoint(leftGrown, [halfSize(leftGrown, 0), 0, 0])[0]).toBeCloseTo(
      localPoint(start, [halfSize(start, 0), 0, 0])[0],
      6,
    )
  })

  test('a depth drag keeps the opposite edge fixed', () => {
    const start = makeItem()
    const front = handleFor(start, 'z', 'min')
    const grown = { ...start, ...front.apply(start, 1.5, scene()) } as ItemNodeType
    expect(grown.scale[2]).toBeCloseTo(1.5 / 0.9, 6)
    expect(grown.position[2]).toBeCloseTo(3 + 0.3, 6)
    expect(localPoint(grown, [0, 0, -halfSize(grown, 2)])[2]).toBeCloseTo(
      localPoint(start, [0, 0, -halfSize(start, 2)])[2],
      6,
    )

    const back = handleFor(start, 'z', 'max')
    const backGrown = { ...start, ...back.apply(start, 1.5, scene()) } as ItemNodeType
    expect(backGrown.position[2]).toBeCloseTo(3 - 0.3, 6)
    expect(localPoint(backGrown, [0, 0, halfSize(backGrown, 2)])[2]).toBeCloseTo(
      localPoint(start, [0, 0, halfSize(start, 2)])[2],
      6,
    )
  })

  test('a rotated item keeps its opposite edge fixed in the parent frame', () => {
    const start = makeItem({ rotation: [0, Math.PI / 2, 0] })
    const right = handleFor(start, 'x', 'min')
    const grown = { ...start, ...right.apply(start, 2.4, scene()) } as ItemNodeType
    // At a quarter turn the item's local +X points toward the parent's -Z.
    expect(grown.position[0]).toBeCloseTo(2, 6)
    expect(grown.position[2]).toBeCloseTo(3 - 0.3, 6)
    const fixedBefore = localPoint(start, [-halfSize(start, 0), 0, 0])
    const fixedAfter = localPoint(grown, [-halfSize(grown, 0), 0, 0])
    expect(fixedAfter[0]).toBeCloseTo(fixedBefore[0], 6)
    expect(fixedAfter[2]).toBeCloseTo(fixedBefore[2], 6)
  })

  test('a height drag scales from the base and leaves the position alone', () => {
    const start = makeItem()
    const patch = handleFor(start, 'y', 'min').apply(start, 1.5, scene())
    expect(patch.scale?.[1]).toBeCloseTo(2, 6)
    expect(patch.position).toBeUndefined()
  })

  test('clamps to the item scale bounds and anchors the opposite edge at the clamped size', () => {
    const start = makeItem()
    const right = handleFor(start, 'x', 'min')
    const tiny = right.apply(start, 0.0001, scene())
    expect(tiny.scale?.[0]).toBeCloseTo(MIN_ITEM_SCALE, 9)
    expect(tiny.position?.[0]).toBeCloseTo(2 + (1.8 * MIN_ITEM_SCALE - 1.8) / 2, 9)
    const huge = right.apply(start, 1e6, scene())
    expect(huge.scale?.[0]).toBeCloseTo(MAX_ITEM_SCALE, 9)
    expect(huge.position?.[0]).toBeCloseTo(2 + (1.8 * MAX_ITEM_SCALE - 1.8) / 2, 9)
  })

  test('Shift locks the aspect ratio while the dragged edge stays anchored', () => {
    const start = makeItem()
    const patch = handleFor(start, 'x', 'min').apply(start, 0.9, scene(), {
      ...noMods,
      shiftKey: true,
    })
    for (const value of patch.scale ?? []) expect(value).toBeCloseTo(0.5, 6)
    expect(patch.position?.[0]).toBeCloseTo(2 + (0.9 - 1.8) / 2, 6)
  })

  test('Ctrl or Meta resizes about the center instead of the opposite edge', () => {
    const start = makeItem()
    const right = handleFor(start, 'x', 'min')
    for (const modifiers of [
      { ...noMods, ctrlKey: true },
      { ...noMods, metaKey: true },
    ]) {
      const patch = right.apply(start, 2.4, scene(), modifiers)
      expect(patch.scale?.[0]).toBeCloseTo(2.4 / 1.8, 6)
      expect(patch.position).toBeUndefined()
    }
    const topPatch = handleFor(start, 'y', 'min').apply(start, 1.5, scene(), {
      ...noMods,
      metaKey: true,
    })
    expect(topPatch.scale?.[1]).toBeCloseTo(2, 6)
    // The base at y=0 and top at 0.75 share the middle y=0.375; growing to 1.5 keeps it.
    expect(topPatch.position?.[1]).toBeCloseTo(-(1.5 - 0.75) / 2, 6)
  })

  test('Shift with Ctrl or Meta keeps the vertical center fixed too', () => {
    const start = makeItem()
    const patch = handleFor(start, 'x', 'min').apply(start, 0.9, scene(), {
      ...noMods,
      shiftKey: true,
      ctrlKey: true,
    })
    for (const value of patch.scale ?? []) expect(value).toBeCloseTo(0.5, 6)
    // The item spans y 0..0.75 (middle 0.375); after halving, the base moves up by 0.1875.
    expect(patch.position?.[0]).toBeCloseTo(start.position[0], 6)
    expect(patch.position?.[1]).toBeCloseTo(0.1875, 6)
    expect(patch.position?.[2]).toBeCloseTo(start.position[2], 6)
  })

  test('mirrored items keep their scale sign and resize by magnitude', () => {
    const start = makeItem({ scale: [-1, 1, 1] })
    const patch = handleFor(start, 'x', 'min').apply(start, 0.9, scene())
    expect(patch.scale?.[0]).toBeCloseTo(-0.5, 6)
    expect(patch.position?.[0]).toBeCloseTo(2 + (0.9 - 1.8) / 2, 6)
  })

  test('ignores non-positive requests and invalid asset dimensions', () => {
    const start = makeItem()
    expect(resizeItemPatch(start, 0, 1, 0, noMods)).toEqual({})
    expect(resizeItemPatch(start, 0, 1, Number.NaN, noMods)).toEqual({})
    const invalid = makeItem({ asset: makeAsset({ dimensions: [0, 0.75, 0.9] }) as never })
    expect(resizeItemPatch(invalid, 0, 1, 1, noMods)).toEqual({})
  })
})

const SITE_ID = 'site_item_handles' as AnyNodeId
const BUILDING_ID = 'building_item_handles' as AnyNodeId
const LEVEL_ID = 'level_item_handles' as AnyNodeId
const ITEM_ID = 'item_handles_target' as AnyNodeId

let restoreRegistry = () => {}
let previousEditor: ReturnType<typeof useEditor.getState>
let previousScene: ReturnType<typeof useScene.getState>

beforeEach(() => {
  previousEditor = useEditor.getState()
  previousScene = useScene.getState()
  restoreRegistry = nodeRegistry._snapshot()
  nodeRegistry._reset()
  registerNode(itemDefinition)
  const site = SiteNode.parse({ id: SITE_ID })
  const building = BuildingNode.parse({ id: BUILDING_ID, parentId: site.id })
  const level = LevelNode.parse({ id: LEVEL_ID, parentId: building.id })
  useScene.getState().setScene(
    {
      [site.id]: { ...site, children: [building.id] },
      [building.id]: { ...building, children: [level.id] },
      [level.id]: level,
    } as never,
    [site.id],
  )
  useScene.temporal.getState().clear()
  useInteractionScope.getState().end()
  const modes = useEditor.getState().snappingModeByContext
  useEditor.setState({
    mode: 'select',
    tool: null,
    gridSnapStep: 0.25,
    snappingModeByContext: {
      ...Object.fromEntries(Object.keys(modes).map((key) => [key, 'grid'])),
      rotation: 'angles',
    },
  } as never)
})

afterEach(() => {
  useScene.document.transient.clearAll()
  useLiveNodeOverrides.getState().clearAll()
  useLiveTransforms.getState().clearAll()
  usePlacementPreview.getState().clear()
  useInteractionScope.getState().end()
  restoreRegistry()
  useEditor.setState(previousEditor)
  useScene.setState(previousScene)
})

const liveItem = () => useScene.getState().nodes[ITEM_ID] as ItemNodeType

function seedItem(overrides: Partial<ItemNodeType> = {}): ItemNodeType {
  const item = makeItem({ id: ITEM_ID, parentId: LEVEL_ID, ...overrides })
  useScene.getState().createNodes([{ node: item, parentId: LEVEL_ID }])
  useScene.temporal.getState().clear()
  return liveItem()
}

function itemHandles(): ExtentHandle<ItemNodeType>[] {
  const handles = itemDefinition.handles
  const declared = typeof handles === 'function' ? handles(liveItem(), scene()) : (handles ?? [])
  return declared as ExtentHandle<ItemNodeType>[]
}

const rightHandle = () => itemHandles().find((h) => h.axis === 'x' && h.anchor === 'min')!
const topHandle = () => itemHandles().find((h) => h.axis === 'y' && h.anchor === 'min')!

test('with the gizmo, a free item shows move, rotate and its five resize handles', () => {
  seedItem()
  const all = withGizmoHandles(liveItem(), itemHandles())
  expect(all.filter((descriptor) => descriptor.kind === 'extent')).toHaveLength(5)
  expect(all.some((descriptor) => descriptor.kind === 'point' && descriptor.mover)).toBe(true)
  expect(
    all.some((descriptor) => descriptor.kind === 'angle' && descriptor.shape === 'rotate'),
  ).toBe(true)
})

function planFrom(handle: ExtentHandle<ItemNodeType>, item: ItemNodeType): [number, number] {
  const at = handle.placement.position(item, scene())
  return [item.position[0] + at[0], item.position[2] + at[2]]
}

function dragPlan(
  descriptor: ExtentHandle<ItemNodeType>,
  from: [number, number],
  travel: [number, number],
  modifiers: HandleDragModifiers = noMods,
) {
  const gesture = startPlanHandleDrag({
    descriptor,
    nodeId: ITEM_ID,
    levelId: LEVEL_ID,
    planPoint: from,
    modifiers,
  })!
  gesture.preview({
    planPoint: [from[0] + travel[0], from[1] + travel[1]],
    modifiers,
  })
  return gesture
}

describe('item resize handles in the plan', () => {
  test('a width drag previews live on the grid, commits one undo step, and undoes', () => {
    const start = seedItem()
    const gesture = dragPlan(rightHandle(), planFrom(rightHandle(), start), [0.5, 0])
    // Store untouched while previewing; the live override carries the snapped width.
    expect(liveItem()).toEqual(start)
    expect(useScene.temporal.getState().pastStates).toHaveLength(0)
    const override = useLiveNodeOverrides.getState().overrides.get(ITEM_ID) as Partial<ItemNodeType>
    expect(override?.scale?.[0]).toBeCloseTo(2.25 / 1.8, 6)
    expect(override?.position?.[0]).toBeCloseTo(start.position[0] + (2.25 - 1.8) / 2, 6)
    expect(override?.position?.[2]).toBeCloseTo(start.position[2], 6)

    gesture.commit()
    const committed = liveItem()
    expect(committed.scale[0]).toBeCloseTo(2.25 / 1.8, 6)
    expect(committed.position[0]).toBeCloseTo(start.position[0] + 0.225, 6)
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
    useScene.temporal.getState().undo()
    expect(liveItem().scale).toEqual(start.scale)
    expect(liveItem().position).toEqual(start.position)
  })

  test('cancelling a drag restores the authored item and records no undo step', () => {
    const start = seedItem()
    const gesture = dragPlan(rightHandle(), planFrom(rightHandle(), start), [0.5, 0])
    expect(useLiveNodeOverrides.getState().get(ITEM_ID)).toBeDefined()
    gesture.cancel('cancel')
    expect(liveItem()).toEqual(start)
    expect(useLiveNodeOverrides.getState().get(ITEM_ID)).toBeUndefined()
    expect(useScene.temporal.getState().pastStates).toHaveLength(0)
  })

  test('a depth drag changes depth only and keeps the opposite edge fixed', () => {
    const start = seedItem()
    const front = itemHandles().find((h) => h.axis === 'z' && h.anchor === 'min')!
    dragPlan(front, planFrom(front, start), [0, 0.5]).commit()
    const grown = liveItem()
    // 0.9 + 0.5 = 1.4, snapped to the 0.25 grid.
    expect(grown.scale[2]).toBeCloseTo(1.5 / 0.9, 6)
    expect(grown.scale[0]).toBeCloseTo(1, 6)
    expect(grown.position[2]).toBeCloseTo(start.position[2] + (1.5 - 0.9) / 2, 6)
    expect(grown.position[0]).toBeCloseTo(start.position[0], 6)
  })

  test('Shift locks the aspect ratio and Ctrl resizes about the center', () => {
    const start = seedItem()
    const shift: HandleDragModifiers = { ...noMods, shiftKey: true }
    dragPlan(rightHandle(), planFrom(rightHandle(), start), [0.5, 0], shift).commit()
    const uniform = liveItem()
    for (const value of uniform.scale) expect(value).toBeCloseTo(2.25 / 1.8, 6)
    expect(uniform.position[0]).toBeCloseTo(start.position[0] + (2.25 - 1.8) / 2, 6)
    useScene.temporal.getState().undo()

    const ctrl: HandleDragModifiers = { ...noMods, ctrlKey: true }
    dragPlan(rightHandle(), planFrom(rightHandle(), start), [0.5, 0], ctrl).commit()
    const centered = liveItem()
    // The center modifier doubles the drag factor: 1.8 + 2 × 0.5 = 2.8, snapped to 2.75.
    expect(centered.scale[0]).toBeCloseTo(2.75 / 1.8, 6)
    expect(centered.position).toEqual(start.position)
  })

  test('Alt frees the drag from grid snapping', () => {
    const start = seedItem()
    dragPlan(rightHandle(), planFrom(rightHandle(), start), [0.5, 0], {
      ...noMods,
      altKey: true,
    }).commit()
    expect(liveItem().scale[0]).toBeCloseTo(2.3 / 1.8, 6)
    expect(liveItem().position[0]).toBeCloseTo(start.position[0] + 0.25, 6)
  })

  test('Ctrl resizing aligns the edge it moves, not the opposite-edge position', () => {
    const start = seedItem()
    const shelf = ShelfNode.parse({
      id: 'shelf_item_handles_snap',
      parentId: LEVEL_ID,
      position: [4.5, 0, 3],
      width: 1,
    })
    useScene.getState().createNodes([{ node: shelf, parentId: LEVEL_ID }])
    const modes = useEditor.getState().snappingModeByContext
    useEditor.setState({
      magneticSnap: true,
      snappingModeByContext: Object.fromEntries(Object.keys(modes).map((key) => [key, 'lines'])),
    } as never)

    // A centered drag of 1.125 m gives a raw width of 4.05; the moved right edge at x=4.025
    // snaps to the shelf edge at x=4, so the width becomes 4 with the center fixed at x=2.
    const ctrl: HandleDragModifiers = { ...noMods, ctrlKey: true }
    dragPlan(rightHandle(), planFrom(rightHandle(), start), [1.125, 0], ctrl).commit()
    const centered = liveItem()
    expect(centered.scale[0]).toBeCloseTo(4 / 1.8, 6)
    expect(centered.position[0]).toBeCloseTo(2, 6)
  })
})

describe('item resize handles in 3D', () => {
  test('the extent ray input measures travel along a rotated item axis and snaps the size', () => {
    const start = seedItem({ rotation: [0, Math.PI / 2, 0] })
    const right = rightHandle()
    const sceneApi = scene()
    const frame = new Matrix4().compose(
      new Vector3(...start.position),
      new Quaternion().setFromEuler(new Euler(...start.rotation)),
      new Vector3(1, 1, 1),
    )
    const handlePosition = right.placement.position(start, sceneApi)
    const at = new Vector3(...localPoint(start, handlePosition))
    const grabRay = new Ray(new Vector3(at.x, 50, at.z), new Vector3(0, -1, 0))
    const travel = createExtentRayInput({
      descriptor: right,
      initialNode: start,
      sceneApi,
      handlePosition,
      frame,
      grabRay,
    })!
    // Local +X points toward world -Z at a quarter turn: drag half a metre that way.
    const moveRay = new Ray(new Vector3(at.x, 50, at.z - 0.5), new Vector3(0, -1, 0))
    const delta = travel(moveRay)
    expect(delta).toBeCloseTo(0.5, 6)

    useInteractionScope.getState().begin({
      kind: 'handle-drag',
      nodeId: ITEM_ID,
      handle: RESIZE_HANDLE_DRAG_LABEL,
    })
    const drag = createExtentDrag({
      descriptor: right,
      initialNode: start,
      nodeId: ITEM_ID,
      sceneApi,
      modifiers: noMods,
    })
    const patch = drag.move(drag.initialValue + delta * drag.factorFor(noMods), noMods)
    expect((patch as Partial<ItemNodeType>).scale?.[0]).toBeCloseTo(2.25 / 1.8, 6)
    expect((patch as Partial<ItemNodeType>).position?.[2]).toBeCloseTo(3 - 0.225, 6)
  })

  test('the center modifier doubles the 3D drag factor and keeps the center fixed', () => {
    const start = seedItem()
    const right = rightHandle()
    const sceneApi = scene()
    useInteractionScope.getState().begin({
      kind: 'handle-drag',
      nodeId: ITEM_ID,
      handle: RESIZE_HANDLE_DRAG_LABEL,
    })
    const drag = createExtentDrag({
      descriptor: right,
      initialNode: start,
      nodeId: ITEM_ID,
      sceneApi,
      modifiers: noMods,
    })
    const ctrl: HandleDragModifiers = { ...noMods, ctrlKey: true }
    expect(drag.factorFor(noMods)).toBe(1)
    expect(drag.factorFor(ctrl)).toBe(2)
    const patch = drag.move(drag.initialValue + 0.5 * drag.factorFor(ctrl), ctrl)
    expect((patch as Partial<ItemNodeType>).scale?.[0]).toBeCloseTo(2.75 / 1.8, 6)
    expect((patch as Partial<ItemNodeType>).position).toBeUndefined()
  })

  test('the height handle is a tracker that resizes from the base', () => {
    const start = seedItem()
    const top = topHandle()
    expect(top.shape).toBe('tracker')
    const sceneApi = scene()
    const drag = createExtentDrag({
      descriptor: top,
      initialNode: start,
      nodeId: ITEM_ID,
      sceneApi,
      modifiers: noMods,
    })
    const patch = drag.move(1.5, noMods)
    expect((patch as Partial<ItemNodeType>).scale?.[1]).toBeCloseTo(2, 6)
    expect((patch as Partial<ItemNodeType>).position).toBeUndefined()
  })
})
