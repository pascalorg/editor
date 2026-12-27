import { expect, jest, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  ColumnNode,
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
  isGridSnapActive,
  useEditor,
  useInteractionScope,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { act } from '@react-three/test-renderer'
import { Window } from 'happy-dom'
import { createRoot } from 'react-dom/client'
import { Group, Vector3 } from 'three'
import { builtinPlugin } from '../index'
import { installMountedScene, mount, settle } from './harness'

installMountedScene()

function seed(kind: string | null) {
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
const placeableKinds = builtinPlugin.nodes
  .filter((definition) => definition.placement || definition.tool)
  .map((definition) => definition.kind)

for (const kind of [...placeableKinds, 'room', 'zone', 'property-line'])
  test(`${kind}: selected level grid stays visible in every snapping mode`, async () => {
    const { level } = seed(kind)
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
        await act(async () =>
          useEditor.setState({
            snappingModeByContext: { wall: mode, item: mode, polygon: mode, rotation: mode },
          }),
        )
        await settle(renderer)
        expect(mesh.visible).toBe(true)
        expect(isGridSnapActive()).toBe(mode === 'grid' && getActiveSnapContext() !== null)
        expect(mesh.position.y).toBeCloseTo(levelY + 0.001, 4)
        expect(new Vector3(0, 0, 1).applyQuaternion(mesh.quaternion).y).toBeCloseTo(1, 4)
      }
    } finally {
      await renderer.unmount()
      sceneRegistry.nodes.delete(level.id)
    }
  })

for (const interaction of ['placing', 'moving', 'drafting'] as const)
  test(`${interaction}: grid stays visible without an armed build tool in every snapping mode`, async () => {
    const { level } = seed(null)
    const node = ColumnNode.parse({ parentId: level.id })
    useEditor.setState({ mode: 'select' })
    const renderer = await mount(<Grid />)
    const mesh = renderer.scene.findAll((n) => n.instance?.name === EDITOR_GRID_INPUT_NAME)[0]!
      .instance
    try {
      await act(async () => {
        if (interaction === 'drafting') {
          useInteractionScope.getState().begin({ kind: 'drafting', tool: 'beam' })
        } else if (interaction === 'placing') {
          useInteractionScope.getState().begin({
            kind: 'placing',
            node,
            nodeId: node.id,
            nodeType: node.type,
            view: '3d',
            pressDrag: false,
            driver: 'registry-tool',
          })
        } else {
          useInteractionScope.getState().begin({
            kind: 'moving',
            node,
            nodeId: node.id,
            nodeType: node.type,
            view: '3d',
          })
        }
      })
      for (const mode of ['grid', 'lines', 'angles', 'off'] as const) {
        await act(async () => useEditor.getState().setSnappingMode(getActiveSnapContext()!, mode))
        await settle(renderer)
        expect(mesh.visible).toBe(true)
        expect(useEditor.getState().snappingModeByContext[getActiveSnapContext()!]).toBe(mode)
      }
      await act(async () => useInteractionScope.getState().end())
      await settle(renderer)
      expect(mesh.visible).toBe(false)
    } finally {
      await renderer.unmount()
    }
  })

test('select mode without an armed tool shows a grid only during an active grid snap', async () => {
  const { level } = seed(null)
  const node = ColumnNode.parse({ parentId: level.id })
  useScene.setState({ nodes: { ...useScene.getState().nodes, [node.id]: node } })
  useEditor.setState({ mode: 'select' })
  const renderer = await mount(<Grid />)
  const mesh = renderer.scene.findAll((n) => n.instance?.name === EDITOR_GRID_INPUT_NAME)[0]!
    .instance
  try {
    for (const mode of ['grid', 'lines', 'angles', 'off'] as const) {
      await act(async () => {
        useInteractionScope.getState().end()
        useEditor.setState({
          snappingModeByContext: { wall: mode, item: mode, polygon: mode, rotation: mode },
        })
      })
      await settle(renderer)
      expect(mesh.visible).toBe(false)
      await act(async () =>
        useInteractionScope.getState().begin({
          kind: 'handle-drag',
          nodeId: node.id,
          handle: 'height',
        }),
      )
      await settle(renderer)
      expect(mesh.visible).toBe(mode === 'grid')
    }
  } finally {
    await renderer.unmount()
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
