import { afterEach, beforeEach, describe, expect, jest, mock, test } from 'bun:test'
import * as React from 'react'

mock.module('@radix-ui/react-use-layout-effect', () => ({
  useLayoutEffect: (...args: Parameters<typeof React.useLayoutEffect>) =>
    globalThis.document ? React.useLayoutEffect(...args) : undefined,
}))

import {
  type AnyNode,
  type AnyNodeId,
  BaseNode,
  BuildingNode,
  clearSceneHistory,
  LevelNode,
  nodeRegistry,
  nodeType,
  objectId,
  type ParamPresetOption,
  registerNode,
  useLiveNodeOverrides,
  useScene,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { Window } from 'happy-dom'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { z } from 'zod'
import { useInspectorExpanded } from '../../../lib/inspector-expanded'
import useEditor from '../../../store/use-editor'
import { MultiParametricInspector } from './multi-parametric-inspector'
import { InspectedNodesContext } from './panel-wrapper'
import { ParametricInspector } from './parametric-inspector'

let dom: Window
let root: Root
let container: HTMLElement
let restore: () => Promise<void>

const PresetFixtureSchema = BaseNode.extend({
  id: objectId('preset-fixture'),
  type: nodeType('preset-fixture'),
  width: z.number().default(1.0),
  height: z.number().default(1.5),
  framed: z.boolean().default(true),
})

type PresetFixtureNode = z.infer<typeof PresetFixtureSchema>

const FIXTURE_PRESETS: readonly ParamPresetOption<PresetFixtureNode>[] = [
  {
    id: 'compact',
    label: { id: 'test.preset.compact', message: 'Compact' },
    detail: '1.0 × 1.5 m',
    patch: { width: 1.0, height: 1.5, framed: true },
  },
  {
    id: 'wide',
    label: { id: 'test.preset.wide', message: 'Wide' },
    detail: (i18n) => `2.0 × 1.5 m (${i18n.getLocale()})`,
    patch: { width: 2.0, height: 1.5, framed: true },
  },
  {
    id: 'frameless',
    label: 'frameless',
    patch: { width: 1.4, height: 2.2, framed: false },
  },
]

beforeEach(() => {
  const restoreRegistry = nodeRegistry._snapshot()
  const scene = useScene.getState()
  const viewer = useViewer.getState()
  const editor = useEditor.getState()
  const inspector = useInspectorExpanded.getState()

  jest.useFakeTimers()
  dom = new Window({ url: 'http://localhost/' })
  Object.assign(dom.HTMLElement.prototype, {
    setPointerCapture() {},
    releasePointerCapture() {},
    hasPointerCapture: () => false,
  })
  const replaced = {
    window: dom,
    document: dom.document,
    Element: dom.Element,
    HTMLElement: dom.HTMLElement,
    HTMLInputElement: dom.HTMLInputElement,
    SVGElement: dom.SVGElement,
    Node: dom.Node,
    NodeFilter: dom.NodeFilter,
    Event: dom.Event,
    CustomEvent: dom.CustomEvent,
    InputEvent: dom.InputEvent,
    MouseEvent: dom.MouseEvent,
    PointerEvent: dom.PointerEvent,
    KeyboardEvent: dom.KeyboardEvent,
    FocusEvent: dom.FocusEvent,
    getComputedStyle: dom.getComputedStyle.bind(dom),
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    IS_REACT_ACT_ENVIRONMENT: true,
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
  }
  const g = globalThis as Record<string, unknown>
  const globals = Object.fromEntries(Object.keys(replaced).map((key) => [key, g[key]]))
  Object.assign(globalThis, replaced)

  nodeRegistry._reset()
  registerNode({
    kind: 'building',
    schemaVersion: 1,
    schema: BuildingNode,
    category: 'structure',
    defaults: () => ({ object: 'node', parentId: null, visible: true, metadata: {}, children: [] }),
    capabilities: { selectable: false, deletable: false, duplicable: false },
    presentation: { label: 'Building' },
    parametrics: { groups: [] },
  } as never)
  registerNode({
    kind: 'level',
    schemaVersion: 1,
    schema: LevelNode,
    category: 'structure',
    defaults: () => ({
      object: 'node',
      parentId: null,
      visible: true,
      metadata: {},
      level: 0,
      children: [],
    }),
    capabilities: { selectable: false, deletable: true, duplicable: false },
    presentation: { label: 'Level' },
    parametrics: { groups: [] },
  } as never)
  registerNode({
    kind: 'preset-fixture',
    schemaVersion: 1,
    schema: PresetFixtureSchema,
    category: 'structure',
    defaults: () => ({
      object: 'node',
      parentId: null,
      visible: true,
      metadata: {},
      width: 1.0,
      height: 1.5,
      framed: true,
    }),
    capabilities: { selectable: true, deletable: true, duplicable: false },
    presentation: { label: 'Preset fixture' },
    parametrics: {
      groups: [
        {
          label: 'Preset',
          fields: [
            {
              key: 'fixturePreset',
              kind: 'preset',
              presets: FIXTURE_PRESETS.map((preset) => ({
                ...preset,
                thumbnail: (active: boolean) =>
                  createElement('span', {
                    'data-preset-thumb': preset.id,
                    'data-thumb-active': String(active),
                  }),
              })),
            },
          ],
        },
        {
          label: 'Dimensions',
          fields: [
            { key: 'width', kind: 'number', unit: 'm', min: 0.3, max: 5, step: 0.1, default: 1.0 },
            { key: 'height', kind: 'number', unit: 'm', min: 0.3, max: 5, step: 0.1, default: 1.5 },
            { key: 'framed', kind: 'boolean', default: true },
          ],
        },
      ],
    },
  } as never)

  useInspectorExpanded.setState({ expanded: true, activeExtensionId: null })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)

  restore = async () => {
    await act(async () => root.unmount())
    jest.runOnlyPendingTimers()
    jest.useRealTimers()
    useLiveNodeOverrides.getState().clearAll()
    restoreRegistry()
    useScene.setState(scene)
    useViewer.setState(viewer, true)
    useEditor.setState(editor)
    useInspectorExpanded.setState(inspector, true)
    Object.assign(globalThis, globals)
    await dom.happyDOM.close()
  }
})

