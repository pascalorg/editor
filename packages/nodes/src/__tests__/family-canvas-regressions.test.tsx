import { afterEach, expect, jest, spyOn, test } from 'bun:test'
import {
  type AnyNode,
  BuildingNode,
  createDefaultGuttersForSegment,
  createSceneApi,
  createTerrainField,
  emitter,
  encodeTerrainField,
  evaluateSurface,
  FenceNode,
  type GridEvent,
  getRoofSegmentSurfaceY,
  groundHeightAt,
  LawnNode,
  LevelNode,
  nodeRegistry,
  PlantingNode,
  placementNeeds,
  quantize,
  RoofNode,
  RoofSegmentNode,
  resolveTreeGround,
  roofSurfaceFeatureAt,
  SiteNode,
  SlabNode,
  sceneRegistry,
  spatialGridManager,
  terrainFieldOf,
  useScene,
  WallNode,
  worldPoses,
} from '@pascal-app/core'
import {
  DrawingFamilyTool,
  EDITOR_GRID_INPUT_NAME,
  Grid,
  getMovingNode,
  getPlacementSurface,
  PlacementFamilyTool,
  RegistryToolProvider,
  selectWallDrawVariant,
  useDrawingFamilyPreview,
  useEditor,
  useKeyboard,
  usePlacementPreview,
} from '@pascal-app/editor'
import { getLevelPresentationY, NodeChildren, NodeRenderer, useViewer } from '@pascal-app/viewer'
import { _roots, createRoot, type RootState, useThree } from '@react-three/fiber'
import { act } from '@react-three/test-renderer'
import { Window } from 'happy-dom'
import { createRoot as createDomRoot } from 'react-dom/client'
import {
  Box3,
  BufferAttribute,
  BufferGeometry,
  DoubleSide,
  Group,
  Mesh,
  MeshBasicMaterial,
  PerspectiveCamera,
  PlaneGeometry,
  Raycaster,
  Vector2,
  Vector3,
  type WebGLRenderer,
} from 'three'
import { PlanStroke } from '../../../editor/src/components/tools/families/stroke-tool'
import { builtinPlugin } from '../index'
import { useLawnAuthoring } from '../lawn/brush'
import { buildTerrainMesh } from '../site/terrain-geometry'
import TreeGroundSystem from '../tree/system'
import { installMountedScene, mount, mountCompiled, SceneSystems, settle } from './harness'
import { siteFor } from './terrain-kinds'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})
installMountedScene()
type Point = [number, number, number]
async function canvasTool(
  kind: string,
  terrain: boolean | 'mound' = false,
  distant = false,
  moving = false,
  start: Point = [2, 0, 1],
) {
  const field = createTerrainField({ origin: [0, -10], spacing: 1, cols: 31, rows: 21 })
  for (let row = 0; row < field.rows; row++)
    for (let col = 0; col < field.cols; col++)
      field.heights[row * field.cols + col] = quantize(
        field,
        terrain === 'mound'
          ? 5 * Math.exp(-((col - 15) ** 2 + (row - 10) ** 2) / 18)
          : Math.min(8, Math.max(0, (col - 10) * 0.8)),
      )
  const site = SiteNode.parse({
    terrain: terrain ? encodeTerrainField(field) : undefined,
    ...siteFor(kind),
  })
  const building = BuildingNode.parse({
    parentId: site.id,
    position: distant ? [100.2, 0, 50.2] : [0, 0, 0],
    rotation: [0, distant ? Math.PI / 4 : 0, 0],
  })
  const level = LevelNode.parse({ parentId: building.id, level: 1, baseElevation: 3 })
  const groundLevel = LevelNode.parse({ parentId: building.id, level: 0 })
  site.children = [building.id]
  building.children = [groundLevel.id, level.id]
  useScene
    .getState()
    .setScene(Object.fromEntries([site, building, groundLevel, level].map((n) => [n.id, n])), [
      site.id,
    ])
  useEditor.setState({
    mode: 'build',
    tool: kind === 'post' ? 'column' : kind,
    phase: 'structure',
    viewLayouts: {},
    toolDefaults: kind === 'post' ? { column: { role: 'post' } } : {},
    selectedItem: nodeRegistry.get('item')!.defaults().asset as never,
  })
  useEditor.getState().setViewMode('3d')
  for (const context of ['item', 'structural', 'polygon'] as const)
    useEditor.getState().setSnappingMode(context, 'off')
  useEditor.getState().setContinuation('point', 'repeat')
  if (kind === 'wall') selectWallDrawVariant('walls')
  useViewer.setState({
    cameraDragging: false,
    levelMode: 'stacked',
    selection: { buildingId: building.id, levelId: level.id, selectedIds: [], zoneId: null },
  })
  const definition = nodeRegistry.get(kind)
  const moveParent =
    definition?.floorplanScope === 'site' && !definition.placement?.family ? site.id : level.id
  const moved =
    moving && definition
      ? (definition.schema.parse({
          ...definition.defaults(),
          parentId: moveParent,
          position: start,
        }) as AnyNode)
      : null
  if (moved) {
    useScene.getState().createNodes([{ node: moved, parentId: moveParent }])
    useEditor.setState({ tool: null, placementDragMode: true })
    useEditor.getState().setMovingNode(moved)
  }
  const levelObject = new Group()
  levelObject.position.y = getLevelPresentationY(level.id, useScene.getState().nodes, 'stacked')
  levelObject.updateMatrixWorld()
  sceneRegistry.nodes.set(level.id, levelObject)
  const originalCanvas = Object.getOwnPropertyDescriptor(globalThis, 'HTMLCanvasElement')
  class Canvas extends EventTarget {
    getBoundingClientRect() {
      return { left: 0, top: 0, width: 1000, height: 1000 }
    }
  }
  Object.defineProperty(globalThis, 'HTMLCanvasElement', { configurable: true, value: Canvas })
  const canvas = new Canvas() as unknown as HTMLCanvasElement
  const camera = new PerspectiveCamera(60, 1, 0.1, 1000)
  camera.position.set(0, terrain ? 3 : 20, 0)
  camera.lookAt(10, 2, 0)
  camera.updateMatrixWorld()
  let state: RootState
  function Capture() {
    state = useThree()
    useKeyboard()
    return null
  }
  const root = createRoot(canvas)
  await root.configure({
    gl: {
      domElement: canvas,
      render() {},
      setSize() {},
      setPixelRatio() {},
      xr: { isPresenting: false },
    } as unknown as WebGLRenderer,
    camera,
    frameloop: 'never',
    dpr: 1,
    size: { width: 1000, height: 1000, left: 0, top: 0 },
  })
  const family = nodeRegistry.get(kind)?.placement?.family
  const drawing = family === 'draw-area' || family === 'draw-along-path'
  if (kind === 'lawn') {
    useLawnAuthoring.setState({ mode: 'area' })
  }
  await act(async () =>
    root.render(
      <>
        <Capture />
        <Grid />
        {['lawn', 'wall', 'fence'].includes(kind) ? (
          <RegistryToolProvider
            value={{
              sceneApi: createSceneApi(useScene),
              activeLevelId: level.id,
              isCameraDragging: () => useViewer.getState().cameraDragging,
              selectNode() {},
              unit: 'metric',
            }}
          >
            <DrawingFamilyTool />
          </RegistryToolProvider>
        ) : drawing ? (
          <DrawingFamilyTool />
        ) : (
          <PlacementFamilyTool />
        )}
      </>,
    ),
  )
  const frame = () =>
    act(async () => {
      for (const subscriber of state.internal.subscribers) subscriber.ref.current(state, 0.016)
    })
  const send = async (type: string, at: Point, extra = {}) => {
    const p = new Vector3(...at).project(camera)
    const event = Object.assign(new Event(type, { cancelable: true }), {
      clientX: (p.x + 1) * 500,
      clientY: (1 - p.y) * 500,
      button: 0,
      buttons: 0,
      detail: 1,
      altKey: true,
      ...extra,
    })
    await act(async () => {
      // On a page the window hears of it first; what is dragged is held by a press already.
      if (type === 'pointerdown' && !moving) window.dispatchEvent(new Event(type))
      canvas.dispatchEvent(event)
    })
    await frame()
    return event
  }
  const click = async (at: Point, extra = {}) => {
    await send('pointerdown', at, extra)
    await send('pointerup', at, extra)
    return send('click', at, extra)
  }
  cleanups.push(async () => {
    await act(async () => root.render(null))
    _roots.delete(canvas)
    if (originalCanvas) Object.defineProperty(globalThis, 'HTMLCanvasElement', originalCanvas)
    else Reflect.deleteProperty(globalThis, 'HTMLCanvasElement')
  })
  await frame()
  return {
    send,
    canvas,
    click,
    frame,
    camera,
    level,
    moved,
    levelObject,
    site,
    grid: () => state.scene.getObjectByName(EDITOR_GRID_INPUT_NAME)!,
    ghost: () => state.scene.getObjectByName('placement-preview'),
    drawingFrame: () =>
      state.scene.children.find((object) => object instanceof Group && !object.matrixAutoUpdate),
    /** Where the shell of what is being drawn stands. */
    drawingGhost: () => {
      let at: Vector3 | null = null
      state.scene.updateMatrixWorld()
      state.scene.traverse((object) => {
        if (
          object instanceof Mesh &&
          object.geometry.type === 'BufferGeometry' &&
          object.renderOrder
        )
          at ??= object.getWorldPosition(new Vector3())
      })
      return at as Vector3 | null
    },
    count: () => useScene.document.byKind(kind === 'post' ? 'column' : kind).length,
  }
}
for (const kind of ['tree', 'rock', 'hedge', 'planting', 'lawn']) {
  for (const levelMode of ['stacked', 'exploded'] as const)
    test(`native ${kind}: ${levelMode} uphill landing remains reachable after lower hover`, async () => {
      const c = await canvasTool(kind, true)
      await act(async () => useViewer.setState({ levelMode }))
      c.levelObject.position.y = getLevelPresentationY(
        c.level.id,
        useScene.getState().nodes,
        levelMode,
      )
      c.levelObject.updateMatrixWorld()
      await c.frame()
      await c.send('pointermove', [12, 1.6, 1])
      expect(getPlacementSurface()!.point.y).toBeCloseTo(1.6, 4)
      await c.send('pointermove', [16, 4.8, -1])
      const point = getPlacementSurface()!.point
      expect(point.x).toBeCloseTo(16, 4)
      expect(point.y).toBeCloseTo(4.8, 4)
      expect(point.z).toBeCloseTo(-1, 4)
      await c.click([16, 4.8, -1])
      if (kind === 'hedge' || kind === 'planting' || kind === 'lawn')
        expect(useDrawingFamilyPreview.getState().preview!.points[0]![0]).toBeCloseTo(16, 4)
      else expect(c.count()).toBe(1)
    })
  for (const reason of ['sky', 'leave', 'camera', 'space', 'view', 'presentation'])
    test(`native ${kind}: ${reason} clears target and lattice`, async () => {
      const c = await canvasTool(kind)
      const at: Point = [12, groundHeightAt(c.site, useScene.getState().nodes, 12, 1), 1]
      await c.send('pointermove', at)
      expect(getPlacementSurface()).not.toBeNull()
      if (reason === 'sky') {
        c.camera.lookAt(12, 30, 1)
        c.camera.updateMatrixWorld()
        await c.send('pointermove', [12, 30, 1])
      }
      if (reason === 'leave') await c.send('pointerleave', at)
      if (reason === 'camera') {
        await act(async () => useViewer.setState({ cameraDragging: true }))
        await c.send('pointermove', at)
      }
      if (reason === 'space')
        await act(async () => {
          window.dispatchEvent(Object.assign(new Event('keydown'), { code: 'Space', key: ' ' }))
        })
      if (reason === 'presentation')
        await act(async () => useViewer.setState({ levelMode: 'exploded' }))
      if (reason === 'view') await act(async () => useEditor.getState().setViewMode('2d'))
      await c.frame()
      expect(getPlacementSurface()).toBeNull()
      expect(c.grid().visible).toBe(false)
      if (kind === 'hedge' || kind === 'planting' || kind === 'lawn')
        expect(useDrawingFamilyPreview.getState().preview?.cursor ?? null).toBeNull()
      else expect(usePlacementPreview.getState().node).toBeNull()
    })
  for (const press of ['travel', 'camera', 'shift', 'shift-release', 'sky'])
    test(`native ${kind}: ${press} press never places on release`, async () => {
      const c = await canvasTool(kind)
      const at: Point = [12, -0.05, 1]
      await c.send('pointermove', at)
      if (press === 'camera') await act(async () => useViewer.setState({ cameraDragging: true }))
      await c.send('pointerdown', at, { shiftKey: press.startsWith('shift') })
      if (press === 'sky') {
        c.camera.lookAt(12, 30, 1)
        c.camera.updateMatrixWorld()
      }
      if (press === 'travel') {
        await c.send('pointermove', [15, -0.05, 1], { buttons: 1 })
        await c.send('pointermove', at, { buttons: 1 })
      }
      await act(async () => useViewer.setState({ cameraDragging: false }))
      await c.send('pointerup', at)
      const event = await c.send('click', press === 'sky' ? [12, 30, 1] : at, {
        shiftKey: press === 'shift',
      })
      expect(c.count()).toBe(0)
      expect(useDrawingFamilyPreview.getState().preview?.points.length ?? 0).toBe(0)
      expect(event.defaultPrevented).toBe(true)
    })
  test(`native ${kind}: distant Site lattice follows whole cells on Site axes`, async () => {
    const c = await canvasTool(kind, false, true)
    await c.send('pointermove', [200.3, -0.05, 100.3])
    const grid = c.grid()
    expect(new Vector3(1, 0, 0).applyQuaternion(grid.quaternion).toArray()).toEqual([1, 0, 0])
    const cursor = new Vector3(200.3, -0.05, 100.3)
      .sub(grid.position)
      .applyQuaternion(grid.quaternion.clone().invert())
    expect(Math.hypot(cursor.x, cursor.y)).toBeLessThan(2)
    expect(grid.position.x).toBeCloseTo(Math.round(grid.position.x), 6)
    expect(grid.position.z).toBeCloseTo(Math.round(grid.position.z), 6)
  })
}
// Drawn corner by corner. A roof takes a rectangle, a room or a curved wall instead
// (`roof/roof-drawing.test.ts`); its landing in the canvas is tested below.
const drawnByPoints = builtinPlugin.nodes.filter(
  (d) =>
    (d.placement?.family === 'draw-area' || d.placement?.family === 'draw-along-path') &&
    d.kind !== 'roof',
)
/** Clicks a kind can be drawn through: a ramp takes no corner, and a break is done by its second. */
const clicksOf = (kind: string): [number, number][] => {
  const clicks: [number, number][] = [
    [4, 1],
    [8, 1],
    [8, 5],
  ]
  if (kind === 'ramp') clicks[2] = [12, 1]
  return clicks
}
for (const { kind, floorplanScope } of drawnByPoints.filter((d) => d.kind !== 'terrain-break'))
  test(`native ${kind}: drifting double-click finishes without a fourth corner`, async () => {
    const c = await canvasTool(kind)
    const y = floorplanScope === 'site' ? -0.05 : c.levelObject.position.y
    const clicks = clicksOf(kind)
    for (const [x, z] of clicks) await c.click([x, y, z])
    const [x, z] = clicks.at(-1)!
    const before = useDrawingFamilyPreview.getState().preview?.points.map((p) => [...p]) ?? []
    const count = c.count()
    await c.click([x + 0.06, y, z], { detail: 2 })
    await c.send('dblclick', [x + 0.06, y, z], { detail: 2 })
    const nodes = useScene.document.byKind(kind)
    expect(nodes.length).toBeGreaterThan(0)
    if (['hedge', 'planting', 'lawn', 'slab', 'ceiling'].includes(kind)) {
      const node = nodes.at(-1)! as AnyNode & {
        path?: number[][]
        outline?: number[][]
        polygon?: number[][]
      }
      expect(node.path ?? node.outline ?? node.polygon).toHaveLength(3)
    } else expect(c.count()).toBe(kind === 'ramp' ? count + 1 : count)
    expect(before.length).toBeGreaterThan(0)
    expect(useDrawingFamilyPreview.getState().preview?.points.length ?? 0).toBe(0)
  })
