import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  CeilingNode,
  type CeilingNode as CeilingNodeType,
  createSceneApi,
  ElevatorNode,
  FloorOpeningNode,
  type FloorplanPalette,
  LawnNode,
  LevelNode,
  nodeRegistry,
  outlineCrosses,
  type ParametricTarget,
  type PointHandle,
  registerNode,
  SiteNode,
  SlabNode,
  type SlabNode as SlabNodeType,
  StairNode,
  StairSegmentNode,
  sceneRegistry,
  useLiveNodeOverrides,
  useScene,
  WallNode,
  ZoneNode,
} from '@pascal-app/core'
import {
  sceneLayout,
  useEditor,
  useFloorplanMode,
  useHandleReadout,
  useInteractionScope,
  usePlacementPreview,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { Window } from 'happy-dom'
import { act, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import * as three from 'three'
import { NodeArrowHandles } from '../../../editor/src/components/editor/node-arrow-handles'
import { RoomHighlight2D } from '../../../editor/src/components/editor/room-highlight'
import { SlabHoleHighlights } from '../../../editor/src/components/editor/slab-hole-highlights'
import { FloorplanHandleLayer } from '../../../editor/src/components/editor-2d/floorplan-handle-layer'
import { FloorplanRenderProvider } from '../../../editor/src/components/editor-2d/floorplan-render-context'
import { FloorplanPlacementPreviewLayer } from '../../../editor/src/components/editor-2d/renderers/floorplan-placement-preview-layer'
import { PanelManager } from '../../../editor/src/components/ui/panels/panel-manager'
import { ParametricInspector } from '../../../editor/src/components/ui/panels/parametric-inspector'
import { documentFrameMatrix } from '../../../editor/src/lib/handle-frame'
import { useInspectorExpanded } from '../../../editor/src/lib/inspector-expanded'
import { ceilingDefinition } from '../ceiling/definition'
import { floorOpeningDefinition } from '../floor-opening/definition'
import { builtinPlugin } from '../index'
import { lawnDefinition } from '../lawn/definition'
import { slabDefinition } from '../slab/definition'
import { slabElevationUpperBound } from '../slab/elevation-limit'
import { zoneDefinition } from '../zone/definition'

type Ring = [number, number][]
type Surface = SlabNodeType | CeilingNodeType

const dom = new Window({ url: 'http://localhost:3002' })
const rect = (x0: number, z0: number, x1: number, z1: number): Ring => [
  [x0, z0],
  [x1, z0],
  [x1, z1],
  [x0, z1],
]
const building = BuildingNode.parse({
  id: 'building_holes',
  children: ['level_holes_0', 'level_holes_1'],
})
const lower = LevelNode.parse({
  id: 'level_holes_0',
  parentId: building.id,
  level: 0,
  height: 3,
})
const upper = LevelNode.parse({ id: 'level_holes_1', parentId: building.id, level: 1, height: 3 })
const stair = StairNode.parse({
  id: 'stair_holes',
  parentId: lower.id,
  fromLevelId: lower.id,
  toLevelId: upper.id,
  position: [2, 0, 1],
  children: ['sseg_holes'],
})
const flight = StairSegmentNode.parse({ id: 'sseg_holes', parentId: stair.id })
const lift = ElevatorNode.parse({ id: 'elevator_holes', parentId: building.id })
const opening = (id: string, levelId: string, data: Record<string, unknown>) =>
  FloorOpeningNode.parse({
    id: `floor-opening_${id}`,
    parentId: levelId,
    polygon: rect(1, 1, 3, 4),
    ...data,
  })
const floorCut = opening('floor', upper.id, { source: 'stair', ownerId: stair.id })
const ceilingCut = opening('ceiling', lower.id, {
  source: 'stair',
  ownerId: stair.id,
  drawnOn: 'ceiling',
})

const GLOBALS = [
  'window',
  'document',
  'Element',
  'Node',
  'HTMLElement',
  'getComputedStyle',
  'MutationObserver',
  'ResizeObserver',
  'PointerEvent',
  'KeyboardEvent',
  'IS_REACT_ACT_ENVIRONMENT',
  'requestAnimationFrame',
  'cancelAnimationFrame',
]
let globals: Record<string, unknown>
let restore: () => void
let unmount: (() => Promise<void>)[] = []
let previous: {
  editor: ReturnType<typeof useEditor.getState>
  viewer: ReturnType<typeof useViewer.getState>
  scene: ReturnType<typeof useScene.getState>
  expanded: ReturnType<typeof useInspectorExpanded.getState>
}
beforeEach(() => {
  globals = Object.fromEntries(GLOBALS.map((key) => [key, Reflect.get(globalThis, key)]))
  const frames = {
    requestAnimationFrame: (callback: FrameRequestCallback) => {
      callback(0)
      return 1
    },
    cancelAnimationFrame() {},
  }
  Object.assign(dom, frames)
  Object.assign(globalThis, {
    window: dom,
    document: dom.document,
    Element: dom.Element,
    Node: dom.Node,
    HTMLElement: dom.HTMLElement,
    getComputedStyle: dom.getComputedStyle.bind(dom),
    MutationObserver: dom.MutationObserver,
    ResizeObserver: dom.ResizeObserver,
    PointerEvent: dom.PointerEvent,
    KeyboardEvent: dom.KeyboardEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
    ...frames,
  })
  previous = {
    editor: useEditor.getState(),
    viewer: useViewer.getState(),
    scene: useScene.getState(),
    expanded: useInspectorExpanded.getState(),
  }
  restore = nodeRegistry._snapshot()
  registerNode(slabDefinition)
  registerNode(ceilingDefinition)
  registerNode(floorOpeningDefinition)
  useInspectorExpanded.setState({ expanded: true, activeExtensionId: null })
  useInteractionScope.getState().end()
  useEditor.setState({
    mode: 'select',
    tool: null,
    room: null,
    phase: 'building',
    workspaceMode: 'edit',
    isFloorplanHovered: false,
    snappingModeByContext: { ...previous.editor.snappingModeByContext, polygon: 'off' },
    viewLayouts: { edit: sceneLayout('split') },
  })
  useViewer.setState({ unit: 'metric' })
})
afterEach(async () => {
  for (const run of unmount.reverse()) await run()
  unmount = []
  // A released drag swallows the click that follows it.
  dom.dispatchEvent(new dom.MouseEvent('click'))
  useScene.document.transient.clearAll()
  restore()
  useFloorplanMode.getState().dismissNotice()
  useInteractionScope.getState().end()
  useEditor.setState(previous.editor)
  useViewer.setState(previous.viewer)
  useScene.setState(previous.scene)
  useInspectorExpanded.setState(previous.expanded)
  for (const [key, value] of Object.entries(globals)) Reflect.set(globalThis, key, value)
})

function seed(surface: Surface, ...others: AnyNode[]) {
  const nodes = [building, lower, upper, stair, flight, lift, floorCut, ceilingCut]
  // As a synced scene stands: loading would derive its openings and plates again.
  useScene.setState({
    nodes: Object.fromEntries(
      [...nodes, ...others, surface].map((node) => [node.id, node]),
    ) as never,
    rootNodeIds: [building.id],
    dirtyNodes: new Set(),
    readOnly: false,
  })
  useScene.temporal.getState().clear()
  useViewer.getState().setSelection({
    buildingId: building.id,
    levelId: surface.parentId as never,
    selectedIds: [surface.id],
  })
}
const slab = (data: Record<string, unknown> = {}) =>
  SlabNode.parse({ id: 'slab_holes', parentId: upper.id, polygon: rect(0, 0, 8, 6), ...data })
const ceiling = (data: Record<string, unknown> = {}) =>
  CeilingNode.parse({ id: 'ceiling_holes', parentId: lower.id, polygon: rect(0, 0, 8, 6), ...data })
const get = <N extends AnyNode>(id: string) => useScene.getState().nodes[id as AnyNodeId] as N
const steps = () => useScene.temporal.getState().pastStates.length

async function render(node: ReactNode) {
  const container = dom.document.createElement('div')
  dom.document.body.append(container)
  const root = createRoot(container as unknown as HTMLElement)
  await act(async () => root.render(node))
  unmount.push(async () => {
    await act(async () => root.unmount())
    container.remove()
  })
  return container
}
async function mountPlan() {
  const container = await render(
    <svg>
      <g data-floorplan-scene="">
        <FloorplanRenderProvider
          getSceneRotationDeg={() => 0}
          hatchPatternId="hatch"
          palette={{} as FloorplanPalette}
          sceneRotationDeg={0}
          unitsPerPixel={0.01}
        >
          <FloorplanHandleLayer />
          <FloorplanPlacementPreviewLayer />
        </FloorplanRenderProvider>
      </g>
    </svg>,
  )
  const scene = container.querySelector('[data-floorplan-scene]')!
  Object.assign(scene, { getScreenCTM: () => ({ inverse: () => ({}) }) })
  Object.assign(scene.parentElement!, {
    createSVGPoint: () => ({
      x: 0,
      y: 0,
      matrixTransform() {
        return { x: this.x, y: this.y }
      },
    }),
  })
  return container
}
const pointer = (type: string, target: unknown, x: number, y: number) =>
  act(async () => {
    ;(target as EventTarget).dispatchEvent(
      new dom.PointerEvent(type, {
        bubbles: true,
        button: 0,
        buttons: type === 'pointerup' ? 0 : 1,
        clientX: x,
        clientY: y,
        pointerId: 1,
      }) as never,
    )
  })
/** The plan handle drawn at a point. */
const gripAt = (container: Awaited<ReturnType<typeof mountPlan>>, x: number, z: number) =>
  [...container.querySelectorAll('[data-floorplan-handle-layer] *')].find(
    (element) =>
      [`${x} ${z}`, `${x}, ${z}`].some((at) =>
        (element.getAttribute('transform') ?? '').includes(`translate(${at})`),
      ) ||
      (element.getAttribute('cx') === String(x) && element.getAttribute('cy') === String(z)),
  )

/** The arrow that moves a side, which stands clear of the middle of it. */
const sideGripAt = (container: Awaited<ReturnType<typeof mountPlan>>, x: number, z: number) => {
  const off = (element: { getAttribute(name: string): string | null }) => {
    const [px, pz] = /translate\(([^)]*)\)/
      .exec(element.getAttribute('transform') ?? '')![1]!
      .split(' ')
      .map(Number)
    return Math.hypot(px! - x, pz! - z)
  }
  return [...container.querySelectorAll('[data-floorplan-handle-layer] g[transform*="rotate"]')]
    .sort((a, b) => off(a) - off(b))[0]
    ?.querySelector('[pointer-events="fill"]')
}
const inOrder = (ring: Ring) => ring.map((point) => point.join()).sort()
const cuts = () =>
  [floorCut.id, ceilingCut.id].map((id) => inOrder(get<FloorOpeningNode>(id).polygon))

describe('automatic holes are shaped on the surface, through the opening of what cut them', () => {
  const surfaces = {
    'slab hole': () =>
      slab({
        holes: [floorCut.polygon],
        holeMetadata: [{ source: 'floor-opening', openingId: floorCut.id }],
      }),
    'base plate hole': () =>
      slab({
        boundary: 'auto',
        plateRole: 'base',
        holes: [floorCut.polygon],
        holeMetadata: [{ source: 'floor-opening', openingId: floorCut.id }],
      }),
    'ceiling hole': () =>
      ceiling({
        holes: [ceilingCut.polygon],
        holeMetadata: [{ source: 'stair', stairId: stair.id }],
      }),
  }
  for (const [name, make] of Object.entries(surfaces))
    test(`${name}: a corner drag previews, writes both of the stair's cuts once, and undoes`, async () => {
      const surface = make()
      seed(surface)
      const plan = await mountPlan()
      const corner = gripAt(plan, 3, 4)
      expect(corner).toBeTruthy()
      const before = useScene.getState().nodes
      await pointer('pointerdown', corner, 3, 4)
      await pointer('pointermove', dom, 3.5, 5)
      expect(useScene.getState().nodes).toBe(before)
      const shown = useLiveNodeOverrides.getState().get(surface.id) as Partial<Surface>
      expect(shown.holes![0]).toContainEqual([3.5, 5])
      expect(useLiveNodeOverrides.getState().get(floorCut.id)?.polygon).toBeDefined()

      await pointer('pointerup', dom, 3.5, 5)
      expect(useLiveNodeOverrides.getState().get(surface.id)).toBeUndefined()
      for (const id of [floorCut.id, ceilingCut.id]) {
        const cut = get<FloorOpeningNode>(id)
        // Only the corner that was dragged moved: it is no box any more.
        expect(inOrder(cut.polygon)).toEqual(
          inOrder([
            [1, 1],
            [3, 1],
            [3.5, 5],
            [1, 4],
          ]),
        )
        expect(cut.metadata.ownerPose).toMatchObject({ position: stair.position })
      }
      // The hole itself is derived: only its owner's openings are written.
      expect(get<Surface>(surface.id).holes).toEqual(surface.holes)
      expect(steps()).toBe(1)
      useScene.temporal.getState().undo()
      expect(get<FloorOpeningNode>(floorCut.id).polygon).toEqual(floorCut.polygon)
    })

  test('the middle of a side adds a corner, and a double-click takes one out, on every cut', async () => {
    for (const name of ['slab hole', 'ceiling hole'] as const) {
      const surface = surfaces[name]()
      seed(surface)
      const plan = await mountPlan()
      const five: Ring = [
        [1, 1],
        [3, 1],
        [4, 2.5],
        [3, 4],
        [1, 4],
      ]
      await pointer('pointerdown', gripAt(plan, 3, 2.5), 3, 2.5)
      // A hand that shakes pulls nothing: this one goes further first.
      await pointer('pointermove', dom, 12, 2.5)
      await pointer('pointermove', dom, 4, 2.5)
      const shown = useLiveNodeOverrides.getState().get(surface.id) as Partial<Surface>
      expect(inOrder(shown.holes![0]!)).toEqual(inOrder(five))
      await pointer('pointerup', dom, 4, 2.5)
      expect(cuts()).toEqual([inOrder(five), inOrder(five)])
      expect(steps()).toBe(1)
      await act(async () => useScene.temporal.getState().undo())
      expect(cuts()).toEqual([inOrder(rect(1, 1, 3, 4)), inOrder(rect(1, 1, 3, 4))])
      await unmount.pop()!()

      // Nothing here cuts the surface again after the undo: start from the drawn state.
      seed(surface)
      const again = await mountPlan()
      await act(async () => {
        gripAt(again, 3, 4)!.dispatchEvent(
          new dom.MouseEvent('dblclick', { bubbles: true }) as never,
        )
      })
      const three = inOrder([
        [1, 1],
        [3, 1],
        [1, 4],
      ])
      expect(cuts()).toEqual([three, three])
      expect(steps()).toBe(1)
      await unmount.pop()!()
    }
  })

  test('a side grip moves one side, and a cancelled drag leaves the opening as it was', async () => {
    seed(surfaces['slab hole']())
    const plan = await mountPlan()
    const grip = sideGripAt(plan, 3, 2.5)
    expect(grip).toBeTruthy()
    await pointer('pointerdown', grip, 3, 2.5)
    await pointer('pointermove', dom, 4, 2.5)
    await pointer('pointercancel', dom, 4, 2.5)
    expect(get<FloorOpeningNode>(floorCut.id).polygon).toEqual(floorCut.polygon)
    expect(useLiveNodeOverrides.getState().overrides.size).toBe(0)
    await pointer('pointerdown', sideGripAt(plan, 3, 2.5), 3, 2.5)
    await pointer('pointermove', dom, 4, 3.5)
    await pointer('pointerup', dom, 4, 3.5)
    expect(inOrder(get<FloorOpeningNode>(floorCut.id).polygon)).toEqual(inOrder(rect(1, 1, 4, 4)))
  })

  // The same shape taken on the surface it cuts, or on the opening itself.
  const roads = {
    ...surfaces,
    'opening itself': () => floorCut,
  }
  const edit = () => useHandleReadout.getState().edit
  for (const [name, make] of Object.entries(roads)) {
    const take = async () => {
      const node = make()
      seed(node.type === 'floor-opening' ? slab() : node)
      useViewer.getState().setSelection({ selectedIds: [node.id] })
      const plan = await mountPlan()
      await pointer('pointerdown', gripAt(plan, 3, 4), 3, 4)
    }

    test(`${name}: a corner drag writes both of the stair's cuts once`, async () => {
      await take()
      await pointer('pointermove', dom, 3.5, 5)
      expect(edit()?.refused).toBe(false)
      expect(useLiveNodeOverrides.getState().get(ceilingCut.id)?.polygon).toContainEqual([3.5, 5])
      await pointer('pointerup', dom, 3.5, 5)
      const ring = inOrder([...rect(1, 1, 3, 4).filter(([x, z]) => x !== 3 || z !== 4), [3.5, 5]])
      expect(cuts()).toEqual([ring, ring])
      expect(steps()).toBe(1)
      expect(useLiveNodeOverrides.getState().overrides.size).toBe(0)
    })

    for (const [shape, at] of [
      ['across the opposite side', [2, -3]],
      ['onto a line', [2, 1]],
      ['down to a sliver', [1.01, 1.01]],
    ] as const)
      test(`${name}: a corner dragged ${shape} is refused in hand, and saves nothing`, async () => {
        await take()
        const before = useScene.getState().nodes
        await pointer('pointermove', dom, ...at)
        expect(edit()).toMatchObject({ refused: true, reason: expect.any(String) })
        await pointer('pointerup', dom, ...at)
        expect(useScene.getState().nodes).toBe(before)
        expect(useLiveNodeOverrides.getState().overrides.size).toBe(0)
      })

    test(`${name}: what someone else made of it during the drag stands`, async () => {
      const theirs: Ring = [
        [0, 0],
        [3, 1],
        [3, 4],
        [1, 4],
      ]
      const changes: [string, Partial<AnyNode>][][] = [
        [
          [floorCut.id, { polygon: theirs }],
          [ceilingCut.id, { polygon: theirs }],
        ],
        [[stair.id, { position: [4, 0, 1] }]],
      ]
      for (const change of changes) {
        await take()
        await pointer('pointermove', dom, 3.5, 5)
        await act(async () =>
          useScene
            .getState()
            .updateNodes(change.map(([id, data]) => ({ id: id as AnyNodeId, data }))),
        )
        const after = cuts()
        await pointer('pointerup', dom, 3.5, 5)
        await pointer('pointerup', dom, 3.5, 5)
        expect(cuts()).toEqual(after)
        expect(useInteractionScope.getState().scope.kind).toBe('idle')
        expect(useLiveNodeOverrides.getState().overrides.size).toBe(0)
        await unmount.pop()!()
      }
    })
  }

  test('the floor and the ceiling show the new shape while the opening itself is in hand', async () => {
    const [floor, over] = [surfaces['slab hole'](), surfaces['ceiling hole']()]
    seed(floor, over)
    useViewer.getState().setSelection({ selectedIds: [floorCut.id] })
    await pointer('pointerdown', gripAt(await mountPlan(), 3, 4), 3, 4)
    await pointer('pointermove', dom, 3.5, 5)
    for (const { id } of [floor, over]) {
      const live = useLiveNodeOverrides.getState().get(id) as Partial<Surface>
      expect(live.holes).toEqual([[...rect(1, 1, 3, 4).slice(0, 2), [3.5, 5], [1, 4]]])
    }
    await pointer('pointerup', dom, 3.5, 5)
    expect(get<Surface>(floor.id).holes).toEqual(floor.holes)
  })

  test('taking a selected opening in 3D is the same gesture', async () => {
    const floor = surfaces['slab hole']()
    seed(floor)
    useViewer.getState().setSelection({ selectedIds: [floorCut.id] })
    const targets = await mountScene(floor, <NodeArrowHandles />)
    const corner = targets.filter((handlers) => handlers.onDoubleClick)[0]!
    await act(async () => corner.onPointerDown!(press(51, 51)))
    await pointer('pointermove', dom, 50, 50.5)
    expect(useLiveNodeOverrides.getState().get(floorCut.id)?.polygon).toBeDefined()
    await pointer('pointerup', dom, 50, 50.5)
    const [ring, other] = cuts()
    expect(ring).toContain('0,0.5')
    expect(other).toEqual(ring!)
    expect(steps()).toBe(1)
  })

  test('sixty corners are dragged without writing the scene out as text', async () => {
    const round = Array.from({ length: 60 }, (_, i): [number, number] => [
      4 + 2 * Math.cos((i * Math.PI) / 30),
      3 + 2 * Math.sin((i * Math.PI) / 30),
    ])
    const floor = slab({
      holes: [round],
      holeMetadata: [{ source: 'floor-opening', openingId: floorCut.id }],
    })
    const [cutIn, under] = [floorCut, ceilingCut].map((cut) => ({ ...cut, polygon: round }))
    seed(floor, cutIn!, under!)
    await pointer('pointerdown', gripAt(await mountPlan(), 6, 3), 6, 3)
    await pointer('pointermove', dom, 6.1, 3)
    const write = JSON.stringify
    let texts = 0
    JSON.stringify = ((...args: Parameters<typeof write>) => {
      texts++
      return write(...args)
    }) as typeof write
    try {
      for (let step = 2; step < 12; step++) await pointer('pointermove', dom, 6 + step / 10, 3)
    } finally {
      JSON.stringify = write
    }
    expect(texts).toBe(0)
    await pointer('pointerup', dom, 7.1, 3)
    expect(cuts()[0]).toContain('7.1,3')
  })

  test('a name given to the slab during the drag does not hold it up', async () => {
    seed(surfaces['slab hole']())
    await pointer('pointerdown', gripAt(await mountPlan(), 3, 4), 3, 4)
    await pointer('pointermove', dom, 3.5, 5)
    await act(async () => useScene.getState().updateNode(floorCut.id, { name: 'Well' }))
    await pointer('pointerup', dom, 3.5, 5)
    expect(get<FloorOpeningNode>(floorCut.id)).toMatchObject({ name: 'Well' })
    expect(cuts()[0]).toContain('3.5,5')
  })

  test('a hole around a room, or one drawn as a room opening, has no handles here', async () => {
    const drawn = opening('drawn', lower.id, { source: 'manual', drawnOn: 'ceiling' })
    for (const metadata of [
      { source: 'room' },
      { source: 'floor-opening', openingId: drawn.id },
    ] as const) {
      seed(ceiling({ holes: [drawn.polygon], holeMetadata: [metadata] }), drawn)
      const plan = await mountPlan()
      expect(gripAt(plan, 0, 0)).toBeTruthy()
      expect(gripAt(plan, 3, 4)).toBeUndefined()
      await unmount.pop()!()
    }
  })
})

/** `compiled`: the surface's own object is a stand-in off the canvas, as the render compiler's is. */
async function mountScene(surface: Surface, node: ReactNode, compiled = false) {
  const { createRoot: createThreeRoot, extend } = await import('@react-three/fiber')
  extend(three as never)
  const parent = new three.Object3D()
  const object = new three.Object3D()
  if (!compiled) parent.add(object)
  sceneRegistry.nodes.set(surface.parentId!, parent)
  sceneRegistry.nodes.set(surface.id, object)
  for (const id of [stair.id, lift.id]) sceneRegistry.nodes.set(id, new three.Object3D())
  const canvas = dom.document.createElement('canvas')
  Object.assign(canvas, {
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
  })
  dom.document.body.append(canvas)
  const root = createThreeRoot({} as HTMLCanvasElement)
  // Looks straight down: a pixel per metre, the level's origin in the middle.
  const camera = new three.OrthographicCamera(-5, 5, 5, -5, 0.1, 500)
  camera.position.set(0, 100, 0)
  camera.up.set(0, 0, -1)
  camera.lookAt(0, 0, 0)
  camera.updateMatrixWorld()
  await root.configure({
    gl: { render() {}, setSize() {}, setPixelRatio() {}, domElement: canvas } as never,
    camera,
    frameloop: 'never',
    size: { width: 100, height: 100, top: 0, left: 0 },
  })
  await act(async () =>
    root.render(
      <>
        <primitive object={parent} />
        {node}
      </>,
    ),
  )
  unmount.push(async () => {
    await act(async () => root.unmount())
    sceneRegistry.nodes.delete(surface.parentId!)
    for (const id of [surface.id, stair.id, lift.id]) sceneRegistry.nodes.delete(id)
    canvas.remove()
  })
  return pressTargets(parent)
}
function pressTargets(root: three.Object3D) {
  const targets: Record<string, (event: unknown) => void>[] = []
  root.traverse((entry) => {
    const handlers = (entry as { __r3f?: { handlers?: Record<string, never> } }).__r3f?.handlers
    if (handlers?.onPointerDown) targets.push(handlers)
  })
  return targets
}
const press = (x: number, y: number) => ({
  button: 0,
  pointerId: 1,
  stopPropagation() {},
  nativeEvent: new dom.PointerEvent('pointerdown', {
    button: 0,
    clientX: x,
    clientY: y,
    pointerId: 1,
  }),
})

describe('a ceiling in 3D', () => {
  test('selecting it is enough: its corners stand on the ceiling and drag at once', async () => {
    const node = ceiling({ height: 2.5, polygon: rect(0, 0, 4, 4) })
    seed(node)
    const handles = ceilingDefinition.handles as (n: CeilingNodeType) => {
      kind: string
      placement: { position: (n: never, s: never) => readonly [number, number, number] }
    }[]
    const corners = handles(node).filter((handle) => handle.kind === 'point')
    for (const corner of corners) {
      const at = new three.Vector3(...corner.placement.position(node as never, {} as never))
      expect(at.applyMatrix4(documentFrameMatrix(node.id)).y).toBeCloseTo(2.49)
    }
    const targets = await mountScene(node, <NodeArrowHandles />)
    const list = targets.filter((handlers) => handlers.onDoubleClick)
    expect(list.length).toBeGreaterThanOrEqual(4)
    // The first point handle is the outline's first corner, at the origin.
    await act(async () => list[0]!.onPointerDown!(press(50, 50)))
    await pointer('pointermove', dom, 49, 49.5)
    expect((useLiveNodeOverrides.getState().get(node.id) as Partial<Surface>).polygon![0]).toEqual([
      expect.closeTo(-1),
      expect.closeTo(-0.5),
    ])
    expect(get<Surface>(node.id).polygon[0]).toEqual([0, 0])
    await pointer('pointerup', dom, 49, 49.5)
    expect(get<Surface>(node.id).polygon[0]).toEqual([expect.closeTo(-1), expect.closeTo(-0.5)])
    expect(steps()).toBe(1)
  })

  for (const [name, source] of [
    ['stair', { source: 'stair', stairId: stair.id }],
    ['lift', { source: 'elevator', elevatorId: lift.id }],
    ['stair opening', { source: 'floor-opening', openingId: ceilingCut.id }],
  ] as const)
    test(`a click on a ${name} hole selects what cut it`, async () => {
      const node = ceiling({ holes: [rect(1, 1, 3, 4)], holeMetadata: [source] })
      seed(node)
      const [hole] = await mountScene(node, <SlabHoleHighlights />)
      await act(async () =>
        hole!.onPointerDown!({
          ...press(50, 50),
          nativeEvent: Object.assign(press(50, 50).nativeEvent, {}),
        }),
      )
      expect(useViewer.getState().selection.selectedIds).toEqual([
        name === 'lift' ? lift.id : stair.id,
      ])
    })
})

describe('a compiled surface, whose own object is off the canvas', () => {
  for (const make of [slab, ceiling])
    test(`${make().type}: its holes are drawn and answer on the level, and follow a level drawn anew`, async () => {
      const cut = make().type === 'slab' ? floorCut : ceilingCut
      const node = make({
        holes: [rect(1, 1, 3, 4)],
        holeMetadata: [{ source: 'floor-opening', openingId: cut.id }],
      })
      seed(node)
      const [hole] = await mountScene(node, <SlabHoleHighlights />, true)
      expect(hole).toBeDefined()
      const parent = sceneRegistry.nodes.get(node.parentId!)!
      const outline = () => {
        const box = new three.Box3().setFromObject(sceneRegistry.nodes.get(node.parentId!)!)
        return { x: [box.min.x, box.max.x], z: [box.min.z, box.max.z], y: box.max.y }
      }
      expect(outline()).toMatchObject({ x: [1, 3], z: [1, 4] })
      if (node.type === 'ceiling') expect(outline().y).toBeGreaterThan(2.5)
      // The level's object is replaced under the same id: the highlight moves to the new one.
      const next = new three.Object3D()
      sceneRegistry.nodes.set(node.parentId!, next)
      const { advance } = await import('@react-three/fiber')
      await act(async () => advance(performance.now()))
      expect(pressTargets(parent)).toHaveLength(0)
      const [again] = pressTargets(next)
      await act(async () => again!.onPointerDown!(press(50, 50)))
      expect(useViewer.getState().selection.selectedIds).toEqual([stair.id])
    })
})

describe('a hand edit of a painted room ceiling makes it the person’s, paint and all', () => {
  const regions = [{ id: 'coffer', polygon: rect(0, 0, 2, 2), finish: 'library:paint-red' }]
  const zone = ZoneNode.parse({
    id: 'zone_painted',
    parentId: lower.id,
    name: 'Hall',
    spaceRole: 'room',
    polygon: rect(0, 0, 4, 4),
    ceiling: { regions },
  })
  const roomCeiling = () =>
    ceiling({ boundary: 'auto', zoneId: zone.id, height: 2.5, polygon: rect(0, 0, 4, 4) })
  const mine = () => get<CeilingNodeType>('ceiling_holes')
  const expectMine = async (polygon: Ring) => {
    expect(mine().polygon).toEqual(polygon.map(([x, z]) => [expect.closeTo(x), expect.closeTo(z)]))
    expect(mine().boundary).toBeUndefined()
    expect(mine().zoneId).toBeUndefined()
    expect(mine().regions).toEqual(regions)
    expect(steps()).toBe(1)
    await act(async () => useScene.temporal.getState().undo())
    expect(mine()).toMatchObject({ boundary: 'auto', zoneId: zone.id, polygon: rect(0, 0, 4, 4) })
    expect(mine().regions).toBeUndefined()
  }
  const inserted: Ring = [
    [0, 0],
    [2, 0],
    [4, 0],
    [4, 4],
    [0, 4],
  ]
  const deleted: Ring = [
    [4, 0],
    [4, 4],
    [0, 4],
  ]

  test('in plan: drag a corner, add one, delete one', async () => {
    seed(roomCeiling(), zone)
    const plan = await mountPlan()
    await pointer('pointerdown', gripAt(plan, 0, 0), 0, 0)
    await pointer('pointermove', dom, -1, -0.5)
    // Until the release it is the room's, painted as the room paints it.
    expect(useLiveNodeOverrides.getState().get('ceiling_holes')).toEqual({
      polygon: [[-1, -0.5], ...rect(0, 0, 4, 4).slice(1)],
    })
    await pointer('pointerup', dom, -1, -0.5)
    await expectMine([
      [-1, -0.5],
      [4, 0],
      [4, 4],
      [0, 4],
    ])

    await pointer('pointerdown', gripAt(plan, 2, 0), 2, 0)
    await pointer('pointerup', dom, 2, 0)
    await expectMine(inserted)

    await act(async () => {
      gripAt(plan, 0, 0)!.dispatchEvent(new dom.MouseEvent('dblclick', { bubbles: true }) as never)
    })
    await expectMine(deleted)
  })

  test('in 3D: drag a corner, add one, delete one', async () => {
    seed(roomCeiling(), zone)
    const targets = await mountScene(mine(), <NodeArrowHandles />, true)
    const corners = targets.filter((handlers) => handlers.onDoubleClick)
    await act(async () => corners[0]!.onPointerDown!(press(50, 50)))
    await pointer('pointermove', dom, 49, 49.5)
    await pointer('pointerup', dom, 49, 49.5)
    await expectMine([
      [-1, -0.5],
      [4, 0],
      [4, 4],
      [0, 4],
    ])

    const parent = sceneRegistry.nodes.get(lower.id)!
    const now = () => pressTargets(parent)
    // Corner, side, then the midpoint that adds a corner, for each corner in turn.
    const first = now().findIndex((handlers) => handlers.onDoubleClick)
    await act(async () => now()[first + 2]!.onPointerDown!(press(52, 50)))
    await pointer('pointerup', dom, 52, 50)
    await expectMine(inserted)

    await act(async () =>
      now()[first]!.onDoubleClick!({
        stopPropagation() {},
        nativeEvent: new dom.MouseEvent('dblclick'),
      }),
    )
    await expectMine(deleted)
  })
})

describe('a release over what someone else changed meanwhile', () => {
  const drag = async () => {
    const node = slab({
      holes: [floorCut.polygon],
      holeMetadata: [{ source: 'floor-opening', openingId: floorCut.id }],
    })
    seed(node)
    const plan = await mountPlan()
    await pointer('pointerdown', gripAt(plan, 3, 4), 3, 4)
    await pointer('pointermove', dom, 3.5, 5)
  }
  const release = () => pointer('pointerup', dom, 3.5, 5)
  const peer = (nodes: Record<string, AnyNode | undefined>) => {
    const next = { ...useScene.getState().nodes, ...nodes } as Record<string, AnyNode>
    for (const [id, node] of Object.entries(nodes)) if (!node) delete next[id]
    useScene.setState({ nodes: next as never })
  }
  test('the stair moved: their stair and its opening stand', async () => {
    await drag()
    peer({ [stair.id]: { ...stair, position: [5, 0, 1] } })
    const before = steps()
    await release()
    expect(get<FloorOpeningNode>(floorCut.id)).toEqual(floorCut)
    expect(steps()).toBe(before)
    expect(useLiveNodeOverrides.getState().overrides.size).toBe(0)
  })
  test('the opening was reshaped: their shape stands', async () => {
    await drag()
    const theirs = { ...floorCut, polygon: rect(0, 0, 1, 1) }
    peer({ [floorCut.id]: theirs })
    await release()
    expect(get<FloorOpeningNode>(floorCut.id)).toEqual(theirs)
    expect(get<FloorOpeningNode>(ceilingCut.id)).toEqual(ceilingCut)
  })
  test('the opening under it was deleted: it stays deleted, and nothing is half written', async () => {
    await drag()
    peer({ [ceilingCut.id]: undefined })
    await release()
    expect(get(ceilingCut.id)).toBeUndefined()
    expect(get<FloorOpeningNode>(floorCut.id)).toEqual(floorCut)
    // The button is up: nothing is left on screen, and no later click writes it.
    expect(useLiveNodeOverrides.getState().overrides.size).toBe(0)
    expect(useInteractionScope.getState().scope.kind).toBe('idle')
    await pointer('pointermove', dom, 4, 6)
    await pointer('pointerdown', dom, 4, 6)
    await pointer('pointerup', dom, 4, 6)
    expect(get<FloorOpeningNode>(floorCut.id)).toEqual(floorCut)
    expect(useLiveNodeOverrides.getState().overrides.size).toBe(0)
  })
  test('only the opening under it was reshaped: both stand as they are, and it is said', async () => {
    useFloorplanMode.setState({ notice: null })
    await drag()
    const theirs = { ...ceilingCut, polygon: rect(0, 0, 2, 2) }
    peer({ [ceilingCut.id]: theirs })
    const before = steps()
    await release()
    expect(get<FloorOpeningNode>(ceilingCut.id)).toEqual(theirs)
    expect(get<FloorOpeningNode>(floorCut.id)).toEqual(floorCut)
    expect(steps()).toBe(before)
    expect(useLiveNodeOverrides.getState().overrides.size).toBe(0)
    expect(useFloorplanMode.getState().notice?.message).toContain('changed by someone else')
  })
})

test('a drag shows the new shape only where a release writes it', async () => {
  // A stair that goes on: the storey it passes has one opening for its floor and its own ceiling.
  const top = LevelNode.parse({ id: 'level_holes_2', parentId: building.id, level: 2, height: 3 })
  const through = { ...stair, toLevelId: top.id }
  const passed = opening('passed', upper.id, {
    source: 'stair',
    ownerId: stair.id,
    legacyPlateCuts: { slab_holes: [rect(1, 1, 3, 4)] },
    legacyCeilingCuts: { ceiling_passed: [rect(1, 1, 3, 4)] },
  })
  const cut = {
    holes: [passed.polygon],
    holeMetadata: [{ source: 'floor-opening' as const, openingId: passed.id }],
  }
  const over = CeilingNode.parse({
    id: 'ceiling_passed',
    parentId: upper.id,
    polygon: rect(-5, -5, 5, 5),
    ...cut,
  })
  seed(slab(cut), over, top, through, passed)
  const { [floorCut.id]: _, [ceilingCut.id]: __, ...nodes } = useScene.getState().nodes
  useScene.setState({ nodes })
  const plan = await mountPlan()
  await pointer('pointerdown', gripAt(plan, 3, 4), 3, 4)
  await pointer('pointermove', dom, 3.5, 5)
  const live = () => useLiveNodeOverrides.getState()
  expect((live().get('slab_holes') as Partial<Surface>).holes![0]).toContainEqual([3.5, 5])
  expect(live().get(over.id)).toBeUndefined()
  await pointer('pointerup', dom, 3.5, 5)
  expect(get<FloorOpeningNode>(passed.id)).toMatchObject({ drawnOn: 'floor' })
  expect(get<FloorOpeningNode>(passed.id).polygon).toContainEqual([3.5, 5])
  expect(get<FloorOpeningNode>(passed.id).legacyCeilingCuts).toBeUndefined()
})

describe('a drag ends with what it needs', () => {
  const start = async () => {
    seed(slab({ polygon: rect(0, 0, 4, 4) }))
    const plan = await mountPlan()
    await pointer('pointerdown', gripAt(plan, 0, 0), 0, 0)
    await pointer('pointermove', dom, 1, 1)
    expect(useLiveNodeOverrides.getState().get('slab_holes')).toBeDefined()
  }
  const expectDropped = async () => {
    expect(useLiveNodeOverrides.getState().overrides.size).toBe(0)
    expect(useInteractionScope.getState().scope.kind).toBe('idle')
    // The button comes up later: there is nothing left to commit.
    await pointer('pointermove', dom, 2, 2)
    await pointer('pointerup', dom, 2, 2)
    expect(get<SlabNodeType>('slab_holes').polygon).toEqual(rect(0, 0, 4, 4))
    expect(steps()).toBe(0)
  }
  test('losing the window drops it', async () => {
    await start()
    await act(async () => void dom.dispatchEvent(new dom.Event('blur')))
    await expectDropped()
  })
  test('hiding the plan drops it', async () => {
    await start()
    await act(async () => useEditor.setState({ viewLayouts: { edit: sceneLayout('3d') } }))
    await expectDropped()
  })
})

describe('the inspector of a slab and of a ceiling is generated', () => {
  const section = (panel: Element, title: string) =>
    panel.querySelector(`[data-panel-section="${title}"]`)!
  const button = (panel: Element, label: string) =>
    [...panel.querySelectorAll<HTMLButtonElement>('button')].find(
      (entry) => (entry.getAttribute('aria-label') ?? entry.textContent?.trim()) === label,
    )
  const click = (element: HTMLElement | undefined) => {
    expect(element).toBeTruthy()
    return act(async () => element!.click())
  }
  const inspect = async () => (await render(<ParametricInspector />)) as unknown as Element

  test('neither kind brings a panel of its own', () => {
    for (const { parametrics } of [slabDefinition, ceilingDefinition]) {
      expect(parametrics?.customPanel).toBeUndefined()
      expect(parametrics?.trailingSection).toBeUndefined()
    }
  })

  for (const make of [slab, ceiling])
    test(`${make().type} holes: area, points and source; select edits, remove takes one out`, async () => {
      const cut = make().type === 'slab' ? floorCut : ceilingCut
      const node = make({
        holes: [rect(5, 1, 6, 3), rect(1, 1, 3, 4)],
        holeMetadata: [{ source: 'manual' }, { source: 'floor-opening', openingId: cut.id }],
      })
      seed(node)
      const panel = await inspect()
      const rows = [...section(panel, 'Holes').querySelectorAll('[data-list-item]')]
      expect(rows.map((row) => row.textContent)).toEqual([
        'Hole 12.00 m² · 4 pts · Manual',
        'Hole 26.00 m² · 4 pts · Auto stair cutout',
      ])
      await click(button(panel, 'Select Hole 1'))
      expect(useInteractionScope.getState().scope).toMatchObject({
        reshape: 'hole',
        nodeId: node.id,
        holeIndex: 0,
      })
      expect(section(panel, 'Holes').textContent).toContain('Hole 1 (Editing)')
      await click(button(panel, 'Done'))
      expect(useInteractionScope.getState().scope.kind).toBe('idle')
      expect(button(panel, 'Remove Hole 2')).toBeUndefined()
      await click(button(panel, 'Remove Hole 1'))
      expect(get<Surface>(node.id).holes).toEqual([rect(1, 1, 3, 4)])
      expect(get<Surface>(node.id).holeMetadata).toEqual([
        { source: 'floor-opening', openingId: cut.id },
      ])
      expect(steps()).toBe(1)
      await click(button(panel, 'Select Hole 1'))
      expect(useViewer.getState().selection.selectedIds).toEqual([stair.id])
    })

  test('a row acts on the hole there is when it is pressed, not the one it was drawn for', async () => {
    seed(slab({ holes: [rect(5, 1, 6, 3)], holeMetadata: [{ source: 'manual' }] }))
    const panel = await inspect()
    const write = (data: Partial<SlabNodeType>) =>
      act(async () => useScene.getState().updateNode('slab_holes' as AnyNodeId, data as never))
    // Moved, it reads the same: area, points and source.
    await write({ holes: [rect(6, 1, 7, 3)] })
    await click(button(panel, 'Remove Hole 1'))
    expect(get<SlabNodeType>('slab_holes').holes).toEqual([])

    // The same for a hole that goes to another owner of the same size.
    const other = opening('other', upper.id, { source: 'stair', ownerId: 'stair_other' })
    const second = StairNode.parse({ ...stair, id: 'stair_other', children: [] })
    seed(
      slab({
        holes: [floorCut.polygon],
        holeMetadata: [{ source: 'floor-opening', openingId: floorCut.id }],
      }),
      other,
      second,
    )
    await write({ holeMetadata: [{ source: 'floor-opening', openingId: other.id }] })
    await click(button(panel, 'Select Hole 1'))
    expect(useViewer.getState().selection.selectedIds).toEqual([second.id])
  })

  test('a slab shows and writes its surface, base, thickness, foundation and presets', async () => {
    seed(slab({ elevation: 0.05, thickness: 0.05 }))
    const panel = await inspect()
    const text = section(panel, 'Elevation').textContent!
    for (const copy of ['Surface', 'Base', 'Thickness', 'Foundation', 'Standard (5cm)'])
      expect(text).toContain(copy)
    expect(section(panel, 'Info').textContent).toContain('48.00m²')
    expect(panel.querySelector('[data-preset-id="0.05"]')?.getAttribute('aria-checked')).toBe(
      'true',
    )
    await click(button(panel, 'Follows terrain'))
    expect(get<SlabNodeType>('slab_holes').fillToTerrain).toBe(true)
    expect(section(panel, 'Elevation').textContent).toContain('Extends the perimeter down')
    await click(panel.querySelector<HTMLElement>('[data-preset-id="-0.15"]')!)
    expect(get<SlabNodeType>('slab_holes')).toMatchObject({
      recessed: true,
      elevation: expect.closeTo(-0.15),
      recessedRimElevation: expect.closeTo(0),
    })
    for (const copy of ['Floor', 'Rim', 'Depth'])
      expect(section(panel, 'Elevation').textContent).toContain(copy)
    expect(section(panel, 'Elevation').textContent).not.toContain('Foundation')
    expect(steps()).toBe(2)
  })

  test('a slab under walls rises no further than they allow, from any of its rows', () => {
    const node = slab({ elevation: 0.05, thickness: 0.05 })
    const wall = WallNode.parse({
      id: 'wall_holes',
      parentId: upper.id,
      start: [1, 1],
      end: [5, 1],
      supportSlabId: node.id,
    })
    seed(node, wall)
    useScene.setState({
      nodes: {
        ...useScene.getState().nodes,
        [upper.id]: { ...upper, children: [node.id, wall.id] },
      } as never,
    })
    const sceneApi = createSceneApi(useScene)
    const bound = slabElevationUpperBound(useScene.getState().nodes, node)
    expect(bound).toBeLessThan(3)
    const context = { sceneApi, subId: null, select: () => {} }
    const target = slabDefinition.parametrics!.target as ParametricTarget<SlabNodeType>
    const fields = target.groups(node, context)[0]!.fields as { key: string; max?: number }[]
    const max = (key: string) => fields.find((field) => field.key === key)!.max
    expect(max('elevation')).toBeCloseTo(bound)
    expect(max('anchor')).toBeCloseTo(bound - 0.05)
    expect(max('thickness')).toBeCloseTo(bound)
    for (const patch of [{ elevation: 9 }, { anchor: 9 }, { thickness: 9 }])
      expect(target.preview(node, patch, context)?.elevation).toBeCloseTo(bound)
  })

  test('a scripted finish keeps its code within reach and can be taken off', async () => {
    seed({
      ...slab(),
      surfaceScript: {
        kind: 'script',
        script: 'a'.repeat(64),
        artifact: 'b'.repeat(64),
        inputs: 'deck',
        manifest: { bounds: { min: [0, 0, 0], max: [1, 0.02, 1] }, triangles: 2 },
      },
    })
    const panel = await inspect()
    expect(section(panel, 'Info').textContent).toContain('Scripted finish')
    expect(button(panel, 'View code')).toBeTruthy()
    await click(button(panel, 'Remove'))
    expect(get<SlabNodeType>('slab_holes').surfaceScript).toBeUndefined()
    expect(steps()).toBe(1)
  })

  test('a ceiling leaves its level at the height it has, and greys heights that do not fit', async () => {
    seed(ceiling())
    const panel = await inspect()
    const height = () => section(panel, 'Height')
    expect(height().textContent).toContain('Currently 2.99')
    const high = panel.querySelector<HTMLElement>('[data-preset-id="3"]')!
    expect(high.getAttribute('aria-disabled')).toBe('true')
    expect(high.getAttribute('title')).toContain('Taller than this level')
    await click(high)
    expect(get<CeilingNodeType>('ceiling_holes').height).toBeUndefined()
    await click(button(panel, 'Custom height'))
    expect(get<CeilingNodeType>('ceiling_holes').height).toBeCloseTo(2.99)
    await click(panel.querySelector<HTMLElement>('[data-preset-id="2.4"]')!)
    expect(get<CeilingNodeType>('ceiling_holes').height).toBe(2.4)
    await click(button(panel, 'Follows level'))
    expect(get<CeilingNodeType>('ceiling_holes').height).toBeUndefined()
  })

  test('a ceiling builds its layers up from fields', async () => {
    seed(ceiling())
    const panel = await inspect()
    const layers = () => section(panel, 'Layers')
    const field = (label: string) =>
      layers().querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)
    const choose = (label: string, value: string) =>
      act(async () => {
        const select = field(label)!
        select.value = value
        select.dispatchEvent(new dom.Event('change', { bubbles: true }) as never)
      })
    const buildUp = () => get<CeilingNodeType>('ceiling_holes').buildUp
    expect(field('Finish')).toBeNull()
    const preset = [...field('Preset')!.options].find((option) => option.value !== 'none')!
    await choose('Preset', preset.value)
    expect(buildUp()?.presetId).toBe(preset.value)
    await choose('Framing', 'none')
    expect(buildUp()?.framing).toBeUndefined()
    expect(buildUp()?.presetId).toBeUndefined()
    expect(field('Spacing')).toBeNull()
    await choose('Framing', 'truss-chords')
    expect(buildUp()?.framing).toMatchObject({ system: 'truss-chords', size: '2x4' })
    await choose('Decking', 'plywood')
    expect(buildUp()?.decking).toEqual({ kind: 'plywood', thickness: 0.75 * 0.0254 })
    await choose('Insulation', 'rigid')
    const thickness = layers().querySelector<HTMLInputElement>(
      'input[aria-label="Insulation thickness"]',
    )!
    const type = async (value: string) => {
      const props = () =>
        Object.entries(thickness).find(([key]) => key.startsWith('__reactProps'))![1]
      await act(async () => props().onChange({ target: { value } }))
      await act(async () => props().onBlur())
    }
    await type('90mm')
    expect(buildUp()?.insulation).toEqual({ kind: 'rigid', thickness: 0.09 })
    // What cannot be read changes nothing and shows the thickness again.
    await type('thick')
    expect(buildUp()?.insulation?.thickness).toBe(0.09)
    expect(thickness.value).toContain('90')
  })

  test('a room’s floor plate selects its room; a base plate keeps Floor & foundation', async () => {
    const zone = ZoneNode.parse({
      id: 'zone_holes',
      parentId: upper.id,
      name: 'Den',
      spaceRole: 'room',
      polygon: rect(0, 0, 8, 6),
    })
    seed(slab({ boundary: 'auto', plateRole: 'platform', zoneIds: [zone.id] }), zone)
    await render(<PanelManager />)
    expect(useViewer.getState().selection.selectedIds).toEqual([])
    expect(useEditor.getState().room).toEqual({ levelId: upper.id, zoneId: zone.id })
    await unmount.pop()!()
    useEditor.setState({ room: null })
    seed(slab({ boundary: 'auto', plateRole: 'base', zoneIds: [zone.id] }), zone)
    const panel = await render(<PanelManager />)
    expect(panel.querySelector('[data-floor-foundation="slab_holes"]')).toBeTruthy()
  })

  test('a hole drawn in a base plate is listed under Floor & foundation, and goes from there', async () => {
    seed(
      slab({
        boundary: 'auto',
        plateRole: 'base',
        holes: [rect(5, 1, 6, 3)],
        holeMetadata: [{ source: 'manual' }],
      }),
    )
    const panel = await render(<PanelManager />)
    expect(panel.querySelector('[data-floor-foundation="slab_holes"]')).toBeTruthy()
    // Only the holes: the rest of a footprint's floor is edited above them.
    expect(section(panel, 'Holes')).toBeTruthy()
    for (const title of ['Elevation', 'Info', 'Actions']) expect(section(panel, title)).toBeNull()
    await click(button(panel, 'Remove Hole 1'))
    expect(get<SlabNodeType>('slab_holes').holes).toEqual([])
    expect(steps()).toBe(1)
  })
})

