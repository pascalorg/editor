import { afterEach, expect, spyOn, test } from 'bun:test'
import {
  type ConstructionDimensionNode,
  createI18n,
  nodeRegistry,
  useScene,
  WallNode,
} from '@pascal-app/core'
import {
  DRAWING_PICK_EXTENSION_KEY,
  type DrawingPickExtension,
  useEditor,
  useFloorplanMode,
  useInteractionScope,
} from '@pascal-app/editor'
import { act } from '@react-three/test-renderer'
import { createRoot } from 'react-dom/client'
import { type DrawnView, openView, peerEdit, storey } from './drawn-views'
import { building, FloorplanRegisteredToolLayer, installEditorScene, level } from './editor-scene'

const tool = 'construction-dimension'
const wall = WallNode.parse({ parentId: level.id, start: [0, 0], end: [4, 0] })
const floorplan = useFloorplanMode.getState()
let view: DrawnView
afterEach(async () => {
  await view.close()
  useFloorplanMode.setState(floorplan, true)
})
installEditorScene()

async function start(mode = 'linear', chainMode = 'point-to-point') {
  storey([wall])
  useFloorplanMode.setState({ mode: 'expert' })
  useEditor.getState().setToolDefaults(tool, { mode, chainMode })
  useEditor.getState().armToolMode({ mode: 'build', tool })
  useEditor.getState().setSnappingMode('item', 'lines')
  view = await openView('2d', { strict: true })
}

const saved = () =>
  Object.values(useScene.getState().nodes).filter(
    (node): node is ConstructionDimensionNode => node.type === tool,
  )
const witnesses = () => view.plan!.root().querySelectorAll('circle[fill="#06b6d4"]')

test('a peer rename allows the first still click and a moved witness follows its wall', async () => {
  await start()
  await view.move([0, 0])
  await peerEdit(({ nodes }) => {
    nodes[wall.id]!.name = 'Renamed'
  })
  await view.pressHere([0, 0])
  expect(witnesses()).toHaveLength(1)
  await view.move([4, 0])
  await peerEdit(({ nodes }) => {
    Object.assign(nodes[wall.id]!, { start: [1, 1], end: [5, 1] })
  })
  expect(witnesses()[0]?.getAttribute('cx')).toBe('1')
  expect(witnesses()[0]?.getAttribute('cy')).toBe('1')
  await view.pressHere([4, 0])
  await view.click([2, 3])
  expect(saved()[0]?.anchors).toEqual([
    {
      kind: 'feature',
      reference: { nodeId: wall.id, featureId: 'wall:start', parameters: { t: 0 } },
      fallback: [1, 0, 1],
    },
    [4, 0, 0],
  ])
})

test('a deleted witness keeps its last resolved position as a free point', async () => {
  await start('diameter')
  await view.click([0, 0])
  await peerEdit(({ nodes }) => {
    Object.assign(nodes[wall.id]!, { start: [1, 0] })
  })
  await peerEdit(({ nodes }) => {
    delete nodes[wall.id]
    Object.assign(nodes[level.id]!, { children: [] })
  })
  await view.click([5, 0])
  expect(saved()[0]?.anchors).toEqual([
    [1, 0, 0],
    [5, 0, 0],
  ])
})

test('a failed write retains the draft and retry makes one undo step', async () => {
  await start()
  await view.click([0, 0])
  await view.click([4, 0])
  const write = spyOn(useScene, 'transaction').mockImplementationOnce(() => {
    throw new Error('Write refused')
  })
  try {
    await view.click([2, 2])
    expect(write).toHaveBeenCalledTimes(1)
    expect(saved()).toEqual([])
    expect(witnesses()).toHaveLength(2)
    expect(useScene.temporal.getState().pastStates).toHaveLength(0)
    await view.pressHere([2, 2])
    expect(write).toHaveBeenCalledTimes(2)
    expect(saved()).toHaveLength(1)
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
  } finally {
    write.mockRestore()
  }
})

test('two plans share clicks and one Backspace, then a double click finishes just once', async () => {
  await start('linear', 'continuous')
  const other = createRoot(document.body.appendChild(document.createElement('div')))
  const listen = spyOn(window, 'addEventListener')
  try {
    await act(async () =>
      other.render(
        <svg id="second">
          <FloorplanRegisteredToolLayer />
        </svg>,
      ),
    )
    expect(listen.mock.calls.filter(([name]) => name === 'keydown')).toHaveLength(0)
    await view.click([0, 2])
    await view.plan!.event('click', [1, 2], { detail: 1 }, document.querySelector('#second')!)
    await view.click([2, 2])
    await view.key('Backspace')
    expect(witnesses()).toHaveLength(2)
  } finally {
    listen.mockRestore()
    await act(async () => other.unmount())
  }
  await view.doubleClick([3, 2])
  expect(saved()).toEqual([])
  await view.click([2, 4])
  expect(saved()[0]?.anchors).toEqual([
    [0, 0, 2],
    [1, 0, 2],
    [3, 0, 2],
  ])
})