for (const { kind } of drawnByPoints.filter((d) => d.placement?.family === 'draw-area'))
  test(`native ${kind}: an outline closes on its first corner, shown closed before the click`, async () => {
    const c = await canvasTool(kind)
    const y = ['planting', 'lawn'].includes(kind) ? -0.05 : c.levelObject.position.y
    const corners: Point[] = [
      [4, y, 1],
      [8, y, 1],
      [8, y, 5],
      [4, y, 5],
    ]
    for (const corner of corners) await c.click(corner)
    await c.send('pointermove', [4.5, y, 1.5])
    await c.send('pointermove', corners[0]!)
    const outline = (node: AnyNode) =>
      (node as { outline?: number[][] }).outline ?? (node as { polygon?: number[][] }).polygon
    expect(useDrawingFamilyPreview.getState().preview).toMatchObject({ valid: true })
    expect(outline(useDrawingFamilyPreview.getState().preview!.nodes[0]!)).toHaveLength(4)
    await c.click(corners[0]!)
    expect(outline(useScene.document.byKind(kind).at(-1)!)).toHaveLength(4)
    expect(useDrawingFamilyPreview.getState().preview?.points.length ?? 0).toBe(0)
  })

test('native lawn: an outline that crosses itself is refused and the scene keeps drawing', async () => {
  const c = await canvasTool('lawn')
  for (const [x, z] of [
    [4, 1],
    [8, 5],
    [8, 1],
  ])
    await c.click([x!, -0.05, z!])
  await c.send('pointermove', [4, -0.05, 4])
  expect(useDrawingFamilyPreview.getState().preview).toMatchObject({ valid: false })
  await c.send('pointermove', [6, -0.05, 0])
  expect(useDrawingFamilyPreview.getState().preview).toMatchObject({ valid: true })
})
for (const kind of [
  'column',
  'post',
  'spawn',
  'elevator',
  'block',
  'element',
  'shelf',
  'item',
  'procedural-item',
  'robot',
  'hvac-equipment',
  'duct-terminal',
  'pipe-trap',
  'tree',
  'rock',
])
  for (const mode of ['stacked', 'exploded'] as const)
    test(`native ${kind}: ${mode} preview matches committed renderer without authoring the gap`, async () => {
      const c = await canvasTool(kind)
      await act(async () => useViewer.setState({ levelMode: mode }))
      const y = getLevelPresentationY(c.level.id, useScene.getState().nodes, mode)
      c.levelObject.position.y = y
      c.levelObject.updateMatrixWorld()
      c.camera.position.set(0, 30, 0)
      c.camera.lookAt(10, y, 0)
      c.camera.updateMatrixWorld()
      await c.frame()
      const onSite =
        nodeRegistry
          .get(kind)
          ?.capabilities.hostable?.parents?.every((parent) => parent === 'site') === true
      const landingY = onSite ? groundHeightAt(c.site, useScene.getState().nodes, 5, 1) : y
      await c.send('pointermove', [5, landingY, 1])
      const ghostY = c.ghost()!.position.y
      const levelChild = usePlacementPreview.getState().node!.parentId === c.level.id
      expect(ghostY).toBeCloseTo(
        // What stands in the building itself stands on its base, whatever storey is shown.
        !onSite && levelChild ? y : 0,
        5,
      )
      await c.click([5, landingY, 1])
      const node = useScene.document.byKind(kind === 'post' ? 'column' : kind).at(-1)!
      const committed = await mount(
        <>
          <group position={[0, node.parentId === c.level.id ? y : 0, 0]}>
            <NodeRenderer nodeId={node.id} />
          </group>
          <SceneSystems />
        </>,
      )
      const object = sceneRegistry.nodes.get(node.id)!
      expect(object.getWorldPosition(new Vector3()).y).toBeCloseTo(ghostY, 5)
      if ('position' in node) expect(node.position[1]).toBeCloseTo(0, 5)
      await committed.unmount()
    })

