import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  createSceneApi,
  emitter,
  LevelNode,
  nodeRegistry,
  registerNode,
  useScene,
} from '@pascal-app/core'
import {
  type EditorGridEvent,
  PlacementFamilyTool,
  RegistryToolProvider,
  useEditor,
  useInteractionScope,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { Html } from '@react-three/drei'
import { useThree } from '@react-three/fiber'
import { act, create } from '@react-three/test-renderer'
import type { ReactElement, ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { click as press } from '../__tests__/press-click'
import { builtinPlugin } from '../index'
import { pipeSegmentDefinition } from '../pipe-segment/definition'
import { ConnectionFeedback } from './connection-feedback'

type CapturedHtml = {
  center?: boolean
  position?: [number, number, number]
  children?: ReactNode
}

const building = BuildingNode.parse({ id: 'building_cf_test' })
const level = LevelNode.parse({ id: 'level_cf_test', parentId: building.id })

function Viewport() {
  const gl = useThree((state) => state.gl)
  gl.domElement.getBoundingClientRect = () =>
    ({ left: 0, top: 0, width: 400, height: 400 }) as DOMRect
  return null
}

function unwrapPortal(node: ReactNode): ReactElement {
  if (
    node &&
    typeof node === 'object' &&
    'children' in node &&
    'containerInfo' in node &&
    (node as { children?: ReactElement }).children
  ) {
    return (node as { children: ReactElement }).children
  }
  return node as ReactElement
}

describe('ConnectionFeedback route preview compactness and cursor offset', () => {
  const captured: CapturedHtml[] = []
  const globals = [
    'window',
    'document',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'IS_REACT_ACT_ENVIRONMENT',
  ] as const
  let savedGlobals: (PropertyDescriptor | undefined)[] = []
  let savedEditor: ReturnType<typeof useEditor.getState>
  let savedScope: ReturnType<typeof useInteractionScope.getState>
  let savedScene: ReturnType<typeof useScene.getState>
  let htmlSpy: ReturnType<typeof spyOn>
  let restoreRegistry: () => void

  let savedViewer: ReturnType<typeof useViewer.getState>
  beforeEach(() => {
    savedViewer = useViewer.getState()
    useViewer.getState().setSelection({ levelId: level.id, buildingId: building.id })
    savedGlobals = globals.map((name) => Object.getOwnPropertyDescriptor(globalThis, name))
    for (const [name, value] of [
      ['window', new EventTarget()],
      ['requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0)],
      ['cancelAnimationFrame', clearTimeout],
      ['document', { body: { nodeType: 1, style: {} } }],
      ['IS_REACT_ACT_ENVIRONMENT', true],
    ] as const) {
      Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
    }
    savedEditor = useEditor.getState()
    savedScope = useInteractionScope.getState()
    savedScene = useScene.getState()
    captured.length = 0
    htmlSpy = spyOn(
      Html as unknown as { render: (props: CapturedHtml) => ReactNode },
      'render',
    ).mockImplementation((props) => {
      captured.push(props)
      return null
    })
    restoreRegistry = nodeRegistry._snapshot()
    registerNode(pipeSegmentDefinition as never)
    useScene.setState({
      nodes: {
        [building.id]: { ...building, children: [level.id] },
        [level.id]: { ...level, children: [] },
      } as Record<AnyNodeId, AnyNode>,
      rootNodeIds: [building.id],
      dirtyNodes: new Set(),
      readOnly: false,
    })
  })

  afterEach(() => {
    useViewer.setState(savedViewer, true)
    htmlSpy.mockRestore()
    restoreRegistry?.()
    useInteractionScope.setState(savedScope, true)
    useEditor.setState(savedEditor, true)
    useScene.setState(savedScene, true)
    for (let i = 0; i < globals.length; i++) {
      const desc = savedGlobals[i]
      if (desc) Object.defineProperty(globalThis, globals[i]!, desc)
      else Reflect.deleteProperty(globalThis, globals[i]!)
    }
  })

  test('renders route preview on one compact line offset from the cursor in 3D and 2D', async () => {
    const renderer3d = await create(
      <ConnectionFeedback
        detail="2.08% · 1:48.0 · start → end (down) · 1.61 → 2.31 m"
        point={[1, 2.31, 3]}
        profile={{ diameter: 2 * 0.0254, system: 'waste' }}
        target={null}
      />,
    )
    const entry3d = captured.at(-1)
    expect(entry3d).toBeDefined()
    expect(entry3d?.center).toBeUndefined()
    expect(entry3d?.position).toEqual([0, 0, 0])
    // Plain route preview (no port snap, no error) does not place an extra sphere over the cursor.
    expect(renderer3d.scene.findAllByType('Mesh')).toHaveLength(0)

    const markup3d = renderToStaticMarkup(unwrapPortal(entry3d?.children))
    expect(markup3d).toContain('data-connection-feedback-offset')
    expect(markup3d).toContain('translate(18px, calc(-100% - 14px))')
    expect(markup3d).toContain('whitespace-nowrap')
    expect(markup3d).not.toContain('whitespace-normal')
    expect(markup3d).not.toContain('Route preview')
    expect(markup3d).toContain('2.08% · 1:48.0 · start → end (down) · 1.61 → 2.31 m')
    await renderer3d.unmount()

    captured.length = 0
    const renderer2d = await create(
      <ConnectionFeedback
        detail="2.08% · 1:48.0 · start → end (down) · 1.61 → 2.31 m"
        point={[1, 2.31, 3]}
        profile={{ diameter: 2 * 0.0254, system: 'waste' }}
        screen={{ x: 240, y: 180, depth: 0 }}
        target={null}
      />,
    )
    const entry2d = captured.at(-1)
    expect(entry2d).toBeDefined()
    const markup2d = renderToStaticMarkup(unwrapPortal(entry2d?.children))
    expect(markup2d).toContain('left:240px')
    expect(markup2d).toContain('top:180px')
    expect(markup2d).toContain('translate(18px, calc(-100% - 14px))')
    expect(markup2d).toContain('whitespace-nowrap')
    expect(markup2d).not.toContain('whitespace-normal')
    await renderer2d.unmount()
  })

  test('joins port compatibility with detail on one line and keeps the port marker sphere', async () => {
    const renderer = await create(
      <ConnectionFeedback
        detail="Level · no gravity fall · 0.50 → 0.50 m"
        point={[1, 0.5, 1]}
        profile={{ diameter: 2 * 0.0254, system: 'waste' }}
        target={{
          id: 'end',
          nodeId: 'pipe-segment_other' as AnyNodeId,
          position: [1, 0.5, 1],
          direction: [1, 0, 0],
          diameter: 2 * 0.0254,
          system: 'waste',
        }}
      />,
    )
    expect(renderer.scene.findAllByType('Mesh')).toHaveLength(1)
    const markup = renderToStaticMarkup(unwrapPortal(captured.at(-1)?.children))
    expect(markup).toContain('whitespace-nowrap')
    expect(markup).not.toContain('whitespace-normal')
    expect(markup).toContain(
      'Matching system and size: waste · Level · no gravity fall · 0.50 → 0.50 m',
    )
    await renderer.unmount()
  })

  test('DWV PipeSegmentTool emits the compact single-line route preview and is not a placement family', async () => {
    expect(pipeSegmentDefinition.placement).toBeUndefined()
    useEditor.setState({ mode: 'build', tool: 'pipe-segment', viewMode: '3d' })
    const renderer = await create(
      <RegistryToolProvider
        value={{
          activeLevelId: level.id,
          isCameraDragging: () => false,
          sceneApi: createSceneApi(useScene),
          selectNode: () => {},
          unit: 'metric',
        }}
      >
        <Viewport />
        <PlacementFamilyTool />
      </RegistryToolProvider>,
    )
    const at = (x: number, y: number, z: number): EditorGridEvent => ({
      position: [x, y, z],
      localPosition: [x, y, z],
      nativeEvent: {} as EditorGridEvent['nativeEvent'],
    })
    await act(async () => press('grid:click', at(0, 1.5, 0)))
    captured.length = 0
    await act(async () => {
      emitter.emit('grid:move', at(2, 1.5, 0))
      await new Promise(requestAnimationFrame)
    })

    const feedbackEntry = captured.find((entry) => {
      if (!entry.children) return false
      return renderToStaticMarkup(unwrapPortal(entry.children)).includes('data-connection-feedback')
    })
    expect(feedbackEntry).toBeDefined()
    expect(feedbackEntry?.center).toBeUndefined()
    const markup = renderToStaticMarkup(unwrapPortal(feedbackEntry?.children))
    expect(markup).toContain('data-connection-feedback-offset')
    expect(markup).toContain('whitespace-nowrap')
    expect(markup).not.toContain('whitespace-normal')
    expect(markup).not.toContain('Route preview')
    expect(markup).not.toContain('above level')
    expect(markup).toContain('→')
    await renderer.unmount()
  })

  test('every built-in placement-family definition declares a snapProfile', () => {
    const missing = (builtinPlugin.nodes ?? [])
      .filter((def) => def.placement && !def.snapProfile)
      .map((def) => def.kind)
    expect(missing).toEqual([])
  })
})
