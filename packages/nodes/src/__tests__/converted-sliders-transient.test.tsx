import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test'
import {
  type AnyNodeId,
  BeamNode,
  BuildingNode,
  ColumnNode,
  clearSceneHistory,
  DuctSegmentNode,
  FenceNode,
  LevelNode,
  nodeRegistry,
  PipeSegmentNode,
  registerNode,
  StairNode,
  useLiveNodeOverrides,
  useScene,
} from '@pascal-app/core'
import { familyVersionFields } from '@pascal-app/core/scene-migrations'
import {
  Inspector as ParametricInspector,
  useEditor,
  useInspectorExpanded,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { Window } from 'happy-dom'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { beamDefinition } from '../beam/definition'
import { columnDefinition } from '../column/definition'
import { ductSegmentDefinition } from '../duct-segment/definition'
import DuctEditInspector from '../duct-segment/edit-inspector'
import { FencePathEditor } from '../fence/inspector-editors'
import RunHangerInspector from '../shared/run-hanger-inspector'
import { stairDefinition } from '../stair/definition'

let dom: Window
let root: Root
let container: HTMLElement
let restore: () => Promise<void>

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
    Event: dom.Event,
    FocusEvent: dom.FocusEvent,
    MouseEvent: dom.MouseEvent,
    PointerEvent: dom.PointerEvent,
    KeyboardEvent: dom.KeyboardEvent,
    Node: dom.Node,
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
    clearSceneHistory()
    Object.assign(globalThis, globals)
    await dom.happyDOM.close()
  }
})

afterEach(async () => restore())

function findDragHandle(labelText: string, index = 0): HTMLElement {
  const buttons = [
    ...container.querySelectorAll<HTMLButtonElement>(`button[aria-label="Edit ${labelText}"]`),
  ]
  const button = buttons[index]
  expect(button, `Expected slider button "Edit ${labelText}" at index ${index}`).toBeDefined()
  const row = button!.closest('.group') as HTMLElement | null
  expect(row).not.toBeNull()
  const handle = row!.querySelector('.cursor-ew-resize') as HTMLElement | null
  expect(handle).not.toBeNull()
  return handle!
}

async function dragAndEscape(handle: HTMLElement, deltaX = 40) {
  await act(async () => {
    handle.dispatchEvent(
      new dom.PointerEvent('pointerdown', { clientX: 100, pointerId: 1, bubbles: true }) as never,
    )
    handle.dispatchEvent(
      new dom.PointerEvent('pointermove', {
        clientX: 100 + deltaX,
        pointerId: 1,
        bubbles: true,
      }) as never,
    )
  })
}

async function pressEscape() {
  await act(async () => {
    window.dispatchEvent(
      new dom.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }) as never,
    )
  })
}

async function dragAndCommit(handle: HTMLElement, deltaX = 40) {
  await act(async () => {
    handle.dispatchEvent(
      new dom.PointerEvent('pointerdown', { clientX: 100, pointerId: 2, bubbles: true }) as never,
    )
    handle.dispatchEvent(
      new dom.PointerEvent('pointermove', {
        clientX: 100 + deltaX,
        pointerId: 2,
        bubbles: true,
      }) as never,
    )
  })
  return async () => {
    await act(async () => {
      handle.dispatchEvent(
        new dom.PointerEvent('pointerup', {
          clientX: 100 + deltaX,
          pointerId: 2,
          bubbles: true,
        }) as never,
      )
    })
  }
}

async function typeSliderValue(ariaLabel: string, text: string) {
  const button = container.querySelector<HTMLButtonElement>(
    `button[aria-label="Edit ${ariaLabel}"]`,
  )
  expect(button, `Expected edit button for "${ariaLabel}"`).not.toBeNull()
  await act(async () => button!.click())
  const input = container.querySelector<HTMLInputElement>(`input[aria-label="${ariaLabel}"]`)
  expect(input, `Expected input for "${ariaLabel}"`).not.toBeNull()
  await act(async () => {
    input!.dispatchEvent(new dom.FocusEvent('focusin', { bubbles: true }) as never)
    const setter = Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, 'value')?.set
    setter?.call(input, text)
    input!.dispatchEvent(new dom.Event('input', { bubbles: true }) as never)
    input!.dispatchEvent(new dom.KeyboardEvent('keyup', { key: '5', bubbles: true }) as never)
  })
  await act(async () => {
    input!.dispatchEvent(new dom.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }) as never)
  })
}