test('native lawn plan: a press-and-drag brush stroke commits once, and a second finger abandons it', async () => {
  const c = await canvasTool('lawn')
  const lawn = LawnNode.parse({
    parentId: c.site.id,
    outline: [
      [0, 0],
      [20, 0],
      [20, 10],
      [0, 10],
    ],
  })
  useScene.getState().createNodes([{ node: lawn, parentId: c.site.id }])
  useLawnAuthoring.setState({ mode: 'brush' })
  await act(async () => useEditor.getState().setViewMode('2d'))
  jest.useRealTimers()
  const dom = new Window()
  const globals = [
    'window',
    'document',
    'HTMLElement',
    'navigator',
    'DOMPoint',
    'IS_REACT_ACT_ENVIRONMENT',
  ] as const
  const saved = globals.map((key) => Object.getOwnPropertyDescriptor(globalThis, key))
  class PlanPoint {
    constructor(
      public x: number,
      public y: number,
    ) {}
    matrixTransform() {
      return this
    }
  }
  for (const key of globals)
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value:
        key === 'window'
          ? dom
          : key === 'DOMPoint'
            ? PlanPoint
            : key === 'IS_REACT_ACT_ENVIRONMENT'
              ? true
              : dom[key],
    })
  Object.assign(dom.SVGSVGElement.prototype, {
    createSVGPoint: () => new PlanPoint(0, 0),
  })
  Object.assign(dom.SVGElement.prototype, {
    getScreenCTM: () => ({ inverse: () => ({}) }),
  })
  const container = document.createElement('div')
  const root = createDomRoot(container)
  try {
    await act(async () =>
      root.render(
        <svg>
          <PlanStroke drawingType="floor-plan" kind="lawn" />
        </svg>,
      ),
    )
    const svg = container.querySelector('svg')!
    const pointer = (target: EventTarget, type: string, x: number, pointerId = 1) =>
      act(async () => {
        target.dispatchEvent(
          Object.assign(new dom.Event(type, { bubbles: true, cancelable: true }), {
            clientX: x,
            clientY: 2,
            pointerId,
            button: 0,
            buttons: 1,
          }) as unknown as Event,
        )
      })
    const strokes = () => (useScene.document.get(lawn.id) as LawnNode).strokes
    await pointer(svg, 'pointerdown', 4)
    await pointer(svg, 'pointermove', 6)
    await pointer(svg, 'pointermove', 8)
    expect(strokes()).toHaveLength(0)
    await pointer(dom, 'pointerup', 8)
    expect(strokes()).toHaveLength(1)
    expect(strokes()[0]!.points).toEqual([
      [4, 2],
      [8, 2],
    ])
    await pointer(svg, 'pointerdown', 4)
    await pointer(svg, 'pointermove', 6)
    await pointer(svg, 'pointerdown', 9, 2)
    await pointer(dom, 'pointerup', 6)
    expect(strokes()).toHaveLength(1)
  } finally {
    await act(async () => root.unmount())
    globals.forEach((key, index) => {
      const descriptor = saved[index]
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    })
    await dom.happyDOM.close()
    jest.useFakeTimers()
  }
})