describe('what cuts a surface is the same action in the inspector and both views', () => {
  const labels = (node: Surface) => {
    const definition = nodeRegistry.get(node.type)!
    const menu = definition.quickActions!({ node: node as never, nodes: {} })
    return menu.map((action) => action.label)
  }
  const zoneIds = ['zone_cut']
  test('drawn surfaces take a hole, rooms an opening, a mezzanine a hatch', () => {
    expect(labels(slab())).toEqual(['Add hole'])
    expect(labels(ceiling())).toEqual(['Add hole'])
    const cuts = ['Cut opening: rectangle', 'Cut opening: polygon']
    expect(labels(slab({ boundary: 'auto', zoneIds }))).toEqual(cuts)
    expect(labels(ceiling({ boundary: 'auto', zoneId: zoneIds[0] }))).toEqual(cuts)
    expect(labels(slab({ boundary: 'auto', support: 'open', zoneIds }))).toEqual([
      'Cut hatch: rectangle',
      'Cut hatch: polygon',
    ])
  })
})

/** Every kind whose outline is shaped by its corners, asked of the registry; each a 2 m square. */
const cornered = (builtinPlugin.nodes ?? []).flatMap((def) => {
  const square = rect(0, 0, 2, 2)
  const site = SiteNode.parse({
    id: 'site_corners',
    polygon: { type: 'polygon', points: rect(-20, -20, 20, 20) },
  })
  for (const parent of [upper, site]) {
    const made = def.schema.safeParse({
      id: `${def.kind}_corners`,
      name: 'Corners',
      parentId: parent.id,
      polygon: square,
      outline: square,
    })
    if (!made.success || typeof def.handles !== 'function') continue
    const node = made.data as AnyNode
    const nodes = { [parent.id]: parent, [node.id]: node }
    const listed = (() => {
      try {
        return def.handles(node as never, { nodes: () => nodes } as never) as PointHandle[]
      } catch {
        return []
      }
    })()
    const corner = listed.find(
      ({ kind, role, list }) => kind === 'point' && role === 'corner' && list,
    )
    const field = corner?.list?.field as 'polygon' | undefined
    if (!field || JSON.stringify((node as never)[field]) !== JSON.stringify(square)) continue
    // What stands on Site ground is a child of the site, everything else of a storey.
    if (parent === upper && def.placement?.options && 'elevation' in def.placement.options) continue
    return [[def.kind, { def, node, parent, field }] as const]
  }
  return []
})

