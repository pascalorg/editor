import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { addIcon } from '@iconify/react'
import {
  type AnyNode,
  type AnyNodeDefinition,
  nodeRegistry,
  registerNode,
  useScene,
} from '@pascal-app/core'
import { TooltipProvider } from '@pascal-app/viewer/ui'
import { Window } from 'happy-dom'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { z } from 'zod'
import { create } from 'zustand'
import {
  DRAWING_OUTLINE_EXTENSION_KEY,
  type DrawingOutlineExtension,
  useDrawingOutline,
} from '../../../lib/drawing-outline'
import { defaultSnappingModeFor, SNAP_CONTEXTS } from '../../../lib/snapping-mode'
import useEditor from '../../../store/use-editor'
import useInteractionScope from '../../../store/use-interaction-scope'
import usePlacementPreview from '../../../store/use-placement-preview'
import { HelperManager } from './helper-manager'

const RESTORE_GLOBALS = [
  'window',
  'document',
  'navigator',
  'Node',
  'HTMLElement',
  'KeyboardEvent',
  'IS_REACT_ACT_ENVIRONMENT',
] as const

const TEST_KINDS = [
  'test-surface-item',
  'test-hosted-opening',
  'test-draw-area',
  'test-draw-path',
] as const

function makeTestDefinition(
  kind: (typeof TEST_KINDS)[number],
  config: {
    placement: NonNullable<AnyNodeDefinition['placement']>
    toolChoices?: AnyNodeDefinition['toolChoices']
    snapProfile: 'item' | 'structural'
    label: string
    defaults: Record<string, unknown>
    keyboardActions?: AnyNodeDefinition['keyboardActions']
  },
): AnyNodeDefinition {
  const schema = z.object({ id: z.string(), type: z.literal(kind) }).passthrough()
  return {
    kind,
    schemaVersion: 1,
    category: 'item',
    schema,
    defaults: () => ({ id: `${kind}_default`, type: kind, ...config.defaults }),
    capabilities: {},
    toolChoices: config.toolChoices,
    snapProfile: config.snapProfile,
    placement: config.placement,
    keyboardActions: config.keyboardActions,
    presentation: { label: config.label },
  } as unknown as AnyNodeDefinition
}

const surfaceItemDef = makeTestDefinition('test-surface-item', {
  snapProfile: 'item',
  label: 'Test Shelf',
  defaults: { position: [0, 0, 0], rotation: [0, 0, 0] },
  placement: {
    goesOn: [{ facing: 'up', takes: 'load', carries: false }],
    pose: 'vertical', parent: 'level',
  },
})

const hostedOpeningDef = makeTestDefinition('test-hosted-opening', {
  snapProfile: 'item',
  label: 'Test Window',
  defaults: {
    position: [0, 1, 0],
    windowType: 'fixed',
    frameStyle: 'standard',
  },
  keyboardActions: {
    r: {
      verb: 'flip',
      appliesTo: () => true,
      run: () => {},
    },
  },
  toolChoices: [
      {
        key: 'O',
        field: 'windowType',
        labels: ['Fixed', 'Casement'],
        patches: [{ windowType: 'fixed' }, { windowType: 'casement' }],
      },
      {
        key: 'L',
        field: 'frameStyle',
        labels: ['Standard', 'Slim'],
        patches: [{ frameStyle: 'standard' }, { frameStyle: 'slim' }],
        when: { windowType: 'fixed' },
      },
    ],
  placement: {
    goesOn: [{ facing: 'side', takes: 'light' }],
  },
})

const drawAreaDef = makeTestDefinition('test-draw-area', {
  snapProfile: 'structural',
  label: 'Test Slab',
  defaults: {
    polygon: [
      [0, 0],
      [2, 0],
      [2, 2],
      [0, 2],
    ],
  },
  placement: {
    family: 'draw-area',
    options: { holes: true, elevation: 'level' },
  },
})

const drawPathDef = makeTestDefinition('test-draw-path', {
  snapProfile: 'structural',
  label: 'Test Beam',
  defaults: { start: [0, 0], end: [2, 0] },
  placement: {
    family: 'draw-along-path',
    options: { ends: 'free', vertical: true, closable: false, single: true },
  },
})

