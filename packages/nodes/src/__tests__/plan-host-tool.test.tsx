import { expect, test } from 'bun:test'
import { emitter, type GridEvent } from '@pascal-app/core'
import { useEditor } from '@pascal-app/editor'
import { act } from '@react-three/test-renderer'
import { Window } from 'happy-dom'
import { createRoot } from 'react-dom/client'
import { FloorplanPanel } from '../../../editor/src/components/editor/floorplan-panel'
import { sceneLayout } from '../../../editor/src/store/view-layout'
import { installEditorScene, seed } from './editor-scene'

installEditorScene()

test('a build tool the host app brings, of no node kind, hears the plan’s pointer and click', async () => {
  seed([])
  useEditor.setState({ mode: 'build', tool: 'room', viewLayouts: { edit: sceneLayout('2d') } })
  const dom = new Window({ url: 'http://localhost' })
  const names = [
    'window',
    'document',
    'ResizeObserver',
    'MutationObserver',
    'SVGSVGElement',
    'SVGGElement',
    'SVGElement',
    'HTMLElement',
    'Element',
    'Node',
    'localStorage',
    'getComputedStyle',
  ] as const
  const saved = names.map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  )
  for (const name of names)
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value: name === 'window' ? dom : (dom as never as Record<string, unknown>)[name],
    })
  // One plan metre is ten pixels; happy-dom measures nothing.
  const matrix = { a: 10, b: 0, c: 0, d: 10, e: 0, f: 0, inverse: () => ({ scale: 0.1 }) }
  Object.assign(dom.SVGGraphicsElement.prototype, { getScreenCTM: () => matrix })
  Object.assign(dom.SVGSVGElement.prototype, {
    getScreenCTM: () => matrix,
    createSVGPoint: () => ({
      x: 0,
      y: 0,
      matrixTransform({ scale }: { scale: number }) {
        return { x: this.x * scale, y: this.y * scale }
      },
    }),
  })
  const heard: string[] = []
  const move = ({ localPosition }: GridEvent) =>
    heard.push(`move ${localPosition[0]} ${localPosition[2]}`)
  const click = ({ localPosition }: GridEvent) =>
    heard.push(`click ${localPosition[0]} ${localPosition[2]}`)
  emitter.on('grid:move', move)
  emitter.on('grid:click', click)
  const root = createRoot(dom.document.body.appendChild(dom.document.createElement('div')) as never)
  try {
    await act(async () => root.render(<FloorplanPanel />))
    const svg = dom.document.querySelector('[data-pascal-floorplan-2d]')!
    const at = { bubbles: true, clientX: 40, clientY: 40 }
    await act(async () => svg.dispatchEvent(new dom.PointerEvent('pointermove', at)))
    await act(async () => svg.dispatchEvent(new dom.MouseEvent('click', at)))
    expect(heard).toEqual(['move 4 4', 'click 4 4'])
  } finally {
    await act(async () => root.unmount())
    emitter.off('grid:move', move)
    emitter.off('grid:click', click)
    for (const [name, value] of saved)
      if (value) Object.defineProperty(globalThis, name, value)
      else Reflect.deleteProperty(globalThis, name)
  }
})