describe('an outline dragged by its corners never crosses itself', () => {
  const ringOf = (data: unknown, field: string) => (data as Record<string, Ring>)?.[field]
  const take = ({ def, node, parent, field }: (typeof cornered)[number][1]) => {
    const drawn: Ring[] = []
    registerNode({
      ...def,
      ...(def.floorplan && {
        floorplan: (at: AnyNode, context: never) => {
          drawn.push(ringOf(at, field)!)
          return def.floorplan!(at as never, context)
        },
      }),
    } as never)
    seed(node as Surface, parent)
    return {
      /** Every outline that something is built from now. */
      built: () => [
        ...drawn,
        ...[...useLiveNodeOverrides.getState().overrides.values()].flatMap(
          (data) => ringOf(data, field) ?? [],
        ),
      ],
      saved: () => ringOf(get(node.id), field)!,
      square: ringOf(node, field)!,
    }
  }
  const refusedInHand = () => {
    expect(usePlacementPreview.getState()).toMatchObject({
      valid: false,
      reason: "Edges can't cross",
      reasonAt: expect.any(Array),
    })
  }
  const allPutBack = ({ built, saved, square }: ReturnType<typeof take>) => {
    expect(built().filter((ring) => outlineCrosses(ring))).toEqual([])
    expect(saved()).toEqual(square)
    expect(steps()).toBe(0)
    expect(useLiveNodeOverrides.getState().overrides.size).toBe(0)
    expect(useHandleReadout.getState()).toMatchObject({ nodeId: null, stop: null })
    expect(usePlacementPreview.getState()).toMatchObject({ node: null, valid: true, reason: null })
    expect(useInteractionScope.getState().scope.kind).toBe('idle')
  }

  test('the registry names the kinds', () => {
    expect(cornered.length).toBeGreaterThanOrEqual(7)
  })

  for (const [kind, made] of cornered) {
    test(`${kind} in 2D: shown red with why, built from nothing, saved nowhere`, async () => {
      const shown = take(made)
      const plan = await mountPlan()
      await pointer('pointerdown', gripAt(plan, 0, 0), 0, 0)
      await pointer('pointermove', dom, 3, 1)
      refusedInHand()
      const red = plan.querySelector('[data-refused-outline]')
      expect(red?.getAttribute('points')).toBe('3,1 2,0 2,2 0,2')
      // The corner in hand is where the pointer is.
      expect(gripAt(plan, 3, 1)).toBeTruthy()
      expect(shown.built().filter((ring) => outlineCrosses(ring))).toEqual([])
      await pointer('pointerup', dom, 3, 1)
      allPutBack(shown)
      expect(plan.querySelector('[data-refused-outline]')).toBeNull()
    })

    test(`${kind} in 2D: brought back it is taken again`, async () => {
      const shown = take(made)
      await pointer('pointerdown', gripAt(await mountPlan(), 0, 0), 0, 0)
      await pointer('pointermove', dom, 3, 1)
      await pointer('pointermove', dom, 0.5, 0.5)
      expect(usePlacementPreview.getState()).toMatchObject({ valid: true, reason: null })
      await pointer('pointerup', dom, 0.5, 0.5)
      expect(shown.saved()).toContainEqual([0.5, 0.5])
      expect(steps()).toBe(1)
    })

    test(`${kind} in 3D: shown red with why, built from nothing, saved nowhere`, async () => {
      const shown = take(made)
      const targets = await mountScene(made.node as Surface, <NodeArrowHandles />)
      const corner = targets.filter((handlers) => handlers.onDoubleClick)[0]!
      await act(async () => corner.onPointerDown!(press(50, 50)))
      await pointer('pointermove', dom, 53, 51)
      refusedInHand()
      expect(shown.built().filter((ring) => outlineCrosses(ring))).toEqual([])
      await pointer('pointerup', dom, 53, 51)
      allPutBack(shown)
    })
  }
})