for (const kind of builtinPlugin.nodes
  .filter((d) => {
    if (!d.placement || d.placement.family) return false
    const needs = placementNeeds(d.placement, d.defaults() as AnyNode)
    return needs.length > 0 && needs.every(({ facing }) => facing === 'slope')
  })
  .map((d) => d.kind))
  for (const mode of ['stacked', 'exploded'] as const)
    test(`native ${kind}: ${mode} roof preview matches committed renderer`, async () => {
      const c = await canvasTool(kind)
      await act(async () => useViewer.setState({ levelMode: mode }))
      const y = getLevelPresentationY(c.level.id, useScene.getState().nodes, mode)
      c.levelObject.position.y = y
      c.levelObject.updateMatrixWorld()
      const roof = RoofNode.parse({ parentId: c.level.id })
      const segment = RoofSegmentNode.parse({
        parentId: roof.id,
        width: 12,
        depth: 10,
        roofType: 'gable',
        pitch: 30,
        wallHeight: 3,
      })
      await act(async () =>
        useScene
          .getState()
          .createNodes([roof, segment].map((node) => ({ node, parentId: node.parentId! }))),
      )
      if (kind === 'downspout') {
        await act(async () =>
          useScene.getState().createNodes(
            createDefaultGuttersForSegment(segment).map((node) => ({
              node,
              parentId: segment.id,
            })),
          ),
        )
      }
      const local: Point = [1, getRoofSegmentSurfaceY(segment, 1, 1), 1]
      const normal = evaluateSurface(segment, roofSurfaceFeatureAt(segment, local)!, 1, 1).axes[1]
      const surface = new Mesh(
        new PlaneGeometry(40, 40),
        new MeshBasicMaterial({ side: DoubleSide }),
      )
      surface.position.set(local[0], local[1] + y, local[2])
      surface.quaternion.setFromUnitVectors(new Vector3(0, 0, 1), new Vector3(...normal))
      surface.updateMatrixWorld()
      sceneRegistry.nodes.set(roof.id, surface)
      sceneRegistry.byType.roof!.add(roof.id)
      const at: Point = [local[0], local[1] + y, local[2]]
      c.camera.position.set(0, 30, 12)
      c.camera.lookAt(...at)
      c.camera.updateMatrixWorld()
      await c.frame()
      await c.send('pointermove', at)
      await c.send('pointermove', at)
      expect(usePlacementPreview.getState().valid).toBe(true)
      const ghostY = c.ghost()!.position.y
      await c.click(at)
      const node = useScene.document.byKind(kind).at(-1)!
      expect(node).toBeDefined()
      const committed = await mount(
        <>
          <group position={[0, y, 0]}>
            <NodeRenderer nodeId={node.id} />
          </group>
          <SceneSystems />
        </>,
      )
      expect(sceneRegistry.nodes.get(node.id)!.getWorldPosition(new Vector3()).y).toBeCloseTo(
        ghostY,
        4,
      )
      await committed.unmount()
      surface.geometry.dispose()
      surface.material.dispose()
    })

for (const kind of ['door', 'window', 'fence-gate', 'fence-opening'])
  for (const mode of ['stacked', 'exploded'] as const)
    test(`native ${kind}: ${mode} opening preview matches committed renderer`, async () => {
      const c = await canvasTool(kind)
      await act(async () => useViewer.setState({ levelMode: mode }))
      const y = getLevelPresentationY(c.level.id, useScene.getState().nodes, mode)
      c.levelObject.position.y = y
      c.levelObject.updateMatrixWorld()
      const host = kind.startsWith('fence-')
        ? FenceNode.parse({ parentId: c.level.id, start: [-4, 0], end: [4, 0], height: 3 })
        : WallNode.parse({ parentId: c.level.id, start: [-4, 0], end: [4, 0], height: 3 })
      await act(async () => useScene.getState().createNode(host, c.level.id))
      const surface = new Mesh(new PlaneGeometry(8, 3), new MeshBasicMaterial({ side: DoubleSide }))
      surface.position.set(0, y + 1.5, 0.1)
      surface.updateMatrixWorld()
      sceneRegistry.nodes.set(host.id, surface)
      sceneRegistry.byType[host.type]!.add(host.id)
      // Fence meshes deliver NodeEvents; the architectural Grid query has no fence plane.
      const hit = (event: Event) => {
        const e = event as MouseEvent
        const ray = new Raycaster()
        ray.setFromCamera(new Vector2(e.clientX / 500 - 1, 1 - e.clientY / 500), c.camera)
        const result = ray.intersectObject(surface)[0]
        if (result)
          emitter.emit(e.type === 'click' ? 'node:click' : 'node:move', {
            node: host,
            position: result.point.toArray(),
            localPosition: result.point.toArray(),
            normal: [0, 0, 1],
            object: surface,
            nativeEvent: { nativeEvent: e, ray: ray.ray },
            stopPropagation() {},
          } as never)
      }
      if (host.type === 'fence') {
        c.canvas.addEventListener('pointermove', hit)
        c.canvas.addEventListener('click', hit)
      }
      const at: Point = [0, y + 1, 0.1]
      c.camera.position.set(0, y + 1, 10)
      c.camera.lookAt(...at)
      c.camera.updateMatrixWorld()
      await c.frame()
      await c.send('pointermove', at)
      expect(usePlacementPreview.getState().valid).toBe(true)
      const ghostY = c.ghost()!.position.y
      await c.click(at)
      const node = useScene.document.byKind(kind).at(-1)!
      expect(node).toBeDefined()
      const committed = await mountCompiled(
        <>
          <group position={[0, y, 0]}>
            <NodeChildren ids={[node.id]} />
          </group>
          <SceneSystems />
        </>,
      )
      await settle(committed)
      expect(sceneRegistry.nodes.get(node.id)!.getWorldPosition(new Vector3()).y).toBeCloseTo(
        ghostY,
        4,
      )
      await committed.unmount()
      c.canvas.removeEventListener('pointermove', hit)
      c.canvas.removeEventListener('click', hit)
      surface.geometry.dispose()
      surface.material.dispose()
    })