afterEach(async () => restore())

function seedFixtures(entries: Partial<PresetFixtureNode>[] = [{}]) {
  const building = BuildingNode.parse({ id: 'building_preset_test', children: [] })
  const level = LevelNode.parse({
    id: 'level_preset_test',
    parentId: building.id,
    level: 0,
    height: 3,
    children: [],
  })
  const fixtures = entries.map((overrides, index) =>
    PresetFixtureSchema.parse({
      id: `preset-fixture_test_${index}`,
      parentId: level.id,
      ...overrides,
    }),
  )
  useScene.setState({
    nodes: {},
    rootNodeIds: [],
    dirtyNodes: new Set(),
    readOnly: false,
    installedPlugins: [],
  })
  useScene.transaction(() => {
    useScene.document.transact({ origin: 'local', history: 'ignore' }, (tx) => {
      tx.createNodes([
        { node: building },
        { node: level, parentId: building.id },
        ...fixtures.map((node) => ({ node: node as unknown as AnyNode, parentId: level.id })),
      ])
    })
  })
  useViewer.getState().setSelection({
    buildingId: building.id,
    levelId: level.id,
    selectedIds: fixtures.map((f) => f.id as AnyNodeId),
    selectedSubId: null,
  })
  clearSceneHistory()
  return { building, level, fixtures }
}

async function editSlider(labelText: string, typedValue: string) {
  const button = container.querySelector(
    `button[aria-label="Edit ${labelText}"]`,
  ) as HTMLButtonElement | null
  expect(button, `Expected slider "${labelText}"`).not.toBeNull()
  await act(async () => {
    button!.click()
  })
  const input = container.querySelector(
    `input[aria-label="${labelText}"]`,
  ) as HTMLInputElement | null
  expect(input, `Expected input "${labelText}"`).not.toBeNull()
  await act(async () => {
    input!.dispatchEvent(new dom.FocusEvent('focusin', { bubbles: true }) as never)
    const setter = Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, 'value')?.set
    setter?.call(input, typedValue)
    input!.dispatchEvent(new dom.Event('input', { bubbles: true }) as never)
    input!.dispatchEvent(new dom.KeyboardEvent('keyup', { key: '0', bubbles: true }) as never)
  })
  await act(async () => {
    input!.dispatchEvent(new dom.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }) as never)
  })
}