test('a zone keeps its outline and fill in 2D while a corner of it is in hand', async () => {
  registerNode(zoneDefinition)
  const zone = ZoneNode.parse({
    id: 'zone_shown',
    name: 'Zone',
    parentId: upper.id,
    polygon: rect(0, 0, 2, 2),
  })
  seed(zone as never)
  useEditor.setState({ mode: 'select' })
  const plan = await mountPlan()
  const light = await render(
    <svg>
      <RoomHighlight2D levelId={upper.id} />
    </svg>,
  )
  const shape = () =>
    light.querySelector('[data-room-highlight="zone_shown"] path')?.getAttribute('d')
  expect(shape()).toBeTruthy()
  await pointer('pointerdown', gripAt(plan, 0, 0), 0, 0)
  await pointer('pointermove', dom, -0.5, -1)
  expect(useInteractionScope.getState().scope.kind).toBe('handle-drag')
  expect(shape()).toContain('-0.5 -1')
  await pointer('pointerup', dom, -0.5, -1)
})

test('the box of a room stays, as it is by then, while its own top is held', async () => {
  registerNode(zoneDefinition)
  const room = ZoneNode.parse({
    id: 'zone_held',
    name: 'Hall',
    spaceRole: 'room',
    parentId: upper.id,
    polygon: rect(0, 0, 2, 2),
  })
  seed(room as never)
  useEditor.setState({ mode: 'select', room: { levelId: upper.id, zoneId: room.id } })
  const light = await render(
    <svg>
      <RoomHighlight2D levelId={upper.id} />
    </svg>,
  )
  const shown = () => !!light.querySelector('[data-room-highlight="zone_held"]')
  const hold = (nodeId: string) =>
    act(async () =>
      useInteractionScope.getState().begin({ kind: 'handle-drag', nodeId, handle: 'resize' }),
    )
  expect(shown()).toBe(true)
  await hold(room.id)
  expect(shown()).toBe(true)
  await hold('wall_beside')
  expect(shown()).toBe(false)
})

