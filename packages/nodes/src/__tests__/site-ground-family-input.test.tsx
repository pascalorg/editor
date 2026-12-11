import { afterEach, expect, jest, spyOn, test } from 'bun:test'
import * as core from '@pascal-app/core'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  createTerrainField,
  emitter,
  encodeTerrainField,
  LevelNode,
  nodeRegistry,
  quantize,
  SiteNode,
  sceneRegistry,
  useScene,
  worldPoses,
} from '@pascal-app/core'
import {
  BuildPanelPlacementSection,
  clearGroundGridCursor,
  clearPlacementSurface,
  EDITOR_GRID_INPUT_NAME,
  Grid,
  getActiveSnapContext,
  getGroundGridCursor,
  getPlacementSurface,
  PlacementFamilyTool,
  placesOnSiteGround,
  useDrawingFamilyPreview,
  useEditor,
  usePlacementPreview,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { type RootStore, useStore, useThree } from '@react-three/fiber'
import { act } from '@react-three/test-renderer'
import { Window } from 'happy-dom'
import { createRoot } from 'react-dom/client'
import { Group, Vector3 } from 'three'
import { installMountedScene, mount, settle } from './harness'

installMountedScene()
let store: RootStore
function CanvasInput() {
  store = useStore()
  const canvas = useThree((s) => s.gl.domElement)
  if (!(canvas as { __native?: EventTarget }).__native) {
    const target = new EventTarget()
    Object.assign(canvas, {
      __native: target,
      addEventListener: target.addEventListener.bind(target),
      removeEventListener: target.removeEventListener.bind(target),
      dispatchEvent: (event: Event) => {
        Object.defineProperty(event, 'target', { value: canvas })
        return target.dispatchEvent(event)
      },
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 1000, height: 1000 }),
    })
  }
  return null
}
function Scene() {
  const tool = useEditor((s) => s.tool)
  return (
    <>
      <CanvasInput />
      {tool && <PlacementFamilyTool />}
      <Grid />
    </>
  )
}
// Flat garden for x < 10, then a hillside rising 0.8 m per metre to 8 m at x = 20.
function hillsideSite() {
  const field = createTerrainField({ origin: [0, -10], spacing: 1, cols: 31, rows: 21 })
  for (let row = 0; row < field.rows; row++)
    for (let col = 0; col < field.cols; col++)
      field.heights[row * field.cols + col] = quantize(
        field,
        Math.min(8, Math.max(0, (col - 10) * 0.8)),
      )
  return SiteNode.parse({ id: 'site_hillside', terrain: encodeTerrainField(field) })
}

function seed(kind: string) {
  clearPlacementSurface()
  clearGroundGridCursor()
  Object.assign(window, { location: { search: '' } })
  const site = hillsideSite()
  const building = BuildingNode.parse({ parentId: site.id })
  const level = LevelNode.parse({
    parentId: building.id,
    level: 1,
    baseElevation: 3,
    name: 'Upper floor',
  })
  site.children = [building.id]
  building.children = [level.id]
  useScene.setState({
    nodes: Object.fromEntries([site, building, level].map((n) => [n.id, n])) as Record<
      AnyNodeId,
      AnyNode
    >,
    rootNodeIds: [site.id],
    readOnly: false,
  })
  useScene.temporal.getState().clear()
  useEditor.setState({ mode: 'build', tool: kind, viewLayouts: {}, gridSnapStep: 0.5 })
  useEditor.getState().setContinuation('point', 'single')
  useViewer.setState({
    cameraDragging: false,
    selection: { buildingId: building.id, levelId: level.id, selectedIds: [], zoneId: null },
  })
  return { site, building, level }
}
function camera() {
  const state = store.getState()
  state.setSize(1000, 1000)
  state.camera.position.set(0, 3, 0)
  state.camera.lookAt(10, 2, 0)
  state.camera.updateMatrixWorld()
}
async function send(type: string, point: Vector3, extra: Record<string, unknown> = {}) {
  const state = store.getState()
  const ndc = point.clone().project(state.camera)
  const event = new Event(type, { cancelable: true })
  Object.assign(event, {
    clientX: (ndc.x + 1) * 500,
    clientY: (1 - ndc.y) * 500,
    button: 0,
    altKey: true,
    ...extra,
  })
  await act(async () => {
    state.gl.domElement.dispatchEvent(event)
  })
  return event
}
const low = new Vector3(5, 0, 1)
const hill = new Vector3(16, 4.8, -1)
afterEach(() => {
  clearGroundGridCursor()
  clearPlacementSurface()
})

