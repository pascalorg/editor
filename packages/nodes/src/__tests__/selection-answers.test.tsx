import { afterEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  CeilingNode,
  ColumnNode,
  GuideNode,
  nodeRegistry,
  ShelfNode,
  StairNode,
  StairSegmentNode,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import { useEditor } from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { act, create } from '@react-three/test-renderer'
import { createRoot } from 'react-dom/client'
import { BufferGeometry, Group, Mesh, MeshBasicMaterial, PlaneGeometry } from 'three'
import { SelectionManager } from '../../../editor/src/components/editor/selection-manager'
import { CeilingSystem } from '../../../editor/src/components/systems/ceiling/ceiling-system'
import { EditorCommands } from '../../../editor/src/components/ui/command-palette/editor-commands'
import { RegistryTreeNode } from '../../../editor/src/components/ui/sidebar/panels/site-panel/registry-tree-node'
import { resolvePaintTargetFromSelection } from '../../../editor/src/lib/material-paint'
import { useCommandRegistry } from '../../../editor/src/store/use-command-registry'
import { type DrawnView, openView, storey } from './drawn-views'
import { building, installEditorScene, level } from './editor-scene'

let view: DrawnView | null = null
afterEach(async () => {
  await view?.close()
  view = null
  useEditor.setState({ selectedReferenceId: null })
})
installEditorScene()

const nodes = () => useScene.getState().nodes as Record<string, AnyNode>
const column = (name: string, x: number) =>
  ColumnNode.parse({ id: `column_${name}`, parentId: level.id, position: [x, 0, 0] })

test('Delete and R touch the selected reference only while it is a guide or a scan', async () => {
  const guide = GuideNode.parse({
    id: 'guide_a',
    parentId: level.id,
    url: 'https://example.com/plan.png',
  })
  storey([column('a', 0), column('b', 3), guide], '3d')
  view = await openView('3d')
  const refer = (selectedReferenceId: string, ...selectedIds: string[]) =>
    act(async () => {
      useEditor.setState({ selectedReferenceId })
      useViewer.getState().setSelection({ selectedIds: selectedIds as AnyNodeId[] })
    })

  // An id left over from a scene where it named a guide.
  await refer('column_a', 'column_b')
  const before = nodes().column_a
  await view.key('r')
  expect(nodes().column_a).toBe(before!)
  await view.key('Delete')
  expect(Object.keys(nodes())).toContain('column_a')
  expect(Object.keys(nodes())).not.toContain('column_b')

  await refer('guide_a')
  await view.key('Delete')
  expect(Object.keys(nodes())).not.toContain('guide_a')
})

test('the pointer goes through the grid drawn over a selected ceiling', async () => {
  const ceiling = CeilingNode.parse({
    id: 'ceiling_a',
    parentId: level.id,
    polygon: [
      [0, 0],
      [4, 0],
      [4, 4],
      [0, 4],
    ],
  })
  storey([ceiling], '3d')
  const mesh = new Mesh(new BufferGeometry(), new MeshBasicMaterial())
  mesh.userData.ceilingTopMaterial = new MeshBasicMaterial()
  mesh.userData.__ceilingFullGeometry = new PlaneGeometry(4, 4)
  sceneRegistry.nodes.set(ceiling.id, mesh)
  useViewer.getState().setSelection({ selectedIds: [ceiling.id] })
  const renderer = await create(<CeilingSystem />)
  try {
    const grid = mesh.getObjectByName('ceiling-grid') as Mesh
    expect(grid).toBeDefined()
    const hits: never[] = []
    const { Raycaster, Vector3 } = await import('three')
    grid.raycast(new Raycaster(new Vector3(0, 0, 1), new Vector3(0, 0, -1)), hits)
    expect(hits).toEqual([])
  } finally {
    await renderer.unmount()
  }
})

test('hovering an object looks nothing up by name', async () => {
  storey([column('a', 0)], '3d')
  const parent = new Group()
  let searched = 0
  parent.getObjectByName = () => {
    searched++
    return undefined
  }
  const object = new Group()
  parent.add(object)
  sceneRegistry.nodes.set(level.id, parent)
  sceneRegistry.nodes.set('column_a', object)
  const renderer = await create(<SelectionManager />)
  try {
    await act(async () => useViewer.setState({ hoveredId: 'column_a' as AnyNodeId }))
    expect(useViewer.getState().outliner.hoveredObjects).toEqual([object])
    expect(searched).toBe(0)
  } finally {
    await act(async () => useViewer.setState({ hoveredId: null }))
    await renderer.unmount()
  }
})

test('a row of the tree opens for a new selection only', async () => {
  const shelf = ShelfNode.parse({ id: 'shelf_a', parentId: level.id })
  storey([shelf, { ...column('a', 0), parentId: shelf.id }], '2d')
  view = await openView('2d')
  const { document, Element } = view.plan!.dom
  // Its own animations reject when they are called off; without them the row animates by itself.
  Reflect.deleteProperty(Element.prototype, 'animate')
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container as never)
  await act(async () => root.render(<RegistryTreeNode depth={0} nodeId={shelf.id} />))
  const chevron = () => container.querySelector('[aria-expanded]')!
  const open = () => chevron().getAttribute('aria-expanded') === 'true'
  const toggle = () => act(async () => (chevron() as never as HTMLButtonElement).click())
  try {
    if (open()) await toggle()
    await act(async () =>
      useViewer.getState().setSelection({ selectedIds: ['column_a' as AnyNodeId] }),
    )
    expect(open()).toBe(true)
    await toggle()
    expect(open()).toBe(false)
    // The pointer passes over something: the row stays as it was left.
    await act(async () => useViewer.setState({ hoveredId: shelf.id }))
    expect(open()).toBe(false)
  } finally {
    await act(async () => root.unmount())
  }
})

test('the palette answers when the level it last saw is gone', async () => {
  storey([], '3d')
  const renderer = await create(<EditorCommands />)
  try {
    const { when } = useCommandRegistry
      .getState()
      .actions.find(({ id }) => id === 'editor.level.delete')!
    await act(async () => useViewer.getState().setSelection({ levelId: 'level_gone' as never }))
    expect(when!()).toBe(false)
    useViewer.getState().setSelection({ buildingId: building.id, levelId: level.id })
  } finally {
    await renderer.unmount()
  }
})

test('a flight is painted as the stair it belongs to', () => {
  const stair = StairNode.parse({ id: 'stair_a', parentId: level.id })
  const flight = StairSegmentNode.parse({ id: 'sseg_a', parentId: stair.id })
  storey([stair, flight], '3d')
  expect(nodeRegistry.forNode(flight)?.capabilities.paint).toBeDefined()
  for (const { id } of [stair, flight])
    expect(resolvePaintTargetFromSelection({ nodes: nodes(), selectedId: id })).toBe('stair')
})
