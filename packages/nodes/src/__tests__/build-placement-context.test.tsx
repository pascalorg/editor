import { expect, jest, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  LevelNode,
  SiteNode,
  sceneRegistry,
  useScene,
  worldPoses,
} from '@pascal-app/core'
import {
  BuildPanelPlacementSection,
  clearPlacementSurface,
  EDITOR_GRID_INPUT_NAME,
  Grid,
  getActiveSnapContext,
  useEditor,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { act } from '@react-three/test-renderer'
import { Window } from 'happy-dom'
import { createRoot } from 'react-dom/client'
import { Group, Vector3 } from 'three'
import { installMountedScene, mount, settle } from './harness'

installMountedScene()

function seed(kind: string) {
  clearPlacementSurface()
  Object.assign(window, { location: { search: '' } })
  const site = SiteNode.parse({})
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
for (const kind of [
  'wall',
  'room',
  'door',
  'window',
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
    const renderer = await mount(<Grid />)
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

test('Build banner uses the registered Site-only capability, including lawn', async () => {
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
      expect(container.textContent).toContain('Placing on')
      expect(container.textContent).toContain('Ground')
      expect(container.textContent).not.toContain('Upper floor')
    }
    for (const kind of ['column', 'slab', 'door', 'window']) {
      await act(async () => useEditor.setState({ tool: kind }))
      expect(container.textContent).toContain('Upper floor')
    }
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