test('a zone shaped by hand no longer follows its walls, dragged or with a corner removed', async () => {
  registerNode(zoneDefinition)
  const square = rect(0, 0, 2, 2)
  const zone = ZoneNode.parse({
    id: 'zone_followed',
    name: 'Zone',
    parentId: upper.id,
    polygon: square,
    autoFromWalls: true,
    boundaryWallIds: ['wall_a'],
  })
  for (const edit of [
    async () => {
      await pointer('pointerdown', gripAt(await mountPlan(), 0, 0), 0, 0)
      await pointer('pointermove', dom, 0.5, 0.5)
      await pointer('pointerup', dom, 0.5, 0.5)
    },
    async () => {
      const corner = gripAt(await mountPlan(), 0, 0)!
      await act(
        async () => void corner.dispatchEvent(new dom.MouseEvent('dblclick', { bubbles: true })),
      )
    },
  ]) {
    seed(zone as never)
    await edit()
    const now = get<ZoneNode>(zone.id)
    expect(now.polygon).not.toEqual(square)
    expect(now).toMatchObject({ autoFromWalls: false, boundaryWallIds: [] })
    expect(steps()).toBe(1)
    for (const run of unmount.splice(0)) await run()
  }
})

describe('an outline someone else reshaped meanwhile stands', () => {
  const theirs: Ring = [
    [0, 0],
    [2, 0],
    [2.5, 2.5],
    [0, 2],
  ]
  for (const [kind, { def, node, parent, field }] of cornered)
    for (const view of ['2D', '3D'])
      test(`${kind} in ${view}: nothing is written over it, and that is said`, async () => {
        registerNode(def as never)
        seed(node as Surface, parent)
        const [x, z] = view === '2D' ? [0, 0] : [50, 50]
        if (view === '2D') await pointer('pointerdown', gripAt(await mountPlan(), 0, 0), 0, 0)
        else {
          const targets = await mountScene(node as Surface, <NodeArrowHandles />)
          const corner = targets.filter((handlers) => handlers.onDoubleClick)[0]!
          await act(async () => corner.onPointerDown!(press(50, 50)))
        }
        await pointer('pointermove', dom, x! + 0.5, z! + 0.5)
        await act(async () =>
          useScene.setState(({ nodes }) => ({
            nodes: {
              ...nodes,
              [node.id]: { ...nodes[node.id as AnyNodeId]!, [field]: theirs } as never,
            },
          })),
        )
        // The hand moves on after it.
        await pointer('pointermove', dom, x! + 0.6, z! + 0.6)
        const before = steps()
        await pointer('pointerup', dom, x! + 0.5, z! + 0.5)
        expect((get(node.id) as never as Record<string, Ring>)[field]).toEqual(theirs)
        expect(steps()).toBe(before)
        expect(useFloorplanMode.getState().notice?.message).toMatch(/someone else/i)
        expect(useLiveNodeOverrides.getState().overrides.size).toBe(0)
        expect(useInteractionScope.getState().scope.kind).toBe('idle')
      })

  test('a hole beside the one in hand stays as they left it', async () => {
    const mine = rect(1, 1, 3, 4)
    const beside = rect(5, 1, 6, 2)
    const surface = slab({
      holes: [mine, beside],
      holeMetadata: [{ source: 'manual' }, { source: 'manual' }],
    })
    seed(surface)
    await pointer('pointerdown', gripAt(await mountPlan(), 3, 4), 3, 4)
    await pointer('pointermove', dom, 3.5, 5)
    const moved = rect(5, 1, 7, 3)
    await act(async () =>
      useScene.setState(({ nodes }) => ({
        nodes: {
          ...nodes,
          [surface.id]: { ...get<SlabNodeType>(surface.id), holes: [mine, moved] } as never,
        },
      })),
    )
    await pointer('pointerup', dom, 3.5, 5)
    const [saved, other] = get<SlabNodeType>(surface.id).holes as Ring[]
    expect(saved).toContainEqual([3.5, 5])
    expect(other).toEqual(moved)
  })
})

