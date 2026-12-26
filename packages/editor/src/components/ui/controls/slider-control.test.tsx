import { afterEach, beforeEach, expect, jest, test } from 'bun:test'
import {
  ColumnNode,
  clearSceneHistory,
  createI18n,
  getLocale,
  PascalI18nProvider,
  setLocale,
  useScene,
} from '@pascal-app/core'
import { Window } from 'happy-dom'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToString } from 'react-dom/server'
import { cancelGestures, hasLiveGestures } from '../../../lib/gesture-lifecycle'
import { INTERACTION_IDLE_MS } from '../../../lib/interaction-idle'
import { parseSliderBareValue, SliderControl } from './slider-control'
import { MetricControl, Slider } from './slider-control-wrappers'

test('slider numbers use the scoped locale for display and parsing while the global locale is English', () => {
  setLocale('en')
  const i18n = createI18n({ locale: 'fr' })
  try {
    const html = renderToString(
      <PascalI18nProvider i18n={i18n}>
        <SliderControl label="Length" onChange={() => {}} precision={2} value={2.75} />
      </PascalI18nProvider>,
    )

    expect(getLocale()).toBe('en')
    expect(html).toContain('2,75')
    expect(parseSliderBareValue('2,75', i18n.getLocale())).toBe(2.75)
    expect(parseSliderBareValue('1e2', i18n.getLocale())).toBe(100)
  } finally {
    i18n.destroy()
  }
})

let dom: Window | null = null
let root: Root | null = null
let restoreGlobals: (() => void) | null = null
const savedScene = useScene.getState()

beforeEach(() => {
  const column = ColumnNode.parse({ id: 'column_slider_gesture', height: 3 })
  useScene.getState().setScene({ [column.id]: column }, [column.id])
  useScene.getState().invalidateHydration()
  clearSceneHistory()
})

afterEach(async () => {
  cancelGestures('unmount')
  if (root) {
    await act(async () => root!.unmount())
    root = null
  }
  restoreGlobals?.()
  restoreGlobals = null
  if (dom) {
    await dom.happyDOM.close()
    dom = null
  }
  useScene.setState(savedScene)
  clearSceneHistory()
})

function mountDom() {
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
    PointerEvent: dom.PointerEvent,
    KeyboardEvent: dom.KeyboardEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const g = globalThis as Record<string, unknown>
  const prev = Object.fromEntries(Object.keys(replaced).map((k) => [k, g[k]]))
  Object.assign(globalThis, replaced)
  restoreGlobals = () => Object.assign(globalThis, prev)
  const container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  return container
}

test('SliderControl drives drags and typed commits through runGesture as one undo step and cancels on Escape', async () => {
  const container = mountDom()
  const columnId = 'column_slider_gesture' as const
  const renderControl = async () => {
    const height = (useScene.getState().nodes[columnId] as ColumnNode).height
    await act(async () => {
      root!.render(
        <SliderControl
          label="Height"
          min={0.5}
          onChange={(next) => useScene.getState().updateNode(columnId, { height: next })}
          precision={2}
          step={0.1}
          unit="m"
          value={height}
        />,
      )
    })
  }
  await renderControl()

  const handle = container.querySelector('.cursor-ew-resize') as HTMLElement
  expect(handle).not.toBeNull()

  // Drag + Escape: live gesture active during drag, ZERO store writes during move, restored on Escape, 0 undo steps.
  let storeWrites = 0
  const stopSub = useScene.subscribe(() => storeWrites++)
  const nodeBeforeDrag = useScene.getState().nodes[columnId]
  await act(async () => {
    handle.dispatchEvent(
      new dom!.PointerEvent('pointerdown', { clientX: 100, pointerId: 1, bubbles: true }) as never,
    )
    handle.dispatchEvent(
      new dom!.PointerEvent('pointermove', { clientX: 120, pointerId: 1, bubbles: true }) as never,
    )
  })
  expect(hasLiveGestures()).toBe(true)
  expect(storeWrites).toBe(0)
  expect(useScene.getState().nodes[columnId]).toBe(nodeBeforeDrag)
  expect((useScene.getState().nodes[columnId] as ColumnNode).height).toBeCloseTo(3, 5)
  await act(async () => {
    window.dispatchEvent(new dom!.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }) as never)
  })
  expect(hasLiveGestures()).toBe(false)
  expect(storeWrites).toBe(0)
  expect(useScene.getState().nodes[columnId]).toBe(nodeBeforeDrag)
  expect((useScene.getState().nodes[columnId] as ColumnNode).height).toBeCloseTo(3, 5)
  expect(useScene.temporal.getState().pastStates).toHaveLength(0)

  // Drag + release: ZERO store writes during move, ONE undo step on commit, undo restores 3 m.
  await act(async () => {
    handle.dispatchEvent(
      new dom!.PointerEvent('pointerdown', { clientX: 100, pointerId: 2, bubbles: true }) as never,
    )
    handle.dispatchEvent(
      new dom!.PointerEvent('pointermove', { clientX: 108, pointerId: 2, bubbles: true }) as never,
    )
    handle.dispatchEvent(
      new dom!.PointerEvent('pointermove', { clientX: 120, pointerId: 2, bubbles: true }) as never,
    )
  })
  expect(storeWrites).toBe(0)
  expect(useScene.getState().nodes[columnId]).toBe(nodeBeforeDrag)
  await act(async () => {
    handle.dispatchEvent(
      new dom!.PointerEvent('pointerup', { clientX: 120, pointerId: 2, bubbles: true }) as never,
    )
  })
  stopSub()
  expect(hasLiveGestures()).toBe(false)
  expect((useScene.getState().nodes[columnId] as ColumnNode).height).toBeCloseTo(3.5, 5)
  expect(useScene.temporal.getState().pastStates).toHaveLength(1)
  useScene.temporal.getState().undo()
  expect((useScene.getState().nodes[columnId] as ColumnNode).height).toBeCloseTo(3, 5)

  // Typed commit: ONE undo step.
  clearSceneHistory()
  await renderControl()
  const editButton = container.querySelector('button[aria-label="Edit Height"]') as HTMLButtonElement
  await act(async () => editButton.click())
  const input = container.querySelector('input[aria-label="Height"]') as HTMLInputElement
  await act(async () => {
    input.dispatchEvent(new dom!.FocusEvent('focusin', { bubbles: true }) as never)
    const setter = Object.getOwnPropertyDescriptor(dom!.HTMLInputElement.prototype, 'value')?.set
    setter?.call(input, '4.25')
    input.dispatchEvent(new dom!.Event('input', { bubbles: true }) as never)
    input.dispatchEvent(new dom!.KeyboardEvent('keyup', { key: '5', bubbles: true }) as never)
  })
  await act(async () => {
    input.dispatchEvent(new dom!.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }) as never)
  })
  expect((useScene.getState().nodes[columnId] as ColumnNode).height).toBeCloseTo(4.25, 5)
  expect(useScene.temporal.getState().pastStates).toHaveLength(1)
})