for (const mode of ['stacked', 'exploded'] as const)
  test(`native roof: ${mode} rectangle lands where its ghost stood`, async () => {
    const c = await canvasTool('roof')
    await act(async () => useViewer.setState({ levelMode: mode }))
    const y = getLevelPresentationY(c.level.id, useScene.getState().nodes, mode)
    c.levelObject.position.y = y
    c.levelObject.updateMatrixWorld()
    await c.click([4, y, 1])
    await c.send('pointermove', [8, y, 5])
    await act(async () => {
      await import('../roof-segment/placement-preview')
    })
    await c.frame()
    const preview = useDrawingFamilyPreview.getState().preview!
    expect(preview.valid).toBe(true)
    const ghost = c.drawingGhost()!
    expect(ghost.x).toBeCloseTo(6, 4)
    expect(ghost.y).toBeCloseTo(y, 4)
    expect(ghost.z).toBeCloseTo(3, 4)
    await c.click([8, y, 5])
    const [roof] = useScene.document.byKind('roof') as RoofNode[]
    expect(roof!.position[0]).toBeCloseTo(6, 4)
    expect(roof!.position[1]).toBeCloseTo(0, 4)
    expect(roof!.position[2]).toBeCloseTo(3, 4)
    expect(roof!.parentId).toBe(c.level.id)
  })

for (const definition of drawnByPoints)
  for (const mode of ['stacked', 'exploded'] as const)
    test(`native ${definition.kind}: ${mode} drawing uses authored points and committed renderer`, async () => {
      const c = await canvasTool(definition.kind)
      await act(async () => useViewer.setState({ levelMode: mode }))
      const y = getLevelPresentationY(c.level.id, useScene.getState().nodes, mode)
      const authoredY = getLevelPresentationY(c.level.id, useScene.getState().nodes, 'stacked')
      c.levelObject.position.y = y
      c.levelObject.updateMatrixWorld()
      const onSite = definition.floorplanScope === 'site'
      const atY = onSite ? groundHeightAt(c.site, useScene.getState().nodes, 4, 1) : y
      // A break is done by its second click: that one comes last, as the others' double-click does.
      const single = definition.kind === 'terrain-break'
      const clicks = clicksOf(definition.kind).slice(0, single ? 1 : 3)
      for (const [x, z] of clicks) await c.click([x, atY, z])
      await c.send('pointermove', [7, atY, 6])
      const preview = useDrawingFamilyPreview.getState().preview!
      expect(preview.points.length).toBeGreaterThan(0)
      const expectedY = onSite
        ? -0.05
        : definition.kind === 'ceiling'
          ? 2.49
          : definition.floorplanScope === 'building'
            ? authoredY
            : 0
      for (const point of preview.points) expect(point[1]).toBeCloseTo(expectedY, 4)
      expect(c.drawingFrame()!.matrix.elements[13]).toBeCloseTo(
        onSite || definition.floorplanScope === 'building' ? 0 : y,
        4,
      )
      const [x, z] = clicks.at(-1)!
      await c.click([x + (single ? 4 : 0.06), atY, z], { detail: single ? 1 : 2 })
      const nodes = useScene.document.byKind(definition.kind)
      expect(nodes.length).toBeGreaterThan(0)
      const poses = worldPoses(useScene.getState().nodes, { explicitParents: true })
      for (const node of nodes) {
        const levelChild = node.parentId === c.level.id
        // A kind with no renderer or builder of its own is drawn by the compiler.
        const compiled = !definition.renderer && !definition.geometry
        const committed = await (compiled ? mountCompiled : mount)(
          <>
            <group position={[0, levelChild ? y : 0, 0]}>
              {compiled ? <NodeChildren ids={[node.id]} /> : <NodeRenderer nodeId={node.id} />}
            </group>
            <SceneSystems />
          </>,
        )
        if (compiled) await settle(committed)
        if (definition.extensions?.['pascal:viewer']?.family === null) {
          // Plan-only definitions deliberately have no committed 3D object.
          expect(sceneRegistry.nodes.get(node.id)).toBeUndefined()
        } else
          expect(sceneRegistry.nodes.get(node.id)!.getWorldPosition(new Vector3()).y).toBeCloseTo(
            poses.pose(node.id)!.position[1] + (levelChild ? y - authoredY : 0),
            4,
          )
        await committed.unmount()
      }
    })

for (const kind of ['wall', 'fence'])
  test(`native ${kind}: raised slab draft stays beneath a pitched-camera cursor`, async () => {
    const c = await canvasTool(kind)
    const slab = SlabNode.parse({
      parentId: c.level.id,
      elevation: 1,
      polygon: [
        [-20, -20],
        [20, -20],
        [20, 20],
        [-20, 20],
      ],
    })
    await act(async () => {
      useScene.getState().createNodes([{ node: slab, parentId: c.level.id }])
      spatialGridManager.handleNodeCreated(slab, c.level.id)
    })
    const top = c.levelObject.position.y + 1
    c.camera.position.set(0, top + 8, 12)
    c.camera.lookAt(0, top, 0)
    c.camera.updateMatrixWorld()
    const start: Point = [2, top, 1]
    const end: Point = [6, top, 1]
    await c.send('pointermove', start)
    await c.send('pointermove', start)
    expect(getPlacementSurface()!.point.y).toBeCloseTo(top)
    await c.click(start)
    const events: GridEvent[] = []
    const receive = (event: GridEvent) => events.push(event)
    emitter.on('grid:move', receive)
    try {
      await c.send('pointermove', end)
      expect(events.at(-1)!.position[0]).toBeCloseTo(end[0])
      expect(events.at(-1)!.position[1]).toBeCloseTo(end[1])
      expect(events.at(-1)!.position[2]).toBeCloseTo(end[2])
      const cursor = useDrawingFamilyPreview.getState().preview?.cursor
      expect(cursor![0]).toBeCloseTo(end[0])
      expect(cursor![2]).toBeCloseTo(end[2])
      await c.click(end)
      const created = useScene.document.byKind(kind)[0] as WallNode | FenceNode
      expect(created.end[0]).toBeCloseTo(end[0])
      expect(created.end[1]).toBeCloseTo(end[2])
    } finally {
      emitter.off('grid:move', receive)
    }
  })

for (const modifier of ['ctrlKey', 'metaKey'])
  test(`native pipe-fitting: ${modifier} riser movement commits on grid click`, async () => {
    const c = await canvasTool('pipe-fitting', false, false, true)
    await c.send('pointermove', [2, 3, 1], { [modifier]: true, clientY: 500 })
    await c.send('pointermove', [2, 3, 1], { [modifier]: true, clientY: 400 })
    await act(async () => jest.advanceTimersByTime(200))
    await c.click([2, 3, 1], { [modifier]: true, clientY: 400 })
    const node = useScene.document.get(c.moved!.id)!
    expect(node.position).toEqual([2, 1, 1])
    expect(getMovingNode()).toBeNull()
  })

for (const kind of ['tree', 'hedge', 'spawn'])
  for (const key of ['Control', 'Meta'])
    test(`native ${kind}: ${key} grid-step tap preserves preview and lattice`, async () => {
      const c = await canvasTool(kind, false, false, kind === 'spawn')
      const at: Point = [12, -0.05, 1]
      await c.send('pointermove', at)
      const before = useEditor.getState().gridSnapStep
      const modifier = key === 'Control' ? 'ctrlKey' : 'metaKey'
      await act(async () =>
        window.dispatchEvent(Object.assign(new Event('keydown'), { key, [modifier]: true })),
      )
      await c.frame()
      expect(getPlacementSurface()).not.toBeNull()
      expect(c.grid().visible).toBe(true)
      await c.send('pointermove', at, { [modifier]: true })
      expect(getPlacementSurface()).not.toBeNull()
      expect(c.grid().visible).toBe(true)
      await act(async () => window.dispatchEvent(Object.assign(new Event('keyup'), { key })))
      await c.frame()
      expect(useEditor.getState().gridSnapStep).not.toBe(before)
      expect(getPlacementSurface()).not.toBeNull()
      expect(c.grid().visible).toBe(true)
      if (kind !== 'hedge') expect(usePlacementPreview.getState().node).not.toBeNull()
      else expect(useDrawingFamilyPreview.getState().preview!.cursor).not.toBeNull()
    })