describe('ParametricInspector preset field', () => {
  test('applies a preset patch in one undo step, renders thumbnails/details, and ignores re-clicking active preset', async () => {
    const { fixtures } = seedFixtures([{}])
    const nodeId = fixtures[0]!.id as AnyNodeId
    await act(async () => {
      root.render(
        <InspectedNodesContext.Provider value={[nodeId]}>
          <ParametricInspector nodeId={nodeId} />
        </InspectedNodesContext.Provider>,
      )
    })

    const compactBtn = container.querySelector('button[data-preset-id="compact"]') as HTMLButtonElement
    const framelessBtn = container.querySelector(
      'button[data-preset-id="frameless"]',
    ) as HTMLButtonElement
    expect(compactBtn).not.toBeNull()
    expect(framelessBtn).not.toBeNull()
    expect(compactBtn.getAttribute('aria-checked')).toBe('true')
    expect(framelessBtn.getAttribute('aria-checked')).toBe('false')
    expect(container.querySelector('[data-preset-status="custom"]')).toBeNull()
    expect(container.querySelector('[data-preset-thumb="compact"]')?.getAttribute('data-thumb-active')).toBe('true')
    expect(compactBtn.textContent).toContain('1.0 × 1.5 m')
    expect(framelessBtn.textContent).toContain('Frameless')

    // Re-clicking active preset is a no-op (no extra undo step or store write).
    let storeWrites = 0
    const stop = useScene.subscribe(() => storeWrites++)
    await act(async () => compactBtn.click())
    expect(storeWrites).toBe(0)
    expect(useScene.temporal.getState().pastStates).toHaveLength(0)

    // Clicking another preset applies all patch fields in ONE undo step.
    await act(async () => framelessBtn.click())
    stop()
    const after = useScene.getState().nodes[nodeId] as unknown as PresetFixtureNode
    expect(after.width).toBe(1.4)
    expect(after.height).toBe(2.2)
    expect(after.framed).toBe(false)
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
    expect(framelessBtn.getAttribute('aria-checked')).toBe('true')
    expect(compactBtn.getAttribute('aria-checked')).toBe('false')
    expect(container.querySelector('[data-preset-thumb="frameless"]')?.getAttribute('data-thumb-active')).toBe('true')

    // Single undo restores every patched field.
    await act(async () => {
      useScene.temporal.getState().undo()
    })
    const undone = useScene.getState().nodes[nodeId] as unknown as PresetFixtureNode
    expect(undone.width).toBe(1.0)
    expect(undone.height).toBe(1.5)
    expect(undone.framed).toBe(true)
    expect(compactBtn.getAttribute('aria-checked')).toBe('true')
  })

  test('presets with a picture show it over the label; one without, or one that does not load, shows a box', async () => {
    const def = nodeRegistry.get('preset-fixture')!
    registerNode({
      ...def,
      parametrics: {
        groups: [
          {
            label: 'Preset',
            fields: [
              {
                key: 'fixturePreset',
                kind: 'preset',
                presets: FIXTURE_PRESETS.map((preset) => ({
                  ...preset,
                  ...(preset.id !== 'wide' && { image: `/icons/fixture/${preset.id}.webp` }),
                })),
              },
            ],
          },
        ],
      },
    } as never)
    const nodeId = seedFixtures([{}]).fixtures[0]!.id as AnyNodeId
    await act(async () => root.render(<ParametricInspector nodeId={nodeId} />))
    const pictures = () =>
      [...container.querySelectorAll('button[data-preset-id]')].map((card) =>
        (card.firstElementChild as HTMLElement).dataset.presetPicture === 'image'
          ? card.querySelector('img')!.getAttribute('src')
          : (card.firstElementChild as HTMLElement).dataset.presetPicture,
      )
    expect(pictures()).toEqual([
      '/icons/fixture/compact.webp',
      'fallback',
      '/icons/fixture/frameless.webp',
    ])
    await act(
      async () =>
        void container
          .querySelector('button[data-preset-id="compact"] img')!
          .dispatchEvent(new dom.Event('error') as never),
    )
    expect(pictures()).toEqual(['fallback', 'fallback', '/icons/fixture/frameless.webp'])
  })

  test('produces zero store or override writes while hovering preset cards', async () => {
    const { fixtures } = seedFixtures([{}])
    const nodeId = fixtures[0]!.id as AnyNodeId
    await act(async () => {
      root.render(
        <InspectedNodesContext.Provider value={[nodeId]}>
          <ParametricInspector nodeId={nodeId} />
        </InspectedNodesContext.Provider>,
      )
    })

    let storeWrites = 0
    const stop = useScene.subscribe(() => storeWrites++)
    const buttons = [...container.querySelectorAll('button[role="radio"]')] as HTMLButtonElement[]
    expect(buttons).toHaveLength(3)

    await act(async () => {
      for (const button of buttons) {
        button.dispatchEvent(new dom.PointerEvent('pointerenter', { bubbles: false }) as never)
        button.dispatchEvent(new dom.PointerEvent('pointerover', { bubbles: true }) as never)
        button.dispatchEvent(new dom.PointerEvent('pointermove', { bubbles: true }) as never)
        button.dispatchEvent(new dom.MouseEvent('mouseenter', { bubbles: false }) as never)
        button.dispatchEvent(new dom.MouseEvent('mouseover', { bubbles: true }) as never)
        button.dispatchEvent(new dom.PointerEvent('pointerleave', { bubbles: false }) as never)
        button.dispatchEvent(new dom.MouseEvent('mouseleave', { bubbles: false }) as never)
      }
    })
    stop()

    expect(storeWrites).toBe(0)
    expect(useScene.temporal.getState().pastStates).toHaveLength(0)
    expect(useLiveNodeOverrides.getState().get(nodeId)).toBeUndefined()
  })

  test('shows "Custom" after editing a patched field and clears it when re-picking a preset', async () => {
    const { fixtures } = seedFixtures([{}])
    const nodeId = fixtures[0]!.id as AnyNodeId
    await act(async () => {
      root.render(
        <InspectedNodesContext.Provider value={[nodeId]}>
          <ParametricInspector nodeId={nodeId} />
        </InspectedNodesContext.Provider>,
      )
    })

    expect(container.querySelector('[data-preset-status="custom"]')).toBeNull()

    await editSlider('Width', '1.7')
    const status = container.querySelector('[data-preset-status="custom"]')
    expect(status).not.toBeNull()
    expect(status?.textContent?.trim()).toBe('Custom')
    for (const radio of container.querySelectorAll('button[role="radio"]')) {
      expect(radio.getAttribute('aria-checked')).toBe('false')
    }

    // Re-picking a preset restores active card and hides Custom.
    const wideBtn = container.querySelector('button[data-preset-id="wide"]') as HTMLButtonElement
    await act(async () => wideBtn.click())
    expect(container.querySelector('[data-preset-status="custom"]')).toBeNull()
    expect(wideBtn.getAttribute('aria-checked')).toBe('true')
  })

  test('is keyboard accessible with radiogroup semantics, roving tabindex, arrows, Home/End, and Enter/Space', async () => {
    const { fixtures } = seedFixtures([{}])
    const nodeId = fixtures[0]!.id as AnyNodeId
    await act(async () => {
      root.render(
        <InspectedNodesContext.Provider value={[nodeId]}>
          <ParametricInspector nodeId={nodeId} />
        </InspectedNodesContext.Provider>,
      )
    })

    const group = container.querySelector('[role="radiogroup"]')
    expect(group).not.toBeNull()
    expect(group?.getAttribute('aria-label')).toBe('Fixture preset')

    const radios = [...container.querySelectorAll('button[role="radio"]')] as HTMLButtonElement[]
    expect(radios).toHaveLength(3)
    expect(radios.map((r) => r.tabIndex)).toEqual([0, -1, -1])

    // ArrowRight moves focus and commits next preset in 1 undo step.
    clearSceneHistory()
    radios[0]!.focus()
    await act(async () => {
      radios[0]!.dispatchEvent(new dom.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }) as never)
    })
    expect(document.activeElement?.getAttribute('data-preset-id')).toBe('wide')
    expect(radios[1]!.getAttribute('aria-checked')).toBe('true')
    expect(radios.map((r) => r.tabIndex)).toEqual([-1, 0, -1])
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)

    // End jumps to last preset.
    await act(async () => {
      radios[1]!.dispatchEvent(new dom.KeyboardEvent('keydown', { key: 'End', bubbles: true }) as never)
    })
    expect(document.activeElement?.getAttribute('data-preset-id')).toBe('frameless')
    expect(radios[2]!.getAttribute('aria-checked')).toBe('true')

    // ArrowDown wraps from last to first.
    await act(async () => {
      radios[2]!.dispatchEvent(new dom.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }) as never)
    })
    expect(document.activeElement?.getAttribute('data-preset-id')).toBe('compact')
    expect(radios[0]!.getAttribute('aria-checked')).toBe('true')

    // ArrowLeft wraps from first to last.
    await act(async () => {
      radios[0]!.dispatchEvent(new dom.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }) as never)
    })
    expect(document.activeElement?.getAttribute('data-preset-id')).toBe('frameless')
    expect(radios[2]!.getAttribute('aria-checked')).toBe('true')

    // Home jumps back to first.
    await act(async () => {
      radios[2]!.dispatchEvent(new dom.KeyboardEvent('keydown', { key: 'Home', bubbles: true }) as never)
    })
    expect(document.activeElement?.getAttribute('data-preset-id')).toBe('compact')
    expect(radios[0]!.getAttribute('aria-checked')).toBe('true')

    // From Custom state, first radio is tabbable (tabIndex 0) and Space activates it in 1 undo step.
    await editSlider('Width', '1.8')
    expect(container.querySelector('[data-preset-status="custom"]')).not.toBeNull()
    expect(radios.map((r) => r.tabIndex)).toEqual([0, -1, -1])
    clearSceneHistory()
    radios[0]!.focus()
    await act(async () => {
      radios[0]!.dispatchEvent(new dom.KeyboardEvent('keydown', { key: ' ', bubbles: true }) as never)
    })
    expect(radios[0]!.getAttribute('aria-checked')).toBe('true')
    expect(container.querySelector('[data-preset-status="custom"]')).toBeNull()
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
  })

  test('MultiParametricInspector shows Mixed when presets disagree and applies to all nodes in one undo step', async () => {
    const { fixtures } = seedFixtures([
      { width: 1.0, height: 1.5, framed: true },
      { width: 2.0, height: 1.5, framed: true },
    ])
    await act(async () => {
      root.render(
        <InspectedNodesContext.Provider value={fixtures.map((f) => f.id as AnyNodeId)}>
          <MultiParametricInspector />
        </InspectedNodesContext.Provider>,
      )
    })

    expect(container.querySelector('[data-preset-status="mixed"]')?.textContent?.trim()).toBe('Mixed')

    clearSceneHistory()
    const framelessBtn = container.querySelector(
      'button[data-preset-id="frameless"]',
    ) as HTMLButtonElement
    await act(async () => framelessBtn.click())

    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
    expect(container.querySelector('[data-preset-status="mixed"]')).toBeNull()
    expect(framelessBtn.getAttribute('aria-checked')).toBe('true')
    for (const fixture of fixtures) {
      const node = useScene.getState().nodes[fixture.id as AnyNodeId] as unknown as PresetFixtureNode
      expect(node.width).toBe(1.4)
      expect(node.height).toBe(2.2)
      expect(node.framed).toBe(false)
    }
  })
})

