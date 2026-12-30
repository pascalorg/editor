import { expect, test } from 'bun:test'
import { Window } from 'happy-dom'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import useEditor from '../../store/use-editor'
import { useMeasurementDraft } from '../../store/use-measurement-draft'
import { PlanPickBoundary as FloorplanMeasurementToolLayer } from '../tools/families/pick-tool'
import { FloorplanRenderProvider } from './floorplan-render-context'

test('the point under the pointer stays as the line drawn to it goes, and goes with the plan', async () => {
  const g = globalThis as Record<string, unknown>
  const dom = new Window()
  const replaced: Record<string, unknown> = {
    window: dom,
    document: dom.document,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const globals = Object.fromEntries(Object.keys(replaced).map((key) => [key, g[key]]))
  Object.assign(g, replaced)
  const before = useEditor.getState()
  useEditor.setState({
    mode: 'build',
    tool: 'measurement',
    toolDefaults: { ...before.toolDefaults, measurement: { kind: 'distance' } },
  } as never)
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  try {
    await act(async () =>
      root.render(
        <svg>
          <FloorplanRenderProvider
            hatchPatternId="hatch"
            palette={{} as never}
            getSceneRotationDeg={() => 0}
            sceneRotationDeg={0}
            unitsPerPixel={0.01}
          >
            <FloorplanMeasurementToolLayer />
          </FloorplanRenderProvider>
        </svg>,
      ),
    )
    const draft = () => useMeasurementDraft.getState()
    await act(async () => {
      draft().addPoint('2d', [0, 0, 0])
      draft().setHover('2d', { point: [2, 0, 0] } as never)
    })
    const svg = container.querySelector('svg')!
    const leave = (of: Element) =>
      act(async () => {
        of.dispatchEvent(new dom.PointerEvent('pointerleave') as never)
      })
    await leave(svg.querySelector('g')!)
    expect(draft().hover?.point).toEqual([2, 0, 0])
    await leave(svg)
    expect(draft().hover).toBeNull()
  } finally {
    await act(async () => root.unmount())
    useMeasurementDraft.getState().reset()
    useEditor.setState(before, true)
    Object.assign(g, globals)
    await dom.happyDOM.close()
  }
})