test('undo between picks re-resolves a bound first point before saving', async () => {
  await start('radius')
  await act(async () => useScene.getState().updateNode(wall.id, { end: [6, 0] }))
  await view.click([6, 0])
  await act(async () => useScene.temporal.getState().undo())
  expect(witnesses()[0]?.getAttribute('cx')).toBe('4')
  await view.click([0, 0])
  expect(saved()[0]?.anchors[0]).toMatchObject({ fallback: [4, 0, 0] })
})

test('mode and chain changes clear picks, switching tools drops the draft and keeps defaults', async () => {
  await start()
  for (const next of [
    { mode: 'chord', chainMode: 'point-to-point' },
    { mode: 'chord', chainMode: 'continuous' },
  ]) {
    await view.click([0, 2])
    await act(async () => useEditor.getState().setToolDefaults(tool, next))
    expect(witnesses()).toHaveLength(0)
  }
  await view.click([0, 2])
  await view.click([2, 2])
  await act(async () => useEditor.getState().armToolMode({ mode: 'build', tool: 'wall' }))
  expect(saved()).toEqual([])
  await act(async () => useEditor.getState().armToolMode({ mode: 'build', tool }))
  expect(useEditor.getState().toolDefaults[tool]).toEqual({
    mode: 'chord',
    chainMode: 'continuous',
  })
  expect(witnesses()).toHaveLength(0)
  await view.key('Escape')
  expect(useInteractionScope.getState().scope.kind).toBe('idle')
})

test('a changed feature must paint before the same click can accept it', async () => {
  await start('diameter')
  await view.click([0, 2])
  await view.move([4, 0])
  const plan = view.plan!
  await act(async () => {
    useScene.getState().updateNode(wall.id, { end: [8, 0] })
    plan
      .root()
      .dispatchEvent(
        new plan.dom.MouseEvent('click', { clientX: 400, clientY: 0, detail: 1, bubbles: true }),
      )
  })
  expect(saved()).toEqual([])
  expect(witnesses()).toHaveLength(1)
  await view.pressHere([4, 0])
  expect(saved()[0]?.anchors[1]).toMatchObject({
    reference: { nodeId: wall.id, featureId: 'wall:face:left', parameters: { t: 0.5, height: 0 } },
  })
})

test('a rename before the refresh microtask does not cost a click', async () => {
  await start('diameter')
  await view.click([0, 2])
  await view.move([4, 0])
  const plan = view.plan!
  await act(async () => {
    useScene.getState().updateNode(wall.id, { name: 'Renamed' })
    plan
      .root()
      .dispatchEvent(
        new plan.dom.MouseEvent('click', { clientX: 400, clientY: 0, detail: 1, bubbles: true }),
      )
  })
  expect(saved()[0]?.anchors[1]).toMatchObject({
    reference: { nodeId: wall.id, featureId: 'wall:end' },
  })
})

test('reselecting the same mode keeps picks, changing it clears both mounted plans', async () => {
  await start()
  await view.click([0, 2])
  await act(async () =>
    useEditor.getState().setToolDefaults(tool, { mode: 'linear', chainMode: 'point-to-point' }),
  )
  expect(witnesses()).toHaveLength(1)
  const other = createRoot(document.body.appendChild(document.createElement('div')))
  try {
    await act(async () =>
      other.render(
        <svg>
          <FloorplanRegisteredToolLayer />
        </svg>,
      ),
    )
    await act(async () => useEditor.getState().setToolDefaults(tool, { mode: 'diameter' }))
    expect(witnesses()).toHaveLength(0)
    await view.click([0, 2])
    await view.click([3, 2])
    expect(saved()[0]?.mode).toBe('diameter')
  } finally {
    await act(async () => other.unmount())
  }
})

test('a double click on the last coordinate finishes without adding that point again', async () => {
  await start('coordinate', 'continuous')
  await view.click([0, 2])
  await view.click([3, 2])
  await view.doubleClick([3, 2])
  expect(saved()[0]?.anchors).toEqual([
    [0, 0, 2],
    [3, 0, 2],
  ])
})

test('a still cursor ignores an SVG entry pending removal when its wall is gone', async () => {
  await start('radius')
  await view.click([1, 2])
  const plan = view.plan!
  const wallElement = plan
    .root()
    .querySelector(`.floorplan-registry-entry[data-node-id="${wall.id}"]`)!
  await plan.event('pointermove', [4, 0], {}, wallElement)
  const over = spyOn(plan.dom.document, 'elementFromPoint').mockReturnValue(wallElement)
  try {
    await peerEdit(({ nodes }) => {
      delete nodes[wall.id]
      Object.assign(nodes[level.id]!, { children: [] })
    })
    await view.pressHere([4, 0])
    expect(saved()[0]?.anchors).toEqual([
      [1, 0, 2],
      [4, 0, 0],
    ])
  } finally {
    over.mockRestore()
  }
})