test('a zone keeps its own least size, and one below it may only grow', async () => {
  registerNode(zoneDefinition)
  const zone = (size: number) =>
    ZoneNode.parse({
      id: 'zone_small',
      name: 'Zone',
      parentId: upper.id,
      polygon: rect(0, 0, size, size),
    })
  const drag = async (size: number, to: number) => {
    seed(zone(size) as never)
    await pointer('pointerdown', gripAt(await mountPlan(), size, size), size, size)
    await act(async () => {
      dom.dispatchEvent(
        new dom.PointerEvent('pointermove', {
          altKey: true,
          buttons: 1,
          clientX: to,
          clientY: to,
          pointerId: 1,
        }) as never,
      )
    })
    await pointer('pointerup', dom, to, to)
    for (const run of unmount.splice(0)) await run()
    return steps()
  }
  // 0.02 m²: too small for an opening, a zone still.
  expect(await drag(2, 0.01)).toBe(1)
  expect(await drag(0.04, 0.045)).toBe(1)
  expect(await drag(0.04, 0.03)).toBe(0)
})

describe('an outline with curves has dots on its corners only', () => {
  const at = (r: number, angle: number): [number, number] => [
    4 + r * Math.cos(angle),
    3 + r * Math.sin(angle),
  ]
  const round: Ring = Array.from({ length: 32 }, (_, i) => at(2, (i * Math.PI) / 16))
  // The opening of a stair that turns a quarter: two arcs and two straight ends.
  const steps24 = Array.from({ length: 25 }, (_, i) => (i * Math.PI) / 48)
  const quarter: Ring = [
    ...steps24.map((angle) => at(3, angle)),
    ...steps24.map((angle) => at(1.5, angle)).reverse(),
  ]
  const take = (kind: 'opening' | 'lawn', ring: Ring) => {
    if (kind === 'lawn') {
      registerNode(lawnDefinition as never)
      const lawn = LawnNode.parse({ id: 'lawn_curved', parentId: upper.id, outline: ring })
      seed(lawn as never)
      return { id: lawn.id, saved: () => get<LawnNode>(lawn.id).outline as Ring }
    }
    const openings = [floorCut, ceilingCut].map((cut) => ({ ...cut, polygon: ring }))
    seed(slab(), ...openings)
    useViewer.getState().setSelection({ selectedIds: [floorCut.id] })
    return { id: floorCut.id, saved: () => get<FloorOpeningNode>(floorCut.id).polygon as Ring }
  }
  const drawn = (plan: Awaited<ReturnType<typeof mountPlan>>, what: string) =>
    plan.querySelectorAll(`[data-floorplan-handle-layer] ${what}`).length
  const near = (a: Ring, b: Ring) => {
    expect(a).toHaveLength(b.length)
    for (const p of a)
      expect(Math.min(...b.map((q) => Math.hypot(p[0] - q[0], p[1] - q[1])))).toBeLessThan(1e-3)
  }

  for (const [name, kind, ring, dots, added] of [
    ['the opening of a curved stair', 'opening', quarter, 4, 2],
    ['a round opening', 'opening', round, 4, 0],
    ['a round lawn', 'lawn', round, 4, 0],
    ['a straight opening', 'opening', rect(1, 1, 3, 4), 4, 4],
  ] as const)
    test(`${name}: ${dots} corners, an arrow a side, in 2D and 3D`, async () => {
      const { id } = take(kind, ring as Ring)
      const plan = await mountPlan()
      expect(drawn(plan, '[data-plan-point="point"]')).toBe(dots)
      expect(drawn(plan, '[data-plan-point="quiet"]')).toBe(added)
      const listed = (nodeRegistry.get(get(id).type)!.handles as Function)(get(id), {
        nodes: () => useScene.getState().nodes,
      }) as PointHandle[]
      expect(listed.filter((handle) => handle.axis === 'x')).toHaveLength(4)
      await unmount.pop()!()
      const targets = await mountScene(get(id) as never, <NodeArrowHandles />)
      expect(targets.filter((handlers) => handlers.onDoubleClick)).toHaveLength(dots + 4 + added)
    })

  test('a corner takes its curve along, in one step, and undo gives the very same outline', async () => {
    const { saved } = take('opening', quarter)
    const plan = await mountPlan()
    const [x, z] = quarter[0]!
    await pointer('pointerdown', gripAt(plan, x, z), x, z)
    await pointer('pointermove', dom, 8, 2)
    // The dots stay as many while it is in hand.
    expect(drawn(plan, '[data-plan-point="held"]')).toBe(1)
    expect(drawn(plan, '[data-plan-point="point"]')).toBe(3)
    await pointer('pointerup', dom, 8, 2)
    expect(steps()).toBe(1)
    const ring = saved()
    expect(ring).toHaveLength(quarter.length)
    const start = ring.findIndex(([a, b]) => a === 8 && b === 2)
    expect(start).toBeGreaterThanOrEqual(0)
    // No spike: its neighbour on the curve is about as near as it was.
    const gap = (a: number[], b: number[]) => Math.hypot(a[0]! - b[0]!, a[1]! - b[1]!)
    const beside = [start + 1, start - 1 + ring.length].map((i) =>
      gap(ring[start]!, ring[i % ring.length]!),
    )
    expect(Math.min(...beside)).toBeLessThan(0.35)
    await act(async () => useScene.temporal.getState().undo())
    expect(saved()).toEqual(quarter)
  })

  for (const [kind, ring] of [
    ['opening', quarter],
    ['opening', round],
    ['lawn', round],
  ] as const)
    test(`${kind} of ${ring.length} points: a corner there and back is the outline it was`, async () => {
      const { saved } = take(kind, ring)
      const [x, z] = ring[0]!
      const plan = await mountPlan()
      await pointer('pointerdown', gripAt(plan, x, z), x, z)
      await pointer('pointermove', dom, 8, 2)
      await pointer('pointerup', dom, 8, 2)
      expect(drawn(plan, '[data-plan-point="point"]')).toBe(4)
      await pointer('pointerdown', gripAt(plan, 8, 2), 8, 2)
      await pointer('pointermove', dom, x, z)
      await pointer('pointerup', dom, x, z)
      expect(steps()).toBe(2)
      near(saved(), ring)
    })

  test('a notch and a chamfer of centimetres keep every corner', async () => {
    const { saved } = take('lawn', [
      [1, 1],
      [2.97, 1],
      [3, 1.03],
      [3, 4],
      [2, 4],
      [2, 3.96],
      [1.96, 3.96],
      [1.96, 4],
      [1, 4],
    ])
    const plan = await mountPlan()
    expect(drawn(plan, '[data-plan-point="point"]')).toBe(9)
    await pointer('pointerdown', gripAt(plan, 1, 1), 1, 1)
    await pointer('pointermove', dom, 0.5, 0.5)
    await pointer('pointerup', dom, 0.5, 0.5)
    expect(saved()).toHaveLength(9)
    for (const point of [
      [2.97, 1],
      [3, 1.03],
      [2, 3.96],
      [1.96, 3.96],
    ])
      expect(saved()).toContainEqual(point as [number, number])
  })

  test('there and back holds where the release stores the list from another point on', async () => {
    const { saved } = take('opening', round)
    const plan = await mountPlan()
    for (const [from, to] of [
      [round[16]!, [2.5, 3.5]],
      [[2.5, 3.5], round[16]!],
    ] as const) {
      await pointer('pointerdown', gripAt(plan, from[0]!, from[1]!), from[0]!, from[1]!)
      await pointer('pointermove', dom, to[0]!, to[1]!)
      await pointer('pointerup', dom, to[0]!, to[1]!)
      expect(saved().some((p) => Math.hypot(p[0] - to[0]!, p[1] - to[1]!) < 1e-3)).toBe(true)
    }
    expect(steps()).toBe(2)
    near(saved(), round)
    near(round, saved())
  })

  test('the arrow of a curve moves the whole of it', async () => {
    const { saved } = take('lawn', round)
    const plan = await mountPlan()
    const [x, z] = at(2, Math.PI / 4)
    const grip = sideGripAt(plan, x, z)
    await pointer('pointerdown', grip, x, z)
    await pointer('pointermove', dom, x + 1, z + 1)
    await pointer('pointerup', dom, x + 1, z + 1)
    const moved = saved().filter(
      (p, i) => Math.hypot(p[0] - round[i]![0], p[1] - round[i]![1]) > 0.5,
    )
    expect(moved.length).toBeGreaterThanOrEqual(9)
    expect(saved()).toHaveLength(round.length)
    expect(steps()).toBe(1)
  })

  test('one corner less leaves a straight side for the curves it ended', async () => {
    const { saved } = take('lawn', round)
    const plan = await mountPlan()
    const [x, z] = round[0]!
    await act(
      async () =>
        void gripAt(plan, x, z)!.dispatchEvent(
          new dom.MouseEvent('dblclick', { bubbles: true }) as never,
        ),
    )
    expect(saved()).toHaveLength(17)
    expect(steps()).toBe(1)
  })

  test('refused, the whole outline is red, its curves too', async () => {
    const { saved } = take('opening', quarter)
    const plan = await mountPlan()
    const [x, z] = quarter[0]!
    await pointer('pointerdown', gripAt(plan, x, z), x, z)
    await pointer('pointermove', dom, 2, 3.2)
    const red = plan.querySelector('[data-refused-outline]')?.getAttribute('points')
    expect(red?.split(' ')).toHaveLength(quarter.length)
    await pointer('pointerup', dom, 2, 3.2)
    expect(saved()).toEqual(quarter)
    expect(steps()).toBe(0)
  })

  test('in 2D what is pressed in the middle of a dot stays, so a double-click arrives', async () => {
    take('opening', rect(1, 1, 3, 4))
    const plan = await mountPlan()
    // As a browser picks it: the topmost thing there that takes the pointer.
    const hit = [...plan.querySelectorAll('[data-floorplan-handle-layer] circle')]
      .filter(
        (circle) =>
          circle.getAttribute('cx') === '3' &&
          circle.getAttribute('cy') === '4' &&
          !circle.closest('[pointer-events="none"]'),
      )
      .at(-1)!
    await pointer('pointerdown', hit, 3, 4)
    expect(plan.contains(hit)).toBe(true)
    await pointer('pointerup', hit, 3, 4)
    expect(plan.contains(hit)).toBe(true)
  })
})