const ALL_TEST_DEFS = [surfaceItemDef, hostedOpeningDef, drawAreaDef, drawPathDef] as const

describe('PlacementFamilyHelper snapping mode and family hints', () => {
  let dom: Window
  let container: HTMLElement
  let root: Root
  let prevGlobals: Map<string, PropertyDescriptor | undefined>
  let prevEditor: ReturnType<typeof useEditor.getState>
  let prevScope: ReturnType<typeof useInteractionScope.getState>
  let prevScene: ReturnType<typeof useScene.getState>
  let prevPreview: ReturnType<typeof usePlacementPreview.getState>
  let restoreRegistry: () => void

  beforeEach(() => {
    for (const icon of [
      'lucide:grid-2x2',
      'lucide:magnet',
      'lucide:triangle',
      'lucide:ban',
      'lucide:target',
      'lucide:copy-plus',
      'ph:arrow-fat-up',
      'ph:option',
      'ph:control',
      'ph:keyboard-return',
      'ph:backspace',
    ]) {
      addIcon(icon, { body: '<path d="" />' })
    }
    dom = new Window({ url: 'http://localhost/' })
    dom.matchMedia = (() => ({
      matches: false,
      media: '',
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
    })) as never
    prevGlobals = new Map(
      RESTORE_GLOBALS.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
    )
    Object.assign(globalThis, {
      window: dom,
      document: dom.document,
      navigator: dom.navigator,
      Node: dom.Node,
      HTMLElement: dom.HTMLElement,
      KeyboardEvent: dom.KeyboardEvent,
      IS_REACT_ACT_ENVIRONMENT: true,
    })
    prevEditor = useEditor.getState()
    prevScope = useInteractionScope.getState()
    prevScene = useScene.getState()
    prevPreview = usePlacementPreview.getState()

    restoreRegistry = nodeRegistry._snapshot()
    for (const def of ALL_TEST_DEFS) registerNode(def)
    const defaultSnapping = Object.fromEntries(
      SNAP_CONTEXTS.map((context) => [context, defaultSnappingModeFor(context)]),
    ) as ReturnType<typeof useEditor.getState>['snappingModeByContext']
    useEditor.setState({
      workspaceMode: 'edit',
      isFirstPersonMode: false,
      mode: 'select',
      tool: null,
      viewMode: '3d',
      movingNodeOrigin: null,
      gridSnapStep: 0.5,
      snappingModeByContext: defaultSnapping,
    })
    useInteractionScope.getState().end()
    usePlacementPreview.getState().clear()

    const domContainer = dom.document.createElement('div')
    dom.document.body.appendChild(domContainer)
    container = domContainer as unknown as HTMLElement
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => {
      root?.unmount()
    })
    restoreRegistry?.()
    usePlacementPreview.setState(prevPreview, true)
    useInteractionScope.setState(prevScope, true)
    useScene.setState(prevScene, true)
    useEditor.setState(prevEditor, true)
    for (const [key, desc] of prevGlobals) {
      if (desc) Object.defineProperty(globalThis, key, desc)
      else Reflect.deleteProperty(globalThis, key)
    }
  })

  const mountHelper = async () => {
    await act(async () => {
      root.render(
        <TooltipProvider>
          <HelperManager />
        </TooltipProvider>,
      )
    })
  }

  const snapButton = () =>
    container.querySelector<HTMLButtonElement>('[data-guide-target="snap-mode"]')
  const gridStepButton = () =>
    container.querySelector<HTMLButtonElement>('[data-guide-target="snap-grid-step"]')
  const clickButton = async (button: HTMLButtonElement | null) => {
    expect(button).not.toBeNull()
    await act(async () => {
      button!.click()
    })
  }

  const expandShortcuts = async () => {
    const toggle = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('More shortcuts'),
    )
    if (toggle) await clickButton(toggle)
  }

  test('a rectangle offers only its own keys, with the hint its kind gives for R', async () => {
    registerNode({
      ...drawAreaDef,
      kind: 'test-draw-rectangle',
      extensions: {
        [DRAWING_OUTLINE_EXTENSION_KEY]: {
          outlines: [{ source: 'rectangle' }, { source: 'room' }, { source: 'curve' }],
          turns: true,
        } satisfies DrawingOutlineExtension,
      },
      toolHints: [{ key: 'R', label: 'Ridge direction' }],
    } as never)
    await act(async () => useEditor.setState({ mode: 'build', tool: 'test-draw-rectangle' as never }))
    await mountHelper()
    await expandShortcuts()
    const text = () => container.textContent ?? ''
    for (const label of ['Free place', 'Ridge direction', 'Remove last point', 'Clear draft / exit'])
      expect(text()).toContain(label)
    for (const label of ['Finish', 'Next 15° ray']) expect(text()).not.toContain(label)
    // A picked room has no point to take back.
    await act(async () => useDrawingOutline.getState().choose('test-draw-rectangle', 'room'))
    expect(text()).not.toContain('Remove last point')
    // On a curve Esc takes back one point.
    await act(async () => useDrawingOutline.getState().choose('test-draw-rectangle', 'curve'))
    expect(text().match(/Remove last point/g)).toHaveLength(2)
    expect(text()).not.toContain('Clear draft / exit')
    useDrawingOutline.setState({ choice: {} })
  })

  test.each([
    {
      name: 'place-on-surface',
      def: surfaceItemDef,
      placingCycle: ['Snapping: Lines', 'Snapping: Grid', 'Snapping: Off', 'Snapping: Lines'],
      movingCycle: ['Snapping: Lines', 'Snapping: Grid', 'Snapping: Off', 'Snapping: Lines'],
      placingKeys: ['Free place', 'Rotate', 'Cancel'],
      movingKeys: ['Free place', 'Rotate', 'Cancel'],
      absentWhileMoving: ['Place once'],
    },
    {
      name: 'hosted-opening',
      def: hostedOpeningDef,
      placingCycle: ['Snapping: Lines', 'Snapping: Grid', 'Snapping: Off', 'Snapping: Lines'],
      movingCycle: ['Snapping: Lines', 'Snapping: Grid', 'Snapping: Off', 'Snapping: Lines'],
      placingKeys: ['Free place', 'Flip side', 'Fixed', 'Standard', 'Cancel'],
      movingKeys: ['Free place', 'Flip side', 'Fixed', 'Standard', 'Cancel'],
      absentWhileMoving: ['Place once'],
    },
    {
      name: 'draw-area',
      def: drawAreaDef,
      placingCycle: [
        'Snapping: Grid',
        'Snapping: Lines',
        'Snapping: Angles',
        'Snapping: Off',
        'Snapping: Grid',
      ],
      movingCycle: ['Snapping: Grid', 'Snapping: Lines', 'Snapping: Off', 'Snapping: Grid'],
      placingKeys: [
        'Free place',
        'Finish',
        'Remove last point',
        'Next 15° ray',
        'Clear draft / exit',
      ],
      movingKeys: ['Free place', 'Cancel'],
      absentWhileMoving: ['Finish', 'Remove last point', 'Next 15° ray', 'Place once'],
    },
    {
      name: 'draw-along-path',
      def: drawPathDef,
      placingCycle: [
        'Snapping: Grid',
        'Snapping: Lines',
        'Snapping: Angles',
        'Snapping: Off',
        'Snapping: Grid',
      ],
      movingCycle: ['Snapping: Grid', 'Snapping: Lines', 'Snapping: Off', 'Snapping: Grid'],
      placingKeys: [
        'Free place',
        'Go vertical',
        'Finish',
        'Remove last point',
        'Next 15° ray',
        'Clear draft / exit',
      ],
      movingKeys: ['Free place', 'Cancel'],
      absentWhileMoving: ['Go vertical', 'Finish', 'Remove last point', 'Place once'],
    },
  ])(
    '$name shows and cycles snapping mode alongside family keys while placing and moving in 3D and 2D',
    async ({ def, placingCycle, movingCycle, placingKeys, movingKeys, absentWhileMoving }) => {
      for (const viewMode of ['3d', '2d'] as const) {
        // 1. Placing
        await act(async () => {
          useEditor.setState({
            viewMode,
            mode: 'build',
            tool: def.kind as never,
            snappingModeByContext: Object.fromEntries(
              SNAP_CONTEXTS.map((context) => [context, defaultSnappingModeFor(context)]),
            ) as ReturnType<typeof useEditor.getState>['snappingModeByContext'],
          })
          useInteractionScope.getState().end()
        })
        await mountHelper()
        await expandShortcuts()

        for (const keyLabel of placingKeys) {
          expect(container.textContent).toContain(keyLabel)
        }
        expect(container.textContent).toContain('Place once')

        for (let i = 0; i < placingCycle.length; i++) {
          const expected = placingCycle[i]!
          expect(snapButton()?.textContent).toContain(expected)
          if (expected === 'Snapping: Grid') {
            expect(gridStepButton()?.textContent).toContain('Grid: 0.50')
          } else {
            expect(gridStepButton()).toBeNull()
          }
          if (i < placingCycle.length - 1) await clickButton(snapButton())
        }

        // 2. Moving an existing node
        const existingNode = def.schema.parse({
          ...def.defaults(),
          id: `${def.kind}_existing`,
          type: def.kind,
        }) as AnyNode
        await act(async () => {
          useEditor.setState({
            viewMode,
            mode: 'select',
            tool: null,
            snappingModeByContext: Object.fromEntries(
              SNAP_CONTEXTS.map((context) => [context, defaultSnappingModeFor(context)]),
            ) as ReturnType<typeof useEditor.getState>['snappingModeByContext'],
          })
          useEditor.getState().setMovingNode(existingNode)
          useEditor.getState().setMovingNodeOrigin(viewMode)
        })
        await mountHelper()
        await expandShortcuts()

        for (const keyLabel of movingKeys) {
          expect(container.textContent).toContain(keyLabel)
        }
        for (const absent of absentWhileMoving) {
          expect(container.textContent).not.toContain(absent)
        }

        for (let i = 0; i < movingCycle.length; i++) {
          const expected = movingCycle[i]!
          expect(snapButton()?.textContent).toContain(expected)
          if (expected === 'Snapping: Grid') {
            expect(gridStepButton()?.textContent).toContain('Grid: 0.50')
          } else {
            expect(gridStepButton()).toBeNull()
          }
          if (i < movingCycle.length - 1) await clickButton(snapButton())
        }

        await act(async () => {
          useEditor.getState().setMovingNode(null)
        })
      }
    },
  )

  test('a draw kind that is not ready (a lawn set to paint) shows its own tool hints, live', async () => {
    const authoring = create<{ mode: 'area' | 'brush' }>(() => ({ mode: 'brush' }))
    let subscriptions = 0
    const subscribe = (callback: () => void) => authoring.subscribe(callback)
    const subscribeOption = (callback: () => void) => {
      subscriptions++
      return authoring.subscribe(callback)
    }
    const painting = { subscribe, value: () => authoring.getState().mode === 'brush' }
    registerNode({
      ...drawAreaDef,
      kind: 'test-draw-area',
      toolReady: () => authoring.getState().mode === 'area',
      toolOptions: [
        { id: 'mode', label: 'Mode', choices: [], subscribe: subscribeOption, value: () => authoring.getState().mode, set() {} },
      ],
      toolHints: [{ key: 'Drag', label: 'Paint one stroke', visible: painting }],
    } as unknown as AnyNodeDefinition)
    await act(async () => {
      useEditor.setState({ viewMode: '2d', mode: 'build', tool: 'test-draw-area' as never })
    })
    await mountHelper()
    await expandShortcuts()
    expect(container.textContent).toContain('Paint one stroke')
    expect(container.textContent).not.toContain('Remove last point')
    await act(async () => authoring.setState({ mode: 'area' }))
    await expandShortcuts()
    expect(container.textContent).toContain('Remove last point')
    expect(container.textContent).not.toContain('Paint one stroke')
    await act(async () => authoring.setState({ mode: 'brush' }))
    // The readiness hook subscribes once, not on every render.
    const readinessSubscriptions = subscriptions
    await act(async () => authoring.setState({ mode: 'area' }))
    await act(async () => authoring.setState({ mode: 'brush' }))
    expect(subscriptions).toBe(readinessSubscriptions)
  })
})
