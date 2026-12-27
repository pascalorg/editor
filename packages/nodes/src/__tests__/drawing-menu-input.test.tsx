import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import {
  CeilingNode,
  LevelNode,
  nodeRegistry,
  registerNode,
  SlabNode,
  useScene,
  WallNode,
  ZoneNode,
} from '@pascal-app/core'
import {
  DrawingFamilyTool,
  FloorplanNodePreview,
  sceneLayout,
  useEditor,
  useInteractionScope,
  useKeyboard,
  usePlacementPreview,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { Html } from '@react-three/drei'
import { act, create } from '@react-three/test-renderer'
import { isValidElement, type ReactNode } from 'react'
import * as ReactDOM from 'react-dom'
import { FloatingActionMenu } from '../../../editor/src/components/editor/floating-action-menu'
import { QuickActionRow } from '../../../editor/src/components/editor/quick-action-row'
import { FloorplanRegistryActionMenu } from '../../../editor/src/components/editor-2d/floorplan-registry-action-menu'
import { renderCurrentMarkup } from '../../../editor/src/test-utils/render-current-markup'
import { ceilingDefinition } from '../ceiling/definition'
import { slabDefinition } from '../slab/definition'
import { wallDefinition } from '../wall/definition'
import { click as clickOn } from './press-click'

let restore: () => void
let html: ReturnType<typeof spyOn>, portal: ReturnType<typeof spyOn>
let menu: ReactNode
let frames: FrameRequestCallback[]
const level = LevelNode.parse({ id: 'level_hole_menu' })
beforeEach(() => {
  const editor = useEditor.getState(),
    viewer = useViewer.getState(),
    scene = useScene.getState()
  const registry = nodeRegistry._snapshot()
  const globals = Object.fromEntries(
    ['window', 'document', 'requestAnimationFrame', 'cancelAnimationFrame'].map((k) => [
      k,
      Object.getOwnPropertyDescriptor(globalThis, k),
    ]),
  )
  restore = () => {
    registry()
    useEditor.setState(editor)
    useViewer.setState(viewer)
    useScene.setState(scene)
    for (const [k, v] of Object.entries(globals)) {
      if (v) Object.defineProperty(globalThis, k, v)
      else Reflect.deleteProperty(globalThis, k)
    }
  }
  registerNode(slabDefinition)
  registerNode(ceilingDefinition)
  frames = []
  Object.assign(globalThis, {
    window: Object.assign(new EventTarget(), {
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    }),
    document: {
      body: { style: {} },
      querySelector: () => ({
        ownerSVGElement: {},
        getScreenCTM: () => ({}),
        querySelector: () => ({ getBoundingClientRect: () => ({ left: 0, top: 0, width: 10 }) }),
      }),
    },
    requestAnimationFrame: (cb: FrameRequestCallback) => {
      frames.push(cb)
      return frames.length
    },
    cancelAnimationFrame() {},
  })
  menu = null
  html = spyOn(
    Html as unknown as { render: (p: { children: ReactNode }) => ReactNode },
    'render',
  ).mockImplementation((p) => {
    menu = p.children
    return null
  })
  portal = spyOn(ReactDOM, 'createPortal').mockImplementation((children) => {
    menu = children
    return null as never
  })
  useScene.getState().setScene({ [level.id]: level }, [level.id])
  useScene.getState().invalidateHydration()
  useInteractionScope.getState().end()
  useViewer.getState().setSelection({ levelId: level.id, selectedIds: [] })
  useEditor.setState({ mode: 'select', tool: null, workspaceMode: 'edit' })
})
afterEach(() => {
  html.mockRestore()
  portal.mockRestore()
  useInteractionScope.getState().end()
  restore()
})
function Keyboard() {
  useKeyboard()
  return null
}
type Press = (e: { stopPropagation(): void }) => void
/** The quick action rows an action menu holds, as the elements they draw. */
function Rows({ of, into }: { of: ReactNode; into: ReactNode[] }) {
  const rows: { nodeId: never }[] = []
  const walk = (element: ReactNode) => {
    if (Array.isArray(element)) return element.forEach(walk)
    if (!isValidElement<{ nodeId: never; children?: ReactNode }>(element)) return
    if (element.type === QuickActionRow) rows.push(element.props)
    else walk(element.props.children)
  }
  walk(of)
  // One row a menu: the hooks it runs are this component's.
  into.push(QuickActionRow(rows[0] ?? { nodeId: null }))
  return null
}
function button(element: ReactNode, label: string): Press | undefined {
  if (Array.isArray(element)) return element.map((e) => button(e, label)).find(Boolean)
  if (!isValidElement<{ 'aria-label'?: string; onClick?: Press; children?: ReactNode }>(element))
    return undefined
  return element.props['aria-label'] === label
    ? element.props.onClick
    : button(element.props.children, label)
}
async function menuButton(label: string) {
  const drawn: ReactNode[] = []
  const rows = await create(<Rows into={drawn} of={menu} />)
  await rows.unmount()
  return button(drawn, label)
}
async function mountMenu(view: '2d' | '3d') {
  useEditor.setState({
    isFloorplanHovered: view === '2d',
    viewLayouts: { edit: sceneLayout(view) },
  })
  const renderer = await create(
    <>
      <Keyboard />
      {view === '2d' ? <FloorplanRegistryActionMenu /> : <FloatingActionMenu />}
      <DrawingFamilyTool headless={view === '2d'} />
    </>,
  )
  if (view === '2d')
    await act(async () => {
      frames.splice(0).forEach((cb) => {
        cb(0)
      })
    })
  return renderer
}
const gridClick = (x: number, z: number) =>
  act(async () =>
    clickOn('grid:click', {
      position: [x, 0, z],
      localPosition: [x, 0, z],
      nativeEvent: { altKey: false } as never,
    }),
  )
const square: [number, number][] = [
  [0, 0],
  [6, 0],
  [6, 6],
  [0, 6],
]

for (const view of ['2d', '3d'] as const) {
  test(`${view}: a base plate takes a hole from the same menu`, async () => {
    const plate = SlabNode.parse({ parentId: level.id, polygon: square, plateRole: 'base' })
    useScene.getState().createNode(plate, level.id)
    useViewer.getState().setSelection({ selectedIds: [plate.id] })
    const renderer = await mountMenu(view)
    try {
      const add = (await menuButton('Add hole'))!
      await act(async () => add({ stopPropagation() {} }))
      expect(useInteractionScope.getState().scope).toMatchObject({
        nodeId: plate.id,
        reshape: 'hole',
        holeIndex: -1,
      })
    } finally {
      await renderer.unmount()
    }
  })

  test(`${view}: a rectangle over a mezzanine's ceiling is two clicks`, async () => {
    const zone = ZoneNode.parse({
      id: 'zone_mezzanine',
      parentId: level.id,
      name: 'Loft',
      spaceRole: 'room',
      polygon: square,
      floor: { support: 'open' },
    })
    const over = CeilingNode.parse({
      parentId: level.id,
      polygon: square,
      boundary: 'auto',
      zoneId: zone.id,
    })
    useScene.setState({
      nodes: { ...useScene.getState().nodes, [zone.id]: zone, [over.id]: over },
    })
    useScene.temporal.getState().clear()
    useViewer.getState().setSelection({ selectedIds: [over.id] })
    const renderer = await mountMenu(view)
    try {
      const cut = (await menuButton('Cut opening: rectangle'))!
      await act(async () => cut({ stopPropagation() {} }))
      await gridClick(1, 1)
      await gridClick(3, 2)
      expect(useScene.document.get(over.id)).toMatchObject({
        holes: [
          [
            [1, 1],
            [3, 1],
            [3, 2],
            [1, 2],
          ],
        ],
        holeMetadata: [{ source: 'manual' }],
      })
      expect(useInteractionScope.getState().scope.kind).toBe('idle')
      expect(useScene.temporal.getState().pastStates).toHaveLength(1)
    } finally {
      await renderer.unmount()
    }
  })
}

for (const schema of [SlabNode, CeilingNode])
  for (const view of ['2d', '3d'] as const)
    test(`${schema === CeilingNode ? 'ceiling' : 'slab'} ${view} Add hole starts drawing without inserting a square, then commits one undo step`, async () => {
      const node = schema.parse({ parentId: level.id, polygon: square })
      useScene.getState().createNode(node, level.id)
      useScene.temporal.getState().clear()
      useViewer.getState().setSelection({ selectedIds: [node.id] })
      const renderer = await mountMenu(view)
      try {
        const handler = await menuButton('Add hole')
        expect(handler).toBeDefined()
        await act(async () => handler!({ stopPropagation() {} }))
        expect((useScene.document.get(node.id) as SlabNode).holes).toEqual([])
        expect(useInteractionScope.getState().scope).toMatchObject({
          kind: 'reshaping',
          reshape: 'hole',
          holeIndex: -1,
        })
        for (const [x, z] of [
          [1, 1],
          [3, 1],
          [3, 3],
          [1, 3],
        ])
          await gridClick(x!, z!)
        await act(async () => {
          window.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Enter' }))
        })
        expect((useScene.document.get(node.id) as SlabNode).holes).toEqual([
          [
            [1, 1],
            [3, 1],
            [3, 3],
            [1, 3],
          ],
        ])
        expect(useScene.temporal.getState().pastStates).toHaveLength(1)
        useScene.temporal.getState().undo()
        expect((useScene.document.get(node.id) as SlabNode).holes).toEqual([])
      } finally {
        await renderer.unmount()
      }
    })

test('a hole being drawn in plan shows in the slab it is cut from', async () => {
  const slab = SlabNode.parse({ parentId: level.id, polygon: square })
  useScene.getState().createNode(slab, level.id)
  useViewer.getState().setSelection({ selectedIds: [slab.id] })
  const renderer = await mountMenu('2d')
  try {
    const add = (await menuButton('Add hole'))!
    await act(async () => add({ stopPropagation() {} }))
    await gridClick(1, 1)
    await gridClick(3, 1)
    await gridClick(3, 3)
    const drawn = usePlacementPreview.getState().node!
    expect(drawn.id).toBe(slab.id)
    expect(renderCurrentMarkup(<FloorplanNodePreview node={drawn} />)).toContain('<path')
  } finally {
    await renderer.unmount()
  }
})
test('Curve on a wall in 3D leaves it selected, so its bend handle is there to drag', async () => {
  registerNode(wallDefinition)
  const wall = WallNode.parse({ parentId: level.id, start: [0, 0], end: [4, 0], height: 3 })
  useScene.getState().createNode(wall, level.id)
  useViewer.getState().setSelection({ selectedIds: [wall.id] })
  const renderer = await mountMenu('3d')
  try {
    const onCurve = (element: ReactNode): Press | undefined => {
      if (Array.isArray(element)) return element.map(onCurve).find(Boolean)
      if (!isValidElement<{ onCurve?: Press; children?: ReactNode }>(element)) return undefined
      return element.props.onCurve ?? onCurve(element.props.children)
    }
    await act(async () => onCurve(menu)!({ stopPropagation() {} }))
    expect(useInteractionScope.getState().scope).toMatchObject({
      nodeId: wall.id,
      reshape: 'curve',
    })
    expect(useViewer.getState().selection.selectedIds).toEqual([wall.id])
  } finally {
    await renderer.unmount()
  }
})