test('losing the active level drops the draft and a pending repick without a write', async () => {
  await start()
  await view.click([0, 0])
  await view.move([4, 0])
  await peerEdit(({ nodes }) => {
    delete nodes[wall.id]
    delete nodes[level.id]
    Object.assign(nodes[building.id]!, { children: [] })
  })
  expect(saved()).toEqual([])
  expect(useInteractionScope.getState().scope.kind).toBe('idle')
  expect(view.plan!.dom.document.querySelectorAll('circle[fill="#06b6d4"]')).toHaveLength(0)
})

test('choosing the default dimension settings explicitly keeps the witnesses', async () => {
  await start()
  await act(async () => useEditor.getState().setToolDefaults(tool, null))
  await view.click([1, 2])
  await act(async () => useEditor.getState().setToolDefaults(tool, { mode: 'linear' }))
  expect(witnesses()).toHaveLength(1)
})

for (const exit of ['Escape', 'switch', 'level deletion'])
  test(`rearming after ${exit} before the plan unmounts starts a live sequence`, async () => {
    await start()
    if (exit !== 'Escape') await view.click([3, 2])
    await act(async () => {
      if (exit === 'Escape') view.plan!.press(view.plan!.keyEvent('keydown', 'Escape', {}))
      else if (exit === 'switch') useEditor.getState().setTool(null)
      else {
        useScene.getState().deleteNode(level.id)
        await Promise.resolve()
        useScene.temporal.getState().undo()
      }
      expect(useEditor.getState().tool).toBeNull()
      useEditor.getState().armToolMode({ mode: 'build', tool })
    })
    await view.click([1, 2])
    expect(witnesses()).toHaveLength(1)
    expect(witnesses()[0]?.getAttribute('cx')).toBe('1')
  })

const picks = () =>
  nodeRegistry.get(tool)!.extensions![DRAWING_PICK_EXTENSION_KEY] as DrawingPickExtension<unknown>

test('a refusal is spoken in the plan provider’s language', async () => {
  storey()
  useFloorplanMode.setState({ mode: 'expert' })
  useEditor.getState().armToolMode({ mode: 'build', tool })
  const i18n = createI18n({ locale: 'fr' })
  const extension = picks()
  const recipe = extension.recipe
  const answer = spyOn(extension, 'recipe').mockImplementation((input) =>
    input.action === 'click'
      ? { accepted: false, refusal: (scope) => scope.getLocale() }
      : recipe(input),
  )
  try {
    view = await openView('2d', { i18n })
    await view.click([1, 2])
    expect(useFloorplanMode.getState().notice?.message).toBe('fr')
  } finally {
    answer.mockRestore()
    i18n.destroy()
  }
})

for (const change of ['mode', 'tool'])
  test(`a ${change} switch never renders the previous draft, even in the second plan`, async () => {
    await start()
    const other = createRoot(document.body.appendChild(document.createElement('div')))
    const frames: unknown[] = []
    const extension = picks()
    const preview = spyOn(extension, 'Preview').mockImplementation(({ draft }) => {
      frames.push(draft?.anchors)
      return null
    })
    try {
      await act(async () =>
        other.render(
          <svg>
            <FloorplanRegisteredToolLayer />
          </svg>,
        ),
      )
      if (change === 'tool') await act(async () => useEditor.getState().setTool('measurement'))
      await view.click([1, 2])
      frames.length = 0
      await act(async () => {
        if (change === 'tool') useEditor.getState().setTool(tool)
        else useEditor.getState().setToolDefaults(tool, { mode: 'radius' })
      })
      expect(frames.length).toBeGreaterThan(0)
      expect(frames.every((anchors) => Array.isArray(anchors) && !anchors.length)).toBe(true)
    } finally {
      preview.mockRestore()
      await act(async () => other.unmount())
    }
  })

for (const kind of [tool, 'measurement'])
  test(`a popup receives Escape before ${kind}`, async () => {
    await start()
    if (kind !== tool)
      await act(async () => useEditor.getState().armToolMode({ mode: 'build', tool: kind }))
    const dom = view.plan!.dom
    let dismissed = false
    dom.document.addEventListener(
      'keydown',
      (event) => {
        event.preventDefault()
        dismissed = true
      },
      { once: true },
    )
    await act(async () => {
      dom.document.body.dispatchEvent(
        new dom.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      )
    })
    expect(dismissed).toBe(true)
    expect(useEditor.getState().tool).toBe(kind)
    await view.key('Escape')
    expect(useEditor.getState().tool).toBeNull()
  })

test('leaves middle-button drag moves available for floor-plan panning', async () => {
  await start()
  const plan = view.plan!
  const move = new plan.dom.PointerEvent('pointermove', {
    bubbles: true,
    cancelable: true,
    button: -1,
    buttons: 4,
  })
  await act(async () => {
    plan.root().dispatchEvent(move)
  })
  expect(move.defaultPrevented).toBe(false)
})