describe('converted slider controls preview transiently, cancel cleanly on Escape, and commit once', () => {
  test('FencePathEditor X scrub writes zero store updates during drag, cancels cleanly on Escape, and commits on release', async () => {
    const level = LevelNode.parse({ id: 'level_fence_r3' })
    const fence = FenceNode.parse({
      id: 'fence_r3',
      parentId: level.id,
      start: [0, 0],
      end: [4, 0],
      path: [
        [0, 0],
        [4, 0],
      ],
    })
    useScene
      .getState()
      .setScene({ [level.id]: { ...level, children: [fence.id] }, [fence.id]: fence }, [level.id])
    useScene.getState().invalidateHydration()
    clearSceneHistory()

    const Wrapper = () => {
      const liveFence = useScene((s) => s.nodes[fence.id] as FenceNode)
      return (
        <FencePathEditor
          node={liveFence}
          onUpdate={(patch) => useScene.getState().updateNode(fence.id, patch)}
        />
      )
    }

    await act(async () => root.render(<Wrapper />))
    const handle = findDragHandle('X', 0)

    let storeWrites = 0
    const stop = useScene.subscribe(() => storeWrites++)
    const beforeNode = useScene.getState().nodes[fence.id] as FenceNode

    await dragAndEscape(handle, 40)
    expect(storeWrites).toBe(0)
    expect(useScene.getState().nodes[fence.id]).toBe(beforeNode)
    expect((useScene.getState().nodes[fence.id] as FenceNode).path).toEqual([
      [0, 0],
      [4, 0],
    ])
    expect(useLiveNodeOverrides.getState().get(fence.id)?.path).toBeDefined()

    await pressEscape()
    expect(storeWrites).toBe(0)
    expect(useScene.getState().nodes[fence.id]).toBe(beforeNode)
    expect((useScene.getState().nodes[fence.id] as FenceNode).path).toEqual([
      [0, 0],
      [4, 0],
    ])
    expect(useLiveNodeOverrides.getState().get(fence.id)).toBeUndefined()
    expect(useScene.temporal.getState().pastStates).toHaveLength(0)

    const release = await dragAndCommit(handle, 40)
    expect(storeWrites).toBe(0)
    await release()
    stop()
    expect((useScene.getState().nodes[fence.id] as FenceNode).path?.[0]?.[0]).toBeCloseTo(0.5, 4)
    expect(useLiveNodeOverrides.getState().get(fence.id)).toBeUndefined()
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
  })

  test('RunHangerInspector position scrub writes zero store updates during drag, cancels cleanly on Escape, and commits on release', async () => {
    const level = LevelNode.parse({ id: 'level_hanger_r3' })
    const pipe = PipeSegmentNode.parse({
      id: 'pipe-segment_r3',
      parentId: level.id,
      path: [
        [0, 2, 0],
        [4, 2, 0],
      ],
      autoHangers: true,
      hangerSpacing: 2,
    })
    useScene
      .getState()
      .setScene(
        { [level.id]: { ...level, children: [pipe.id] }, [pipe.id]: pipe },
        [level.id],
        familyVersionFields(),
      )
    useScene.getState().invalidateHydration()
    clearSceneHistory()

    const Wrapper = () => {
      const livePipe = useScene((s) => s.nodes[pipe.id] as PipeSegmentNode)
      return <RunHangerInspector node={livePipe} />
    }

    await act(async () => root.render(<Wrapper />))
    const handle = findDragHandle('Hanger 1 position in metres', 0)

    let storeWrites = 0
    const stop = useScene.subscribe(() => storeWrites++)
    const beforeNode = useScene.getState().nodes[pipe.id] as PipeSegmentNode

    await dragAndEscape(handle, 20)
    expect(storeWrites).toBe(0)
    expect(useScene.getState().nodes[pipe.id]).toBe(beforeNode)
    expect(useLiveNodeOverrides.getState().get(pipe.id)?.hangerOverrides).toBeDefined()

    await pressEscape()
    expect(storeWrites).toBe(0)
    expect(useScene.getState().nodes[pipe.id]).toBe(beforeNode)
    expect(useLiveNodeOverrides.getState().get(pipe.id)).toBeUndefined()
    expect(useScene.temporal.getState().pastStates).toHaveLength(0)

    const release = await dragAndCommit(handle, 20)
    expect(storeWrites).toBe(0)
    await release()
    stop()
    expect(
      Object.values(
        (useScene.getState().nodes[pipe.id] as PipeSegmentNode).hangerOverrides ?? {},
      )[0]?.fraction,
    ).toBeDefined()
    expect(useLiveNodeOverrides.getState().get(pipe.id)).toBeUndefined()
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
  })

  test('inch widths, plies and Add posts use the current beam and one undo per action', async () => {
    const level = LevelNode.parse({ id: 'level_plan', height: 3 })
    const beam = BeamNode.parse({
      id: 'beam_plan',
      parentId: level.id,
      start: [0, 0],
      end: [6, 0],
      depth: 0.2,
      topElevation: 2.7,
    })
    useScene
      .getState()
      .setScene({ [level.id]: { ...level, children: [beam.id] }, [beam.id]: beam }, [level.id])
    useScene.getState().invalidateHydration()
    clearSceneHistory()
    registerNode(beamDefinition)
    registerNode(columnDefinition)
    useViewer.setState({ unit: 'imperial' })
    useViewer.getState().setSelection({ levelId: level.id, selectedIds: [beam.id] })
    await act(async () => root.render(<ParametricInspector nodeId={beam.id} />))
    const current = () => useScene.getState().nodes[beam.id] as BeamNode
    const click = async (text: string) => {
      const button = [...container.querySelectorAll('button')].find(
        (b) => b.textContent?.trim() === text,
      )
      expect(button, text).toBeDefined()
      await act(async () => button!.click())
    }
    await typeSliderValue('Width', '1.75')
    expect(current().width).toBeCloseTo(1.75 * 0.0254, 7)
    await click('3 plies')
    expect(current().plies).toBe(3)
    expect(current().width).toBeCloseTo(3 * 1.75 * 0.0254, 7)
    clearSceneHistory()
    await click('Add posts')
    const posts = () =>
      Object.values(useScene.getState().nodes).filter((n) => n.type === 'column') as ColumnNode[]
    const ids = posts().map((p) => p.id)
    expect(ids.length).toBeGreaterThanOrEqual(2)
    for (const p of posts())
      expect(p).toMatchObject({ height: 2.5, role: 'post', containedIn: level.id })
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
    await click('Add posts')
    expect(posts().map((p) => p.id)).toEqual(ids)
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
    await act(async () => {
      useScene.temporal.getState().undo()
    })
    expect(posts()).toHaveLength(0)
    await act(async () => {
      useScene.temporal.getState().redo()
    })
    expect(posts().map((p) => p.id)).toEqual(ids)
  })

  test('Generated beam Top elevation scrub previews transiently, cancels on Escape, and commits on release', async () => {
    const level = LevelNode.parse({ id: 'level_beam_r3', height: 3 })
    const beam = BeamNode.parse({
      id: 'beam_r3',
      parentId: level.id,
      start: [0, 0],
      end: [4, 0],
      topElevation: 2.5,
    })
    useScene
      .getState()
      .setScene({ [level.id]: { ...level, children: [beam.id] }, [beam.id]: beam }, [level.id])
    useScene.getState().invalidateHydration()
    useViewer.getState().setSelection({ levelId: level.id, selectedIds: [beam.id] })
    clearSceneHistory()

    registerNode(beamDefinition)
    await act(async () => root.render(<ParametricInspector nodeId={beam.id} />))
    const handle = findDragHandle('Top elevation')

    let storeWrites = 0
    const stop = useScene.subscribe(() => storeWrites++)
    const beforeNode = useScene.getState().nodes[beam.id] as BeamNode

    await dragAndEscape(handle, 40)
    expect(storeWrites).toBe(0)
    expect(useScene.getState().nodes[beam.id]).toBe(beforeNode)
    expect(useLiveNodeOverrides.getState().get(beam.id)?.topElevation).toBeCloseTo(2.6, 4)

    await pressEscape()
    expect(storeWrites).toBe(0)
    expect(useScene.getState().nodes[beam.id]).toBe(beforeNode)
    expect(useLiveNodeOverrides.getState().get(beam.id)).toBeUndefined()
    expect(useScene.temporal.getState().pastStates).toHaveLength(0)

    const release = await dragAndCommit(handle, 40)
    expect(storeWrites).toBe(0)
    await release()
    stop()
    expect((useScene.getState().nodes[beam.id] as BeamNode).topElevation).toBeCloseTo(2.6, 4)
    expect(useLiveNodeOverrides.getState().get(beam.id)).toBeUndefined()
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
  })

  test('column presets apply on click after opening the group, without a hover edit', async () => {
    const level = LevelNode.parse({ id: 'level_preset' })
    const post = ColumnNode.parse({ id: 'column_preset', parentId: level.id })
    useScene
      .getState()
      .setScene({ [level.id]: { ...level, children: [post.id] }, [post.id]: post }, [level.id])
    useScene.getState().invalidateHydration()
    clearSceneHistory()
    registerNode(columnDefinition)
    useViewer.getState().setSelection({ levelId: level.id, selectedIds: [post.id] })
    await act(async () => root.render(<ParametricInspector nodeId={post.id} />))
    const button = (label: string) =>
      [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)
    expect(button('Square Block')).toBeUndefined()
    const group = button('Shape presets')
    expect(group).toBeDefined()
    await act(async () => group!.click())
    const preset = button('Square Block')
    expect(preset).toBeDefined()
    await act(async () => {
      preset!.dispatchEvent(new dom.PointerEvent('pointerover', { bubbles: true }) as never)
    })
    expect(useLiveNodeOverrides.getState().get(post.id)).toBeUndefined()
    expect(useScene.temporal.getState().pastStates).toHaveLength(0)
    await act(async () => preset!.click())
    expect(useScene.getState().nodes[post.id]).toMatchObject({ crossSection: 'square' })
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
    await act(async () => {
      useScene.temporal.getState().undo()
    })
    expect(useScene.getState().nodes[post.id]).toEqual(post)
  })

  test('Generated framing post Height scrub previews transiently, cancels on Escape, and commits on release', async () => {
    const level = LevelNode.parse({ id: 'level_col_r3', height: 3 })
    const post = ColumnNode.parse({
      id: 'column_r3',
      parentId: level.id,
      role: 'post',
      height: 2.4,
      position: [0, 0, 0],
    })
    useScene
      .getState()
      .setScene({ [level.id]: { ...level, children: [post.id] }, [post.id]: post }, [level.id])
    useScene.getState().invalidateHydration()
    clearSceneHistory()

    registerNode(columnDefinition)
    useViewer.getState().setSelection({ levelId: level.id, selectedIds: [post.id] })
    await act(async () => root.render(<ParametricInspector nodeId={post.id} />))
    const handle = findDragHandle('Height')

    let storeWrites = 0
    const stop = useScene.subscribe(() => storeWrites++)
    const beforeNode = useScene.getState().nodes[post.id] as ColumnNode

    await dragAndEscape(handle, 40)
    expect(storeWrites).toBe(0)
    expect(useScene.getState().nodes[post.id]).toBe(beforeNode)
    expect(useLiveNodeOverrides.getState().get(post.id)?.height).toBeCloseTo(2.5, 4)

    await pressEscape()
    expect(storeWrites).toBe(0)
    expect(useScene.getState().nodes[post.id]).toBe(beforeNode)
    expect(useLiveNodeOverrides.getState().get(post.id)).toBeUndefined()
    expect(useScene.temporal.getState().pastStates).toHaveLength(0)

    const release = await dragAndCommit(handle, 40)
    expect(storeWrites).toBe(0)
    await release()
    stop()
    expect((useScene.getState().nodes[post.id] as ColumnNode).height).toBeCloseTo(2.5, 4)
    expect(useLiveNodeOverrides.getState().get(post.id)).toBeUndefined()
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
  })

  test('Stair rows (shape, body, handrail) preview transiently, cancel on Escape, and commit once', async () => {
    const building = BuildingNode.parse({ id: 'building_stair_r3' })
    const level = LevelNode.parse({ id: 'level_stair_r3', parentId: building.id, height: 3 })
    const stair = StairNode.parse({
      id: 'stair_r3',
      parentId: level.id,
      stairType: 'curved',
      width: 1.2,
      position: [1, 0, 2],
      construction: { mode: 'solid', treadThickness: 0.04 },
      handrail: { mode: 'both', height: 0.9, diameter: 0.045, offset: 0.06 },
    })
    useScene.getState().setScene(
      {
        [building.id]: { ...building, children: [level.id] },
        [level.id]: { ...level, children: [stair.id] },
        [stair.id]: stair,
      },
      [building.id],
    )
    useScene.getState().invalidateHydration()
    useViewer.getState().setSelection({
      buildingId: building.id,
      levelId: level.id,
      selectedIds: [stair.id],
    })
    clearSceneHistory()

    registerNode(stairDefinition)
    await act(async () => root.render(<ParametricInspector nodeId={stair.id} />))

    let storeWrites = 0
    const stop = useScene.subscribe(() => storeWrites++)

    for (const [label, overrideKey] of [
      ['Width', 'width'],
      ['Tread thickness', 'construction'],
      ['Handrail height', 'handrail'],
    ] as const) {
      const beforeNode = useScene.getState().nodes[stair.id] as StairNode
      const handle = findDragHandle(label)
      await dragAndEscape(handle, 40)
      expect(storeWrites).toBe(0)
      expect(useScene.getState().nodes[stair.id]).toBe(beforeNode)
      expect(
        (useLiveNodeOverrides.getState().get(stair.id) as Record<string, unknown> | undefined)?.[
          overrideKey
        ],
      ).toBeDefined()

      await pressEscape()
      expect(storeWrites).toBe(0)
      expect(useScene.getState().nodes[stair.id]).toBe(beforeNode)
      expect(useLiveNodeOverrides.getState().get(stair.id)).toBeUndefined()
      expect(useScene.temporal.getState().pastStates).toHaveLength(0)
    }

    // Verify commit on release records one undo step.
    const widthHandle = findDragHandle('Width')
    const release = await dragAndCommit(widthHandle, 40)
    expect(storeWrites).toBe(0)
    await release()
    stop()
    expect((useScene.getState().nodes[stair.id] as StairNode).width).toBeCloseTo(1.7, 4)
    expect(useLiveNodeOverrides.getState().get(stair.id)).toBeUndefined()
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
  })

  test('DuctEditInspector preserves fractional typed inches through Apply resize while keeping 1 in scrub step', async () => {
    registerNode(ductSegmentDefinition as never)
    const level = LevelNode.parse({ id: 'level_duct_r3' })
    const duct = DuctSegmentNode.parse({
      id: 'duct-segment_r3',
      parentId: level.id,
      shape: 'round',
      diameter: 10 * 0.0254,
      width: 10 * 0.0254,
      height: 10 * 0.0254,
      path: [
        [0, 2.4, 0],
        [3, 2.4, 0],
      ],
    })
    useScene
      .getState()
      .setScene(
        { [level.id]: { ...level, children: [duct.id] }, [duct.id]: duct },
        [level.id],
        familyVersionFields(),
      )
    clearSceneHistory()

    const Wrapper = () => {
      const liveDuct = useScene((s) => s.nodes[duct.id] as DuctSegmentNode)
      return <DuctEditInspector node={liveDuct} />
    }

    await act(async () => root.render(<Wrapper />))
    // Scrub step remains 1 in independently of fractional typing precision.
    const diamHandle = findDragHandle('Diameter (in)')
    const release = await dragAndCommit(diamHandle, 4)
    await release()
    expect(
      container.querySelector('button[aria-label="Edit Diameter (in)"]')?.textContent,
    ).toContain('11.00')

    await typeSliderValue('Diameter (in)', '12.5')

    const applyButton = [...container.querySelectorAll('button')].find(
      (btn) => btn.textContent?.trim() === 'Apply resize',
    ) as HTMLButtonElement | undefined
    expect(applyButton).toBeDefined()
    await act(async () => applyButton!.click())

    expect(
      (useScene.getState().nodes[duct.id as AnyNodeId] as DuctSegmentNode).diameter,
    ).toBeCloseTo(12.5 * 0.0254, 5)
  })
})