test('tree: a hierarchy resolved after activation still places through ordinary canvas input', async () => {
  const { site, building, level } = seed('tree')
  const other = SiteNode.parse({ id: 'site_other' })
  building.parentId = null
  site.children = []
  useScene.setState({
    nodes: Object.fromEntries([site, other, building, level].map((node) => [node.id, node])),
    rootNodeIds: [site.id, other.id, building.id],
  })
  // With two Sites and a detached selected hierarchy, no ground input can be installed.
  const renderer = await mount(<Scene />)
  try {
    // The parent arrives without changing the tool or selected level. The already active
    // tool must still accept ordinary canvas events until its ground input is reinstalled.
    await act(async () => {
      useScene.getState().updateNode(building.id, { parentId: site.id })
    })
    const event = {
      position: [4, 0, 4],
      localPosition: [4, 0, 4],
      nativeEvent: { target: store.getState().gl.domElement, altKey: true },
    } as never
    await act(async () => emitter.emit('grid:move', event))
    await settle(renderer)
    expect(usePlacementPreview.getState().node?.type).toBe('tree')
    await act(async () => emitter.emit('grid:click', event))
    const trees = useScene.document.byKind('tree')
    expect(trees).toHaveLength(1)
    expect(trees[0]?.parentId).toBe(site.id)
  } finally {
    await renderer.unmount()
  }
})

for (const kind of ['rock', 'planting']) {
  test(`${kind}: one ground resolution serves each pointer move and its snapped preview`, async () => {
    seed(kind)
    useEditor.getState().setSnappingMode(getActiveSnapContext()!, 'grid')
    const renderer = await mount(<Scene />)
    camera()
    const resolve = spyOn(core, 'resolveSiteGround')
    try {
      await send('pointermove', new Vector3(16.23, 4.984, -1.16), { altKey: false })
      expect(resolve).toHaveBeenCalledTimes(1)
      expect(getGroundGridCursor()?.y).toBeCloseTo(4.8, 3)
      resolve.mockClear()
      await send('pointermove', low)
      expect(resolve).toHaveBeenCalledTimes(1)
      expect(getGroundGridCursor()?.y).toBeCloseTo(0, 3)
    } finally {
      resolve.mockRestore()
      await renderer.unmount()
    }
  })
}

for (const kind of ['tree', 'rock', 'hedge', 'planting']) {
  test(`${kind}: real family follows the event ray uphill and clears its visual-only grid`, async () => {
    seed(kind)
    const renderer = await mount(<Scene />)
    camera()
    let writes = 0
    const stop = useScene.subscribe((s, before) => {
      if (s.nodes !== before.nodes) writes++
    })
    try {
      await send('pointermove', low)
      await settle(renderer)
      expect(getGroundGridCursor()?.y).toBeCloseTo(0, 3)
      const inputPlane = renderer.scene.findAll(
        (n) => n.instance?.name === EDITOR_GRID_INPUT_NAME,
      )[0]!.instance
      expect(inputPlane.position.y).toBeCloseTo(0.001, 3)
      await send('pointermove', hill)
      await settle(renderer)
      expect(getGroundGridCursor()?.x).toBeCloseTo(hill.x, 3)
      expect(getGroundGridCursor()?.z).toBeCloseTo(hill.z, 3)
      expect(getGroundGridCursor()?.y).toBeCloseTo(hill.y, 3)
      expect(getPlacementSurface()).toBeNull()
      expect(inputPlane.position.y).toBeCloseTo(hill.y + 0.001, 3)
      expect(writes).toBe(0)
      const events: number[][] = []
      const record = (event: { position: number[] }) => events.push(event.position)
      emitter.on('grid:move', record)
      await send('pointermove', low)
      emitter.off('grid:move', record)
      expect(events.at(-1)?.[0]).toBeCloseTo(low.x, 3)
      expect(events.at(-1)?.[1]).toBeCloseTo(low.y, 3)
      await send('pointerleave', hill)
      expect(getGroundGridCursor()).toBeNull()
      if (kind === 'tree' || kind === 'rock') expect(usePlacementPreview.getState().node).toBeNull()
      else expect(useDrawingFamilyPreview.getState().preview?.cursor).toBeNull()
      await send('pointermove', hill)
      await act(async () => useViewer.setState({ cameraDragging: true }))
      expect(getGroundGridCursor()).toBeNull()
      await act(async () => useViewer.setState({ cameraDragging: false }))
      await send('pointermove', hill)
      const key = new Event('keydown')
      Object.assign(key, { code: 'Space', key: ' ' })
      await act(async () => window.dispatchEvent(key))
      expect(getGroundGridCursor()).toBeNull()
      await send('pointermove', hill)
      expect(getGroundGridCursor()).toBeNull()
    } finally {
      stop()
      await renderer.unmount()
    }
    expect(getGroundGridCursor()).toBeNull()
  })
}