test('key-matched Type presets stay selected after resizing another field', async () => {
  const def = nodeRegistry.get('preset-fixture')!
  const groups = def.parametrics!.groups!
  const preset = groups[0]!.fields[0]!
  registerNode({ ...def, parametrics: { ...def.parametrics, groups: [{ ...groups[0]!, fields: [{ ...preset, key: 'framed', match: 'key' } as never] }, ...groups.slice(1)] } })
  const { fixtures } = seedFixtures([{}])
  const nodeId = fixtures[0]!.id as AnyNodeId
  await act(async () => root.render(<InspectedNodesContext.Provider value={[nodeId]}><ParametricInspector nodeId={nodeId} /></InspectedNodesContext.Provider>))
  await editSlider('Height', '2.4m')
  expect(container.querySelector('button[data-preset-id="compact"]')?.getAttribute('aria-checked')).toBe('true')
  expect(container.querySelector('[data-preset-status="custom"]')).toBeNull()
})

test('multi-selection key-matched Type presets stay selected after resizing another field', async () => {
  const def = nodeRegistry.get('preset-fixture')!
  const groups = def.parametrics!.groups!
  const preset = groups[0]!.fields[0]!
  registerNode({ ...def, parametrics: { ...def.parametrics, groups: [{ ...groups[0]!, fields: [{ ...preset, key: 'framed', match: 'key' } as never] }, ...groups.slice(1)] } })
  const { fixtures } = seedFixtures([{}, {}])
  const nodeId = fixtures[0]!.id as AnyNodeId
  await act(async () => root.render(<InspectedNodesContext.Provider value={fixtures.map(node => node.id as AnyNodeId)}><MultiParametricInspector /></InspectedNodesContext.Provider>))
  await editSlider('Height', '2.4m')
  expect(container.querySelector('button[data-preset-id="compact"]')?.getAttribute('aria-checked')).toBe('true')
  expect(container.querySelector('[data-preset-status="custom"]')).toBeNull()
})
