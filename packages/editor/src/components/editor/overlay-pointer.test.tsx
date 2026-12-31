import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNodeDefinition,
  type AnyNodeId,
  BuildingNode,
  ColumnNode,
  LevelNode,
  nodeRegistry,
  registerNode,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { TooltipProvider } from '@pascal-app/viewer/ui'
import { Window } from 'happy-dom'
import { act, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import * as three from 'three'
import { useCameraHintFocus } from '../../store/use-camera-hint-focus'
import useEditor from '../../store/use-editor'
import { FloatingLevelSelector } from '../ui/floating-level-selector'
import { ViewerCanvasControlsHint } from './camera-controls-hint'
import { FloatingActionMenu } from './floating-action-menu'

// What lies over the canvas takes the pointer where it is drawn as a control, and nowhere else.

const dom = new Window({ width: 390, height: 844 })
const ground = LevelNode.parse({
  id: 'level_ground',
  name: 'Lower',
  parentId: 'building_over',
  level: 0,
})
const upper = LevelNode.parse({
  id: 'level_upper',
  name: 'Upper',
  parentId: 'building_over',
  level: 1,
})
const column = ColumnNode.parse({ id: 'column_over', parentId: ground.id })
const building = BuildingNode.parse({ id: 'building_over', children: [ground.id, upper.id] })
let undo: (() => void)[]

beforeEach(() => {
  const globals = {
    window: dom,
    document: dom.document,
    IS_REACT_ACT_ENVIRONMENT: true,
    HTMLElement: dom.HTMLElement,
    Node: dom.Node,
    getComputedStyle: dom.getComputedStyle.bind(dom),
  }
  const before = Object.keys(globals).map((key) => [key, Reflect.get(globalThis, key)] as const)
  Object.assign(globalThis, globals)
  const [editor, viewer, scene, hintFocus] = [
    useEditor.getState(),
    useViewer.getState(),
    useScene.getState(),
    useCameraHintFocus.getState(),
  ]
  undo = [
    nodeRegistry._snapshot(),
    () => useEditor.setState(editor, true),
    () => useViewer.setState(viewer, true),
    () => useScene.setState(scene, true),
    () => useCameraHintFocus.setState(hintFocus, true),
    () => {
      for (const [key, value] of before) Reflect.set(globalThis, key, value)
    },
  ]
  useEditor.setState({ room: null })
  useCameraHintFocus.setState({ actions: null })
  registerNode({
    kind: 'column',
    elementBase: true,
    schemaVersion: 4,
    schema: ColumnNode,
    category: 'structure',
    defaults: () => ColumnNode.parse({}),
    capabilities: { selectable: {}, movable: { axes: ['x', 'z'] }, deletable: true },
  } as unknown as AnyNodeDefinition)
  useScene.getState().setScene(
    {
      [building.id]: building,
      [ground.id]: { ...ground, children: [column.id] },
      [upper.id]: upper,
      [column.id]: column,
    },
    [building.id],
  )
  useViewer.getState().setSelection({ buildingId: building.id, levelId: upper.id, selectedIds: [] })
  // Another test file in this process may have left a room open or the hint narrowed to nothing.
  useEditor.setState({ room: null })
  useCameraHintFocus.getState().focus(null)
})
afterEach(() => {
  for (const step of undo) step()
})

async function mount(children: ReactNode) {
  const host = dom.document.createElement('div')
  dom.document.body.append(host)
  const root = createRoot(host as unknown as HTMLElement)
  await act(async () => root.render(<TooltipProvider>{children}</TooltipProvider>))
  return {
    host,
    async dispose() {
      await act(async () => root.unmount())
      host.remove()
    },
  }
}

test('the camera hint takes the pointer on its close button only, and is not for a finger', async () => {
  const { host, dispose } = await mount(<ViewerCanvasControlsHint onDismiss={() => {}} />)
  try {
    const over = host.firstElementChild!
    expect(over.classList.contains('pointer-events-none')).toBe(true)
    expect(over.classList.contains('[@media(pointer:coarse)]:hidden')).toBe(true)
    const taking = [...over.querySelectorAll('.pointer-events-auto')]
    expect(taking.map((element) => element.tagName)).toEqual(['BUTTON'])
  } finally {
    await dispose()
  }
})

test('on a phone the level card is the current storey; a tap opens the stack, a choice closes it', async () => {
  const { host, dispose } = await mount(<FloatingLevelSelector />)
  const rows = () =>
    ['Upper', 'Lower'].filter((name) => host.querySelector(`button[title="${name}"]`))
  const tap = (name: string) =>
    act(async () => (host.querySelector(`button[title="${name}"]`) as never as HTMLElement).click())
  try {
    expect(rows()).toEqual(['Upper'])
    await tap('Upper')
    expect(rows()).toEqual(['Upper', 'Lower'])
    expect(useViewer.getState().selection.levelId).toBe(upper.id)
    await tap('Lower')
    expect(rows()).toEqual(['Lower'])
    expect(useViewer.getState().selection.levelId).toBe(ground.id)
  } finally {
    await dispose()
  }
})

test('the box the action menu is drawn in lets the pointer through; the menu itself takes it', async () => {
  const fiber = await import('@react-three/fiber')
  fiber.extend(three as never)
  useViewer.getState().setSelection({ levelId: ground.id, selectedIds: [column.id as AnyNodeId] })
  useEditor.setState({ mode: 'select', isFloorplanHovered: false } as never)
  const object = new three.Object3D()
  sceneRegistry.nodes.set(column.id, object)
  const host = dom.document.createElement('div')
  const canvas = dom.document.createElement('canvas')
  host.append(canvas)
  const root = fiber.createRoot({} as HTMLCanvasElement)
  try {
    await root.configure({
      gl: { render() {}, setSize() {}, setPixelRatio() {}, domElement: canvas } as never,
      frameloop: 'never',
      size: { width: 390, height: 400, top: 0, left: 0 },
    })
    await act(async () => {
      root.render(<FloatingActionMenu />)
    })
    let at = host.querySelector('button')!.parentElement!
    expect(at.classList.contains('pointer-events-auto')).toBe(true)
    const around: string[] = []
    for (at = at.parentElement!; at !== host; at = at.parentElement!)
      around.push((at as unknown as HTMLElement).style.pointerEvents)
    expect(around).toContain('none')
    expect(around).not.toContain('auto')
  } finally {
    await act(async () => root.unmount())
    sceneRegistry.nodes.delete(column.id)
  }
})