for (const kind of ['tree', 'rock']) {
  test(`${kind}: click reads its own uphill ray without a preceding move; orbit places nothing`, async () => {
    const { site } = seed(kind)
    const renderer = await mount(<Scene />)
    camera()
    try {
      await send('pointermove', low)
      await send('pointerdown', low)
      const orbit = await send('click', hill)
      expect(orbit.defaultPrevented).toBe(true)
      expect(useScene.document.byKind(kind)).toHaveLength(0)
      await send('pointerdown', hill)
      const click = await send('click', hill)
      expect(click.defaultPrevented).toBe(true)
      const placed = useScene.document.byKind(kind)
      expect(placed).toHaveLength(1)
      expect(placed[0]?.parentId).toBe(site.id)
      const position =
        kind === 'tree'
          ? (placed[0] as { position: number[] }).position
          : (placed[0] as { polygon: number[][] }).polygon.reduce(
              (sum, p, _, ring) => [
                sum[0]! + p[0]! / ring.length,
                0,
                sum[2]! + p[1]! / ring.length,
              ],
              [0, 0, 0],
            )
      expect(position[0]).toBeCloseTo(hill.x, 3)
      expect(position[2]).toBeCloseTo(hill.z, 3)
      expect(useScene.temporal.getState().pastStates).toHaveLength(1)
    } finally {
      await renderer.unmount()
    }
  })
}

test('planting double-click finishes without the drifting second click adding a corner', async () => {
  seed('planting')
  const renderer = await mount(<Scene />)
  camera()
  try {
    for (const point of [new Vector3(3, 0, 0), new Vector3(6, 0, 0), new Vector3(6, 0, 3)]) {
      await send('pointerdown', point)
      await send('click', point, { detail: 1 })
    }
    const drift = new Vector3(6.12, 0, 3.12)
    await send('pointerdown', drift)
    await send('click', drift, { detail: 2 })
    await send('dblclick', drift, { detail: 2 })
    const planted = useScene.document.byKind('planting')
    expect(planted).toHaveLength(1)
    expect((planted[0] as { polygon: number[][] }).polygon).toHaveLength(3)
  } finally {
    await renderer.unmount()
  }
})

for (const kind of ['tree', 'rock', 'hedge', 'planting'])
  test(`${kind}: ground grid publishes the snapped landing and clears on a view change`, async () => {
    seed(kind)
    useEditor.getState().setSnappingMode(getActiveSnapContext()!, 'grid')
    const renderer = await mount(<Scene />)
    camera()
    try {
      await send('pointermove', new Vector3(16.23, 4.984, -1.16), { altKey: false })
      expect(getGroundGridCursor()?.x).toBeCloseTo(16, 3)
      expect(getGroundGridCursor()?.z).toBeCloseTo(-1, 3)
      expect(getGroundGridCursor()?.y).toBeCloseTo(4.8, 3)
      await act(async () => useEditor.getState().setViewMode('2d'))
      expect(getGroundGridCursor()).toBeNull()
    } finally {
      await renderer.unmount()
    }
  })