for (const kind of ['slab', 'beam'])
  test(`native ${kind}: drawing ignores cut-away walls and hidden upper roofs without surface raycasts`, async () => {
    const c = await canvasTool(kind)
    const y = c.levelObject.position.y
    const wall = WallNode.parse({ parentId: c.level.id, start: [0, 0], end: [10, 0] })
    const visibleWall = WallNode.parse({ parentId: c.level.id, start: [0, 2], end: [10, 2] })
    const roof = RoofNode.parse({ parentId: c.level.id, visible: false })
    await act(async () =>
      useScene
        .getState()
        .createNodes([wall, roof, visibleWall].map((node) => ({ node, parentId: c.level.id }))),
    )
    for (const node of [wall, roof, visibleWall]) {
      const mesh = new Mesh(
        new PlaneGeometry(100, 100).rotateX(-Math.PI / 2),
        new MeshBasicMaterial({ side: DoubleSide }),
      )
      mesh.position.y = 6
      mesh.userData.wallHidden = node === wall
      mesh.visible = node === visibleWall
      mesh.updateMatrixWorld()
      sceneRegistry.nodes.set(node.id, mesh)
      sceneRegistry.byType[node.type]!.add(node.id)
    }
    const raycast = spyOn(Raycaster.prototype, 'intersectObject')
    const events: GridEvent[] = []
    const receive = (event: GridEvent) => events.push(event)
    emitter.on('grid:move', receive)
    try {
      await c.send('pointermove', [2, y, 1])
      await c.click([2, y, 1])
      await c.send('pointermove', [6, y, 1])
      expect(raycast).not.toHaveBeenCalled()
      expect(
        events.every((event) => !event.surfaceHit && Math.abs(event.position[1] - y) < 1e-6),
      ).toBe(true)
      const preview = useDrawingFamilyPreview.getState().preview!
      expect(preview.cursor![0]).toBeCloseTo(6)
      expect(preview.cursor![2]).toBeCloseTo(1)
    } finally {
      raycast.mockRestore()
      emitter.off('grid:move', receive)
    }
  })

for (const hidden of ['authored', 'root', 'ancestor', 'cut-away'])
  test(`native box-vent: first hover filters ${hidden} surfaces`, async () => {
    const c = await canvasTool('roof-vent')
    const roof = RoofNode.parse({ parentId: c.level.id, visible: hidden !== 'authored' })
    await act(async () => useScene.getState().createNodes([{ node: roof, parentId: c.level.id }]))
    const mesh = new Mesh(
      new PlaneGeometry(100, 100).rotateX(-Math.PI / 2),
      new MeshBasicMaterial({ side: DoubleSide }),
    )
    mesh.position.y = 6
    mesh.visible = hidden !== 'root'
    mesh.userData.wallHidden = hidden === 'cut-away'
    const parent = new Group()
    parent.visible = hidden !== 'ancestor'
    parent.add(mesh)
    parent.updateMatrixWorld()
    sceneRegistry.nodes.set(roof.id, mesh)
    sceneRegistry.byType.roof!.add(roof.id)
    const events: GridEvent[] = []
    const receive = (event: GridEvent) => events.push(event)
    emitter.on('grid:move', receive)
    try {
      await c.send('pointermove', [2, 3, 1])
      expect(events).toHaveLength(1)
      expect(events[0]!.surfaceHit).toBeUndefined()
      expect(events[0]!.position[1]).toBeCloseTo(c.levelObject.position.y)
      expect(usePlacementPreview.getState().valid).toBe(false)
    } finally {
      emitter.off('grid:move', receive)
    }
  })

for (const reason of ['leave', 'sky', 'orbit'])
  test(`native spawn: dragged release after ${reason} commits the last valid proposal`, async () => {
    const c = await canvasTool('spawn', false, false, true)
    await c.send('pointermove', [2, c.levelObject.position.y, 1], { buttons: 1 })
    const at: Point = [7, c.levelObject.position.y, 2]
    await c.send('pointermove', at, { buttons: 1 })
    const proposed = usePlacementPreview.getState().node!
    expect(proposed).not.toBeNull()
    expect(proposed.position).not.toEqual(c.moved!.position)
    if (reason === 'leave') await c.send('pointerleave', at, { buttons: 1 })
    if (reason === 'sky') {
      c.camera.lookAt(12, 30, 1)
      c.camera.updateMatrixWorld()
      await c.send('pointermove', [12, 30, 1], { buttons: 1 })
    }
    if (reason === 'orbit') {
      await act(async () => useViewer.setState({ cameraDragging: true }))
      await c.send('pointermove', at, { buttons: 2 })
      await act(async () => useViewer.setState({ cameraDragging: false }))
    }
    expect(usePlacementPreview.getState().node).toBeNull()
    expect(c.grid().visible).toBe(false)
    await act(async () =>
      window.dispatchEvent(
        Object.assign(new Event('pointerup'), { button: 0, buttons: 0, altKey: true }),
      ),
    )
    expect(useScene.document.get(c.moved!.id)!.position).toEqual(proposed.position)
    expect(getMovingNode()).toBeNull()
  })

for (const reason of ['sky', 'leave'])
  test(`native lawn: brush stroke survives ${reason} and commits on release`, async () => {
    const c = await canvasTool('lawn')
    const lawn = LawnNode.parse({
      parentId: c.site.id,
      outline: [
        [0, 0],
        [20, 0],
        [20, 10],
        [0, 10],
      ],
    })
    await act(async () => {
      useScene.getState().createNodes([{ node: lawn, parentId: c.site.id }])
      useLawnAuthoring.setState({ mode: 'brush' })
    })
    const at: Point = [5, -0.05, 2]
    await c.send('pointermove', at)
    await c.send('pointerdown', at, { pointerId: 1, buttons: 1 })
    await c.send('pointermove', [7, -0.05, 2], { pointerId: 1, buttons: 1 })
    if (reason === 'sky') {
      c.camera.lookAt(12, 30, 1)
      c.camera.updateMatrixWorld()
      await c.send('pointermove', [12, 30, 1], { pointerId: 1, buttons: 1 })
    } else await c.send('pointerleave', at, { pointerId: 1, buttons: 1 })
    await act(async () =>
      window.dispatchEvent(Object.assign(new Event('pointerup'), { pointerId: 1, button: 0 })),
    )
    const result = useScene.document.get(lawn.id) as LawnNode
    expect(result.strokes).toHaveLength(1)
    expect(result.strokes[0]!.points.length).toBeGreaterThan(1)
  })

