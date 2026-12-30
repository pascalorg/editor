import { afterEach, expect, spyOn, test } from 'bun:test'
import { type ConstructionDimensionNode, useScene, WallNode } from '@pascal-app/core'
import { useEditor, useFloorplanMode, useInteractionScope } from '@pascal-app/editor'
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