for (const kind of [
  'column',
  'post',
  'spawn',
  'elevator',
  'block',
  'duct-terminal',
  'hvac-equipment',
  'pipe-trap',
  'duct-segment',
  'pipe-segment',
  'lineset',
  'liquid-line',
  'slab',
  'ceiling',
  'beam',
  'fence',
])
  test(`${kind}: selected level grid stays visible in every snapping mode`, async () => {
    const { level } = seed(kind === 'post' ? 'column' : kind)
    if (kind === 'post') useEditor.getState().setToolDefaults('column', { role: 'post' })
    const levelObject = new Group()
    const levelY = worldPoses(useScene.getState().nodes, { explicitParents: true }).pose(level.id)!
      .position[1]
    levelObject.position.y = levelY
    levelObject.updateMatrixWorld()
    sceneRegistry.nodes.set(level.id, levelObject)
    const renderer = await mount(
      <>
        <CanvasInput />
        <Grid />
      </>,
    )
    const mesh = renderer.scene.findAll((n) => n.instance?.name === EDITOR_GRID_INPUT_NAME)[0]!
      .instance
    try {
      for (const mode of ['grid', 'lines', 'angles', 'off'] as const) {
        await act(async () => useEditor.getState().setSnappingMode(getActiveSnapContext()!, mode))
        await settle(renderer)
        expect(mesh.visible).toBe(true)
        expect(mesh.position.y).toBeCloseTo(levelY + 0.001, 4)
        expect(new Vector3(0, 0, 1).applyQuaternion(mesh.quaternion).y).toBeCloseTo(1, 4)
      }
    } finally {
      await renderer.unmount()
      sceneRegistry.nodes.delete(level.id)
    }
  })

for (const kind of ['column', 'post', 'spawn', 'elevator', 'block'])
  test(`${kind}: family ghost stands at its committed upper-floor height`, async () => {
    const { level } = seed(kind === 'post' ? 'column' : kind)
    if (kind === 'post') useEditor.getState().setToolDefaults('column', { role: 'post' })
    const renderer = await mount(<Scene />)
    try {
      const levelY = worldPoses(useScene.getState().nodes, { explicitParents: true }).pose(
        level.id,
      )!.position[1]
      expect(levelY).toBeGreaterThan(0)
      const event = {
        position: [4, levelY, 4],
        localPosition: [4, 0, 4],
        nativeEvent: { altKey: true },
      } as never
      await act(async () => emitter.emit('grid:move', event))
      await settle(renderer)
      const ghost = renderer.scene.findAll((n) => n.instance?.name === 'placement-preview')[0]!
        .instance
      const ghostY = ghost.position.y
      expect(ghostY).toBeGreaterThanOrEqual(levelY)
      await act(async () => emitter.emit('grid:click', event))
      const node = useScene.document.byKind(kind === 'post' ? 'column' : kind)[0]!
      const pose = worldPoses(useScene.getState().nodes, { explicitParents: true }).pose(node.id)!
      expect(ghostY).toBeCloseTo(pose.position[1], 4)
    } finally {
      await renderer.unmount()
    }
  })

test('Build banner and grid use the registered Site-only capability, including lawn', async () => {
  jest.useRealTimers()
  seed('tree')
  const dom = new Window()
  const globals = [
    'window',
    'document',
    'HTMLElement',
    'navigator',
    'IS_REACT_ACT_ENVIRONMENT',
  ] as const
  const saved = globals.map((key) => Object.getOwnPropertyDescriptor(globalThis, key))
  for (const key of globals)
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value: key === 'window' ? dom : key === 'IS_REACT_ACT_ENVIRONMENT' ? true : dom[key],
    })
  const container = document.createElement('div')
  const root = createRoot(container)
  try {
    await act(async () => root.render(<BuildPanelPlacementSection />))
    for (const kind of ['tree', 'rock', 'hedge', 'planting', 'lawn']) {
      await act(async () => useEditor.setState({ tool: kind }))
      expect(placesOnSiteGround(kind)).toBe(true)
      expect(container.textContent).toContain('Placing on')
      expect(container.textContent).toContain('Ground')
      expect(container.textContent).not.toContain('Upper floor')
    }
    for (const kind of ['column', 'slab', 'door', 'window']) {
      await act(async () => useEditor.setState({ tool: kind }))
      expect(placesOnSiteGround(kind)).toBe(false)
      expect(container.textContent).toContain('Upper floor')
    }
    expect(nodeRegistry.get('tree')!.placement?.family).toBe('place-on-surface')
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