for (const kind of ['tree', 'hedge', 'lawn'])
  test(`native ${kind}: camera and no-hit leave transitions do not churn preview stores`, async () => {
    const c = await canvasTool(kind)
    const at: Point = [12, -0.05, 1]
    await c.send('pointermove', at)
    const leave = jest.fn()
    let now = 0
    const clock = spyOn(performance, 'now').mockImplementation(() => now)
    const reads = spyOn(c.canvas, 'getBoundingClientRect')
    emitter.on('grid:leave', leave)
    let writes = 0
    const stops = [usePlacementPreview, useDrawingFamilyPreview].map((store) =>
      store.subscribe(() => writes++),
    )
    try {
      await act(async () => useViewer.setState({ cameraDragging: true }))
      const afterLeave = writes
      for (let i = 0; i < 12; i++) {
        now = i
        await act(async () => useViewer.setState({ inputDragging: i % 2 === 0 }))
        await c.send('pointermove', at, { buttons: 2 })
      }
      // The canvas query remains throttled while camera controls own the pointer.
      expect(reads).toHaveBeenCalledTimes(1)
      now = 100
      await c.send('pointermove', at, { buttons: 2 })
      expect(reads).toHaveBeenCalledTimes(2)
      expect(leave).toHaveBeenCalledTimes(1)
      expect(writes).toBe(afterLeave)
      await act(async () => useViewer.setState({ cameraDragging: false }))
      await c.send('pointermove', at)
      expect(c.grid().visible).toBe(true)
      await c.send('pointerleave', at)
      const afterSecondLeave = writes
      for (let i = 0; i < 5; i++) await c.send('pointerleave', at)
      expect(leave).toHaveBeenCalledTimes(2)
      expect(writes).toBe(afterSecondLeave)
      await c.send('pointermove', at)
      c.camera.lookAt(12, 30, 1)
      c.camera.updateMatrixWorld()
      await c.send('pointermove', [12, 30, 1])
      const afterSky = writes
      for (let i = 0; i < 5; i++) await c.send('pointermove', [12, 30, 1])
      expect(leave).toHaveBeenCalledTimes(3)
      expect(writes).toBe(afterSky)
    } finally {
      clock.mockRestore()
      reads.mockRestore()
      emitter.off('grid:leave', leave)
      for (const stop of stops) stop()
    }
  })

for (const kind of ['tree', 'hedge', 'lawn'])
  test(`native ${kind}: blur releases Space navigation ownership`, async () => {
    const c = await canvasTool(kind)
    const at: Point = [12, -0.05, 1]
    await c.send('pointermove', at)
    await act(async () => {
      window.dispatchEvent(Object.assign(new Event('keydown'), { key: ' ', code: 'Space' }))
      window.dispatchEvent(new Event('blur'))
    })
    await c.send('pointermove', at)
    const click = await c.click(at)
    if (kind === 'tree') expect(c.count()).toBe(1)
    else expect(useDrawingFamilyPreview.getState().preview!.points).toHaveLength(1)
    expect(click.defaultPrevented).toBe(false)
  })

for (const shape of ['mound', 'slope'] as const)
  for (const kind of ['tree', 'rock'] as const)
    for (const cover of ['bare', 'planting', 'lawn'] as const)
      test(`native sculpted ground: ${kind} ${shape} under ${cover} has one stable landing and matching geometry`, async () => {
        const c = await canvasTool(kind, shape === 'mound' ? 'mound' : true)
        await act(async () =>
          useViewer.setState({ levelMode: shape === 'mound' ? 'exploded' : 'stacked' }),
        )
        useEditor.setState({ gridSnapStep: 1 })
        useEditor.getState().setSnappingMode('item', 'grid')
        useEditor.getState().setSnappingMode('structural', 'grid')
        useEditor.getState().setSnappingMode('polygon', 'grid')
        const site = useScene.document.get(c.site.id)!
        const field = terrainFieldOf(c.site)!
        const buffers = buildTerrainMesh(field)
        const geometry = new BufferGeometry()
        geometry.setAttribute('position', new BufferAttribute(buffers.positions, 3))
        geometry.setIndex(new BufferAttribute(buffers.indices, 1))
        const surface = new Mesh(geometry, new MeshBasicMaterial({ side: DoubleSide }))
        // A bed/turf skin is above the terrain; its hit must resolve the same ground ray.
        surface.position.y = cover === 'bare' ? 0 : 0.14
        surface.updateMatrixWorld()
        const covering =
          cover === 'bare'
            ? site
            : cover === 'planting'
              ? PlantingNode.parse({
                  parentId: site.id,
                  outline: [
                    [8, -5],
                    [22, -5],
                    [22, 5],
                    [8, 5],
                  ],
                  ground: 'none',
                })
              : LawnNode.parse({
                  parentId: site.id,
                  outline: [
                    [8, -5],
                    [22, -5],
                    [22, 5],
                    [8, 5],
                  ],
                })
        if (cover !== 'bare')
          await act(async () => useScene.getState().createNode(covering, site.id))
        c.camera.position.set(5, 16, 12)
        c.camera.lookAt(15, 3, 0)
        c.camera.updateMatrixWorld()
        let meshEvents = true
        const hit = (event: Event) => {
          if (!meshEvents) return
          const e = event as MouseEvent
          const ray = new Raycaster()
          ray.setFromCamera(new Vector2(e.clientX / 500 - 1, 1 - e.clientY / 500), c.camera)
          const result = ray.intersectObject(surface)[0]
          if (result)
            emitter.emit(e.type === 'click' ? 'node:click' : 'node:move', {
              node: covering,
              position: result.point.toArray(),
              localPosition: result.point.toArray(),
              normal: result.face!.normal.toArray(),
              object: surface,
              nativeEvent: { nativeEvent: e, ray: ray.ray },
              stopPropagation() {},
            } as never)
        }
        c.canvas.addEventListener('pointermove', hit)
        c.canvas.addEventListener('click', hit)
        let proposals = 0
        let writes = 0
        const stopPreview = usePlacementPreview.subscribe((state, before) => {
          if (state.node && state.node !== before.node) proposals++
        })
        const stopWrites = useScene.subscribe(() => writes++)
        try {
          for (const x of [10.24, 12.24, 14.24, 16.24, 14.24]) {
            const at: Point = [x, groundHeightAt(c.site, useScene.getState().nodes, x, 0.24), 0.24]
            for (const deliverMesh of [true, false, true]) {
              for (const snap of [false, true]) {
                meshEvents = deliverMesh
                const before = proposals
                await c.send('pointermove', at, { altKey: !snap })
                const expected = snap
                  ? new Vector3(
                      Math.round(x),
                      groundHeightAt(c.site, useScene.getState().nodes, Math.round(x), 0),
                      0,
                    )
                  : new Vector3(...at)
                expect(proposals - before).toBe(1)
                expect(usePlacementPreview.getState().valid).toBe(true)
                const landing = getPlacementSurface()!.point
                expect(landing.distanceTo(expected)).toBeLessThan(0.01)
                if (kind === 'tree') {
                  const base = c
                    .ghost()!
                    .getObjectByName('tree-near')!
                    .getWorldPosition(new Vector3())
                  expect(base.distanceTo(expected)).toBeLessThan(0.01)
                }
              }
            }
          }
          expect(writes).toBe(0)
          stopWrites()
          const at: Point = [
            14.24,
            groundHeightAt(c.site, useScene.getState().nodes, 14.24, 0.24),
            0.24,
          ]
          await c.send('pointermove', at)
          const ghostBounds = new Box3().setFromObject(c.ghost()!)
          await c.click(at)
          const node = useScene.document.byKind(kind).at(-1)!
          expect(node.parentId).toBe(site.id)
          if (node.type === 'tree') {
            expect(node.position[1]).toBe(0)
            expect(
              resolveTreeGround(node, useScene.getState().nodes).heightAt(
                node.position[0],
                node.position[2],
              ),
            ).toBeCloseTo(at[1], 2)
            const rendered = await mount(
              <>
                <NodeRenderer nodeId={node.id} />
                <TreeGroundSystem />
                <SceneSystems />
              </>,
            )
            await settle(rendered)
            const base = () =>
              sceneRegistry.nodes
                .get(node.id)!
                .getObjectByName('tree-near')!
                .getWorldPosition(new Vector3())
            expect(base().distanceTo(new Vector3(...at))).toBeLessThan(0.01)
            for (let i = 0; i < field.heights.length; i++) field.heights[i]! += 100
            await act(async () =>
              useScene
                .getState()
                .updateNode(site.id, { terrain: encodeTerrainField(field) } as never),
            )
            await settle(rendered)
            expect(base().y).toBeCloseTo(
              groundHeightAt(
                useScene.document.get(site.id),
                useScene.getState().nodes,
                at[0],
                at[2],
              ),
              2,
            )
            await rendered.unmount()
          } else {
            const rendered = await mount(
              <>
                <NodeRenderer nodeId={node.id} />
                <SceneSystems />
              </>,
            )
            await settle(rendered)
            const bounds = new Box3().setFromObject(sceneRegistry.nodes.get(node.id)!)
            expect(bounds.min.distanceTo(ghostBounds.min)).toBeLessThan(0.01)
            expect(bounds.max.distanceTo(ghostBounds.max)).toBeLessThan(0.01)
            await rendered.unmount()
          }
        } finally {
          stopPreview()
          stopWrites()
          c.canvas.removeEventListener('pointermove', hit)
          c.canvas.removeEventListener('click', hit)
          geometry.dispose()
          surface.material.dispose()
        }
      })

