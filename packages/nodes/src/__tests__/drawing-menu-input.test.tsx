import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import {
  CeilingNode,
  emitter,
  LevelNode,
  nodeRegistry,
  registerNode,
  SlabNode,
  useScene,
} from '@pascal-app/core'
import {
  DrawingFamilyTool,
  sceneLayout,
  useEditor,
  useInteractionScope,
  useKeyboard,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { Html } from '@react-three/drei'
import { act, create } from '@react-three/test-renderer'
import { isValidElement, type ReactNode } from 'react'
import * as ReactDOM from 'react-dom'
import { FloatingActionMenu } from '../../../editor/src/components/editor/floating-action-menu'
import { FloorplanRegistryActionMenu } from '../../../editor/src/components/editor-2d/floorplan-registry-action-menu'
import { ceilingDefinition } from '../ceiling/definition'
import { slabDefinition } from '../slab/definition'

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
function addHole(element: ReactNode): ((e: { stopPropagation(): void }) => void) | undefined {
  if (Array.isArray(element)) return element.map(addHole).find(Boolean)
  if (
    !isValidElement<{ onAddHole?: (e: { stopPropagation(): void }) => void; children?: ReactNode }>(
      element,
    )
  )
    return undefined
  return element.props.onAddHole ?? addHole(element.props.children)
}
for (const schema of [SlabNode, CeilingNode])
  for (const view of ['2d', '3d'] as const)
    test(`${schema === CeilingNode ? 'ceiling' : 'slab'} ${view} Add hole starts drawing without inserting a square, then commits one undo step`, async () => {
      const node = schema.parse({
        parentId: level.id,
        polygon: [
          [0, 0],
          [6, 0],
          [6, 6],
          [0, 6],
        ],
      })
      useScene.getState().createNode(node, level.id)
      useScene.temporal.getState().clear()
      useViewer.getState().setSelection({ selectedIds: [node.id] })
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
      try {
        if (view === '2d')
          await act(async () => {
            frames.splice(0).forEach((cb) => {
              cb(0)
            })
          })
        const handler = addHole(menu)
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
          await act(async () =>
            emitter.emit('grid:click', {
              position: [x!, 0, z!],
              localPosition: [x!, 0, z!],
              nativeEvent: { altKey: false } as never,
            }),
          )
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