test('others wait while a value is dragged, however the drag ends', async () => {
  const container = mountDom()
  const show = () =>
    act(async () =>
      root!.render(
        <SliderControl
          label="Height"
          onChange={() => {}}
          step={0.1}
          value={3}
        />,
      ),
    )
  await show()
  const handle = () => container.querySelector('.cursor-ew-resize') as HTMLElement
  const send = (type: string, clientX: number) =>
    act(async () => {
      handle().dispatchEvent(
        new dom!.PointerEvent(type, { clientX, pointerId: 1, bubbles: true }) as never,
      )
    })
  const drag = async () => {
    expect(useScene.hasPendingDrafts()).toBe(false)
    await send('pointerdown', 100)
    await send('pointermove', 120)
    expect(useScene.hasPendingDrafts()).toBe(true)
  }
  await drag()
  await send('pointerup', 120)
  expect(useScene.hasPendingDrafts()).toBe(false)
  await drag()
  await act(async () => cancelGestures('cancel'))
  expect(useScene.hasPendingDrafts()).toBe(false)
  await drag()
  await act(async () => root!.render(null))
  expect(useScene.hasPendingDrafts()).toBe(false)
  // Left in hand by somebody who went away.
  await show()
  jest.useFakeTimers()
  try {
    await drag()
    await act(async () => void jest.advanceTimersByTime(INTERACTION_IDLE_MS + 1))
    expect(useScene.hasPendingDrafts()).toBe(false)
    expect(hasLiveGestures()).toBe(false)
    await drag()
    await send('pointerup', 120)
    expect(jest.getTimerCount()).toBe(0)
  } finally {
    jest.useRealTimers()
  }
})