for (const mode of ['stacked', 'exploded'] as const)
  test(`native sculpted ground: moving an existing tree follows the mound with ${mode} upper floor selected`, async () => {
    const c = await canvasTool('tree', 'mound', false, true)
    await act(async () => {
      useViewer.setState({ levelMode: mode })
    })
    c.camera.position.set(5, 16, 12)
    c.camera.lookAt(15, 3, 0)
    c.camera.updateMatrixWorld()
    const rendered = await mount(
      <>
        <NodeRenderer nodeId={c.moved!.id} />
        <TreeGroundSystem />
        <SceneSystems />
      </>,
    )
    await settle(rendered)
    const mesh = () => sceneRegistry.nodes.get(c.moved!.id)!.getObjectByName('tree-near')!
    const geometry = (mesh() as Mesh).geometry
    await c.send('pointermove', [2, groundHeightAt(c.site, useScene.getState().nodes, 2, 1), 1])
    const builds = spyOn(nodeRegistry.get('tree')!, 'geometry')
    let writes = 0
    const stop = useScene.subscribe(() => writes++)
    try {
      for (const x of [10.24, 12.24, 14.24, 16.24, 14.24]) {
        const at: Point = [x, groundHeightAt(c.site, useScene.getState().nodes, x, 0.24), 0.24]
        await c.send('pointermove', at)
        await settle(rendered)
        expect(getPlacementSurface()!.point.distanceTo(new Vector3(...at))).toBeLessThan(0.01)
        expect(
          mesh()
            .getWorldPosition(new Vector3())
            .distanceTo(new Vector3(...at)),
        ).toBeLessThan(0.01)
        expect((mesh() as Mesh).geometry).toBe(geometry)
      }
      expect(writes).toBe(0)
      expect(builds).not.toHaveBeenCalled()
      stop()
      const at: Point = [
        14.24,
        groundHeightAt(c.site, useScene.getState().nodes, 14.24, 0.24),
        0.24,
      ]
      await c.click(at)
      await settle(rendered)
      expect(
        mesh()
          .getWorldPosition(new Vector3())
          .distanceTo(new Vector3(...at)),
      ).toBeLessThan(0.01)
      const committed = useScene.document.get(c.moved!.id)!
      expect(committed.parentId).toBe(c.site.id)
      expect('position' in committed && committed.position[1]).toBe(0)
    } finally {
      stop()
      builds.mockRestore()
      await rendered.unmount()
    }
  })

test('each planted tree keeps its ghost shape and the next one differs', async () => {
  const c = await canvasTool('tree', 'mound', false, false, [2, 0, 1])
  const seeds = spyOn(nodeRegistry.get('tree')!, 'geometry')
  try {
    for (const x of [2, 8, 14]) {
      const at: Point = [x, groundHeightAt(c.site, useScene.getState().nodes, x, 1), 1]
      await c.send('pointermove', at)
      const ghost = (seeds.mock.calls.at(-1)![0] as { seed: number }).seed
      await c.click(at)
      expect((useScene.document.byKind('tree').at(-1) as { seed: number }).seed).toBe(ghost)
    }
    const planted = useScene.document.byKind('tree') as { seed: number }[]
    expect(planted).toHaveLength(3)
    expect(new Set(planted.map((node) => node.seed)).size).toBe(3)
  } finally {
    seeds.mockRestore()
  }
})

for (const moving of [false, true])
  for (const fromSlab of [false, true])
    test(`tree ${moving ? 'move' : 'placement'} ghost matches committed base from ${fromSlab ? 'raised slab to mound' : 'mound to raised slab'}`, async () => {
      const start: Point = fromSlab ? [2, 0, 1] : [14, 0, 1]
      const target: Point = fromSlab ? [14, 0, 1] : [2, 0, 1]
      const c = await canvasTool('tree', 'mound', false, moving, start)
      const slab = SlabNode.parse({
        parentId: c.site.id,
        elevation: 2,
        polygon: [
          [0, -2],
          [4, -2],
          [4, 3],
          [0, 3],
        ],
      })
      await act(async () => useScene.getState().createNodes([{ node: slab, parentId: c.site.id }]))
      c.camera.position.set(5, 16, 12)
      c.camera.lookAt(10, 3, 0)
      c.camera.updateMatrixWorld()
      const rendered = await mount(
        <>
          {c.moved && <NodeRenderer nodeId={c.moved.id} />}
          <TreeGroundSystem />
          <SceneSystems />
        </>,
      )
      await settle(rendered)
      const object = () => (moving ? sceneRegistry.nodes.get(c.moved!.id)! : c.ghost()!)
      const base = () => object().getObjectByName('tree-near')!.getWorldPosition(new Vector3())
      const point = (at: Point): Point => [
        at[0],
        groundHeightAt(c.site, useScene.getState().nodes, at[0], at[2]),
        at[2],
      ]
      await c.send('pointermove', point(start))
      const builds = spyOn(nodeRegistry.get('tree')!, 'geometry')
      let writes = 0
      const stop = useScene.subscribe(() => writes++)
      try {
        await c.send('pointermove', point(target))
        await settle(rendered)
        const expected = new Vector3(
          target[0],
          fromSlab
            ? groundHeightAt(c.site, useScene.getState().nodes, target[0], target[2])
            : slab.elevation,
          target[2],
        )
        const ghostBase = base().clone()
        expect(ghostBase.distanceTo(expected)).toBeLessThan(0.01)
        expect(writes).toBe(0)
        expect(builds).not.toHaveBeenCalled()
        stop()
        await c.click(point(target))
        const committed = useScene.document.byKind('tree')[0]!
        await rendered.update(
          <>
            <NodeRenderer nodeId={committed.id} />
            <TreeGroundSystem />
            <SceneSystems />
          </>,
        )
        await settle(rendered)
        const committedBase = sceneRegistry.nodes
          .get(committed.id)!
          .getObjectByName('tree-near')!
          .getWorldPosition(new Vector3())
        expect(committedBase.distanceTo(expected)).toBeLessThan(0.01)
        expect(ghostBase.distanceTo(committedBase)).toBeLessThan(0.01)
      } finally {
        stop()
        builds.mockRestore()
        await rendered.unmount()
      }
    })
