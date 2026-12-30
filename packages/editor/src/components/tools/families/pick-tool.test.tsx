import { expect, test } from 'bun:test'
import {
  type AnyNodeDefinition,
  createSceneApi,
  emitter,
  LevelNode,
  nodeRegistry,
  registerNode,
  useScene,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { Window } from 'happy-dom'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { DRAWING_PICK_EXTENSION_KEY, type DrawingPickExtension } from '../../../lib/pick-sequence'
import useEditor from '../../../store/use-editor'
import { sceneLayout } from '../../../store/view-layout'
import { PlanPick } from './pick-tool'

test('plans with different levels or settings each keep taking their own clicks', async () => {
  const restore = nodeRegistry._snapshot()
  const editor = useEditor.getState()
  const viewer = useViewer.getState()
  const scene = useScene.getState()
  const history = useScene.temporal.getState()
  const dom = new Window()
  const globals = {
    window: dom,
    document: dom.document,
    Element: dom.Element,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const previous = Object.fromEntries(
    Object.keys(globals).map((key) => [key, Reflect.get(globalThis, key)]),
  )
  Object.assign(globalThis, globals)
  const root = createRoot(document.body.appendChild(document.createElement('div')))
  const level = LevelNode.parse({})
  const upper = LevelNode.parse({ level: 1 })
  const tool = 'test:count-picks'
  const ZERO: [number, number, number] = [0, 0, 0]
  let left = 0
  try {
    const picks: DrawingPickExtension<number> = {
      normalize: ({ drawingType }) => ({ drawingType }),
      recipe: ({ action, draft }) => {
        const anchors = draft?.anchors ?? []
        if (action === 'escape' && !anchors.length)
          return { accepted: true, leave: true, next: null }
        const next = action === 'escape' ? [] : action === 'click' ? [...anchors, ZERO] : anchors
        return { accepted: true, next: { need: 'plan', anchors: next, state: next.length } }
      },
      Preview: ({ draft }) => <text>{Number(draft?.state)}</text>,
    }
    registerNode({
      kind: tool,
      category: 'utility',
      schema: LevelNode,
      schemaVersion: 1,
      capabilities: {},
      defaults: () => ({}),
      extensions: { [DRAWING_PICK_EXTENSION_KEY]: picks },
    } as unknown as AnyNodeDefinition)
    useScene.setState({
      nodes: { [level.id]: level, [upper.id]: upper },
      rootNodeIds: [level.id, upper.id],
    })
    useViewer.getState().setSelection({ levelId: level.id })
    useEditor.getState().setViewLayout(sceneLayout('2d'))
    useEditor.getState().armToolMode({ mode: 'build', tool })
    Object.assign(dom.SVGGraphicsElement.prototype, {
      getScreenCTM: () => ({ inverse: () => ({}) }),
    })
    Object.assign(dom.SVGSVGElement.prototype, {
      createSVGPoint: () => ({ matrixTransform: () => ({ x: 1, y: 1 }) }),
    })
    const finish = () => void left++
    const plan = (activeLevelId: typeof level.id, drawingType: 'floor-plan' | 'site-plan') => (
      <svg>
        <PlanPick
          activeLevelId={activeLevelId}
          drawingType={drawingType}
          toolDefaults={null}
          sceneApi={createSceneApi(useScene)}
          unit="metric"
          metricNotation="meters"
          selectNode={() => {}}
          finishTool={finish}
          gridSnapStep={0.5}
        />
      </svg>
    )
    await act(async () =>
      root.render(
        <>
          {plan(level.id, 'floor-plan')}
          {plan(upper.id, 'floor-plan')}
          {plan(level.id, 'site-plan')}
        </>,
      ),
    )
    const plans = dom.document.querySelectorAll('svg')
    for (const i of [0, 1, 2, 1, 0, 0])
      await act(async () => {
        plans[i]!.dispatchEvent(new dom.MouseEvent('click', { detail: 1 }))
      })
    const counts = () => Array.from(plans, (svg) => svg.textContent)
    expect(counts()).toEqual(['3', '2', '1'])
    const cancelOnce = () => act(async () => emitter.emit('tool:cancel'))
    await cancelOnce()
    expect(counts()).toEqual(['0', '2', '1'])
    // The plans without points do not end the tool while another still has some.
    await cancelOnce()
    await cancelOnce()
    expect(counts()).toEqual(['0', '0', '0'])
    expect(left).toBe(0)
    await cancelOnce()
    expect(left).toBe(1)
  } finally {
    await act(async () => root.unmount())
    useEditor.setState(editor, true)
    useViewer.setState(viewer, true)
    useScene.setState(scene, true)
    useScene.temporal.setState(history, true)
    restore()
    Object.assign(globalThis, previous)
    await dom.happyDOM.close()
  }
})