test('MetricControl and Slider wrappers delegate to SliderControl with legacy props mapped', async () => {
  const container = mountDom()
  const metricValues: number[] = []
  const sliderValues: number[][] = []

  await act(async () => {
    root!.render(
      <div>
        <MetricControl
          label="Offset"
          max={10}
          min={0}
          onChange={(v) => metricValues.push(v)}
          precision={2}
          step={0.1}
          unit="m"
          value={1.5}
        />
        <Slider
          aria-label="Volume"
          max={100}
          min={0}
          onValueChange={(v) => sliderValues.push(v)}
          step={5}
          value={[40]}
        />
      </div>,
    )
  })

  const metricBtn = container.querySelector('button[aria-label="Edit Offset"]') as HTMLButtonElement
  expect(metricBtn).not.toBeNull()
  await act(async () => metricBtn.click())
  const metricInput = container.querySelector('input[aria-label="Offset"]') as HTMLInputElement
  await act(async () => {
    metricInput.dispatchEvent(new dom!.FocusEvent('focusin', { bubbles: true }) as never)
    const setter = Object.getOwnPropertyDescriptor(dom!.HTMLInputElement.prototype, 'value')?.set
    setter?.call(metricInput, '2.5')
    metricInput.dispatchEvent(new dom!.Event('input', { bubbles: true }) as never)
    metricInput.dispatchEvent(new dom!.KeyboardEvent('keyup', { key: '5', bubbles: true }) as never)
  })
  await act(async () => {
    metricInput.dispatchEvent(new dom!.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }) as never)
  })
  expect(metricValues.at(-1)).toBeCloseTo(2.5, 5)

  const sliderBtn = container.querySelector('button[aria-label="Edit Volume"]') as HTMLButtonElement
  expect(sliderBtn).not.toBeNull()
  await act(async () => sliderBtn.click())
  const sliderInput = container.querySelector('input[aria-label="Volume"]') as HTMLInputElement
  await act(async () => {
    sliderInput.dispatchEvent(new dom!.FocusEvent('focusin', { bubbles: true }) as never)
    const setter = Object.getOwnPropertyDescriptor(dom!.HTMLInputElement.prototype, 'value')?.set
    setter?.call(sliderInput, '75')
    sliderInput.dispatchEvent(new dom!.Event('input', { bubbles: true }) as never)
    sliderInput.dispatchEvent(new dom!.KeyboardEvent('keyup', { key: '5', bubbles: true }) as never)
  })
  await act(async () => {
    sliderInput.dispatchEvent(new dom!.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }) as never)
  })
  expect(sliderValues.at(-1)).toEqual([75])
})

test('MetricControl defaults to precision 2 when callers omit precision', async () => {
  const container = mountDom()
  const metricValues: number[] = []

  await act(async () => {
    root!.render(
      <MetricControl
        label="LegacyOffset"
        onChange={(v) => metricValues.push(v)}
        unit="m"
        value={1}
      />,
    )
  })

  const metricBtn = container.querySelector(
    'button[aria-label="Edit LegacyOffset"]',
  ) as HTMLButtonElement
  expect(metricBtn).not.toBeNull()
  await act(async () => metricBtn.click())
  const metricInput = container.querySelector('input[aria-label="LegacyOffset"]') as HTMLInputElement
  await act(async () => {
    metricInput.dispatchEvent(new dom!.FocusEvent('focusin', { bubbles: true }) as never)
    const setter = Object.getOwnPropertyDescriptor(dom!.HTMLInputElement.prototype, 'value')?.set
    setter?.call(metricInput, '1.75')
    metricInput.dispatchEvent(new dom!.Event('input', { bubbles: true }) as never)
    metricInput.dispatchEvent(new dom!.KeyboardEvent('keyup', { key: '5', bubbles: true }) as never)
  })
  await act(async () => {
    metricInput.dispatchEvent(
      new dom!.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }) as never,
    )
  })
  expect(metricValues.at(-1)).toBeCloseTo(1.75, 5)
})

test('uncontrolled Slider retains state initialized from defaultValue across consecutive edits', async () => {
  const container = mountDom()
  const emitted: number[][] = []

  await act(async () => {
    root!.render(
      <Slider
        aria-label="UncontrolledVolume"
        defaultValue={[40]}
        max={100}
        min={0}
        onValueChange={(v) => emitted.push(v)}
        step={5}
      />,
    )
  })

  const btn = () =>
    container.querySelector('button[aria-label="Edit UncontrolledVolume"]') as HTMLButtonElement
  expect(btn().textContent).toBe('40')

  await act(async () => btn().click())
  const input = container.querySelector(
    'input[aria-label="UncontrolledVolume"]',
  ) as HTMLInputElement
  await act(async () => {
    input.dispatchEvent(new dom!.FocusEvent('focusin', { bubbles: true }) as never)
    const setter = Object.getOwnPropertyDescriptor(dom!.HTMLInputElement.prototype, 'value')?.set
    setter?.call(input, '75')
    input.dispatchEvent(new dom!.Event('input', { bubbles: true }) as never)
    input.dispatchEvent(new dom!.KeyboardEvent('keyup', { key: '5', bubbles: true }) as never)
  })
  await act(async () => {
    input.dispatchEvent(new dom!.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }) as never)
  })
  expect(emitted.at(-1)).toEqual([75])
  expect(btn().textContent).toBe('75')

  // Second edit (hover + ArrowUp) must start from 75, not defaultValue 40.
  const row = btn().closest('.group') as HTMLElement
  await act(async () => {
    row.dispatchEvent(new dom!.MouseEvent('mouseover', { bubbles: true }) as never)
  })
  await act(async () => {
    window.dispatchEvent(
      new dom!.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }) as never,
    )
  })
  expect(emitted.at(-1)).toEqual([80])
  expect(btn().textContent).toBe('80')
})
